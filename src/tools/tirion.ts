import { execFile as nodeExecFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import type { Redact } from '../guards/redact.ts';

export const DEFAULT_KILL_GRACE_SECONDS = 30;
export const STDERR_TAIL_BYTES = 4096;
const KILL_FALLBACK_MS = 1000;

const BASE_ENV_NAMES: readonly string[] = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'ComSpec',
  'USERPROFILE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'AWS_PROFILE',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
];

const BASE_ENV_SET = new Set(BASE_ENV_NAMES);
const DENIED_ENV_NAMES = new Set(['GITHUB_TOKEN', 'SONAR_TOKEN']);

const tirionResultSchema = z
  .object({
    session_id: z.string().min(1),
    outcome: z
      .object({ status: z.string().optional() })
      .passthrough()
      .optional(),
    exit_code: z.number().int().optional(),
    exit_classification: z.string().optional(),
    final_text: z.string().optional(),
    usage: z.unknown().optional(),
  })
  .passthrough();

export type TirionStatus = 'completed' | 'incomplete' | 'failed' | 'cancelled';
export type TirionAction = 'ok' | 'attempt_failed' | 'needs_human' | 'retry_later';
export type ShellSandbox = 'required' | 'best-effort' | 'off';
export type TirionResultErrorKind = 'invalid_json' | 'missing_session_id' | 'invalid_result';

export interface TirionResultErrorOptions {
  cause?: unknown;
}

export class TirionResultError extends Error {
  readonly kind: TirionResultErrorKind;

  constructor(kind: TirionResultErrorKind, message: string, options: TirionResultErrorOptions = {}) {
    super(message, options);
    this.name = 'TirionResultError';
    this.kind = kind;
  }
}

export interface TirionResult {
  sessionId: string;
  status: TirionStatus;
  exitCode: number;
  classification: string;
  finalText: string;
  costUsd: number | null;
  usage: unknown;
}

export interface TirionOutcomeDecision {
  action: TirionAction;
  reason: string;
}

export interface TirionArgsOptions {
  worktree: string;
  resultFile: string;
  timeoutSeconds: number;
  maxModelRequests: number;
  shellSandbox?: ShellSandbox;
  allowNetwork?: string | readonly string[];
}

export interface TirionEnvOptions {
  passEnv?: string | readonly string[];
}

export interface ProcessDeps {
  platform: NodeJS.Platform;
  execFile: (file: string, args: readonly string[]) => Promise<string>;
  kill: (pid: number, signal?: NodeJS.Signals) => void;
}

export type ProcessDepsOverrides = Partial<ProcessDeps>;

export interface TirionRunOptions extends TirionArgsOptions {
  prompt: string;
  binary?: string;
  binaryArgs?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  passEnv?: string | readonly string[];
  onSpawn?: (pid: number) => void;
  redact?: Redact;
  killGraceSeconds?: number;
  killDeps?: ProcessDepsOverrides;
}

export interface TirionRunResult {
  result: TirionResult | null;
  action: TirionOutcomeDecision;
  exitCode: number;
  stderrTail: string;
}

function normalizeList(value: string | readonly string[] | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  const items =
    typeof value === 'string' ? value.split(',') : value.flatMap((item) => item.split(','));
  return items.map((item) => item.trim()).filter((item) => item.length > 0);
}

export function buildTirionArgs(opts: TirionArgsOptions): string[] {
  const args = [
    '--cd',
    opts.worktree,
    '--mode',
    'build',
    '--access',
    'workspace',
    '--prompt',
    '-',
    '--format',
    'result-json',
    '--result-file',
    opts.resultFile,
    '--prompt-permission-mode',
    'fail-on-ask',
    '--timeout',
    String(opts.timeoutSeconds),
    '--max-model-requests',
    String(opts.maxModelRequests),
    '--no-memory-auto-save',
  ];
  if (opts.shellSandbox !== undefined) {
    args.push('--shell-sandbox', opts.shellSandbox);
  }
  const hosts = normalizeList(opts.allowNetwork);
  if (hosts.length > 0) {
    args.push(`--allow-network=${hosts.join(',')}`);
  }
  return args;
}

