import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runShift } from "../../src/conductor/conductor.ts";
import type { RunShiftDeps } from "../../src/conductor/conductor.ts";
import { createRedactor } from "../../src/guards/redact.ts";
import { generateMorningReport, ReportError } from "../../src/report/index.ts";
import type { Facts } from "../../src/report/facts.ts";
import {
  templateNarrative,
  verifyNarrative,
} from "../../src/report/verify-narrative.ts";
import type { LedgerWrite } from "../../src/store/ledger.ts";
import {
  createAttempt,
  createShift,
  insertGateResult,
  insertTaskIfAbsent,
} from "../../src/store/repos.ts";
import type { Db } from "../../src/store/sqlite.ts";
import { createTempDb } from "./store-test-helpers.ts";

const START = "2026-12-22T18:30:45.000Z";
const tempDirs: string[] = [];

function baseFacts(overrides: Partial<Facts> = {}): Facts {
  return {
    shift: {
      id: "sh_test",
      startedAt: "2026-12-22T18:00:00.000Z",
      endsAt: "2026-12-22T19:00:00.000Z",
      status: "completed",
      repo: "octo/repo",
      baseBranch: "main",
    },
    counts: {
      findingsScanned: 4,
      findingsTriaged: 2,
      tasksQueued: 0,
      attempts: 1,
      repairsReady: 1,
      repairsFailed: 2,
      abandoned: 1,
      needsHuman: 0,
      gateTimeout: 0,
    },
    attempts: [],
    tasks: [
      {
        taskId: "task-ready",
        state: "ready_for_review",
        branch: "nightops/ready-abc",
        prNumber: 1,
        headSha: "head-ready",
        rules: ["javascript:S1"],
        files: ["lib/a.js"],
        gate: { status: "OK", revision: "head-ready" },
        prUrl: "https://github.com/octo/repo/pull/1",
      },
    ],
    recovery: { crashed: 1, resumed: 1, requeued: 0, duplicateEffects: 0 },
    heartbeat: {
      count: 2,
      firstEventAt: "2026-12-22T18:00:00.000Z",
      lastEventAt: "2026-12-22T19:00:00.000Z",
    },
    durationSeconds: 3600,
    costTotalUsd: null,
    evidence: { ledgerFile: "runs/sh_test.jsonl" },
    gateConditions: {},
    taskErrors: {},
    ...overrides,
  };
}

function seedReportShift(db: Db): void {
  createShift(db, {
    id: "sh_index",
    startedAt: "2026-12-22T18:00:00.000Z",
    endsAt: "2026-12-22T19:00:00.000Z",
    status: "completed",
    repo: "octo/repo",
    baseBranch: "main",
    configJson: "{}",
    gitSha: "base-sha",
    host: "test-host",
  });
  insertTaskIfAbsent(db, {
    id: "task-ready",
    idemKey: "idem-ready",
    shiftId: "sh_index",
    findingKeys: JSON.stringify([]),
    state: "ready_for_review",
    branch: "nightops/ready-abc",
    prNumber: 1,
    headSha: "head-ready",
    createdAt: "2026-12-22T18:01:00.000Z",
  });
  createAttempt(db, {
    id: "attempt-1",
    taskId: "task-ready",
    n: 1,
    startedAt: "2026-12-22T18:10:00.000Z",
    endedAt: "2026-12-22T18:11:00.000Z",
    outcome: "accept",
    tirionSession: "sess-1",
    tirionCostUsd: null,
  });
  insertGateResult(db, {
    taskId: "task-ready",
    prNumber: 1,
    revision: "head-ready",
    status: "OK",
    conditionsJson: "[]",
    issuesJson: "[]",
    fetchedAt: "2026-12-22T18:20:00.000Z",
  });
}

