import { readFileSync } from 'node:fs';
import { compareCodeUnits } from '../config.ts';
import { latestGateResultForTask } from '../store/repos.ts';
import type { Db } from '../store/sqlite.ts';

export interface VerifyRunOptions {
  runsFile: string;
  db: Db;
  shiftId: string;
  minSpanHours?: number;
  maxGapMinutes?: number;
}

export interface VerifyRunMetrics {
  firstEventAt: string | null;
  lastEventAt: string | null;
  spanSeconds: number;
  longestGapSeconds: number;
  heartbeatCount: number;
  operatorEvents: number;
  restarts: number;
  recoveryResumed: number;
  recoveryRequeued: number;
  tasksByFinalState: Record<string, number>;
  readyPrRevisionMismatches: string[];
  duplicateEffectKeys: string[];
}

export interface VerifyRunResult {
  ok: boolean;
  failures: string[];
  metrics: VerifyRunMetrics;
}

interface LedgerRecord {
  ts: string | null;
  event: string | null;
}

interface TimedRecord {
  ms: number;
  ts: string;
}

interface TaskStateRow {
  state: string | null;
}

interface ReadyTaskRow {
  id: string;
  head_sha: string | null;
}

interface EffectKeyRow {
  idem_key: string;
}

interface ReadyMismatch {
  taskId: string;
  headSha: string | null;
  gateRevision: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readLedger(file: string): LedgerRecord[] {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const records: LedgerRecord[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line === '') {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`invalid ledger JSON at line ${index + 1}`);
    }
    if (!isRecord(parsed)) {
      continue;
    }
    records.push({
      ts: typeof parsed.ts === 'string' ? parsed.ts : null,
      event: typeof parsed.event === 'string' ? parsed.event : null,
    });
  }
  return records;
}

function timedRecords(records: readonly LedgerRecord[]): TimedRecord[] {
  const timed: TimedRecord[] = [];
  for (const record of records) {
    if (record.ts === null) {
      continue;
    }
    const ms = Date.parse(record.ts);
    if (Number.isFinite(ms)) {
      timed.push({ ms, ts: record.ts });
    }
  }
  return timed.sort((left, right) => left.ms - right.ms);
}

function longestGapSeconds(timed: readonly TimedRecord[]): number {
  let longest = 0;
  for (let index = 1; index < timed.length; index += 1) {
    const gap = (timed[index].ms - timed[index - 1].ms) / 1000;
    if (gap > longest) {
      longest = gap;
    }
  }
  return longest;
}

function countEvent(records: readonly LedgerRecord[], event: string): number {
  return records.filter((record) => record.event === event).length;
}

function countOperatorEvents(records: readonly LedgerRecord[]): number {
  return records.filter(
    (record) => record.event !== null && record.event.startsWith('operator.'),
  ).length;
}

function countRestarts(records: readonly LedgerRecord[]): number {
  const shiftStarts = countEvent(records, 'shift.started');
  return Math.max(0, shiftStarts - 1) + countEvent(records, 'recovery.started');
}

