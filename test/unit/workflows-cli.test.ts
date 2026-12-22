import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  RunShiftDeps,
  ShiftSummary,
} from "../../src/conductor/conductor.ts";

const REQUIRED_ENV = {
  TARGET_REPO: "octo/nightshift",
  GITHUB_TOKEN: "test-token-not-real",
  SONAR_TOKEN: "test-token-not-real",
  SONAR_ORG: "octo-org",
  SONAR_PROJECT_KEY: "octo_project",
  NIGHT_MODEL: "echo",
  NIGHTOPS_GIT_NAME: "NightOps",
  NIGHTOPS_GIT_EMAIL: "nightops@example.invalid",
};

let captured: RunShiftDeps | undefined;
let invokeScan = false;
let scanReturnedPromise = false;
let runNextReturnedPromise = false;

vi.mock("../../src/conductor/conductor.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/conductor/conductor.ts")>();
  return {
    ...actual,
    runShift: async (deps: RunShiftDeps): Promise<ShiftSummary> => {
      captured = deps;
      if (invokeScan) {
        const scanResult = deps.scan();
        scanReturnedPromise = scanResult instanceof Promise;
        await scanResult;
      }
      const taskResult = deps.runNextTask();
      runNextReturnedPromise = taskResult instanceof Promise;
      await taskResult;
      return {
        shiftId: deps.shiftId ?? "sh_test",
        processId: "proc_test",
        status: "stopped",
        resumed: false,
        startedAt: "2026-12-22T00:00:00.000Z",
        endsAt: "2026-12-22T00:00:00.000Z",
        endedAt: "2026-12-22T00:00:00.000Z",
        scans: 0,
        tasksRun: 0,
        taskStates: {},
      };
    },
  };
});

import { runShiftCommand } from "../../src/cli.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nightops-cli-wiring-"));
  tempDirs.push(dir);
  return dir;
}

function envFor(dir: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...REQUIRED_ENV,
    NIGHTOPS_STATE_DIR: join(dir, "state"),
    NIGHTOPS_RUNS_DIR: join(dir, "runs"),
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
  captured = undefined;
  invokeScan = false;
  scanReturnedPromise = false;
  runNextReturnedPromise = false;
});

function sourceFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (entry.name.endsWith(".ts")) files.push(full);
  }
  return files;
}

describe("cli production wiring", () => {
  it("keeps the NIGHTOPS_WORKFLOW_MODULE hook and passes async callbacks", async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "workflow.mjs"),
      "export function workflowFor(task) { return { task }; }\n",
      "utf8",
    );
    invokeScan = true;
    const code = await runShiftCommand({
      cwd: dir,
      env: envFor(dir, {
        NIGHTOPS_ENV: "test",
        NIGHTOPS_WORKFLOW_MODULE: "workflow.mjs",
      }),
      clock: () => new Date("2026-12-22T00:00:00.000Z"),
      sleep: () => Promise.resolve(),
      shouldStop: () => true,
      log: () => undefined,
      errorLog: () => undefined,
    });
    expect(code).toBe(0);
    expect(captured).toBeDefined();
    expect(typeof captured?.scan).toBe("function");
    expect(typeof captured?.runNextTask).toBe("function");
    expect(scanReturnedPromise).toBe(true);
    expect(runNextReturnedPromise).toBe(true);
  });

  it("builds the production crew when no workflow module is set", async () => {
    const dir = makeTempDir();
    const code = await runShiftCommand({
      cwd: dir,
      env: envFor(dir, { NIGHTOPS_ENV: "test" }),
      clock: () => new Date("2026-12-22T00:00:00.000Z"),
      sleep: () => Promise.resolve(),
      shouldStop: () => true,
      log: () => undefined,
      errorLog: () => undefined,
    });
    expect(code).toBe(0);
    expect(captured).toBeDefined();
    expect(typeof captured?.scan).toBe("function");
    expect(typeof captured?.runNextTask).toBe("function");
    expect(runNextReturnedPromise).toBe(true);
  });

  it("removes the placeholder scan event from src", () => {
    const root = join(process.cwd(), "src");
    for (const file of sourceFiles(root)) {
      expect(readFileSync(file, "utf8")).not.toContain("scan.placeholder");
    }
  });
});