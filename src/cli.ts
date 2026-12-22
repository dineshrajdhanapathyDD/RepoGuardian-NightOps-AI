import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigError, loadShiftConfig, secretValues } from './config.ts';
import type { ShiftConfig } from './config.ts';
import { plannedShiftId, runShift } from './conductor/conductor.ts';
import { startHeartbeat } from './conductor/heartbeat.ts';
import { acquireLock, readLock, releaseLock } from './conductor/lease.ts';
import { createRedactor } from './guards/redact.ts';
import { migrate, openDb } from './store/db.ts';
import { createLedger } from './store/ledger.ts';

export const LOCK_FRESH_MS = 3 * 60_000;
export const HEARTBEAT_INTERVAL_MS = 60_000;

const USAGE = `Usage: nightops <command>

Commands:
  shift    Run a shift
  doctor   Check Node, configuration, state directory and Tirion`;

export interface ShiftCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  clock?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  shouldStop?: () => boolean;
  heartbeatIntervalMs?: number;
  lockFreshMs?: number;
  processId?: string;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  nodeVersion?: string;
  spawn?: typeof spawnSync;
  log?: (line: string) => void;
}

function looksLikeNode(value: string): boolean {
  const base = value.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '';
  return base === 'node' || base === 'node.exe' || base === 'nodejs' || base === 'nodejs.exe';
}

function looksLikeScript(value: string): boolean {
  return /\.[cm]?[jt]s$/i.test(value);
}

export function parseArgs(argv: readonly string[]): { command: string; args: string[] } {
  let start = 0;
  if (argv.length >= 2 && looksLikeNode(argv[0]) && looksLikeScript(argv[1])) {
    start = 2;
  } else if (argv.length >= 1 && looksLikeNode(argv[0])) {
    start = 1;
  } else if (argv.length >= 2 && looksLikeScript(argv[0])) {
    start = 1;
  }
  const [command = '', ...args] = argv.slice(start);
  return { command, args };
}

export function loadEnvFileIfPresent(file: string): boolean {
  if (!existsSync(file)) {
    return false;
  }
  process.loadEnvFile(file);
  return true;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export async function runShiftCommand(
  options: ShiftCommandOptions = {},
): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const clock = options.clock ?? (() => new Date());
  const sleep = options.sleep ?? realSleep;
  const log = options.log ?? ((line: string) => console.log(line));
  const errorLog = options.errorLog ?? ((line: string) => console.error(line));

  let config: ShiftConfig;
  try {
    if (!options.env) {
      loadEnvFileIfPresent(join(cwd, '.env'));
    }
    config = loadShiftConfig(env);
  } catch (error) {
    errorLog(`nightops shift: ${describeError(error)}`);
    return 1;
  }

  const stateDir = join(cwd, 'state');
  const dbPath = join(stateDir, 'nightops.db');
  const lockFile = join(stateDir, 'nightops.lock');
  const db = openDb(dbPath);

  try {
    migrate(db);
  } catch (error) {
    db.close();
    errorLog(`nightops shift: database migration failed: ${describeError(error)}`);
    return 1;
  }

  const now = clock();
  const lock = acquireLock({
    file: lockFile,
    now,
    freshMs: options.lockFreshMs ?? LOCK_FRESH_MS,
  });
  if (!lock.acquired) {
    db.close();
    errorLog(
      `nightops shift: another live process holds the shift lock ` +
        `(pid ${lock.holder.pid}, heartbeat ${lock.holder.heartbeatAt})`,
    );
    return 3;
  }

  const lockRecord = readLock(lockFile);
  if (!lockRecord) {
    db.close();
    errorLog('nightops shift: lock was acquired but could not be read back');
    return 1;
  }
  const lockId = lockRecord.id;

  const shiftId = plannedShiftId(db, now);
  const processId = options.processId ?? `proc_${randomUUID()}`;
  const ledger = createLedger({
    file: join(cwd, 'runs', `${shiftId}.jsonl`),
    shiftId,
    redact: createRedactor(secretValues(config)),
    clock,
  });

  let stopRequested = false;
  const onSignal = (): void => {
    stopRequested = true;
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const heartbeat = startHeartbeat({
    intervalMs: options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
    ledger,
    db,
    processId,
    lockFile,
    lockId,
    clock,
  });

  const externalShouldStop = options.shouldStop ?? (() => false);
  const placeholderScan = (): void => {
    ledger.write({ agent: 'Conductor', event: 'scan.placeholder', level: 'info' });
  };
  const placeholderRunNextTask = (): boolean => {
    return false;
  };

  try {
    const summary = await runShift({
      config,
      db,
      ledger,
      clock,
      sleep,
      shouldStop: () => stopRequested || externalShouldStop(),
      scan: placeholderScan,
      runNextTask: placeholderRunNextTask,
      shiftId,
      processId,
    });
    log(`nightops shift: ${summary.shiftId} ${summary.status}`);
    return 0;
  } catch (error) {
    errorLog(`nightops shift: ${describeError(error)}`);
    return 1;
  } finally {
    heartbeat.stop();
    releaseLock(lockFile, lockId);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    db.close();
  }
}

export function isNodeAtLeast(version: string, major: number, minor: number): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) {
    return false;
  }
  const actualMajor = Number(match[1]);
  const actualMinor = Number(match[2]);
  if (actualMajor !== major) {
    return actualMajor > major;
  }
  return actualMinor >= minor;
}

