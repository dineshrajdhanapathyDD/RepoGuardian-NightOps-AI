import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  defaultPrefilterConfig,
  groupKey,
  matchesGlob,
  onePerFile,
  prefilter,
  taskIdemKey,
} from "../../src/tools/prefilter.ts";
import type {
  Finding,
  PrefilterConfig,
  PrefilterContext,
} from "../../src/tools/prefilter.ts";

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    key: "finding-1",
    rule: "ts:S100",
    type: "BUG",
    severity: "MAJOR",
    file: "src/each.ts",
    line: 10,
    message: "Fix this finding",
    effortMin: 5,
    ...overrides,
  };
}

function makeContext(overrides: Partial<PrefilterContext> = {}): PrefilterContext {
  return {
    openPrFindingKeys: new Set<string>(),
    abandonedCounts: new Map<string, number>(),
    maxAbandoned: 2,
    ...overrides,
  };
}

function runSingle(
  finding: Finding,
  config: PrefilterConfig = defaultPrefilterConfig(),
  context: PrefilterContext = makeContext(),
) {
  return prefilter([finding], config, context);
}

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const result = [...items];
  const random = mulberry32(seed);
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [result[index], result[other]] = [result[other], result[index]];
  }
  return result;
}

describe("defaultPrefilterConfig", () => {
  it("matches the FR-3.1 defaults", () => {
    expect(defaultPrefilterConfig()).toEqual({
      allowedTypes: ["BUG", "VULNERABILITY", "CODE_SMELL"],
      minSeverity: "MINOR",
      maxEffortMin: 30,
      allowGlobs: ["**"],
      denyGlobs: [
        "docs/**",
        "**/node_modules/**",
        "dist/**",
        "build/**",
        "coverage/**",
        ".github/**",
        "**/*.min.js",
        "**/package-lock.json",
        "**/*.lock",
        "sonar-project.properties",
        ".env*",
      ],
      deniedRules: [],
      maxFindingsPerTask: 1,
    });
  });

  it("returns fresh arrays so callers cannot mutate shared defaults", () => {
    const first = defaultPrefilterConfig();
    first.denyGlobs.push("tmp/**");
    first.allowedTypes.pop();
    expect(defaultPrefilterConfig().denyGlobs).not.toContain("tmp/**");
    expect(defaultPrefilterConfig().allowedTypes).toHaveLength(3);
  });
});

describe("matchesGlob", () => {
  it("matches docs and rejects unrelated paths", () => {
    expect(matchesGlob("docs/v3/a.html", "docs/**")).toBe(true);
    expect(matchesGlob("lib/each.js", "docs/**")).toBe(false);
  });

  it("supports * within a segment and ? for one character", () => {
    expect(matchesGlob("lib/each.js", "lib/*.js")).toBe(true);
    expect(matchesGlob("lib/nested/each.js", "lib/*.js")).toBe(false);
    expect(matchesGlob("lib/a.js", "lib/?.js")).toBe(true);
    expect(matchesGlob("lib/ab.js", "lib/?.js")).toBe(false);
  });

  it("supports ** across nested and zero directories", () => {
    expect(matchesGlob("a/d.js", "a/**/d.js")).toBe(true);
    expect(matchesGlob("a/b/c/d.js", "a/**/d.js")).toBe(true);
    expect(matchesGlob("a/b/c/e.js", "a/**/d.js")).toBe(false);
    expect(matchesGlob("anything/at/all.js", "**")).toBe(true);
    expect(matchesGlob("package-lock.json", "**/package-lock.json")).toBe(true);
    expect(matchesGlob("web/package-lock.json", "**/package-lock.json")).toBe(true);
    expect(matchesGlob("a.min.js", "**/*.min.js")).toBe(true);
    expect(matchesGlob("assets/js/a.min.js", "**/*.min.js")).toBe(true);
  });

  it("normalizes Windows backslashes in paths and globs", () => {
    expect(matchesGlob("docs\\v3\\a.html", "docs/**")).toBe(true);
    expect(matchesGlob("src\\nested\\a.ts", "src/**/*.ts")).toBe(true);
    expect(matchesGlob("src\\a.ts", "src\\**")).toBe(true);
    expect(matchesGlob("lib\\each.js", "docs/**")).toBe(false);
  });

  it("treats paths as case-sensitive literals unless wildcards are used", () => {
    expect(matchesGlob("Docs/a.html", "docs/**")).toBe(false);
    expect(matchesGlob("sonar-project.properties", "sonar-project.properties")).toBe(true);
    expect(matchesGlob("sub/sonar-project.properties", "sonar-project.properties")).toBe(false);
  });
});

