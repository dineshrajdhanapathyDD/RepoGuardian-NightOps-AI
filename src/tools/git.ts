import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createRedactor } from '../guards/redact.ts';
import type { Redact } from '../guards/redact.ts';

const DEFAULT_WORKTREE_ROOT = 'work';
const NIGHTOPS_BRANCH_PATTERN = /^nightops\/[a-z0-9._-]{3,80}$/;
const TRAILER_FORMAT = '%H%x1f%(trailers:key=NightOps-Task,valueonly)%x1e';
const IDENTITY_ENV_KEYS = [
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
] as const;

function identityRedact<T>(value: T): T {
  return value;
}

export class GitError extends Error {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly args: readonly string[];

  constructor(
    args: readonly string[],
    code: number,
    stdout: string,
    stderr: string,
    redact: Redact = identityRedact,
    detail?: string,
  ) {
    const reason = detail ?? `exit code ${code}`;
    const output = stderr.trim() || stdout.trim();
    const message = `git ${args.join(' ')} failed (${reason})${output ? `: ${output}` : ''}`;
    super(redact(message));
    this.name = 'GitError';
    this.args = [...args];
    this.code = code;
    this.stdout = redact(stdout);
    this.stderr = redact(stderr);
  }
}

export class NothingToCommitError extends Error {
  constructor(worktree: string) {
    super(`No changes to commit in ${worktree}`);
    this.name = 'NothingToCommitError';
  }
}

export class BranchPolicyError extends Error {
  readonly branch: string;

  constructor(branch: string) {
    super(`Refusing to push non-NightOps branch: ${branch}`);
    this.name = 'BranchPolicyError';
    this.branch = branch;
  }
}

export class WorktreeSafetyError extends Error {
  constructor(reason: string) {
    super(`Unsafe worktree path: ${reason}`);
    this.name = 'WorktreeSafetyError';
  }
}

export interface GitSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface GitProcess {
  spawn(args: readonly string[], options: GitSpawnOptions): ChildProcess;
}

/**
 * The only place a git process is started. Tests may spy on this wrapper to
 * prove which argument arrays reach git.
 */
const GIT_CANDIDATES =
  process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\bin\\git.exe']
    : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];

/**
 * Absolute path of the git binary: NIGHTOPS_GIT_BIN when it is an existing
 * absolute path, else the first standard install location. Falls back to a
 * PATH lookup only when no fixed location exists.
 */
export function resolveGitBinary(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string {
  const configured = env.NIGHTOPS_GIT_BIN;
  if (configured !== undefined && isAbsolute(configured) && exists(configured)) {
    return configured;
  }
  return GIT_CANDIDATES.find((candidate) => exists(candidate)) ?? 'git';
}

let gitBinary: string | undefined;

export const gitProcess: GitProcess = {
  spawn(args, options) {
    gitBinary ??= resolveGitBinary();
    return spawn(gitBinary, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  },
};

export interface RunGitOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  redact?: Redact;
  timeoutMs?: number;
}

export interface GitRunResult {
  stdout: string;
  stderr: string;
  code: number;
}

function envRedactor(env: NodeJS.ProcessEnv): Redact {
  const header = env.GIT_CONFIG_VALUE_0;
  if (typeof header !== 'string' || header.length === 0) {
    return identityRedact;
  }
  const secrets = [header, header.replace(/^AUTHORIZATION:\s*basic\s+/i, '')];
  return createRedactor(secrets);
}

function combineRedactors(primary: Redact, secondary: Redact): Redact {
  return <T>(value: T): T => primary(secondary(value));
}

function withoutIdentityEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const key of IDENTITY_ENV_KEYS) {
    delete copy[key];
  }
  return copy;
}

export function runGit(
  args: readonly string[],
  options: RunGitOptions,
): Promise<GitRunResult> {
  const redact = combineRedactors(options.redact ?? identityRedact, envRedactor(options.env));
  return new Promise<GitRunResult>((resolveResult, rejectResult) => {
    let child: ChildProcess;
    try {
      child = gitProcess.spawn(args, { cwd: options.cwd, env: options.env });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rejectResult(new GitError(args, -1, '', message, redact, 'spawn failed'));
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const timer =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, options.timeoutMs)
        : undefined;

    const finish = (action: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      action();
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', (error) => {
      finish(() => {
        rejectResult(new GitError(args, -1, stdout, stderr || error.message, redact, 'spawn failed'));
      });
    });
    child.once('close', (code) => {
      finish(() => {
        if (timedOut) {
          rejectResult(
            new GitError(
              args,
              code ?? -1,
              stdout,
              stderr,
              redact,
              `timed out after ${options.timeoutMs}ms`,
            ),
          );
          return;
        }
        if (code === 0) {
          resolveResult({ stdout: redact(stdout), stderr: redact(stderr), code: 0 });
          return;
        }
        rejectResult(new GitError(args, code ?? -1, stdout, stderr, redact));
      });
    });
  });
}

