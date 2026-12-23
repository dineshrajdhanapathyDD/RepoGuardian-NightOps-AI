import { describe, expect, it } from "vitest";
import { ConfigError } from "../../src/config.ts";
import type { ShiftConfig } from "../../src/config.ts";
import {
  createCrew,
  loadFindingsForTask,
  openPrFiles,
  openPrFindingKeys,
} from "../../src/conductor/crew.ts";
import type { Ledger } from "../../src/store/ledger.ts";
import { insertTaskIfAbsent } from "../../src/store/repos.ts";
import type { TaskRow } from "../../src/store/repos.ts";
import { isNightopsRef } from "../../src/guards/branch-policy.ts";
import { createTempDb } from "./store-test-helpers.ts";

const config: ShiftConfig = {
  targetRepo: "octo/repo",
  githubToken: "test-token-not-real",
  sonarHost: "https://sonarcloud.io",
  sonarToken: "test-token-not-real",
  sonarOrg: "octo",
  sonarProjectKey: "project",
  nightModel: "echo",
  tirionBin: "tirion",
  tirionVortexCloud: "eu",
  testCmd: "npm test",
  installCmd: "npm ci",
  prefilterOnlyRules: [],
  prefilterDeniedRules: [],
  shiftDurationHours: 7,
  scanIntervalMin: 15,
  maxTasksPerShift: 40,
  maxAttemptsPerTask: 1,
  maxDiffLines: 80,
  maxFiles: 3,
  sonarWaitMin: 20,
  tirionTimeoutS: 1200,
  tirionMaxRequests: 40,
  nightopsGitName: "NightOps",
  nightopsGitEmail: "nightops@example.invalid",
  dashboardPort: 4173,
};

const ledger: Pick<Ledger, "write"> = { write: () => undefined };

function task(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: "task_abcdef12",
    idem_key: "idem",
    shift_id: "shift_1",
    finding_keys: JSON.stringify(["issue-1"]),
    title: "Fix rule in lib/a.ts",
    priority: 1,
    risk: "low",
    state: "queued",
    attempts: 0,
    branch: null,
    pr_number: null,
    head_sha: null,
    base_sha: "base-sha",
    lease_owner: null,
    lease_expires_at: null,
    created_at: null,
    updated_at: null,
    last_error: null,
    ...overrides,
  };
}

