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
import {
  resumeAttempt,
  runAttempt,
  taskStateFromOutput,
  type AttemptDeps,
  type WorkflowBundle,
} from "../../src/conductor/attempt.ts";
import { createRedactor } from "../../src/guards/redact.ts";
import { createOmegaApp } from "../../src/omega/runtime.ts";
import { createLedger } from "../../src/store/ledger.ts";
import type { LedgerEvent } from "../../src/store/ledger.ts";
import { attempts, getTask, insertTaskIfAbsent, tasks } from "../../src/store/repos.ts";
import type { TaskRow } from "../../src/store/repos.ts";
import { createTempDb } from "./store-test-helpers.ts";

const T0 = "2026-01-01T00:00:00.000Z";
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nightops-attempt-"));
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

function seedTask(db: ReturnType<typeof createTempDb>["db"], overrides: Record<string, unknown> = {}): TaskRow {
  insertTaskIfAbsent(db, {
    id: "task-1",
    idemKey: "k1",
    title: "Task",
    state: "queued",
    createdAt: T0,
    ...overrides,
  });
  const task = getTask(db, "task-1");
  if (!task) {
    throw new Error("seeded task missing");
  }
  return task;
}

function workflowWith(): AgentWorkflow {
  return defineWorkflow({
    id: "attempt-test-workflow",
    name: "Attempt test workflow",
    steps: [
      inputStep(),
      toolStep("work", "work", { arguments: {} }),
      outputStep("final", { inputFrom: "nodes.work.content" }),
    ],
  }).workflow;
}

function successBundle(overrides: Partial<WorkflowBundle> = {}): WorkflowBundle {
  const work = tool<Record<string, never>, { ok: boolean }>({
    name: "work",
    description: "Succeed.",
    inputSchema: {},
    execute: () => ({ ok: true }),
  });
  return {
    workflow: workflowWith(),
    agents: [],
    tools: [work],
    input: {},
    agentForNode: () => "Fixer",
    ...overrides,
  };
}

function failingBundle(message: string): WorkflowBundle {
  const work = tool<Record<string, never>, { ok: boolean }>({
    name: "work",
    description: "Fail.",
    inputSchema: {},
    execute: () => {
      throw new Error(message);
    },
  });
  return {
    workflow: workflowWith(),
    agents: [],
    tools: [work],
    input: {},
    agentForNode: () => "Fixer",
  };
}

interface Harness {
  db: ReturnType<typeof createTempDb>["db"];
  deps: AttemptDeps;
  checkpointDir: string;
  ledgerFile: string;
  time: ReturnType<typeof fakeClock>;
}

function harness(
  db: Harness["db"],
  task: TaskRow,
  bundle: WorkflowBundle,
  leaseOwner = "owner-a",
): Harness {
  const root = tempDir();
  const checkpointDir = join(root, "checkpoint");
  const ledgerFile = join(root, "events.jsonl");
  const time = fakeClock();
  const ledger = createLedger({
    file: ledgerFile,
    shiftId: "shift-1",
    redact: createRedactor([]),
    clock: time.clock,
  });
  const deps: AttemptDeps = {
    db,
    ledger,
    clock: time.clock,
    dirsFor: () => checkpointDir,
    workflowFor: () => bundle,
    runtimeFactory: () => createOmegaApp().runtime,
    leaseOwner,
    task,
  };
  return { db, deps, checkpointDir, ledgerFile, time };
}

function ledgerEvents(file: string): LedgerEvent[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as LedgerEvent);
}

