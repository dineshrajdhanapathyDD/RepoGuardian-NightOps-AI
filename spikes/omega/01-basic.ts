/**
 * 01-basic: input -> pure tool -> agent -> output.
 *
 * Proves: createProviderFromModel, tool(), toolStep(), agentStep(), defineWorkflow,
 * AgentWorkflowRunner (run + onEvent) and the workflow.checkpointed event shape.
 *
 * Run: node spikes/omega/01-basic.ts
 * Needs: NIGHT_MODEL (a "vendor:model" spec, e.g. "openai:gpt-4o-mini"), plus that
 * vendor's credentials. For bedrock, also AWS_REGION.
 */
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentSpec,
  type AgentWorkflowStreamEvent
} from "@future-agi/omega-core";

const outDir = fileURLToPath(new URL("./out/01/", import.meta.url));
const checkpointFile = join(outDir, "checkpoint.json");
const eventsFile = join(outDir, "events.jsonl");

function saveCheckpoint(event: AgentWorkflowStreamEvent): void {
  if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
  // Atomic: a kill between the write and the rename leaves the previous checkpoint intact.
  const tmp = `${checkpointFile}.tmp`;
  writeFileSync(tmp, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }, null, 2));
  renameSync(tmp, checkpointFile);
}

function recordEvent(event: AgentWorkflowStreamEvent): void {
  appendFileSync(eventsFile, `${JSON.stringify({ timestamp: new Date().toISOString(), kind: event.kind, event })}\n`);
}

async function main(): Promise<void> {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const modelSpec = process.env.NIGHT_MODEL;
  if (modelSpec === undefined || modelSpec === "") {
    throw new Error("NIGHT_MODEL is not set (expected a createProviderFromModel spec such as 'openai:gpt-4o-mini')");
  }

  const provider = createProviderFromModel(modelSpec);

  const uppercase = tool<{ text: string }, { text: string }>({
    name: "uppercase",
    description: "Return the input text in upper case.",
    inputSchema: { text: "string" },
    execute: ({ text }) => ({ text: text.toUpperCase() })
  });

  const answerAgent: AgentSpec = {
    id: "one-sentence-answerer",
    name: "One sentence answerer",
    instructions: "Answer in one sentence",
    model: provider.id,
    tools: []
  };

  // createOmega registers the provider, tool and agent on one runtime.
  const app = createOmega({ providers: [provider], tools: [uppercase], agents: [answerAgent] });

  let checkpointCount = 0;
  const eventKinds = new Set<string>();
  const onEvent = (event: AgentWorkflowStreamEvent): void => {
    recordEvent(event);
    eventKinds.add(event.kind);
    if (event.kind === "workflow.checkpointed") checkpointCount += 1;
    saveCheckpoint(event);
  };

  const runner = new AgentWorkflowRunner({ runtime: app.runtime, agents: [answerAgent], onEvent });

  const { workflow } = defineWorkflow({
    id: "basic",
    name: "Basic",
    steps: [
      inputStep(),
      toolStep("uppercase", "uppercase", { arguments: { text: "{{input}}" } }),
      agentStep("answer", answerAgent, { input: "Text: {{nodes.uppercase.content.text}}" }),
      outputStep("final", { inputFrom: "nodes.answer.content" })
    ]
  });

  const result = await runner.run(workflow, { input: "Night Shift" });
  const stepNodeIds = result.steps.map((step) => step.nodeId);

  console.log(`run status: ${result.status}`);
  console.log(`ordered step node ids: ${stepNodeIds.join(" -> ")}`);
  console.log(`output: ${JSON.stringify(result.output)}`);
  console.log(`checkpoints: ${checkpointCount}`);
  console.log(`event kinds: ${[...eventKinds].sort().join(", ")}`);

  const failures: string[] = [];
  if (result.status !== "succeeded") failures.push(`status was ${result.status}`);
  if (stepNodeIds.join(",") !== "input,uppercase,answer,final") {
    failures.push(`unexpected step order: ${stepNodeIds.join(",")}`);
  }
  if (typeof result.output !== "string" || result.output.length === 0) {
    failures.push("final output is not a non-empty string");
  }
  if (checkpointCount === 0) failures.push("no workflow.checkpointed event was seen");
  for (const required of ["workflow.started", "workflow.checkpointed", "workflow.finished"]) {
    if (!eventKinds.has(required)) failures.push(`missing event kind ${required}`);
  }

  if (failures.length > 0) throw new Error(failures.join("; "));
}

try {
  await main();
  console.log("RESULT: PASS");
} catch (error) {
  console.error(error);
  console.log(`RESULT: FAIL ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}