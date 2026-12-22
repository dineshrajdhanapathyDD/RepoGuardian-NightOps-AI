import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startHeartbeat } from '../../src/conductor/heartbeat.ts';
import type { HeartbeatTimers } from '../../src/conductor/heartbeat.ts';
import { acquireLock, readLock } from '../../src/conductor/lease.ts';
import { createRedactor } from '../../src/guards/redact.ts';
import { createLedger } from '../../src/store/ledger.ts';
import type { LedgerEvent, LedgerWrite } from '../../src/store/ledger.ts';
import { insertProcess } from '../../src/store/repos.ts';
import { createTempDb } from './store-test-helpers.ts';

const tempDirs: string[] = [];
const NOW = new Date('2026-12-22T18:30:00.000Z');

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nightops-heartbeat-'));
  tempDirs.push(dir);
  return dir;
}

function readEvents(file: string): LedgerEvent[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as LedgerEvent);
}

function fakeTimers(): HeartbeatTimers & {
  tick: () => void;
  intervalMs: () => number | undefined;
  cleared: () => unknown;
} {
  let callback: (() => void) | undefined;
  let interval: number | undefined;
  let clearedHandle: unknown;
  return {
    setInterval(cb, ms) {
      callback = cb;
      interval = ms;
      return 42;
    },
    clearInterval(handle) {
      clearedHandle = handle;
    },
    tick() {
      if (!callback) {
        throw new Error('interval callback was not registered');
      }
      callback();
    },
    intervalMs: () => interval,
    cleared: () => clearedHandle,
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

describe('startHeartbeat', () => {
  it('writes the heartbeat event, updates the process row and renews the lock', () => {
    const { db } = createTempDb();
    const dir = tempDir();
    const lockFile = join(dir, 'nightops.lock');
    const startedAt = new Date(NOW.getTime() - 60_000);
    acquireLock({ file: lockFile, now: startedAt, freshMs: 180_000 });
    const lock = readLock(lockFile);
    expect(lock).toBeDefined();
    insertProcess(db, {
      id: 'proc-1',
      shiftId: 'sh_1',
      pid: process.pid,
      startedAt: startedAt.toISOString(),
      lastHeartbeatAt: startedAt.toISOString(),
      status: 'running',
    });

    const ledgerFile = join(dir, 'runs', 'sh_1.jsonl');
    const ledger = createLedger({
      file: ledgerFile,
      shiftId: 'sh_1',
      redact: createRedactor([]),
      clock: () => NOW,
    });
    const timers = fakeTimers();

    const heartbeat = startHeartbeat({
      intervalMs: 60_000,
      ledger,
      db,
      processId: 'proc-1',
      lockFile,
      lockId: (lock as NonNullable<typeof lock>).id,
      clock: () => NOW,
      timers,
    });

    expect(timers.intervalMs()).toBe(60_000);
    timers.tick();

    const events = readEvents(ledgerFile);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      ts: NOW.toISOString(),
      shiftId: 'sh_1',
      agent: 'Conductor',
      event: 'heartbeat',
      level: 'info',
      data: {
        pid: process.pid,
        uptimeS: expect.any(Number),
        rssMb: expect.any(Number),
        heapMb: expect.any(Number),
      },
    });

    const processRow = db
      .prepare('SELECT last_heartbeat_at, status FROM processes WHERE id = ?')
      .get('proc-1') as { last_heartbeat_at: string; status: string };
    expect(processRow).toEqual({
      last_heartbeat_at: NOW.toISOString(),
      status: 'running',
    });

    const renewed = readLock(lockFile);
    expect(renewed?.id).toBe(lock?.id);
    expect(renewed?.heartbeatAt).toBe(NOW.toISOString());

    heartbeat.stop();
    expect(timers.cleared()).toBe(42);
  });

  it('catches a throwing tick and logs it at error level', () => {
    const { db } = createTempDb();
    const dir = tempDir();
    const lockFile = join(dir, 'nightops.lock');
    acquireLock({ file: lockFile, now: NOW, freshMs: 180_000 });
    const lock = readLock(lockFile);
    const writes: LedgerEvent[] = [];
    const ledger = {
      write(partial: LedgerWrite): void {
        const event = {
          ...partial,
          ts: NOW.toISOString(),
          shiftId: 'sh_1',
        } as LedgerEvent;
        writes.push(event);
        if (event.event === 'heartbeat') {
          throw new Error('tick exploded');
        }
      },
    };
    const timers = fakeTimers();

    const heartbeat = startHeartbeat({
      intervalMs: 60_000,
      ledger,
      db,
      processId: 'proc-missing',
      lockFile,
      lockId: (lock as NonNullable<typeof lock>).id,
      clock: () => NOW,
      timers,
    });

    expect(() => timers.tick()).not.toThrow();
    expect(writes.map((event) => event.event)).toEqual([
      'heartbeat',
      'heartbeat',
    ]);
    expect(writes[1]).toMatchObject({
      level: 'error',
      data: { error: 'tick exploded' },
    });

    heartbeat.stop();
  });
});