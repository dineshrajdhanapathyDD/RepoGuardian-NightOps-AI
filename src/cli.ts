import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigError, loadShiftConfig, secretValues } from './config.ts';
import type { ShiftConfig } from './config.ts';
import { runAttempt } from './conductor/attempt.ts';
import type { WorkflowBundle } from './conductor/attempt.ts';
import { plannedShiftId, runNextTask, runShift } from './conductor/conductor.ts';
import type { Crew } from './conductor/crew.ts';
import { startHeartbeat } from './conductor/heartbeat.ts';
import { acquireLock, readLock, releaseLock } from './conductor/lease.ts';
import { recover } from './conductor/recovery.ts';
import { createRedactor } from './guards/redact.ts';
import { createCheckpointHandler } from './omega/checkpoint.ts';
import { composeHandlers, createStepMirror } from './omega/events.ts';
import { createOmegaApp, createWorkflowRunner } from './omega/runtime.ts';
import { generateMorningReport, ReportError } from './report/index.ts';
import { migrate, openDb } from './store/db.ts';
import { createLedger, type LedgerEvent } from './store/ledger.ts';
import { insertEvent, latestShift, tasks } from './store/repos.ts';
import type { TaskRow } from './store/repos.ts';
import type { Db } from './store/sqlite.ts';
import { formatVerifyRun, verifyRun } from './verify-run/verify-run.ts';

export const LOCK_FRESH_MS = 3 * 60_000;
export const HEARTBEAT_INTERVAL_MS = 60_000;

let typescriptTransformRegistered = false;

/**
 * The production repair path imports src/tools/tests.ts, which uses a TypeScript
 * parameter property. Node's default strip-only loader cannot load it, so register
 * a transform-mode loader before the production crew module is imported. The
 * crash-test module hook never takes this path.
 */
function ensureTypescriptTransform(): void {
  if (typescriptTransformRegistered) {
    return;
  }
  typescriptTransformRegistered = true;
  const transformTypes = stripTypeScriptTypes as unknown as (
    code: string,
    options: { mode: 'transform' },
  ) => string;
  registerHooks({
    load(url, context, nextLoad) {
      if (!url.endsWith('.ts')) {
        return nextLoad(url, context);
      }
      const source = readFileSync(new URL(url), 'utf8');
      return {
        format: 'module',
        source: transformTypes(source, { mode: 'transform' }),
        shortCircuit: true,
      };
    },
  });
}

const USAGE = `Usage: nightops <command>

Commands:
  shift      Run a shift
  doctor     Check Node, configuration, state directory and Tirion
  report     Write the morning report for a shift
  verify-run Verify a shift ledger and its durable state`;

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

export type WorkflowProvider = (task: TaskRow) => WorkflowBundle;

function resolveFrom(cwd: string, value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return resolve(cwd, trimmed === undefined || trimmed === '' ? fallback : trimmed);
}