function writeCheckpoint(dir: string, overrides: Record<string, unknown> = {}): void {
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
    ...overrides,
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

describe("taskStateFromOutput", () => {
  it("uses output.taskState when present and falls back to done", () => {
    expect(taskStateFromOutput({ taskState: "ready_for_review" })).toBe("ready_for_review");
    expect(taskStateFromOutput({ taskState: "" })).toBe("done");
    expect(taskStateFromOutput({ other: true })).toBe("done");
    expect(taskStateFromOutput([{ taskState: "failed" }])).toBe("done");
    expect(taskStateFromOutput(null)).toBe("done");
  });
});

describe("runAttempt", () => {
  it("skips when the task lease is held by a live owner", async () => {
    const { db } = createTempDb();
    const task = seedTask(db);
    expect(tasks.acquireLease(db, task.id, "other-owner", "2026-01-01T01:00:00.000Z", T0)).toBe(true);
    const { deps } = harness(db, task, successBundle());

    const result = await runAttempt(deps);

    expect(result).toMatchObject({ status: "skipped", reason: "lease_unavailable" });
    expect(attempts.listForTask(db, task.id)).toHaveLength(0);
    expect(getTask(db, task.id)?.lease_owner).toBe("other-owner");
  });

  it("runs the workflow, records the attempt and releases the lease", async () => {
    const { db } = createTempDb();
    const task = seedTask(db);
    const { deps, checkpointDir } = harness(db, task, successBundle());

    const result = await runAttempt(deps);

    expect(result).toMatchObject({ status: "succeeded", taskState: "done" });
    const [attempt] = attempts.listForTask(db, task.id);
    expect(attempt).toMatchObject({ n: 1, outcome: "succeeded" });
    expect(attempt?.started_at).toBe(T0);
    expect(attempt?.ended_at).toBe(T0);
    expect(getTask(db, task.id)).toMatchObject({ state: "done", lease_owner: null });
    expect(readFileSync(join(checkpointDir, "checkpoint.json"), "utf8")).toContain("graphFingerprint");
  });

  it("marks a failed workflow run failed and releases the lease", async () => {
    const { db } = createTempDb();
    const task = seedTask(db);
    const { deps } = harness(db, task, failingBundle("tool exploded"));

    const result = await runAttempt(deps);

    expect(result).toMatchObject({ status: "failed", taskState: "failed" });
    const [attempt] = attempts.listForTask(db, task.id);
    expect(attempt).toMatchObject({ n: 1, outcome: "failed" });
    expect(getTask(db, task.id)).toMatchObject({ state: "failed", lease_owner: null });
  });

  it("marks the attempt failed when setup throws before the run", async () => {
    const { db } = createTempDb();
    const task = seedTask(db);
    const { deps } = harness(db, task, successBundle());
    const broken: AttemptDeps = {
      ...deps,
      workflowFor: () => {
        throw new Error("no workflow");
      },
    };

    const result = await runAttempt(broken);

    expect(result).toMatchObject({ status: "failed", error: "no workflow" });
    const [attempt] = attempts.listForTask(db, task.id);
    expect(attempt?.outcome).toBe("failed");
    expect(getTask(db, task.id)).toMatchObject({ state: "failed", lease_owner: null });
  });
});

describe("resumeAttempt", () => {
  function runningAttempt(db: ReturnType<typeof createTempDb>["db"], task: TaskRow): void {
    tasks.setState(db, task.id, "running", T0);
    attempts.create(db, { id: "attempt-1", taskId: task.id, n: 1, startedAt: T0 });
    expect(tasks.acquireLease(db, task.id, "dead-owner", "2026-01-01T01:00:00.000Z", T0)).toBe(true);
  }

  it("resumes the checkpoint and finishes the attempt", async () => {
    const { db } = createTempDb();
    const task = seedTask(db);
    let shouldFail = true;
    const work = tool<Record<string, never>, { ok: boolean }>({
      name: "work",
      description: "Fail once.",
      inputSchema: {},
      execute: () => {
        if (shouldFail) {
          shouldFail = false;
          throw new Error("first attempt fails");
        }
        return { ok: true };
      },
    });
    const bundle: WorkflowBundle = {
      workflow: workflowWith(),
      agents: [],
      tools: [work],
      input: {},
      agentForNode: () => "Fixer",
    };
    const { deps, checkpointDir } = harness(db, task, bundle);

    const first = await runAttempt(deps);
    expect(first.status).toBe("failed");
    // Simulate a crash: the attempt row is still open when the process dies.
    db.prepare("UPDATE attempts SET outcome = NULL, ended_at = NULL WHERE id = ?").run(
      first.attemptId as string,
    );
    tasks.setState(db, task.id, "running", T0);
    expect(tasks.acquireLease(db, task.id, "dead-owner", "2026-01-01T01:00:00.000Z", T0)).toBe(true);

    const result = await resumeAttempt({ ...deps, task: getTask(db, task.id) as TaskRow });

    expect(result).toMatchObject({ status: "succeeded", taskState: "done" });
    expect(Array.isArray(result.nextNodeIds)).toBe(true);
    expect(attempts.listForTask(db, task.id)[0]?.outcome).toBe("succeeded");
    expect(getTask(db, task.id)).toMatchObject({ state: "done", lease_owner: null });
    expect(checkpointDir).toBeTruthy();
  });

  it("records a failed resumed run", async () => {
    const { db } = createTempDb();
    const task = seedTask(db);
    const bundle = failingBundle("still broken");
    const { deps } = harness(db, task, bundle);

    const first = await runAttempt(deps);
    expect(first.status).toBe("failed");
    db.prepare("UPDATE attempts SET outcome = NULL, ended_at = NULL WHERE id = ?").run(
      first.attemptId as string,
    );
    tasks.setState(db, task.id, "running", T0);

    const result = await resumeAttempt({ ...deps, task: getTask(db, task.id) as TaskRow });

    expect(result).toMatchObject({ status: "failed", taskState: "failed" });
    expect(attempts.listForTask(db, task.id)[0]?.outcome).toBe("failed");
    expect(getTask(db, task.id)?.state).toBe("failed");
  });

  it("requeues and logs graph_changed when the checkpoint graph differs", async () => {
    const { db } = createTempDb();
    const task = seedTask(db);
    runningAttempt(db, task);
    const { deps, checkpointDir, ledgerFile } = harness(db, task, successBundle());
    writeCheckpoint(checkpointDir);

    const result = await resumeAttempt({ ...deps, task: getTask(db, task.id) as TaskRow });

    expect(result).toMatchObject({ status: "interrupted", reason: "graph_changed" });
    expect(attempts.listForTask(db, task.id)[0]?.outcome).toBe("interrupted");
    expect(getTask(db, task.id)).toMatchObject({ state: "queued", lease_owner: null });
    const event = ledgerEvents(ledgerFile).find(
      (entry) => entry.event === "recovery.task_requeued",
    );
    expect(event).toMatchObject({ taskId: task.id, data: { reason: "graph_changed" } });
  });

  it("requeues when the checkpoint is missing", async () => {
    const { db } = createTempDb();
    const task = seedTask(db);
    runningAttempt(db, task);
    const { deps, ledgerFile } = harness(db, task, successBundle());

    const result = await resumeAttempt({ ...deps, task: getTask(db, task.id) as TaskRow });

    expect(result).toMatchObject({ status: "interrupted", reason: "no_checkpoint" });
    expect(attempts.listForTask(db, task.id)[0]?.outcome).toBe("interrupted");
    expect(getTask(db, task.id)?.state).toBe("queued");
    expect(
      ledgerEvents(ledgerFile).find((entry) => entry.event === "recovery.task_requeued"),
    ).toMatchObject({ data: { reason: "no_checkpoint" } });
  });

  it("requeues a running task that has no open attempt", async () => {
    const { db } = createTempDb();
    const task = seedTask(db, { state: "running" });
    const { deps } = harness(db, task, successBundle());

    const result = await resumeAttempt({ ...deps, task: getTask(db, task.id) as TaskRow });

    expect(result).toMatchObject({ status: "interrupted", reason: "no_checkpoint" });
    expect(getTask(db, task.id)?.state).toBe("queued");
  });

  it("marks the attempt failed when resume setup throws", async () => {
    const { db } = createTempDb();
    const task = seedTask(db);
    runningAttempt(db, task);
    const { deps, checkpointDir } = harness(db, task, successBundle());
    writeCheckpoint(checkpointDir);
    const broken: AttemptDeps = {
      ...deps,
      task: getTask(db, task.id) as TaskRow,
      workflowFor: () => {
        throw new Error("workflow unavailable");
      },
    };

    const result = await resumeAttempt(broken);

    expect(result).toMatchObject({ status: "failed", error: "workflow unavailable" });
    expect(attempts.listForTask(db, task.id)[0]?.outcome).toBe("failed");
    expect(getTask(db, task.id)?.state).toBe("failed");
  });
});