export function authEnv(
  token: string,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const credentials = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
  return {
    ...base,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${credentials}`,
    GIT_TERMINAL_PROMPT: '0',
  };
}

export interface EnsureCloneOptions {
  remoteUrl: string;
  cacheDir: string;
  env: NodeJS.ProcessEnv;
}

export async function ensureClone(options: EnsureCloneOptions): Promise<void> {
  const target = resolve(options.cacheDir);
  if (existsSync(join(target, '.git'))) {
    await runGit(['fetch', '--prune', 'origin'], { cwd: target, env: options.env });
    return;
  }
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  await runGit(['clone', '--', options.remoteUrl, target], { cwd: parent, env: options.env });
}

export async function headSha(
  dir: string,
  ref: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const { stdout } = await runGit(
    ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
    { cwd: dir, env },
  );
  return stdout.trim();
}

function hasParentSegment(path: string): boolean {
  return path.split(/[\\/]+/).includes('..');
}

function canonicalize(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) {
      return path;
    }
    return join(canonicalize(parent), basename(path));
  }
}

function isStrictlyInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function overlaps(left: string, right: string): boolean {
  return (
    relative(left, right) === '' ||
    isStrictlyInside(left, right) ||
    isStrictlyInside(right, left)
  );
}

interface WorktreePaths {
  root: string;
  worktree: string;
}

function assertSafeWorktree(
  worktreeRoot: string,
  worktree: string,
  cacheDir?: string,
): WorktreePaths {
  if (worktreeRoot.trim() === '' || worktree.trim() === '') {
    throw new WorktreeSafetyError('root and worktree must be non-empty');
  }
  if (hasParentSegment(worktreeRoot) || hasParentSegment(worktree)) {
    throw new WorktreeSafetyError('parent directory segments are not allowed');
  }

  const root = resolve(worktreeRoot);
  const target = resolve(worktree);
  const realRoot = canonicalize(root);
  const realTarget = canonicalize(target);

  if (!isStrictlyInside(root, target) || !isStrictlyInside(realRoot, realTarget)) {
    throw new WorktreeSafetyError(`"${worktree}" is not strictly inside "${worktreeRoot}"`);
  }

  if (cacheDir !== undefined) {
    const realCache = canonicalize(resolve(cacheDir));
    if (overlaps(realCache, realTarget)) {
      throw new WorktreeSafetyError('the cache directory is not a task worktree');
    }
  }

  const gitEntry = join(realTarget, '.git');
  if (existsSync(gitEntry) && statSync(gitEntry).isDirectory()) {
    throw new WorktreeSafetyError('the main repository is not a linked worktree');
  }

  return { root, worktree: target };
}

export interface CreateWorktreeOptions {
  cacheDir: string;
  worktreeRoot?: string;
  taskId: string;
  branch: string;
  baseSha: string;
  env?: NodeJS.ProcessEnv;
  redact?: Redact;
}

export async function createWorktree(options: CreateWorktreeOptions): Promise<string> {
  const root = options.worktreeRoot ?? DEFAULT_WORKTREE_ROOT;
  const target = resolve(root, options.taskId);
  const paths = assertSafeWorktree(root, target, options.cacheDir);
  if (options.branch.trim() === '' || /[\r\n]/.test(options.branch)) {
    throw new WorktreeSafetyError('invalid branch name');
  }
  mkdirSync(paths.root, { recursive: true });
  await runGit(
    ['worktree', 'add', '-B', options.branch, '--', paths.worktree, options.baseSha],
    {
      cwd: resolve(options.cacheDir),
      env: options.env ?? process.env,
      redact: options.redact,
    },
  );
  return paths.worktree;
}

export interface ResetWorktreeOptions {
  worktreeRoot?: string;
  worktree: string;
  baseSha: string;
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  redact?: Redact;
}

export async function resetWorktree(options: ResetWorktreeOptions): Promise<void> {
  const root = options.worktreeRoot ?? DEFAULT_WORKTREE_ROOT;
  const paths = assertSafeWorktree(root, options.worktree, options.cacheDir);
  const env = options.env ?? process.env;
  await runGit(['reset', '--hard', options.baseSha, '--'], {
    cwd: paths.worktree,
    env,
    redact: options.redact,
  });
  await runGit(['clean', '-fd'], { cwd: paths.worktree, env, redact: options.redact });
}

export interface RemoveWorktreeOptions {
  cacheDir: string;
  worktreeRoot?: string;
  worktree: string;
  force?: boolean;
  env?: NodeJS.ProcessEnv;
  redact?: Redact;
}

export async function removeWorktree(options: RemoveWorktreeOptions): Promise<void> {
  const root = options.worktreeRoot ?? DEFAULT_WORKTREE_ROOT;
  const paths = assertSafeWorktree(root, options.worktree, options.cacheDir);
  const args = ['worktree', 'remove'];
  if (options.force === true) {
    args.push('--force');
  }
  args.push(paths.worktree);
  await runGit(args, {
    cwd: resolve(options.cacheDir),
    env: options.env ?? process.env,
    redact: options.redact,
  });
}

export interface PruneWorktreesOptions {
  cacheDir: string;
  env?: NodeJS.ProcessEnv;
  redact?: Redact;
}

export async function pruneWorktrees(options: PruneWorktreesOptions): Promise<void> {
  await runGit(['worktree', 'prune'], {
    cwd: resolve(options.cacheDir),
    env: options.env ?? process.env,
    redact: options.redact,
  });
}

export interface DiffNumstatEntry {
  path: string;
  added: number;
  removed: number;
  status: string;
}

function parseNumstatZ(output: string): Map<string, { added: number; removed: number }> {
  const tokens = output.split('\0');
  const counts = new Map<string, { added: number; removed: number }>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '') {
      continue;
    }
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(token);
    if (match === null) {
      continue;
    }
    const added = match[1] === '-' ? 0 : Number.parseInt(match[1], 10);
    const removed = match[2] === '-' ? 0 : Number.parseInt(match[2], 10);
    let path = match[3];
    if (path === '') {
      const oldPath = tokens[index + 1] ?? '';
      const newPath = tokens[index + 2] ?? '';
      index += 2;
      path = newPath || oldPath;
    }
    if (path !== '') {
      counts.set(path, { added, removed });
    }
  }
  return counts;
}

function parseNameStatusZ(output: string): Array<{ path: string; status: string }> {
  const tokens = output.split('\0');
  const entries: Array<{ path: string; status: string }> = [];
  let index = 0;
  while (index < tokens.length) {
    const status = tokens[index];
    if (status === '' || !/^[A-Z][0-9]*$/.test(status)) {
      index += 1;
      continue;
    }
    if (status.startsWith('R') || status.startsWith('C')) {
      const newPath = tokens[index + 2] ?? '';
      if (newPath !== '') {
        entries.push({ path: newPath, status });
      }
      index += 3;
      continue;
    }
    const path = tokens[index + 1] ?? '';
    if (path !== '') {
      entries.push({ path, status });
    }
    index += 2;
  }
  return entries;
}

export async function diffNumstat(
  worktree: string,
  baseSha: string,
  env: NodeJS.ProcessEnv = process.env,
  redact?: Redact,
): Promise<DiffNumstatEntry[]> {
  const [numstat, nameStatus] = await Promise.all([
    runGit(['diff', '--numstat', '-z', '-M', '--end-of-options', baseSha, '--'], {
      cwd: worktree,
      env,
      redact,
    }),
    runGit(['diff', '--name-status', '-z', '-M', '--end-of-options', baseSha, '--'], {
      cwd: worktree,
      env,
      redact,
    }),
  ]);
  const counts = parseNumstatZ(numstat.stdout);
  return parseNameStatusZ(nameStatus.stdout).map((entry) => {
    const count = counts.get(entry.path) ?? { added: 0, removed: 0 };
    return { path: entry.path, added: count.added, removed: count.removed, status: entry.status };
  });
}

export async function diffPatch(
  worktree: string,
  baseSha: string,
  env: NodeJS.ProcessEnv = process.env,
  redact?: Redact,
): Promise<string> {
  const { stdout } = await runGit(
    ['diff', '--no-color', '--no-ext-diff', '-M', '--end-of-options', baseSha, '--'],
    { cwd: worktree, env, redact },
  );
  return stdout;
}

export interface CommitAllOptions {
  worktree: string;
  message: string;
  taskId: string;
  attempt: number;
  authorName: string;
  authorEmail: string;
  env?: NodeJS.ProcessEnv;
  redact?: Redact;
}

export async function commitAll(options: CommitAllOptions): Promise<string> {
  if (/[\r\n]/.test(options.taskId)) {
    throw new Error('taskId must not contain newlines');
  }
  if (!Number.isInteger(options.attempt) || options.attempt < 0) {
    throw new Error('attempt must be a non-negative integer');
  }
  const env = withoutIdentityEnv(options.env ?? process.env);
  await runGit(['add', '-A', '--', '.'], {
    cwd: options.worktree,
    env,
    redact: options.redact,
  });
  const status = await runGit(['status', '--porcelain'], {
    cwd: options.worktree,
    env,
    redact: options.redact,
  });
  if (status.stdout.trim() === '') {
    throw new NothingToCommitError(options.worktree);
  }

  const message = options.message.trimEnd();
  const trailers = `NightOps-Task: ${options.taskId}\nNightOps-Attempt: ${options.attempt}`;
  const fullMessage = `${message}\n\n${trailers}\n`;
  try {
    await runGit(
      [
        '-c',
        `user.name=${options.authorName}`,
        '-c',
        `user.email=${options.authorEmail}`,
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-m',
        fullMessage,
      ],
      { cwd: options.worktree, env, redact: options.redact },
    );
  } catch (error) {
    if (
      error instanceof GitError &&
      /nothing to commit|no changes added/i.test(`${error.stderr}\n${error.stdout}`)
    ) {
      throw new NothingToCommitError(options.worktree);
    }
    throw error;
  }
  return headSha(options.worktree, 'HEAD', env);
}

export interface FindCommitByTrailerOptions {
  worktree: string;
  taskId: string;
  sinceSha: string;
  env?: NodeJS.ProcessEnv;
  redact?: Redact;
}

export async function findCommitByTrailer(
  options: FindCommitByTrailerOptions,
): Promise<string | undefined> {
  const range = `${options.sinceSha}..HEAD`;
  const { stdout } = await runGit(
    [
      'log',
      `--format=${TRAILER_FORMAT}`,
      '--no-show-signature',
      '--end-of-options',
      range,
      '--',
    ],
    { cwd: options.worktree, env: options.env ?? process.env, redact: options.redact },
  );

  for (const record of stdout.split('\x1e')) {
    const clean = record.replace(/^\r?\n/, '');
    if (clean.trim() === '') {
      continue;
    }
    const [sha, trailerBlock = ''] = clean.split('\x1f');
    if (sha === undefined || sha.trim() === '') {
      continue;
    }
    const values = trailerBlock.split(/\r?\n/).map((value) => value.trim());
    if (values.includes(options.taskId)) {
      return sha.trim();
    }
  }
  return undefined;
}

export function assertNightopsBranch(branch: string): void {
  if (!NIGHTOPS_BRANCH_PATTERN.test(branch)) {
    throw new BranchPolicyError(branch);
  }
}

export interface PushOptions {
  worktree: string;
  branch: string;
  env: NodeJS.ProcessEnv;
  redact?: Redact;
}

export async function push(options: PushOptions): Promise<void> {
  assertNightopsBranch(options.branch);
  await runGit(['push', '--set-upstream', 'origin', options.branch], {
    cwd: options.worktree,
    env: options.env,
    redact: options.redact,
  });
}

export interface LsRemoteOptions {
  dir: string;
  ref: string;
  env: NodeJS.ProcessEnv;
  redact?: Redact;
}

export async function lsRemote(options: LsRemoteOptions): Promise<string | undefined> {
  const { stdout } = await runGit(['ls-remote', 'origin', options.ref], {
    cwd: options.dir,
    env: options.env,
    redact: options.redact,
  });
  const lines = stdout.split(/\r?\n/).filter((line) => line !== '');
  for (const line of lines) {
    const [sha, name] = line.split('\t');
    if (name === options.ref) {
      return sha;
    }
  }
  if (lines.length === 1) {
    return lines[0].split('\t')[0];
  }
  return undefined;
}