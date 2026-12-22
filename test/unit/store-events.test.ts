import { describe, expect, it } from "vitest";
import { insertEvent } from "../../src/store/repos.ts";
import type { EventRow } from "../../src/store/repos.ts";
import { createTempDb } from "./store-test-helpers.ts";

describe("event repository", () => {
  it("inserts an event and reads it back", () => {
    const { db } = createTempDb();
    const id = insertEvent(db, {
      ts: "2026-01-01T00:00:00.000Z",
      shiftId: "shift-1",
      taskId: "task-1",
      attempt: 1,
      agent: "conductor",
      step: "heartbeat",
      event: "heartbeat",
      level: "info",
      durationMs: 12,
      dataJson: '{"pid":1234}',
    });

    const row = db.prepare("SELECT * FROM events WHERE id = ?").get(id) as unknown as EventRow;
    expect(row).toMatchObject({
      id,
      ts: "2026-01-01T00:00:00.000Z",
      shift_id: "shift-1",
      task_id: "task-1",
      attempt: 1,
      agent: "conductor",
      step: "heartbeat",
      event: "heartbeat",
      level: "info",
      duration_ms: 12,
      data_json: '{"pid":1234}',
    });
  });

  it("stores nulls for omitted optional fields", () => {
    const { db } = createTempDb();
    const id = insertEvent(db, { ts: "2026-01-01T00:00:00.000Z", event: "shift.started" });

    const row = db.prepare("SELECT * FROM events WHERE id = ?").get(id) as unknown as EventRow;
    expect(row.task_id).toBeNull();
    expect(row.level).toBeNull();
    expect(row.data_json).toBeNull();
  });
});