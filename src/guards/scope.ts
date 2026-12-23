import { matchesAnyGlob } from './glob.ts';
import { findSuppressions, parseUnifiedDiff } from './suppressions.ts';
import type { PatchLine, SuppressionViolation } from './suppressions.ts';

export const DEFAULT_DENIED_GLOBS: readonly string[] = [
  'docs/**',
  '.github/**',
  'sonar-project.properties',
  '**/package-lock.json',
  '**/*.lock',
  '.env*',
  '**/node_modules/**',
  'dist/**',
  'coverage/**',
];

export const DEFAULT_TEST_GLOBS: readonly string[] = [
  'test/**',
  'tests/**',
  '**/*.test.*',
  '**/*.spec.*',
];

export interface NumstatEntry {
  path: string;
  added: number;
  removed: number;
  status: 'A' | 'M' | 'D' | 'R';
}

export interface ScopeLimits {
  maxDiffLines: number;
  maxFiles: number;
}

export interface ScopeCheckInput {
  numstat: readonly NumstatEntry[];
  patch: string;
  limits: ScopeLimits;
  deniedGlobs?: readonly string[];
  testGlobs?: readonly string[];
}

export type TestSkipMarker =
  | '.skip('
  | 'xit('
  | 'xdescribe('
  | 'xtest('
  | 'it.only('
  | 'describe.only('
  | 'test.only('
  | 'skip:';

export type ScopeViolation =
  | { rule: 'too_many_files'; count: number; limit: number }
  | { rule: 'diff_too_large'; lines: number; limit: number }
  | { rule: 'denied_path'; file: string }
  | { rule: 'test_deleted'; file: string }
  | { rule: 'test_skipped'; file: string; line: number; marker: TestSkipMarker; text: string }
  | { rule: 'assertions_removed'; file: string; removed: number; added: number }
  | { rule: 'no_changes' }
  | SuppressionViolation;

export interface ScopeResult {
  ok: boolean;
  violations: ScopeViolation[];
}

const MAX_TEXT_LENGTH = 120;

const TEST_SKIP_PATTERNS: readonly { marker: TestSkipMarker; pattern: RegExp }[] = [
  { marker: '.skip(', pattern: /\.skip\s*\(/ },
  { marker: 'xit(', pattern: /\bxit\s*\(/ },
  { marker: 'xdescribe(', pattern: /\bxdescribe\s*\(/ },
  { marker: 'xtest(', pattern: /\bxtest\s*\(/ },
  { marker: 'it.only(', pattern: /\bit\.only\s*\(/ },
  { marker: 'describe.only(', pattern: /\bdescribe\.only\s*\(/ },
  { marker: 'test.only(', pattern: /\btest\.only\s*\(/ },
  { marker: 'skip:', pattern: /\bskip\s*:/ },
];

const ASSERTION_PATTERN = /\bassert(?:\.[A-Za-z_$][\w$]*)*\s*\(|\bexpect\s*\(/;

interface AssertionCounts {
  added: number;
  removed: number;
}

function incrementAssertion(
  counts: Map<string, AssertionCounts>,
  file: string,
  kind: 'added' | 'removed',
): void {
  const current = counts.get(file) ?? { added: 0, removed: 0 };
  current[kind] += 1;
  counts.set(file, current);
}

function collectTestViolations(
  lines: readonly PatchLine[],
  testGlobs: readonly string[],
  violations: ScopeViolation[],
): void {
  const assertionCounts = new Map<string, AssertionCounts>();

  for (const line of lines) {
    if (!matchesAnyGlob(line.file, testGlobs)) {
      continue;
    }

    if (line.kind === 'added') {
      const skip = TEST_SKIP_PATTERNS.find(({ pattern }) => pattern.test(line.text));
      if (skip !== undefined && line.newLine !== null) {
        violations.push({
          rule: 'test_skipped',
          file: line.file,
          line: line.newLine,
          marker: skip.marker,
          text: line.text.trim().slice(0, MAX_TEXT_LENGTH),
        });
      }
      if (ASSERTION_PATTERN.test(line.text)) {
        incrementAssertion(assertionCounts, line.file, 'added');
      }
    } else if (line.kind === 'removed' && ASSERTION_PATTERN.test(line.text)) {
      incrementAssertion(assertionCounts, line.file, 'removed');
    }
  }

  for (const [file, counts] of assertionCounts) {
    if (counts.removed > counts.added) {
      violations.push({
        rule: 'assertions_removed',
        file,
        removed: counts.removed,
        added: counts.added,
      });
    }
  }
}

export function checkScope(input: ScopeCheckInput): ScopeResult {
  const {
    numstat,
    patch,
    limits,
    deniedGlobs = DEFAULT_DENIED_GLOBS,
    testGlobs = DEFAULT_TEST_GLOBS,
  } = input;
  const violations: ScopeViolation[] = [];

  if (numstat.length === 0) {
    violations.push({ rule: 'no_changes' });
  }
  if (numstat.length > limits.maxFiles) {
    violations.push({ rule: 'too_many_files', count: numstat.length, limit: limits.maxFiles });
  }

  const diffLines = numstat.reduce((total, entry) => total + entry.added + entry.removed, 0);
  if (diffLines > limits.maxDiffLines) {
    violations.push({ rule: 'diff_too_large', lines: diffLines, limit: limits.maxDiffLines });
  }

  for (const entry of numstat) {
    if (matchesAnyGlob(entry.path, deniedGlobs)) {
      violations.push({ rule: 'denied_path', file: entry.path });
    }
    if (entry.status === 'D' && matchesAnyGlob(entry.path, testGlobs)) {
      violations.push({ rule: 'test_deleted', file: entry.path });
    }
  }

  const parsed = parseUnifiedDiff(patch);
  collectTestViolations(parsed, testGlobs, violations);
  violations.push(...findSuppressions(patch));

  return { ok: violations.length === 0, violations };
}