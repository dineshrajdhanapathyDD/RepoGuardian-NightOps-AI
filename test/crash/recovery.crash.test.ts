import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { migrate, openDb } from "../../src/store/db.ts";
import type { LedgerEvent } from "../../src/store/ledger.ts";
import { getTask, insertTaskIfAbsent } from "../../src/store/repos.ts";
import type { Db } from "../../src/store/sqlite.ts";

const cliPath = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const fixturePath = fileURLToPath(new URL("../fixtures/toy-workflow.ts", import.meta.url));
const TASK_ID = "task-crash";

const tempDirs: string[] = [];
const children = new Set<ChildProcess>();

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function effectSteps(file: string): string[] {
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      try {
        return (JSON.parse(line) as { step: string }).step;
      } catch {
        return undefined; // a line observed mid-append
      }
    })
    .filter((step): step is string => step !== undefined);
}

function countStep(file: string, step: string): number {
  return effectSteps(file).filter((entry) => entry === step).length;
}

function readEvents(runsDir: string): LedgerEvent[] {
  if (!existsSync(runsDir)) {
    return [];
  }
  const events: LedgerEvent[] = [];
  for (const name of readdirSync(runsDir)) {
    if (!name.endsWith(".jsonl")) {
      continue;
    }
    for (const line of readFileSync(join(runsDir, name), "utf8").split("\n")) {
      if (line.trim() === "") {
        continue;
      }
      try {
        events.push(JSON.parse(line) as LedgerEvent);
      } catch {
        // a concurrently appended line can be observed mid-write
      }
    }
  }
  return events;
}

function withDb<T>(dbPath: string, fn: (db: Db) => T): T {
  const db = openDb(dbPath, { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  message: string,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(message);
    }
    await delay(50);
  }
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

function startShift(
  cwd: string,
  env: NodeJS.ProcessEnv,
): { child: ChildProcess; output: () => string } {
  let output = "";
  const child = spawn(process.execPath, [cliPath, "shift"], {
    cwd,
    env,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return { child, output: () => output };
}

function testEnv(temp: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NIGHTOPS_ENV: "test",
    NIGHTOPS_STATE_DIR: join(temp, "state"),
    NIGHTOPS_RUNS_DIR: join(temp, "runs"),
    NIGHTOPS_WORKFLOW_MODULE: fixturePath,
    TOY_EFFECTS: join(temp, "effects.jsonl"),
    SHIFT_DURATION_HOURS: "0.05",
    SCAN_INTERVAL_MIN: "60",
    TARGET_REPO: "test/test",
    GITHUB_TOKEN: "test-token-not-real",
    SONAR_TOKEN: "test-token-not-real",
    SONAR_ORG: "test-org",
    SONAR_PROJECT_KEY: "test-project",
    NIGHT_MODEL: "bedrock:test-model",
    NIGHTOPS_GIT_NAME: "Test",
    NIGHTOPS_GIT_EMAIL: "test@example.com",
  };
}

afterAll(() => {
  for (const child of children) {
    child.kill();
  }
  children.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("crash recovery", () => {
  it("resumes a hard-killed shift without repeating completed steps", async () => {
    const temp = mkdtempSync(join(tmpdir(), "nightops-crash-"));
    tempDirs.push(temp);
    const dbPath = join(temp, "state", "nightops.db");
    const effectsFile = join(temp, "effects.jsonl");
    const runsDir = join(temp, "runs");

    const db = openDb(dbPath);
    migrate(db);
    insertTaskIfAbsent(db, {
      id: TASK_ID,
      idemKey: "crash:1",
      title: "Crash test task",
      state: "queued",
      priority: 1,
      createdAt: new Date().toISOString(),
    });
    db.close();

    const firstEnv = testEnv(temp);
    firstEnv.TOY_HANG = "1";
    const first = startShift(temp, firstEnv);
    await waitFor(() => countStep(effectsFile, "toy_b") >= 1, 30_000, "toy_b never ran");
    const firstPid = first.child.pid;
    if (firstPid === undefined) {
      throw new Error("first child pid missing");
    }
    first.child.kill();
    await waitForExit(first.child);

    const stateAfterKill = withDb(dbPath, (reader) => getTask(reader, TASK_ID)?.state);
    expect(stateAfterKill).toBe("running");

    const secondEnv = testEnv(temp);
    delete secondEnv.TOY_HANG;
    const second = startShift(temp, secondEnv);
    await waitFor(
      () => withDb(dbPath, (reader) => getTask(reader, TASK_ID)?.state) === "done",
      60_000,
      `task did not reach done; child output:\n${second.output()}`,
    );
    second.child.kill();
    await waitForExit(second.child);

    expect(countStep(effectsFile, "toy_a")).toBe(1);
    expect(countStep(effectsFile, "toy_b")).toBe(2);
    expect(countStep(effectsFile, "toy_c")).toBe(1);

    const events = readEvents(runsDir);
    const startedIndex = events.findIndex((event) => event.event === "recovery.started");
    const resumedIndex = events.findIndex((event) => event.event === "recovery.task_resumed");
    const completedIndex = events.findIndex((event) => event.event === "recovery.completed");
    expect(startedIndex).toBeGreaterThanOrEqual(0);
    expect(resumedIndex).toBeGreaterThan(startedIndex);
    expect(completedIndex).toBeGreaterThan(resumedIndex);
    expect(events[resumedIndex]?.data).toMatchObject({
      nextNodeIds: expect.arrayContaining(["toy_b"]),
    });

    const oldProcess = withDb(dbPath, (reader) =>
      reader.prepare("SELECT status FROM processes WHERE pid = ?").get(firstPid),
    ) as { status: string } | undefined;
    expect(oldProcess?.status).toBe("crashed");

    const effectsBeforeThird = readFileSync(effectsFile, "utf8");
    const resumedBeforeThird = readEvents(runsDir).filter(
      (event) => event.event === "recovery.task_resumed",
    ).length;

    const thirdEnv = testEnv(temp);
    delete thirdEnv.TOY_HANG;
    const third = startShift(temp, thirdEnv);
    const thirdPid = third.child.pid;
    if (thirdPid === undefined) {
      throw new Error("third child pid missing");
    }
    await waitFor(
      () =>
        withDb(dbPath, (reader) =>
          reader.prepare("SELECT 1 AS present FROM processes WHERE pid = ?").get(thirdPid),
        ) !== undefined,
      30_000,
      `third start did not reach the shift loop; child output:\n${third.output()}`,
    );
    await delay(500);
    third.child.kill();
    await waitForExit(third.child);

    expect(readFileSync(effectsFile, "utf8")).toBe(effectsBeforeThird);
    expect(
      readEvents(runsDir).filter((event) => event.event === "recovery.task_resumed"),
    ).toHaveLength(resumedBeforeThird);
  }, 120_000);
});