import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../config.ts";
import type { ShiftConfig } from "../config.ts";
import { branchNameFor } from "../guards/branch-policy.ts";
import type { Redact } from "../guards/redact.ts";
import type { Ledger } from "../store/ledger.ts";
import type { FindingRow, TaskRow } from "../store/repos.ts";
import type { Db } from "../store/sqlite.ts";
import { authEnv } from "../tools/git.ts";
import { createGithubClient } from "../tools/github.ts";
import type { GithubClient } from "../tools/github.ts";
import { defaultPrefilterConfig, type Finding } from "../tools/prefilter.ts";
import { createSonarClient } from "../tools/sonar.ts";
import type { SonarClient, SonarFetch } from "../tools/sonar.ts";
import { isTestCommandSafe } from "../tools/tests.ts";
import { trimChars } from "../text.ts";
import {
  buildScanTriageWorkflow,
  type ScanTriageBundle,
} from "../omega/workflows/scan-triage.ts";
import {
  buildRepairTaskWorkflow,
  type RepairGitGroup,
  type RepairTaskBundle,
} from "../omega/workflows/repair-task.ts";

const DEFAULT_SCAN_FINDINGS_LIMIT = 500;

export interface CrewDeps {
  config: ShiftConfig;
  stateDir: string;
  /**
   * Root for the target-repo clone and task worktrees. It must live OUTSIDE the
   * NightOps repository: tools in the target repo (eslint, prettier) otherwise
   * walk up into NightOps' own ignore files. Defaults to <tmp>/nightops-work.
   */
  workDir?: string;
  db: Db;
  ledger: Pick<Ledger, "write">;
  clock: () => Date;
  redact: Redact;
  env?: NodeJS.ProcessEnv;
  repo?: string;
  baseBranch?: string;
  findingsLimit?: number;
  testTimeoutMs?: number;
  githubFetch?: typeof fetch;
  sonarFetch?: SonarFetch;
  githubSleep?: (ms: number) => Promise<void>;
  sonarSleep?: (ms: number) => Promise<void>;
  tirionRunner?: RepairTirionRunner;
}

type RepairTirionRunner = NonNullable<
  NonNullable<Parameters<typeof buildRepairTaskWorkflow>[0]["tirion"]>["runner"]
>;

export interface Crew {
  scanWorkflowFor(shiftId: string): ScanTriageBundle;
  repairWorkflowFor(task: TaskRow, findings?: Finding[]): RepairTaskBundle;
  gitGroupFor(task: TaskRow): RepairGitGroup;
  readonly clients: {
    github: GithubClient;
    sonar: SonarClient;
  };
}

function parseFindingKeys(value: string | null): string[] {
  if (value === null || value.trim() === "") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    return [];
  }
}

function toFinding(row: FindingRow): Finding | undefined {
  if (row.key === null || row.rule === null || row.file === null) return undefined;
  const type =
    row.type === "BUG" || row.type === "VULNERABILITY" || row.type === "CODE_SMELL"
      ? row.type
      : "CODE_SMELL";
  const severity =
    row.severity === "INFO" ||
    row.severity === "MINOR" ||
    row.severity === "MAJOR" ||
    row.severity === "CRITICAL" ||
    row.severity === "BLOCKER"
      ? row.severity
      : "MAJOR";
  const finding: Finding = {
    key: row.key,
    rule: row.rule,
    type,
    severity,
    file: row.file,
    message: row.message ?? "",
  };
  if (row.line !== null) finding.line = row.line;
  if (row.effort_min !== null) finding.effortMin = row.effort_min;
  return finding;
}

/** Load the findings attached to a task, preserving the task's finding-key order. */
export function loadFindingsForTask(db: Db, task: TaskRow): Finding[] {
  const keys = parseFindingKeys(task.finding_keys);
  const rows =
    keys.length === 0
      ? task.shift_id === null
        ? []
        : (db
            .prepare("SELECT * FROM findings WHERE shift_id IS ?")
            .all(task.shift_id) as unknown as FindingRow[])
      : (db
          .prepare(
            `SELECT * FROM findings WHERE shift_id IS ? AND key IN (${keys
              .map(() => "?")
              .join(",")})`,
          )
          .all(task.shift_id, ...keys) as unknown as FindingRow[]);
  const byKey = new Map<string, Finding>();
  for (const row of rows) {
    const finding = toFinding(row);
    if (finding !== undefined) byKey.set(finding.key, finding);
  }
  if (keys.length === 0) return [...byKey.values()];
  return keys.flatMap((key) => {
    const finding = byKey.get(key);
    return finding === undefined ? [] : [finding];
  });
}

/**
 * Finding keys of every task that published a PR and was not abandoned.
 * A failed task whose PR is still open counts: its PR stays on GitHub.
 */
export function openPrFindingKeys(db: Db): Set<string> {
  const rows = db
    .prepare(
      `SELECT finding_keys FROM tasks
       WHERE pr_number IS NOT NULL AND state <> 'abandoned'`,
    )
    .all() as { finding_keys: string | null }[];
  const keys = new Set<string>();
  for (const row of rows) {
    for (const key of parseFindingKeys(row.finding_keys)) keys.add(key);
  }
  return keys;
}

/** Files touched by findings of tasks that have an open NightOps PR. */
export function openPrFiles(db: Db): Set<string> {
  const keys = [...openPrFindingKeys(db)];
  const files = new Set<string>();
  if (keys.length === 0) return files;
  const rows = db
    .prepare(
      `SELECT DISTINCT file FROM findings
       WHERE file IS NOT NULL AND key IN (${keys.map(() => "?").join(",")})`,
    )
    .all(...keys) as { file: string }[];
  for (const row of rows) files.add(row.file);
  return files;
}

