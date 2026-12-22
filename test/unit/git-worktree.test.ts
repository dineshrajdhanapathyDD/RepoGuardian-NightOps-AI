import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWorktree,
  diffNumstat,
  diffPatch,
  gitProcess,
  headSha,
  pruneWorktrees,
  removeWorktree,
  resetWorktree,
  runGit,
  WorktreeSafetyError,
} from '../../src/tools/git.ts';
import {
  commitFile,
  gitTestEnv,
  initRepo,
  makeTempDir,
  writeRepoFile,
} from './git-helpers.ts';

vi.setConfig({ testTimeout: 30_000 });

afterEach(() => {
  vi.restoreAllMocks();
});

async function createFixture(): Promise<{
  repo: string;
  baseSha: string;
  worktreeRoot: string;
  worktree: string;
}> {
  const root = makeTempDir();
  const repo = join(root, 'repo');
  await initRepo(repo);
  await commitFile(repo, 'a.txt', 'one\ntwo\nthree\n', 'base');
  await commitFile(repo, 'gone.txt', 'delete me\n', 'add gone');
  await commitFile(repo, 'ren.txt', 'rename me\n', 'add rename');
  const baseSha = await headSha(repo, 'HEAD', gitTestEnv());
  const worktreeRoot = join(root, 'work');
  const worktree = await createWorktree({
    cacheDir: repo,
    worktreeRoot,
    taskId: 't_abc',
    branch: 'nightops/t-abc',
    baseSha,
    env: gitTestEnv(),
  });
  return { repo, baseSha, worktreeRoot, worktree };
}

describe('worktrees', () => {
  it('creates a linked worktree at the configured root', async () => {
    const { worktree, baseSha } = await createFixture();

    expect(existsSync(worktree)).toBe(true);
    expect(statSync(join(worktree, '.git')).isFile()).toBe(true);
    expect(await headSha(worktree, 'HEAD', gitTestEnv())).toBe(baseSha);
  });

  it('resets hard to the base SHA and cleans untracked files', async () => {
    const { repo, baseSha, worktreeRoot, worktree } = await createFixture();
    await writeRepoFile(worktree, 'a.txt', 'changed\n');
    await writeRepoFile(worktree, 'untracked.txt', 'junk\n');

    await resetWorktree({
      worktreeRoot,
      worktree,
      baseSha,
      cacheDir: repo,
      env: gitTestEnv(),
    });

    expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
    expect(existsSync(join(worktree, 'untracked.txt'))).toBe(false);
  });

  it('refuses paths outside the worktree root, the root itself, and the cache dir', async () => {
    const { repo, baseSha, worktreeRoot } = await createFixture();
    const env = gitTestEnv();
    const spy = vi.spyOn(gitProcess, 'spawn');
    const outside = join(worktreeRoot, '..', 'outside');
    const parentTraversal = `${worktreeRoot}/../${worktreeRoot.split(/[\\/]/).pop()}/t_abc`;

    await expect(
      resetWorktree({ worktreeRoot, worktree: outside, baseSha, cacheDir: repo, env }),
    ).rejects.toBeInstanceOf(WorktreeSafetyError);
    await expect(
      resetWorktree({ worktreeRoot, worktree: parentTraversal, baseSha, cacheDir: repo, env }),
    ).rejects.toBeInstanceOf(WorktreeSafetyError);
    await expect(
      resetWorktree({ worktreeRoot, worktree: worktreeRoot, baseSha, cacheDir: repo, env }),
    ).rejects.toBeInstanceOf(WorktreeSafetyError);
    await expect(
      resetWorktree({ worktreeRoot, worktree: repo, baseSha, cacheDir: repo, env }),
    ).rejects.toBeInstanceOf(WorktreeSafetyError);

    expect(spy).not.toHaveBeenCalled();
  });

  it('removes and prunes worktrees', async () => {
    const { repo, worktreeRoot, worktree } = await createFixture();
    const env = gitTestEnv();

    await removeWorktree({ cacheDir: repo, worktreeRoot, worktree, env });
    await pruneWorktrees({ cacheDir: repo, env });

    expect(existsSync(worktree)).toBe(false);
  });
});

describe('diffNumstat and diffPatch', () => {
  it('reports modified, added, deleted and renamed files', async () => {
    const { baseSha, worktree } = await createFixture();
    const env = gitTestEnv();
    await writeRepoFile(worktree, 'a.txt', 'one\nTWO\nthree\nfour\n');
    await writeRepoFile(worktree, 'new.txt', 'brand new\n');
    await runGit(['rm', '-q', 'gone.txt'], { cwd: worktree, env });
    await runGit(['mv', 'ren.txt', 'moved.txt'], { cwd: worktree, env });
    await runGit(['add', '-A', '--', '.'], { cwd: worktree, env });

    const entries = await diffNumstat(worktree, baseSha, env);
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));

    expect(byPath.get('a.txt')).toMatchObject({ status: 'M' });
    expect(byPath.get('a.txt')?.added).toBeGreaterThan(0);
    expect(byPath.get('a.txt')?.removed).toBeGreaterThan(0);
    expect(byPath.get('gone.txt')).toMatchObject({ status: 'D' });
    expect(byPath.get('new.txt')).toMatchObject({ status: 'A', added: 1, removed: 0 });
    const renamed = entries.find((entry) => entry.status.startsWith('R'));
    expect(renamed?.path).toBe('moved.txt');

    const patch = await diffPatch(worktree, baseSha, env);
    expect(patch).toContain('diff --git');
    expect(patch).toContain('new file mode');
    expect(patch).toContain('deleted file mode');
    expect(patch).toContain('rename from ren.txt');
    expect(patch).toContain('rename to moved.txt');
  });
});