export function buildTirionEnv(
  parentEnv: NodeJS.ProcessEnv,
  options: TirionEnvOptions = {},
): Record<string, string> {
  const passNames = new Set(normalizeList(options.passEnv));
  const env: Record<string, string> = {};

  for (const [name, value] of Object.entries(parentEnv)) {
    if (value === undefined || DENIED_ENV_NAMES.has(name.toUpperCase())) {
      continue;
    }
    if (name.startsWith('TIRION_') || BASE_ENV_SET.has(name) || passNames.has(name)) {
      env[name] = value;
    }
  }
  return env;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeStatus(value: unknown): TirionStatus {
  if (value === 'completed' || value === 'incomplete' || value === 'failed' || value === 'cancelled') {
    return value;
  }
  return 'failed';
}

function microsFrom(value: unknown): number | null {
  if (!isRecord(value)) {
    return null;
  }
  const micros = value.estimated_usd_micros;
  if (typeof micros !== 'number' || !Number.isFinite(micros)) {
    return null;
  }
  return micros / 1_000_000;
}

function deriveCostUsd(usage: unknown): number | null {
  if (!isRecord(usage)) {
    return null;
  }
  const fromSession = microsFrom(usage.session);
  if (fromSession !== null) {
    return fromSession;
  }
  return microsFrom(usage.turn);
}

export function parseTirionResult(json: string): TirionResult {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    throw new TirionResultError('invalid_json', 'Tirion result is not valid JSON', { cause: error });
  }

  if (!isRecord(raw) || typeof raw.session_id !== 'string' || raw.session_id.trim() === '') {
    throw new TirionResultError('missing_session_id', 'Tirion result is missing session_id');
  }

  const parsed = tirionResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TirionResultError('invalid_result', 'Tirion result has an unexpected shape', {
      cause: parsed.error,
    });
  }

  const usage = parsed.data.usage;
  return {
    sessionId: parsed.data.session_id,
    status: normalizeStatus(parsed.data.outcome?.status),
    exitCode: parsed.data.exit_code ?? -1,
    classification: parsed.data.exit_classification ?? 'unknown',
    finalText: parsed.data.final_text ?? '',
    costUsd: deriveCostUsd(usage),
    usage,
  };
}

export function classifyOutcome(
  exitCode: number,
  classification: string,
  status: TirionStatus,
): TirionOutcomeDecision {
  if (exitCode === 75 || classification === 'connection_lost') {
    return { action: 'retry_later', reason: 'connection_lost' };
  }
  if (classification === 'permission_fail') {
    return { action: 'needs_human', reason: 'permission_fail' };
  }
  if (classification === 'budget_cap') {
    return { action: 'attempt_failed', reason: 'budget_cap' };
  }
  if (
    exitCode === 143 ||
    classification === 'timeout' ||
    classification === 'cancelled' ||
    status === 'cancelled'
  ) {
    const reason = exitCode === 143 || classification === 'timeout' ? 'timeout' : 'cancelled';
    return { action: 'attempt_failed', reason };
  }
  if (status === 'incomplete' || classification === 'incomplete') {
    return { action: 'attempt_failed', reason: 'incomplete' };
  }
  if (status === 'failed' || classification === 'failure' || classification === 'failed') {
    return { action: 'attempt_failed', reason: 'failure' };
  }
  if (exitCode === 0 && status === 'completed') {
    return { action: 'ok', reason: 'success' };
  }
  return { action: 'attempt_failed', reason: classification || `exit_${exitCode}` };
}

async function execFileToString(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    nodeExecFile(file, [...args], { windowsHide: true }, (error, stdout) => {
      if (error) {
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      resolvePromise(stdout);
    });
  });
}

const defaultProcessDeps: ProcessDeps = {
  platform: process.platform,
  execFile: execFileToString,
  kill: (pid, signal) => {
    process.kill(pid, signal);
  },
};

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isMissingProcessError(error: unknown): boolean {
  return errorCode(error) === 'ESRCH';
}

export async function killProcessTree(
  pid: number,
  deps: ProcessDepsOverrides = {},
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  const resolved: ProcessDeps = { ...defaultProcessDeps, ...deps };

  if (resolved.platform === 'win32') {
    await resolved.execFile('taskkill', ['/PID', String(pid), '/T', '/F']);
    return;
  }

  try {
    resolved.kill(-pid, 'SIGKILL');
  } catch {
    // The process may not own a process group; the direct kill below still applies.
  }
  try {
    resolved.kill(pid, 'SIGKILL');
  } catch (error) {
    if (!isMissingProcessError(error)) {
      throw error;
    }
  }
}

function parseTasklistImage(stdout: string): string | undefined {
  const line = stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith('"'));
  if (line === undefined) {
    return undefined;
  }
  const match = /^"([^"]+)"/.exec(line);
  return match?.[1];
}

