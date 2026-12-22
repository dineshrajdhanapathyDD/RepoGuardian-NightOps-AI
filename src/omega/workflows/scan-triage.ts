import {
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentSpec,
  type AgentWorkflow,
  type JsonValue,
  type ToolDefinition,
} from "@future-agi/omega-core";
import type { Ledger } from "../../store/ledger.ts";
import { findings as findingsRepo, tasks } from "../../store/repos.ts";
import type { Db } from "../../store/sqlite.ts";
import {
  defaultPrefilterConfig,
  onePerFile,
  prefilter,
  taskIdemKey,
  type Finding,
  type PrefilterConfig,
  type PrefilterSkip,
} from "../../tools/prefilter.ts";
import {
  buildTriageAgentSpec,
  buildTriagePrompt,
  fallbackTriage,
  parseTriageOutput,
  triageDecision,
  type TriageOutput,
} from "../agents/triage.ts";

export interface ScanTriageDeps {
  model: string;
  findingsLimit: number;
  listIssues: (options?: { maxIssues?: number }) => Promise<{
    findings: Finding[];
    total: number;
    truncated: boolean;
  }>;
  db: Db;
  ledger: Pick<Ledger, "write">;
  repo: string;
  shiftId: string;
  clock?: () => Date;
  maxTasksPerShift?: number;
  maxAttemptsPerTask?: number;
  prefilterConfig?: PrefilterConfig;
  openPrFindingKeys?: ReadonlySet<string>;
  openPrFiles?: ReadonlySet<string>;
  abandonedCounts?: ReadonlyMap<string, number>;
}

export interface ScanTriageBundle {
  workflow: AgentWorkflow;
  agents: readonly AgentSpec[];
  tools: readonly ToolDefinition[];
  input: Record<string, JsonValue>;
  agentForNode: (nodeId: string) => string;
}

const DEFAULT_MAX_TASKS_PER_SHIFT = 40;
const DEFAULT_MAX_ATTEMPTS_PER_TASK = 1;

function isTestPath(file: string): boolean {
  const normalized = file.replace(/\\/g, "/");
  return (
    /(^|\/)(test|tests)\//.test(normalized) ||
    /\.(?:test|spec)\.[^/]+$/.test(normalized)
  );
}

function isLibPath(file: string): boolean {
  const normalized = file.replace(/\\/g, "/");
  return /(^|\/)lib\//.test(normalized);
}

/** Keep prefilter ordering, but put lib findings before test findings (design section 18). */
function libBeforeTest(candidates: readonly Finding[]): Finding[] {
  const lib: Finding[] = [];
  const other: Finding[] = [];
  const test: Finding[] = [];
  for (const finding of candidates) {
    if (isLibPath(finding.file)) lib.push(finding);
    else if (isTestPath(finding.file)) test.push(finding);
    else other.push(finding);
  }
  return [...lib, ...other, ...test];
}

function prefilterConfigFor(deps: ScanTriageDeps): PrefilterConfig {
  const base = deps.prefilterConfig ?? defaultPrefilterConfig();
  const denyGlobs = [...new Set([...base.denyGlobs, "docs/**"])];
  return { ...base, denyGlobs };
}

function nowIso(deps: ScanTriageDeps): string {
  return (deps.clock ?? (() => new Date()))().toISOString();
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function parseCandidates(value: string): Finding[] {
  const parsed = parseJson(value);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is Finding => {
    if (typeof entry !== "object" || entry === null) return false;
    const record = entry as Record<string, unknown>;
    return typeof record.key === "string" && typeof record.rule === "string";
  });
}

function parseSkips(value: string): PrefilterSkip[] {
  const parsed = parseJson(value);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is PrefilterSkip => {
    if (typeof entry !== "object" || entry === null) return false;
    const record = entry as Record<string, unknown>;
    return typeof record.key === "string" && typeof record.reason === "string";
  });
}

function queuedTaskCount(db: Db, shiftId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM tasks WHERE shift_id = ?")
    .get(shiftId) as { count: number } | undefined;
  return row?.count ?? 0;
}

