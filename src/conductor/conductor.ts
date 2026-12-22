import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Ledger } from '../store/ledger.ts';
import { runAttempt } from './attempt.ts';
import type { AttemptDeps } from './attempt.ts';
import {
  createShift,
  getShift,
  insertProcess,
  latestShift,
  markProcessExited,
  setShiftStatus,
  tasks,
} from '../store/repos.ts';
import type { ShiftRow } from '../store/repos.ts';
import type { Db } from '../store/sqlite.ts';
import { createRedactor } from '../guards/redact.ts';
import type { Redact } from '../guards/redact.ts';
import { generateMorningReport } from '../report/index.ts';
import type {
  GeneratedMorningReport,
  GenerateMorningReportOptions,
} from '../report/index.ts';

export interface RunShiftConfig {
  shiftDurationHours: number;
  scanIntervalMin: number;
  targetRepo?: string;
}

export type RunNextTaskDeps = Omit<AttemptDeps, 'task'>;

/**
 * Picks the next queued task and runs one attempt. Returns false when the
 * queue is empty or the task lease is held by another live owner.
 */
export async function runNextTask(deps: RunNextTaskDeps): Promise<boolean> {
  for (;;) {
    const task = tasks.nextQueued(deps.db);
    if (!task) {
      return false;
    }
    const busy = tasks.busyFiles(deps.db, { exceptTaskId: task.id });
    const clash = [...tasks.files(deps.db, task)].find((file) => busy.has(file));
    if (clash === undefined) {
      const result = await runAttempt({ ...deps, task });
      return result.status !== 'skipped';
    }
    // One NightOps PR per file: overlapping edits would conflict on review.
    tasks.setState(deps.db, task.id, 'deferred', deps.clock().toISOString(), `file_in_open_pr: ${clash}`);
    deps.ledger.write({
      agent: 'Conductor',
      step: 'dispatch',
      event: 'task.deferred',
      level: 'info',
      taskId: task.id,
      data: { reason: 'file_in_open_pr', file: clash },
    });
  }
}

export interface RunShiftDeps {
  config: RunShiftConfig;
  db: Db;
  ledger: Pick<Ledger, 'write'>;
  clock: () => Date;
  sleep: (ms: number) => void | Promise<void>;
  shouldStop: () => boolean;
  scan: () => void | Promise<void>;
  runNextTask: () => boolean | Promise<boolean>;
  shiftId?: string;
  processId?: string;
  pid?: number;
  repo?: string;
  baseBranch?: string;
  gitSha?: string;
  host?: string;
  idleSleepMs?: number;
  runsFile?: string;
  redact?: Redact;
  reportGenerator?: ShiftReportGenerator;
}

export interface ShiftSummary {
  shiftId: string;
  processId: string;
  status: 'completed' | 'stopped';
  resumed: boolean;
  startedAt: string;
  endsAt: string;
  endedAt: string;
  scans: number;
  tasksRun: number;
  taskStates: Record<string, number>;
}

const DEFAULT_IDLE_SLEEP_MS = 5_000;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type ShiftReportGenerator = (
  options: GenerateMorningReportOptions,
) => GeneratedMorningReport | Promise<GeneratedMorningReport>;

function safeRedact(redact: Redact, value: string): string {
  try {
    return redact(value);
  } catch {
    return '[redaction failed]';
  }
}

function reportFailure(
  ledger: Pick<Ledger, 'write'>,
  redact: Redact,
  error: unknown,
): void {
  const message = safeRedact(redact, describeError(error));
  try {
    ledger.write({
      agent: 'Conductor',
      step: 'report',
      event: 'report.failed',
      level: 'error',
      data: { error: message },
    });
  } catch (logError) {
    console.error(
      `[report.failed] ${safeRedact(redact, describeError(logError))}`,
    );
  }
}

async function generateShiftReport(
  deps: RunShiftDeps,
  shiftId: string,
  reportGenerator: ShiftReportGenerator,
  redact: Redact,
): Promise<void> {
  if (deps.runsFile === undefined) return;
  try {
    const result = await reportGenerator({
      db: deps.db,
      shiftId,
      runsFile: deps.runsFile,
    });
    deps.ledger.write({
      agent: 'Conductor',
      step: 'report',
      event: 'report.generated',
      level: 'info',
      data: { markdownPath: result.markdownPath },
    });
  } catch (error) {
    reportFailure(deps.ledger, redact, error);
  }
}

function countTaskStates(db: Db, shiftId: string): Record<string, number> {
  const rows = db
    .prepare(
      "SELECT state, COUNT(*) AS count FROM tasks WHERE shift_id = ? GROUP BY state",
    )
    .all(shiftId) as { state: string | null; count: number }[];
  const counts: Record<string, number> = {};
  for (const row of rows) {
    counts[row.state ?? "unknown"] = row.count;
  }
  return counts;
}

export function formatShiftId(now: Date): string {
  const iso = now.toISOString();
  return `sh_${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}_${iso.slice(11, 13)}${iso.slice(14, 16)}`;
}

function isResumable(shift: ShiftRow | undefined, nowMs: number): shift is ShiftRow {
  if (!shift || shift.status !== 'running' || !shift.ends_at) {
    return false;
  }
  const endsAtMs = Date.parse(shift.ends_at);
  return Number.isFinite(endsAtMs) && endsAtMs > nowMs;
}

