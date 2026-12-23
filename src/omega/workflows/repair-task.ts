import { existsSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  agentStep,
  decisionStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  type AgentSpec,
  type AgentWorkflow,
  type JsonValue,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { assertNightopsRef } from "../../guards/branch-policy.ts";
import type { Redact } from "../../guards/redact.ts";
import { checkScope } from "../../guards/scope.ts";
import type { ScopeViolation } from "../../guards/scope.ts";
import { findSuppressions } from "../../guards/suppressions.ts";
import {
  claim,
  complete,
  type ClaimResult,
  type EffectRow,
} from "../../store/effects.ts";
import type { Ledger } from "../../store/ledger.ts";
import { attempts, tasks } from "../../store/repos.ts";
import type { TaskRow } from "../../store/repos.ts";
import type { Db } from "../../store/sqlite.ts";
import { buildGateComment, buildPullRequestBody } from "../../tools/github-body.ts";
import type { GateCondition as CommentCondition } from "../../tools/github-body.ts";
import type { GithubClient } from "../../tools/github.ts";
import {
  commitAll,
  createWorktree,
  diffNumstat,
  diffPatch,
  ensureClone,
  findCommitByTrailer,
  headSha as readHeadSha,
  lsRemote,
  runGit,
  NothingToCommitError,
  push,
  resetWorktree,
} from "../../tools/git.ts";
import { buildRepairPrompt } from "../../tools/prompt.ts";
import { recordGateResult } from "../../tools/sonar-gate.ts";
import type { SonarClient } from "../../tools/sonar.ts";
import {
  baselineFor,
  compareWithBaseline,
  runTests,
  storeBaseline,
} from "../../tools/tests.ts";
import {
  classifyOutcome,
  parseTirionResult,
  runTirion,
  type ShellSandbox,
  type TirionRunOptions,
  type TirionRunResult,
} from "../../tools/tirion.ts";
import {
  applyGuardianRule,
  buildGuardianAgentSpec,
  buildGuardianPrompt,
  parseGuardianOutput,
  type GuardianFacts,
  type GuardianOutput,
} from "../agents/guardian.ts";

export interface RepairGitGroup {
  worktreeRoot: string;
  cacheDir: string;
  /** HTTPS remote used to clone or fetch the cache before worktrees are created. */
  remoteUrl?: string;
  baseSha: string;
  branchName: string;
  env?: NodeJS.ProcessEnv;
  baseBranch?: string;
}

export interface RepairClients {
  gitGroup: RepairGitGroup;
  github: Pick<
    GithubClient,
    | "getPull"
    | "ensureDraftPull"
    | "markReady"
    | "ensureComment"
    | "closePull"
  > &
    Partial<Pick<GithubClient, "getRepo" | "getBranchSha" | "getCommitChecks">>;
  sonar: Pick<SonarClient, "awaitGate">;
}

export interface TirionSpawnOptions {
  binary?: string;
  binaryArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  passEnv?: string | readonly string[];
  shellSandbox?: ShellSandbox;
  allowNetwork?: string | readonly string[];
  killGraceSeconds?: number;
  resultDir?: string;
  runner?: (options: TirionRunOptions) => Promise<TirionRunResult>;
}

export interface EffectsPort {
  claim: typeof claim;
  complete: typeof complete;
}

export interface RepairTaskDeps {
  task: TaskRow;
  findings: RepairFinding[];
  ruleName: string;
  ruleDescription: string;
  model?: string;
  maxAttempts: number;
  maxDiffLines: number;
  maxFiles: number;
  sonarWaitMinutes: number;
  tirionTimeoutS: number;
  tirionMaxRequests: number;
  testCommand: string;
  /** Dependency install run once in a fresh worktree, e.g. `npm ci`. Skipped when empty. */
  installCommand?: string;
  /**
   * Off by default: NightOps PRs stay drafts for a person to review. When
   * false, mark_ready still posts the gate comment but does not flip the PR.
   */
  markReadyEnabled?: boolean;
  testTimeoutMs?: number;
  gitAuthorName?: string;
  gitAuthorEmail?: string;
  sonarPollIntervalMs?: number;
  baseBranch?: string;
  clients: RepairClients;
  ledger: Pick<Ledger, "write">;
  db: Db;
  effects?: EffectsPort;
  redact: Redact;
  clock: () => Date;
  tirion?: TirionSpawnOptions;
}

export interface RepairFinding {
  key: string;
  rule: string;
  type: "BUG" | "VULNERABILITY" | "CODE_SMELL";
  severity: "INFO" | "MINOR" | "MAJOR" | "CRITICAL" | "BLOCKER";
  file: string;
  line?: number;
  message: string;
  effortMin?: number;
}

export interface RepairTaskBundle {
  workflow: AgentWorkflow;
  agents: readonly AgentSpec[];
  tools: readonly ToolDefinition[];
  input: Record<string, JsonValue>;
  agentForNode: (nodeId: string) => string;
}

const FIVE_MINUTES_MS = 5 * 60_000;
const DEFAULT_TEST_TIMEOUT_MS = 20 * 60_000;
const DEFAULT_SONAR_POLL_MS = 20_000;
const NO_RETRY = { maxAttempts: 1 } as const;

function effectApi(deps: RepairTaskDeps): EffectsPort {
  return deps.effects ?? { claim, complete };
}

function nowIso(deps: RepairTaskDeps): string {
  return deps.clock().toISOString();
}

function claimEffect(
  deps: RepairTaskDeps,
  idemKey: string,
  kind: string,
  request: unknown,
): ClaimResult {
  return effectApi(deps).claim(deps.db, {
    idemKey,
    kind,
    taskId: deps.task.id,
    request,
    now: nowIso(deps),
  });
}

function completeEffect(deps: RepairTaskDeps, idemKey: string, result: unknown): void {
  effectApi(deps).complete(deps.db, idemKey, result, nowIso(deps));
}

function parseJson(value: string | null): unknown {
  if (value === null) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function storedOutput(row: EffectRow | undefined): JsonValue | undefined {
  if (row === undefined) return undefined;
  const parsed = parseJson(row.result_json);
  return parsed === undefined ? undefined : (parsed as JsonValue);
}

function commandOutput(update: Record<string, JsonValue>): JsonValue {
  return { omegaCommand: { goto: ["final"], update } };
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function parseStringArray(json: string): string[] {
  return stringArray(parseJson(json));
}

function violationText(violation: ScopeViolation): string {
  return JSON.stringify(violation);
}

function normalizeNumstatStatus(status: string): "A" | "M" | "D" | "R" {
  if (status.startsWith("A")) return "A";
  if (status.startsWith("D")) return "D";
  if (status.startsWith("R")) return "R";
  return "M";
}

function currentAttemptRow(deps: RepairTaskDeps) {
  const rows = attempts.listForTask(deps.db, deps.task.id);
  return rows.filter((row) => row.outcome === null).at(-1) ?? rows.at(-1);
}

function currentAttemptNumber(deps: RepairTaskDeps): number {
  const row = currentAttemptRow(deps);
  if (row?.n !== null && row?.n !== undefined) return row.n;
  return (freshTask(deps).attempts ?? 0) + 1;
}

function freshTask(deps: RepairTaskDeps): TaskRow {
  return tasks.get(deps.db, deps.task.id) ?? deps.task;
}

function updateTaskPr(
  deps: RepairTaskDeps,
  prNumber: number,
  headShaValue: string,
): void {
  deps.db
    .prepare(
      "UPDATE tasks SET pr_number = ?, head_sha = ?, updated_at = ? WHERE id = ?",
    )
    .run(prNumber, headShaValue, nowIso(deps), deps.task.id);
}

function updateTaskAttempts(
  deps: RepairTaskDeps,
  attemptCount: number,
  lastError: string | null,
): void {
  deps.db
    .prepare(
      "UPDATE tasks SET attempts = ?, last_error = ?, updated_at = ? WHERE id = ?",
    )
    .run(attemptCount, lastError, nowIso(deps), deps.task.id);
}

function setAttemptTirionPid(deps: RepairTaskDeps, pid: number): void {
  const attempt = currentAttemptRow(deps);
  if (attempt === undefined) return;
  deps.db.prepare("UPDATE attempts SET tirion_pid = ? WHERE id = ?").run(pid, attempt.id);
}

function setAttemptFeedback(deps: RepairTaskDeps, feedback: string): void {
  const attempt = currentAttemptRow(deps);
  if (attempt === undefined) return;
  deps.db.prepare("UPDATE attempts SET feedback = ? WHERE id = ?").run(feedback, attempt.id);
}

function buildFacts(input: {
  deps: RepairTaskDeps;
  testsPassed: boolean;
  testsSummary: string;
  regressions: string[];
  scopeOk: boolean;
  scopeViolations: string[];
  gateStatus: GuardianFacts["gateStatus"];
  gateRevisionMatchesHead: boolean;
  gateConditions: { metric: string; level: string }[];
  newIssuesCount: number;
}): GuardianFacts {
  return {
    findingKeys: input.deps.findings.map((finding) => finding.key),
    testsPassed: input.testsPassed,
    testsSummary: input.testsSummary,
    regressions: input.regressions,
    scopeOk: input.scopeOk,
    scopeViolations: input.scopeViolations,
    gateStatus: input.gateStatus,
    gateRevisionMatchesHead: input.gateRevisionMatchesHead,
    gateConditions: input.gateConditions,
    newIssuesCount: input.newIssuesCount,
    attempt: currentAttemptNumber(input.deps),
    maxAttempts: input.deps.maxAttempts,
  };
}

function parseFacts(json: string): GuardianFacts {
  const raw = parseJson(json);
  if (typeof raw !== "object" || raw === null) {
    throw new Error("guardian facts are not valid JSON");
  }
  const record = raw as Record<string, unknown>;
  const gateStatus =
    record.gateStatus === "OK" ||
    record.gateStatus === "ERROR" ||
    record.gateStatus === "TIMEOUT" ||
    record.gateStatus === "NONE"
      ? record.gateStatus
      : "NONE";
  return {
    findingKeys: stringArray(record.findingKeys),
    testsPassed: record.testsPassed === true,
    testsSummary: typeof record.testsSummary === "string" ? record.testsSummary : "",
    regressions: stringArray(record.regressions),
    scopeOk: record.scopeOk === true,
    scopeViolations: stringArray(record.scopeViolations),
    gateStatus,
    gateRevisionMatchesHead: record.gateRevisionMatchesHead === true,
    gateConditions: Array.isArray(record.gateConditions)
      ? record.gateConditions.flatMap((entry) => {
          if (typeof entry !== "object" || entry === null) return [];
          const condition = entry as Record<string, unknown>;
          return [
            {
              metric: typeof condition.metric === "string" ? condition.metric : "",
              level: typeof condition.level === "string" ? condition.level : "NONE",
            },
          ];
        })
      : [],
    newIssuesCount:
      typeof record.newIssuesCount === "number" ? record.newIssuesCount : 0,
    attempt: typeof record.attempt === "number" ? record.attempt : 1,
    maxAttempts: typeof record.maxAttempts === "number" ? record.maxAttempts : 1,
  };
}

function parseCommentConditions(json: string): CommentCondition[] {
  const parsed = parseJson(json);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const record = entry as Record<string, unknown>;
    const condition: CommentCondition = {
      metric: typeof record.metric === "string" ? record.metric : "",
      level: typeof record.level === "string" ? record.level : "NONE",
    };
    if (typeof record.actual === "string") condition.actual = record.actual;
    if (typeof record.threshold === "string") condition.threshold = record.threshold;
    return [condition];
  });
}

interface TerminalPayload {
  [key: string]: JsonValue;
}

function terminalOutput(payload: TerminalPayload): JsonValue {
  return commandOutput(payload);
}

/** Raised when the remote NightOps branch holds different content than the verified commit. */
export class BranchAlreadyPublishedError extends Error {
  constructor(branch: string) {
    super(
      `remote branch ${branch} already holds a different tree than the verified commit; refusing to push or force-push`,
    );
    this.name = "BranchAlreadyPublishedError";
  }
}

/**
 * Decide which commit the pull request should carry. A missing remote branch,
 * or one already at the local head, means "push the local head". A remote
 * branch from an earlier attempt is adopted only when its tree is
 * byte-identical to the verified local commit (so the test run that just
 * passed applies to it); anything else stops the attempt. Never force-pushes.
 */
export async function reconcileRemoteBranch(options: {
  worktree: string;
  branch: string;
  localHead: string;
  env: NodeJS.ProcessEnv;
  redact: Redact;
}): Promise<string> {
  const remoteHead = await lsRemote({
    dir: options.worktree,
    ref: `refs/heads/${options.branch}`,
    env: options.env,
    redact: options.redact,
  });
  if (remoteHead === undefined || remoteHead === options.localHead) return options.localHead;
  await runGit(["fetch", "--no-tags", "origin", `refs/heads/${options.branch}`], {
    cwd: options.worktree,
    env: options.env,
    redact: options.redact,
  });
  const treeOf = async (ref: string): Promise<string> =>
    (
      await runGit(["rev-parse", "--verify", "--end-of-options", `${ref}^{tree}`], {
        cwd: options.worktree,
        env: options.env,
        redact: options.redact,
      })
    ).stdout.trim();
  const [localTree, remoteTree] = await Promise.all([
    treeOf(options.localHead),
    treeOf(remoteHead),
  ]);
  if (localTree !== remoteTree) throw new BranchAlreadyPublishedError(options.branch);
  return remoteHead;
}

export function buildRepairTaskWorkflow(deps: RepairTaskDeps): RepairTaskBundle {
  const gitGroup = deps.clients.gitGroup;
  const gitEnv = gitGroup.env ?? process.env;
  const testTimeoutMs = deps.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;

  const prepareWorktree = tool<Record<string, never>, JsonValue>({
    name: "prepare_worktree",
    description: "Create or reset the isolated task worktree at the base SHA.",
    inputSchema: {},
    execute: async () => {
      const attempt = currentAttemptNumber(deps);
      const idemKey = `worktree:${deps.task.id}:${attempt}`;
      const claimed = claimEffect(deps, idemKey, "git.prepare_worktree", {
        branch: gitGroup.branchName,
      });
      if (claimed.status === "already_done") {
        const stored = storedOutput(claimed.row);
        if (stored !== undefined) return stored;
      }

      let baseSha = gitGroup.baseSha.trim();
      let baseBranch = gitGroup.baseBranch ?? deps.baseBranch ?? "main";
      if (baseSha === "") {
        const github = deps.clients.github;
        if (github.getRepo === undefined || github.getBranchSha === undefined) {
          throw new Error("repair workflow cannot resolve the base SHA without GitHub reads");
        }
        const repo = await github.getRepo();
        baseBranch = gitGroup.baseBranch ?? deps.baseBranch ?? repo.defaultBranch;
        const resolved = await github.getBranchSha(baseBranch);
        if (resolved === undefined) {
          throw new Error(`base branch ${baseBranch} has no head SHA`);
        }
        baseSha = resolved;
      }

      if (gitGroup.remoteUrl !== undefined) {
        await ensureClone({
          remoteUrl: gitGroup.remoteUrl,
          cacheDir: gitGroup.cacheDir,
          env: gitEnv,
        });
      }

      const worktree = resolve(gitGroup.worktreeRoot, deps.task.id);
      if (existsSync(join(worktree, ".git"))) {
        await resetWorktree({
          worktreeRoot: gitGroup.worktreeRoot,
          worktree,
          baseSha,
          cacheDir: gitGroup.cacheDir,
          env: gitEnv,
          redact: deps.redact,
        });
      } else {
        await createWorktree({
          cacheDir: gitGroup.cacheDir,
          worktreeRoot: gitGroup.worktreeRoot,
          taskId: deps.task.id,
          branch: gitGroup.branchName,
          baseSha,
          env: gitEnv,
          redact: deps.redact,
        });
      }

      if (
        deps.installCommand !== undefined &&
        deps.installCommand.trim() !== "" &&
        !existsSync(join(worktree, "node_modules"))
      ) {
        const install = await runTests({
          cwd: worktree,
          command: deps.installCommand,
          timeoutMs: testTimeoutMs,
          env: process.env,
          redact: deps.redact,
        });
        if (!install.passed) {
          throw new Error(
            `dependency install failed (exit ${install.exitCode}, timedOut ${install.timedOut}): ${install.stderrTail.slice(-300)}`,
          );
        }
      }

      const output = {
        worktree,
        baseSha,
        branchName: gitGroup.branchName,
        baseBranch,
      };
      completeEffect(deps, idemKey, output);
      return output;
    },
  });

  const baselineTests = tool<{ baseSha: string; worktree: string }, JsonValue>({
    name: "baseline_tests",
    description: "Run or reuse the cached baseline test result for the base SHA.",
    inputSchema: { baseSha: "string", worktree: "string" },
    execute: async ({ baseSha, worktree }) => {
      const attempt = currentAttemptNumber(deps);
      const idemKey = `baseline:${deps.task.id}:${attempt}`;
      const claimed = claimEffect(deps, idemKey, "tests.baseline", { baseSha });
      if (claimed.status === "already_done") {
        const stored = storedOutput(claimed.row);
        if (stored !== undefined) return stored;
      }

      const existing = baselineFor({
        db: deps.db,
        baseSha,
        testCommand: deps.testCommand,
      });
      if (existing !== undefined) {
        const output = {
          passed: existing.passed === 1,
          baselineKnown: existing.passed !== null,
          summaryLine: null,
          cached: true,
        };
        completeEffect(deps, idemKey, output);
        return output;
      }

      const outcome = await runTests({
        cwd: worktree,
        command: deps.testCommand,
        timeoutMs: testTimeoutMs,
        env: gitEnv,
        redact: deps.redact,
      });
      storeBaseline({
        db: deps.db,
        baseSha,
        testCommand: deps.testCommand,
        outcome,
      });
      const output = {
        passed: outcome.passed,
        baselineKnown: true,
        summaryLine: outcome.summaryLine ?? null,
        failingNames: outcome.failingNames,
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        cached: false,
      };
      completeEffect(deps, idemKey, output);
      return output;
    },
  });

  const tirionFix = tool<{ baseSha: string; worktree: string }, JsonValue>({
    name: "tirion_fix",
    description: "Delegate the minimal repair to a bounded headless Tirion run.",
    inputSchema: { baseSha: "string", worktree: "string" },
    execute: async ({ baseSha, worktree }) => {
      const attempt = currentAttemptNumber(deps);
      const idemKey = `tirion:${deps.task.id}:${attempt}`;
      const claimed = claimEffect(deps, idemKey, "tirion.fix", {
        baseSha,
        rule: deps.ruleName,
      });
      if (claimed.status === "already_done") {
        const stored = storedOutput(claimed.row);
        if (stored !== undefined) return stored;
      }

      const resultDir =
        deps.tirion?.resultDir ??
        resolve(deps.clients.gitGroup.worktreeRoot, "..", "tirion");
      mkdirSync(resultDir, { recursive: true });
      const resultFile = join(resultDir, `${deps.task.id}-${attempt}.json`);

      const fromResult = (result: TirionRunResult): TerminalPayload => ({
        action: result.action.action,
        reason: result.action.reason,
        sessionId: result.result?.sessionId ?? null,
        exitCode: result.result?.exitCode ?? result.exitCode,
        classification: result.result?.classification ?? "unknown",
        costUsd: result.result?.costUsd ?? null,
        finalText: result.result?.finalText ?? "",
        stderrTail: result.stderrTail,
      });

      if (claimed.status === "already_intent") {
        try {
          const saved = parseTirionResult(await readFile(resultFile, "utf8"));
          const action = classifyOutcome(
            saved.exitCode,
            saved.classification,
            saved.status,
          );
          const output = fromResult({
            result: saved,
            action,
            exitCode: saved.exitCode,
            stderrTail: "",
          });
          completeEffect(deps, idemKey, output);
          return output;
        } catch {
          // No complete result survived the crash; run Tirion again below.
        }
      }

      const prompt = buildRepairPrompt({
        findings: deps.findings,
        ruleName: deps.ruleName,
        ruleDescription: deps.ruleDescription,
        baseSha,
        constraints: {
          maxFiles: deps.maxFiles,
          maxDiffLines: deps.maxDiffLines,
        },
      });

      let spawnedPid: number | undefined;
      const runner = deps.tirion?.runner ?? runTirion;
      try {
        const result = await runner({
          prompt,
          worktree,
          resultFile,
          timeoutSeconds: deps.tirionTimeoutS,
          maxModelRequests: deps.tirionMaxRequests,
          ...(deps.tirion?.binary !== undefined ? { binary: deps.tirion.binary } : {}),
          ...(deps.tirion?.binaryArgs !== undefined
            ? { binaryArgs: deps.tirion.binaryArgs }
            : {}),
          cwd: worktree,
          env: deps.tirion?.env ?? gitEnv,
          ...(deps.tirion?.passEnv !== undefined ? { passEnv: deps.tirion.passEnv } : {}),
          shellSandbox: deps.tirion?.shellSandbox ?? "required",
          ...(deps.tirion?.allowNetwork !== undefined
            ? { allowNetwork: deps.tirion.allowNetwork }
            : {}),
          ...(deps.tirion?.killGraceSeconds !== undefined
            ? { killGraceSeconds: deps.tirion.killGraceSeconds }
            : {}),
          onSpawn: (pid) => {
            spawnedPid = pid;
            setAttemptTirionPid(deps, pid);
          },
          redact: deps.redact,
        });
        if (result.result !== null) {
          const attemptRow = currentAttemptRow(deps);
          if (attemptRow !== undefined) {
            attempts.setTirion(deps.db, attemptRow.id, {
              sessionId: result.result.sessionId,
              pid: spawnedPid ?? 0,
              costUsd: result.result.costUsd,
            });
          }
        }
        const output = fromResult(result);
        completeEffect(deps, idemKey, output);
        return output;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const output: TerminalPayload = {
          action: "attempt_failed",
          reason: "spawn_error",
          sessionId: null,
          exitCode: 1,
          classification: "spawn_error",
          costUsd: null,
          finalText: "",
          error: deps.redact(message),
        };
        completeEffect(deps, idemKey, output);
        return output;
      }
    },
  });

  const localVerify = tool<
    {
      tirionAction: string;
      tirionReason: string;
      baseSha: string;
      worktree: string;
    },
    JsonValue
  >({
    name: "local_verify",
    description: "Run tests, the scope guard and suppression checks on the repair.",
    inputSchema: {
      tirionAction: "string",
      tirionReason: "string",
      baseSha: "string",
      worktree: "string",
    },
    execute: async ({ tirionAction, tirionReason, baseSha, worktree }) => {
      const attempt = currentAttemptNumber(deps);
      const idemKey = `verify:${deps.task.id}:${attempt}`;
      const claimed = claimEffect(deps, idemKey, "repair.local_verify", {
        tirionAction,
      });
      if (claimed.status === "already_done") {
        const stored = storedOutput(claimed.row);
        if (stored !== undefined) return stored;
      }

      if (tirionAction === "needs_human") {
        const output: TerminalPayload = {
          decision: "needs_human",
          taskState: "needs_human",
          reason: tirionReason,
          testsPassed: false,
          testsSummary: "Tirion requires a human decision.",
          regressions: [],
          scopeOk: false,
          scopeViolations: [],
        };
        completeEffect(deps, idemKey, output);
        return output;
      }
      if (tirionAction === "retry_later") {
        const output: TerminalPayload = {
          decision: "retry_later",
          taskState: "queued",
          reason: tirionReason,
          retryable: true,
          consumeAttempt: false,
          testsPassed: false,
          testsSummary: "Tirion connection was lost; retry later.",
          regressions: [],
          scopeOk: false,
          scopeViolations: [],
        };
        completeEffect(deps, idemKey, output);
        return output;
      }

      const outcome = await runTests({
        cwd: worktree,
        command: deps.testCommand,
        timeoutMs: testTimeoutMs,
        env: gitEnv,
        redact: deps.redact,
      });
      const baseline = baselineFor({
        db: deps.db,
        baseSha,
        testCommand: deps.testCommand,
      });
      const comparison = compareWithBaseline(outcome, baseline);
      const numstat = await diffNumstat(worktree, baseSha, gitEnv, deps.redact);
      const patch = await diffPatch(worktree, baseSha, gitEnv, deps.redact);
      const scope = checkScope({
        numstat: numstat.map((entry) => ({
          path: entry.path,
          added: entry.added,
          removed: entry.removed,
          status: normalizeNumstatStatus(entry.status),
        })),
        patch,
        limits: { maxDiffLines: deps.maxDiffLines, maxFiles: deps.maxFiles },
      });
      const suppressions = findSuppressions(patch);
      const testsPassed =
        outcome.passed &&
        (comparison.baselineUnknown || comparison.regressions.length === 0);
      const scopeOk = scope.ok;
      const decision = testsPassed && scopeOk ? "publish" : "local_fail";
      const testsSummary =
        outcome.summaryLine ??
        (outcome.passed
          ? "tests passed"
          : `tests failed (exit ${outcome.exitCode ?? "unknown"})`);
      const output: TerminalPayload = {
        decision,
        testsPassed,
        testsSummary,
        regressions: comparison.regressions,
        regressionsJson: JSON.stringify(comparison.regressions),
        scopeOk,
        scopeViolations: scope.violations.map(violationText),
        scopeViolationsJson: JSON.stringify(scope.violations.map(violationText)),
        suppressionCount: suppressions.length,
        diff: {
          files: numstat.length,
          added: numstat.reduce((total, entry) => total + entry.added, 0),
          removed: numstat.reduce((total, entry) => total + entry.removed, 0),
        },
        changed: numstat.length > 0,
        failingNames: outcome.failingNames,
        baselineUnknown: comparison.baselineUnknown,
        tirionAction,
      };
      deps.ledger.write({
        agent: "Guardian",
        step: "local_verify",
        event: "repair.local_verified",
        level: decision === "publish" ? "info" : "warn",
        taskId: deps.task.id,
        data: {
          decision,
          testsPassed,
          scopeOk,
          violations: scope.violations.length,
          regressions: comparison.regressions.length,
        },
      });
      completeEffect(deps, idemKey, output);
      return output;
    },
  });

  const publish = tool<
    {
      baseSha: string;
      worktree: string;
      branchName: string;
      baseBranch: string;
      testsSummary: string;
      tirionSessionId: string;
    },
    JsonValue
  >({
    name: "publish",
    description: "Commit, push the NightOps branch and open a draft pull request.",
    inputSchema: {
      baseSha: "string",
      worktree: "string",
      branchName: "string",
      baseBranch: "string",
      testsSummary: "string",
      tirionSessionId: "string",
    },
    execute: async (input) => {
      const attempt = currentAttemptNumber(deps);
      const idemKey = `publish:${deps.task.id}:${attempt}`;
      const claimed = claimEffect(deps, idemKey, "repair.publish", {
        branch: input.branchName,
      });
      if (claimed.status === "already_done") {
        const stored = storedOutput(claimed.row);
        if (stored !== undefined) return stored;
      }

      assertNightopsRef(input.branchName);
      let head = await findCommitByTrailer({
        worktree: input.worktree,
        taskId: deps.task.id,
        sinceSha: input.baseSha,
        env: gitEnv,
        redact: deps.redact,
      });
      if (head === undefined) {
        try {
          head = await commitAll({
            worktree: input.worktree,
            message: deps.task.title ?? `NightOps repair: ${deps.ruleName}`,
            taskId: deps.task.id,
            attempt,
            authorName: deps.gitAuthorName ?? "NightOps",
            authorEmail: deps.gitAuthorEmail ?? "nightops@example.invalid",
            env: gitEnv,
            redact: deps.redact,
          });
        } catch (error) {
          if (!(error instanceof NothingToCommitError)) throw error;
          head = await findCommitByTrailer({
            worktree: input.worktree,
            taskId: deps.task.id,
            sinceSha: input.baseSha,
            env: gitEnv,
            redact: deps.redact,
          });
          if (head === undefined) throw error;
        }
      }
      const localHead = head ?? (await readHeadSha(input.worktree, "HEAD", gitEnv));
      const headShaValue = await reconcileRemoteBranch({
        worktree: input.worktree,
        branch: input.branchName,
        localHead,
        env: gitEnv,
        redact: deps.redact,
      });
      if (headShaValue === localHead) {
        await push({
          worktree: input.worktree,
          branch: input.branchName,
          env: gitEnv,
          redact: deps.redact,
        });
      }

      const title = deps.task.title ?? `NightOps: ${deps.ruleName}`;
      const body = buildPullRequestBody({
        taskId: deps.task.id,
        attempt,
        findings: deps.findings,
        ruleName: deps.ruleName,
        summary: title,
        testsSummary: input.testsSummary,
        tirionSessionId: input.tirionSessionId,
        headSha: headShaValue,
      });
      const pull = await deps.clients.github.ensureDraftPull({
        branch: input.branchName,
        base: input.baseBranch,
        title,
        body,
        taskId: deps.task.id,
      });
      updateTaskPr(deps, pull.pull.number, headShaValue);
      const output = {
        prNumber: pull.pull.number,
        headSha: headShaValue,
        branchName: input.branchName,
        baseBranch: input.baseBranch,
      };
      completeEffect(deps, idemKey, output);
      return output;
    },
  });

  const awaitSonar = tool<
    {
      prNumber: number;
      headSha: string;
      testsPassed: boolean;
      testsSummary: string;
      regressionsJson: string;
      scopeOk: boolean;
      scopeViolationsJson: string;
    },
    JsonValue
  >({
    name: "await_sonar",
    description: "Wait for the SHA-bound SonarQube gate and build Guardian facts.",
    inputSchema: {
      prNumber: "number",
      headSha: "string",
      testsPassed: "boolean",
      testsSummary: "string",
      regressionsJson: "string",
      scopeOk: "boolean",
      scopeViolationsJson: "string",
    },
    execute: async (input) => {
      const attempt = currentAttemptNumber(deps);
      const idemKey = `sonar:${deps.task.id}:${input.prNumber}:${input.headSha}`;
      const claimed = claimEffect(deps, idemKey, "sonar.await_gate", {
        prNumber: input.prNumber,
        headSha: input.headSha,
      });
      if (claimed.status === "already_done") {
        const stored = storedOutput(claimed.row);
        if (stored !== undefined) return stored;
      }

      const github = deps.clients.github;
      const gate = await deps.clients.sonar.awaitGate({
        prNumber: input.prNumber,
        headSha: input.headSha,
        timeoutMs: deps.sonarWaitMinutes * 60_000,
        pollIntervalMs: deps.sonarPollIntervalMs ?? DEFAULT_SONAR_POLL_MS,
        readHeadSha: async () => (await github.getPull(input.prNumber)).headSha,
        ...(github.getCommitChecks !== undefined
          ? {
              githubCheck: async (headShaValue: string) => {
                const checks = await github.getCommitChecks?.(headShaValue);
                if (checks === undefined) return undefined;
                const run =
                  checks.checkRuns.find((entry) => /sonar/i.test(entry.name)) ??
                  checks.checkRuns[0];
                if (run === undefined) return undefined;
                return {
                  name: run.name,
                  status: run.status,
                  conclusion: run.conclusion,
                };
              },
            }
          : {}),
      });
      recordGateResult(deps.db, {
        taskId: deps.task.id,
        prNumber: input.prNumber,
        gate,
      });

      const conditions = gate.conditions.map((condition) => ({
        metric: condition.metric,
        level: condition.level,
        actual: condition.actual ?? null,
        threshold: condition.threshold ?? null,
      }));
      const facts = buildFacts({
        deps,
        testsPassed: input.testsPassed,
        testsSummary: input.testsSummary,
        regressions: parseStringArray(input.regressionsJson),
        scopeOk: input.scopeOk,
        scopeViolations: parseStringArray(input.scopeViolationsJson),
        gateStatus: gate.status,
        gateRevisionMatchesHead:
          gate.revision !== undefined && gate.revision === input.headSha,
        gateConditions: gate.conditions.map((condition) => ({
          metric: condition.metric,
          level: condition.level,
        })),
        newIssuesCount: gate.newIssues.length,
      });
      const output = {
        gateStatus: gate.status,
        revision: gate.revision ?? null,
        conditionsJson: JSON.stringify(conditions),
        newIssuesCount: gate.newIssues.length,
        factsJson: buildGuardianPrompt(facts),
        prNumber: input.prNumber,
        headSha: input.headSha,
        gateReason: gate.reason,
        attempt,
      };
      completeEffect(deps, idemKey, output);
      return output;
    },
  });

  const guardianAgent = buildGuardianAgentSpec(deps.model ?? "echo");

  const guardianRule = tool<
    {
      factsJson: string;
      guardianText: string;
      prNumber: number;
      headSha: string;
      gateStatus: string;
      conditionsJson: string;
      newIssuesCount: number;
    },
    JsonValue
  >({
    name: "guardian_rule",
    description: "Apply the deterministic Guardian safety rule to the model verdict.",
    inputSchema: {
      factsJson: "string",
      guardianText: "string",
      prNumber: "number",
      headSha: "string",
      gateStatus: "string",
      conditionsJson: "string",
      newIssuesCount: "number",
    },
    execute: (input) => {
      const attempt = currentAttemptNumber(deps);
      const idemKey = `guardian:${deps.task.id}:${attempt}`;
      const claimed = claimEffect(deps, idemKey, "guardian.decide", {
        headSha: input.headSha,
      });
      if (claimed.status === "already_done") {
        const stored = storedOutput(claimed.row);
        if (stored !== undefined) return stored;
      }

      const facts = parseFacts(input.factsJson);
      const parsed = parseGuardianOutput(input.guardianText);
      const modelOutput: GuardianOutput = parsed.ok
        ? parsed.value
        : { verdict: "abandon", reasons: ["invalid_guardian_output"] };
      const applied = applyGuardianRule(facts, modelOutput);
      setAttemptFeedback(
        deps,
        applied.feedbackForFixer ?? applied.reasons.join("; "),
      );
      const output = {
        decision: applied.verdict,
        verdict: applied.verdict,
        reasons: applied.reasons,
        feedbackForFixer: applied.feedbackForFixer ?? null,
        factsJson: input.factsJson,
        prNumber: input.prNumber,
        headSha: input.headSha,
        gateStatus: input.gateStatus,
        conditionsJson: input.conditionsJson,
        newIssuesCount: input.newIssuesCount,
      };
      completeEffect(deps, idemKey, output);
      return output;
    },
  });

  const markReady = tool<
    {
      prNumber: number;
      headSha: string;
      gateStatus: string;
      conditionsJson: string;
      newIssuesCount: number;
    },
    JsonValue
  >({
    name: "mark_ready",
    description: "Mark the draft PR ready and post the gate comment.",
    inputSchema: {
      prNumber: "number",
      headSha: "string",
      gateStatus: "string",
      conditionsJson: "string",
      newIssuesCount: "number",
    },
    returnsCommand: true,
    execute: async (input) => {
      const idemKey = `ready:${deps.task.id}:${input.prNumber}:${input.headSha}`;
      const claimed = claimEffect(deps, idemKey, "github.mark_ready", {
        prNumber: input.prNumber,
        headSha: input.headSha,
      });
      if (claimed.status !== "already_done") {
        if (deps.markReadyEnabled === true) {
          await deps.clients.github.markReady({
            number: input.prNumber,
            expectedHeadSha: input.headSha,
          });
        }
        await deps.clients.github.ensureComment({
          number: input.prNumber,
          kind: "gate",
          headSha: input.headSha,
          body: buildGateComment({
            status: input.gateStatus,
            revision: input.headSha,
            conditions: parseCommentConditions(input.conditionsJson),
            newIssuesCount: input.newIssuesCount,
          }),
        });
      }
      const stored = storedOutput(claimed.row);
      const payload: TerminalPayload =
        claimed.status === "already_done" && stored !== undefined
          ? (stored as TerminalPayload)
          : {
              taskState: "ready_for_review",
              decision: "accept",
              prNumber: input.prNumber,
              headSha: input.headSha,
              gateStatus: input.gateStatus,
            };
      if (claimed.status !== "already_done") {
        completeEffect(deps, idemKey, payload);
      }
      return terminalOutput(payload);
    },
  });

  const recordRetry = tool<Record<string, never>, JsonValue>({
    name: "record_retry",
    description: "Record a retryable failure or abandon after the attempt budget.",
    inputSchema: {},
    returnsCommand: true,
    execute: () => {
      const attempt = currentAttemptNumber(deps);
      const idemKey = `retry:${deps.task.id}:${attempt}`;
      const claimed = claimEffect(deps, idemKey, "repair.record_retry", {});
      const stored = storedOutput(claimed.row);
      if (claimed.status === "already_done" && stored !== undefined) {
        return terminalOutput(stored as TerminalPayload);
      }

      const task = freshTask(deps);
      const attemptsSoFar = task.attempts ?? 0;
      const nextAttempts = attemptsSoFar + 1;
      const retryable = nextAttempts < deps.maxAttempts;
      updateTaskAttempts(
        deps,
        nextAttempts,
        retryable ? "local_verification_failed" : "attempt_budget_exhausted",
      );
      const payload: TerminalPayload = {
        taskState: retryable ? "failed" : "abandoned",
        decision: retryable ? "retry" : "abandon",
        retryable,
        attemptsUsed: nextAttempts,
        maxAttempts: deps.maxAttempts,
        reason: retryable ? "attempt_failed" : "attempt_budget_exhausted",
      };
      deps.ledger.write({
        agent: "Conductor",
        step: "record_retry",
        event: retryable ? "repair.retry_recorded" : "repair.abandoned",
        level: retryable ? "warn" : "error",
        taskId: deps.task.id,
        data: {
          attemptsUsed: nextAttempts,
          maxAttempts: deps.maxAttempts,
          reason: payload.reason,
        },
      });
      completeEffect(deps, idemKey, payload);
      return terminalOutput(payload);
    },
  });

  const closePr = tool<Record<string, never>, JsonValue>({
    name: "close_pr",
    description: "Close the pull request and record the abandon reason.",
    inputSchema: {},
    returnsCommand: true,
    execute: async () => {
      const attempt = currentAttemptNumber(deps);
      const idemKey = `abandon:${deps.task.id}:${attempt}`;
      const claimed = claimEffect(deps, idemKey, "github.close_pr", {});
      const stored = storedOutput(claimed.row);
      if (claimed.status === "already_done" && stored !== undefined) {
        return terminalOutput(stored as TerminalPayload);
      }

      const task = freshTask(deps);
      const reason = task.last_error ?? "abandoned";
      const prNumber = task.pr_number;
      if (prNumber !== null) {
        await deps.clients.github.closePull(prNumber);
        const headShaValue = task.head_sha ?? "";
        await deps.clients.github.ensureComment({
          number: prNumber,
          kind: "abandon",
          headSha: headShaValue,
          body: `NightOps abandoned this repair.\n\nReason: ${reason}`,
        });
      }
      const payload: TerminalPayload = {
        taskState: "abandoned",
        decision: "abandon",
        prNumber,
        reason,
      };
      completeEffect(deps, idemKey, payload);
      return terminalOutput(payload);
    },
  });

  const workflow = defineWorkflow({
    id: "repair-task",
    name: "Repair one task attempt",
    steps: [
      inputStep(),
      toolStep("prepare_worktree", "prepare_worktree", {
        arguments: {},
        config: { timeout: FIVE_MINUTES_MS },
      }),
      toolStep("baseline_tests", "baseline_tests", {
        arguments: {
          baseSha: "{{nodes.prepare_worktree.content.baseSha}}",
          worktree: "{{nodes.prepare_worktree.content.worktree}}",
        },
        config: { timeout: FIVE_MINUTES_MS },
      }),
      toolStep("tirion_fix", "tirion_fix", {
        arguments: {
          baseSha: "{{nodes.prepare_worktree.content.baseSha}}",
          worktree: "{{nodes.prepare_worktree.content.worktree}}",
        },
        config: { timeout: deps.tirionTimeoutS * 1000 + 30_000 },
        retry: NO_RETRY,
      }),
      toolStep("local_verify", "local_verify", {
        arguments: {
          tirionAction: "{{nodes.tirion_fix.content.action}}",
          tirionReason: "{{nodes.tirion_fix.content.reason}}",
          baseSha: "{{nodes.prepare_worktree.content.baseSha}}",
          worktree: "{{nodes.prepare_worktree.content.worktree}}",
        },
        config: { timeout: FIVE_MINUTES_MS },
      }),
      decisionStep("route", { inputFrom: "nodes.local_verify.content" }),
      toolStep("publish", "publish", {
        arguments: {
          baseSha: "{{nodes.prepare_worktree.content.baseSha}}",
          worktree: "{{nodes.prepare_worktree.content.worktree}}",
          branchName: "{{nodes.prepare_worktree.content.branchName}}",
          baseBranch: "{{nodes.prepare_worktree.content.baseBranch}}",
          testsSummary: "{{nodes.local_verify.content.testsSummary}}",
          tirionSessionId: "{{nodes.tirion_fix.content.sessionId}}",
        },
        config: { timeout: FIVE_MINUTES_MS },
        retry: NO_RETRY,
      }),
      toolStep("await_sonar", "await_sonar", {
        arguments: {
          prNumber: "{{nodes.publish.content.prNumber}}",
          headSha: "{{nodes.publish.content.headSha}}",
          testsPassed: "{{nodes.local_verify.content.testsPassed}}",
          testsSummary: "{{nodes.local_verify.content.testsSummary}}",
          regressionsJson: "{{nodes.local_verify.content.regressionsJson}}",
          scopeOk: "{{nodes.local_verify.content.scopeOk}}",
          scopeViolationsJson: "{{nodes.local_verify.content.scopeViolationsJson}}",
        },
        config: { timeout: deps.sonarWaitMinutes * 60_000 + 60_000 },
        retry: NO_RETRY,
      }),
      agentStep("guardian", guardianAgent, {
        input: "{{nodes.await_sonar.content.factsJson}}",
        config: { timeout: FIVE_MINUTES_MS },
      }),
      toolStep("guardian_rule", "guardian_rule", {
        arguments: {
          factsJson: "{{nodes.await_sonar.content.factsJson}}",
          guardianText: "{{nodes.guardian.content}}",
          prNumber: "{{nodes.await_sonar.content.prNumber}}",
          headSha: "{{nodes.await_sonar.content.headSha}}",
          gateStatus: "{{nodes.await_sonar.content.gateStatus}}",
          conditionsJson: "{{nodes.await_sonar.content.conditionsJson}}",
          newIssuesCount: "{{nodes.await_sonar.content.newIssuesCount}}",
        },
        config: { timeout: FIVE_MINUTES_MS },
      }),
      decisionStep("decide", { inputFrom: "nodes.guardian_rule.content" }),
      toolStep("mark_ready", "mark_ready", {
        arguments: {
          prNumber: "{{nodes.guardian_rule.content.prNumber}}",
          headSha: "{{nodes.guardian_rule.content.headSha}}",
          gateStatus: "{{nodes.guardian_rule.content.gateStatus}}",
          conditionsJson: "{{nodes.guardian_rule.content.conditionsJson}}",
          newIssuesCount: "{{nodes.guardian_rule.content.newIssuesCount}}",
        },
        config: { timeout: FIVE_MINUTES_MS },
        retry: NO_RETRY,
      }),
      toolStep("record_retry", "record_retry", {
        arguments: {},
        config: { timeout: FIVE_MINUTES_MS },
      }),
      toolStep("close_pr", "close_pr", {
        arguments: {},
        config: { timeout: FIVE_MINUTES_MS },
      }),
      outputStep("final"),
    ],
    edges: [
      workflowEdge("input", "prepare_worktree"),
      workflowEdge("prepare_worktree", "baseline_tests"),
      workflowEdge("baseline_tests", "tirion_fix"),
      workflowEdge("tirion_fix", "local_verify"),
      workflowEdge("local_verify", "route"),
      workflowEdge("route", "publish", {
        kind: "branch",
        condition: { path: "output.decision", equals: "publish" },
      }),
      workflowEdge("route", "record_retry", {
        kind: "branch",
        condition: { path: "output.decision", equals: "local_fail" },
      }),
      workflowEdge("route", "close_pr", {
        kind: "branch",
        condition: { path: "output.decision", equals: "abandon" },
      }),
      workflowEdge("route", "final", {
        id: "route-needs-human-final",
        kind: "branch",
        condition: { path: "output.decision", equals: "needs_human" },
      }),
      workflowEdge("route", "final", {
        id: "route-retry-later-final",
        kind: "branch",
        condition: { path: "output.decision", equals: "retry_later" },
      }),
      workflowEdge("publish", "await_sonar"),
      workflowEdge("await_sonar", "guardian"),
      workflowEdge("guardian", "guardian_rule"),
      workflowEdge("guardian_rule", "decide"),
      workflowEdge("decide", "mark_ready", {
        kind: "branch",
        condition: { path: "output.decision", equals: "accept" },
      }),
      workflowEdge("decide", "record_retry", {
        kind: "branch",
        condition: { path: "output.decision", equals: "retry" },
      }),
      workflowEdge("decide", "close_pr", {
        kind: "branch",
        condition: { path: "output.decision", equals: "abandon" },
      }),
      workflowEdge("mark_ready", "final"),
      workflowEdge("record_retry", "final"),
      workflowEdge("close_pr", "final"),
    ],
  }).workflow;

  return {
    workflow,
    agents: [guardianAgent],
    tools: [
      prepareWorktree,
      baselineTests,
      tirionFix,
      localVerify,
      publish,
      awaitSonar,
      guardianRule,
      markReady,
      recordRetry,
      closePr,
    ],
    input: { taskId: deps.task.id },
    agentForNode: (nodeId: string) => {
      if (nodeId === "guardian") return "Guardian";
      if (nodeId === "tirion_fix") return "Fixer";
      if (nodeId === "publish" || nodeId === "mark_ready" || nodeId === "close_pr") {
        return "Publisher";
      }
      return "Scout";
    },
  };
}