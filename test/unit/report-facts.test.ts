import { describe, expect, it } from "vitest";
import {
  collectReportFacts,
  findingsForTask,
} from "../../src/report/facts.ts";
import {
  createAttempt,
  createShift,
  insertEvent,
  insertGateResult,
  insertProcess,
  insertTaskIfAbsent,
  upsertFinding,
} from "../../src/store/repos.ts";
import type { Db } from "../../src/store/sqlite.ts";
import { createTempDb } from "./store-test-helpers.ts";

const START = "2026-12-22T18:00:00.000Z";
const END = "2026-12-22T19:30:00.000Z";

function addShift(
  db: Db,
  id: string,
  overrides: { startedAt?: string; endsAt?: string; repo?: string } = {},
): void {
  createShift(db, {
    id,
    startedAt: overrides.startedAt ?? START,
    endsAt: overrides.endsAt ?? END,
    status: "completed",
    repo: overrides.repo ?? "octo/repo",
    baseBranch: "main",
    configJson: "{}",
    gitSha: "base-sha",
    host: "test-host",
  });
}

function addFinding(
  db: Db,
  shiftId: string,
  key: string,
  rule: string,
  file: string,
): void {
  upsertFinding(db, {
    key,
    shiftId,
    rule,
    type: "CODE_SMELL",
    severity: "MAJOR",
    file,
    line: 10,
    message: `Finding ${key}`,
    effortMin: 5,
    status: "open",
  });
}

function addTask(
  db: Db,
  input: {
    id: string;
    shiftId: string;
    state: string;
    findingKeys: string[];
    createdAt: string;
    branch?: string;
    prNumber?: number;
    headSha?: string;
    lastError?: string;
  },
): void {
  insertTaskIfAbsent(db, {
    id: input.id,
    idemKey: `idem-${input.id}`,
    shiftId: input.shiftId,
    findingKeys: JSON.stringify(input.findingKeys),
    title: `Task ${input.id}`,
    priority: 1,
    risk: "low",
    state: input.state,
    attempts: 1,
    branch: input.branch ?? null,
    prNumber: input.prNumber ?? null,
    headSha: input.headSha ?? null,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    lastError: input.lastError ?? null,
  });
}

function addAttempt(
  db: Db,
  input: {
    id: string;
    taskId: string;
    n: number;
    outcome: string;
    costUsd: number | null;
    startedAt: string;
    endedAt: string;
  },
): void {
  createAttempt(db, {
    id: input.id,
    taskId: input.taskId,
    n: input.n,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    outcome: input.outcome,
    tirionSession: `sess-${input.id}`,
    tirionCostUsd: input.costUsd,
  });
}

