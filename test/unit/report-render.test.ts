import { describe, expect, it } from "vitest";
import { collectReportFacts } from "../../src/report/facts.ts";
import { renderMorningReport } from "../../src/report/render.ts";
import { templateNarrative } from "../../src/report/verify-narrative.ts";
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
const END = "2026-12-22T19:00:00.000Z";

function seedShift(db: Db): void {
  createShift(db, {
    id: "sh_render",
    startedAt: START,
    endsAt: END,
    status: "completed",
    repo: "octo/repo",
    baseBranch: "main",
    configJson: "{}",
    gitSha: "base-sha",
    host: "test-host",
  });
  upsertFinding(db, {
    key: "finding-1",
    shiftId: "sh_render",
    rule: "javascript:S1",
    type: "CODE_SMELL",
    severity: "MAJOR",
    file: "lib/a.js",
    line: 4,
    message: "A finding",
    status: "open",
  });
  insertTaskIfAbsent(db, {
    id: "task-failed",
    idemKey: "idem-failed",
    shiftId: "sh_render",
    findingKeys: JSON.stringify(["finding-1"]),
    state: "failed",
    branch: "nightops/failed-abc",
    prNumber: 7,
    headSha: "head-failed",
    createdAt: "2026-12-22T18:01:00.000Z",
    lastError: "scope rejected: too many files",
  });
  insertGateResult(db, {
    taskId: "task-failed",
    prNumber: 7,
    revision: "head-failed",
    status: "ERROR",
    conditionsJson: JSON.stringify([
      { metric: "new_coverage", level: "ERROR", actual: "70", threshold: "80" },
      { metric: "new_bugs", level: "OK", actual: "0", threshold: "0" },
    ]),
    issuesJson: "[]",
    fetchedAt: "2026-12-22T18:20:00.000Z",
  });
  createAttempt(db, {
    id: "attempt-1",
    taskId: "task-failed",
    n: 1,
    startedAt: "2026-12-22T18:10:00.000Z",
    endedAt: "2026-12-22T18:11:00.000Z",
    outcome: "gate_error",
    tirionSession: "sess-1",
    tirionCostUsd: null,
  });
}

function addReadyTask(db: Db): void {
  insertTaskIfAbsent(db, {
    id: "task-ready",
    idemKey: "idem-ready",
    shiftId: "sh_render",
    findingKeys: JSON.stringify(["finding-1"]),
    state: "ready_for_review",
    branch: "nightops/ready-abc",
    prNumber: 1,
    headSha: "head-ready",
    createdAt: "2026-12-22T18:02:00.000Z",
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
    fetchedAt: "2026-12-22T18:21:00.000Z",
  });
}

function headings(markdown: string): string[] {
  return [...markdown.matchAll(/^## (.+)$/gm)].map((match) => match[1] ?? "");
}

describe("renderMorningReport", () => {
  it("renders all sections in order with zero counts, unknown cost, and failing metrics", () => {
    const { db } = createTempDb();
    seedShift(db);
    const facts = collectReportFacts({
      db,
      shiftId: "sh_render",
      runsFile: "runs/sh_render.jsonl",
    });
    const narrative = templateNarrative(facts);

    const { markdown, json } = renderMorningReport(facts, narrative);

    expect(headings(markdown)).toEqual([
      "Night shift handover",
      "Needs you first",
      "What was fixed",
      "What went wrong",
      "Crashes and recovery",
      "Run facts",
      "Evidence",
    ]);
    expect(markdown).toContain("0 PRs ready for review");
    expect(markdown).toContain("Ready PRs: 0");
    expect(markdown).toContain("Needs human: 0");
    expect(markdown).toContain("Gate timeouts: 0");
    expect(markdown).toContain("Crashes: 0");
    expect(markdown).not.toMatch(/Ready PRs: None/);
    expect(markdown).toContain("Cost: unknown");
    expect(markdown).toContain("new_coverage");
    expect(markdown).toContain("scope rejected: too many files");
    expect(markdown).toContain("| Task | Rule | File | Gate | Tests |");
    expect(markdown).toContain("Ledger: runs/sh_render.jsonl");
    expect(markdown).toContain("nightops verify-run sh_render");
    expect(json.narrativeVerified).toBe(true);
    expect(json.shift.id).toBe("sh_render");
    expect(json.counts.repairsReady).toBe(0);
  });

  it("renders the fixed table with rule, file, gate, and tests for a ready PR", () => {
    const { db } = createTempDb();
    seedShift(db);
    addReadyTask(db);
    const facts = collectReportFacts({
      db,
      shiftId: "sh_render",
      runsFile: "runs/sh_render.jsonl",
    });

    const { markdown } = renderMorningReport(facts, templateNarrative(facts));

    expect(markdown).toContain(
      "| task-ready | javascript:S1 | lib/a.js | OK | passed |",
    );
    expect(markdown).toContain(
      "[PR #1](https://github.com/octo/repo/pull/1)",
    );
    expect(markdown).toContain("What was fixed\n\nReady PRs: 1");
  });

  it("renders recovery counts and a recovery note when a crash was recovered", () => {
    const { db } = createTempDb();
    seedShift(db);
    insertProcess(db, {
      id: "process-crashed",
      shiftId: "sh_render",
      pid: 1234,
      startedAt: START,
      lastHeartbeatAt: START,
      status: "crashed",
      exitReason: "pid_dead",
    });
    insertEvent(db, {
      ts: "2026-12-22T18:30:00.000Z",
      shiftId: "sh_render",
      event: "recovery.task_resumed",
      agent: "Conductor",
      level: "info",
    });
    const facts = collectReportFacts({
      db,
      shiftId: "sh_render",
      runsFile: "runs/sh_render.jsonl",
    });

    const { markdown } = renderMorningReport(facts, templateNarrative(facts));

    expect(markdown).toContain("Crashes: 1");
    expect(markdown).toContain("Resumed: 1");
    expect(markdown).toContain("Recovery events are recorded in the ledger.");
    expect(markdown).not.toContain("Crashes and recovery\n\nNone.");
  });

  it("marks an unverified supplied narrative in JSON", () => {
    const { db } = createTempDb();
    seedShift(db);
    const facts = collectReportFacts({
      db,
      shiftId: "sh_render",
      runsFile: "runs/sh_render.jsonl",
    });

    const { json } = renderMorningReport(
      facts,
      "999 PRs ready for review and PR #77",
    );

    expect(json.narrativeVerified).toBe(false);
  });
});