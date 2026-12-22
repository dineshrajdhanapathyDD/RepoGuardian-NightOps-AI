import type { Ledger } from '../store/ledger.ts';
import { heartbeatProcess } from '../store/repos.ts';
import type { Db } from '../store/sqlite.ts';
import { renewLock } from './lease.ts';

export interface HeartbeatTimers {
  setInterval: (callback: () => void, intervalMs: number) => unknown;
  clearInterval: (handle: unknown) => void;
}

export interface HeartbeatOptions {
  intervalMs: number;
  ledger: Pick<Ledger, 'write'>;
  db: Db;
  processId: string;
  lockFile: string;
  lockId: string;
  clock: () => Date;
  timers?: HeartbeatTimers;
}

export interface Heartbeat {
  stop: () => void;
}

const defaultTimers: HeartbeatTimers = {
  setInterval: (callback, intervalMs) => setInterval(callback, intervalMs),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bytesToMb(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

export function startHeartbeat(options: HeartbeatOptions): Heartbeat {
  const {
    intervalMs,
    ledger,
    db,
    processId,
    lockFile,
    lockId,
    clock,
    timers = defaultTimers,
  } = options;

  const tick = (): void => {
    try {
      const now = clock();
      const memory = process.memoryUsage();
      ledger.write({
        agent: 'Conductor',
        step: 'heartbeat',
        event: 'heartbeat',
        level: 'info',
        data: {
          pid: process.pid,
          uptimeS: Math.round(process.uptime()),
          rssMb: bytesToMb(memory.rss),
          heapMb: bytesToMb(memory.heapUsed),
        },
      });
      heartbeatProcess(db, processId, now.toISOString());
      renewLock(lockFile, lockId, now);
    } catch (error) {
      const message = describeError(error);
      try {
        ledger.write({
          agent: 'Conductor',
          step: 'heartbeat',
          event: 'heartbeat',
          level: 'error',
          data: { error: message },
        });
      } catch {
        console.error(`[heartbeat] ${message}`);
      }
    }
  };

  const handle = timers.setInterval(tick, intervalMs);
  let stopped = false;

  return {
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      timers.clearInterval(handle);
    },
  };
}