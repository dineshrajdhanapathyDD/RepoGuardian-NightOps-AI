import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRedactor } from '../../src/guards/redact.ts';
import {
  runTirion,
  type TirionRunOptions,
  type TirionRunResult,
} from '../../src/tools/tirion.ts';

interface FakeBehavior {
  status?: string;
  exitCode?: number;
  classification?: string;
  writeResult?: boolean;
  hangAfterWrite?: boolean;
  stderr?: string;
  includeGithubEnv?: boolean;
  processExitCode?: number;
}

const tempDirs: string[] = [];

function fakeScript(behavior: FakeBehavior): string {
  const config = JSON.stringify({
    status: behavior.status ?? 'completed',
    exitCode: behavior.exitCode ?? 0,
    classification: behavior.classification ?? 'success',
    writeResult: behavior.writeResult ?? true,
    hangAfterWrite: behavior.hangAfterWrite ?? false,
    stderr: behavior.stderr ?? '',
    includeGithubEnv: behavior.includeGithubEnv ?? false,
    processExitCode: behavior.processExitCode,
  });
  return `
const fs = require('node:fs');
const config = ${config};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const args = process.argv.slice(1);
  const index = args.indexOf('--result-file');
  const resultFile = index >= 0 ? args[index + 1] : undefined;
  if (config.stderr) process.stderr.write(config.stderr);
  if (config.writeResult && resultFile) {
    const result = {
      schema_version: 1,
      session_id: 'sess_fake_run',
      outcome: { status: config.status },
      exit_code: config.exitCode,
      exit_classification: config.classification,
      final_text: 'received:' + input + (config.includeGithubEnv ? '|github=' + process.env.GITHUB_TOKEN : ''),
      usage: {
        session: { estimated_usd_micros: 2500000 },
        turn: { estimated_usd_micros: 2500000 }
      },
      future_field: true
    };
    fs.writeFileSync(resultFile, JSON.stringify(result));
  }
  if (config.hangAfterWrite) {
    setTimeout(() => process.exit(0), 60000);
    return;
  }
  process.exit(config.processExitCode ?? config.exitCode);
});
`;
}

type FakeRunOverrides = Partial<TirionRunOptions> & { behavior?: FakeBehavior };

async function runFake(
  overrides: FakeRunOverrides = {},
): Promise<{ outcome: TirionRunResult; resultFile: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'nightops-tirion-'));
  tempDirs.push(dir);
  const resultFile = join(dir, 'result.json');
  const { behavior, ...rest } = overrides;
  const options: TirionRunOptions = {
    binary: process.execPath,
    binaryArgs: ['-e', fakeScript(behavior ?? {}), '--'],
    worktree: dir,
    resultFile,
    prompt: 'Fix the finding: SQL injection in src/db.ts:42',
    timeoutSeconds: 5,
    maxModelRequests: 3,
    env: process.env,
    ...rest,
  };
  return { outcome: await runTirion(options), resultFile };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('runTirion', () => {
  it('spawns without a shell, writes the prompt to stdin and returns the parsed result', async () => {
    let spawnedPid: number | undefined;

    const { outcome } = await runFake({
      onSpawn: (pid) => {
        spawnedPid = pid;
      },
    });

    expect(spawnedPid).toEqual(expect.any(Number));
    expect(outcome.exitCode).toBe(0);
    expect(outcome.action).toEqual({ action: 'ok', reason: 'success' });
    expect(outcome.result).toMatchObject({
      sessionId: 'sess_fake_run',
      status: 'completed',
      exitCode: 0,
      classification: 'success',
      costUsd: 2.5,
    });
    expect(outcome.result?.finalText).toContain('Fix the finding: SQL injection in src/db.ts:42');
  });

  it('returns attempt_failed for an incomplete exit 1 result', async () => {
    const { outcome } = await runFake({
      behavior: { status: 'incomplete', exitCode: 1, classification: 'incomplete' },
    });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.action.action).toBe('attempt_failed');
    expect(outcome.result?.status).toBe('incomplete');
  });

  it('returns retry_later for exit 75 / connection_lost', async () => {
    const { outcome } = await runFake({
      behavior: { status: 'failed', exitCode: 75, classification: 'connection_lost' },
    });

    expect(outcome.exitCode).toBe(75);
    expect(outcome.action).toEqual({ action: 'retry_later', reason: 'connection_lost' });
  });

  it('returns retry_later when the child exits 75 even if the result says success', async () => {
    const { outcome } = await runFake({
      behavior: {
        status: 'completed',
        exitCode: 0,
        classification: 'success',
        processExitCode: 75,
      },
    });

    expect(outcome.exitCode).toBe(75);
    expect(outcome.action.action).toBe('retry_later');
  });

  it('returns attempt_failed with the stderr tail when the result file is missing', async () => {
    const { outcome } = await runFake({
      behavior: {
        writeResult: false,
        exitCode: 1,
        stderr: 'tirion exploded\n',
      },
    });

    expect(outcome.result).toBeNull();
    expect(outcome.action.action).toBe('attempt_failed');
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderrTail).toContain('tirion exploded');
  });

  it('hard-kills a run that exceeds timeoutSeconds + grace', async () => {
    const started = Date.now();

    const { outcome } = await runFake({
      behavior: { hangAfterWrite: true },
      timeoutSeconds: 0.5,
      killGraceSeconds: 0.5,
    });

    expect(Date.now() - started).toBeLessThan(15_000);
    expect(outcome.action).toEqual({ action: 'attempt_failed', reason: 'timeout' });
    expect(outcome.result).not.toBeNull();
  });

  it('redacts the stderr tail and keeps only the last 4 KB', async () => {
    const secret = 'fake-secret-value';
    const { outcome } = await runFake({
      behavior: {
        stderr: `${'x'.repeat(5000)}\ntoken=${secret}`,
      },
      redact: createRedactor([secret]),
    });

    expect(outcome.stderrTail).not.toContain(secret);
    expect(outcome.stderrTail).toContain('[REDACTED]');
    expect(Buffer.byteLength(outcome.stderrTail, 'utf8')).toBeLessThanOrEqual(4096);
  });

  it('never passes GITHUB_TOKEN to the child', async () => {
    const { outcome } = await runFake({
      behavior: { includeGithubEnv: true },
      env: { ...process.env, GITHUB_TOKEN: 'must-not-reach-the-child' },
    });

    expect(outcome.result?.finalText).not.toContain('must-not-reach-the-child');
    expect(outcome.result?.finalText).toContain('|github=undefined');
  });
});