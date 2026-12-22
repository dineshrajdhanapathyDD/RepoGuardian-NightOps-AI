import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runDoctor } from '../../src/cli.ts';
import type { DoctorOptions } from '../../src/cli.ts';
import { compareCodeUnits } from '../../src/config.ts';

const REQUIRED_ENV = {
  TARGET_REPO: 'octo/nightshift',
  GITHUB_TOKEN: 'github-token-value',
  SONAR_TOKEN: 'sonar-token-value',
  SONAR_ORG: 'octo-org',
  SONAR_PROJECT_KEY: 'octo_project',
  NIGHT_MODEL: 'bedrock:us.amazon.nova-pro-v1:0',
  NIGHTOPS_GIT_NAME: 'NightOps',
  NIGHTOPS_GIT_EMAIL: 'nightops@example.com',
};

const tempDirs: string[] = [];

type Spawn = NonNullable<DoctorOptions['spawn']>;

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nightops-cli-doctor-'));
  tempDirs.push(dir);
  return dir;
}

function writeFakeTirionScript(dir: string): string {
  const script = join(dir, 'fake-tirion.mjs');
  writeFileSync(script, 'console.log("fake-tirion 1.2.3");\n', 'utf8');
  return script;
}

function runningTirionSpawn(
  script: string,
  calls: Array<{ command: string; args: readonly string[] }>,
): Spawn {
  return ((command: string, args: readonly string[]) => {
    calls.push({ command, args });
    return spawnSync(process.execPath, [script], { encoding: 'utf8' });
  }) as unknown as Spawn;
}

function stubSpawn(result: { stdout?: string; stderr?: string; status: number }): Spawn {
  return (() => ({
    pid: 0,
    output: [],
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status,
    signal: null,
  })) as unknown as Spawn;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('runDoctor', () => {
  it('reports every prerequisite as ok with a fake tirion script', () => {
    const dir = makeTempDir();
    const script = writeFakeTirionScript(dir);
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const spawn = runningTirionSpawn(script, calls);
    const lines: string[] = [];

    const code = runDoctor({
      env: { ...REQUIRED_ENV, TIRION_BIN: 'fake-tirion' },
      cwd: dir,
      nodeVersion: 'v22.18.0',
      spawn,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(0);
    expect(lines).toContain('ok node v22.18.0 (requires >= 22.18)');
    expect(lines).toContain('ok config');
    expect(lines).toContain(`ok state ${join(dir, 'state')} is writable`);
    expect(lines).toContain('ok tirion fake-tirion fake-tirion 1.2.3');
    expect(calls).toEqual([{ command: 'fake-tirion', args: ['--version'] }]);
  }, 30_000);

  it('fails when the node version is too old', () => {
    const dir = makeTempDir();
    const spawn = stubSpawn({ stdout: 'fake-tirion 1.2.3', status: 0 });
    const lines: string[] = [];

    const code = runDoctor({
      env: { ...REQUIRED_ENV, TIRION_BIN: 'fake-tirion' },
      cwd: dir,
      nodeVersion: '22.17.9',
      spawn,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(1);
    expect(lines[0]).toBe('fail node 22.17.9 (requires >= 22.18)');
  });

  it('fails and lists every missing configuration variable', () => {
    const dir = makeTempDir();
    const spawn = stubSpawn({ stdout: 'fake-tirion 1.2.3', status: 0 });
    const lines: string[] = [];

    const code = runDoctor({
      env: {},
      cwd: dir,
      nodeVersion: 'v22.18.0',
      spawn,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(1);
    const configLine = lines.find((line) => line.startsWith('fail config: '));
    expect(configLine).toBeDefined();
    const names = (configLine as string).slice('fail config: '.length).split(', ');
    expect(names).toEqual(Object.keys(REQUIRED_ENV).sort(compareCodeUnits));
  });

  it('fails when TIRION_BIN does not exist', () => {
    const dir = makeTempDir();
    const missingBin = join(dir, 'missing-tirion-bin');
    const lines: string[] = [];

    const code = runDoctor({
      env: { ...REQUIRED_ENV, TIRION_BIN: missingBin },
      cwd: dir,
      nodeVersion: 'v22.18.0',
      log: (line) => lines.push(line),
    });

    expect(code).toBe(1);
    expect(lines.some((line) => line.startsWith(`fail tirion ${missingBin}:`))).toBe(true);
  });

  it('fails when the state path cannot be used as a directory', () => {
    const dir = makeTempDir();
    const statePath = join(dir, 'state');
    writeFileSync(statePath, 'not a directory', 'utf8');
    const spawn = stubSpawn({ stdout: 'fake-tirion 1.2.3', status: 0 });
    const lines: string[] = [];

    const code = runDoctor({
      env: { ...REQUIRED_ENV, TIRION_BIN: 'fake-tirion' },
      cwd: dir,
      nodeVersion: 'v22.18.0',
      spawn,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(1);
    expect(lines.some((line) => line.startsWith(`fail state ${statePath}:`))).toBe(true);
  });

  it('fails when tirion exits with a non-zero status', () => {
    const dir = makeTempDir();
    const spawn = stubSpawn({ stderr: 'boom', status: 2 });
    const lines: string[] = [];

    const code = runDoctor({
      env: { ...REQUIRED_ENV, TIRION_BIN: 'fake-tirion' },
      cwd: dir,
      nodeVersion: 'v22.18.0',
      spawn,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(1);
    expect(lines).toContain('fail tirion fake-tirion: exit 2: boom');
  });
});