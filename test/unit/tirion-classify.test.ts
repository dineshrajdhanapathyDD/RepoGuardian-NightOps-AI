import { describe, expect, it } from 'vitest';
import {
  classifyOutcome,
  type TirionAction,
  type TirionStatus,
} from '../../src/tools/tirion.ts';

interface Case {
  exitCode: number;
  classification: string;
  status: TirionStatus;
  action: TirionAction;
}

const CASES: readonly Case[] = [
  { exitCode: 0, classification: 'success', status: 'completed', action: 'ok' },
  { exitCode: 1, classification: 'incomplete', status: 'incomplete', action: 'attempt_failed' },
  { exitCode: 1, classification: 'failure', status: 'failed', action: 'attempt_failed' },
  { exitCode: 1, classification: 'permission_fail', status: 'failed', action: 'needs_human' },
  { exitCode: 75, classification: 'connection_lost', status: 'failed', action: 'retry_later' },
  { exitCode: 75, classification: 'unknown', status: 'failed', action: 'retry_later' },
  { exitCode: 1, classification: 'connection_lost', status: 'failed', action: 'retry_later' },
  { exitCode: 143, classification: 'cancelled', status: 'cancelled', action: 'attempt_failed' },
  { exitCode: 1, classification: 'cancelled', status: 'cancelled', action: 'attempt_failed' },
  { exitCode: 1, classification: 'budget_cap', status: 'failed', action: 'attempt_failed' },
  { exitCode: 0, classification: 'success', status: 'incomplete', action: 'attempt_failed' },
  { exitCode: 1, classification: 'success', status: 'completed', action: 'attempt_failed' },
];

describe('classifyOutcome', () => {
  it.each(CASES)(
    'maps exit $exitCode / $classification / $status to $action',
    ({ exitCode, classification, status, action }) => {
      const decision = classifyOutcome(exitCode, classification, status);

      expect(decision.action).toBe(action);
      expect(decision.reason.length).toBeGreaterThan(0);
    },
  );

  it('marks exit 143 as a timeout and permission failures as needing a human', () => {
    expect(classifyOutcome(143, 'cancelled', 'cancelled').reason).toBe('timeout');
    expect(classifyOutcome(1, 'permission_fail', 'failed').reason).toBe('permission_fail');
    expect(classifyOutcome(75, 'connection_lost', 'failed').reason).toBe('connection_lost');
  });
});