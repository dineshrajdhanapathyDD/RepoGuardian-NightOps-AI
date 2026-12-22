import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
import { createCheckpointHandler, loadCheckpoint } from "../../src/omega/checkpoint.ts";
import { composeHandlers, createStepMirror } from "../../src/omega/events.ts";
import { createOmegaApp, createWorkflowRunner } from "../../src/omega/runtime.ts";
import { createRedactor } from "../../src/guards/redact.ts";
import type { LedgerEvent } from "../../src/store/ledger.ts";
import { createLedger } from "../../src/store/ledger.ts";
import type { CheckpointRow, StepRow } from "../../src/store/repos.ts";
import { createTempDb } from "./store-test-helpers.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nightops-omega-runtime-"));
  tempDirs.push(dir);
  return dir;
}

function ledgerLines(file: string): LedgerEvent[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as LedgerEvent);
}

function buildWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: "omega-runtime-test",
    name: "Omega runtime test",
    steps: [
      inputStep(),
      toolStep("step_a", "step_a", { arguments: {} }),
      toolStep("step_b", "step_b", { arguments: {} }),
      toolStep("step_c", "step_c", { arguments: {} }),
      outputStep("final", { inputFrom: "nodes.step_c.content" }),
    ],
  }).workflow;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("omega runtime integration", () => {
  it("runs a real model-less workflow, mirrors it, and resumes without re-running completed steps", async () => {
    const dir = tempDir();
    const checkpointDir = join(dir, "checkpoint");
    const ledgerFile = join(dir, "events.jsonl");
    const { db } = createTempDb();
    const ledger = createLedger({ file: ledgerFile, shiftId: "shift_1", redact: createRedactor([]) });
    const attemptId = "attempt_1";

    const counts = { step_a: 0, step_b: 0, step_c: 0 };
    let failStepB = true;
    const tools = [
      tool<Record<string, never>, { step: string }>({
        name: "step_a",
        description: "Record step_a.",
        inputSchema: {},
        execute: () => {
          counts.step_a += 1;
          return { step: "a" };
        },
      }),
      tool<Record<string, never>, { step: string }>({
        name: "step_b",
        description: "Fail once, then record step_b.",
        inputSchema: {},
        execute: () => {
          counts.step_b += 1;
          if (failStepB) {
            failStepB = false;
            throw new Error("first step_b attempt fails");
          }
          return { step: "b" };
        },
      }),
      tool<Record<string, never>, { step: string }>({
        name: "step_c",
        description: "Record step_c.",
        inputSchema: {},
        execute: () => {
          counts.step_c += 1;
          return { step: "c" };
        },
      }),
    ];

    const onEvent = composeHandlers(
      createCheckpointHandler({ dir: checkpointDir, db, ledger, attemptId }),
      createStepMirror({
        db,
        ledger,
        attemptId,
        agentForNode: (nodeId) => (nodeId === "step_b" ? "Fixer" : "Scout"),
      }),
    );

    const app = createOmegaApp();
    const runner = createWorkflowRunner({ runtime: app.runtime, tools, onEvent });
    const workflow = buildWorkflow();

    const first = await runner.run(workflow, { input: {} });
    expect(first.status).toBe("failed");
    expect(counts).toEqual({ step_a: 1, step_b: 1, step_c: 0 });

    const checkpointRows = db
      .prepare("SELECT * FROM checkpoints WHERE attempt_id = ? ORDER BY superstep")
      .all(attemptId) as unknown as CheckpointRow[];
    expect(checkpointRows.length).toBeGreaterThanOrEqual(3);
    expect(checkpointRows.map((row) => row.superstep)).toContain(0);
    expect(checkpointRows.every((row) => row.path === join(checkpointDir, "checkpoint.json"))).toBe(
      true,
    );

    const firstSteps = db
      .prepare("SELECT * FROM steps WHERE attempt_id = ?")
      .all(attemptId) as unknown as StepRow[];
    expect(firstSteps.find((row) => row.node_id === "step_a")?.status).toBe("succeeded");
    expect(firstSteps.find((row) => row.node_id === "step_b")?.status).toBe("failed");
    expect(firstSteps.find((row) => row.node_id === "step_c")).toBeUndefined();

    const firstLedger = ledgerLines(ledgerFile);
    expect(firstLedger.some((event) => event.event === "checkpoint.saved")).toBe(true);
    expect(
      firstLedger.some((event) => event.event === "step.finished" && event.step === "step_a"),
    ).toBe(true);
    expect(
      firstLedger.some(
        (event) =>
          event.event === "step.failed" && event.step === "step_b" && event.agent === "Fixer",
      ),
    ).toBe(true);

    const saved = loadCheckpoint(checkpointDir);
    expect(saved).toBeDefined();
    expect(saved?.checkpoint.phase).toBe("failed");
    expect(saved?.checkpoint.completedNodeIds).toEqual(
      expect.arrayContaining(["input", "step_a"]),
    );
    expect(saved?.checkpoint.completedNodeIds).not.toContain("step_b");

    // A fresh runner (and runtime) resumes from the saved checkpoint.
    const resumedRunner = createWorkflowRunner({
      runtime: createOmegaApp().runtime,
      tools,
      onEvent,
    });
    const resumed = await resumedRunner.resume(
      workflow,
      { input: saved?.checkpoint.state.input ?? null },
      { checkpoint: saved!.checkpoint },
    );

    expect(resumed.status).toBe("succeeded");
    // step_a completed before the failure and must not run again; the failed
    // step_b runs once more, then step_c runs for the first time.
    expect(counts).toEqual({ step_a: 1, step_b: 2, step_c: 1 });

    const finalSteps = db
      .prepare("SELECT * FROM steps WHERE attempt_id = ?")
      .all(attemptId) as unknown as StepRow[];
    expect(finalSteps.find((row) => row.node_id === "step_b")?.status).toBe("succeeded");
    expect(finalSteps.find((row) => row.node_id === "step_c")?.status).toBe("succeeded");
  });
});