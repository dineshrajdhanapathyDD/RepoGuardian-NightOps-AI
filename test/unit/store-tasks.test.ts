import { describe, expect, it } from "vitest";
import {
  acquireTaskLease,
  getTask,
  insertTaskIfAbsent,
  listExpiredTaskLeases,
  listTasksByState,
  nextQueuedTask,
  releaseTaskLease,
  renewTaskLease,
  setTaskState,
} from "../../src/store/repos.ts";
import { createTempDb } from "./store-test-helpers.ts";

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-01T00:00:01.000Z";
const T2 = "2026-01-01T00:00:02.000Z";

describe("task repository", () => {
  it("creates a task once per idempotency key", () => {
    const { db } = createTempDb();

    const first = insertTaskIfAbsent(db, {
      id: "task-1",
      idemKey: "repo:finding-1",
      title: "Fix issue",
      createdAt: T0,
    });
    const second = insertTaskIfAbsent(db, {
      id: "task-2",
      idemKey: "repo:finding-1",
      title: "Duplicate",
      createdAt: T1,
    });

    expect(first).toEqual({ created: true, id: "task-1" });
    expect(second).toEqual({ created: false, id: "task-1" });
    const count = db.prepare("SELECT count(*) AS count FROM tasks").get() as { count: number };
    expect(count.count).toBe(1);
  });

  it("returns queued tasks ordered by priority then creation time", () => {
    const { db } = createTempDb();
    insertTaskIfAbsent(db, { id: "low", idemKey: "k-low", priority: 5, createdAt: T0 });
    insertTaskIfAbsent(db, { id: "later", idemKey: "k-later", priority: 1, createdAt: T2 });
    insertTaskIfAbsent(db, { id: "first", idemKey: "k-first", priority: 1, createdAt: T1 });
    insertTaskIfAbsent(db, {
      id: "running",
      idemKey: "k-running",
      priority: 0,
      state: "running",
      createdAt: T0,
    });

    expect(nextQueuedTask(db)?.id).toBe("first");
    setTaskState(db, "first", "running", T2);
    expect(nextQueuedTask(db)?.id).toBe("later");
  });

  it("updates state and lists tasks by state", () => {
    const { db } = createTempDb();
    insertTaskIfAbsent(db, { id: "task-1", idemKey: "k1", state: "queued", createdAt: T0 });
    insertTaskIfAbsent(db, { id: "task-2", idemKey: "k2", state: "queued", createdAt: T1 });

    setTaskState(db, "task-1", "failed", T2, "gate failed");

    expect(listTasksByState(db, "queued").map((task) => task.id)).toEqual(["task-2"]);
    expect(listTasksByState(db, "failed").map((task) => task.id)).toEqual(["task-1"]);
    const task = getTask(db, "task-1");
    expect(task?.state).toBe("failed");
    expect(task?.last_error).toBe("gate failed");
    expect(task?.updated_at).toBe(T2);
  });

  it("acquires, renews, releases and steals leases after expiry", () => {
    const { db } = createTempDb();
    insertTaskIfAbsent(db, { id: "task-1", idemKey: "k1", createdAt: T0 });
    const expires = "2026-01-01T00:01:00.000Z";

    expect(acquireTaskLease(db, "task-1", "owner-a", expires, T0)).toBe(true);
    expect(getTask(db, "task-1")?.lease_owner).toBe("owner-a");
    expect(acquireTaskLease(db, "task-1", "owner-b", expires, "2026-01-01T00:00:30.000Z")).toBe(
      false,
    );

    expect(
      renewTaskLease(db, "task-1", "owner-b", expires, "2026-01-01T00:00:30.000Z"),
    ).toBe(false);
    const renewed = "2026-01-01T00:02:00.000Z";
    expect(renewTaskLease(db, "task-1", "owner-a", renewed, "2026-01-01T00:00:30.000Z")).toBe(
      true,
    );
    expect(getTask(db, "task-1")?.lease_expires_at).toBe(renewed);

    expect(releaseTaskLease(db, "task-1", "owner-b")).toBe(false);
    expect(releaseTaskLease(db, "task-1", "owner-a")).toBe(true);
    expect(getTask(db, "task-1")?.lease_owner).toBeNull();

    const shortLease = "2026-01-01T00:01:00.000Z";
    expect(acquireTaskLease(db, "task-1", "owner-b", shortLease, "2026-01-01T00:00:50.000Z")).toBe(
      true,
    );
    expect(listExpiredTaskLeases(db, "2026-01-01T00:00:59.999Z")).toEqual([]);
    expect(listExpiredTaskLeases(db, shortLease).map((task) => task.id)).toEqual(["task-1"]);
    expect(renewTaskLease(db, "task-1", "owner-b", expires, shortLease)).toBe(false);
    expect(acquireTaskLease(db, "task-1", "owner-c", expires, shortLease)).toBe(true);
    expect(getTask(db, "task-1")?.lease_owner).toBe("owner-c");
  });
});