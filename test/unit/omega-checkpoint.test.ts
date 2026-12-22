import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent } from "../../src/omega/runtime.ts";
import { createCheckpointHandler, loadCheckpoint } from "../../src/omega/checkpoint.ts";
import { createRedactor } from "../../src/guards/redact.ts";
import type { LedgerEvent } from "../../src/store/ledger.ts";
import { createLedger } from "../../src/store/ledger.ts";
import { createTempDb } from "./store-test-helpers.ts";

const tempDirs: string[] = [];

function tempDir(prefix = "nightops-omega-checkpoint-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCheckpoint(overrides: Partial<AgentWorkflowCheckpoint> = {}): AgentWorkflowCheckpoint {
  return {
    id: "checkpoint_1",
    phase: "after_superstep",
    superstep: 2,
    createdAt: "2026-12-22T18:41:07.512Z",
    completedNodeIds: ["input", "step_a"],
    scheduledNodeIds: ["step_b"],
    matchedEdgeIds: ["edge_1"],
    nextNodeIds: ["step_b"],
    state: { input: { hello: "world" } },
    ...overrides,
  };
}

function checkpointEvent(
  checkpoint: AgentWorkflowCheckpoint,
  workflowRunId = "run_1",
): AgentWorkflowStreamEvent {
  return {
    kind: "workflow.checkpointed",
    timestamp: "2026-12-22T18:41:07.600Z",
    workflowId: "workflow_1",
    workflowRunId,
    traceId: "trace_1",
    superstep: checkpoint.superstep,
    checkpoint,
    nextNodeIds: checkpoint.nextNodeIds,
  };
}

function ledgerLines(file: string): LedgerEvent[] {
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as LedgerEvent);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("createCheckpointHandler", () => {
  it("writes checkpoint.json atomically and loadCheckpoint round-trips it", async () => {
    const dir = join(tempDir(), "attempt");
    const { db } = createTempDb();
    const ledgerFile = join(tempDir(), "events.jsonl");
    const ledger = createLedger({ file: ledgerFile, shiftId: "shift_1", redact: createRedactor([]) });
    const handler = createCheckpointHandler({ dir, db, ledger, attemptId: "attempt_1" });

    await handler(checkpointEvent(makeCheckpoint()));

    const saved = loadCheckpoint(dir);
    expect(saved).toEqual({ workflowRunId: "run_1", checkpoint: makeCheckpoint() });
    expect(existsSync(join(dir, "checkpoint.json.tmp"))).toBe(false);

    const row = db
      .prepare("SELECT * FROM checkpoints WHERE attempt_id = ? AND superstep = ?")
      .get("attempt_1", 2) as
      | {
          attempt_id: string;
          superstep: number;
          next_nodes: string;
          saved_at: string;
          path: string;
        }
      | undefined;
    expect(row).toBeDefined();
    expect(row?.attempt_id).toBe("attempt_1");
    expect(JSON.parse(row?.next_nodes ?? "null")).toEqual(["step_b"]);
    expect(row?.saved_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(row?.path).toBe(join(dir, "checkpoint.json"));

    const events = ledgerLines(ledgerFile);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      agent: "Omega",
      event: "checkpoint.saved",
      level: "info",
      data: { superstep: 2, phase: "after_superstep", nextNodeIds: ["step_b"] },
    });
  });

  it("replaces an earlier checkpoint without leaving a temp file", async () => {
    const dir = join(tempDir(), "attempt");
    const { db } = createTempDb();
    const ledger = createLedger({
      file: join(tempDir(), "events.jsonl"),
      shiftId: "shift_1",
      redact: createRedactor([]),
    });
    const handler = createCheckpointHandler({ dir, db, ledger, attemptId: "attempt_1" });

    await handler(checkpointEvent(makeCheckpoint({ id: "first" }), "run_1"));
    await handler(
      checkpointEvent(
        makeCheckpoint({ id: "second", superstep: 3, nextNodeIds: ["step_c"] }),
        "run_1",
      ),
    );

    expect(loadCheckpoint(dir)?.checkpoint.id).toBe("second");
    expect(existsSync(join(dir, "checkpoint.json.tmp"))).toBe(false);
  });

  it("rejects when the checkpoint file cannot be written", async () => {
    const root = tempDir();
    const blockedDir = join(root, "not-a-directory");
    writeFileSync(blockedDir, "a file, so mkdir must fail");
    const { db } = createTempDb();
    const ledgerFile = join(root, "events.jsonl");
    const ledger = createLedger({ file: ledgerFile, shiftId: "shift_1", redact: createRedactor([]) });
    const handler = createCheckpointHandler({
      dir: blockedDir,
      db,
      ledger,
      attemptId: "attempt_1",
    });

    await expect(handler(checkpointEvent(makeCheckpoint()))).rejects.toThrow();
    expect(ledgerLines(ledgerFile)).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM checkpoints").get()).toMatchObject({ n: 0 });
  });
});

describe("loadCheckpoint", () => {
  it("returns undefined when the checkpoint file does not exist", () => {
    expect(loadCheckpoint(join(tempDir(), "missing"))).toBeUndefined();
  });

  it("throws a clear error when the checkpoint file is corrupt", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "checkpoint.json"), "{not valid json");
    expect(() => loadCheckpoint(dir)).toThrow(/corrupt checkpoint file/i);
  });

  it("throws a clear error when the checkpoint file has the wrong shape", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "checkpoint.json"), JSON.stringify({ hello: "world" }));
    expect(() => loadCheckpoint(dir)).toThrow(/corrupt checkpoint file/i);
  });
});