import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowStreamEvent,
  AgentWorkflowStreamEventHandler,
} from "@future-agi/omega-core";
import type { Ledger } from "../store/ledger.ts";
import { checkpoints } from "../store/repos.ts";
import type { Db } from "../store/sqlite.ts";

export interface CheckpointHandlerOptions {
  dir: string;
  db: Db;
  ledger: Pick<Ledger, "write">;
  attemptId: string;
}

export interface SavedCheckpoint {
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
}

const CHECKPOINT_FILE = "checkpoint.json";

function checkpointPath(dir: string): string {
  return join(dir, CHECKPOINT_FILE);
}

/**
 * Saves every `workflow.checkpointed` event: atomically writes the checkpoint
 * file, records the checkpoints row, then writes the `checkpoint.saved` ledger
 * event. The file write happens first and its failures propagate, because a
 * checkpoint that was not durably written must not be recorded as saved.
 */
export function createCheckpointHandler({
  dir,
  db,
  ledger,
  attemptId,
}: CheckpointHandlerOptions): AgentWorkflowStreamEventHandler {
  return async (event: AgentWorkflowStreamEvent): Promise<void> => {
    if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) {
      return;
    }
    const checkpoint = event.checkpoint;
    const path = checkpointPath(dir);

    mkdirSync(dir, { recursive: true });
    const tmp = `${path}.tmp`;
    const saved: SavedCheckpoint = { workflowRunId: event.workflowRunId, checkpoint };
    writeFileSync(tmp, `${JSON.stringify(saved, null, 2)}\n`, "utf8");
    renameSync(tmp, path);

    checkpoints.record(db, {
      attemptId,
      superstep: checkpoint.superstep,
      nextNodes: JSON.stringify(checkpoint.nextNodeIds),
      savedAt: new Date().toISOString(),
      path,
    });

    ledger.write({
      agent: "Omega",
      event: "checkpoint.saved",
      level: "info",
      data: {
        superstep: checkpoint.superstep,
        phase: checkpoint.phase,
        nextNodeIds: checkpoint.nextNodeIds,
      },
    });
  };
}

function isSavedCheckpoint(value: unknown): value is SavedCheckpoint {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.workflowRunId === "string" &&
    typeof record.checkpoint === "object" &&
    record.checkpoint !== null
  );
}

/**
 * Loads `<dir>/checkpoint.json`. Returns undefined when the file does not
 * exist; throws a clear error when it exists but is not a saved checkpoint.
 */
export function loadCheckpoint(dir: string): SavedCheckpoint | undefined {
  const path = checkpointPath(dir);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Corrupt checkpoint file at ${path}: ${reason}`, { cause: error });
  }
  if (!isSavedCheckpoint(parsed)) {
    throw new Error(
      `Corrupt checkpoint file at ${path}: expected an object with workflowRunId and checkpoint`,
    );
  }
  return parsed;
}