function taskTitle(finding: Finding): string {
  return `${finding.rule} in ${finding.file}`;
}

type EnqueueInput = {
  triageJson: string;
  candidatesJson: string;
  skippedJson: string;
  total: number;
};

type EnqueueOutcome = {
  queued: number;
  skipped: number;
  total: number;
};

function resolveTriage(
  deps: ScanTriageDeps,
  input: EnqueueInput,
  candidates: readonly Finding[],
): TriageOutput {
  const parsed = parseTriageOutput(input.triageJson, candidates);
  if (parsed.ok && parsed.missingRiskKeys.length === 0) {
    return parsed.value;
  }
  deps.ledger.write({
    agent: "Triage",
    step: "enqueue",
    event: "triage.fallback",
    level: "warn",
    data: {
      reason: parsed.ok ? "missing_findings" : parsed.error,
      missing: parsed.ok ? parsed.missingRiskKeys.length : undefined,
    },
  });
  return fallbackTriage(candidates);
}

function enqueueFindings(deps: ScanTriageDeps, input: EnqueueInput): EnqueueOutcome {
  const candidates = parseCandidates(input.candidatesJson);
  const prefilterSkips = parseSkips(input.skippedJson);
  const triage = resolveTriage(deps, input, candidates);
  const decision = triageDecision(triage);
  const ranked = new Map(triage.ranked.map((entry) => [entry.key, entry]));
  const byKey = new Map(candidates.map((finding) => [finding.key, finding]));
  const maxTasks = deps.maxTasksPerShift ?? DEFAULT_MAX_TASKS_PER_SHIFT;
  const maxAttempts = deps.maxAttemptsPerTask ?? DEFAULT_MAX_ATTEMPTS_PER_TASK;
  const now = nowIso(deps);

  let queued = 0;
  let skipped = prefilterSkips.length;
  let taskCount = queuedTaskCount(deps.db, deps.shiftId);

  const skip = (key: string, reason: string): void => {
    skipped += 1;
    deps.ledger.write({
      agent: "Triage",
      step: "enqueue",
      event: "triage.skipped",
      level: "info",
      data: { key, reason },
    });
  };

  for (const entry of decision.skipped) {
    const finding = byKey.get(entry.key);
    if (finding !== undefined) {
      findingsRepo.upsert(deps.db, {
        key: finding.key,
        shiftId: deps.shiftId,
        rule: finding.rule,
        type: finding.type,
        severity: finding.severity,
        file: finding.file,
        line: finding.line ?? null,
        message: finding.message,
        effortMin: finding.effortMin ?? null,
        status: entry.reason,
      });
    }
    skip(entry.key, entry.reason);
  }

  for (const entry of decision.enqueue) {
    const finding = byKey.get(entry.key);
    if (finding === undefined) {
      skip(entry.key, "unknown_finding");
      continue;
    }
    const rank = ranked.get(entry.key);
    const risk = rank?.risk ?? "medium";
    if (risk === "high") {
      skip(entry.key, "risk_high");
      continue;
    }
    if (taskCount >= maxTasks) {
      skip(entry.key, "max_tasks_per_shift");
      continue;
    }

    const idemKey = taskIdemKey(deps.repo, [finding.key]);
    const inserted = tasks.insertIfAbsent(deps.db, {
      id: `task_${idemKey.slice(0, 24)}`,
      idemKey,
      shiftId: deps.shiftId,
      findingKeys: JSON.stringify([finding.key]),
      title: taskTitle(finding),
      priority: rank?.priority ?? 50,
      risk,
      state: "queued",
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    });

    findingsRepo.upsert(deps.db, {
      key: finding.key,
      shiftId: deps.shiftId,
      rule: finding.rule,
      type: finding.type,
      severity: finding.severity,
      file: finding.file,
      line: finding.line ?? null,
      message: finding.message,
      effortMin: finding.effortMin ?? null,
      status: inserted.created ? "queued" : "duplicate",
    });

    if (inserted.created) {
      queued += 1;
      taskCount += 1;
    } else {
      const existing = tasks.get(deps.db, inserted.id);
      if (existing !== undefined && (existing.attempts ?? 0) >= maxAttempts) {
        skip(entry.key, "max_attempts_per_task");
      } else {
        skip(entry.key, "already_queued");
      }
    }
  }

  return { queued, skipped, total: input.total };
}