export async function isTirionProcess(
  pid: number,
  deps: ProcessDepsOverrides = {},
): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  const resolved: ProcessDeps = { ...defaultProcessDeps, ...deps };

  try {
    if (resolved.platform === 'win32') {
      const stdout = await resolved.execFile('tasklist', [
        '/FI',
        `PID eq ${pid}`,
        '/FO',
        'CSV',
        '/NH',
      ]);
      const image = parseTasklistImage(stdout);
      return image !== undefined && image.toLowerCase().includes('tirion');
    }
    const stdout = await resolved.execFile('ps', ['-p', String(pid), '-o', 'comm=']);
    return stdout.toLowerCase().includes('tirion');
  } catch {
    return false;
  }
}

function isMissingFileError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function stderrTail(chunks: readonly Buffer[]): string {
  return Buffer.concat(chunks).subarray(-STDERR_TAIL_BYTES).toString('utf8');
}

function redactedTail(chunks: readonly Buffer[], redact: Redact | undefined): string {
  const tail = stderrTail(chunks);
  return redact === undefined ? tail : redact(tail);
}

async function terminateChild(
  child: ChildProcess,
  pid: number | undefined,
  deps: ProcessDepsOverrides | undefined,
): Promise<void> {
  if (pid !== undefined) {
    try {
      await Promise.race([killProcessTree(pid, deps), delay(KILL_FALLBACK_MS)]);
    } catch {
      // Fall through to the direct child handle below.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // The child has already exited.
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref();
  });
}

interface FinalizeInput {
  resultPath: string;
  exitCode: number;
  timedOut: boolean;
  stderrTail: () => string;
}

async function finalizeRun(input: FinalizeInput): Promise<TirionRunResult> {
  let json: string;
  try {
    json = await readFile(input.resultPath, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) {
      return {
        result: null,
        action: {
          action: 'attempt_failed',
          reason: input.timedOut ? 'timeout' : 'missing_result_file',
        },
        exitCode: input.exitCode,
        stderrTail: input.stderrTail(),
      };
    }
    throw error;
  }

  const result = parseTirionResult(json);
  let action = classifyOutcome(result.exitCode, result.classification, result.status);
  if (input.timedOut) {
    action = { action: 'attempt_failed', reason: 'timeout' };
  } else if (action.action === 'ok' && input.exitCode !== 0) {
    action = classifyOutcome(input.exitCode, result.classification, result.status);
  }
  return { result, action, exitCode: input.exitCode, stderrTail: input.stderrTail() };
}

export function runTirion(opts: TirionRunOptions): Promise<TirionRunResult> {
  const args = [...(opts.binaryArgs ?? []), ...buildTirionArgs(opts)];
  const env = buildTirionEnv(opts.env ?? process.env, { passEnv: opts.passEnv });
  const resultPath = isAbsolute(opts.resultFile)
    ? opts.resultFile
    : resolve(opts.cwd ?? process.cwd(), opts.resultFile);
  const graceSeconds = opts.killGraceSeconds ?? DEFAULT_KILL_GRACE_SECONDS;
  const hardKillMs = Math.max(0, opts.timeoutSeconds + graceSeconds) * 1000;

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(opts.binary ?? 'tirion', args, {
      shell: false,
      windowsHide: true,
      env,
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    });

    let timedOut = false;
    let settled = false;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    const timer = setTimeout(() => {
      timedOut = true;
      void terminateChild(child, child.pid, opts.killDeps);
    }, hardKillMs);
    timer.unref();

    const finish = (result: TirionRunResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const fail = (error: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      rejectPromise(error);
    };
    const tail = (): string => redactedTail(stderrChunks, opts.redact);

    if (child.pid !== undefined) {
      opts.onSpawn?.(child.pid);
    }

    child.stdout?.resume();
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      stderrChunks.push(buffer);
      stderrBytes += buffer.length;
      while (stderrChunks.length > 1 && stderrBytes > STDERR_TAIL_BYTES) {
        const removed = stderrChunks.shift();
        if (removed === undefined) {
          break;
        }
        stderrBytes -= removed.length;
      }
    });

    child.stdin?.on('error', () => {
      // The child may exit before consuming the prompt.
    });
    child.stdin?.end(opts.prompt, 'utf8');

    child.once('error', (error) => {
      stderrChunks.push(Buffer.from(error.message, 'utf8'));
      if (child.pid === undefined) {
        finish({
          result: null,
          action: { action: 'attempt_failed', reason: 'spawn_error' },
          exitCode: 1,
          stderrTail: tail(),
        });
      }
    });

    child.once('close', (code) => {
      const exitCode = code ?? (timedOut ? 143 : 1);
      finalizeRun({ resultPath, exitCode, timedOut, stderrTail: tail }).then(finish, fail);
    });
  });
}