function abandonedFindingCounts(db: Db): Map<string, number> {
  const rows = db
    .prepare("SELECT finding_keys FROM tasks WHERE state = 'abandoned'")
    .all() as { finding_keys: string | null }[];
  const counts = new Map<string, number>();
  for (const row of rows) {
    for (const key of parseFindingKeys(row.finding_keys)) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

function slugFor(task: TaskRow): string {
  const source = task.title ?? task.id;
  const cleaned = source
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-");
  const slug = trimChars(cleaned, "-.").slice(0, 60);
  return slug.length > 0 ? slug : "task";
}

function shortIdFor(taskId: string): string {
  const cleaned = taskId.toLowerCase().replace(/[^a-z0-9]/g, "");
  return cleaned.slice(-8) || "task";
}

function defaultFindingsLimit(config: ShiftConfig): number {
  return Math.max(DEFAULT_SCAN_FINDINGS_LIMIT, config.maxTasksPerShift * 10);
}

export function createCrew(deps: CrewDeps): Crew {
  if (!isTestCommandSafe(deps.config.testCmd)) {
    throw new ConfigError(["TEST_CMD"]);
  }

  const repo = deps.repo ?? deps.config.targetRepo;
  const now = (): string => deps.clock().toISOString();
  const github = createGithubClient({
    token: deps.config.githubToken,
    repo,
    redact: deps.redact,
    ...(deps.githubFetch !== undefined ? { fetch: deps.githubFetch } : {}),
    ...(deps.githubSleep !== undefined ? { sleep: deps.githubSleep } : {}),
    effects: { db: deps.db, now },
  });
  const sonar = createSonarClient({
    host: deps.config.sonarHost,
    token: deps.config.sonarToken,
    organization: deps.config.sonarOrg,
    projectKey: deps.config.sonarProjectKey,
    redact: deps.redact,
    clock: () => deps.clock().getTime(),
    ...(deps.sonarFetch !== undefined ? { fetch: deps.sonarFetch } : {}),
    ...(deps.sonarSleep !== undefined ? { sleep: deps.sonarSleep } : {}),
  });

  const gitGroupFor = (task: TaskRow): RepairGitGroup => {
    const workDir = deps.workDir ?? join(tmpdir(), "nightops-work");
    const worktreeRoot = join(workDir, "worktrees");
    const cacheDir = join(workDir, "cache", "repo");
    const branchName = branchNameFor(slugFor(task), shortIdFor(task.id));
    const group: RepairGitGroup = {
      worktreeRoot,
      cacheDir,
      remoteUrl: `https://github.com/${deps.config.targetRepo}.git`,
      baseSha: task.base_sha ?? "",
      branchName,
      env: authEnv(deps.config.githubToken, deps.env ?? process.env),
    };
    if (deps.baseBranch !== undefined) group.baseBranch = deps.baseBranch;
    return group;
  };

  const scanWorkflowFor = (shiftId: string): ScanTriageBundle =>
    buildScanTriageWorkflow({
      model: deps.config.nightModel,
      prefilterConfig: {
        ...defaultPrefilterConfig(),
        deniedRules: deps.config.prefilterDeniedRules,
        onlyRules: deps.config.prefilterOnlyRules,
      },
      findingsLimit: deps.findingsLimit ?? defaultFindingsLimit(deps.config),
      listIssues: (options) => sonar.listIssues(options),
      db: deps.db,
      ledger: deps.ledger,
      repo,
      shiftId,
      clock: deps.clock,
      maxTasksPerShift: deps.config.maxTasksPerShift,
      maxAttemptsPerTask: deps.config.maxAttemptsPerTask,
      openPrFindingKeys: openPrFindingKeys(deps.db),
      openPrFiles: openPrFiles(deps.db),
      abandonedCounts: abandonedFindingCounts(deps.db),
    });

  const repairWorkflowFor = (
    task: TaskRow,
    providedFindings?: Finding[],
  ): RepairTaskBundle => {
    const findings = providedFindings ?? loadFindingsForTask(deps.db, task);
    const ruleName = findings[0]?.rule ?? task.title ?? "unknown";
    return buildRepairTaskWorkflow({
      task,
      findings,
      ruleName,
      ruleDescription: "",
      model: deps.config.nightModel,
      maxAttempts: deps.config.maxAttemptsPerTask,
      maxDiffLines: deps.config.maxDiffLines,
      maxFiles: deps.config.maxFiles,
      sonarWaitMinutes: deps.config.sonarWaitMin,
      tirionTimeoutS: deps.config.tirionTimeoutS,
      tirionMaxRequests: deps.config.tirionMaxRequests,
      testCommand: deps.config.testCmd,
      installCommand: deps.config.installCmd,
      ...(deps.testTimeoutMs !== undefined ? { testTimeoutMs: deps.testTimeoutMs } : {}),
      ...(deps.baseBranch !== undefined ? { baseBranch: deps.baseBranch } : {}),
      clients: {
        gitGroup: gitGroupFor(task),
        github,
        sonar,
      },
      ledger: deps.ledger,
      db: deps.db,
      redact: deps.redact,
      clock: deps.clock,
      gitAuthorName: deps.config.nightopsGitName,
      gitAuthorEmail: deps.config.nightopsGitEmail,
      tirion: {
        binary: deps.config.tirionBin,
        passEnv: deps.config.tirionPassEnv,
        resultDir: join(deps.stateDir, "tirion"),
        ...(deps.env !== undefined ? { env: deps.env } : {}),
        ...(deps.tirionRunner !== undefined ? { runner: deps.tirionRunner } : {}),
      },
    });
  };

  return {
    scanWorkflowFor,
    repairWorkflowFor,
    gitGroupFor,
    clients: { github, sonar },
  };
}