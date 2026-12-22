import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach } from 'vitest';
import { headSha, runGit } from '../../src/tools/git.ts';

const tempDirs: string[] = [];

const BASE_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'NightOps Test',
  GIT_AUTHOR_EMAIL: 'nightops@example.com',
  GIT_COMMITTER_NAME: 'NightOps Test',
  GIT_COMMITTER_EMAIL: 'nightops@example.com',
  GIT_TERMINAL_PROMPT: '0',
};

export function gitTestEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...BASE_ENV, ...extra };
}

export function makeTempDir(prefix = 'nightops-git-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export async function initRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const env = gitTestEnv();
  await runGit(['init', '-q', '-b', 'main'], { cwd: dir, env });
  await runGit(['config', 'user.name', 'NightOps Test'], { cwd: dir, env });
  await runGit(['config', 'user.email', 'nightops@example.com'], { cwd: dir, env });
  await runGit(['config', 'commit.gpgsign', 'false'], { cwd: dir, env });
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: dir, env });
}

export async function writeRepoFile(
  repo: string,
  relativePath: string,
  contents: string,
): Promise<void> {
  const path = join(repo, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, 'utf8');
}

export async function commitFile(
  repo: string,
  relativePath: string,
  contents: string,
  message: string,
): Promise<string> {
  await writeRepoFile(repo, relativePath, contents);
  const env = gitTestEnv();
  await runGit(['add', '-A', '--', '.'], { cwd: repo, env });
  await runGit(['commit', '-q', '-m', message], { cwd: repo, env });
  return headSha(repo, 'HEAD', env);
}

export async function createBareRemote(root: string, name = 'remote.git'): Promise<string> {
  const bare = join(root, name);
  mkdirSync(bare, { recursive: true });
  const env = gitTestEnv();
  await runGit(['init', '--bare', '-q', '-b', 'main', bare], { cwd: root, env });
  return bare;
}

export async function addOrigin(repo: string, remoteUrl: string): Promise<void> {
  await runGit(['remote', 'add', 'origin', remoteUrl], { cwd: repo, env: gitTestEnv() });
}

export async function pushBranch(repo: string, branch: string): Promise<void> {
  await runGit(['push', '-q', '--set-upstream', 'origin', branch], {
    cwd: repo,
    env: gitTestEnv(),
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
});