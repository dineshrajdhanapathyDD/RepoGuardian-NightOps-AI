import type {
  AgentWorkflowStepResult,
  AgentWorkflowStreamEvent,
  AgentWorkflowStreamEventHandler,
} from "@future-agi/omega-core";
import type { Ledger } from "../store/ledger.ts";
import { steps } from "../store/repos.ts";
import type { Db } from "../store/sqlite.ts";

export interface StepMirrorOptions {
  db: Db;
  ledger: Pick<Ledger, "write">;
  attemptId: string;
  agentForNode: (nodeId: string) => string;
}

function durationBetween(startedAt: string, endedAt: string): number | null {
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return null;
  }
  return Math.max(0, end - start);
}

function resultJsonFor(step: AgentWorkflowStepResult | undefined): string | null {
  if (step === undefined) {
    return null;
  }
  return JSON.stringify(step.output ?? null);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Mirrors Omega step events into the `steps` table and the JSONL ledger.
 *
 * Started events carry only the node identity, so the running row is written
 * from `event.timestamp`. Finished/failed events carry the full
 * `AgentWorkflowStepResult`, which supplies the real started/ended timestamps
 * and status. Mirror failures are caught and logged at `warn`: unlike the
 * checkpoint handler, a mirror failure must never fail the run.
 */
export function createStepMirror({
  db,
  ledger,
  attemptId,
  agentForNode,
}: StepMirrorOptions): AgentWorkflowStreamEventHandler {
  return async (event: AgentWorkflowStreamEvent): Promise<void> => {
    try {
      if (event.kind === "workflow.step.started") {
        const nodeId = event.nodeId;
        if (nodeId === undefined) {
          return;
        }
        const agent = agentForNode(nodeId);
        steps.upsert(db, {
          attemptId,
          nodeId,
          status: "running",
          startedAt: event.timestamp,
        });
        ledger.write({
          agent,
          step: nodeId,
          event: "step.started",
          level: "info",
          data: { nodeKind: event.nodeKind, superstep: event.superstep },
        });
        return;
      }

      if (event.kind === "workflow.step.finished") {
        const step = event.step;
        const nodeId = event.nodeId ?? step?.nodeId;
        if (nodeId === undefined) {
          return;
        }
        const agent = agentForNode(nodeId);
        const status = step?.status ?? "succeeded";
        const startedAt = step?.startedAt ?? event.timestamp;
        const endedAt = step?.endedAt ?? event.timestamp;
        const durationMs = durationBetween(startedAt, endedAt);

        steps.upsert(db, {
          attemptId,
          nodeId,
          status,
          startedAt,
          endedAt,
          durationMs,
          resultJson: resultJsonFor(step),
        });
        ledger.write({
          agent,
          step: nodeId,
          event: "step.finished",
          level: "info",
          durationMs: durationMs ?? undefined,
          data: { nodeKind: event.nodeKind, superstep: event.superstep, status },
        });
        return;
      }

      if (event.kind === "workflow.step.failed") {
        const step = event.step;
        const nodeId = event.nodeId ?? step?.nodeId;
        if (nodeId === undefined) {
          return;
        }
        const agent = agentForNode(nodeId);
        const startedAt = step?.startedAt ?? event.timestamp;
        const endedAt = step?.endedAt ?? event.timestamp;
        const durationMs = durationBetween(startedAt, endedAt);
        const error = step?.error ?? event.error;

        steps.upsert(db, {
          attemptId,
          nodeId,
          status: "failed",
          startedAt,
          endedAt,
          durationMs,
          resultJson: JSON.stringify(error === undefined ? null : { error }),
        });
        ledger.write({
          agent,
          step: nodeId,
          event: "step.failed",
          level: "error",
          durationMs: durationMs ?? undefined,
          data: { nodeKind: event.nodeKind, superstep: event.superstep, error },
        });
      }
    } catch (error) {
      try {
        ledger.write({
          agent: "Omega",
          event: "step.mirror.failed",
          level: "warn",
          data: {
            source: event.kind,
            nodeId: event.nodeId,
            error: describeError(error),
          },
        });
      } catch {
        // The ledger itself is unavailable; still do not fail the run.
      }
    }
  };
}

/**
 * Awaits each handler in order. A throwing handler stops the chain, so the
 * checkpoint handler's write failures still reach Omega and fail the run.
 */
export function composeHandlers(
  ...handlers: readonly AgentWorkflowStreamEventHandler[]
): AgentWorkflowStreamEventHandler {
  return async (event: AgentWorkflowStreamEvent): Promise<void> => {
    for (const handler of handlers) {
      await handler(event);
    }
  };
}