describe("createCrew", () => {
  it("refuses an unsafe test command with ConfigError", () => {
    const { db } = createTempDb();
    expect(() =>
      createCrew({
        config: { ...config, testCmd: "rm -rf /" },
        stateDir: "state",
        db,
        ledger,
        clock: () => new Date(),
        redact: (value) => value,
      }),
    ).toThrow(ConfigError);
  });

  it("builds scan and repair bundles and a safe git group", () => {
    const { db } = createTempDb();
    const crew = createCrew({
      config,
      stateDir: "state",
      db,
      ledger,
      clock: () => new Date("2026-12-22T00:00:00.000Z"),
      redact: (value) => value,
    });
    const scan = crew.scanWorkflowFor("shift_1");
    expect(scan.workflow.id).toBe("scan-triage");
    const repair = crew.repairWorkflowFor(task());
    expect(repair.workflow.id).toBe("repair-task");
    expect(repair.input).toEqual({ taskId: "task_abcdef12" });

    const group = crew.gitGroupFor(task());
    expect(isNightopsRef(group.branchName)).toBe(true);
    expect(group.worktreeRoot).toContain("work");
    expect(group.baseSha).toBe("base-sha");
  });

  it("loads findings in task order", () => {
    const { db } = createTempDb();
    db.prepare(
      `INSERT INTO findings(key, shift_id, rule, type, severity, file, line, message, effort_min, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("issue-1", "shift_1", "rule", "BUG", "MAJOR", "lib/a.ts", 1, "m", 5, "queued");
    const found = loadFindingsForTask(db, task());
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ key: "issue-1", file: "lib/a.ts" });
  });

  it("treats a failed task with a PR as open and lists its files", () => {
    const { db } = createTempDb();
    const insertFinding = db.prepare(
      `INSERT INTO findings(key, shift_id, rule, type, severity, file, line, message, effort_min, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertFinding.run("issue-1", "shift_1", "r", "BUG", "MAJOR", "lib/a.ts", 3, "m", 5, "queued");
    insertFinding.run("issue-2", "shift_1", "r", "BUG", "MAJOR", "lib/b.ts", 4, "m", 5, "queued");
    insertFinding.run("issue-3", "shift_1", "r", "BUG", "MAJOR", "lib/c.ts", 5, "m", 5, "queued");
    const rows: [string, string, number | null, string][] = [
      ["t1", "failed", 2, "issue-1"],
      ["t2", "abandoned", 3, "issue-2"],
      ["t3", "queued", null, "issue-3"],
    ];
    for (const [id, state, pr, key] of rows) {
      insertTaskIfAbsent(db, { id, idemKey: `${id}-idem`, shiftId: "shift_1", title: id, state });
      db.prepare("UPDATE tasks SET pr_number = ?, finding_keys = ? WHERE id = ?").run(
        pr,
        JSON.stringify([key]),
        id,
      );
    }
    expect([...openPrFindingKeys(db)]).toEqual(["issue-1"]);
    expect([...openPrFiles(db)].sort()).toEqual(["lib/a.ts", "lib/c.ts"]);
  });

  it("returns no open PR files on an empty store", () => {
    const { db } = createTempDb();
    expect(openPrFiles(db).size).toBe(0);
  });

  it("dedupes enqueued tasks through the scan bundle", async () => {
    const { db } = createTempDb();
    const crew = createCrew({
      config: { ...config, maxTasksPerShift: 1, maxAttemptsPerTask: 2 },
      stateDir: "state",
      db,
      ledger,
      clock: () => new Date("2026-12-22T00:00:00.000Z"),
      redact: (value) => value,
    });
    insertTaskIfAbsent(db, {
      id: "existing",
      idemKey: "existing-idem",
      shiftId: "shift_1",
      title: "existing",
      state: "queued",
    });
    const enqueue = crew
      .scanWorkflowFor("shift_1")
      .tools.find((tool) => tool.name === "enqueue_tasks");
    if (enqueue === undefined) throw new Error("enqueue tool missing");
    const input = {
      triageJson: JSON.stringify({
        ranked: [
          { key: "issue-1", risk: "low", priority: 1 },
          { key: "issue-2", risk: "low", priority: 2 },
        ],
      }),
      candidatesJson: JSON.stringify([
        {
          key: "issue-1",
          rule: "rule",
          type: "BUG",
          severity: "MAJOR",
          file: "lib/a.ts",
          message: "m",
        },
        {
          key: "issue-2",
          rule: "rule",
          type: "BUG",
          severity: "MAJOR",
          file: "lib/b.ts",
          message: "m",
        },
      ]),
      skippedJson: "[]",
      total: 2,
    };
    const first = (await enqueue.execute(input as never, {} as never)) as {
      queued: number;
      skipped: number;
    };
    expect(first.queued).toBe(0);
    expect(first.skipped).toBe(2);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM tasks").get() as { count: number },
    ).toEqual({ count: 1 });
  });
});

describe("production git group", () => {
  it("clones from the configured target repository over https", () => {
    const { db } = createTempDb();
    const crew = createCrew({
      config,
      db,
      ledger: ledger as Ledger,
      clock: () => new Date("2026-12-22T00:00:00.000Z"),
      redact: (value) => value,
      stateDir: "state-test",
    } as Parameters<typeof createCrew>[0]);
    const group = crew.gitGroupFor(task());
    expect(group.remoteUrl).toBe("https://github.com/octo/repo.git");
    expect(group.cacheDir).toContain("cache");
    expect(group.remoteUrl).not.toContain("test-token-not-real");
  });
});