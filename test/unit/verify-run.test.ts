import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runReportCommand, runVerifyRunCommand } from '../../src/cli.ts';
import { migrate, openDb } from '../../src/store/db.ts';
import { claim, complete } from '../../src/store/effects.ts';
import {
  createShift,
  insertGateResult,
  insertTaskIfAbsent,
} from '../../src/store/repos.ts';
import type { Db } from '../../src/store/sqlite.ts';
import {
  formatVerifyRun,
  verifyRun,
} from '../../src/verify-run/verify-run.ts';
import { createTempDb } from './store-test-helpers.ts';

const SHIFT_ID = 'sh_verify';
const START = '2026-12-22T18:00:00.000Z';
const START_MS = Date.parse(START);
const HOUR_SECONDS = 3600;
const HEAD_SHA = 'head-sha';

const SPAN_FAILURE = 'span 3600s < 21600s (6h)';
const GAP_FAILURE = 'longest gap 600s > 300s (5m)';
const OPERATOR_FAILURE = 'operator events: 1 (must be 0)';
const MISMATCH_FAILURE =
  'ready task task-ready gate revision stale-sha != head head-sha';
const DUPLICATE_FAILURE = 'duplicate effect key: dup-effect';
const HEARTBEAT_FAILURE = 'heartbeat count is 0';

const tempDirs: string[] = [];

