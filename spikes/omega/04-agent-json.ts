/**
 * 04-agent-json: an agent step must answer with only a JSON object:
 *   {"decision":"accept"|"retry"|"abandon","reasons":["..."]}
 * Runs the same fact sheet three times and checks JSON.parse + a zod schema.
 *
 * Run: node spikes/omega/04-agent-json.ts
 * Needs: NIGHT_MODEL (a "vendor:model" spec), plus that vendor's credentials.
 * For bedrock, also AWS_REGION.
 */
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  agentStep,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  type AgentSpec
} from "@future-agi/omega-core";
import { z } from "zod";

const outDir = fileURLToPath(new URL("./out/04/", import.meta.url));
const FACT_SHEET = [
  "Fact sheet: order A-17 is three days late.",
  "The customer asked for a refund.",
  "Policy allows either a replacement shipment or a refund; there is no safety issue."
].join(" ");
const decisionSchema = z.object({
  decision: z.enum(["accept", "retry", "abandon"]),
  reasons: z.array(z.string())
});

async function main(): Promise<void> {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const modelSpec = process.env.NIGHT_MODEL;
  if (modelSpec === undefined || modelSpec === "") {
    throw new Error("NIGHT_MODEL is not set (expected a createProviderFromModel spec such as 'openai:gpt-4o-mini')");
  }
  const provider = createProviderFromModel(modelSpec);

  const agent: AgentSpec = {
    id: "json-decider",
    name: "JSON decider",
    instructions: [
      "You classify the supplied fact sheet.",
      "Return ONLY one JSON object, with no markdown and no prose, in exactly this shape:",
      '{"decision":"accept" | "retry" | "abandon","reasons":["..."]}',
      "reasons must be an array of short strings."
    ].join("\n"),
    model: provider.id,
    tools: []
  };

  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
  const runner = new AgentWorkflowRunner({ runtime, agents: [agent] });
  const { workflow } = defineWorkflow({
    id: "agent-json",
    name: "Agent JSON",
    steps: [
      inputStep(),
      agentStep("classify", agent, { input: FACT_SHEET }),
      outputStep("final", { inputFrom: "nodes.classify.content" })
    ]
  });

  const failures: string[] = [];
  for (let run = 1; run <= 3; run += 1) {
    const result = await runner.run(workflow, { input: {} });
    const raw = typeof result.output === "string" ? result.output : JSON.stringify(result.output);
    let valid = false;
    let detail = "ok";
    try {
      const parsed: unknown = JSON.parse(raw);
      const checked = decisionSchema.safeParse(parsed);
      valid = checked.success;
      if (!checked.success) detail = checked.error.message;
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    console.log(`run ${run} raw agent content: ${raw}`);
    console.log(`run ${run} JSON.parse + zod: ${valid ? "ok" : `failed (${detail})`}`);
    if (result.status !== "succeeded") failures.push(`run ${run}: status was ${result.status}`);
    if (!valid) failures.push(`run ${run}: JSON/zod check failed: ${detail}`);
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