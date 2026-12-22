import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runShift } from '../../src/conductor/conductor.ts';
import type { RunShiftDeps } from '../../src/conductor/conductor.ts';
import { createRedactor } from '../../src/guards/redact.ts';
import { createLedger } from '../../src/store/ledger.ts';
import type { LedgerEvent } from '../../src/store/ledger.ts';
import { createShift, getShift, latestShift } from '../../src/store/repos.ts';
import { createTempDb } from './store-test-helpers.ts';

const tempDirs: string[] = [];
const START = '2026-12-22T18:30:45.000Z';

function fakeClock(start: string) {
  let current = Date.parse(start);
  return {
    clock: () => new Date(current),
    advance(ms: number) {
      current += ms;
    },
    nowMs: () => current,
  };
}

function readEvents(file: string): LedgerEvent[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as LedgerEvent);
}

function setup(start = START) {
  const { db } = createTempDb();
  const dir = mkdtempSync(join(tmpdir(), 'nightops-conductor-'));
  tempDirs.push(dir);
  const time = fakeClock(start);
  const ledgerFile = join(dir, 'events.jsonl');
  const ledger = createLedger({
    file: ledgerFile,
    shiftId: 'sh_test',
    redact: createRedactor([]),
    clock: time.clock,
  });
  return { db, time, ledger, ledgerFile };
}

function baseDeps(
  overrides: Partial<RunShiftDeps> & Pick<RunShiftDeps, 'db' | 'ledger' | 'clock' | 'sleep'>,
): RunShiftDeps {
  return {
    config: { shiftDurationHours: 1, scanIntervalMin: 15, targetRepo: 'octo/repo' },
    shouldStop: () => false,
    scan: () => undefined,
    runNextTask: () => false,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('runShift', () => {
  it('creates a shift and scans immediately then on the scan interval', async () => {
    const { db, time, ledger, ledgerFile } = setup();
    const sleeps: number[] = [];
    const scanTimes: string[] = [];

    const summary = await runShift(
      baseDeps({
        db,
        ledger,
        clock: time.clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          time.advance(ms);
        },
        scan: () => {
          scanTimes.push(time.clock().toISOString());
        },
      }),
    );

    expect(scanTimes).toEqual([
      '2026-12-22T18:30:45.000Z',
      '2026-12-22T18:45:45.000Z',
      '2026-12-22T19:00:45.000Z',
      '2026-12-22T19:15:45.000Z',
    ]);
    expect(sleeps).toHaveLength(720);
    expect(new Set(sleeps)).toEqual(new Set([5_000]));
    expect(summary).toMatchObject({
      shiftId: 'sh_20261222_1830',
      status: 'completed',
      resumed: false,
      scans: 4,
      tasksRun: 0,
      startedAt: START,
      endsAt: '2026-12-22T19:30:45.000Z',
    });

    const shift = getShift(db, 'sh_20261222_1830');
    expect(shift).toMatchObject({
      started_at: START,
      ends_at: '2026-12-22T19:30:45.000Z',
      status: 'completed',
      repo: 'octo/repo',
    });
    const processRow = db
      .prepare('SELECT status, exit_reason FROM processes WHERE shift_id = ?')
      .get('sh_20261222_1830') as { status: string; exit_reason: string | null };
    expect(processRow).toEqual({ status: 'exited', exit_reason: null });

    const events = readEvents(ledgerFile);
    expect(events.map((event) => event.event)).toEqual([
      'shift.started',
      'shift.completed',
    ]);
  });

  it('logs failing callbacks and keeps looping', async () => {
    const { db, time, ledger, ledgerFile } = setup();

    const summary = await runShift(
      baseDeps({
        config: { shiftDurationHours: 0.01, scanIntervalMin: 15 },
        db,
        ledger,
        clock: time.clock,
        sleep: async (ms) => {
          time.advance(ms);
        },
        scan: () => {
          throw new Error('scan exploded');
        },
        runNextTask: () => {
          throw new Error('task exploded');
        },
      }),
    );

    expect(summary.status).toBe('completed');
    expect(summary.scans).toBe(1);
    expect(summary.tasksRun).toBe(0);

    const errors = readEvents(ledgerFile).filter((event) => event.level === 'error');
    expect(errors[0]).toMatchObject({
      event: 'scan.error',
      data: { error: 'scan exploded' },
    });
    expect(errors[1]).toMatchObject({
      event: 'task.error',
      data: { error: 'task exploded' },
    });
    expect(errors.filter((event) => event.event === 'scan.error')).toHaveLength(1);
    expect(
      errors.filter((event) => event.event === 'task.error').length,
    ).toBeGreaterThan(1);
  });

  it('stops when shouldStop returns true', async () => {
    const { db, time, ledger, ledgerFile } = setup();
    const startMs = time.nowMs();

    const summary = await runShift(
      baseDeps({
        db,
        ledger,
        clock: time.clock,
        sleep: async (ms) => {
          time.advance(ms);
        },
        shouldStop: () => time.nowMs() - startMs >= 10_000,
      }),
    );

    expect(summary.status).toBe('stopped');
    expect(summary.scans).toBe(1);
    expect(getShift(db, summary.shiftId)?.status).toBe('stopped');
    expect(
      readEvents(ledgerFile).map((event) => event.event),
    ).toEqual(['shift.started', 'shift.stopped']);
  });

  it('resumes a running shift with a future end time', async () => {
    const { db, time, ledger, ledgerFile } = setup();
    const endsAt = new Date(time.nowMs() + 10_000).toISOString();
    createShift(db, {
      id: 'sh_existing',
      startedAt: new Date(time.nowMs() - 60_000).toISOString(),
      endsAt,
      status: 'running',
      repo: 'octo/repo',
      baseBranch: 'main',
      configJson: '{}',
      gitSha: 'abc',
      host: 'host',
    });

    const summary = await runShift(
      baseDeps({
        config: { shiftDurationHours: 7, scanIntervalMin: 15 },
        db,
        ledger,
        clock: time.clock,
        sleep: async (ms) => {
          time.advance(ms);
        },
      }),
    );

    expect(summary).toMatchObject({
      shiftId: 'sh_existing',
      status: 'completed',
      resumed: true,
      endsAt,
    });
    expect(latestShift(db)?.id).toBe('sh_existing');
    const count = db.prepare('SELECT count(*) AS count FROM shifts').get() as {
      count: number;
    };
    expect(count.count).toBe(1);
    expect(readEvents(ledgerFile).map((event) => event.event)).toEqual([
      'shift.resumed',
      'shift.completed',
    ]);
  });
});