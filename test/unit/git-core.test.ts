import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRedactor } from '../../src/guards/redact.ts';
import {
  authEnv,
  ensureClone,
  GitError,
  gitProcess,
  headSha,
  lsRemote,
  runGit,
} from '../../src/tools/git.ts';
import {
  commitFile,
  gitTestEnv,
  initRepo,
  makeTempDir,
} from './git-helpers.ts';

vi.setConfig({ testTimeout: 30_000 });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runGit', () => {
  it('returns stdout, stderr and the exit code on success', async () => {
    const repo = join(makeTempDir(), 'repo');
    await initRepo(repo);
    await commitFile(repo, 'a.txt', 'alpha\n', 'add a');

    const result = await runGit(['status', '--porcelain'], { cwd: repo, env: gitTestEnv() });

    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('throws a GitError with a redacted message on a non-zero exit', async () => {
    const repo = join(makeTempDir(), 'repo');
    await initRepo(repo);
    const secretRef = 'missing-ref-token';

    let thrown: unknown;
    try {
      await runGit(
        ['rev-parse', '--verify', '--end-of-options', `${secretRef}^{commit}`],
        { cwd: repo, env: gitTestEnv(), redact: createRedactor([secretRef]) },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(GitError);
    const gitError = thrown as GitError;
    expect(gitError.code).not.toBe(0);
    expect(gitError.message).not.toContain(secretRef);
    expect(gitError.message).toContain('[REDACTED]');
  });
});

describe('authEnv', () => {
  it('adds the http.extraheader config without exposing the raw token', () => {
    const token = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
    const env = authEnv(token, { PATH: 'C:\\tools' });
    const expected = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');

    expect(env.PATH).toBe('C:\\tools');
    expect(env.GIT_CONFIG_COUNT).toBe('1');
    expect(env.GIT_CONFIG_KEY_0).toBe('http.extraheader');
    expect(env.GIT_CONFIG_VALUE_0).toBe(`AUTHORIZATION: basic ${expected}`);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(JSON.stringify(env)).not.toContain(token);
  });

  it('keeps the token out of argv and out of spawned stdout/stderr and GitError messages', async () => {
    const token = 'nightops-secret-token-123456';
    const seenArgs: string[][] = [];
    let exitCode = 0;
    const script =
      'process.stdout.write(process.env.LEAK_TOKEN ?? "");' +
      'process.stderr.write(process.env.LEAK_TOKEN ?? "");' +
      'process.exit(Number(process.env.EXIT_CODE ?? "0"));';
    vi.spyOn(gitProcess, 'spawn').mockImplementation((args, options) => {
      seenArgs.push([...args]);
      return spawn(process.execPath, ['-e', script], {
        cwd: options.cwd,
        env: { ...options.env, LEAK_TOKEN: token, EXIT_CODE: String(exitCode) },
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    });
    const env = authEnv(token, gitTestEnv());

    const result = await runGit(['status', '--porcelain'], {
      cwd: process.cwd(),
      env,
      redact: createRedactor([token]),
    });

    expect(result.stdout).toBe('[REDACTED]');
    expect(result.stderr).toBe('[REDACTED]');

    exitCode = 2;
    let thrown: unknown;
    try {
      await runGit(['status'], { cwd: process.cwd(), env, redact: createRedactor([token]) });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(GitError);
    const gitError = thrown as GitError;
    expect(gitError.message).not.toContain(token);
    expect(gitError.stdout).not.toContain(token);
    expect(gitError.stderr).not.toContain(token);
    expect(gitError.message).toContain('[REDACTED]');
    for (const args of seenArgs) {
      expect(args.join(' ')).not.toContain(token);
    }
  });
});

describe('ensureClone and lsRemote', () => {
  it('clones a local remote, fetches updates and resolves remote heads', async () => {
    const root = makeTempDir();
    const source = join(root, 'source');
    await initRepo(source);
    const first = await commitFile(source, 'README.md', '# demo\n', 'initial');
    const bundle = join(root, 'repo.bundle');
    const env = gitTestEnv();
    await runGit(['bundle', 'create', bundle, 'refs/heads/main'], { cwd: source, env });
    const cacheDir = join(root, 'cache', 'repo');

    await ensureClone({ remoteUrl: bundle, cacheDir, env });

    expect(existsSync(join(cacheDir, '.git'))).toBe(true);
    expect(await headSha(cacheDir, 'origin/main', env)).toBe(first);

    const second = await commitFile(source, 'README.md', '# demo v2\n', 'second');
    await runGit(['bundle', 'create', bundle, 'refs/heads/main'], { cwd: source, env });
    await ensureClone({ remoteUrl: bundle, cacheDir, env });

    expect(await headSha(cacheDir, 'origin/main', env)).toBe(second);
    expect(await lsRemote({ dir: cacheDir, ref: 'refs/heads/main', env })).toBe(second);
    expect(await lsRemote({ dir: cacheDir, ref: 'refs/heads/missing', env })).toBeUndefined();
  });
});