export function buildScanTriageWorkflow(deps: ScanTriageDeps): ScanTriageBundle {
  const prefilterConfig = prefilterConfigFor(deps);

  const sonarScan = tool<Record<string, never>, JsonValue>({
    name: "sonar_scan",
    description: "Read unresolved SonarQube issues for the target project.",
    inputSchema: {},
    execute: async () => {
      const result = await deps.listIssues({ maxIssues: deps.findingsLimit });
      return {
        findingsJson: JSON.stringify(result.findings),
        total: result.total,
        truncated: result.truncated,
      };
    },
  });

  const prefilterTool = tool<
    { findingsJson: string; total: number; truncated: boolean },
    JsonValue
  >({
    name: "prefilter_findings",
    description: "Apply the deterministic NightOps prefilter and lib-before-test priority.",
    inputSchema: { findingsJson: "string", total: "number", truncated: "boolean" },
    execute: ({ findingsJson }) => {
      const findings = parseCandidates(findingsJson);
      const result = onePerFile(
        prefilter(findings, prefilterConfig, {
          openPrFindingKeys: new Set(deps.openPrFindingKeys ?? []),
          openPrFiles: new Set(deps.openPrFiles ?? []),
          abandonedCounts: new Map(deps.abandonedCounts ?? []),
          maxAbandoned: 2,
        }),
      );
      const candidates = libBeforeTest(result.candidates);
      return {
        candidatesJson: JSON.stringify(candidates),
        skippedJson: JSON.stringify(result.skipped),
        prompt: buildTriagePrompt(candidates, prefilterConfig),
        total: findings.length,
        prefilterSkipped: result.skipped.length,
      };
    },
  });

  const enqueueTool = tool<EnqueueInput, JsonValue>({
    name: "enqueue_tasks",
    description: "Insert deduplicated findings and queued repair tasks.",
    inputSchema: {
      triageJson: "string",
      candidatesJson: "string",
      skippedJson: "string",
      total: "number",
    },
    execute: (input) => enqueueFindings(deps, input),
  });

  const triageAgent = buildTriageAgentSpec(deps.model);

  const workflow = defineWorkflow({
    id: "scan-triage",
    name: "Scan and triage findings",
    steps: [
      inputStep(),
      toolStep("scout_sonar", "sonar_scan", {
        arguments: {},
        config: { timeout: 5 * 60_000 },
        retry: { maxAttempts: 3, backoffMs: 2000 },
      }),
      toolStep("prefilter", "prefilter_findings", {
        arguments: {
          findingsJson: "{{nodes.scout_sonar.content.findingsJson}}",
          total: "{{nodes.scout_sonar.content.total}}",
          truncated: "{{nodes.scout_sonar.content.truncated}}",
        },
        config: { timeout: 5 * 60_000 },
      }),
      agentStep("triage", triageAgent, {
        input: "{{nodes.prefilter.content.prompt}}",
      }),
      toolStep("enqueue", "enqueue_tasks", {
        arguments: {
          triageJson: "{{nodes.triage.content}}",
          candidatesJson: "{{nodes.prefilter.content.candidatesJson}}",
          skippedJson: "{{nodes.prefilter.content.skippedJson}}",
          total: "{{nodes.prefilter.content.total}}",
        },
        config: { timeout: 5 * 60_000 },
      }),
      outputStep("final", { inputFrom: "nodes.enqueue.content" }),
    ],
  }).workflow;

  return {
    workflow,
    agents: [triageAgent],
    tools: [sonarScan, prefilterTool, enqueueTool],
    input: {},
    agentForNode: (nodeId: string) => (nodeId === "triage" ? "Triage" : "Scout"),
  };
}