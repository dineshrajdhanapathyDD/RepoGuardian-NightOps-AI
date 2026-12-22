import { describe, expect, it } from "vitest";
import { claim, complete, get } from "../../src/store/effects.ts";
import { createTempDb } from "./store-test-helpers.ts";

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-01T00:00:01.000Z";

describe("effects ledger", () => {
  it("claims intent, reports an interrupted claim, completes and returns the result", () => {
    const { db } = createTempDb();
    const input = {
      idemKey: "task-1:create-pr",
      kind: "github.create_pr",
      taskId: "task-1",
      request: { branch: "nightops/fix-abc", title: "Fix" },
      now: T0,
    };

    const first = claim(db, input);
    expect(first.status).toBe("claimed");
    expect(first.row.state).toBe("intent");
    expect(JSON.parse(first.row.request_json ?? "null")).toEqual(input.request);

    const interrupted = claim(db, { ...input, request: { branch: "other" }, now: T1 });
    expect(interrupted.status).toBe("already_intent");
    expect(interrupted.row.request_json).toBe(first.row.request_json);

    const result = { prNumber: 42, url: "https://example.test/pr/42" };
    complete(db, input.idemKey, result, T1);

    const done = claim(db, { ...input, now: T1 });
    expect(done.status).toBe("already_done");
    expect(JSON.parse(done.row.result_json ?? "null")).toEqual(result);
    expect(done.row.done_at).toBe(T1);
    expect(get(db, input.idemKey)?.state).toBe("done");
    expect(get(db, "missing")).toBeUndefined();
  });
});