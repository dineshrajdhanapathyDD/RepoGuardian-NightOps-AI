import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runShiftCommand } from '../../src/cli.ts';
import type { ShiftCommandOptions } from '../../src/cli.ts';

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

interface RecordedEvent {
  event: string;
  shiftId: string;
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nightops-cli-shift-'));
  tempDirs.push(dir);
  return dir;
}

function shiftEnv(dir: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...REQUIRED_ENV,
    NIGHTOPS_STATE_DIR: join(dir, 'state'),
    NIGHTOPS_RUNS_DIR: join(dir, 'runs'),
    ...overrides,
  };
}

function captureLogs(): {
  lines: string[];
  errors: string[];
  log: (line: string) => void;
  errorLog: (line: string) => void;
} {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    log: (line) => lines.push(line),
    errorLog: (line) => errors.push(line),
  };
}

function listenerCounts(): { sigint: number; sigterm: number } {
  return {
    sigint: process.listenerCount('SIGINT'),
    sigterm: process.listenerCount('SIGTERM'),
  };
}

async function runShiftChecked(options: ShiftCommandOptions): Promise<number> {
  const before = listenerCounts();
  try {
    return await runShiftCommand(options);
  } finally {
    expect(process.listenerCount('SIGINT')).toBe(before.sigint);
    expect(process.listenerCount('SIGTERM')).toBe(before.sigterm);
  }
}

function readEvents(file: string): RecordedEvent[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RecordedEvent);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('runShiftCommand', () => {
  it('returns 1 and names missing variables without printing secret values', async () => {
    const dir = makeTempDir();
    const secret = 'super-secret-token-value';
    const logs = captureLogs();

    const code = await runShiftChecked({
      cwd: dir,
      env: {
        GITHUB_TOKEN: secret,
        NIGHTOPS_STATE_DIR: join(dir, 'state'),
        NIGHTOPS_RUNS_DIR: join(dir, 'runs'),
      },
      log: logs.log,
      errorLog: logs.errorLog,
    });

    expect(code).toBe(1);
    const message = logs.errors.join('\n');
    expect(message).toContain('nightops shift:');
    for (const name of Object.keys(REQUIRED_ENV).filter((name) => name !== 'GITHUB_TOKEN')) {
      expect(message).toContain(name);
    }
    expect(message).not.toContain(secret);
  });

  it('refuses NIGHTOPS_WORKFLOW_MODULE unless NIGHTOPS_ENV=test', async () => {
    const dir = makeTempDir();
    const logs = captureLogs();

    const code = await runShiftChecked({
      cwd: dir,
      env: {
        ...REQUIRED_ENV,
        NIGHTOPS_WORKFLOW_MODULE: 'workflow.mjs',
      },
      log: logs.log,
      errorLog: logs.errorLog,
    });

    expect(code).toBe(1);
    expect(logs.errors).toEqual([
      'nightops shift: NIGHTOPS_WORKFLOW_MODULE is only allowed when NIGHTOPS_ENV=test',
    ]);
  });

  it('fails clearly when the configured workflow module does not exist', async () => {
    const dir = makeTempDir();
    const logs = captureLogs();

    const code = await runShiftChecked({
      cwd: dir,
      env: {
        ...shiftEnv(dir),
        NIGHTOPS_ENV: 'test',
        NIGHTOPS_WORKFLOW_MODULE: 'missing-workflow.mjs',
      },
      log: logs.log,
      errorLog: logs.errorLog,
    });

    expect(code).toBe(1);
    const message = logs.errors.join('\n');
    expect(message).toContain('could not load NIGHTOPS_WORKFLOW_MODULE');
    expect(message).toContain('missing-workflow.mjs');
  });

  it('fails when the workflow module does not export workflowFor', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'bad-workflow.mjs'), 'export const nope = 1;\n', 'utf8');
    const logs = captureLogs();

    const code = await runShiftChecked({
      cwd: dir,
      env: {
        ...shiftEnv(dir),
        NIGHTOPS_ENV: 'test',
        NIGHTOPS_WORKFLOW_MODULE: 'bad-workflow.mjs',
      },
      log: logs.log,
      errorLog: logs.errorLog,
    });

    expect(code).toBe(1);
    expect(logs.errors.join('\n')).toContain('does not export workflowFor(task)');
  });

  it('runs a complete fake shift, writes its run log and releases the lock', async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, 'workflow.mjs'),
      'export function workflowFor(task) { return { task }; }\n',
      'utf8',
    );
    const now = new Date('2026-12-22T18:30:45.000Z');
    const logs = captureLogs();

    const code = await runShiftChecked({
      cwd: dir,
      env: {
        ...shiftEnv(dir),
        NIGHTOPS_ENV: 'test',
        NIGHTOPS_WORKFLOW_MODULE: 'workflow.mjs',
      },
      clock: () => new Date(now),
      sleep: () => Promise.resolve(),
      shouldStop: () => true,
      heartbeatIntervalMs: 60_000,
      log: logs.log,
      errorLog: logs.errorLog,
    });

    expect(code).toBe(0);
    expect(logs.errors).toEqual([]);
    const shiftId = 'sh_20261222_1830';
    expect(logs.lines).toContain(`nightops shift: ${shiftId} stopped`);

    const runFile = join(dir, 'runs', `${shiftId}.jsonl`);
    expect(existsSync(runFile)).toBe(true);
    const events = readEvents(runFile);
    expect(events.map((event) => event.event)).toEqual(
      expect.arrayContaining(['shift.started', 'shift.stopped']),
    );

    expect(existsSync(join(dir, 'state', 'nightops.db'))).toBe(true);
    expect(existsSync(join(dir, 'state', 'nightops.lock'))).toBe(false);
  });

  it('returns 3 when a fresh lock is held by a live process', async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, 'state');
    mkdirSync(stateDir, { recursive: true });
    const now = new Date();
    const lockFile = join(stateDir, 'nightops.lock');
    writeFileSync(
      lockFile,
      `${JSON.stringify({
        id: 'held-lock-id',
        pid: process.pid,
        startedAt: now.toISOString(),
        heartbeatAt: now.toISOString(),
      })}\n`,
      'utf8',
    );
    const logs = captureLogs();

    const code = await runShiftChecked({
      cwd: dir,
      env: shiftEnv(dir),
      clock: () => now,
      log: logs.log,
      errorLog: logs.errorLog,
    });

    expect(code).toBe(3);
    const message = logs.errors.join('\n');
    expect(message).toContain('another live process holds the shift lock');
    expect(message).toContain(`pid ${process.pid}`);
    expect(existsSync(lockFile)).toBe(true);
  });
});