function tasksByFinalState(db: Db, shiftId: string): Record<string, number> {
  const rows = db
    .prepare('SELECT state FROM tasks WHERE shift_id = ?')
    .all(shiftId) as unknown as TaskStateRow[];
  const counts = new Map<string, number>();
  for (const row of rows) {
    const state = row.state ?? 'unknown';
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const result: Record<string, number> = {};
  for (const state of [...counts.keys()].sort(compareCodeUnits)) {
    result[state] = counts.get(state) ?? 0;
  }
  return result;
}

function readyRevisionMismatches(db: Db, shiftId: string): ReadyMismatch[] {
  const rows = db
    .prepare(
      `SELECT id, head_sha FROM tasks
        WHERE shift_id = ? AND state = 'ready_for_review'
        ORDER BY id ASC`,
    )
    .all(shiftId) as unknown as ReadyTaskRow[];
  const mismatches: ReadyMismatch[] = [];
  for (const row of rows) {
    const gate = latestGateResultForTask(db, row.id);
    const gateRevision = gate?.revision ?? null;
    if (row.head_sha === null || gateRevision !== row.head_sha) {
      mismatches.push({
        taskId: row.id,
        headSha: row.head_sha,
        gateRevision,
      });
    }
  }
  return mismatches;
}

function duplicateEffectKeys(db: Db): string[] {
  const rows = db
    .prepare(
      `SELECT idem_key FROM effects
        WHERE state = 'done'
        GROUP BY idem_key
       HAVING COUNT(*) > 1
        ORDER BY idem_key ASC`,
    )
    .all() as unknown as EffectKeyRow[];
  return rows.map((row) => row.idem_key);
}

function buildFailures(input: {
  spanSeconds: number;
  longestGapSeconds: number;
  heartbeatCount: number;
  operatorEvents: number;
  minSpanHours: number;
  maxGapMinutes: number;
  mismatches: readonly ReadyMismatch[];
  duplicateEffectKeys: readonly string[];
}): string[] {
  const failures: string[] = [];
  const minSpanSeconds = input.minSpanHours * 3600;
  const maxGapSeconds = input.maxGapMinutes * 60;

  if (input.spanSeconds < minSpanSeconds) {
    failures.push(
      `span ${input.spanSeconds}s < ${minSpanSeconds}s (${input.minSpanHours}h)`,
    );
  }
  if (input.longestGapSeconds > maxGapSeconds) {
    failures.push(
      `longest gap ${input.longestGapSeconds}s > ${maxGapSeconds}s ` +
        `(${input.maxGapMinutes}m)`,
    );
  }
  if (input.operatorEvents > 0) {
    failures.push(`operator events: ${input.operatorEvents} (must be 0)`);
  }
  for (const mismatch of input.mismatches) {
    failures.push(
      `ready task ${mismatch.taskId} gate revision ` +
        `${mismatch.gateRevision ?? 'missing'} != head ` +
        `${mismatch.headSha ?? 'missing'}`,
    );
  }
  for (const key of input.duplicateEffectKeys) {
    failures.push(`duplicate effect key: ${key}`);
  }
  if (input.heartbeatCount === 0 && input.spanSeconds > 0) {
    failures.push('heartbeat count is 0');
  }
  return failures;
}

/**
 * Verifies the ledger and durable state for one shift. The ledger is the
 * source for timing, heartbeat, operator-input and recovery metrics; SQLite
 * is the source for task states, gate revisions and effect idempotency.
 */
export function verifyRun(options: VerifyRunOptions): VerifyRunResult {
  const {
    runsFile,
    db,
    shiftId,
    minSpanHours = 6,
    maxGapMinutes = 5,
  } = options;

  const records = readLedger(runsFile);
  const timed = timedRecords(records);
  const first = timed.at(0);
  const last = timed.at(-1);
  const spanSeconds =
    first === undefined || last === undefined ? 0 : (last.ms - first.ms) / 1000;
  const heartbeatCount = countEvent(records, 'heartbeat');
  const operatorEvents = countOperatorEvents(records);
  const restarts = countRestarts(records);
  const mismatches = readyRevisionMismatches(db, shiftId);
  const duplicateKeys = duplicateEffectKeys(db);

  const metrics: VerifyRunMetrics = {
    firstEventAt: first?.ts ?? null,
    lastEventAt: last?.ts ?? null,
    spanSeconds,
    longestGapSeconds: longestGapSeconds(timed),
    heartbeatCount,
    operatorEvents,
    restarts,
    recoveryResumed: countEvent(records, 'recovery.task_resumed'),
    recoveryRequeued: countEvent(records, 'recovery.task_requeued'),
    tasksByFinalState: tasksByFinalState(db, shiftId),
    readyPrRevisionMismatches: mismatches.map((mismatch) => mismatch.taskId),
    duplicateEffectKeys: duplicateKeys,
  };

  const failures = buildFailures({
    spanSeconds,
    longestGapSeconds: metrics.longestGapSeconds,
    heartbeatCount,
    operatorEvents,
    minSpanHours,
    maxGapMinutes,
    mismatches,
    duplicateEffectKeys: duplicateKeys,
  });

  return { ok: failures.length === 0, failures, metrics };
}

function formatCounts(counts: Record<string, number>): string {
  const keys = Object.keys(counts).sort(compareCodeUnits);
  if (keys.length === 0) {
    return 'none';
  }
  return keys.map((key) => `${key}=${counts[key]}`).join(', ');
}

function formatList(values: readonly string[]): string {
  return values.length === 0 ? 'none' : values.join(', ');
}

/** Renders every metric and every failure without payload text. */
export function formatVerifyRun(result: VerifyRunResult): string {
  const { metrics } = result;
  const lines = [
    `verify-run: ${result.ok ? 'PASS' : 'FAIL'}`,
    `firstEventAt: ${metrics.firstEventAt ?? 'none'}`,
    `lastEventAt: ${metrics.lastEventAt ?? 'none'}`,
    `spanSeconds: ${metrics.spanSeconds}`,
    `longestGapSeconds: ${metrics.longestGapSeconds}`,
    `heartbeatCount: ${metrics.heartbeatCount}`,
    `operatorEvents: ${metrics.operatorEvents}`,
    `restarts: ${metrics.restarts}`,
    `recoveryResumed: ${metrics.recoveryResumed}`,
    `recoveryRequeued: ${metrics.recoveryRequeued}`,
    `tasksByFinalState: ${formatCounts(metrics.tasksByFinalState)}`,
    `readyPrRevisionMismatches: ` +
      `${formatList(metrics.readyPrRevisionMismatches)}`,
    `duplicateEffectKeys: ${formatList(metrics.duplicateEffectKeys)}`,
  ];
  if (result.failures.length === 0) {
    lines.push('failures: none');
  } else {
    lines.push('failures:');
    for (const failure of result.failures) {
      lines.push(`- ${failure}`);
    }
  }
  return lines.join('\n');
}