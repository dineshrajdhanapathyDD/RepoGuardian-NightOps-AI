import { loadCheckpoint } from "../omega/checkpoint.ts";
import type { Ledger } from "../store/ledger.ts";
import { attempts, processes, tasks } from "../store/repos.ts";
import type { AttemptRow, TaskRow } from "../store/repos.ts";
import type { Db } from "../store/sqlite.ts";
import { pidIsAlive as defaultPidIsAlive, readLock } from "./lease.ts";
import type { LockRecord } from "./lease.ts";
import { resumeAttempt } from "./attempt.ts";
import type { AttemptDeps } from "./attempt.ts";

export const DEFAULT_HEARTBEAT_FRESH_MS = 3 * 60_000;

export interface RecoveryDeps extends Omit<AttemptDeps, "task"> {
  lockFile?: string;
  previousLock?: LockRecord;
  pidIsAlive?: (pid: number) => boolean;
  killProcess?: (pid: number) => void;
  cleanupWorkspace?: (task: TaskRow) => Promise<void>;
  heartbeatFreshMs?: number;
}

export interface RecoverySummary {
  resumed: number;
  requeued: number;
  crashedProcesses: number;
  interrupted: boolean;
  durationMs: number;
}

type RecoveryCause = "pid_dead" | "heartbeat_stale";

function heartbeatIsStale(value: string | null, nowMs: number, freshMs: number): boolean {
  if (value === null) {
    return true;
  }
  const heartbeatMs = Date.parse(value);
  return !Number.isFinite(heartbeatMs) || nowMs - heartbeatMs >= freshMs;
}

