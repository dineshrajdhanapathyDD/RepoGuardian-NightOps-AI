import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRedactor } from '../../src/guards/redact.ts';
import {
  createLedger,
  type EventSink,
  type LedgerEvent,
} from '../../src/store/ledger.ts';

const tempDirs: string[] = [];

function tempFile(name = 'events.jsonl'): string {
  const dir = mkdtempSync(join(tmpdir(), 'nightops-ledger-'));
  tempDirs.push(dir);
  return join(dir, name);
}

function readLines(file: string): string[] {
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  vi.restoreAllMocks();
});

describe('createLedger', () => {
  it('writes one JSON line with UTC millisecond timestamps and shift id', () => {
    const file = tempFile();
    const ledger = createLedger({
      file,
      shiftId: 'sh_20261222_1830',
      redact: createRedactor([]),
      clock: () => new Date('2026-12-22T18:41:07.512Z'),
    });

    ledger.write({
      taskId: 't_ab12',
      attempt: 1,
      agent: 'Fixer',
      step: 'fix',
      event: 'step.finished',
      level: 'info',
      durationMs: 214330,
      data: { changedFiles: 1 },
    });

    const lines = readLines(file);
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]) as LedgerEvent;
    expect(event).toMatchObject({
      ts: '2026-12-22T18:41:07.512Z',
      shiftId: 'sh_20261222_1830',
      taskId: 't_ab12',
      attempt: 1,
      agent: 'Fixer',
      step: 'fix',
      event: 'step.finished',
      level: 'info',
      durationMs: 214330,
      data: { changedFiles: 1 },
    });
    expect(event.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('appends several writes and never truncates the file', () => {
    const file = tempFile();
    const first = createLedger({
      file,
      shiftId: 'sh_1',
      redact: createRedactor([]),
      clock: () => new Date('2026-12-22T00:00:00.000Z'),
    });
    first.write({ agent: 'Scout', event: 'scan.started', level: 'info' });
    first.write({ agent: 'Scout', event: 'scan.finished', level: 'info' });

    const second = createLedger({
      file,
      shiftId: 'sh_1',
      redact: createRedactor([]),
      clock: () => new Date('2026-12-22T00:00:01.000Z'),
    });
    second.write({ agent: 'Triage', event: 'triage.finished', level: 'info' });

    const lines = readLines(file);
    expect(lines).toHaveLength(3);
    expect(lines.map((line) => (JSON.parse(line) as LedgerEvent).event)).toEqual([
      'scan.started',
      'scan.finished',
      'triage.finished',
    ]);
  });

  it('redacts secrets before writing the file and before calling sinks', () => {
    const file = tempFile();
    const secret = 'exact-secret-value';
    const captured: LedgerEvent[] = [];
    const sink: EventSink = { write: (event) => captured.push(event) };
    const ledger = createLedger({
      file,
      shiftId: 'sh_1',
      redact: createRedactor([secret]),
      sinks: [sink],
    });

    ledger.write({
      agent: 'Fixer',
      event: 'tirion.finished',
      level: 'info',
      data: { token: secret, nested: [secret] },
    });

    const fileEvent = JSON.parse(readLines(file)[0]) as LedgerEvent;
    const sinkEvent = captured[0];
    expect(fileEvent.data).toEqual({ token: '[REDACTED]', nested: ['[REDACTED]'] });
    expect(sinkEvent.data).toEqual({ token: '[REDACTED]', nested: ['[REDACTED]'] });
    expect(JSON.stringify(fileEvent)).not.toContain(secret);
  });

  it('reports a throwing sink to stderr without breaking the write', () => {
    const file = tempFile();
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const healthy: LedgerEvent[] = [];
    const ledger = createLedger({
      file,
      shiftId: 'sh_1',
      redact: createRedactor([]),
      sinks: [
        {
          write: () => {
            throw new Error('sink exploded');
          },
        },
        { write: (event) => healthy.push(event) },
      ],
    });

    expect(() =>
      ledger.write({ agent: 'Scout', event: 'heartbeat', level: 'info' }),
    ).not.toThrow();

    expect(readLines(file)).toHaveLength(1);
    expect(healthy).toHaveLength(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('sink exploded'));
  });

  it('creates a missing parent folder', () => {
    const file = tempFile(join('nested', 'deeper', 'events.jsonl'));
    const ledger = createLedger({
      file,
      shiftId: 'sh_1',
      redact: createRedactor([]),
    });

    ledger.write({ agent: 'Scout', event: 'heartbeat', level: 'info' });

    expect(readLines(file)).toHaveLength(1);
  });
});