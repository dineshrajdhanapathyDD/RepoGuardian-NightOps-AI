import { describe, expect, it } from 'vitest';
import { matchesAnyGlob, matchesGlob } from '../../src/guards/glob.ts';

describe('matchesGlob', () => {
  it.each([
    ['docs/issue.md', 'docs/**', true],
    ['docs/nested/issue.md', 'docs/**', true],
    ['src/docs/issue.md', 'docs/**', false],
    ['.github/workflows/ci.yml', '.github/**', true],
    ['sonar-project.properties', 'sonar-project.properties', true],
    ['sub/sonar-project.properties', 'sonar-project.properties', false],
    ['package-lock.json', '**/package-lock.json', true],
    ['sub/package-lock.json', '**/package-lock.json', true],
    ['yarn.lock', '**/*.lock', true],
    ['sub/yarn.lock', '**/*.lock', true],
    ['.env', '.env*', true],
    ['.env.local', '.env*', true],
    ['sub/.env.local', '.env*', false],
    ['node_modules/async/index.js', '**/node_modules/**', true],
    ['dist/cli.js', 'dist/**', true],
    ['src/dist/cli.js', 'dist/**', false],
    ['test/unit/a.test.ts', 'test/**', true],
    ['test/unit/a.test.ts', 'tests/**', false],
    ['tests/a.spec.ts', 'tests/**', true],
    ['a.test.ts', '**/*.test.*', true],
    ['test/unit/a.test.ts', '**/*.test.*', true],
    ['src/a.spec.ts', '**/*.spec.*', true],
    ['src/a.ts', '**/*.test.*', false],
    ['a/b/c.ts', 'a/**/c.ts', true],
    ['a/c.ts', 'a/**/c.ts', true],
    ['file1.ts', 'file?.ts', true],
    ['file12.ts', 'file?.ts', false],
    ['a+b.ts', 'a+b.ts', true],
    ['src\\guards\\scope.ts', 'src/guards/**', true],
    ['./src/index.ts', 'src/**', true],
  ])('matchesGlob(%s, %s) is %s', (path, pattern, expected) => {
    expect(matchesGlob(path, pattern)).toBe(expected);
  });

  it('checks a list of patterns', () => {
    expect(matchesAnyGlob('docs/x.md', ['src/**', 'docs/**'])).toBe(true);
    expect(matchesAnyGlob('src/x.ts', ['src/**', 'docs/**'])).toBe(true);
    expect(matchesAnyGlob('lib/x.ts', ['src/**', 'docs/**'])).toBe(false);
  });
});