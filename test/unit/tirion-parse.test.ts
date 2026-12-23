import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  classifyOutcome,
  parseTirionResult,
  TirionResultError,
} from '../../src/tools/tirion.ts';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'tirion');

function fixture(name: string): string {
  return readFileSync(join(FIXTURE_DIR, name), 'utf8');
}

function parseFixture(name: string): ReturnType<typeof parseTirionResult> {
  return parseTirionResult(fixture(name));
}

describe('parseTirionResult', () => {
  it('parses the successful build fixture with a session id and USD cost', () => {
    const result = parseFixture('result-success-build.json');

    expect(result.sessionId).toBe('sess_42cf48e159aece34');
    expect(result.status).toBe('completed');
    expect(result.exitCode).toBe(0);
    expect(result.classification).toBe('success');
    expect(result.finalText).toContain('Created:');
    expect(result.costUsd).not.toBeNull();
    expect(result.costUsd as number).toBeGreaterThan(0);
    expect(result.costUsd).toBeCloseTo(0.033219, 6);
    expect(result.usage).toBeDefined();
  });

  it('parses the trivial success fixture', () => {
    const result = parseFixture('result-success-trivial.json');

    expect(result.sessionId).toBe('sess_4dc8ede16ecf629e');
    expect(result.status).toBe('completed');
    expect(result.costUsd as number).toBeGreaterThan(0);
  });

  it('parses the incomplete fixture and classifies it as an attempt failure', () => {
    const result = parseFixture('result-incomplete-toolfail.json');

    expect(result.sessionId).toBe('sess_ca5070309da8fa19');
    expect(result.status).toBe('incomplete');
    expect(result.exitCode).toBe(1);
    expect(result.classification).toBe('incomplete');
    expect(classifyOutcome(result.exitCode, result.classification, result.status).action).toBe(
      'attempt_failed',
    );
  });

  it('allows unknown extra fields', () => {
    const result = parseTirionResult(
      JSON.stringify({
        schema_version: 1,
        session_id: 'sess_extra',
        outcome: { status: 'completed', future_field: true },
        exit_code: 0,
        exit_classification: 'success',
        final_text: 'done',
        usage: { session: { estimated_usd_micros: 1_000_000 } },
        another_future_field: { nested: [1, 2, 3] },
      }),
    );

    expect(result.sessionId).toBe('sess_extra');
    expect(result.costUsd).toBe(1);
  });

  it('returns a null cost when usage is absent or has no estimate', () => {
    const noUsage = parseTirionResult(
      JSON.stringify({
        session_id: 'sess_no_usage',
        outcome: { status: 'completed' },
        exit_code: 0,
        exit_classification: 'success',
      }),
    );
    expect(noUsage.costUsd).toBeNull();
    expect(noUsage.finalText).toBe('');

    const noEstimate = parseTirionResult(
      JSON.stringify({
        session_id: 'sess_no_estimate',
        outcome: { status: 'completed' },
        exit_code: 0,
        exit_classification: 'success',
        usage: { session: { input_tokens: 10 }, turn: { output_tokens: 2 } },
      }),
    );
    expect(noEstimate.costUsd).toBeNull();
  });

  it('falls back to turn usage when session usage has no estimate', () => {
    const result = parseTirionResult(
      JSON.stringify({
        session_id: 'sess_turn_cost',
        outcome: { status: 'completed' },
        exit_code: 0,
        exit_classification: 'success',
        usage: { session: {}, turn: { estimated_usd_micros: 2_500_000 } },
      }),
    );

    expect(result.costUsd).toBe(2.5);
  });

  it('throws a typed error for invalid JSON', () => {
    try {
      parseTirionResult('{not json');
      expect.unreachable('expected parseTirionResult to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(TirionResultError);
      expect((error as TirionResultError).kind).toBe('invalid_json');
    }
  });

  it('throws a typed error when the session id is missing', () => {
    for (const payload of [
      { outcome: { status: 'completed' }, exit_code: 0 },
      { session_id: '', outcome: { status: 'completed' } },
      { session_id: 42, outcome: { status: 'completed' } },
    ]) {
      try {
        parseTirionResult(JSON.stringify(payload));
        expect.unreachable('expected parseTirionResult to throw');
      } catch (error) {
        expect(error).toBeInstanceOf(TirionResultError);
        expect((error as TirionResultError).kind).toBe('missing_session_id');
      }
    }
  });

  it('throws a typed error for a malformed result shape', () => {
    try {
      parseTirionResult(
        JSON.stringify({
          session_id: 'sess_bad_shape',
          outcome: { status: 'completed' },
          exit_code: 'zero',
        }),
      );
      expect.unreachable('expected parseTirionResult to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(TirionResultError);
      expect((error as TirionResultError).kind).toBe('invalid_result');
    }
  });
});