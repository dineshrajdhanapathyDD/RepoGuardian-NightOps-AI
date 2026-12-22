import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DENIED_GLOBS,
  DEFAULT_TEST_GLOBS,
  checkScope,
} from '../../src/guards/scope.ts';
import type { NumstatEntry, ScopeCheckInput } from '../../src/guards/scope.ts';

const LIMITS = { maxDiffLines: 80, maxFiles: 3 };

function makePatch(file: string, body: string[]): string {
  const oldCount = body.filter((line) => !line.startsWith('+')).length;
  const newCount = body.filter((line) => !line.startsWith('-')).length;
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,${oldCount} +1,${newCount} @@`,
    ...body,
  ].join('\n');
}

function entry(path: string, added: number, removed: number, status: NumstatEntry['status'] = 'M'): NumstatEntry {
  return { path, added, removed, status };
}

function runScope(overrides: Partial<ScopeCheckInput> = {}) {
  return checkScope({
    numstat: [entry('src/example.ts', 2, 1)],
    patch: makePatch('src/example.ts', [
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      '+const c = 4;',
    ]),
    limits: LIMITS,
    deniedGlobs: DEFAULT_DENIED_GLOBS,
    testGlobs: DEFAULT_TEST_GLOBS,
    ...overrides,
  });
}

function rules(result: ReturnType<typeof runScope>): string[] {
  return result.violations.map((violation) => violation.rule);
}

describe('checkScope', () => {
  it('passes a clean small diff', () => {
    const result = runScope();

    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it('reports no_changes for an empty numstat', () => {
    const result = runScope({ numstat: [], patch: '' });

    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([{ rule: 'no_changes' }]);
  });

  it('reports too_many_files when the limit is exceeded', () => {
    const result = runScope({
      numstat: [
        entry('src/a.ts', 1, 0),
        entry('src/b.ts', 1, 0),
        entry('src/c.ts', 1, 0),
        entry('src/d.ts', 1, 0),
      ],
      patch: '',
    });

    expect(rules(result)).toContain('too_many_files');
    expect(result.violations).toContainEqual({ rule: 'too_many_files', count: 4, limit: 3 });
  });

  it('reports diff_too_large from added plus removed lines', () => {
    const result = runScope({
      numstat: [entry('src/a.ts', 50, 40)],
      patch: '',
    });

    expect(result.violations).toContainEqual({ rule: 'diff_too_large', lines: 90, limit: 80 });
  });

  it.each([
    'docs/issues/ABC-1.md',
    '.github/workflows/ci.yml',
    'sonar-project.properties',
    'package-lock.json',
    'sub/package-lock.json',
    'yarn.lock',
    '.env',
    '.env.local',
    'node_modules/async/index.js',
    'dist/cli.js',
    'coverage/lcov.info',
  ])('reports denied_path for %s', (path) => {
    const result = runScope({ numstat: [entry(path, 1, 1)], patch: '' });

    expect(result.violations).toContainEqual({ rule: 'denied_path', file: path });
  });

  it('allows source paths that are not denied', () => {
    const result = runScope({ numstat: [entry('src/keep.ts', 1, 1)], patch: '' });

    expect(rules(result)).not.toContain('denied_path');
  });

  it.each(['test/unit/old.test.ts', 'tests/old.spec.ts'])(
    'reports test_deleted for %s',
    (path) => {
      const result = runScope({ numstat: [entry(path, 0, 5, 'D')], patch: '' });

      expect(result.violations).toContainEqual({ rule: 'test_deleted', file: path });
    },
  );

  it('does not report test_deleted for a modified test file', () => {
    const result = runScope({
      numstat: [entry('test/unit/live.test.ts', 2, 1, 'M')],
      patch: '',
    });

    expect(rules(result)).not.toContain('test_deleted');
  });

  it('does not report test_deleted for a deleted source file', () => {
    const result = runScope({
      numstat: [entry('src/dead.ts', 0, 5, 'D')],
      patch: '',
    });

    expect(rules(result)).not.toContain('test_deleted');
  });

  it.each([
    ['it.skip(\'works\', () => {});', '.skip('],
    ['describe.skip(\'suite\', () => {});', '.skip('],
    ['xit(\'works\', () => {});', 'xit('],
    ['xdescribe(\'suite\', () => {});', 'xdescribe('],
    ['xtest(\'works\', () => {});', 'xtest('],
    ['it.only(\'works\', () => {});', 'it.only('],
    ['describe.only(\'suite\', () => {});', 'describe.only('],
    ['test.only(\'works\', () => {});', 'test.only('],
    ['const options = { skip: true };', 'skip:'],
    ["it('works', { skip: true }, () => {});", 'skip:'],
  ])('reports test_skipped for %s', (addedLine, expectedMarker) => {
    const result = runScope({
      numstat: [entry('test/unit/example.test.ts', 1, 0)],
      patch: makePatch('test/unit/example.test.ts', [' const value = 1;', `+${addedLine}`]),
    });

    expect(result.violations).toContainEqual({
      rule: 'test_skipped',
      file: 'test/unit/example.test.ts',
      line: 2,
      marker: expectedMarker,
      text: addedLine,
    });
  });

  it('ignores skip markers in non-test files', () => {
    const result = runScope({
      numstat: [entry('src/example.ts', 1, 0)],
      patch: makePatch('src/example.ts', [' const value = 1;', '+it.skip(\'x\', () => {});']),
    });

    expect(rules(result)).not.toContain('test_skipped');
  });

  it('ignores skip markers on removed lines', () => {
    const result = runScope({
      numstat: [entry('test/unit/example.test.ts', 0, 1)],
      patch: makePatch('test/unit/example.test.ts', [
        ' const value = 1;',
        "-it.skip('x', () => {});",
      ]),
    });

    expect(rules(result)).not.toContain('test_skipped');
  });

  it('passes test edits that only add an await', () => {
    const result = runScope({
      numstat: [entry('test/unit/example.test.ts', 1, 0)],
      patch: makePatch('test/unit/example.test.ts', [
        " it('works', async () => {",
        '+  await setup();',
        '   expect(run()).toBe(1);',
        ' });',
      ]),
    });

    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it('fails when an expect assertion is removed', () => {
    const result = runScope({
      numstat: [entry('test/unit/example.test.ts', 0, 1)],
      patch: makePatch('test/unit/example.test.ts', [
        " it('works', () => {",
        '-  expect(run()).toBe(1);',
        '   const value = 1;',
        ' });',
      ]),
    });

    expect(result.ok).toBe(false);
    expect(result.violations).toContainEqual({
      rule: 'assertions_removed',
      file: 'test/unit/example.test.ts',
      removed: 1,
      added: 0,
    });
  });

  it('fails when an assert call is removed', () => {
    const result = runScope({
      numstat: [entry('test/unit/example.test.ts', 0, 1)],
      patch: makePatch('test/unit/example.test.ts', [
        " it('works', () => {",
        '-  assert.strictEqual(run(), 1);',
        ' });',
      ]),
    });

    expect(result.violations).toContainEqual({
      rule: 'assertions_removed',
      file: 'test/unit/example.test.ts',
      removed: 1,
      added: 0,
    });
  });

  it('passes when an assertion is replaced by another assertion', () => {
    const result = runScope({
      numstat: [entry('test/unit/example.test.ts', 1, 1)],
      patch: makePatch('test/unit/example.test.ts', [
        " it('works', () => {",
        '-  expect(run()).toBe(1);',
        '+  expect(run()).toBe(2);',
        ' });',
      ]),
    });

    expect(rules(result)).not.toContain('assertions_removed');
  });

  it('fails when more assertions are removed than added', () => {
    const result = runScope({
      numstat: [entry('test/unit/example.test.ts', 1, 2)],
      patch: makePatch('test/unit/example.test.ts', [
        " it('works', () => {",
        '-  expect(run()).toBe(1);',
        '-  expect(other()).toBe(2);',
        '+  expect(run()).toBe(3);',
        ' });',
      ]),
    });

    expect(result.violations).toContainEqual({
      rule: 'assertions_removed',
      file: 'test/unit/example.test.ts',
      removed: 2,
      added: 1,
    });
  });

  it('includes suppression violations from the patch', () => {
    const result = runScope({
      numstat: [entry('src/example.ts', 1, 0)],
      patch: makePatch('src/example.ts', [' const value = 1;', '+// NOSONAR']),
    });

    expect(result.violations).toContainEqual({
      rule: 'suppression',
      file: 'src/example.ts',
      line: 2,
      marker: 'NOSONAR',
      text: '// NOSONAR',
    });
  });

  it('uses the default denied and test globs when omitted', () => {
    const result = checkScope({
      numstat: [entry('.github/workflows/ci.yml', 1, 0)],
      patch: '',
      limits: LIMITS,
    });

    expect(result.violations).toContainEqual({
      rule: 'denied_path',
      file: '.github/workflows/ci.yml',
    });
  });

  it('can report several independent violations together', () => {
    const result = runScope({
      numstat: [
        entry('src/a.ts', 40, 50),
        entry('.github/workflows/ci.yml', 1, 0),
        entry('test/unit/old.test.ts', 0, 3, 'D'),
        entry('src/d.ts', 1, 0),
      ],
      patch: makePatch('test/unit/old.test.ts', ['-// @ts-ignore']),
    });

    expect(rules(result)).toEqual(
      expect.arrayContaining([
        'too_many_files',
        'diff_too_large',
        'denied_path',
        'test_deleted',
      ]),
    );
    expect(result.ok).toBe(false);
  });
});