/**
 * 02-crash: parent/child crash test, modelled on cookbook 39.
 *
 * input -> tool step_a -> tool step_b (hangs when HANG=1) -> tool step_c -> output.
 * The parent spawns this file as a child with HANG=1, waits for step_b's effect, hard-kills the
 * child, then resumes from the last atomically saved checkpoint with HANG unset.
 *
 * Run: node spikes/omega/02-crash.ts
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

const outDir = fileURLToPath(new URL("./out/02/", import.meta.url));
const effectsFile = join(outDir, "effects.jsonl");
const checkpointFile = join(outDir, "checkpoint.json");
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function appendEffect(step: string): void {
  appendFileSync(effectsFile, `${JSON.stringify({ step, pid: process.pid, at: new Date().toISOString() })}\n`);
}

function effectLines(step: string): number {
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

function createTools(dir: string) {
  const stepA = tool<Record<string, never>, { step: string }>({
    name: "step_a",
    description: "Append the step_a effect line.",
    inputSchema: {},
    execute: () => {
      appendEffect("step_a");
      return { step: "a" };
    }
  });
  const stepB = tool<Record<string, never>, { step: string }>({
    name: "step_b",
    description: "Append the step_b effect line, then hang when HANG=1.",
    inputSchema: {},
    execute: async () => {
      appendEffect("step_b");
      if (process.env.HANG === "1") {
        // The interval keeps the child's event loop alive so the parent can observe and kill it.
        await new Promise<void>(() => setInterval(() => {}, 1000));
      }
      return { step: "b" };
    }
  });
  const stepC = tool<Record<string, never>, { step: string }>({
    name: "step_c",
    description: "Append the step_c effect line.",
    inputSchema: {},
    execute: () => {
      appendEffect("step_c");
      return { step: "c" };
    }
  });
  // Keep the directory used by the tools explicit; all three share the same effects file.
  void dir;
  return [stepA, stepB, stepC];
}

function buildWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: "crash-demo",
    name: "Crash demo",
    steps: [
      inputStep(),
      toolStep("step_a", "step_a", { arguments: {} }),
      toolStep("step_b", "step_b", { arguments: {} }),
      toolStep("step_c", "step_c", { arguments: {} }),
      outputStep("final", { inputFrom: "nodes.step_c.content" })
    ]
  }).workflow;
}

function createRunner(dir: string, onEvent?: (event: AgentWorkflowStreamEvent) => void): AgentWorkflowRunner {
  const tools = new ToolRegistry();
  for (const definition of createTools(dir)) tools.register(definition);
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), onEvent });
}

function readCheckpoint(): { workflowRunId: string; checkpoint: AgentWorkflowCheckpoint } {
  return JSON.parse(readFileSync(checkpointFile, "utf8")) as {
    workflowRunId: string;
    checkpoint: AgentWorkflowCheckpoint;
  };
}

async function runChild(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await createRunner(dir, saveCheckpoint).run(buildWorkflow(), { input: {} });
}

async function main(): Promise<void> {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--child", outDir], {
    env: { ...process.env, HANG: "1" },
    stdio: "ignore"
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  const started = Date.now();
  while (effectLines("step_b") === 0) {
    if (child.exitCode !== null) throw new Error(`child exited before step_b ran (code ${child.exitCode})`);
    if (Date.now() - started > 30_000) throw new Error("timed out waiting for step_b to write its effect");
    await delay(25);
  }
  child.kill();
  const exit = await exited;

  const saved = readCheckpoint();
  const { checkpoint } = saved;
  console.log(`process.platform: ${process.platform}`);
  console.log(`child killed: code=${exit.code} signal=${exit.signal}`);
  console.log(`checkpoint nextNodeIds at kill: ${JSON.stringify(checkpoint.nextNodeIds)}`);
  console.log(`checkpoint completedNodeIds at kill: ${JSON.stringify(checkpoint.completedNodeIds)}`);

  delete process.env.HANG;
  const resumed = await createRunner(outDir).resume(
    buildWorkflow(),
    { input: checkpoint.state.input },
    { checkpoint }
  );

  const counts = {
    step_a: effectLines("step_a"),
    step_b: effectLines("step_b"),
    step_c: effectLines("step_c")
  };
  console.log(`effects line counts: ${JSON.stringify(counts)}`);
  console.log(`resumed run status: ${resumed.status}`);

  const failures: string[] = [];
  if (!checkpoint.nextNodeIds.includes("step_b")) failures.push("checkpoint did not point at step_b");
  if (!checkpoint.completedNodeIds.includes("step_a")) failures.push("step_a was not completed at the kill");
  if (checkpoint.completedNodeIds.includes("step_b")) failures.push("step_b was recorded complete at the kill");
  if (counts.step_a !== 1 || counts.step_b !== 2 || counts.step_c !== 1) {
    failures.push(`expected step_a=1 step_b=2 step_c=1, got ${JSON.stringify(counts)}`);
  }
  if (resumed.status !== "succeeded") failures.push(`resumed status was ${resumed.status}`);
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