import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRedactor } from '../../src/guards/redact.ts';
import {
  authEnv,
  BranchPolicyError,
  commitAll,
  findCommitByTrailer,
  gitProcess,
  NothingToCommitError,
  push,
  runGit,
} from '../../src/tools/git.ts';
import {
  addOrigin,
  commitFile,
  createBareRemote,
  gitTestEnv,
  initRepo,
  makeTempDir,
  writeRepoFile,
} from './git-helpers.ts';

vi.setConfig({ testTimeout: 30_000 });

const MSYS_SH = 'C:\\Program Files\\Git\\usr\\bin\\sh.exe';

function localTransportWorks(): boolean {
  if (process.platform !== 'win32' || !existsSync(MSYS_SH)) {
    return true;
  }
  return spawnSync(MSYS_SH, ['-c', 'exit 0'], { stdio: 'ignore' }).status === 0;
}

const itWithLocalTransport = localTransportWorks() ? it : it.skip;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('commitAll', () => {
  it('commits all changes with NightOps trailers and author config', async () => {
    const repo = join(makeTempDir(), 'repo');
    await initRepo(repo);
    const baseSha = await commitFile(repo, 'a.txt', 'alpha\n', 'base');
    await writeRepoFile(repo, 'b.txt', 'beta\n');
    const env = gitTestEnv();

    const sha = await commitAll({
      worktree: repo,
      message: 'Fix the widget',
      taskId: 't_abc',
      attempt: 2,
      authorName: 'NightOps Bot',
      authorEmail: 'bot@users.noreply.github.com',
      env,
    });

    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const body = (await runGit(['log', '-1', '--format=%B'], { cwd: repo, env })).stdout;
    expect(body).toContain('Fix the widget');
    expect(body).toContain('NightOps-Task: t_abc');
    expect(body).toContain('NightOps-Attempt: 2');
    const trailer = (
      await runGit(
        ['log', '-1', '--format=%(trailers:key=NightOps-Task,valueonly)'],
        { cwd: repo, env },
      )
    ).stdout.trim();
    expect(trailer).toBe('t_abc');
    const author = (
      await runGit(['log', '-1', '--format=%an <%ae>'], { cwd: repo, env })
    ).stdout.trim();
    expect(author).toBe('NightOps Bot <bot@users.noreply.github.com>');

    expect(
      await findCommitByTrailer({ worktree: repo, taskId: 't_abc', sinceSha: baseSha, env }),
    ).toBe(sha);
    expect(
      await findCommitByTrailer({ worktree: repo, taskId: 't_other', sinceSha: baseSha, env }),
    ).toBeUndefined();

    await expect(
      commitAll({
        worktree: repo,
        message: 'Nothing to do',
        taskId: 't_abc',
        attempt: 3,
        authorName: 'NightOps Bot',
        authorEmail: 'bot@users.noreply.github.com',
        env,
      }),
    ).rejects.toBeInstanceOf(NothingToCommitError);
  });
});

describe('push', () => {
  itWithLocalTransport('pushes a nightops branch to a local bare remote without force', async () => {
    const root = makeTempDir();
    const repo = join(root, 'repo');
    await initRepo(repo);
    await commitFile(repo, 'a.txt', 'alpha\n', 'base');
    const bare = await createBareRemote(root);
    await addOrigin(repo, bare);
    const env = gitTestEnv();
    await runGit(['checkout', '-q', '-b', 'nightops/t-abc'], { cwd: repo, env });
    await writeRepoFile(repo, 'fix.txt', 'fix\n');
    const sha = await commitAll({
      worktree: repo,
      message: 'Fix finding',
      taskId: 't_abc',
      attempt: 1,
      authorName: 'NightOps Bot',
      authorEmail: 'bot@users.noreply.github.com',
      env,
    });
    const token = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
    const spy = vi.spyOn(gitProcess, 'spawn');

    await push({
      worktree: repo,
      branch: 'nightops/t-abc',
      env: authEnv(token, env),
      redact: createRedactor([token]),
    });

    const remoteSha = (
      await runGit(['--git-dir', bare, 'rev-parse', 'refs/heads/nightops/t-abc'], {
        cwd: repo,
        env,
      })
    ).stdout.trim();
    expect(remoteSha).toBe(sha);

    const pushCall = spy.mock.calls.find(([args]) => args.includes('push'));
    expect(pushCall?.[0]).toEqual(['push', '--set-upstream', 'origin', 'nightops/t-abc']);
    expect(pushCall?.[0]).not.toContain('--force');
    for (const [args] of spy.mock.calls) {
      expect(args.join(' ')).not.toContain(token);
    }
  });

  it('rejects non-nightops branches before any git process starts', async () => {
    const repo = join(makeTempDir(), 'repo');
    await initRepo(repo);
    const spy = vi.spyOn(gitProcess, 'spawn');

    for (const branch of ['main', 'feature/x', 'nightops/ab']) {
      await expect(push({ worktree: repo, branch, env: gitTestEnv() })).rejects.toBeInstanceOf(
        BranchPolicyError,
      );
    }

    expect(spy).not.toHaveBeenCalled();
  });
});