function seedRichShift(db: Db): void {
  addShift(db, "sh_rich");
  addFinding(db, "sh_rich", "finding-1", "javascript:S1", "lib/a.js");
  addFinding(db, "sh_rich", "finding-2", "javascript:S2", "lib/b.js");
  addFinding(db, "sh_rich", "finding-3", "python:S3", "lib/c.py");
  addFinding(db, "sh_rich", "finding-4", "typescript:S4", "lib/d.ts");

  addTask(db, {
    id: "task-ready",
    shiftId: "sh_rich",
    state: "ready_for_review",
    findingKeys: ["finding-2", "finding-1"],
    createdAt: "2026-12-22T18:01:00.000Z",
    branch: "nightops/ready-abc",
    prNumber: 1,
    headSha: "head-ready",
  });
  addTask(db, {
    id: "task-failed",
    shiftId: "sh_rich",
    state: "failed",
    findingKeys: ["finding-3"],
    createdAt: "2026-12-22T18:02:00.000Z",
    branch: "nightops/failed-def",
    prNumber: 2,
    headSha: "head-failed",
    lastError: "scope rejected: too many files",
  });
  addTask(db, {
    id: "task-needs",
    shiftId: "sh_rich",
    state: "needs_human",
    findingKeys: ["finding-4"],
    createdAt: "2026-12-22T18:03:00.000Z",
  });
  addTask(db, {
    id: "task-abandoned",
    shiftId: "sh_rich",
    state: "abandoned",
    findingKeys: [],
    createdAt: "2026-12-22T18:04:00.000Z",
  });
  addTask(db, {
    id: "task-queued",
    shiftId: "sh_rich",
    state: "queued",
    findingKeys: [],
    createdAt: "2026-12-22T18:05:00.000Z",
  });

  addAttempt(db, {
    id: "attempt-1",
    taskId: "task-ready",
    n: 1,
    outcome: "accept",
    costUsd: null,
    startedAt: "2026-12-22T18:10:00.000Z",
    endedAt: "2026-12-22T18:11:00.000Z",
  });
  addAttempt(db, {
    id: "attempt-2",
    taskId: "task-failed",
    n: 1,
    outcome: "gate_error",
    costUsd: 0.25,
    startedAt: "2026-12-22T18:12:00.000Z",
    endedAt: "2026-12-22T18:13:00.000Z",
  });
  addAttempt(db, {
    id: "attempt-3",
    taskId: "task-needs",
    n: 1,
    outcome: "needs_human",
    costUsd: 0.5,
    startedAt: "2026-12-22T18:14:00.000Z",
    endedAt: "2026-12-22T18:15:00.000Z",
  });

  insertGateResult(db, {
    taskId: "task-ready",
    prNumber: 1,
    revision: "head-ready",
    status: "OK",
    conditionsJson: JSON.stringify([
      { metric: "new_coverage", level: "OK", actual: "90", threshold: "80" },
    ]),
    issuesJson: "[]",
    fetchedAt: "2026-12-22T18:20:00.000Z",
  });
  insertGateResult(db, {
    taskId: "task-failed",
    prNumber: 2,
    revision: "head-failed",
    status: "ERROR",
    conditionsJson: JSON.stringify([
      { metric: "new_coverage", level: "ERROR", actual: "70", threshold: "80" },
      { metric: "new_bugs", level: "OK", actual: "0", threshold: "0" },
      { metric: "new_security_rating", level: "ERROR", actual: "4", threshold: "1" },
    ]),
    issuesJson: "[]",
    fetchedAt: "2026-12-22T18:21:00.000Z",
  });

  insertProcess(db, {
    id: "process-crashed",
    shiftId: "sh_rich",
    pid: 1234,
    startedAt: "2026-12-22T18:00:00.000Z",
    lastHeartbeatAt: "2026-12-22T18:00:30.000Z",
    status: "crashed",
    exitReason: "pid_dead",
  });
  insertProcess(db, {
    id: "process-live",
    shiftId: "sh_rich",
    pid: 1235,
    startedAt: "2026-12-22T18:00:00.000Z",
    lastHeartbeatAt: "2026-12-22T18:00:30.000Z",
    status: "exited",
  });

  insertEvent(db, {
    ts: START,
    shiftId: "sh_rich",
    event: "shift.started",
    agent: "Conductor",
    level: "info",
  });
  insertEvent(db, {
    ts: "2026-12-22T18:30:00.000Z",
    shiftId: "sh_rich",
    event: "heartbeat",
    agent: "Conductor",
    level: "info",
  });
  insertEvent(db, {
    ts: "2026-12-22T18:31:00.000Z",
    shiftId: "sh_rich",
    event: "heartbeat",
    agent: "Conductor",
    level: "info",
  });
  insertEvent(db, {
    ts: "2026-12-22T18:32:00.000Z",
    shiftId: "sh_rich",
    event: "recovery.task_resumed",
    agent: "Conductor",
    level: "info",
    taskId: "task-ready",
  });
  insertEvent(db, {
    ts: "2026-12-22T18:33:00.000Z",
    shiftId: "sh_rich",
    event: "recovery.task_requeued",
    agent: "Conductor",
    level: "info",
    taskId: "task-failed",
  });
  insertEvent(db, {
    ts: END,
    shiftId: "sh_rich",
    event: "shift.completed",
    agent: "Conductor",
    level: "info",
  });
}

