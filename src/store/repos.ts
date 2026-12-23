import type { SQLInputValue } from "node:sqlite";
import type { Db } from "./sqlite.ts";

export interface ShiftInput {
  id: string;
  startedAt: string;
  endsAt: string;
  status: string;
  repo: string;
  baseBranch: string;
  configJson: string;
  gitSha: string;
  host: string;
}

export interface ShiftRow {
  id: string;
  started_at: string | null;
  ends_at: string | null;
  status: string | null;
  repo: string | null;
  base_branch: string | null;
  config_json: string | null;
  git_sha: string | null;
  host: string | null;
}

export interface ProcessInput {
  id: string;
  shiftId: string;
  pid: number;
  startedAt: string;
  lastHeartbeatAt: string;
  status: string;
  exitReason?: string | null;
}

export interface ProcessRow {
  id: string;
  shift_id: string | null;
  pid: number | null;
  started_at: string | null;
  last_heartbeat_at: string | null;
  status: string | null;
  exit_reason: string | null;
}

export interface FindingInput {
  key: string;
  shiftId: string;
  rule?: string | null;
  type?: string | null;
  severity?: string | null;
  file?: string | null;
  line?: number | null;
  message?: string | null;
  effortMin?: number | null;
  status?: string | null;
}

export interface FindingRow {
  key: string;
  shift_id: string;
  rule: string | null;
  type: string | null;
  severity: string | null;
  file: string | null;
  line: number | null;
  message: string | null;
  effort_min: number | null;
  status: string | null;
}

export interface TaskInput {
  id: string;
  idemKey: string;
  shiftId?: string | null;
  findingKeys?: string | null;
  title?: string | null;
  priority?: number | null;
  risk?: string | null;
  state?: string | null;
  attempts?: number | null;
  branch?: string | null;
  prNumber?: number | null;
  headSha?: string | null;
  baseSha?: string | null;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastError?: string | null;
}

export interface TaskRow {
  id: string;
  idem_key: string | null;
  shift_id: string | null;
  finding_keys: string | null;
  title: string | null;
  priority: number | null;
  risk: string | null;
  state: string | null;
  attempts: number | null;
  branch: string | null;
  pr_number: number | null;
  head_sha: string | null;
  base_sha: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  last_error: string | null;
}

export interface AttemptInput {
  id: string;
  taskId: string;
  n: number;
  workflowRunId?: string | null;
  startedAt: string;
  endedAt?: string | null;
  outcome?: string | null;
  tirionSession?: string | null;
  tirionPid?: number | null;
  tirionCostUsd?: number | null;
  feedback?: string | null;
}

export interface AttemptRow {
  id: string;
  task_id: string | null;
  n: number | null;
  workflow_run_id: string | null;
  started_at: string | null;
  ended_at: string | null;
  outcome: string | null;
  tirion_session: string | null;
  tirion_pid: number | null;
  tirion_cost_usd: number | null;
  feedback: string | null;
}

export interface StepInput {
  attemptId: string;
  nodeId: string;
  status: string;
  startedAt?: string | null;
  endedAt?: string | null;
  durationMs?: number | null;
  resultJson?: string | null;
}

export interface StepRow {
  attempt_id: string;
  node_id: string;
  status: string | null;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  result_json: string | null;
}

export interface CheckpointInput {
  attemptId: string;
  superstep: number;
  nextNodes: string;
  savedAt: string;
  path: string;
}

export interface CheckpointRow {
  attempt_id: string;
  superstep: number;
  next_nodes: string | null;
  saved_at: string | null;
  path: string | null;
}

export interface GateResultInput {
  taskId: string;
  prNumber: number;
  revision: string;
  status: string;
  conditionsJson: string;
  issuesJson: string;
  fetchedAt: string;
}

export interface GateResultRow {
  id: number;
  task_id: string | null;
  pr_number: number | null;
  revision: string | null;
  status: string | null;
  conditions_json: string | null;
  issues_json: string | null;
  fetched_at: string | null;
}

export interface BaselineInput {
  baseSha: string;
  testCmd: string;
  passed: number;
  failingJson: string;
  ranAt: string;
}

