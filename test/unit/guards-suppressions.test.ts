import { describe, expect, it } from 'vitest';
import { findSuppressions } from '../../src/guards/suppressions.ts';

function filePatch(file: string, hunkHeader: string, body: string[]): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    hunkHeader,
    ...body,
  ].join('\n');
}

function singleAdditionPatch(line: string): string {
  return filePatch('src/example.ts', '@@ -1,1 +1,2 @@', [' const value = 1;', `+${line}`]);
}

describe('findSuppressions', () => {
  it.each([
    ['// NOSONAR', 'NOSONAR'],
    ['// nosonar because legacy', 'NOSONAR'],
    ['// eslint-disable-next-line no-console', 'eslint-disable'],
    ['/* eslint-disable */', 'eslint-disable'],
    ['// eslint-disable-line no-alert', 'eslint-disable'],
    ['// @ts-ignore', '@ts-ignore'],
    ['// @ts-nocheck', '@ts-nocheck'],
    ['// @ts-expect-error: legacy typing', '@ts-expect-error'],
    ['// istanbul ignore next', 'istanbul ignore'],
    ['// c8 ignore next', 'c8 ignore'],
    ['// jshint ignore:line', 'jshint ignore'],
    ['/* jshint -W097 */', '/* jshint'],
  ])('reports %s only on added lines', (markerLine, expectedMarker) => {
    const violations = findSuppressions(singleAdditionPatch(markerLine));

    expect(violations).toEqual([
      {
        rule: 'suppression',
        file: 'src/example.ts',
        line: 2,
        marker: expectedMarker,
        text: markerLine,
      },
    ]);
  });

  it('never counts removed or context lines', () => {
    const patch = filePatch('src/example.ts', '@@ -1,4 +1,2 @@', [
      '-// NOSONAR',
      ' // eslint-disable-next-line no-console',
      '-// @ts-ignore',
      ' const value = 1;',
      '+const other = 2;',
    ]);

    expect(findSuppressions(patch)).toEqual([]);
  });

  it('computes new-file line numbers across hunks', () => {
    const patch = [
      'diff --git a/src/example.ts b/src/example.ts',
      '--- a/src/example.ts',
      '+++ b/src/example.ts',
      '@@ -1,1 +1,2 @@',
      ' const a = 1;',
      '+// @ts-ignore',
      '@@ -40,1 +50,2 @@',
      ' const b = 2;',
      '+// NOSONAR',
    ].join('\n');

    expect(findSuppressions(patch)).toEqual([
      {
        rule: 'suppression',
        file: 'src/example.ts',
        line: 2,
        marker: '@ts-ignore',
        text: '// @ts-ignore',
      },
      {
        rule: 'suppression',
        file: 'src/example.ts',
        line: 51,
        marker: 'NOSONAR',
        text: '// NOSONAR',
      },
    ]);
  });

  it('does not count a removed line that looks like an added diff header', () => {
    const patch = filePatch('src/example.ts', '@@ -1,2 +1,2 @@', [
      '-+++ old header text',
      '+const value = 1;',
      ' const other = 2;',
    ]);

    expect(findSuppressions(patch)).toEqual([]);
  });

  it('does not treat an added line beginning with +++ as a marker line', () => {
    const patch = filePatch('src/example.ts', '@@ -1,1 +1,2 @@', [
      ' const value = 1;',
      '+++ NOSONAR',
    ]);

    expect(findSuppressions(patch)).toEqual([]);
  });

  it('trims text and caps it at 120 characters', () => {
    const longLine = `   // NOSONAR ${"x".repeat(200)}`;
    const [violation] = findSuppressions(singleAdditionPatch(longLine));

    expect(violation.text.startsWith('// NOSONAR ')).toBe(true);
    expect(violation.text).toHaveLength(120);
  });

  it('reports the file path without the diff prefix', () => {
    const patch = [
      'diff --git a/src/nested/file.ts b/src/nested/file.ts',
      '--- a/src/nested/file.ts',
      '+++ b/src/nested/file.ts',
      '@@ -0,0 +1,1 @@',
      '+// eslint-disable',
    ].join('\n');

    expect(findSuppressions(patch)).toEqual([
      {
        rule: 'suppression',
        file: 'src/nested/file.ts',
        line: 1,
        marker: 'eslint-disable',
        text: '// eslint-disable',
      },
    ]);
  });

  it('handles a hunk with omitted counts and a no-newline marker', () => {
    const patch = [
      'diff --git a/src/example.ts b/src/example.ts',
      '--- a/src/example.ts',
      '+++ b/src/example.ts',
      '@@ -1 +1,2 @@',
      ' const value = 1;',
      '+// @ts-ignore',
      '\\ No newline at end of file',
    ].join('\n');

    expect(findSuppressions(patch)).toEqual([
      {
        rule: 'suppression',
        file: 'src/example.ts',
        line: 2,
        marker: '@ts-ignore',
        text: '// @ts-ignore',
      },
    ]);
  });

  it('returns no violations for an empty patch', () => {
    expect(findSuppressions('')).toEqual([]);
  });

  it('derives the file from diff --git when file headers are absent', () => {
    const patch = [
      'diff --git a/src/derived.ts b/src/derived.ts',
      '@@ -1,1 +1,2 @@',
      ' const value = 1;',
      '+// NOSONAR',
    ].join('\n');

    expect(findSuppressions(patch)).toEqual([
      {
        rule: 'suppression',
        file: 'src/derived.ts',
        line: 2,
        marker: 'NOSONAR',
        text: '// NOSONAR',
      },
    ]);
  });

  it('parses quoted paths', () => {
    const patch = [
      'diff --git a/src/with space.ts b/src/with space.ts',
      '--- "a/src/with space.ts"',
      '+++ "b/src/with space.ts"',
      '@@ -1,1 +1,2 @@',
      ' const value = 1;',
      '+// @ts-ignore',
    ].join('\n');

    expect(findSuppressions(patch)).toEqual([
      {
        rule: 'suppression',
        file: 'src/with space.ts',
        line: 2,
        marker: '@ts-ignore',
        text: '// @ts-ignore',
      },
    ]);
  });

  it('strips timestamps after a tab in file headers', () => {
    const patch = [
      'diff --git a/src/tabbed.ts b/src/tabbed.ts',
      '--- a/src/tabbed.ts\t2026-12-22',
      '+++ b/src/tabbed.ts\t2026-12-22',
      '@@ -1,1 +1,2 @@',
      ' const value = 1;',
      '+// NOSONAR',
    ].join('\n');

    expect(findSuppressions(patch)[0]?.file).toBe('src/tabbed.ts');
  });

  it('handles a new file whose old path is /dev/null', () => {
    const patch = [
      'diff --git a/src/new.ts b/src/new.ts',
      '--- /dev/null',
      '+++ b/src/new.ts',
      '@@ -0,0 +1,1 @@',
      '+// eslint-disable',
    ].join('\n');

    expect(findSuppressions(patch)).toEqual([
      {
        rule: 'suppression',
        file: 'src/new.ts',
        line: 1,
        marker: 'eslint-disable',
        text: '// eslint-disable',
      },
    ]);
  });

  it('accepts paths without an a/ or b/ prefix', () => {
    const patch = [
      'diff --git a/src/plain.ts b/src/plain.ts',
      '--- src/plain.ts',
      '+++ src/plain.ts',
      '@@ -1,1 +1,2 @@',
      ' const value = 1;',
      '+// @ts-nocheck',
    ].join('\n');

    expect(findSuppressions(patch)[0]?.file).toBe('src/plain.ts');
  });

  it('stops parsing a malformed hunk without inventing violations', () => {
    const patch = [
      'diff --git a/src/malformed.ts b/src/malformed.ts',
      '--- a/src/malformed.ts',
      '+++ b/src/malformed.ts',
      '@@ -1,2 +1,2 @@',
      ' const value = 1;',
      'not a diff line',
      '+// NOSONAR',
    ].join('\n');

    expect(findSuppressions(patch)).toEqual([]);
  });
});