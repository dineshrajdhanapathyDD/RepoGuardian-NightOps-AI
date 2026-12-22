import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface LockRecord {
  id: string;
  pid: number;
  startedAt: string;
  heartbeatAt: string;
}

export type LockTime = Date | number | string;

export interface AcquireLockOptions {
  file: string;
  now: LockTime;
  isAlive?: (pid: number) => boolean;
  freshMs?: number;
}

export type AcquireLockResult =
  | { acquired: true; tookOver: boolean; previous?: LockRecord }
  | { acquired: false; holder: LockRecord };

const DEFAULT_FRESH_MS = 3 * 60_000;

function toMillis(value: LockTime): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === 'number') {
    return value;
  }
  return Date.parse(value);
}

function toIso(value: LockTime): string {
  return new Date(toMillis(value)).toISOString();
}

function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return undefined;
}

function parseLockRecord(value: unknown): LockRecord | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || typeof record.pid !== 'number') {
    return undefined;
  }
  const startedAt = normalizeTimestamp(record.startedAt);
  const heartbeatAt = normalizeTimestamp(record.heartbeatAt);
  if (startedAt === undefined || heartbeatAt === undefined) {
    return undefined;
  }
  return { ...record, id: record.id, pid: record.pid, startedAt, heartbeatAt };
}

export function readLock(file: string): LockRecord | undefined {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  try {
    return parseLockRecord(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function writeLockAtomic(file: string, record: LockRecord): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record)}\n`, 'utf8');
  try {
    renameSync(temp, file);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Best effort cleanup; the original error is more useful.
    }
    throw error;
  }
}

export function acquireLock(options: AcquireLockOptions): AcquireLockResult {
  const { file, now, isAlive = pidIsAlive, freshMs = DEFAULT_FRESH_MS } = options;
  const nowMs = toMillis(now);
  const previous = readLock(file);

  if (previous) {
    const heartbeatMs = Date.parse(previous.heartbeatAt);
    const heartbeatFresh =
      Number.isFinite(heartbeatMs) && nowMs - heartbeatMs < freshMs;
    if (heartbeatFresh && isAlive(previous.pid)) {
      return { acquired: false, holder: previous };
    }
  }

  const nowIso = toIso(nowMs);
  const record: LockRecord = {
    id: randomUUID(),
    pid: process.pid,
    startedAt: nowIso,
    heartbeatAt: nowIso,
  };
  writeLockAtomic(file, record);

  if (previous) {
    return { acquired: true, tookOver: true, previous };
  }
  return { acquired: true, tookOver: false };
}

export function renewLock(file: string, id: string, now: LockTime): boolean {
  const current = readLock(file);
  if (!current || current.id !== id) {
    return false;
  }
  writeLockAtomic(file, { ...current, heartbeatAt: toIso(now) });
  return true;
}

export function releaseLock(file: string, id: string): boolean {
  const current = readLock(file);
  if (!current || current.id !== id) {
    return false;
  }
  try {
    rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}