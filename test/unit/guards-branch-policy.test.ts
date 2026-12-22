import { describe, expect, it } from 'vitest';
import {
  BranchPolicyError,
  NIGHTOPS_REF_PATTERN,
  assertNightopsRef,
  branchNameFor,
  isNightopsRef,
} from '../../src/guards/branch-policy.ts';

const MAX_SUFFIX = 80;

describe('isNightopsRef', () => {
  it.each([
    'nightops/fix-abc-1a2b',
    'nightops/abc',
    'nightops/a.b_c-1',
    `nightops/${'a'.repeat(MAX_SUFFIX)}`,
  ])('accepts %s', (ref) => {
    expect(isNightopsRef(ref)).toBe(true);
  });

  it.each([
    'main',
    'master',
    'nightops/',
    'nightops/UPPER',
    'feature/x',
    '../x',
    'nightops/has space',
    'nightops/has\ttab',
    'nightops/ab',
    `nightops/${'a'.repeat(MAX_SUFFIX + 1)}`,
    `nightops/${'a'.repeat(MAX_SUFFIX)}b`,
    'nightops/white space ',
    'NIGHTOPS/fix-abc',
  ])('rejects %s', (ref) => {
    expect(isNightopsRef(ref)).toBe(false);
  });
});

describe('assertNightopsRef', () => {
  it('accepts a valid ref without throwing', () => {
    expect(() => assertNightopsRef('nightops/fix-abc-1a2b')).not.toThrow();
  });

  it.each(['main', 'master', 'nightops/', 'nightops/UPPER', 'feature/x', '../x'])(
    'throws a typed BranchPolicyError for %s',
    (ref) => {
      let thrown: unknown;
      try {
        assertNightopsRef(ref);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(BranchPolicyError);
      expect(thrown).toBeInstanceOf(Error);
      const error = thrown as BranchPolicyError;
      expect(error.name).toBe('BranchPolicyError');
      expect(error.rule).toBe('branch_policy');
      expect(error.message).toContain('NightOps branch policy');
      expect(error.message).toContain(NIGHTOPS_REF_PATTERN.source);
      expect(error.message).toContain(ref);
    },
  );

  it('echoes at most 100 characters of an over-long ref', () => {
    const longRef = `nightops/${'a'.repeat(200)}`;
    let thrown: unknown;
    try {
      assertNightopsRef(longRef);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(BranchPolicyError);
    const message = (thrown as BranchPolicyError).message;
    expect(message).not.toContain(longRef);
    expect(message).toContain(longRef.slice(0, 100));
    expect(message).not.toContain(longRef.slice(0, 101));
  });
});

describe('branchNameFor', () => {
  it.each([
    ['Fix Login Bug', 'A1B2', 'nightops/fix-login-bug-a1b2'],
    ['  Fix__Login  ', 'X9', 'nightops/fix__login-x9'],
    ['fix: "quoted" / path?', 'ABC', 'nightops/fix-quoted-path-abc'],
    ['a', 'b', 'nightops/a-b'],
    ['', '', 'nightops/task'],
    ['..', '..', 'nightops/task'],
    ['a', '', 'nightops/task-a'],
    ['UPPER_case.name', 'Short.ID', 'nightops/upper_case.name-short.id'],
  ])('builds %s + %s as %s', (slug, shortId, expected) => {
    expect(branchNameFor(slug, shortId)).toBe(expected);
  });

  it('trims to the 80-character suffix limit and stays valid', () => {
    const ref = branchNameFor('a'.repeat(200), 'b');

    expect(ref).toBe(`nightops/${'a'.repeat(MAX_SUFFIX - 2)}-b`);
    expect(ref.endsWith('-b')).toBe(true);
    expect(isNightopsRef(ref)).toBe(true);
  });

  it('always produces refs accepted by the policy', () => {
    const inputs: Array<[string, string]> = [
      ['spaces and !@#$%^&*() punctuation', 'id with spaces'],
      ['-leading and trailing-', '-id-'],
      ['a'.repeat(60), 'b'.repeat(60)],
      ['..dots..', '..dots..'],
      ['ümlaut-ünicode', 'ß'],
    ];

    for (const [slug, shortId] of inputs) {
      const ref = branchNameFor(slug, shortId);
      expect(isNightopsRef(ref)).toBe(true);
      expect(ref.length).toBeLessThanOrEqual('nightops/'.length + MAX_SUFFIX);
    }
  });
});