interface LedgerLine {
  ts: string;
  event: string;
  data?: unknown;
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isoAt(seconds: number): string {
  return new Date(START_MS + seconds * 1000).toISOString();
}

function denseLedger(
  options: {
    hours?: number;
    heartbeat?: boolean;
    skip?: (second: number) => boolean;
    extra?: LedgerLine[];
  } = {},
): LedgerLine[] {
  const hours = options.hours ?? 6;
  const heartbeat = options.heartbeat ?? true;
  const lines: LedgerLine[] = [{ ts: isoAt(0), event: 'shift.started' }];
  for (let second = 0; second <= hours * HOUR_SECONDS; second += 60) {
    if (options.skip?.(second) === true) {
      continue;
    }
    lines.push({
      ts: isoAt(second),
      event: heartbeat ? 'heartbeat' : 'scan.tick',
    });
  }
  lines.push({ ts: isoAt(hours * HOUR_SECONDS), event: 'shift.completed' });
  if (options.extra !== undefined) {
    lines.push(...options.extra);
  }
  return lines;
}

function serializeLedger(lines: readonly LedgerLine[]): string {
  return lines
    .map((line) =>
      JSON.stringify({
        agent: 'Conductor',
        level: 'info',
        shiftId: SHIFT_ID,
        ...line,
      }),
    )
    .join('\n');
}

function writeLedger(lines: readonly LedgerLine[]): string {
  const dir = makeTempDir('nightops-verify-ledger-');
  const file = join(dir, 'shift.jsonl');
  writeFileSync(file, `${serializeLedger(lines)}\n`, 'utf8');
  return file;
}

function addShift(db: Db): void {
  createShift(db, {
    id: SHIFT_ID,
    startedAt: START,
    endsAt: isoAt(7 * HOUR_SECONDS),
    status: 'completed',
    repo: 'octo/repo',
    baseBranch: 'main',
    configJson: '{}',
    gitSha: 'base-sha',
    host: 'test-host',
  });
}

function addTask(
  db: Db,
  input: { id: string; state: string; headSha?: string | null },
): void {
  insertTaskIfAbsent(db, {
    id: input.id,
    idemKey: `idem-${input.id}`,
    shiftId: SHIFT_ID,
    findingKeys: '[]',
    title: `Task ${input.id}`,
    priority: 1,
    risk: 'low',
    state: input.state,
    headSha: input.headSha === undefined ? null : input.headSha,
    createdAt: START,
    updatedAt: START,
  });
}

function addGate(db: Db, taskId: string, revision: string): void {
  insertGateResult(db, {
    taskId,
    prNumber: 1,
    revision,
    status: 'OK',
    conditionsJson: '[]',
    issuesJson: '[]',
    fetchedAt: START,
  });
}

function addDoneEffect(db: Db, key: string): void {
  claim(db, {
    idemKey: key,
    kind: 'github.push',
    taskId: 'task-ready',
    request: { key },
    now: START,
  });
  complete(db, key, { ok: true }, isoAt(60));
}

function addDuplicateDoneEffects(db: Db, key: string): void {
  db.exec('ALTER TABLE effects RENAME TO effects_unique');
  db.exec(`CREATE TABLE effects(
    idem_key TEXT,
    kind TEXT,
    task_id TEXT,
    state TEXT,
    request_json TEXT,
    result_json TEXT,
    created_at TEXT,
    done_at TEXT
  )`);
  const insert = db.prepare(
    `INSERT INTO effects(
       idem_key, kind, task_id, state, request_json, result_json, created_at, done_at
     ) VALUES (?, 'github.push', 'task-ready', 'done', '{}', '{}', ?, ?)`,
  );
  insert.run(key, START, START);
  insert.run(key, START, START);
}

function seedPassingState(db: Db): void {
  addShift(db);
  addTask(db, {
    id: 'task-ready',
    state: 'ready_for_review',
    headSha: HEAD_SHA,
  });
  addGate(db, 'task-ready', HEAD_SHA);
  addDoneEffect(db, 'effect-1');
}

interface CliFixture {
  dir: string;
  stateDir: string;
  runsDir: string;
  env: NodeJS.ProcessEnv;
}

function makeCliFixture(): CliFixture {
  const dir = makeTempDir('nightops-verify-cli-');
  const stateDir = join(dir, 'state');
  const runsDir = join(dir, 'runs');
  mkdirSync(runsDir, { recursive: true });
  return {
    dir,
    stateDir,
    runsDir,
    env: {
      NIGHTOPS_STATE_DIR: stateDir,
      NIGHTOPS_RUNS_DIR: runsDir,
    },
  };
}

function seedCliDb(stateDir: string, seed: (db: Db) => void): void {
  const db = openDb(join(stateDir, 'nightops.db'));
  try {
    migrate(db);
    seed(db);
  } finally {
    db.close();
  }
}

function writeCliLedger(runsDir: string, lines: readonly LedgerLine[]): void {
  writeFileSync(
    join(runsDir, `${SHIFT_ID}.jsonl`),
    `${serializeLedger(lines)}\n`,
    'utf8',
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('verifyRun', () => {
  it('passes a six-hour ledger with dense heartbeats and matching gate state', () => {
    const { db } = createTempDb();
    seedPassingState(db);
    const runsFile = writeLedger(denseLedger());

    const result = verifyRun({ runsFile, db, shiftId: SHIFT_ID });

    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.metrics).toEqual({
      firstEventAt: START,
      lastEventAt: isoAt(6 * HOUR_SECONDS),
      spanSeconds: 21600,
      longestGapSeconds: 60,
      heartbeatCount: 361,
      operatorEvents: 0,
      restarts: 0,
      recoveryResumed: 0,
      recoveryRequeued: 0,
      tasksByFinalState: { ready_for_review: 1 },
      readyPrRevisionMismatches: [],
      duplicateEffectKeys: [],
    });

    const formatted = formatVerifyRun(result);
    expect(formatted).toContain('verify-run: PASS');
    expect(formatted).toContain('spanSeconds: 21600');
    expect(formatted).toContain('longestGapSeconds: 60');
    expect(formatted).toContain('heartbeatCount: 361');
    expect(formatted).toContain('tasksByFinalState: ready_for_review=1');
    expect(formatted).toContain('failures: none');
  });

  it('fails a short span with the exact failure string', () => {
    const { db } = createTempDb();
    seedPassingState(db);
    const runsFile = writeLedger(denseLedger({ hours: 1 }));

    const result = verifyRun({ runsFile, db, shiftId: SHIFT_ID });

    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([SPAN_FAILURE]);
    expect(result.metrics.spanSeconds).toBe(3600);
    expect(formatVerifyRun(result)).toContain(`- ${SPAN_FAILURE}`);
  });

  it('fails a ten-minute gap with the exact failure string', () => {
    const { db } = createTempDb();
    seedPassingState(db);
    const runsFile = writeLedger(
      denseLedger({
        skip: (second) =>
          second > 3 * HOUR_SECONDS && second < 3 * HOUR_SECONDS + 600,
      }),
    );

    const result = verifyRun({ runsFile, db, shiftId: SHIFT_ID });

    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([GAP_FAILURE]);
    expect(result.metrics.longestGapSeconds).toBe(600);
    expect(result.metrics.heartbeatCount).toBe(352);
    expect(formatVerifyRun(result)).toContain(`- ${GAP_FAILURE}`);
  });

  it('fails operator console input with the exact failure string', () => {
    const { db } = createTempDb();
    seedPassingState(db);
    const runsFile = writeLedger(
      denseLedger({
        extra: [{ ts: isoAt(2 * HOUR_SECONDS), event: 'operator.console' }],
      }),
    );

    const result = verifyRun({ runsFile, db, shiftId: SHIFT_ID });

    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([OPERATOR_FAILURE]);
    expect(result.metrics.operatorEvents).toBe(1);
    expect(formatVerifyRun(result)).toContain(`- ${OPERATOR_FAILURE}`);
  });

  it('fails a ready task whose gate revision differs from its head', () => {
    const { db } = createTempDb();
    addShift(db);
    addTask(db, {
      id: 'task-ready',
      state: 'ready_for_review',
      headSha: HEAD_SHA,
    });
    addGate(db, 'task-ready', 'stale-sha');
    addDoneEffect(db, 'effect-1');
    const runsFile = writeLedger(denseLedger());

    const result = verifyRun({ runsFile, db, shiftId: SHIFT_ID });

    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([MISMATCH_FAILURE]);
    expect(result.metrics.readyPrRevisionMismatches).toEqual(['task-ready']);
    expect(formatVerifyRun(result)).toContain(`- ${MISMATCH_FAILURE}`);
  });

  it('fails a duplicate done effect key with the exact failure string', () => {
    const { db } = createTempDb();
    addShift(db);
    addTask(db, {
      id: 'task-ready',
      state: 'ready_for_review',
      headSha: HEAD_SHA,
    });
    addGate(db, 'task-ready', HEAD_SHA);
    addDuplicateDoneEffects(db, 'dup-effect');
    const runsFile = writeLedger(denseLedger());

    const result = verifyRun({ runsFile, db, shiftId: SHIFT_ID });

    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([DUPLICATE_FAILURE]);
    expect(result.metrics.duplicateEffectKeys).toEqual(['dup-effect']);
    expect(formatVerifyRun(result)).toContain(`- ${DUPLICATE_FAILURE}`);
  });

  it('fails zero heartbeats during a non-zero span with the exact failure string', () => {
    const { db } = createTempDb();
    seedPassingState(db);
    const runsFile = writeLedger(denseLedger({ heartbeat: false }));

    const result = verifyRun({ runsFile, db, shiftId: SHIFT_ID });

    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([HEARTBEAT_FAILURE]);
    expect(result.metrics.heartbeatCount).toBe(0);
    expect(result.metrics.spanSeconds).toBe(21600);
    expect(result.metrics.longestGapSeconds).toBe(60);
    expect(formatVerifyRun(result)).toContain(`- ${HEARTBEAT_FAILURE}`);
  });

  it('counts restarts, resumed tasks and requeued tasks from the ledger', () => {
    const { db } = createTempDb();
    addShift(db);
    const runsFile = writeLedger(
      denseLedger({
        extra: [
          { ts: isoAt(HOUR_SECONDS), event: 'shift.started' },
          { ts: isoAt(HOUR_SECONDS + 10), event: 'recovery.started' },
          {
            ts: isoAt(HOUR_SECONDS + 20),
            event: 'recovery.task_resumed',
          },
          {
            ts: isoAt(HOUR_SECONDS + 30),
            event: 'recovery.task_requeued',
          },
        ],
      }),
    );

    const result = verifyRun({ runsFile, db, shiftId: SHIFT_ID });

    expect(result.ok).toBe(true);
    expect(result.metrics.restarts).toBe(2);
    expect(result.metrics.recoveryResumed).toBe(1);
    expect(result.metrics.recoveryRequeued).toBe(1);
    expect(formatVerifyRun(result)).toContain('tasksByFinalState: none');
  });

  it('ignores blank lines and records without a usable timestamp', () => {
    const { db } = createTempDb();
    addShift(db);
    const dir = makeTempDir('nightops-verify-parse-');
    const file = join(dir, 'shift.jsonl');
    writeFileSync(
      file,
      [
        '',
        JSON.stringify({ ts: START, event: 'heartbeat' }),
        'null',
        JSON.stringify({ ts: 'not-a-date', event: 'heartbeat' }),
        JSON.stringify({ event: 'heartbeat' }),
        '',
      ].join('\n'),
      'utf8',
    );

    const result = verifyRun({ runsFile: file, db, shiftId: SHIFT_ID });

    expect(result.metrics.firstEventAt).toBe(START);
    expect(result.metrics.lastEventAt).toBe(START);
    expect(result.metrics.spanSeconds).toBe(0);
    expect(result.metrics.heartbeatCount).toBe(3);
  });

  it('flags ready tasks that have no head sha or no gate result', () => {
    const { db } = createTempDb();
    addShift(db);
    addTask(db, { id: 'task-no-gate', state: 'ready_for_review', headSha: HEAD_SHA });
    addTask(db, { id: 'task-no-head', state: 'ready_for_review' });
    addGate(db, 'task-no-head', HEAD_SHA);
    const runsFile = writeLedger(denseLedger());

    const result = verifyRun({ runsFile, db, shiftId: SHIFT_ID });

    expect(result.metrics.readyPrRevisionMismatches).toEqual([
      'task-no-gate',
      'task-no-head',
    ]);
    expect(result.failures).toEqual([
      'ready task task-no-gate gate revision missing != head head-sha',
      'ready task task-no-head gate revision head-sha != head missing',
    ]);
  });

  it('throws a line-numbered error for malformed ledger JSON', () => {
    const { db } = createTempDb();
    const dir = makeTempDir('nightops-verify-bad-');
    const file = join(dir, 'shift.jsonl');
    writeFileSync(file, '{not json}\n', 'utf8');

    expect(() => verifyRun({ runsFile: file, db, shiftId: SHIFT_ID })).toThrow(
      'invalid ledger JSON at line 1',
    );
  });
});

describe('runVerifyRunCommand', () => {
  it('prints the formatted result and exits 0 for a passing shift', () => {
    const { dir, stateDir, runsDir, env } = makeCliFixture();
    seedCliDb(stateDir, seedPassingState);
    writeCliLedger(runsDir, denseLedger());
    const output: string[] = [];
    const errors: string[] = [];

    const code = runVerifyRunCommand({
      cwd: dir,
      env,
      log: (line) => output.push(line),
      errorLog: (line) => errors.push(line),
    });

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(output.join('\n')).toContain('verify-run: PASS');
    expect(output.join('\n')).toContain('spanSeconds: 21600');
  });

  it('defaults to the latest shift and exits 1 on failures', () => {
    const { dir, stateDir, runsDir, env } = makeCliFixture();
    seedCliDb(stateDir, seedPassingState);
    writeCliLedger(runsDir, denseLedger({ hours: 1 }));
    const output: string[] = [];

    const code = runVerifyRunCommand({
      cwd: dir,
      env,
      log: (line) => output.push(line),
    });

    expect(code).toBe(1);
    expect(output.join('\n')).toContain('verify-run: FAIL');
    expect(output.join('\n')).toContain(SPAN_FAILURE);
  });

  it('reports a missing shift', () => {
    const { dir, stateDir, env } = makeCliFixture();
    seedCliDb(stateDir, () => undefined);
    const errors: string[] = [];

    const code = runVerifyRunCommand({
      cwd: dir,
      env,
      log: () => undefined,
      errorLog: (line) => errors.push(line),
    });

    expect(code).toBe(1);
    expect(errors).toEqual(['nightops verify-run: no shift found']);
  });
});

describe('runReportCommand', () => {
  it('writes the morning report and prints its markdown path', () => {
    const { dir, stateDir, runsDir, env } = makeCliFixture();
    seedCliDb(stateDir, seedPassingState);
    const output: string[] = [];
    const errors: string[] = [];

    const code = runReportCommand({
      cwd: dir,
      env,
      log: (line) => output.push(line),
      errorLog: (line) => errors.push(line),
    });

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(output).toEqual([join(runsDir, SHIFT_ID, 'morning-report.md')]);
  });

  it('exits 1 with the shift id in the error for an unknown shift', () => {
    const { dir, stateDir, env } = makeCliFixture();
    seedCliDb(stateDir, seedPassingState);
    const errors: string[] = [];

    const code = runReportCommand({
      cwd: dir,
      env,
      shiftId: 'missing-shift',
      log: () => undefined,
      errorLog: (line) => errors.push(line),
    });

    expect(code).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('nightops report: ');
    expect(errors[0]).toContain('shift not found: missing-shift');
  });
});