export function resumableShift(db: Db, now: Date): ShiftRow | undefined {
  const latest = latestShift(db);
  return isResumable(latest, now.getTime()) ? latest : undefined;
}

function availableShiftId(db: Db, base: string): string {
  if (!getShift(db, base)) {
    return base;
  }
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}_${suffix}`;
    if (!getShift(db, candidate)) {
      return candidate;
    }
  }
}

export function plannedShiftId(db: Db, now: Date): string {
  const resume = resumableShift(db, now);
  if (resume) {
    return resume.id;
  }
  return availableShiftId(db, formatShiftId(now));
}

function logCallbackError(
  ledger: Pick<Ledger, 'write'>,
  event: 'scan.error' | 'task.error',
  error: unknown,
): void {
  const message = describeError(error);
  try {
    ledger.write({
      agent: 'Conductor',
      step: event === 'scan.error' ? 'scan' : 'task',
      event,
      level: 'error',
      data: { error: message },
    });
  } catch (logError) {
    console.error(`[${event}] ${message}; logging failed: ${describeError(logError)}`);
  }
}

export async function runShift(deps: RunShiftDeps): Promise<ShiftSummary> {
  const {
    config,
    db,
    ledger,
    clock,
    sleep,
    shouldStop,
    scan,
    runNextTask,
    idleSleepMs = DEFAULT_IDLE_SLEEP_MS,
  } = deps;

  const startedAtNow = clock();
  const nowMs = startedAtNow.getTime();
  const nowIso = startedAtNow.toISOString();
  const resume = resumableShift(db, startedAtNow);

  let shiftId: string;
  let startedAt: string;
  let endsAt: string;
  let endsAtMs: number;
  let resumed: boolean;

  if (resume) {
    shiftId = resume.id;
    startedAt = resume.started_at ?? nowIso;
    endsAt = resume.ends_at as string;
    endsAtMs = Date.parse(endsAt);
    resumed = true;
  } else {
    shiftId = availableShiftId(db, deps.shiftId ?? formatShiftId(startedAtNow));
    const durationMs = config.shiftDurationHours * 60 * 60 * 1000;
    endsAtMs = nowMs + durationMs;
    startedAt = nowIso;
    endsAt = new Date(endsAtMs).toISOString();
    resumed = false;
    createShift(db, {
      id: shiftId,
      startedAt,
      endsAt,
      status: 'running',
      repo: deps.repo ?? config.targetRepo ?? '',
      baseBranch: deps.baseBranch ?? 'main',
      configJson: JSON.stringify(config),
      gitSha: deps.gitSha ?? 'unknown',
      host: deps.host ?? hostname(),
    });
  }

  const processId = deps.processId ?? `proc_${randomUUID()}`;
  insertProcess(db, {
    id: processId,
    shiftId,
    pid: deps.pid ?? process.pid,
    startedAt: nowIso,
    lastHeartbeatAt: nowIso,
    status: 'running',
  });

  ledger.write({
    agent: 'Conductor',
    step: 'shift',
    event: resumed ? 'shift.resumed' : 'shift.started',
    level: 'info',
    data: { shiftId, endsAt },
  });

  const scanIntervalMs = config.scanIntervalMin * 60_000;
  let nextScanAtMs = nowMs;
  let scans = 0;
  let tasksRun = 0;
  let status: 'completed' | 'stopped';

  while (true) {
    const currentMs = clock().getTime();
    if (shouldStop()) {
      status = 'stopped';
      break;
    }
    if (currentMs >= endsAtMs) {
      status = 'completed';
      break;
    }

    if (currentMs >= nextScanAtMs) {
      try {
        await scan();
      } catch (error) {
        logCallbackError(ledger, 'scan.error', error);
      }
      scans += 1;
      nextScanAtMs = currentMs + scanIntervalMs;
    }

    let didWork = false;
    try {
      didWork = (await runNextTask()) === true;
    } catch (error) {
      logCallbackError(ledger, 'task.error', error);
    }

    if (didWork) {
      tasksRun += 1;
    } else {
      await sleep(idleSleepMs);
    }
  }

  const endedAt = clock().toISOString();
  const taskStates = countTaskStates(db, shiftId);
  const finalEvent = status === 'completed' ? 'shift.completed' : 'shift.stopped';
  const summary: ShiftSummary = {
    shiftId,
    processId,
    status,
    resumed,
    startedAt,
    endsAt,
    endedAt,
    scans,
    tasksRun,
    taskStates,
  };
  const reportGenerator = deps.reportGenerator ?? generateMorningReport;
  const redact = deps.redact ?? createRedactor([]);

  try {
    setShiftStatus(db, shiftId, status);
    if (deps.runsFile !== undefined) {
      await generateShiftReport(deps, shiftId, reportGenerator, redact);
    }
    ledger.write({
      agent: 'Conductor',
      step: 'shift',
      event: finalEvent,
      level: 'info',
      data: { shiftId, status, scans, tasksRun, taskStates },
    });
  } finally {
    markProcessExited(db, processId, status === 'stopped' ? 'stopped' : null);
    setShiftStatus(db, shiftId, status);
  }

  return summary;
}