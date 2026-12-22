import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Redact } from '../guards/redact.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LedgerEvent {
  ts: string;
  shiftId: string;
  taskId?: string;
  attempt?: number;
  agent: string;
  step?: string;
  event: string;
  level: LogLevel;
  durationMs?: number;
  data?: unknown;
}

export interface EventSink {
  write(event: LedgerEvent): void;
}

export type LedgerWrite = Omit<LedgerEvent, 'ts' | 'shiftId'> &
  Partial<Pick<LedgerEvent, 'ts' | 'shiftId'>>;

export interface LedgerOptions {
  file: string;
  shiftId: string;
  redact: Redact;
  sinks?: EventSink[];
  clock?: () => Date;
}

export interface Ledger {
  write(partial: LedgerWrite): void;
  file: string;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createLedger(options: LedgerOptions): Ledger {
  const { file, shiftId, redact, sinks = [], clock = () => new Date() } = options;

  const write = (partial: LedgerWrite): void => {
    const event = redact({
      ...partial,
      ts: clock().toISOString(),
      shiftId,
    } as LedgerEvent);

    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8');

    for (const sink of sinks) {
      try {
        sink.write(event);
      } catch (error) {
        console.error(`[ledger] sink failed: ${describeError(error)}`);
      }
    }
  };

  return { write, file };
}