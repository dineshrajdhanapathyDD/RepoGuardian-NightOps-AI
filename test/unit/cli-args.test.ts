import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isNodeAtLeast,
  loadEnvFileIfPresent,
  main,
  parseArgs,
} from '../../src/cli.ts';

const LOAD_ENV_KEY = 'NIGHTOPS_TEST_CLI_LOAD_A';
const NEW_ENV_KEY = 'NIGHTOPS_TEST_CLI_LOAD_B';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nightops-cli-args-'));
  tempDirs.push(dir);
  return dir;
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  vi.restoreAllMocks();
});

describe('parseArgs', () => {
  it('returns an empty command when there are no arguments', () => {
    expect(parseArgs([])).toEqual({ command: '', args: [] });
    expect(parseArgs(['node', 'src/cli.ts'])).toEqual({ command: '', args: [] });
  });

  it('skips the node executable and script path', () => {
    expect(parseArgs(['node', 'src/cli.ts', 'shift', '--verbose', 'target'])).toEqual({
      command: 'shift',
      args: ['--verbose', 'target'],
    });
    expect(
      parseArgs(['C:\\Program Files\\nodejs\\node.exe', 'D:\\app\\cli.mjs', 'doctor']),
    ).toEqual({ command: 'doctor', args: [] });
  });

  it('handles node-only and script-only prefixes and flags', () => {
    expect(parseArgs(['node', 'shift'])).toEqual({ command: 'shift', args: [] });
    expect(parseArgs(['src/cli.ts', 'doctor'])).toEqual({ command: 'doctor', args: [] });
    expect(parseArgs(['shift', '--flag'])).toEqual({
      command: 'shift',
      args: ['--flag'],
    });
  });
});

describe('loadEnvFileIfPresent', () => {
  it('returns false when the file does not exist', () => {
    const dir = makeTempDir();

    expect(loadEnvFileIfPresent(join(dir, 'missing.env'))).toBe(false);
  });

  it('loads new variables without overriding existing values or logging them', () => {
    const dir = makeTempDir();
    const envFile = join(dir, '.env');
    const loadedValue = 'loaded-secret-value';
    writeFileSync(
      envFile,
      `${LOAD_ENV_KEY}=from-file\n${NEW_ENV_KEY}=${loadedValue}\n`,
      'utf8',
    );

    const previousExisting = process.env[LOAD_ENV_KEY];
    const previousNew = process.env[NEW_ENV_KEY];
    process.env[LOAD_ENV_KEY] = 'existing-value';
    delete process.env[NEW_ENV_KEY];

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      expect(loadEnvFileIfPresent(envFile)).toBe(true);
      expect(process.env[LOAD_ENV_KEY]).toBe('existing-value');
      expect(process.env[NEW_ENV_KEY]).toBe(loadedValue);
      expect(logSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      restoreEnv(LOAD_ENV_KEY, previousExisting);
      restoreEnv(NEW_ENV_KEY, previousNew);
    }
  });
});

describe('isNodeAtLeast', () => {
  it('accepts current and newer versions and rejects old or invalid versions', () => {
    const cases: Array<[string, number, number, boolean]> = [
      ['v22.18.0', 22, 18, true],
      ['22.18.0', 22, 18, true],
      ['v22.18.1', 22, 18, true],
      ['v22.17.9', 22, 18, false],
      ['22.17.9', 22, 18, false],
      ['v23.0.0', 22, 18, true],
      ['v21.99.0', 22, 18, false],
      ['not-a-version', 22, 18, false],
      ['v22.18', 22, 18, false],
    ];

    for (const [version, major, minor, expected] of cases) {
      expect(isNodeAtLeast(version, major, minor), `${version} >= ${major}.${minor}`).toBe(
        expected,
      );
    }
  });
});

describe('main', () => {
  it('prints usage and returns 2 when there is no command', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(main(['node', 'src/cli.ts'])).resolves.toBe(2);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Usage: nightops <command>'));
  });

  it('prints usage and returns 2 for an unknown command', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(main(['node', 'src/cli.ts', 'deploy'])).resolves.toBe(2);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Usage: nightops <command>'));
  });
});