describe("collectReportFacts", () => {
  it("computes counts, attempts, task rows, gate data, recovery, and heartbeat", () => {
    const { db } = createTempDb();
    seedRichShift(db);

    const facts = collectReportFacts({
      db,
      shiftId: "sh_rich",
      runsFile: "runs/sh_rich.jsonl",
    });

    expect(facts.shift).toEqual({
      id: "sh_rich",
      startedAt: START,
      endsAt: END,
      status: "completed",
      repo: "octo/repo",
      baseBranch: "main",
    });
    expect(facts.counts).toEqual({
      findingsScanned: 4,
      findingsTriaged: 5,
      tasksQueued: 1,
      attempts: 3,
      repairsReady: 1,
      repairsFailed: 1,
      abandoned: 1,
      needsHuman: 1,
      gateTimeout: 0,
    });
    expect(facts.attempts).toEqual([
      {
        attempt: 1,
        taskId: "task-ready",
        outcome: "accept",
        tirionSession: "sess-attempt-1",
        costUsd: null,
        startedAt: "2026-12-22T18:10:00.000Z",
        endedAt: "2026-12-22T18:11:00.000Z",
      },
      {
        attempt: 1,
        taskId: "task-failed",
        outcome: "gate_error",
        tirionSession: "sess-attempt-2",
        costUsd: 0.25,
        startedAt: "2026-12-22T18:12:00.000Z",
        endedAt: "2026-12-22T18:13:00.000Z",
      },
      {
        attempt: 1,
        taskId: "task-needs",
        outcome: "needs_human",
        tirionSession: "sess-attempt-3",
        costUsd: 0.5,
        startedAt: "2026-12-22T18:14:00.000Z",
        endedAt: "2026-12-22T18:15:00.000Z",
      },
    ]);

    const ready = facts.tasks.find((task) => task.taskId === "task-ready");
    expect(ready).toMatchObject({
      state: "ready_for_review",
      branch: "nightops/ready-abc",
      prNumber: 1,
      headSha: "head-ready",
      rules: ["javascript:S1", "javascript:S2"],
      files: ["lib/a.js", "lib/b.js"],
      gate: { status: "OK", revision: "head-ready" },
      prUrl: "https://github.com/octo/repo/pull/1",
    });
    const failed = facts.tasks.find((task) => task.taskId === "task-failed");
    expect(failed).toMatchObject({
      state: "failed",
      rules: ["python:S3"],
      gate: { status: "ERROR", revision: "head-failed" },
      prUrl: "https://github.com/octo/repo/pull/2",
    });
    expect(facts.gateConditions["task-failed"]).toEqual([
      { metric: "new_coverage", level: "ERROR", actual: "70", threshold: "80" },
      { metric: "new_bugs", level: "OK", actual: "0", threshold: "0" },
      {
        metric: "new_security_rating",
        level: "ERROR",
        actual: "4",
        threshold: "1",
      },
    ]);
    expect(facts.taskErrors["task-failed"]).toBe(
      "scope rejected: too many files",
    );
    expect(facts.recovery).toEqual({
      crashed: 1,
      resumed: 1,
      requeued: 1,
      duplicateEffects: 0,
    });
    expect(facts.heartbeat).toEqual({
      count: 2,
      firstEventAt: START,
      lastEventAt: END,
    });
    expect(facts.durationSeconds).toBe(5400);
    expect(facts.costTotalUsd).toBe(0.75);
    expect(facts.evidence).toEqual({ ledgerFile: "runs/sh_rich.jsonl" });
  });

  it("uses the latest shift when shiftId is omitted", () => {
    const { db } = createTempDb();
    addShift(db, "sh_old", { startedAt: "2026-12-20T00:00:00.000Z" });
    addShift(db, "sh_new", { startedAt: "2026-12-22T00:00:00.000Z" });

    expect(collectReportFacts({ db, runsFile: "runs/latest.jsonl" }).shift.id).toBe(
      "sh_new",
    );
  });

  it("counts TIMEOUT gate rows when no gate_timeout task state is stored", () => {
    const { db } = createTempDb();
    addShift(db, "sh_timeout");
    addTask(db, {
      id: "task-timeout",
      shiftId: "sh_timeout",
      state: "awaiting_gate",
      findingKeys: [],
      createdAt: "2026-12-22T18:01:00.000Z",
    });
    insertGateResult(db, {
      taskId: "task-timeout",
      prNumber: 9,
      revision: "",
      status: "TIMEOUT",
      conditionsJson: "[]",
      issuesJson: "[]",
      fetchedAt: "2026-12-22T18:30:00.000Z",
    });

    const facts = collectReportFacts({
      db,
      shiftId: "sh_timeout",
      runsFile: "runs/timeout.jsonl",
    });

    expect(facts.counts.gateTimeout).toBe(1);
    expect(facts.costTotalUsd).toBeNull();
  });

  it("prefers the gate_timeout task state and keeps cost unknown when all are null", () => {
    const { db } = createTempDb();
    addShift(db, "sh_state_timeout");
    addTask(db, {
      id: "task-timeout",
      shiftId: "sh_state_timeout",
      state: "gate_timeout",
      findingKeys: [],
      createdAt: "2026-12-22T18:01:00.000Z",
    });
    addAttempt(db, {
      id: "attempt-null-cost",
      taskId: "task-timeout",
      n: 1,
      outcome: "local_fail",
      costUsd: null,
      startedAt: "2026-12-22T18:02:00.000Z",
      endedAt: "2026-12-22T18:03:00.000Z",
    });

    const facts = collectReportFacts({
      db,
      shiftId: "sh_state_timeout",
      runsFile: "runs/state-timeout.jsonl",
    });

    expect(facts.counts.gateTimeout).toBe(1);
    expect(facts.costTotalUsd).toBeNull();
  });

  it("returns no findings for malformed finding_keys JSON", () => {
    const { db } = createTempDb();
    addShift(db, "sh_bad_json");
    insertTaskIfAbsent(db, {
      id: "task-bad-json",
      idemKey: "idem-bad-json",
      shiftId: "sh_bad_json",
      findingKeys: "{not-json",
      state: "queued",
    });

    expect(findingsForTask(db, "task-bad-json")).toEqual([]);
  });

  it("throws when the requested shift does not exist", () => {
    const { db } = createTempDb();

    expect(() =>
      collectReportFacts({ db, shiftId: "missing", runsFile: "runs/missing.jsonl" }),
    ).toThrow("shift not found: missing");
  });
});