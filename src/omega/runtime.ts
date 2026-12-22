import {
  AgentWorkflowRunner,
  createOmega,
  createProviderFromModel,
  type AgentSpec,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
  type AgentWorkflowStreamEventHandler,
  type OmegaApp,
  type OmegaRuntime,
  type ToolDefinition,
} from "@future-agi/omega-core";

export type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowStreamEvent };

/**
 * Builds the Omega app used by NightOps.
 *
 * With a model id, registers the provider `createProviderFromModel` builds for it.
 * Without one, returns an app whose runtime has no model provider beyond Omega's
 * built-in defaults, for model-less tool workflows.
 */
export function createOmegaApp(modelId?: string): OmegaApp {
  const model = modelId?.trim();
  if (model === undefined || model === "") {
    return createOmega();
  }
  return createOmega({ providers: [createProviderFromModel(model)] });
}

export interface CreateWorkflowRunnerOptions {
  runtime: OmegaRuntime;
  agents?: readonly AgentSpec[];
  tools?: readonly ToolDefinition[];
  onEvent?: AgentWorkflowStreamEventHandler;
}

/**
 * Registers the workflow's tools on the runtime's ToolRegistry (as the S-1
 * spike does) and wires the runner with the agents and event handler.
 */
export function createWorkflowRunner({
  runtime,
  agents = [],
  tools = [],
  onEvent,
}: CreateWorkflowRunnerOptions): AgentWorkflowRunner {
  for (const definition of tools) {
    // A runtime can be reused for a resumed run; registering the same tool twice throws.
    if (runtime.tools.get(definition.name) === undefined) {
      runtime.tools.register(definition);
    }
  }
  return new AgentWorkflowRunner({ runtime, agents, onEvent });
}