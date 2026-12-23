import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { latestGateResultForTask } from "../../src/store/repos.ts";
import type {
  GateCondition,
  GateResult,
} from "../../src/tools/sonar-gate.ts";
import {
  combineSignals,
  formatConditions,
  normalizeGateLevel,
  parseQualityGateDetails,
  recordGateResult,
} from "../../src/tools/sonar-gate.ts";
import { createTempDb } from "./store-test-helpers.ts";

function loadFixture(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/sonar/${name}.json`, import.meta.url), "utf8"),
  ) as unknown;
}

function detailsValue(fixture: unknown): string {
  const component = (
    fixture as { component: { measures: { metric: string; value?: string }[] } }
  ).component;
  const measure = component.measures.find((entry) => entry.metric === "quality_gate_details");
  if (measure?.value === undefined) throw new Error("fixture has no quality_gate_details");
  return measure.value;
}

const gateOk = loadFixture("gate-pr-ok");
const gateError = loadFixture("gate-pr-error");

describe("parseQualityGateDetails", () => {
  it("parses the real OK gate", () => {
    const parsed = parseQualityGateDetails(detailsValue(gateOk));
    expect(parsed?.status).toBe("OK");
    expect(parsed?.conditions).toHaveLength(6);
    const coverage = parsed?.conditions.find((entry) => entry.metric === "new_coverage");
    expect(coverage).toEqual({
      metric: "new_coverage",
      op: "LT",
      actual: "87.7",
      threshold: "80",
      level: "OK",
    });
  });

  it("parses the real ERROR gate with its failing conditions", () => {
    const parsed = parseQualityGateDetails(detailsValue(gateError));
    expect(parsed?.status).toBe("ERROR");
    const reliability = parsed?.conditions.find(
      (entry) => entry.metric === "new_reliability_rating",
    );
    expect(reliability?.actual).toBe("4");
    expect(reliability?.level).toBe("ERROR");
    const coverage = parsed?.conditions.find((entry) => entry.metric === "new_coverage");
    expect(coverage?.actual).toBe("76.8");
    expect(coverage?.threshold).toBe("80");
    expect(coverage?.level).toBe("ERROR");
  });

  it("returns undefined for malformed payloads and maps unknown levels to NONE", () => {
    expect(parseQualityGateDetails("not json")).toBeUndefined();
    expect(parseQualityGateDetails("null")).toBeUndefined();
    expect(parseQualityGateDetails("[]")).toBeUndefined();

    const parsed = parseQualityGateDetails(
      JSON.stringify({
        level: "WARN",
        conditions: [{ metric: "new_coverage", op: "LT", actual: 1, level: "WARN" }],
      }),
    );
    expect(parsed?.status).toBe("NONE");
    expect(parsed?.conditions[0]).toEqual({
      metric: "new_coverage",
      op: "LT",
      actual: "1",
      threshold: undefined,
      level: "NONE",
    });

    const nonStringOp = parseQualityGateDetails(
      JSON.stringify({ level: "OK", conditions: [{ metric: "x", op: 5 }] }),
    );
    expect(nonStringOp?.conditions[0]?.op).toBe("");
  });

  it("ignores malformed condition entries", () => {
    const parsed = parseQualityGateDetails(
      JSON.stringify({ level: "OK", conditions: [null, { op: "GT" }, "x"] }),
    );
    expect(parsed).toEqual({ status: "OK", conditions: [] });
  });
});

describe("normalizeGateLevel", () => {
  it("keeps known levels and maps everything else to NONE", () => {
    expect(normalizeGateLevel("OK")).toBe("OK");
    expect(normalizeGateLevel("ERROR")).toBe("ERROR");
    expect(normalizeGateLevel("NONE")).toBe("NONE");
    expect(normalizeGateLevel("WARN")).toBe("NONE");
    expect(normalizeGateLevel(undefined)).toBe("NONE");
    expect(normalizeGateLevel(42)).toBe("NONE");
  });
});

describe("combineSignals", () => {
  const headSha = "head-sha";
  const successCheck = {
    name: "SonarCloud Code Analysis",
    status: "completed",
    conclusion: "success",
  };

  it("never returns a verdict for another commit", () => {
    expect(
      combineSignals({ sonar: "OK", analysisSha: "old-sha", headSha }),
    ).toEqual({ status: "NONE", reason: "stale_analysis" });
    expect(combineSignals({ sonar: "OK", headSha })).toEqual({
      status: "NONE",
      reason: "stale_analysis",
    });
  });

  it("uses the Sonar gate alone when no check is supplied", () => {
    expect(combineSignals({ sonar: "OK", analysisSha: headSha, headSha })).toEqual({
      status: "OK",
      reason: "ok",
    });
    expect(
      combineSignals({
        sonar: { status: "OK", conditions: [], source: "measures" },
        analysisSha: headSha,
        headSha,
      }),
    ).toEqual({ status: "OK", reason: "ok" });
    expect(combineSignals({ sonar: "ERROR", analysisSha: headSha, headSha })).toEqual({
      status: "ERROR",
      reason: "gate_error",
    });
    expect(combineSignals({ sonar: "NONE", analysisSha: headSha, headSha })).toEqual({
      status: "NONE",
      reason: "no_gate",
    });
  });

  it("waits for a pending check", () => {
    expect(
      combineSignals({
        sonar: "OK",
        check: { name: "check", status: "in_progress", conclusion: null },
        analysisSha: headSha,
        headSha,
      }),
    ).toEqual({ status: "NONE", reason: "check_pending" });
  });

  it("requires both signals to agree for OK", () => {
    expect(
      combineSignals({ sonar: "OK", check: successCheck, analysisSha: headSha, headSha }),
    ).toEqual({ status: "OK", reason: "ok" });
    expect(
      combineSignals({
        sonar: "OK",
        check: { ...successCheck, conclusion: "failure" },
        analysisSha: headSha,
        headSha,
      }),
    ).toEqual({ status: "ERROR", reason: "signals_disagree" });
    expect(
      combineSignals({
        sonar: "ERROR",
        check: successCheck,
        analysisSha: headSha,
        headSha,
      }),
    ).toEqual({ status: "ERROR", reason: "signals_disagree" });
    expect(
      combineSignals({
        sonar: "ERROR",
        check: { ...successCheck, conclusion: "failure" },
        analysisSha: headSha,
        headSha,
      }),
    ).toEqual({ status: "ERROR", reason: "gate_error" });
  });
});

describe("formatConditions", () => {
  it("renders one compact line per condition", () => {
    const conditions: GateCondition[] = [
      { metric: "new_coverage", op: "LT", actual: "76.8", threshold: "80", level: "ERROR" },
      { metric: "new_bugs", op: "GT", level: "NONE" },
    ];
    expect(formatConditions(conditions)).toEqual([
      "new_coverage: 76.8 LT 80 [ERROR]",
      "new_bugs: n/a GT n/a [NONE]",
    ]);
    expect(formatConditions([{ metric: "new_bugs", op: "", level: "NONE" }])).toEqual([
      "new_bugs: n/a n/a [NONE]",
    ]);
  });
});

describe("recordGateResult", () => {
  it("stores the gate result with JSON conditions and issues", () => {
    const { db } = createTempDb();
    const gate: GateResult = {
      status: "ERROR",
      revision: "head-sha",
      conditions: [
        { metric: "new_coverage", op: "LT", actual: "76.8", threshold: "80", level: "ERROR" },
      ],
      newIssues: [
        {
          key: "issue-1",
          rule: "javascript:S9383",
          type: "BUG",
          severity: "MAJOR",
          file: "test/a.js",
          line: 3,
          message: "Promises must be awaited",
          effortMin: 5,
        },
      ],
      fetchedAt: "2026-01-01T00:00:00.000Z",
      reason: "signals_disagree",
    };

    const id = recordGateResult(db, { taskId: "task-1", prNumber: 7, gate });
    expect(id).toBeGreaterThan(0);

    const row = latestGateResultForTask(db, "task-1");
    expect(row?.pr_number).toBe(7);
    expect(row?.revision).toBe("head-sha");
    expect(row?.status).toBe("ERROR");
    expect(row?.fetched_at).toBe("2026-01-01T00:00:00.000Z");
    expect(JSON.parse(row?.conditions_json ?? "[]")).toEqual(gate.conditions);
    expect(JSON.parse(row?.issues_json ?? "[]")).toEqual(gate.newIssues);
  });

  it("stores an empty revision when the gate has none", () => {
    const { db } = createTempDb();
    const gate: GateResult = {
      status: "TIMEOUT",
      conditions: [],
      newIssues: [],
      fetchedAt: "2026-01-01T00:00:00.000Z",
      reason: "timeout",
    };
    recordGateResult(db, { taskId: "task-2", prNumber: 8, gate });
    expect(latestGateResultForTask(db, "task-2")?.revision).toBe("");
  });
});