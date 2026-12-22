/**
 * 05-graph-mismatch: a checkpoint written under graph v1 is resumed under a changed
 * graph (v1 plus one inserted tool step). The runner must refuse with
 * WorkflowGraphChangedError; resuming under the unchanged graph must succeed.
 *
 * Run: node spikes/omega/05-graph-mismatch.ts
 * Needs: no model and no network.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent
} from "@future-agi/omega-core";

const outDir = fileURLToPath(new URL("./out/05/", import.meta.url));
const effectsFile = join(outDir, "effects.jsonl");
const checkpointFile = join(outDir, "checkpoint.json");
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const EXPECTED_CHANGED_MESSAGE =
  "The workflow graph changed since this checkpoint was written. Resume with allowGraphChange: true to run it under the new graph.";

function appendEffect(step: string): void {
  appendFileSync(effectsFile, `${JSON.stringify({ step, pid: process.pid, at: new Date().toISOString() })}\n`);
}

function effectCount(step: string): number {
  if (!existsSync(effectsFile)) return 0;
  return readFileSync(effectsFile, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      try {
        return JSON.parse(line) as { step: string };
      } catch {
        return undefined; // a concurrently appended line can be observed mid-write
      }
    })
    .filter((entry) => entry?.step === step).length;
}

function saveCheckpoint(event: AgentWorkflowStreamEvent): void {
  if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
  const tmp = `${checkpointFile}.tmp`;
  writeFileSync(tmp, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }, null, 2));
  renameSync(tmp, checkpointFile);
}

function createTools() {
  const make = (name: string, step: string) =>
    tool<Record<string, never>, { step: string }>({
      name,
      description: `Append the ${step} effect line.`,
      inputSchema: {},
      execute: () => {
        appendEffect(step);
        return { step };
      }
    });
  const stepB = tool<Record<string, never>, { step: string }>({
    name: "v1_step_b",
    description: "Append the step_b effect line, then hang when HANG=1.",
    inputSchema: {},
    execute: async () => {
      appendEffect("step_b");
      if (process.env.HANG === "1") {
        await new Promise<void>(() => setInterval(() => {}, 1000));
      }
      return { step: "b" };
    }
  });
  return [make("v1_step_a", "step_a"), stepB, make("v1_step_c", "step_c"), make("v1_extra", "extra")];
}

function buildV1(): AgentWorkflow {
  return defineWorkflow({
    id: "graph-mismatch-demo",
    name: "Graph mismatch demo",
    steps: [
      inputStep(),
      toolStep("step_a", "v1_step_a", { arguments: {} }),
      toolStep("step_b", "v1_step_b", { arguments: {} }),
      toolStep("step_c", "v1_step_c", { arguments: {} }),
      outputStep("final", { inputFrom: "nodes.step_c.content" })
    ]
  }).workflow;
}

function buildV2WithExtraStep(): AgentWorkflow {
  return defineWorkflow({
    id: "graph-mismatch-demo",
    name: "Graph mismatch demo",
    steps: [
      inputStep(),
      toolStep("step_a", "v1_step_a", { arguments: {} }),
      toolStep("step_b", "v1_step_b", { arguments: {} }),
      toolStep("extra", "v1_extra", { arguments: {} }),
      toolStep("step_c", "v1_step_c", { arguments: {} }),
      outputStep("final", { inputFrom: "nodes.step_c.content" })
    ]
  }).workflow;
}

function createRunner(onEvent?: (event: AgentWorkflowStreamEvent) => void): AgentWorkflowRunner {
  const tools = new ToolRegistry();
  for (const definition of createTools()) tools.register(definition);
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), onEvent });
}

function readCheckpoint(): AgentWorkflowCheckpoint {
  return (JSON.parse(readFileSync(checkpointFile, "utf8")) as { checkpoint: AgentWorkflowCheckpoint }).checkpoint;
}

async function runChild(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await createRunner(saveCheckpoint).run(buildV1(), { input: {} });
}

async function main(): Promise<void> {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--child", outDir], {
    env: { ...process.env, HANG: "1" },
    stdio: "ignore"
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const started = Date.now();
  while (effectCount("step_b") === 0) {
    if (child.exitCode !== null) throw new Error(`child exited before step_b ran (code ${child.exitCode})`);
    if (Date.now() - started > 30_000) throw new Error("timed out waiting for step_b to write its effect");
    await delay(25);
  }
  child.kill();
  await exited;

  const checkpoint = readCheckpoint();
  console.log(`checkpoint nextNodeIds at kill: ${JSON.stringify(checkpoint.nextNodeIds)}`);
  console.log(`checkpoint completedNodeIds at kill: ${JSON.stringify(checkpoint.completedNodeIds)}`);

  delete process.env.HANG;
  const runner = createRunner();
  let changedError: Error | undefined;
  try {
    await runner.resume(buildV2WithExtraStep(), { input: checkpoint.state.input }, { checkpoint });
  } catch (error) {
    changedError = error instanceof Error ? error : new Error(String(error));
  }
  console.log(`changed graph error name: ${changedError?.name ?? "<no error thrown>"}`);
  console.log(`changed graph error message: ${changedError?.message ?? "<no error thrown>"}`);

  const resumed = await runner.resume(buildV1(), { input: checkpoint.state.input }, { checkpoint });
  console.log(`same graph resumed status: ${resumed.status}`);

  const failures: string[] = [];
  if (!checkpoint.nextNodeIds.includes("step_b")) failures.push("checkpoint did not point at step_b");
  if (changedError === undefined) failures.push("resume with a changed graph did not throw");
  if (changedError !== undefined && changedError.name !== "WorkflowGraphChangedError") {
    failures.push(`unexpected error name: ${changedError.name}`);
  }
  if (changedError !== undefined && changedError.message !== EXPECTED_CHANGED_MESSAGE) {
    failures.push(`unexpected error message: ${changedError.message}`);
  }
  if (resumed.status !== "succeeded") failures.push(`same-graph resume status was ${resumed.status}`);
  if (failures.length > 0) throw new Error(failures.join("; "));
}

if (process.argv[2] === "--child") {
  await runChild(process.argv[3] ?? outDir);
} else {
  try {
    await main();
    console.log("RESULT: PASS");
  } catch (error) {
    console.error(error);
    console.log(`RESULT: FAIL ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}