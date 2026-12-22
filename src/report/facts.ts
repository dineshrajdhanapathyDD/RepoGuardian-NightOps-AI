import type { Db } from "../store/sqlite.ts";
import {
  attempts,
  getShift,
  latestGateResultForTask,
  latestShift,
} from "../store/repos.ts";
import type {
  AttemptRow,
  FindingRow,
  ShiftRow,
  TaskRow,
} from "../store/repos.ts";

export interface ReportShift {
  id: string;
  startedAt: string | null;
  endsAt: string | null;
  status: string | null;
  repo: string | null;
  baseBranch: string | null;
}

export interface ReportCounts {
  findingsScanned: number;
  findingsTriaged: number;
  tasksQueued: number;
  attempts: number;
  repairsReady: number;
  repairsFailed: number;
  abandoned: number;
  needsHuman: number;
  gateTimeout: number;
}

export interface ReportAttempt {
  attempt: number;
  taskId: string;
  outcome: string | null;
  tirionSession: string | null;
  costUsd: number | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface ReportGate {
  status: string;
  revision: string | null;
}

export interface ReportTask {
  taskId: string;
  state: string;
  branch: string | null;
  prNumber: number | null;
  headSha: string | null;
  rules: string[];
  files: string[];
  gate: ReportGate | null;
  prUrl: string | null;
}

export interface GateConditionFact {
  metric: string;
  level: string;
  op?: string;
  actual?: string;
  threshold?: string;
}

export interface ReportRecovery {
  crashed: number;
  resumed: number;
  requeued: number;
  duplicateEffects: number;
}

export interface ReportHeartbeat {
  count: number;
  firstEventAt: string | null;
  lastEventAt: string | null;
}

export interface ReportEvidence {
  ledgerFile: string;
}

export interface Facts {
  shift: ReportShift;
  counts: ReportCounts;
  attempts: ReportAttempt[];
  tasks: ReportTask[];
  recovery: ReportRecovery;
  heartbeat: ReportHeartbeat;
  durationSeconds: number | null;
  costTotalUsd: number | null;
  evidence: ReportEvidence;
  gateConditions: Record<string, GateConditionFact[]>;
  taskErrors: Record<string, string>;
}

export interface CollectReportFactsOptions {
  db: Db;
  shiftId?: string;
  runsFile: string;
  clock?: () => Date;
}

interface CountRow {
  count: number;
}

function all<T>(db: Db, sql: string, params: (string | number | null)[]): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

function count(db: Db, sql: string, params: (string | number | null)[]): number {
  const row = db.prepare(sql).get(...params) as unknown as CountRow | undefined;
  return row?.count ?? 0;
}

/**
 * Reads the findings referenced by a task's finding_keys JSON array.
 * The repo module has no finding list query yet, so this stays local.
 */
export function findingsForTask(db: Db, taskId: string): FindingRow[] {
  return all<FindingRow>(
    db,
    `SELECT f.*
       FROM tasks t
       JOIN json_each(
         CASE WHEN json_valid(t.finding_keys) THEN t.finding_keys ELSE '[]' END
       ) AS task_findings
       JOIN findings f
         ON f.key = task_findings.value
        AND f.shift_id = t.shift_id
      WHERE t.id = ?
      ORDER BY f.key ASC`,
    [taskId],
  );
}

function taskRowsForShift(db: Db, shiftId: string): TaskRow[] {
  return all<TaskRow>(
    db,
    "SELECT * FROM tasks WHERE shift_id = ? ORDER BY created_at ASC, rowid ASC",
    [shiftId],
  );
}

function gateTimeoutCount(db: Db, shiftId: string): number {
  const fromTasks = count(
    db,
    "SELECT COUNT(*) AS count FROM tasks WHERE shift_id = ? AND state = 'gate_timeout'",
    [shiftId],
  );
  if (fromTasks > 0) {
    return fromTasks;
  }
  return count(
    db,
    `SELECT COUNT(*) AS count
       FROM gate_results g
       JOIN tasks t ON t.id = g.task_id
      WHERE t.shift_id = ? AND g.status = 'TIMEOUT'`,
    [shiftId],
  );
}

function buildCounts(db: Db, shiftId: string): ReportCounts {
  return {
    findingsScanned: count(
      db,
      "SELECT COUNT(*) AS count FROM findings WHERE shift_id = ?",
      [shiftId],
    ),
    findingsTriaged: count(
      db,
      "SELECT COUNT(*) AS count FROM tasks WHERE shift_id = ?",
      [shiftId],
    ),
    tasksQueued: count(
      db,
      "SELECT COUNT(*) AS count FROM tasks WHERE shift_id = ? AND state = 'queued'",
      [shiftId],
    ),
    attempts: count(
      db,
      `SELECT COUNT(*) AS count
         FROM attempts a
         JOIN tasks t ON t.id = a.task_id
        WHERE t.shift_id = ?`,
      [shiftId],
    ),
    repairsReady: count(
      db,
      "SELECT COUNT(*) AS count FROM tasks WHERE shift_id = ? AND state = 'ready_for_review'",
      [shiftId],
    ),
    repairsFailed: count(
      db,
      "SELECT COUNT(*) AS count FROM tasks WHERE shift_id = ? AND state = 'failed'",
      [shiftId],
    ),
    abandoned: count(
      db,
      "SELECT COUNT(*) AS count FROM tasks WHERE shift_id = ? AND state = 'abandoned'",
      [shiftId],
    ),
    needsHuman: count(
      db,
      "SELECT COUNT(*) AS count FROM tasks WHERE shift_id = ? AND state = 'needs_human'",
      [shiftId],
    ),
    gateTimeout: gateTimeoutCount(db, shiftId),
  };
}

function toReportAttempt(row: AttemptRow, taskId: string): ReportAttempt {
  return {
    attempt: row.n ?? 0,
    taskId,
    outcome: row.outcome,
    tirionSession: row.tirion_session,
    costUsd: row.tirion_cost_usd,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

function attemptsForTasks(db: Db, taskRows: readonly TaskRow[]): ReportAttempt[] {
  const result: ReportAttempt[] = [];
  for (const task of taskRows) {
    for (const row of attempts.listForTask(db, task.id)) {
      result.push(toReportAttempt(row, task.id));
    }
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return undefined;
}

function parseCondition(value: unknown): GateConditionFact | undefined {
  if (!isRecord(value)) return undefined;
  const metric = optionalString(value.metric ?? value.metricKey);
  if (metric === undefined || metric === "") return undefined;
  const condition: GateConditionFact = {
    metric,
    level: optionalString(value.level ?? value.status) ?? "",
  };
  const op = optionalString(value.op ?? value.comparator);
  const actual = optionalString(value.actual ?? value.actualValue);
  const threshold = optionalString(value.threshold ?? value.errorThreshold);
  if (op !== undefined) condition.op = op;
  if (actual !== undefined) condition.actual = actual;
  if (threshold !== undefined) condition.threshold = threshold;
  return condition;
}

function parseConditions(json: string | null): GateConditionFact[] {
  if (json === null || json.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(json);
    const entries = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.conditions)
        ? parsed.conditions
        : [];
    const conditions: GateConditionFact[] = [];
    for (const entry of entries) {
      const condition = parseCondition(entry);
      if (condition !== undefined) conditions.push(condition);
    }
    return conditions;
  } catch {
    return [];
  }
}

function buildPrUrl(repo: string | null, prNumber: number | null): string | null {
  if (repo === null || prNumber === null) return null;
  const parts = repo.split("/");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") return null;
  return `https://github.com/${repo}/pull/${prNumber}`;
}

function findingSummaries(
  db: Db,
  taskId: string,
): { rules: string[]; files: string[] } {
  const rules = new Set<string>();
  const files = new Set<string>();
  for (const finding of findingsForTask(db, taskId)) {
    if (finding.rule !== null && finding.rule !== "") {
      rules.add(finding.rule);
    }
    if (finding.file !== null && finding.file !== "") {
      files.add(finding.file);
    }
  }
  return { rules: [...rules], files: [...files] };
}

function buildTasks(
  db: Db,
  taskRows: readonly TaskRow[],
  repo: string | null,
): { tasks: ReportTask[]; gateConditions: Record<string, GateConditionFact[]>; taskErrors: Record<string, string> } {
  const reportTasks: ReportTask[] = [];
  const gateConditions: Record<string, GateConditionFact[]> = {};
  const taskErrors: Record<string, string> = {};

  for (const task of taskRows) {
    const latestGate = latestGateResultForTask(db, task.id);
    const { rules, files } = findingSummaries(db, task.id);
    reportTasks.push({
      taskId: task.id,
      state: task.state ?? "unknown",
      branch: task.branch,
      prNumber: task.pr_number,
      headSha: task.head_sha,
      rules,
      files,
      gate:
        latestGate === undefined
          ? null
          : {
              status: latestGate.status ?? "NONE",
              revision: latestGate.revision,
            },
      prUrl: buildPrUrl(repo, task.pr_number),
    });
    gateConditions[task.id] = parseConditions(latestGate?.conditions_json ?? null);
    if (task.last_error !== null && task.last_error !== "") {
      taskErrors[task.id] = task.last_error;
    }
  }

  return { tasks: reportTasks, gateConditions, taskErrors };
}

function buildRecovery(db: Db, shiftId: string): ReportRecovery {
  return {
    crashed: count(
      db,
      "SELECT COUNT(*) AS count FROM processes WHERE shift_id = ? AND status = 'crashed'",
      [shiftId],
    ),
    resumed: count(
      db,
      "SELECT COUNT(*) AS count FROM events WHERE shift_id = ? AND event = 'recovery.task_resumed'",
      [shiftId],
    ),
    requeued: count(
      db,
      "SELECT COUNT(*) AS count FROM events WHERE shift_id = ? AND event = 'recovery.task_requeued'",
      [shiftId],
    ),
    duplicateEffects: count(
      db,
      `SELECT COUNT(*) AS count
         FROM (
           SELECT idem_key
             FROM effects
            WHERE state = 'done'
            GROUP BY idem_key
           HAVING COUNT(*) > 1
         )`,
      [],
    ),
  };
}

function buildHeartbeat(db: Db, shiftId: string): ReportHeartbeat {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count,
              MIN(ts) AS firstEventAt,
              MAX(ts) AS lastEventAt
         FROM events
        WHERE shift_id = ?`,
    )
    .get(shiftId) as unknown as
    | { count: number; firstEventAt: string | null; lastEventAt: string | null }
    | undefined;
  return {
    count: count(
      db,
      "SELECT COUNT(*) AS count FROM events WHERE shift_id = ? AND event = 'heartbeat'",
      [shiftId],
    ),
    firstEventAt: row?.firstEventAt ?? null,
    lastEventAt: row?.lastEventAt ?? null,
  };
}

function durationSeconds(shift: ShiftRow, now: Date): number | null {
  if (shift.started_at === null) return null;
  const startMs = Date.parse(shift.started_at);
  const endMs = shift.ends_at === null ? now.getTime() : Date.parse(shift.ends_at);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return (endMs - startMs) / 1000;
}

function costTotal(attemptRows: readonly ReportAttempt[]): number | null {
  const costs = attemptRows
    .map((attempt) => attempt.costUsd)
    .filter((cost): cost is number => cost !== null);
  if (costs.length === 0) return null;
  return costs.reduce((total, cost) => total + cost, 0);
}

function findShift(db: Db, shiftId: string | undefined): ShiftRow {
  const shift = shiftId === undefined ? latestShift(db) : getShift(db, shiftId);
  if (shift === undefined) {
    throw new Error(shiftId === undefined ? "no shift found" : `shift not found: ${shiftId}`);
  }
  return shift;
}

/**
 * Computes every report fact from SQLite plus the ledger path. No narrative
 * or summary text is trusted; values are counts, rows, timestamps, or sums.
 */
export function collectReportFacts(options: CollectReportFactsOptions): Facts {
  const { db, runsFile, clock = () => new Date() } = options;
  const now = clock();
  const shift = findShift(db, options.shiftId);
  const shiftId = shift.id;
  const taskRows = taskRowsForShift(db, shiftId);
  const attemptRows = attemptsForTasks(db, taskRows);
  const { tasks, gateConditions, taskErrors } = buildTasks(db, taskRows, shift.repo);

  return {
    shift: {
      id: shift.id,
      startedAt: shift.started_at,
      endsAt: shift.ends_at,
      status: shift.status,
      repo: shift.repo,
      baseBranch: shift.base_branch,
    },
    counts: buildCounts(db, shiftId),
    attempts: attemptRows,
    tasks,
    recovery: buildRecovery(db, shiftId),
    heartbeat: buildHeartbeat(db, shiftId),
    durationSeconds: durationSeconds(shift, now),
    costTotalUsd: costTotal(attemptRows),
    evidence: { ledgerFile: runsFile },
    gateConditions,
    taskErrors,
  };
}