function leaseIsExpired(task: TaskRow, nowMs: number): boolean {
  if (task.lease_expires_at === null) {
    return false;
  }
  const expiresMs = Date.parse(task.lease_expires_at);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

function leaseIsOrphaned(task: TaskRow, liveProcessIds: ReadonlySet<string>): boolean {
  return task.lease_owner !== null && !liveProcessIds.has(task.lease_owner);
}

function releaseTaskLease(db: Db, task: TaskRow, fallbackOwner: string): void {
  const owner = task.lease_owner ?? fallbackOwner;
  if (owner) {
    tasks.releaseLease(db, task.id, owner);
  }
}

function activeAttempt(db: Db, taskId: string): AttemptRow | undefined {
  return attempts
    .listForTask(db, taskId)
    .filter((attempt) => attempt.outcome === null)
    .at(-1);
}

function loadCheckpointIfPresent(dir: string): ReturnType<typeof loadCheckpoint> {
  try {
    return loadCheckpoint(dir);
  } catch {
    return undefined;
  }
}

function logStarted(
  ledger: Pick<Ledger, "write">,
  cause: RecoveryCause,
  previousPid: number | null,
  lastHeartbeat: string | null,
): void {
  ledger.write({
    agent: "Conductor",
    step: "recovery",
    event: "recovery.started",
    level: "info",
    data: { cause, previousPid, lastHeartbeat },
  });
}

/**
 * Boot-time recovery (design section 9.1, steps 1-5, without git worktree
 * cleanup). Marks dead or stale running processes crashed, then resumes or
 * requeues every running task whose lease expired or belonged to a process
 * that is no longer alive.
 */
export async function recover(deps: RecoveryDeps): Promise<RecoverySummary> {
  const startedMs = deps.clock().getTime();
  const freshMs = deps.heartbeatFreshMs ?? DEFAULT_HEARTBEAT_FRESH_MS;
  const pidIsAlive = deps.pidIsAlive ?? defaultPidIsAlive;
  const killProcess =
    deps.killProcess ??
    ((pid: number): void => {
      try {
        process.kill(pid);
      } catch {
        // The process exited between the liveness check and the kill.
      }
    });
  const previousLock =
    deps.previousLock ?? (deps.lockFile !== undefined ? readLock(deps.lockFile) : undefined);

  let interrupted = false;
  let crashedProcesses = 0;
  const liveProcessIds = new Set<string>();
  const runningProcesses = processes.findRunning(deps.db);

  for (const processRow of runningProcesses) {
    const alive = processRow.pid !== null && pidIsAlive(processRow.pid);
    const stale = heartbeatIsStale(processRow.last_heartbeat_at, startedMs, freshMs);
    if (alive && !stale) {
      liveProcessIds.add(processRow.id);
      continue;
    }

    const cause: RecoveryCause = !alive ? "pid_dead" : "heartbeat_stale";
    processes.markCrashed(deps.db, processRow.id, cause);
    logStarted(deps.ledger, cause, processRow.pid, processRow.last_heartbeat_at);
    interrupted = true;
    crashedProcesses += 1;
  }

  if (previousLock !== undefined) {
    const represented = runningProcesses.some((processRow) => processRow.pid === previousLock.pid);
    if (!represented) {
      const alive = pidIsAlive(previousLock.pid);
      const stale = heartbeatIsStale(previousLock.heartbeatAt, startedMs, freshMs);
      if (!alive || stale) {
        logStarted(
          deps.ledger,
          !alive ? "pid_dead" : "heartbeat_stale",
          previousLock.pid,
          previousLock.heartbeatAt,
        );
        interrupted = true;
      }
    }
  }

  let resumed = 0;
  let requeued = 0;

  for (const task of tasks.listByState(deps.db, "running")) {
    if (!leaseIsExpired(task, startedMs) && !leaseIsOrphaned(task, liveProcessIds)) {
      continue;
    }

    const attempt = activeAttempt(deps.db, task.id);
    if (attempt?.tirion_pid !== null && attempt?.tirion_pid !== undefined) {
      if (pidIsAlive(attempt.tirion_pid)) {
        killProcess(attempt.tirion_pid);
      }
    }

    if (deps.cleanupWorkspace !== undefined) {
      await deps.cleanupWorkspace(task);
    }

    const checkpointDir =
      attempt === undefined ? undefined : deps.dirsFor(task.id, attempt.n ?? 1);
    const saved =
      checkpointDir === undefined ? undefined : loadCheckpointIfPresent(checkpointDir);

    if (attempt === undefined || saved === undefined) {
      const now = deps.clock().toISOString();
      if (attempt !== undefined) {
        attempts.finish(deps.db, attempt.id, "interrupted", now);
      }
      tasks.setState(deps.db, task.id, "queued", now);
      releaseTaskLease(deps.db, task, deps.leaseOwner);
      deps.ledger.write({
        agent: "Conductor",
        step: "recovery",
        event: "recovery.task_requeued",
        level: "info",
        taskId: task.id,
        attempt: attempt?.n ?? undefined,
        data: { reason: "no_checkpoint" },
      });
      requeued += 1;
      interrupted = true;
      continue;
    }

    const result = await resumeAttempt({ ...deps, task });
    if (result.status === "interrupted") {
      requeued += 1;
    } else {
      resumed += 1;
      deps.ledger.write({
        agent: "Conductor",
        step: "recovery",
        event: "recovery.task_resumed",
        level: "info",
        taskId: task.id,
        attempt: attempt.n ?? undefined,
        data: { nextNodeIds: saved.checkpoint.nextNodeIds },
      });
    }
    interrupted = true;
  }

  const durationMs = deps.clock().getTime() - startedMs;

  if (!interrupted) {
    deps.ledger.write({
      agent: "Conductor",
      step: "recovery",
      event: "recovery.clean_start",
      level: "debug",
    });
    return { resumed: 0, requeued: 0, crashedProcesses: 0, interrupted: false, durationMs };
  }

  deps.ledger.write({
    agent: "Conductor",
    step: "recovery",
    event: "recovery.completed",
    level: "info",
    data: { resumed, requeued, durationMs },
  });

  return { resumed, requeued, crashedProcesses, interrupted: true, durationMs };
}