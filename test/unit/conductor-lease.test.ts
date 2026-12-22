import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireLock,
  pidIsAlive,
  readLock,
  releaseLock,
  renewLock,
} from '../../src/conductor/lease.ts';
import type { LockRecord } from '../../src/conductor/lease.ts';

const tempDirs: string[] = [];
const NOW = new Date('2026-12-22T18:30:00.000Z');

function tempLockFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nightops-lease-'));
  tempDirs.push(dir);
  return join(dir, 'state', 'nightops.lock');
}

function writeHolder(file: string, overrides: Partial<LockRecord> = {}): LockRecord {
  const holder: LockRecord = {
    id: 'holder-1',
    pid: 4242,
    startedAt: '2026-12-22T18:00:00.000Z',
    heartbeatAt: '2026-12-22T18:29:59.000Z',
    ...overrides,
  };
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `${JSON.stringify(holder)}\n`, 'utf8');
  return holder;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('acquireLock', () => {
  it('writes a new lock and reports no takeover', () => {
    const file = tempLockFile();

    const result = acquireLock({ file, now: NOW, freshMs: 5_000 });

    expect(result).toEqual({ acquired: true, tookOver: false });
    const lock = readLock(file);
    expect(lock).toMatchObject({
      pid: process.pid,
      startedAt: NOW.toISOString(),
      heartbeatAt: NOW.toISOString(),
    });
    expect(lock?.id).toEqual(expect.any(String));
  });

  it('refuses a live holder whose heartbeat is fresh', () => {
    const file = tempLockFile();
    const holder = writeHolder(file);

    const result = acquireLock({
      file,
      now: NOW,
      freshMs: 5_000,
      isAlive: (pid) => pid === holder.pid,
    });

    expect(result).toEqual({ acquired: false, holder });
    expect(readLock(file)?.id).toBe(holder.id);
  });

  it('takes over a dead holder', () => {
    const file = tempLockFile();
    const holder = writeHolder(file);

    const result = acquireLock({
      file,
      now: NOW,
      freshMs: 5_000,
      isAlive: () => false,
    });

    expect(result).toMatchObject({ acquired: true, tookOver: true, previous: holder });
    expect(readLock(file)?.id).not.toBe(holder.id);
  });

  it('takes over a stale holder even when its pid is alive', () => {
    const file = tempLockFile();
    const holder = writeHolder(file, {
      heartbeatAt: '2026-12-22T18:00:00.000Z',
    });

    const result = acquireLock({
      file,
      now: NOW,
      freshMs: 5_000,
      isAlive: () => true,
    });

    expect(result).toMatchObject({ acquired: true, tookOver: true, previous: holder });
    expect(readLock(file)?.heartbeatAt).toBe(NOW.toISOString());
  });
});

describe('renewLock and releaseLock', () => {
  it('renews only by the owner id', () => {
    const file = tempLockFile();
    acquireLock({ file, now: NOW, freshMs: 5_000 });
    const lock = readLock(file) as LockRecord;
    const later = new Date('2026-12-22T18:31:00.000Z');

    expect(renewLock(file, 'wrong-id', later)).toBe(false);
    expect(renewLock(file, lock.id, later)).toBe(true);

    const renewed = readLock(file) as LockRecord;
    expect(renewed.id).toBe(lock.id);
    expect(renewed.startedAt).toBe(lock.startedAt);
    expect(renewed.heartbeatAt).toBe(later.toISOString());
  });

  it('releases only when the owner id matches', () => {
    const file = tempLockFile();
    acquireLock({ file, now: NOW, freshMs: 5_000 });
    const lock = readLock(file) as LockRecord;

    expect(releaseLock(file, 'wrong-id')).toBe(false);
    expect(existsSync(file)).toBe(true);

    expect(releaseLock(file, lock.id)).toBe(true);
    expect(existsSync(file)).toBe(false);
  });
});

describe('pidIsAlive', () => {
  it('recognizes the current process', () => {
    expect(pidIsAlive(process.pid)).toBe(true);
  });
});