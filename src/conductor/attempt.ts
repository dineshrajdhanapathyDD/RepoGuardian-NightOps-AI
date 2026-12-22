import { randomUUID } from "node:crypto";
import {
  WorkflowGraphChangedError,
  type AgentSpec,
  type AgentWorkflow,
  type AgentWorkflowRunInput,
  type OmegaRuntime,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { createCheckpointHandler, loadCheckpoint } from "../omega/checkpoint.ts";
import { composeHandlers, createStepMirror } from "../omega/events.ts";
import { createWorkflowRunner } from "../omega/runtime.ts";
import type { Ledger } from "../store/ledger.ts";
import { attempts, tasks } from "../store/repos.ts";
import type { AttemptRow, TaskRow } from "../store/repos.ts";
import type { Db } from "../store/sqlite.ts";

export const DEFAULT_LEASE_DURATION_MS = 15 * 60_000;

export interface WorkflowBundle {
  workflow: AgentWorkflow;
  agents?: readonly AgentSpec[];
  tools?: readonly ToolDefinition[];
  input: AgentWorkflowRunInput["input"];
  agentForNode?: (nodeId: string) => string;
}

export interface AttemptDeps {
  db: Db;
  ledger: Pick<Ledger, "write">;
  clock: () => Date;
  dirsFor: (taskId: string, attemptN: number) => string;
  workflowFor: (task: TaskRow) => WorkflowBundle;
  runtimeFactory: () => OmegaRuntime;
  leaseOwner: string;
  task: TaskRow;
  leaseDurationMs?: number;
}

export type AttemptStatus = "succeeded" | "failed" | "interrupted" | "skipped";

export interface AttemptResult {
  status: AttemptStatus;
  attemptId?: string;
  taskState?: string;
  nextNodeIds?: readonly string[];
  reason?: "lease_unavailable" | "graph_changed" | "no_checkpoint";
  error?: string;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function taskStateFromOutput(output: unknown): string {
  if (typeof output === "object" && output !== null && !Array.isArray(output)) {
    const taskState = (output as { taskState?: unknown }).taskState;
    if (typeof taskState === "string" && taskState.length > 0) {
      return taskState;
    }
  }
  return "done";
}

function isGraphChanged(error: unknown): boolean {
  return (
    error instanceof WorkflowGraphChangedError ||
    (error instanceof Error && error.name === "WorkflowGraphChangedError")
  );
}

function releaseTaskLease(db: Db, task: TaskRow, fallbackOwner: string): void {
  const owner = task.lease_owner ?? fallbackOwner;
  if (owner) {
    tasks.releaseLease(db, task.id, owner);
  }
}

function activeAttempt(db: Db, taskId: string): AttemptRow | undefined {
  const open = attempts.listForTask(db, taskId).filter((attempt) => attempt.outcome === null);
  return open.at(-1);
}

function buildRunner(
  deps: AttemptDeps,
  bundle: WorkflowBundle,
  attemptId: string,
  checkpointDir: string,
) {
  const onEvent = composeHandlers(
    createCheckpointHandler({ dir: checkpointDir, db: deps.db, ledger: deps.ledger, attemptId }),
    createStepMirror({
      db: deps.db,
      ledger: deps.ledger,
      attemptId,
      agentForNode: bundle.agentForNode ?? (() => "Omega"),
    }),
  );
  return createWorkflowRunner({
    runtime: deps.runtimeFactory(),
    agents: bundle.agents,
    tools: bundle.tools,
    onEvent,
  });
}

function finishAttemptAndTask(
  deps: AttemptDeps,
  attemptId: string | undefined,
  outcome: "succeeded" | "failed",
  taskState: string,
): void {
  const now = deps.clock().toISOString();
  if (attemptId !== undefined) {
    attempts.finish(deps.db, attemptId, outcome, now);
  }
  tasks.setState(deps.db, deps.task.id, taskState, now);
}

function requeueAttempt(
  deps: AttemptDeps,
  attempt: AttemptRow | undefined,
  reason: "graph_changed" | "no_checkpoint",
): AttemptResult {
  const now = deps.clock().toISOString();
  if (attempt !== undefined) {
    attempts.finish(deps.db, attempt.id, "interrupted", now);
  }
  tasks.setState(deps.db, deps.task.id, "queued", now);
  releaseTaskLease(deps.db, deps.task, deps.leaseOwner);
  deps.ledger.write({
    agent: "Conductor",
    step: "recovery",
    event: "recovery.task_requeued",
    level: "info",
    taskId: deps.task.id,
    attempt: attempt?.n ?? undefined,
    data: { reason },
  });
  return {
    status: "interrupted",
    attemptId: attempt?.id,
    reason,
  };
}

/**
 * Runs one attempt of a task's workflow under the task lease.
 *
 * Acquires the lease first and skips when another live owner holds it. Then
 * creates the next attempt row, marks the task running, runs the workflow with
 * the checkpoint and step-mirror handlers, and records the terminal outcome.
 * The lease is always released.
 */
export async function runAttempt(deps: AttemptDeps): Promise<AttemptResult> {
  const { db, clock, task, leaseOwner } = deps;
  const leaseDurationMs = deps.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  const startedAt = clock();
  const expiresAt = new Date(startedAt.getTime() + leaseDurationMs).toISOString();

  if (!tasks.acquireLease(db, task.id, leaseOwner, expiresAt, startedAt.toISOString())) {
    return { status: "skipped", reason: "lease_unavailable" };
  }

  let attemptId: string | undefined;
  try {
    const n = attempts.countForTask(db, task.id) + 1;
    attemptId = `att_${randomUUID()}`;
    attempts.create(db, {
      id: attemptId,
      taskId: task.id,
      n,
      startedAt: clock().toISOString(),
    });
    tasks.setState(db, task.id, "running", clock().toISOString());

    const bundle = deps.workflowFor(task);
    const checkpointDir = deps.dirsFor(task.id, n);
    const runner = buildRunner(deps, bundle, attemptId, checkpointDir);
    const result = await runner.run(bundle.workflow, { input: bundle.input });

    if (result.status === "succeeded") {
      const taskState = taskStateFromOutput(result.output);
      finishAttemptAndTask(deps, attemptId, "succeeded", taskState);
      return { status: "succeeded", attemptId, taskState };
    }

    finishAttemptAndTask(deps, attemptId, "failed", "failed");
    return { status: "failed", attemptId, taskState: "failed" };
  } catch (error) {
    try {
      finishAttemptAndTask(deps, attemptId, "failed", "failed");
    } catch {
      // Preserve the original failure; the lease release below still runs.
    }
    return { status: "failed", attemptId, taskState: "failed", error: describeError(error) };
  } finally {
    tasks.releaseLease(db, task.id, leaseOwner);
  }
}

/**
 * Resumes the active attempt from its checkpoint, exactly as the S-1 crash
 * spike does: the checkpoint supplies the input and the resume options.
 *
 * A graph mismatch cannot be resumed, so the attempt is closed as
 * `interrupted`, the task returns to `queued`, and recovery logs the requeue.
 */
export async function resumeAttempt(deps: AttemptDeps): Promise<AttemptResult> {
  const { db, task } = deps;
  const attempt = activeAttempt(db, task.id);

  let saved: ReturnType<typeof loadCheckpoint>;
  try {
    saved = attempt === undefined ? undefined : loadCheckpoint(deps.dirsFor(task.id, attempt.n ?? 1));
  } catch {
    saved = undefined;
  }
  if (attempt === undefined || saved === undefined) {
    return requeueAttempt(deps, attempt, "no_checkpoint");
  }

  try {
    const bundle = deps.workflowFor(task);
    const runner = buildRunner(deps, bundle, attempt.id, deps.dirsFor(task.id, attempt.n ?? 1));
    const result = await runner.resume(
      bundle.workflow,
      { input: saved.checkpoint.state.input },
      { checkpoint: saved.checkpoint },
    );

    if (result.status === "succeeded") {
      const taskState = taskStateFromOutput(result.output);
      finishAttemptAndTask(deps, attempt.id, "succeeded", taskState);
      return {
        status: "succeeded",
        attemptId: attempt.id,
        taskState,
        nextNodeIds: saved.checkpoint.nextNodeIds,
      };
    }

    finishAttemptAndTask(deps, attempt.id, "failed", "failed");
    return {
      status: "failed",
      attemptId: attempt.id,
      taskState: "failed",
      nextNodeIds: saved.checkpoint.nextNodeIds,
    };
  } catch (error) {
    if (isGraphChanged(error)) {
      return requeueAttempt(deps, attempt, "graph_changed");
    }
    try {
      finishAttemptAndTask(deps, attempt.id, "failed", "failed");
    } catch {
      // Preserve the original failure; the lease release below still runs.
    }
    return { status: "failed", attemptId: attempt.id, taskState: "failed", error: describeError(error) };
  } finally {
    releaseTaskLease(db, task, deps.leaseOwner);
  }
}