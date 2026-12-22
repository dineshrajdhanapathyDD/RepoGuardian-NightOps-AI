/**
 * 03-branch: a decision step routes to two branch edges and a fallback edge,
 * all converging on one output step.
 *
 * Run: node spikes/omega/03-branch.ts
 * Needs: no model and no network.
 */
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  decisionStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  type AgentWorkflow
} from "@future-agi/omega-core";

const outDir = fileURLToPath(new URL("./out/03/", import.meta.url));

function buildWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: "branch-demo",
    name: "Branch demo",
    steps: [
      inputStep(),
      decisionStep("decide"),
      toolStep("ok_tool", "ok_tool", { arguments: {} }),
      toolStep("retry_tool", "retry_tool", { arguments: {} }),
      toolStep("fallback_tool", "fallback_tool", { arguments: {} }),
      outputStep("final", { reduce: { result: "last" } })
    ],
    edges: [
      workflowEdge("input", "decide"),
      workflowEdge("decide", "ok_tool", {
        kind: "branch",
        condition: { path: "output.decision", equals: "ok" }
      }),
      workflowEdge("decide", "retry_tool", {
        kind: "branch",
        condition: { path: "output.decision", equals: "retry" }
      }),
      workflowEdge("decide", "fallback_tool", { kind: "fallback" }),
      workflowEdge("ok_tool", "final"),
      workflowEdge("retry_tool", "final"),
      workflowEdge("fallback_tool", "final")
    ]
  }).workflow;
}

function createRunner(): AgentWorkflowRunner {
  const tools = new ToolRegistry();
  tools.register(tool({ name: "ok_tool", description: "The ok branch.", inputSchema: {}, execute: () => ({ branch: "ok" }) }));
  tools.register(tool({ name: "retry_tool", description: "The retry branch.", inputSchema: {}, execute: () => ({ branch: "retry" }) }));
  tools.register(tool({ name: "fallback_tool", description: "The fallback branch.", inputSchema: {}, execute: () => ({ branch: "other" }) }));
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) });
}

async function main(): Promise<void> {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const runner = createRunner();
  const workflow = buildWorkflow();
  const cases = [
    { decision: "ok", expected: "ok_tool" },
    { decision: "retry", expected: "retry_tool" },
    { decision: "other", expected: "fallback_tool" }
  ];
  const failures: string[] = [];

  for (const testCase of cases) {
    const result = await runner.run(workflow, { input: { decision: testCase.decision } });
    const toolsRan = result.steps.filter((step) => step.kind === "tool").map((step) => step.nodeId);
    console.log(`input decision=${testCase.decision}: status=${result.status} tools=${JSON.stringify(toolsRan)}`);
    if (result.status !== "succeeded") failures.push(`${testCase.decision}: status was ${result.status}`);
    if (toolsRan.join(",") !== testCase.expected) {
      failures.push(`${testCase.decision}: expected ${testCase.expected}, got ${toolsRan.join(",")}`);
    }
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