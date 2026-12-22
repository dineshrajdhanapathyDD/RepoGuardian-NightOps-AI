import type { Finding } from "./prefilter.ts";
import { insertGateResult } from "../store/repos.ts";
import type { Db } from "../store/sqlite.ts";

export type GateLevel = "OK" | "ERROR" | "NONE";
export type GateResultStatus = "OK" | "ERROR" | "TIMEOUT" | "NONE";
export type GateSource = "measures" | "project_status";

export interface GateCondition {
  metric: string;
  op: string;
  actual?: string;
  threshold?: string;
  level: GateLevel;
}

export interface GateRead {
  status: GateLevel;
  conditions: GateCondition[];
  source: GateSource;
}

export interface PullRequestAnalysis {
  commitSha: string;
  analysisDate: string;
  qualityGateStatus: string;
}

export interface GateResult {
  status: GateResultStatus;
  revision?: string;
  conditions: GateCondition[];
  newIssues: Finding[];
  fetchedAt: string;
  reason: string;
}

export interface CheckSignal {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface CombineSignalsInput {
  sonar: GateLevel | GateRead;
  check?: CheckSignal | undefined;
  analysisSha?: string | undefined;
  headSha: string;
}

export interface Verdict {
  status: GateLevel;
  reason: string;
}

export interface ParsedGateDetails {
  status: GateLevel;
  conditions: GateCondition[];
}

export interface RecordGateResultInput {
  taskId: string;
  prNumber: number;
  gate: GateResult;
}

const GATE_LEVELS: readonly string[] = ["OK", "ERROR", "NONE"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Map any SonarQube level outside OK/ERROR/NONE to NONE. */
export function normalizeGateLevel(value: unknown): GateLevel {
  return typeof value === "string" && GATE_LEVELS.includes(value) ? (value as GateLevel) : "NONE";
}

function optionalText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function parseCondition(value: unknown): GateCondition | undefined {
  if (!isRecord(value)) return undefined;
  const metric = typeof value.metric === "string" ? value.metric : "";
  if (metric === "") return undefined;
  const condition: GateCondition = {
    metric,
    op: typeof value.op === "string" ? value.op : "",
    level: normalizeGateLevel(value.level),
  };
  const actual = optionalText(value.actual);
  if (actual !== undefined) condition.actual = actual;
  const threshold = optionalText(value.error);
  if (threshold !== undefined) condition.threshold = threshold;
  return condition;
}

/**
 * Parse the JSON string stored in the `quality_gate_details` measure.
 * Returns undefined when the payload is not a JSON object so callers can
 * fall back to the deprecated project status endpoint.
 */
export function parseQualityGateDetails(json: string): ParsedGateDetails | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;

  const conditions: GateCondition[] = [];
  if (Array.isArray(raw.conditions)) {
    for (const entry of raw.conditions) {
      const condition = parseCondition(entry);
      if (condition !== undefined) conditions.push(condition);
    }
  }
  return { status: normalizeGateLevel(raw.level), conditions };
}

/**
 * Combine the SonarQube gate and the optional GitHub check for the head commit.
 * A gate for any other commit is never a verdict.
 */
export function combineSignals(input: CombineSignalsInput): Verdict {
  const { sonar, check, analysisSha, headSha } = input;
  const sonarStatus: GateLevel = typeof sonar === "string" ? sonar : sonar.status;
  if (analysisSha === undefined || analysisSha !== headSha) {
    return { status: "NONE", reason: "stale_analysis" };
  }
  if (sonarStatus === "NONE") {
    return { status: "NONE", reason: "no_gate" };
  }
  if (check === undefined) {
    return sonarStatus === "OK"
      ? { status: "OK", reason: "ok" }
      : { status: "ERROR", reason: "gate_error" };
  }
  if (check.status !== "completed" || check.conclusion === null) {
    return { status: "NONE", reason: "check_pending" };
  }
  if (check.conclusion === "success") {
    return sonarStatus === "OK"
      ? { status: "OK", reason: "ok" }
      : { status: "ERROR", reason: "signals_disagree" };
  }
  return sonarStatus === "OK"
    ? { status: "ERROR", reason: "signals_disagree" }
    : { status: "ERROR", reason: "gate_error" };
}

/** One compact, human-readable line per gate condition. */
export function formatConditions(conditions: readonly GateCondition[]): string[] {
  return conditions.map((condition) => {
    const actual = condition.actual ?? "n/a";
    const threshold = condition.threshold ?? "n/a";
    const op =
      typeof condition.op === "string" && condition.op !== "" ? ` ${condition.op}` : "";
    return `${condition.metric}: ${actual}${op} ${threshold} [${condition.level}]`;
  });
}

/** Persist a gate result in the shape expected by the store. */
export function recordGateResult(db: Db, input: RecordGateResultInput): number {
  return insertGateResult(db, {
    taskId: input.taskId,
    prNumber: input.prNumber,
    revision: input.gate.revision ?? "",
    status: input.gate.status,
    conditionsJson: JSON.stringify(input.gate.conditions),
    issuesJson: JSON.stringify(input.gate.newIssues),
    fetchedAt: input.gate.fetchedAt,
  });
}