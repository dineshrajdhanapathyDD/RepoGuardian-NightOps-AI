import { describe, expect, it } from "vitest";
import {
  createAttempt,
  createShift,
  finishAttempt,
  findRunningProcesses,
  getBaseline,
  getShift,
  heartbeatProcess,
  insertGateResult,
  insertProcess,
  latestGateResultForTask,
  latestShift,
  markProcessCrashed,
  putBaseline,
  recordCheckpoint,
  setAttemptTirion,
  setShiftStatus,
  upsertFinding,
  upsertStep,
} from "../../src/store/repos.ts";
import type {
  AttemptRow,
  BaselineRow,
  CheckpointRow,
  FindingRow,
  ProcessRow,
  StepRow,
} from "../../src/store/repos.ts";
import { createTempDb } from "./store-test-helpers.ts";

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-01T00:00:01.000Z";

describe("shift repository", () => {
  it("creates, reads, finds latest and updates status", () => {
    const { db } = createTempDb();
    createShift(db, {
      id: "shift-1",
      startedAt: T0,
      endsAt: T1,
      status: "running",
      repo: "owner/repo",
      baseBranch: "main",
      configJson: "{}",
      gitSha: "abc",
      host: "host",
    });
    createShift(db, {
      id: "shift-2",
      startedAt: T1,
      endsAt: T1,
      status: "running",
      repo: "owner/repo",
      baseBranch: "main",
      configJson: "{}",
      gitSha: "def",
      host: "host",
    });

    expect(getShift(db, "shift-1")?.git_sha).toBe("abc");
    expect(latestShift(db)?.id).toBe("shift-2");
    setShiftStatus(db, "shift-1", "completed");
    expect(getShift(db, "shift-1")?.status).toBe("completed");
  });
});

describe("process repository", () => {
  it("tracks heartbeats, crashes and running processes", () => {
    const { db } = createTempDb();
    insertProcess(db, {
      id: "proc-1",
      shiftId: "shift-1",
      pid: 100,
      startedAt: T0,
      lastHeartbeatAt: T0,
      status: "running",
    });
    insertProcess(db, {
      id: "proc-2",
      shiftId: "shift-1",
      pid: 200,
      startedAt: T0,
      lastHeartbeatAt: T0,
      status: "running",
    });

    heartbeatProcess(db, "proc-1", T1);
    markProcessCrashed(db, "proc-2", "SIGKILL");

    const running = findRunningProcesses(db, "shift-1");
    expect(running.map((process) => process.id)).toEqual(["proc-1"]);
    expect(findRunningProcesses(db).map((process) => process.id)).toEqual(["proc-1"]);
    const proc1 = db.prepare("SELECT * FROM processes WHERE id = 'proc-1'").get() as unknown as ProcessRow;
    const proc2 = db.prepare("SELECT * FROM processes WHERE id = 'proc-2'").get() as unknown as ProcessRow;
    expect(proc1.last_heartbeat_at).toBe(T1);
    expect(proc2.status).toBe("crashed");
    expect(proc2.exit_reason).toBe("SIGKILL");
  });
});

describe("finding repository", () => {
  it("upserts a finding by key and shift", () => {
    const { db } = createTempDb();
    upsertFinding(db, {
      key: "finding-1",
      shiftId: "shift-1",
      rule: "typescript:S1234",
      type: "CODE_SMELL",
      severity: "MAJOR",
      file: "src/a.ts",
      line: 10,
      message: "old",
      effortMin: 5,
      status: "open",
    });
    upsertFinding(db, {
      key: "finding-1",
      shiftId: "shift-1",
      message: "new",
      status: "triaged",
    });

    const rows = db.prepare("SELECT * FROM findings").all() as unknown as FindingRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.message).toBe("new");
    expect(rows[0]?.status).toBe("triaged");
    expect(rows[0]?.rule).toBe("typescript:S1234");
  });
});

describe("attempt, step and checkpoint repositories", () => {
  it("records Tirion details and finishes an attempt", () => {
    const { db } = createTempDb();
    createAttempt(db, {
      id: "attempt-1",
      taskId: "task-1",
      n: 1,
      workflowRunId: "run-1",
      startedAt: T0,
    });
    setAttemptTirion(db, "attempt-1", { sessionId: "sess-1", pid: 1234, costUsd: 0.5 });
    finishAttempt(db, "attempt-1", "succeeded", T1);

    const row = db.prepare("SELECT * FROM attempts").get() as unknown as AttemptRow;
    expect(row.tirion_session).toBe("sess-1");
    expect(row.tirion_pid).toBe(1234);
    expect(row.tirion_cost_usd).toBe(0.5);
    expect(row.outcome).toBe("succeeded");
    expect(row.ended_at).toBe(T1);
  });

  it("upserts steps by attempt and node", () => {
    const { db } = createTempDb();
    upsertStep(db, { attemptId: "attempt-1", nodeId: "fix", status: "running", startedAt: T0 });
    upsertStep(db, {
      attemptId: "attempt-1",
      nodeId: "fix",
      status: "finished",
      startedAt: T0,
      endedAt: T1,
      durationMs: 1000,
      resultJson: '{"ok":true}',
    });

    const rows = db.prepare("SELECT * FROM steps").all() as unknown as StepRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("finished");
    expect(rows[0]?.duration_ms).toBe(1000);
    expect(rows[0]?.result_json).toBe('{"ok":true}');
  });

  it("records a checkpoint per superstep and replaces it on conflict", () => {
    const { db } = createTempDb();
    recordCheckpoint(db, {
      attemptId: "attempt-1",
      superstep: 1,
      nextNodes: '["fix"]',
      savedAt: T0,
      path: "old.json",
    });
    recordCheckpoint(db, {
      attemptId: "attempt-1",
      superstep: 1,
      nextNodes: '["verify"]',
      savedAt: T1,
      path: "new.json",
    });

    const rows = db.prepare("SELECT * FROM checkpoints").all() as unknown as CheckpointRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.path).toBe("new.json");
    expect(rows[0]?.next_nodes).toBe('["verify"]');
  });
});

describe("gate result and baseline repositories", () => {
  it("returns the latest gate result for a task", () => {
    const { db } = createTempDb();
    insertGateResult(db, {
      taskId: "task-1",
      prNumber: 1,
      revision: "aaa",
      status: "PENDING",
      conditionsJson: "[]",
      issuesJson: "[]",
      fetchedAt: T0,
    });
    const secondId = insertGateResult(db, {
      taskId: "task-1",
      prNumber: 1,
      revision: "bbb",
      status: "OK",
      conditionsJson: "[]",
      issuesJson: "[]",
      fetchedAt: T1,
    });

    const latest = latestGateResultForTask(db, "task-1");
    expect(latest?.id).toBe(secondId);
    expect(latest?.revision).toBe("bbb");
    expect(latest?.status).toBe("OK");
  });

  it("gets and upserts baselines by base SHA and test command", () => {
    const { db } = createTempDb();
    putBaseline(db, {
      baseSha: "abc",
      testCmd: "npm test",
      passed: 1,
      failingJson: "[]",
      ranAt: T0,
    });
    putBaseline(db, {
      baseSha: "abc",
      testCmd: "npm test",
      passed: 0,
      failingJson: '["a.test.ts"]',
      ranAt: T1,
    });

    const baseline = getBaseline(db, "abc", "npm test") as BaselineRow;
    expect(baseline.passed).toBe(0);
    expect(baseline.failing_json).toBe('["a.test.ts"]');
    expect(baseline.ran_at).toBe(T1);
    expect(getBaseline(db, "missing", "npm test")).toBeUndefined();
  });
});