function reportDeps(
  db: Db,
  ledger: RunShiftDeps["ledger"],
  overrides: Partial<RunShiftDeps> = {},
): RunShiftDeps {
  return {
    config: { shiftDurationHours: 0, scanIntervalMin: 15, targetRepo: "octo/repo" },
    db,
    ledger,
    clock: () => new Date(START),
    sleep: () => undefined,
    shouldStop: () => false,
    scan: () => undefined,
    runNextTask: () => false,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("verifyNarrative", () => {
  it("accepts the deterministic template and its PR links", () => {
    const facts = baseFacts();
    const narrative = templateNarrative(facts);

    expect(verifyNarrative(narrative, facts)).toEqual({ ok: true, problems: [] });
    expect(narrative.split("\n")[0]).toContain("1 PRs ready for review");
    expect(narrative.split("\n")[0]).toContain("2 failed");
    expect(narrative.split("\n")[0]).toContain("1 abandoned");
    expect(narrative.split("\n")[0]).toContain("1 crashed");
    expect(narrative).toContain("[PR #1](https://github.com/octo/repo/pull/1)");
    expect(narrative).toContain("- Failed gates: 2");
    expect(narrative).toContain("- Cost: unknown");
    expect(narrative.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(4);
  });

  it("keeps the template verifiable with a fractional cost", () => {
    const facts = baseFacts({ costTotalUsd: 0.5 });
    const narrative = templateNarrative(facts);

    expect(narrative).toContain("- Cost: 0.5 USD");
    expect(verifyNarrative(narrative, facts).ok).toBe(true);
  });

  it("uses three bullets when there is no ready PR", () => {
    const facts = baseFacts({
      counts: {
        ...baseFacts().counts,
        repairsReady: 0,
      },
      tasks: [],
    });
    const narrative = templateNarrative(facts);

    expect(narrative.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(3);
    expect(narrative).not.toContain("PR #");
    expect(verifyNarrative(narrative, facts).ok).toBe(true);
  });

  it("reports an invented count and an invented PR", () => {
    const facts = baseFacts();
    const result = verifyNarrative(
      "999 PRs ready for review; see PR #77",
      facts,
    );

    expect(result.ok).toBe(false);
    expect(result.problems).toHaveLength(2);
    expect(result.problems.some((problem) => problem.includes("999"))).toBe(true);
    expect(result.problems.some((problem) => problem.includes("PR #77"))).toBe(true);
  });

  it("accepts numbers and PR references that are in facts", () => {
    const facts = baseFacts();

    expect(
      verifyNarrative("2 failed; PR #1 is ready", facts),
    ).toEqual({ ok: true, problems: [] });
  });
});

describe("generateMorningReport", () => {
  it("writes markdown and json atomically beside the ledger", () => {
    const { db } = createTempDb();
    seedReportShift(db);
    const dir = mkdtempSync(join(tmpdir(), "nightops-report-"));
    tempDirs.push(dir);
    const runsFile = join(dir, "runs", "sh_index.jsonl");

    const result = generateMorningReport({
      db,
      shiftId: "sh_index",
      runsFile,
    });

    expect(result.markdownPath).toBe(
      join(dir, "runs", "sh_index", "morning-report.md"),
    );
    expect(result.jsonPath).toBe(
      join(dir, "runs", "sh_index", "morning-report.json"),
    );
    const markdown = readFileSync(result.markdownPath, "utf8");
    const json = JSON.parse(readFileSync(result.jsonPath, "utf8")) as {
      narrativeVerified: boolean;
      evidence: { ledgerFile: string };
    };
    expect(markdown).toContain("## Night shift handover");
    expect(markdown).toContain("1 PRs ready for review");
    expect(markdown).toContain("Cost: unknown");
    expect(json.narrativeVerified).toBe(true);
    expect(json.evidence.ledgerFile).toBe(runsFile);
    expect(readdirSync(join(dir, "runs", "sh_index")).sort()).toEqual([
      "morning-report.json",
      "morning-report.md",
    ]);
  });

  it("exposes a ReportError type", () => {
    const error = new ReportError("narrative mismatch");

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ReportError");
    expect(error.message).toBe("narrative mismatch");
  });
});

describe("conductor report hook", () => {
  it("writes report.generated and keeps shift.completed as the final event", async () => {
    const { db } = createTempDb();
    const writes: LedgerWrite[] = [];
    const ledger = {
      write(event: LedgerWrite): void {
        writes.push(event);
      },
    };
    const generated: string[] = [];

    const summary = await runShift(
      reportDeps(db, ledger, {
        runsFile: "runs/sh_hook.jsonl",
        reportGenerator: (options) => {
          generated.push(options.shiftId);
          return {
            markdownPath: `runs/${options.shiftId}/morning-report.md`,
            jsonPath: `runs/${options.shiftId}/morning-report.json`,
            facts: baseFacts(),
          };
        },
      }),
    );

    expect(summary.status).toBe("completed");
    expect(generated).toEqual([summary.shiftId]);
    const events = writes.map((event) => event.event);
    expect(events).toEqual([
      "shift.started",
      "report.generated",
      "shift.completed",
    ]);
    const reportEvent = writes.find((event) => event.event === "report.generated");
    expect(reportEvent).toMatchObject({
      level: "info",
      data: {
        markdownPath: `runs/${summary.shiftId}/morning-report.md`,
      },
    });
  });

  it("writes a redacted report.failed and never fails the shift", async () => {
    const { db } = createTempDb();
    const writes: LedgerWrite[] = [];
    const ledger = {
      write(event: LedgerWrite): void {
        writes.push(event);
      },
    };
    const secret = "test-token-not-real";

    const summary = await runShift(
      reportDeps(db, ledger, {
        runsFile: "runs/sh_hook.jsonl",
        redact: createRedactor([secret]),
        reportGenerator: () => {
          throw new Error(`report exploded with ${secret}`);
        },
      }),
    );

    expect(summary.status).toBe("completed");
    const failed = writes.find((event) => event.event === "report.failed");
    expect(failed).toMatchObject({ level: "error" });
    const data = failed?.data as { error: string } | undefined;
    expect(data?.error).toBe("report exploded with [REDACTED]");
    expect(data?.error).not.toContain(secret);
    expect(writes.map((event) => event.event)).toEqual([
      "shift.started",
      "report.failed",
      "shift.completed",
    ]);
  });
});