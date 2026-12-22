import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentWorkflowStepResult, AgentWorkflowStreamEvent } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { composeHandlers, createStepMirror } from "../../src/omega/events.ts";
import { createRedactor } from "../../src/guards/redact.ts";
import type { LedgerEvent } from "../../src/store/ledger.ts";
import { createLedger } from "../../src/store/ledger.ts";
import type { StepRow } from "../../src/store/repos.ts";
import { createTempDb } from "./store-test-helpers.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nightops-omega-events-"));
  tempDirs.push(dir);
  return dir;
}

function ledgerLines(file: string): LedgerEvent[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as LedgerEvent);
}

function baseEvent(kind: AgentWorkflowStreamEvent["kind"]): AgentWorkflowStreamEvent {
  return {
    kind,
    timestamp: "2026-12-22T18:41:07.512Z",
    workflowId: "workflow_1",
    workflowRunId: "run_1",
    traceId: "trace_1",
    nodeId: "step_a",
    nodeKind: "tool",
    superstep: 1,
  };
}

function stepResult(overrides: Partial<AgentWorkflowStepResult> = {}): AgentWorkflowStepResult {
  return {
    nodeId: "step_a",
    kind: "tool",
    status: "succeeded",
    superstep: 1,
    startedAt: "2026-12-22T18:41:07.100Z",
    endedAt: "2026-12-22T18:41:07.600Z",
    input: {},
    output: { text: "hello" },
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("createStepMirror", () => {
  it("mirrors started, finished and failed step events into steps and the ledger", async () => {
    const { db } = createTempDb();
    const ledgerFile = join(tempDir(), "events.jsonl");
    const ledger = createLedger({ file: ledgerFile, shiftId: "shift_1", redact: createRedactor([]) });
    const mirror = createStepMirror({
      db,
      ledger,
      attemptId: "attempt_1",
      agentForNode: (nodeId) => `Agent(${nodeId})`,
    });

    await mirror(baseEvent("workflow.step.started"));
    await mirror({
      ...baseEvent("workflow.step.finished"),
      step: stepResult(),
      output: { text: "hello" },
    });
    await mirror({
      ...baseEvent("workflow.step.failed"),
      nodeId: "step_b",
      step: stepResult({
        nodeId: "step_b",
        status: "failed",
        startedAt: "2026-12-22T18:41:08.100Z",
        endedAt: "2026-12-22T18:41:08.900Z",
        output: undefined,
        error: "boom",
      }),
      error: "boom",
    });

    const rows = db.prepare("SELECT * FROM steps WHERE attempt_id = ? ORDER BY node_id").all(
      "attempt_1",
    ) as unknown as StepRow[];
    expect(rows).toHaveLength(2);

    const finished = rows.find((row) => row.node_id === "step_a");
    expect(finished).toMatchObject({
      node_id: "step_a",
      status: "succeeded",
      started_at: "2026-12-22T18:41:07.100Z",
      ended_at: "2026-12-22T18:41:07.600Z",
      duration_ms: 500,
      result_json: JSON.stringify({ text: "hello" }),
    });

    const failed = rows.find((row) => row.node_id === "step_b");
    expect(failed).toMatchObject({
      node_id: "step_b",
      status: "failed",
      started_at: "2026-12-22T18:41:08.100Z",
      ended_at: "2026-12-22T18:41:08.900Z",
      duration_ms: 800,
      result_json: JSON.stringify({ error: "boom" }),
    });

    const events = ledgerLines(ledgerFile);
    expect(events.map((event) => event.event)).toEqual([
      "step.started",
      "step.finished",
      "step.failed",
    ]);
    expect(events[0]).toMatchObject({ step: "step_a", agent: "Agent(step_a)", level: "info" });
    expect(events[1]).toMatchObject({
      step: "step_a",
      agent: "Agent(step_a)",
      level: "info",
      durationMs: 500,
    });
    expect(events[2]).toMatchObject({
      step: "step_b",
      agent: "Agent(step_b)",
      level: "error",
      durationMs: 800,
      data: { error: "boom" },
    });
  });

  it("catches mirror errors and logs them at warn without failing the run", async () => {
    const { db } = createTempDb();
    const ledgerFile = join(tempDir(), "events.jsonl");
    const ledger = createLedger({ file: ledgerFile, shiftId: "shift_1", redact: createRedactor([]) });
    const mirror = createStepMirror({
      db,
      ledger,
      attemptId: "attempt_1",
      agentForNode: () => {
        throw new Error("no agent for node");
      },
    });

    await expect(mirror(baseEvent("workflow.step.started"))).resolves.toBeUndefined();

    const events = ledgerLines(ledgerFile);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: "step.mirror.failed",
      level: "warn",
      data: { source: "workflow.step.started", nodeId: "step_a", error: "no agent for node" },
    });
  });
});

describe("composeHandlers", () => {
  it("awaits handlers in order", async () => {
    const calls: string[] = [];
    const handler = composeHandlers(
      async (event) => {
        await Promise.resolve();
        calls.push(`first:${event.kind}`);
      },
      (event) => {
        calls.push(`second:${event.kind}`);
      },
    );

    await handler(baseEvent("workflow.started"));

    expect(calls).toEqual(["first:workflow.started", "second:workflow.started"]);
  });

  it("lets a handler failure stop the chain and propagate", async () => {
    let reached = false;
    const handler = composeHandlers(
      () => {
        throw new Error("checkpoint write failed");
      },
      () => {
        reached = true;
      },
    );

    await expect(handler(baseEvent("workflow.checkpointed"))).rejects.toThrow(
      "checkpoint write failed",
    );
    expect(reached).toBe(false);
  });
});