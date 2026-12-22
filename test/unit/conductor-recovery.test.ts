import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
} from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { runAttempt, type AttemptDeps, type WorkflowBundle } from "../../src/conductor/attempt.ts";
import { recover, type RecoveryDeps } from "../../src/conductor/recovery.ts";
import type { LockRecord } from "../../src/conductor/lease.ts";
import { createRedactor } from "../../src/guards/redact.ts";
import { createOmegaApp } from "../../src/omega/runtime.ts";
import { createLedger } from "../../src/store/ledger.ts";
import type { LedgerEvent } from "../../src/store/ledger.ts";
import {
  attempts,
  getTask,
  insertTaskIfAbsent,
  processes,
  tasks,
} from "../../src/store/repos.ts";
import type { TaskRow } from "../../src/store/repos.ts";
import { createTempDb } from "./store-test-helpers.ts";

const T0 = "2026-01-01T00:00:00.000Z";
const FUTURE = "2026-01-01T01:00:00.000Z";
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nightops-recovery-"));
  tempDirs.push(dir);
  return dir;
}

function fakeClock(start = T0) {
  let current = Date.parse(start);
  return {
    clock: () => new Date(current),
    advance(ms: number) {
      current += ms;
    },
  };
}

function successBundle(): WorkflowBundle {
  const work = tool<Record<string, never>, { ok: boolean }>({
    name: "work",
    description: "Succeed.",
    inputSchema: {},
    execute: () => ({ ok: true }),
  });
  const workflow: AgentWorkflow = defineWorkflow({
    id: "recovery-test-workflow",
    name: "Recovery test workflow",
    steps: [
      inputStep(),
      toolStep("work", "work", { arguments: {} }),
      outputStep("final", { inputFrom: "nodes.work.content" }),
    ],
  }).workflow;
  return {
    workflow,
    agents: [],
    tools: [work],
    input: {},
    agentForNode: () => "Fixer",
  };
}

interface Harness {
  db: ReturnType<typeof createTempDb>["db"];
  deps: RecoveryDeps;
  ledgerFile: string;
  time: ReturnType<typeof fakeClock>;
  root: string;
}

function harness(overrides: Partial<RecoveryDeps> = {}): Harness {
  const { db } = createTempDb();
  const root = tempDir();
  const ledgerFile = join(root, "events.jsonl");
  const time = fakeClock();
  const ledger = createLedger({
    file: ledgerFile,
    shiftId: "shift-1",
    redact: createRedactor([]),
    clock: time.clock,
  });
  const deps: RecoveryDeps = {
    db,
    ledger,
    clock: time.clock,
    dirsFor: (taskId, attemptN) => join(root, "tasks", taskId, String(attemptN)),
    workflowFor: () => successBundle(),
    runtimeFactory: () => createOmegaApp().runtime,
    leaseOwner: "recovery-owner",
    ...overrides,
  };
  return { db, deps, ledgerFile, time, root };
}

function ledgerEvents(file: string): LedgerEvent[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as LedgerEvent);
}

function seedRunningTask(
  db: ReturnType<typeof createTempDb>["db"],
  overrides: { leaseOwner?: string | null; leaseExpiresAt?: string | null } = {},
): TaskRow {
  insertTaskIfAbsent(db, {
    id: "task-1",
    idemKey: "k1",
    title: "Task",
    state: "running",
    leaseOwner: overrides.leaseOwner ?? null,
    leaseExpiresAt: overrides.leaseExpiresAt ?? null,
    createdAt: T0,
  });
  const task = getTask(db, "task-1");
  if (!task) {
    throw new Error("seeded task missing");
  }
  return task;
}

function seedProcess(
  db: ReturnType<typeof createTempDb>["db"],
  overrides: { id?: string; pid?: number; heartbeat?: string } = {},
): void {
  processes.insert(db, {
    id: overrides.id ?? "proc-1",
    shiftId: "shift-1",
    pid: overrides.pid ?? 100,
    startedAt: T0,
    lastHeartbeatAt: overrides.heartbeat ?? T0,
    status: "running",
  });
}

