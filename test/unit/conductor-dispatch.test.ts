import { describe, expect, it } from "vitest";
import { runNextTask } from "../../src/conductor/conductor.ts";
import type { RunNextTaskDeps } from "../../src/conductor/conductor.ts";
import { getTask, insertTaskIfAbsent, tasks } from "../../src/store/repos.ts";
import { createTempDb } from "./store-test-helpers.ts";

const T0 = "2026-01-01T00:00:00.000Z";

describe("runNextTask dispatch", () => {
  it("defers a queued task whose file already has an open NightOps PR", async () => {
    const { db } = createTempDb();
    const insertFinding = db.prepare(
      `INSERT INTO findings(key, shift_id, rule, type, severity, file, line, message, effort_min, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertFinding.run("f1", "s", "r", "BUG", "MAJOR", "test/auto.js", 1, "m", 5, "queued");
    insertFinding.run("f2", "s", "r", "BUG", "MAJOR", "test/auto.js", 9, "m", 5, "queued");
    insertTaskIfAbsent(db, { id: "published", idemKey: "k1", title: "p", state: "ready_for_review", createdAt: T0 });
    insertTaskIfAbsent(db, { id: "queued", idemKey: "k2", title: "q", state: "queued", createdAt: T0 });
    db.prepare("UPDATE tasks SET pr_number = 3, finding_keys = ? WHERE id = 'published'").run(JSON.stringify(["f1"]));
    db.prepare("UPDATE tasks SET finding_keys = ? WHERE id = 'queued'").run(JSON.stringify(["f2"]));

    const events: { event: string; data?: unknown }[] = [];
    const deps = {
      db,
      ledger: { write: (event: { event: string; data?: unknown }) => events.push(event) },
      clock: () => new Date(T0),
    } as unknown as RunNextTaskDeps;

    await expect(runNextTask(deps)).resolves.toBe(false);
    const task = getTask(db, "queued");
    expect(task?.state).toBe("deferred");
    expect(task?.last_error).toBe("file_in_open_pr: test/auto.js");
    expect(events.map((event) => event.event)).toEqual(["task.deferred"]);
  });

  it("treats only other tasks as busy", () => {
    const { db } = createTempDb();
    db.prepare(
      `INSERT INTO findings(key, shift_id, rule, type, severity, file, line, message, effort_min, status)
       VALUES ('f1', 's', 'r', 'BUG', 'MAJOR', 'a.js', 1, 'm', 5, 'queued')`,
    ).run();
    insertTaskIfAbsent(db, { id: "self", idemKey: "k", title: "s", state: "running", createdAt: T0 });
    db.prepare("UPDATE tasks SET finding_keys = ? WHERE id = 'self'").run(JSON.stringify(["f1"]));
    expect(tasks.busyFiles(db, { exceptTaskId: "self" }).size).toBe(0);
    expect([...tasks.busyFiles(db)]).toEqual(["a.js"]);
    expect([...tasks.files(db, { finding_keys: "not json" })]).toEqual([]);
  });
});