async function loadWorkflowProvider(
  modulePath: string,
  cwd: string,
): Promise<WorkflowProvider> {
  const moduleUrl = pathToFileURL(resolve(cwd, modulePath)).href;
  const loaded = (await import(moduleUrl)) as { workflowFor?: unknown };
  if (typeof loaded.workflowFor !== 'function') {
    throw new Error(`module ${modulePath} does not export workflowFor(task)`);
  }
  return loaded.workflowFor as WorkflowProvider;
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

  const workflowModule = env.NIGHTOPS_WORKFLOW_MODULE?.trim();
  if (workflowModule && env.NIGHTOPS_ENV !== 'test') {
    errorLog(
      'nightops shift: NIGHTOPS_WORKFLOW_MODULE is only allowed when NIGHTOPS_ENV=test',
    );
    return 1;
  }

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

  let workflowFor: WorkflowProvider | undefined;
  if (workflowModule) {
    try {
      workflowFor = await loadWorkflowProvider(workflowModule, cwd);
    } catch (error) {
      errorLog(
        `nightops shift: could not load NIGHTOPS_WORKFLOW_MODULE: ${describeError(error)}`,
      );
      return 1;
    }
  }

  const stateDir = resolveFrom(cwd, env.NIGHTOPS_STATE_DIR, 'state');
  const runsDir = resolveFrom(cwd, env.NIGHTOPS_RUNS_DIR, 'runs');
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
  const previousLock = readLock(lockFile);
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
    file: join(runsDir, `${shiftId}.jsonl`),
    shiftId,
    redact: createRedactor(secretValues(config)),
    clock,
    sinks: [
      {
        write: (entry: LedgerEvent): void => {
          insertEvent(db, {
            ts: entry.ts,
            shiftId: entry.shiftId,
            taskId: entry.taskId,
            attempt: entry.attempt,
            agent: entry.agent,
            step: entry.step,
            event: entry.event,
            level: entry.level,
            durationMs: entry.durationMs,
            dataJson: entry.data === undefined ? null : JSON.stringify(entry.data),
          });
        },
      },
    ],
  });
  const moduleMode = workflowFor !== undefined;
  let crew: Crew | undefined;
  let crewModule: typeof import('./conductor/crew.ts') | undefined;
  const requireCrewModule = (): typeof import('./conductor/crew.ts') => {
    if (crewModule === undefined) {
      throw new Error('production crew module is not initialized');
    }
    return crewModule;
  };
  const requireCrew = (): Crew => {
    if (crew === undefined) {
      throw new Error('production crew is not initialized');
    }
    return crew;
  };

  const attemptDeps = {
    db,
    ledger,
    clock,
    dirsFor: (taskId: string, attemptN: number) =>
      join(stateDir, 'tasks', taskId, String(attemptN)),
    workflowFor:
      workflowFor ??
      ((task: TaskRow): WorkflowBundle => requireCrew().repairWorkflowFor(task)),
    runtimeFactory: () => createOmegaApp(config.nightModel).runtime,
    leaseOwner: processId,
  };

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
  const scan = async (): Promise<void> => {
    if (moduleMode) {
      return;
    }
    const active = requireCrew();
    const bundle = active.scanWorkflowFor(shiftId);
    const scanAttemptId = 'scan';
    const onEvent = composeHandlers(
      createCheckpointHandler({
        dir: join(stateDir, 'scan', shiftId),
        db,
        ledger,
        attemptId: scanAttemptId,
      }),
      createStepMirror({
        db,
        ledger,
        attemptId: scanAttemptId,
        agentForNode: bundle.agentForNode ?? (() => 'Scout'),
      }),
    );
    const runner = createWorkflowRunner({
      runtime: createOmegaApp(config.nightModel).runtime,
      agents: bundle.agents,
      tools: bundle.tools,
      onEvent,
    });
    const result = await runner.run(bundle.workflow, { input: bundle.input });
    if (result.status !== 'succeeded') {
      throw new Error(`scan workflow ${result.status}`);
    }
  };

  const runNext = async (): Promise<boolean> => {
    if (moduleMode) {
      return workflowFor === undefined ? false : runNextTask(attemptDeps);
    }
    const active = requireCrew();
    const task = tasks.nextQueued(db);
    if (!task) {
      return false;
    }
    const findings = requireCrewModule().loadFindingsForTask(db, task);
    const bundle = active.repairWorkflowFor(task, findings);
    const result = await runAttempt({
      ...attemptDeps,
      task,
      workflowFor: () => bundle,
    });
    return result.status !== 'skipped';
  };

  try {
    if (!moduleMode) {
      ensureTypescriptTransform();
      crewModule = await import('./conductor/crew.ts');
      crew = crewModule.createCrew({
        config,
        stateDir,
        ...(env.NIGHTOPS_WORK_DIR?.trim()
          ? { workDir: resolveFrom(cwd, env.NIGHTOPS_WORK_DIR, 'work') }
          : {}),
        db,
        ledger,
        clock,
        redact: createRedactor(secretValues(config)),
      });
    }
    await recover({ ...attemptDeps, previousLock });
    const summary = await runShift({
      config,
      db,
      ledger,
      clock,
      sleep,
      shouldStop: () => stopRequested || externalShouldStop(),
      scan,
      runNextTask: runNext,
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
  if (!options.env) {
    loadEnvFileIfPresent(join(cwd, '.env'));
  }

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
    log(
      `fail tirion ${tirionBin}: ${result.error.message}` +
        `; set TIRION_BIN to the full tirion path or add Tirion to PATH`,
    );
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

export interface ReportCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  shiftId?: string;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
}

export interface VerifyRunCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  shiftId?: string;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
}

function loadCommandEnv(
  cwd: string,
  env: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  if (!env) {
    loadEnvFileIfPresent(join(cwd, '.env'));
  }
  return env ?? process.env;
}

function commandRedactor(env: NodeJS.ProcessEnv): ReturnType<typeof createRedactor> {
  return createRedactor(
    secretValues({
      githubToken: env.GITHUB_TOKEN ?? '',
      sonarToken: env.SONAR_TOKEN ?? '',
      tirionVortexToken: env.TIRION_VORTEX_TOKEN,
    }),
  );
}

function requestedShiftId(
  db: Db,
  requested: string | undefined,
): string | undefined {
  const trimmed = requested?.trim();
  if (trimmed !== undefined && trimmed !== '') {
    return trimmed;
  }
  return latestShift(db)?.id;
}

function reportPaths(
  cwd: string,
  env: NodeJS.ProcessEnv,
): { stateDir: string; runsDir: string } {
  return {
    stateDir: resolveFrom(cwd, env.NIGHTOPS_STATE_DIR, 'state'),
    runsDir: resolveFrom(cwd, env.NIGHTOPS_RUNS_DIR, 'runs'),
  };
}

export function runReportCommand(options: ReportCommandOptions = {}): number {
  const cwd = options.cwd ?? process.cwd();
  const env = loadCommandEnv(cwd, options.env);
  const log = options.log ?? ((line: string) => console.log(line));
  const errorLog = options.errorLog ?? ((line: string) => console.error(line));
  const redact = commandRedactor(env);
  const { stateDir, runsDir } = reportPaths(cwd, env);

  let db: Db;
  try {
    db = openDb(join(stateDir, 'nightops.db'));
  } catch (error) {
    errorLog(`nightops report: ${redact(describeError(error))}`);
    return 1;
  }

  try {
    const shiftId = requestedShiftId(db, options.shiftId);
    if (shiftId === undefined) {
      errorLog(redact('nightops report: no shift found'));
      return 1;
    }
    const runsFile = join(runsDir, `${shiftId}.jsonl`);
    const report = generateMorningReport({ db, shiftId, runsFile });
    log(redact(report.markdownPath));
    return 0;
  } catch (error) {
    const message = error instanceof ReportError ? error.message : describeError(error);
    errorLog(`nightops report: ${redact(message)}`);
    return 1;
  } finally {
    db.close();
  }
}

export function runVerifyRunCommand(
  options: VerifyRunCommandOptions = {},
): number {
  const cwd = options.cwd ?? process.cwd();
  const env = loadCommandEnv(cwd, options.env);
  const log = options.log ?? ((line: string) => console.log(line));
  const errorLog = options.errorLog ?? ((line: string) => console.error(line));
  const redact = commandRedactor(env);
  const { stateDir, runsDir } = reportPaths(cwd, env);

  let db: Db;
  try {
    db = openDb(join(stateDir, 'nightops.db'), { readonly: true });
  } catch (error) {
    errorLog(`nightops verify-run: ${redact(describeError(error))}`);
    return 1;
  }

  try {
    const shiftId = requestedShiftId(db, options.shiftId);
    if (shiftId === undefined) {
      errorLog(redact('nightops verify-run: no shift found'));
      return 1;
    }
    const runsFile = join(runsDir, `${shiftId}.jsonl`);
    const result = verifyRun({ runsFile, db, shiftId });
    log(redact(formatVerifyRun(result)));
    return result.ok ? 0 : 1;
  } catch (error) {
    errorLog(`nightops verify-run: ${redact(describeError(error))}`);
    return 1;
  } finally {
    db.close();
  }
}

export async function main(argv: readonly string[] = process.argv): Promise<number> {
  const { command, args } = parseArgs(argv);
  if (command === 'shift') {
    return runShiftCommand();
  }
  if (command === 'doctor') {
    return runDoctor();
  }
  if (command === 'report') {
    return runReportCommand({ shiftId: args[0] });
  }
  if (command === 'verify-run') {
    return runVerifyRunCommand({ shiftId: args[0] });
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