function checkStateDirWritable(dir: string): { ok: boolean; error?: string } {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.nightops-write-${process.pid}-${randomUUID()}`);
    writeFileSync(probe, 'ok', 'utf8');
    rmSync(probe, { force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}

export function runDoctor(options: DoctorOptions = {}): number {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const log = options.log ?? ((line: string) => console.log(line));
  let allOk = true;

  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const nodeOk = isNodeAtLeast(nodeVersion, 22, 18);
  log(
    `${nodeOk ? 'ok' : 'fail'} node ${nodeVersion} ` +
      `(requires >= 22.18)`,
  );
  if (!nodeOk) {
    allOk = false;
  }

  let config: ShiftConfig | undefined;
  try {
    config = loadShiftConfig(env);
    log('ok config');
  } catch (error) {
    allOk = false;
    if (error instanceof ConfigError) {
      log(`fail config: ${error.variables.join(', ')}`);
    } else {
      log(`fail config: ${describeError(error)}`);
    }
  }

  const stateDir = join(cwd, 'state');
  const stateCheck = checkStateDirWritable(stateDir);
  if (stateCheck.ok) {
    log(`ok state ${stateDir} is writable`);
  } else {
    allOk = false;
    log(`fail state ${stateDir}: ${stateCheck.error ?? 'not writable'}`);
  }

  const tirionBin = config?.tirionBin || env.TIRION_BIN || 'tirion';
  const spawn = options.spawn ?? spawnSync;
  const result = spawn(tirionBin, ['--version'], {
    shell: false,
    encoding: 'utf8',
  });
  if (result.error) {
    allOk = false;
    log(`fail tirion ${tirionBin}: ${result.error.message}`);
  } else if (result.status === 0) {
    const version = (result.stdout ?? '').trim();
    log(`ok tirion ${tirionBin}${version ? ` ${version}` : ''}`);
  } else {
    allOk = false;
    const stderr = (result.stderr ?? '').trim();
    log(
      `fail tirion ${tirionBin}: exit ${result.status ?? 'unknown'}` +
        (stderr ? `: ${stderr}` : ''),
    );
  }

  return allOk ? 0 : 1;
}

export async function main(argv: readonly string[] = process.argv): Promise<number> {
  const { command } = parseArgs(argv);
  if (command === 'shift') {
    return runShiftCommand();
  }
  if (command === 'doctor') {
    return runDoctor();
  }
  console.error(USAGE);
  return 2;
}

const entryPoint = process.argv[1];
if (entryPoint && import.meta.url === pathToFileURL(resolve(entryPoint)).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`nightops: ${describeError(error)}`);
      process.exitCode = 1;
    },
  );
}