describe("prefilter skip reasons", () => {
  it("skips findings whose type is not allowed", () => {
    const config: PrefilterConfig = {
      ...defaultPrefilterConfig(),
      allowedTypes: ["VULNERABILITY"],
    };
    const result = runSingle(makeFinding({ type: "BUG" }), config);
    expect(result.candidates).toEqual([]);
    expect(result.skipped).toEqual([{ key: "finding-1", reason: "type_not_allowed" }]);
  });

  it("skips findings below the severity floor", () => {
    const result = runSingle(makeFinding({ severity: "INFO" }));
    expect(result.skipped).toEqual([{ key: "finding-1", reason: "below_severity" }]);
  });

  it("skips findings above the effort cap but keeps missing effort", () => {
    const tooBig = runSingle(makeFinding({ effortMin: 31 }));
    expect(tooBig.skipped).toEqual([{ key: "finding-1", reason: "effort_too_high" }]);

    const unknown = runSingle(makeFinding({ effortMin: undefined }));
    expect(unknown.candidates).toHaveLength(1);
    expect(unknown.skipped).toEqual([]);
  });

  it("skips findings on denied paths", () => {
    const result = runSingle(makeFinding({ file: "docs/v3/a.html" }));
    expect(result.skipped).toEqual([{ key: "finding-1", reason: "path_denied" }]);
  });

  it("skips findings outside the allow list", () => {
    const config: PrefilterConfig = {
      ...defaultPrefilterConfig(),
      allowGlobs: ["src/**"],
    };
    const result = runSingle(makeFinding({ file: "test/auto.js" }), config);
    expect(result.skipped).toEqual([{ key: "finding-1", reason: "path_not_allowed" }]);

    const allowed = runSingle(makeFinding({ file: "src/each.ts" }), config);
    expect(allowed.candidates).toHaveLength(1);
  });

  it("treats an empty allow list as no allow restriction", () => {
    const config: PrefilterConfig = {
      ...defaultPrefilterConfig(),
      allowGlobs: [],
    };
    expect(runSingle(makeFinding({ file: "anywhere/file.ts" }), config).candidates).toHaveLength(1);
  });

  it("skips denied rules", () => {
    const config: PrefilterConfig = {
      ...defaultPrefilterConfig(),
      deniedRules: ["ts:S100"],
    };
    const result = runSingle(makeFinding(), config);
    expect(result.skipped).toEqual([{ key: "finding-1", reason: "rule_denied" }]);
  });

  it("skips findings already covered by an open PR", () => {
    const context = makeContext({ openPrFindingKeys: new Set(["finding-1"]) });
    const result = runSingle(makeFinding(), defaultPrefilterConfig(), context);
    expect(result.skipped).toEqual([{ key: "finding-1", reason: "in_open_pr" }]);
  });

  it("skips findings in a file that already has an open PR", () => {
    const context = makeContext({ openPrFiles: new Set(["src/each.ts"]) });
    const result = runSingle(makeFinding(), defaultPrefilterConfig(), context);
    expect(result.skipped).toEqual([{ key: "finding-1", reason: "file_in_open_pr" }]);
    const other = runSingle(makeFinding({ file: "src/other.ts" }), defaultPrefilterConfig(), context);
    expect(other.skipped).toEqual([]);
  });

  it("skips findings abandoned at least maxAbandoned times", () => {
    const context = makeContext({
      abandonedCounts: new Map([
        ["finding-1", 2],
        ["other", 1],
      ]),
      maxAbandoned: 2,
    });
    expect(runSingle(makeFinding(), defaultPrefilterConfig(), context).skipped).toEqual([
      { key: "finding-1", reason: "abandoned_too_often" },
    ]);

    const once = makeContext({
      abandonedCounts: new Map([["finding-1", 1]]),
      maxAbandoned: 2,
    });
    expect(runSingle(makeFinding(), defaultPrefilterConfig(), once).candidates).toHaveLength(1);
  });

  it("removes duplicate finding keys and keeps one deterministic candidate", () => {
    const findings = [
      makeFinding({ key: "dup", file: "src/z.ts", line: 5 }),
      makeFinding({ key: "dup", file: "src/a.ts", line: 7 }),
    ];
    const result = prefilter(findings, defaultPrefilterConfig(), makeContext());
    expect(result.candidates.map((finding) => finding.file)).toEqual(["src/a.ts"]);
    expect(result.skipped).toEqual([{ key: "dup", reason: "duplicate" }]);
  });

  it("keeps one candidate per file in a batch", () => {
    const findings = [
      makeFinding({ key: "a1", file: "src/a.ts", line: 9 }),
      makeFinding({ key: "a2", file: "src/a.ts", line: 3 }),
      makeFinding({ key: "b1", file: "src/b.ts", line: 1 }),
    ];
    const result = onePerFile(prefilter(findings, defaultPrefilterConfig(), makeContext()));
    expect(result.candidates.map((finding) => finding.key)).toEqual(["a2", "b1"]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toBe("file_in_batch");
  });

  it("reports the first matching reason when several apply", () => {
    const context = makeContext({ openPrFindingKeys: new Set(["finding-1"]) });
    const result = runSingle(
      makeFinding({ type: "CODE_SMELL", file: "docs/v3/a.html" }),
      { ...defaultPrefilterConfig(), allowedTypes: ["BUG"] },
      context,
    );
    expect(result.skipped).toEqual([{ key: "finding-1", reason: "type_not_allowed" }]);
  });
});

describe("prefilter candidates", () => {
  it("allows lib and test files but not docs under the default config", () => {
    const findings = [
      makeFinding({ key: "lib", file: "lib/each.js" }),
      makeFinding({ key: "test", file: "test/auto.js" }),
      makeFinding({ key: "docs", file: "docs/v3/a.html" }),
    ];
    const result = prefilter(findings, defaultPrefilterConfig(), makeContext());
    expect(result.candidates.map((finding) => finding.key)).toEqual(["lib", "test"]);
    expect(result.skipped).toEqual([{ key: "docs", reason: "path_denied" }]);
  });

  it("denies default paths such as node_modules, dist, CI, env and lockfiles", () => {
    const deniedFiles = [
      "packages/x/node_modules/y/index.js",
      "dist/bundle.js",
      "build/out.js",
      "coverage/lcov.info",
      ".github/workflows/ci.yml",
      "assets/app.min.js",
      "package-lock.json",
      "web/package-lock.json",
      "yarn.lock",
      "sonar-project.properties",
      ".env.local",
    ];
    const findings = deniedFiles.map((file, index) =>
      makeFinding({ key: `denied-${index}`, file }),
    );
    const result = prefilter(findings, defaultPrefilterConfig(), makeContext());
    expect(result.candidates).toEqual([]);
    expect(result.skipped).toHaveLength(deniedFiles.length);
    expect(result.skipped.every((entry) => entry.reason === "path_denied")).toBe(true);
  });

  it("orders by severity desc, effort asc with missing effort last", () => {
    const findings = [
      makeFinding({ key: "major-low-effort", severity: "MAJOR", effortMin: 5 }),
      makeFinding({
        key: "blocker-no-effort-late-line",
        severity: "BLOCKER",
        effortMin: undefined,
        file: "src/a.ts",
        line: 20,
      }),
      makeFinding({ key: "blocker-fast", severity: "BLOCKER", effortMin: 1 }),
      makeFinding({
        key: "blocker-no-effort-early-line",
        severity: "BLOCKER",
        effortMin: undefined,
        file: "src/a.ts",
        line: 3,
      }),
      makeFinding({ key: "critical", severity: "CRITICAL", effortMin: 5 }),
      makeFinding({
        key: "major-no-effort",
        severity: "MAJOR",
        effortMin: undefined,
      }),
      makeFinding({ key: "blocker-slow", severity: "BLOCKER", effortMin: 10 }),
    ];
    const result = prefilter(findings, defaultPrefilterConfig(), makeContext());
    expect(result.candidates.map((finding) => finding.key)).toEqual([
      "blocker-fast",
      "blocker-slow",
      "blocker-no-effort-early-line",
      "blocker-no-effort-late-line",
      "critical",
      "major-low-effort",
      "major-no-effort",
    ]);
  });

  it("breaks ties by file, line (missing last) and key", () => {
    const findings = [
      makeFinding({ key: "k2", file: "src/b.ts", line: 1 }),
      makeFinding({ key: "k3", file: "src/a.ts", line: 11 }),
      makeFinding({ key: "k1", file: "src/a.ts", line: 2 }),
      makeFinding({ key: "k0", file: "src/a.ts", line: 2 }),
      makeFinding({ key: "k4", file: "src/a.ts", line: undefined }),
    ];
    const result = prefilter(findings, defaultPrefilterConfig(), makeContext());
    expect(result.candidates.map((finding) => finding.key)).toEqual([
      "k0",
      "k1",
      "k3",
      "k4",
      "k2",
    ]);
  });

  it("produces byte-identical output for 20 different input orders", () => {
    const findings: Finding[] = [
      makeFinding({ key: "a", severity: "BLOCKER", effortMin: 3, file: "src/b.ts" }),
      makeFinding({ key: "dup", severity: "MAJOR", effortMin: 4, file: "src/z.ts" }),
      makeFinding({ key: "b", severity: "INFO" }),
      makeFinding({ key: "dup", severity: "CRITICAL", effortMin: 4, file: "src/a.ts" }),
      makeFinding({ key: "c", file: "docs/v3/a.html" }),
      makeFinding({
        key: "d",
        severity: "MINOR",
        effortMin: undefined,
        file: "src/a.ts",
        line: undefined,
      }),
      makeFinding({ key: "e", rule: "ts:S999" }),
      makeFinding({ key: "f", file: "lib/each.js" }),
      makeFinding({ key: "g", severity: "BLOCKER", effortMin: 31 }),
    ];
    const config: PrefilterConfig = {
      ...defaultPrefilterConfig(),
      deniedRules: ["ts:S999"],
    };
    const context = makeContext({
      openPrFindingKeys: new Set(["f"]),
      abandonedCounts: new Map([["a", 2]]),
    });
    const baseline = JSON.stringify(prefilter(findings, config, context));
    expect(prefilter(findings, config, context).candidates.length).toBeGreaterThan(0);
    expect(prefilter(findings, config, context).skipped.length).toBeGreaterThan(0);

    for (let iteration = 0; iteration < 20; iteration += 1) {
      const shuffledFindings = shuffled(findings, 1000 + iteration);
      const output = JSON.stringify(prefilter(shuffledFindings, config, context));
      expect(output).toBe(baseline);
    }
  });
});

describe("task keys", () => {
  it("groups the same rule and file together", () => {
    const first = makeFinding({ rule: "ts:S1", file: "src/a.ts", line: 1 });
    const sameGroup = makeFinding({ rule: "ts:S1", file: "src/a.ts", line: 99 });
    const otherFile = makeFinding({ rule: "ts:S1", file: "src/b.ts" });
    const otherRule = makeFinding({ rule: "ts:S2", file: "src/a.ts" });

    expect(groupKey(first)).toBe(groupKey(sameGroup));
    expect(groupKey(first)).not.toBe(groupKey(otherFile));
    expect(groupKey(first)).not.toBe(groupKey(otherRule));
  });

  it("is stable under key reordering and matches the documented formula", () => {
    const expected = createHash("sha256")
      .update("acme/repo\nk1,k2,k3", "utf8")
      .digest("hex");
    expect(taskIdemKey("acme/repo", ["k3", "k1", "k2"])).toBe(expected);
    expect(taskIdemKey("acme/repo", ["k2", "k3", "k1"])).toBe(expected);
    expect(taskIdemKey("acme/repo", ["k1", "k2", "k3"])).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when the repo or finding set changes", () => {
    const key = taskIdemKey("acme/repo", ["k1", "k2"]);
    expect(taskIdemKey("acme/other", ["k1", "k2"])).not.toBe(key);
    expect(taskIdemKey("acme/repo", ["k1", "k2", "k3"])).not.toBe(key);
  });

  it("does not mutate the caller's key array", () => {
    const keys = ["b", "a"];
    taskIdemKey("acme/repo", keys);
    expect(keys).toEqual(["b", "a"]);
  });
});