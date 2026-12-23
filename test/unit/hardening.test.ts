import { describe, expect, it } from "vitest";
import { loadShiftConfig } from "../../src/config.ts";
import {
  defaultPrefilterConfig,
  prefilter,
  type Finding,
} from "../../src/tools/prefilter.ts";
import { buildTestEnv, windowsLaunch } from "../../src/tools/tests.ts";

const SECRET_NAMES = [
  "GITHUB_TOKEN",
  "SONAR_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "TIRION_VORTEX_TOKEN",
  "GIT_CONFIG_VALUE_0",
  "AWS_BEARER_TOKEN_BEDROCK",
];

describe("buildTestEnv", () => {
  it("never forwards credentials or git auth headers to repository code", () => {
    const parent: NodeJS.ProcessEnv = {
      PATH: "C:\\bin",
      TEMP: "C:\\tmp",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraheader",
    };
    for (const name of SECRET_NAMES) parent[name] = `secret-value-for-${name}`;
    const env = buildTestEnv(parent);
    for (const name of SECRET_NAMES) expect(env[name]).toBeUndefined();
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain("secret-value-for");
  });

  it("keeps what npm and node need and silences npm chatter", () => {
    const env = buildTestEnv({ PATH: "C:\\bin", USERPROFILE: "C:\\Users\\x", ComSpec: "cmd.exe" });
    expect(env.PATH).toBe("C:\\bin");
    expect(env.USERPROFILE).toBe("C:\\Users\\x");
    expect(env.ComSpec).toBe("cmd.exe");
    expect(env.npm_config_update_notifier).toBe("false");
    expect(env.npm_config_audit).toBe("false");
  });

  it("skips allow-listed names that are unset", () => {
    expect(Object.keys(buildTestEnv({})).sort()).toEqual([
      "npm_config_audit",
      "npm_config_fund",
      "npm_config_update_notifier",
    ]);
  });
});

describe("windowsLaunch", () => {
  it("routes npm-style launchers through cmd.exe on Windows", () => {
    expect(windowsLaunch("npm", ["test"], "win32")).toEqual({
      file: "cmd.exe",
      args: ["/d", "/s", "/c", "npm.cmd", "test"],
    });
    expect(windowsLaunch("npx", ["mocha", "x.js"], "win32").args.slice(0, 4)).toEqual([
      "/d",
      "/s",
      "/c",
      "npx.cmd",
    ]);
    expect(windowsLaunch("C:\\tools\\vitest.cmd", ["run"], "win32")).toEqual({
      file: "cmd.exe",
      args: ["/d", "/s", "/c", "C:\\tools\\vitest.cmd", "run"],
    });
  });

  it("leaves real executables and other platforms unchanged", () => {
    expect(windowsLaunch("node", ["-v"], "win32")).toEqual({ file: "node", args: ["-v"] });
    expect(windowsLaunch("npm", ["test"], "linux")).toEqual({ file: "npm", args: ["test"] });
    expect(windowsLaunch("npm", ["test"], "darwin")).toEqual({ file: "npm", args: ["test"] });
  });
});

function finding(key: string, rule: string): Finding {
  return {
    key,
    rule,
    type: "CODE_SMELL",
    severity: "MAJOR",
    file: "lib/a.js",
    line: 1,
    message: "m",
    effortMin: 5,
  };
}

describe("prefilter onlyRules", () => {
  const findings = [finding("k1", "javascript:S6861"), finding("k2", "javascript:S2187")];
  const context = {
    openPrFindingKeys: new Set<string>(),
    abandonedCounts: new Map<string, number>(),
    maxAbandoned: 2,
  };

  it("passes every rule when onlyRules is unset or empty", () => {
    const base = defaultPrefilterConfig();
    expect(prefilter(findings, base, context).candidates).toHaveLength(2);
    expect(prefilter(findings, { ...base, onlyRules: [] }, context).candidates).toHaveLength(2);
  });

  it("keeps only the listed rules and reports the rest as rule_denied", () => {
    const config = { ...defaultPrefilterConfig(), onlyRules: ["javascript:S6861"] };
    const result = prefilter(findings, config, context);
    expect(result.candidates.map((f) => f.key)).toEqual(["k1"]);
    expect(result.skipped).toEqual([{ key: "k2", reason: "rule_denied" }]);
  });

  it("still honours deniedRules inside an allow-list", () => {
    const config = {
      ...defaultPrefilterConfig(),
      onlyRules: ["javascript:S6861", "javascript:S2187"],
      deniedRules: ["javascript:S2187"],
    };
    expect(prefilter(findings, config, context).candidates.map((f) => f.key)).toEqual(["k1"]);
  });
});

describe("rule list configuration", () => {
  const base = {
    TARGET_REPO: "octo/repo",
    GITHUB_TOKEN: "test-token-not-real",
    SONAR_TOKEN: "test-token-not-real",
    SONAR_ORG: "octo",
    SONAR_PROJECT_KEY: "project",
    NIGHT_MODEL: "echo",
    NIGHTOPS_GIT_NAME: "NightOps",
    NIGHTOPS_GIT_EMAIL: "nightops@example.invalid",
  };

  it("defaults to no rule filters and npm ci", () => {
    const config = loadShiftConfig(base);
    expect(config.prefilterOnlyRules).toEqual([]);
    expect(config.prefilterDeniedRules).toEqual([]);
    expect(config.installCmd).toBe("npm ci");
  });

  it("splits comma lists, trimming blanks", () => {
    const config = loadShiftConfig({
      ...base,
      PREFILTER_ONLY_RULES: " javascript:S6861 , ,javascript:S9383",
      PREFILTER_DENIED_RULES: "javascript:S2187",
      INSTALL_CMD: "npm install",
    });
    expect(config.prefilterOnlyRules).toEqual(["javascript:S6861", "javascript:S9383"]);
    expect(config.prefilterDeniedRules).toEqual(["javascript:S2187"]);
    expect(config.installCmd).toBe("npm install");
  });
});
