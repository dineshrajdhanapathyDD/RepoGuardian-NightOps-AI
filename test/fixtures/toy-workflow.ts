import { appendFileSync } from "node:fs";
import {
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
} from "@future-agi/omega-core";

function appendEffect(step: string): void {
  const file = process.env.TOY_EFFECTS;
  if (file === undefined || file === "") {
    throw new Error("TOY_EFFECTS is not set");
  }
  const line = JSON.stringify({ step, pid: process.pid, at: new Date().toISOString() });
  appendFileSync(file, `${line}\n`, "utf8");
}

const toyA = tool<Record<string, never>, { step: string }>({
  name: "toy_a",
  description: "Append the toy_a effect line.",
  inputSchema: {},
  execute: () => {
    appendEffect("toy_a");
    return { step: "a" };
  },
});

const toyB = tool<Record<string, never>, { step: string }>({
  name: "toy_b",
  description: "Append the toy_b effect line, then hang when TOY_HANG=1.",
  inputSchema: {},
  execute: async () => {
    appendEffect("toy_b");
    if (process.env.TOY_HANG === "1") {
      // Keep the event loop alive so the parent can observe and hard-kill us.
      await new Promise<void>(() => setInterval(() => {}, 1000));
    }
    return { step: "b" };
  },
});

const toyC = tool<Record<string, never>, { step: string }>({
  name: "toy_c",
  description: "Append the toy_c effect line.",
  inputSchema: {},
  execute: () => {
    appendEffect("toy_c");
    return { step: "c" };
  },
});

export interface ToyWorkflowBundle {
  workflow: AgentWorkflow;
  agents: readonly [];
  tools: readonly [typeof toyA, typeof toyB, typeof toyC];
  input: Record<string, never>;
  agentForNode: (nodeId: string) => string;
}

export function workflowFor(task: { id: string }): ToyWorkflowBundle {
  void task;
  const workflow = defineWorkflow({
    id: "toy-workflow",
    name: "Toy workflow",
    steps: [
      inputStep(),
      toolStep("toy_a", "toy_a", { arguments: {} }),
      toolStep("toy_b", "toy_b", { arguments: {} }),
      toolStep("toy_c", "toy_c", { arguments: {} }),
      outputStep("final", { inputFrom: "nodes.toy_c.content" }),
    ],
  }).workflow;

  return {
    workflow,
    agents: [],
    tools: [toyA, toyB, toyC],
    input: {},
    agentForNode: () => "Fixer",
  };
}