export interface BaselineRow {
  base_sha: string;
  test_cmd: string;
  passed: number | null;
  failing_json: string | null;
  ran_at: string | null;
}

export interface EventInput {
  ts: string;
  shiftId?: string | null;
  taskId?: string | null;
  attempt?: number | null;
  agent?: string | null;
  step?: string | null;
  event: string;
  level?: string | null;
  durationMs?: number | null;
  dataJson?: string | null;
}

export interface EventRow {
  id: number;
  ts: string | null;
  shift_id: string | null;
  task_id: string | null;
  attempt: number | null;
  agent: string | null;
  step: string | null;
  event: string | null;
  level: string | null;
  duration_ms: number | null;
  data_json: string | null;
}

function one<T>(db: Db, sql: string, params: SQLInputValue[]): T | undefined {
  return db.prepare(sql).get(...params) as unknown as T | undefined;
}

function all<T>(db: Db, sql: string, params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

export function createShift(db: Db, shift: ShiftInput): void {
  db.prepare(
    `INSERT INTO shifts(id, started_at, ends_at, status, repo, base_branch, config_json, git_sha, host)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    shift.id,
    shift.startedAt,
    shift.endsAt,
    shift.status,
    shift.repo,
    shift.baseBranch,
    shift.configJson,
    shift.gitSha,
    shift.host,
  );
}

export function getShift(db: Db, id: string): ShiftRow | undefined {
  return one<ShiftRow>(db, "SELECT * FROM shifts WHERE id = ?", [id]);
}

export function latestShift(db: Db): ShiftRow | undefined {
  return one<ShiftRow>(db, "SELECT * FROM shifts ORDER BY started_at DESC, rowid DESC LIMIT 1", []);
}

export function setShiftStatus(db: Db, id: string, status: string): void {
  db.prepare("UPDATE shifts SET status = ? WHERE id = ?").run(status, id);
}

export function insertProcess(db: Db, process: ProcessInput): void {
  db.prepare(
    `INSERT INTO processes(id, shift_id, pid, started_at, last_heartbeat_at, status, exit_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    process.id,
    process.shiftId,
    process.pid,
    process.startedAt,
    process.lastHeartbeatAt,
    process.status,
    process.exitReason ?? null,
  );
}

export function heartbeatProcess(db: Db, id: string, lastHeartbeatAt: string): void {
  db.prepare("UPDATE processes SET last_heartbeat_at = ?, status = 'running' WHERE id = ?").run(
    lastHeartbeatAt,
    id,
  );
}

export function markProcessCrashed(db: Db, id: string, exitReason: string | null): void {
  db.prepare("UPDATE processes SET status = 'crashed', exit_reason = ? WHERE id = ?").run(
    exitReason,
    id,
  );
}

export function markProcessExited(db: Db, id: string, exitReason: string | null = null): void {
  db.prepare("UPDATE processes SET status = 'exited', exit_reason = ? WHERE id = ?").run(
    exitReason,
    id,
  );
}

export function findRunningProcesses(db: Db, shiftId?: string): ProcessRow[] {
  if (shiftId !== undefined) {
    return all<ProcessRow>(db, "SELECT * FROM processes WHERE status = 'running' AND shift_id = ?", [
      shiftId,
    ]);
  }
  return all<ProcessRow>(db, "SELECT * FROM processes WHERE status = 'running'", []);
}

export function upsertFinding(db: Db, finding: FindingInput): void {
  db.prepare(
    `INSERT INTO findings(key, shift_id, rule, type, severity, file, line, message, effort_min, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key, shift_id) DO UPDATE SET
       rule = COALESCE(excluded.rule, findings.rule),
       type = COALESCE(excluded.type, findings.type),
       severity = COALESCE(excluded.severity, findings.severity),
       file = COALESCE(excluded.file, findings.file),
       line = COALESCE(excluded.line, findings.line),
       message = COALESCE(excluded.message, findings.message),
       effort_min = COALESCE(excluded.effort_min, findings.effort_min),
       status = COALESCE(excluded.status, findings.status)`,
  ).run(
    finding.key,
    finding.shiftId,
    finding.rule ?? null,
    finding.type ?? null,
    finding.severity ?? null,
    finding.file ?? null,
    finding.line ?? null,
    finding.message ?? null,
    finding.effortMin ?? null,
    finding.status ?? null,
  );
}

export function insertTaskIfAbsent(db: Db, task: TaskInput): { created: boolean; id: string } {
  const result = db
    .prepare(
      `INSERT INTO tasks(id, idem_key, shift_id, finding_keys, title, priority, risk, state,
                         attempts, branch, pr_number, head_sha, base_sha, lease_owner,
                         lease_expires_at, created_at, updated_at, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(idem_key) DO NOTHING`,
    )
    .run(
      task.id,
      task.idemKey,
      task.shiftId ?? null,
      task.findingKeys ?? null,
      task.title ?? null,
      task.priority ?? null,
      task.risk ?? null,
      task.state ?? "queued",
      task.attempts ?? 0,
      task.branch ?? null,
      task.prNumber ?? null,
      task.headSha ?? null,
      task.baseSha ?? null,
      task.leaseOwner ?? null,
      task.leaseExpiresAt ?? null,
      task.createdAt ?? null,
      task.updatedAt ?? null,
      task.lastError ?? null,
    );
  if (Number(result.changes) > 0) {
    return { created: true, id: task.id };
  }
  const existing = one<{ id: string }>(db, "SELECT id FROM tasks WHERE idem_key = ?", [task.idemKey]);
  if (!existing) {
    throw new Error(`task insert conflicted but idem_key not found: ${task.idemKey}`);
  }
  return { created: false, id: existing.id };
}

export function getTask(db: Db, id: string): TaskRow | undefined {
  return one<TaskRow>(db, "SELECT * FROM tasks WHERE id = ?", [id]);
}

export function listTasksByState(db: Db, state: string): TaskRow[] {
  return all<TaskRow>(db, "SELECT * FROM tasks WHERE state = ? ORDER BY created_at ASC", [state]);
}

export function setTaskState(
  db: Db,
  id: string,
  state: string,
  updatedAt: string,
  lastError: string | null = null,
): void {
  db.prepare("UPDATE tasks SET state = ?, updated_at = ?, last_error = ? WHERE id = ?").run(
    state,
    updatedAt,
    lastError,
    id,
  );
}

function findingKeysOf(value: string | null): string[] {
  if (value === null || value.trim() === "") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

function filesForKeys(db: Db, keys: readonly string[]): Set<string> {
  const files = new Set<string>();
  if (keys.length === 0) return files;
  const rows = all<{ file: string }>(
    db,
    `SELECT DISTINCT file FROM findings WHERE file IS NOT NULL AND key IN (${keys
      .map(() => "?")
      .join(",")})`,
    [...keys],
  );
  for (const row of rows) files.add(row.file);
  return files;
}

/** Files changed by the findings of one task. */
export function taskFiles(db: Db, task: Pick<TaskRow, "finding_keys">): Set<string> {
  return filesForKeys(db, findingKeysOf(task.finding_keys));
}

/**
 * Files held by other tasks: a published PR that was not abandoned, or work in
 * flight. With `includeQueued`, queued tasks hold their files too. One task
 * per file keeps NightOps PRs from overlapping.
 */
export function busyTaskFiles(
  db: Db,
  options: { includeQueued?: boolean; exceptTaskId?: string } = {},
): Set<string> {
  const states = options.includeQueued === true
    ? "'running', 'awaiting_gate', 'queued'"
    : "'running', 'awaiting_gate'";
  const rows = all<{ finding_keys: string | null }>(
    db,
    `SELECT finding_keys FROM tasks
     WHERE id IS NOT ?
       AND ((pr_number IS NOT NULL AND state <> 'abandoned') OR state IN (${states}))`,
    [options.exceptTaskId ?? null],
  );
  return filesForKeys(db, rows.flatMap((row) => findingKeysOf(row.finding_keys)));
}

export function nextQueuedTask(db: Db): TaskRow | undefined {
  return one<TaskRow>(
    db,
    "SELECT * FROM tasks WHERE state = 'queued' ORDER BY priority ASC, created_at ASC, rowid ASC LIMIT 1",
    [],
  );
}

export function acquireTaskLease(
  db: Db,
  taskId: string,
  owner: string,
  expiresAt: string,
  now: string = new Date().toISOString(),
): boolean {
  const result = db
    .prepare(
      `UPDATE tasks
       SET lease_owner = ?, lease_expires_at = ?, updated_at = ?
       WHERE id = ?
         AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`,
    )
    .run(owner, expiresAt, now, taskId, now);
  return Number(result.changes) > 0;
}

export function renewTaskLease(
  db: Db,
  taskId: string,
  owner: string,
  expiresAt: string,
  now: string = new Date().toISOString(),
): boolean {
  const result = db
    .prepare(
      `UPDATE tasks
       SET lease_expires_at = ?, updated_at = ?
       WHERE id = ?
         AND lease_owner = ?
         AND (lease_expires_at IS NULL OR lease_expires_at > ?)`,
    )
    .run(expiresAt, now, taskId, owner, now);
  return Number(result.changes) > 0;
}

export function releaseTaskLease(db: Db, taskId: string, owner: string): boolean {
  const result = db
    .prepare(
      `UPDATE tasks
       SET lease_owner = NULL, lease_expires_at = NULL
       WHERE id = ? AND lease_owner = ?`,
    )
    .run(taskId, owner);
  return Number(result.changes) > 0;
}

export function listExpiredTaskLeases(db: Db, now: string): TaskRow[] {
  return all<TaskRow>(
    db,
    `SELECT * FROM tasks
     WHERE lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
     ORDER BY lease_expires_at ASC`,
    [now],
  );
}

export function createAttempt(db: Db, attempt: AttemptInput): void {
  db.prepare(
    `INSERT INTO attempts(id, task_id, n, workflow_run_id, started_at, ended_at, outcome,
                          tirion_session, tirion_pid, tirion_cost_usd, feedback)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    attempt.id,
    attempt.taskId,
    attempt.n,
    attempt.workflowRunId ?? null,
    attempt.startedAt,
    attempt.endedAt ?? null,
    attempt.outcome ?? null,
    attempt.tirionSession ?? null,
    attempt.tirionPid ?? null,
    attempt.tirionCostUsd ?? null,
    attempt.feedback ?? null,
  );
}

export function finishAttempt(db: Db, id: string, outcome: string, endedAt: string): void {
  db.prepare("UPDATE attempts SET outcome = ?, ended_at = ? WHERE id = ?").run(outcome, endedAt, id);
}

export function countAttemptsForTask(db: Db, taskId: string): number {
  const row = one<{ count: number }>(
    db,
    "SELECT COUNT(*) AS count FROM attempts WHERE task_id = ?",
    [taskId],
  );
  return row?.count ?? 0;
}

export function listAttemptsForTask(db: Db, taskId: string): AttemptRow[] {
  return all<AttemptRow>(
    db,
    "SELECT * FROM attempts WHERE task_id = ? ORDER BY n ASC, rowid ASC",
    [taskId],
  );
}

export function setAttemptTirion(
  db: Db,
  id: string,
  tirion: { sessionId: string; pid: number; costUsd?: number | null },
): void {
  db.prepare(
    "UPDATE attempts SET tirion_session = ?, tirion_pid = ?, tirion_cost_usd = ? WHERE id = ?",
  ).run(tirion.sessionId, tirion.pid, tirion.costUsd ?? null, id);
}

export function upsertStep(db: Db, step: StepInput): void {
  db.prepare(
    `INSERT INTO steps(attempt_id, node_id, status, started_at, ended_at, duration_ms, result_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(attempt_id, node_id) DO UPDATE SET
       status = excluded.status,
       started_at = excluded.started_at,
       ended_at = excluded.ended_at,
       duration_ms = excluded.duration_ms,
       result_json = excluded.result_json`,
  ).run(
    step.attemptId,
    step.nodeId,
    step.status,
    step.startedAt ?? null,
    step.endedAt ?? null,
    step.durationMs ?? null,
    step.resultJson ?? null,
  );
}

export function recordCheckpoint(db: Db, checkpoint: CheckpointInput): void {
  db.prepare(
    `INSERT INTO checkpoints(attempt_id, superstep, next_nodes, saved_at, path)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(attempt_id, superstep) DO UPDATE SET
       next_nodes = excluded.next_nodes,
       saved_at = excluded.saved_at,
       path = excluded.path`,
  ).run(
    checkpoint.attemptId,
    checkpoint.superstep,
    checkpoint.nextNodes,
    checkpoint.savedAt,
    checkpoint.path,
  );
}

export function insertGateResult(db: Db, gate: GateResultInput): number {
  const result = db
    .prepare(
      `INSERT INTO gate_results(task_id, pr_number, revision, status, conditions_json, issues_json, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      gate.taskId,
      gate.prNumber,
      gate.revision,
      gate.status,
      gate.conditionsJson,
      gate.issuesJson,
      gate.fetchedAt,
    );
  return Number(result.lastInsertRowid);
}

export function latestGateResultForTask(db: Db, taskId: string): GateResultRow | undefined {
  return one<GateResultRow>(
    db,
    "SELECT * FROM gate_results WHERE task_id = ? ORDER BY id DESC LIMIT 1",
    [taskId],
  );
}

export function getBaseline(db: Db, baseSha: string, testCmd: string): BaselineRow | undefined {
  return one<BaselineRow>(db, "SELECT * FROM baselines WHERE base_sha = ? AND test_cmd = ?", [
    baseSha,
    testCmd,
  ]);
}

export function putBaseline(db: Db, baseline: BaselineInput): void {
  db.prepare(
    `INSERT INTO baselines(base_sha, test_cmd, passed, failing_json, ran_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(base_sha, test_cmd) DO UPDATE SET
       passed = excluded.passed,
       failing_json = excluded.failing_json,
       ran_at = excluded.ran_at`,
  ).run(
    baseline.baseSha,
    baseline.testCmd,
    baseline.passed,
    baseline.failingJson,
    baseline.ranAt,
  );
}

export function insertEvent(db: Db, event: EventInput): number {
  const result = db
    .prepare(
      `INSERT INTO events(ts, shift_id, task_id, attempt, agent, step, event, level, duration_ms, data_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      event.ts,
      event.shiftId ?? null,
      event.taskId ?? null,
      event.attempt ?? null,
      event.agent ?? null,
      event.step ?? null,
      event.event,
      event.level ?? null,
      event.durationMs ?? null,
      event.dataJson ?? null,
    );
  return Number(result.lastInsertRowid);
}

export const shifts = {
  create: createShift,
  get: getShift,
  latest: latestShift,
  setStatus: setShiftStatus,
};

export const processes = {
  insert: insertProcess,
  heartbeat: heartbeatProcess,
  markCrashed: markProcessCrashed,
  markExited: markProcessExited,
  findRunning: findRunningProcesses,
};

export const findings = {
  upsert: upsertFinding,
};

export const tasks = {
  insertIfAbsent: insertTaskIfAbsent,
  get: getTask,
  listByState: listTasksByState,
  setState: setTaskState,
  nextQueued: nextQueuedTask,
  files: taskFiles,
  busyFiles: busyTaskFiles,
  acquireLease: acquireTaskLease,
  renewLease: renewTaskLease,
  releaseLease: releaseTaskLease,
  listExpiredLeases: listExpiredTaskLeases,
};

export const attempts = {
  create: createAttempt,
  finish: finishAttempt,
  setTirion: setAttemptTirion,
  countForTask: countAttemptsForTask,
  listForTask: listAttemptsForTask,
};

export const steps = {
  upsert: upsertStep,
};

export const checkpoints = {
  record: recordCheckpoint,
};

export const gateResults = {
  insert: insertGateResult,
  latestForTask: latestGateResultForTask,
};

export const baselines = {
  get: getBaseline,
  put: putBaseline,
};

export const events = {
  insert: insertEvent,
};