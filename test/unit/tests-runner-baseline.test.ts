import { describe, expect, it } from "vitest";
import { getBaseline } from "../../src/store/repos.ts";
import {
  baselineFor,
  compareWithBaseline,
  storeBaseline,
  type TestRunOutcome,
} from "../../src/tools/tests.ts";
import { createTempDb } from "./store-test-helpers.ts";

function outcome(overrides: Partial<TestRunOutcome> = {}): TestRunOutcome {
  return {
    command: "npm test",
    cwd: "C:/repo",
    exitCode: 0,
    timedOut: false,
    passed: true,
    summaryLine: "1 passing",
    failingNames: [],
    durationMs: 10,
    stdoutTail: "",
    stderrTail: "",
    ...overrides,
  };
}

describe("baseline cache", () => {
  it("round-trips passing baselines by base SHA and command", () => {
    const { db } = createTempDb();
    const request = { db, baseSha: "abc123", testCommand: "npm test" };

    expect(baselineFor(request)).toBeUndefined();

    storeBaseline({ ...request, outcome: outcome() });
    const stored = baselineFor(request);
    expect(stored?.passed).toBe(1);
    expect(JSON.parse(stored?.failing_json ?? "{}")).toEqual({
      failingNames: [],
      summaryLine: "1 passing",
      summary: "1 passing",
    });

    storeBaseline({
      ...request,
      outcome: outcome({
        exitCode: 2,
        passed: false,
        summaryLine: "2 failing",
        failingNames: ["fails on purpose", "also fails on purpose"],
      }),
    });
    const updated = baselineFor(request);
    expect(updated?.passed).toBe(0);
    expect(JSON.parse(updated?.failing_json ?? "{}").failingNames).toEqual([
      "fails on purpose",
      "also fails on purpose",
    ]);
    expect(getBaseline(db, "abc123", "npm test")?.passed).toBe(0);
  });

  it("stores an unknown baseline when the command could not produce an exit code", () => {
    const { db } = createTempDb();
    const request = { db, baseSha: "def456", testCommand: "npm test" };
    storeBaseline({
      ...request,
      outcome: outcome({ exitCode: null, passed: false, failingNames: [] }),
    });
    expect(baselineFor(request)?.passed).toBeNull();
  });
});

describe("compareWithBaseline", () => {
  it("splits regressions, fixed tests and unchanged failures", () => {
    const baseline = {
      passed: 1,
      failing_json: JSON.stringify({
        failingNames: ["still failing", "fixed now"],
        summaryLine: "2 failing",
      }),
    };

    const comparison = compareWithBaseline(
      { failingNames: ["still failing", "new failure"] },
      baseline,
    );

    expect(comparison).toEqual({
      regressions: ["new failure"],
      fixed: ["fixed now"],
      unchangedFailing: ["still failing"],
      baselineUnknown: false,
    });
  });

  it("treats a null passed baseline as unknown", () => {
    const comparison = compareWithBaseline(
      { failingNames: ["anything"] },
      { passed: null, failing_json: null },
    );
    expect(comparison).toEqual({
      regressions: [],
      fixed: [],
      unchangedFailing: [],
      baselineUnknown: true,
    });
  });

  it("treats a missing baseline as unknown", () => {
    expect(compareWithBaseline({ failingNames: ["anything"] }, undefined)).toEqual({
      regressions: [],
      fixed: [],
      unchangedFailing: [],
      baselineUnknown: true,
    });
  });

  it("treats malformed baseline JSON as an empty baseline", () => {
    expect(
      compareWithBaseline({ failingNames: ["new"] }, { passed: 1, failing_json: "not json" }),
    ).toEqual({
      regressions: ["new"],
      fixed: [],
      unchangedFailing: [],
      baselineUnknown: false,
    });
  });

  it("reads legacy array-form baseline JSON", () => {
    const comparison = compareWithBaseline(
      { failingNames: ["b", "c"] },
      { passed: 1, failing_json: JSON.stringify(["a", "b"]) },
    );
    expect(comparison).toEqual({
      regressions: ["c"],
      fixed: ["a"],
      unchangedFailing: ["b"],
      baselineUnknown: false,
    });
  });

  it("treats non-object baseline JSON as empty", () => {
    const comparison = compareWithBaseline(
      { failingNames: ["new"] },
      { passed: 1, failing_json: JSON.stringify("text") },
    );
    expect(comparison).toEqual({
      regressions: ["new"],
      fixed: [],
      unchangedFailing: [],
      baselineUnknown: false,
    });
  });
});