function writeCheckpoint(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const checkpoint = {
    id: "cp_1",
    phase: "after_superstep",
    superstep: 1,
    createdAt: T0,
    completedNodeIds: ["input"],
    scheduledNodeIds: ["work"],
    matchedEdgeIds: [],
    nextNodeIds: ["work"],
    state: { input: {} },
  };
  writeFileSync(
    join(dir, "checkpoint.json"),
    `${JSON.stringify({ workflowRunId: "run_1", checkpoint }, null, 2)}\n`,
    "utf8",
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("recover", () => {
  it("logs only a debug clean_start when nothing was interrupted", async () => {
    const { deps, ledgerFile } = harness({ pidIsAlive: () => true });

    const summary = await recover(deps);

    expect(summary).toMatchObject({ resumed: 0, requeued: 0, interrupted: false });
    const events = ledgerEvents(ledgerFile);
    expect(events.map((event) => event.event)).toEqual(["recovery.clean_start"]);
    expect(events[0]?.level).toBe("debug");
  });

  it("marks a running process crashed when its pid is dead", async () => {
    const { db, deps, ledgerFile } = harness({ pidIsAlive: () => false });
    seedProcess(db, { pid: 100 });

    const summary = await recover(deps);

    expect(summary).toMatchObject({ crashedProcesses: 1, interrupted: true });
    const row = db.prepare("SELECT status, exit_reason FROM processes WHERE id = 'proc-1'").get();
    expect(row).toEqual({ status: "crashed", exit_reason: "pid_dead" });
    const events = ledgerEvents(ledgerFile);
    expect(events.map((event) => event.event)).toEqual([
      "recovery.started",
      "recovery.completed",
    ]);
    expect(events[0]).toMatchObject({
      data: { cause: "pid_dead", previousPid: 100, lastHeartbeat: T0 },
    });
    expect(events[1]?.data).toMatchObject({ resumed: 0, requeued: 0, durationMs: 0 });
  });

  it("marks a live process crashed when its heartbeat is stale", async () => {
    const { db, deps, ledgerFile, time } = harness({ pidIsAlive: () => true });
    seedProcess(db, { pid: 100, heartbeat: T0 });
    time.advance(4 * 60_000);

    const summary = await recover(deps);

    expect(summary.crashedProcesses).toBe(1);
    expect(
      db.prepare("SELECT status, exit_reason FROM processes WHERE id = 'proc-1'").get(),
    ).toEqual({ status: "crashed", exit_reason: "heartbeat_stale" });
    expect(ledgerEvents(ledgerFile)[0]).toMatchObject({
      event: "recovery.started",
      data: { cause: "heartbeat_stale", previousPid: 100, lastHeartbeat: T0 },
    });
  });

  it("leaves a live process with a fresh heartbeat alone", async () => {
    const { db, deps, ledgerFile } = harness({ pidIsAlive: () => true });
    seedProcess(db, { pid: 100 });

    const summary = await recover(deps);

    expect(summary.interrupted).toBe(false);
    expect(db.prepare("SELECT status FROM processes WHERE id = 'proc-1'").get()).toEqual({
      status: "running",
    });
    expect(ledgerEvents(ledgerFile).map((event) => event.event)).toEqual([
      "recovery.clean_start",
    ]);
  });

  it("uses the previous lock when no process row represents it", async () => {
    const previousLock: LockRecord = {
      id: "lock-1",
      pid: 55,
      startedAt: T0,
      heartbeatAt: T0,
    };
    const { deps, ledgerFile } = harness({ previousLock, pidIsAlive: () => false });

    const summary = await recover(deps);

    expect(summary.interrupted).toBe(true);
    const events = ledgerEvents(ledgerFile);
    expect(events.map((event) => event.event)).toEqual([
      "recovery.started",
      "recovery.completed",
    ]);
    expect(events[0]?.data).toMatchObject({ cause: "pid_dead", previousPid: 55 });
  });

  it("does not double-log when the previous lock matches a crashed process row", async () => {
    const previousLock: LockRecord = {
      id: "lock-1",
      pid: 100,
      startedAt: T0,
      heartbeatAt: T0,
    };
    const { db, deps, ledgerFile } = harness({ previousLock, pidIsAlive: () => false });
    seedProcess(db, { pid: 100 });

    await recover(deps);

    const started = ledgerEvents(ledgerFile).filter(
      (event) => event.event === "recovery.started",
    );
    expect(started).toHaveLength(1);
  });

  it("kills an orphan child only when it is still alive, then requeues without a checkpoint", async () => {
    const killCalls: number[] = [];
    const { db, deps, ledgerFile } = harness({
      pidIsAlive: (pid) => pid === 4242,
      killProcess: (pid) => killCalls.push(pid),
    });
    const task = seedRunningTask(db, { leaseOwner: "dead-proc", leaseExpiresAt: FUTURE });
    attempts.create(db, {
      id: "attempt-1",
      taskId: task.id,
      n: 1,
      startedAt: T0,
      tirionPid: 4242,
    });
    const cleaned: string[] = [];
    deps.cleanupWorkspace = async (entry) => {
      cleaned.push(entry.id);
    };

    const summary = await recover(deps);

    expect(killCalls).toEqual([4242]);
    expect(cleaned).toEqual([task.id]);
    expect(summary).toMatchObject({ resumed: 0, requeued: 1, interrupted: true });
    expect(attempts.listForTask(db, task.id)[0]?.outcome).toBe("interrupted");
    expect(getTask(db, task.id)).toMatchObject({ state: "queued", lease_owner: null });
    const events = ledgerEvents(ledgerFile);
    expect(events.map((event) => event.event)).toEqual([
      "recovery.task_requeued",
      "recovery.completed",
    ]);
    expect(events[0]).toMatchObject({
      taskId: task.id,
      data: { reason: "no_checkpoint" },
    });
  });

  it("does not kill an orphan child that is already dead", async () => {
    const killCalls: number[] = [];
    const { db, deps } = harness({
      pidIsAlive: () => false,
      killProcess: (pid) => killCalls.push(pid),
    });
    const task = seedRunningTask(db, { leaseOwner: "dead-proc", leaseExpiresAt: FUTURE });
    attempts.create(db, {
      id: "attempt-1",
      taskId: task.id,
      n: 1,
      startedAt: T0,
      tirionPid: 4242,
    });

    await recover(deps);

    expect(killCalls).toEqual([]);
  });

  it("resumes a running task whose lease owner is gone", async () => {
    const { db, deps, ledgerFile, root, time } = harness({ pidIsAlive: () => false });
    const bundle = successBundle();
    const dirsFor = (taskId: string, attemptN: number) =>
      join(root, "tasks", taskId, String(attemptN));
    const task = seedRunningTask(db);
    const ledger = createLedger({
      file: join(root, "attempt-events.jsonl"),
      shiftId: "shift-1",
      redact: createRedactor([]),
      clock: time.clock,
    });
    const attemptDeps: AttemptDeps = {
      db,
      ledger,
      clock: time.clock,
      dirsFor,
      workflowFor: () => bundle,
      runtimeFactory: () => createOmegaApp().runtime,
      leaseOwner: "runner",
      task,
    };
    const first = await runAttempt(attemptDeps);
    expect(first.status).toBe("succeeded");
    db.prepare("UPDATE attempts SET outcome = NULL, ended_at = NULL WHERE id = ?").run(
      first.attemptId as string,
    );
    tasks.setState(db, task.id, "running", T0);
    expect(tasks.acquireLease(db, task.id, "dead-proc", FUTURE, T0)).toBe(true);

    const summary = await recover({ ...deps, dirsFor, workflowFor: () => bundle });

    expect(summary).toMatchObject({ resumed: 1, requeued: 0, interrupted: true });
    expect(getTask(db, task.id)?.state).toBe("done");
    const events = ledgerEvents(ledgerFile);
    const resumedIndex = events.findIndex((event) => event.event === "recovery.task_resumed");
    const completedIndex = events.findIndex((event) => event.event === "recovery.completed");
    expect(resumedIndex).toBeGreaterThanOrEqual(0);
    expect(completedIndex).toBeGreaterThan(resumedIndex);
    expect(events[resumedIndex]?.data).toMatchObject({ nextNodeIds: expect.any(Array) });
  });

  it("requeues a graph-changed checkpoint as interrupted", async () => {
    const { db, deps, ledgerFile } = harness({ pidIsAlive: () => false });
    const task = seedRunningTask(db, { leaseOwner: "dead-proc", leaseExpiresAt: FUTURE });
    attempts.create(db, { id: "attempt-1", taskId: task.id, n: 1, startedAt: T0 });
    writeCheckpoint(join(deps.dirsFor(task.id, 1)));

    const summary = await recover(deps);

    expect(summary).toMatchObject({ resumed: 0, requeued: 1, interrupted: true });
    expect(attempts.listForTask(db, task.id)[0]?.outcome).toBe("interrupted");
    expect(getTask(db, task.id)).toMatchObject({ state: "queued", lease_owner: null });
    const events = ledgerEvents(ledgerFile);
    expect(events.map((event) => event.event)).toEqual([
      "recovery.task_requeued",
      "recovery.completed",
    ]);
    expect(events[0]).toMatchObject({ data: { reason: "graph_changed" } });
  });

  it("skips a running task whose lease owner is alive and unexpired", async () => {
    const { db, deps, ledgerFile } = harness({ pidIsAlive: () => true });
    seedProcess(db, { id: "proc-1", pid: 100 });
    const task = seedRunningTask(db, { leaseOwner: "proc-1", leaseExpiresAt: FUTURE });
    attempts.create(db, { id: "attempt-1", taskId: task.id, n: 1, startedAt: T0 });

    const summary = await recover(deps);

    expect(summary.interrupted).toBe(false);
    expect(getTask(db, task.id)?.state).toBe("running");
    expect(ledgerEvents(ledgerFile).map((event) => event.event)).toEqual([
      "recovery.clean_start",
    ]);
  });
});