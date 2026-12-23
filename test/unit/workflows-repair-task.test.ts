import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateAgentWorkflow, type ToolDefinition } from "@future-agi/omega-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDb } from "./store-test-helpers.ts";
import { claim, complete } from "../../src/store/effects.ts";
import type { Ledger } from "../../src/store/ledger.ts";
import {
  attempts,
  baselines,
  insertTaskIfAbsent,
  tasks,
} from "../../src/store/repos.ts";
import type { TaskRow } from "../../src/store/repos.ts";
import {
  buildRepairTaskWorkflow,
  type RepairClients,
  type RepairTaskDeps,
} from "../../src/omega/workflows/repair-task.ts";
import { buildGuardianPrompt, type GuardianFacts } from "../../src/omega/agents/guardian.ts";
import type { Finding } from "../../src/tools/prefilter.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const finding: Finding = {
  key: "issue-1",
  rule: "typescript:S1234",
  type: "BUG",
  severity: "MAJOR",
  file: "lib/example.ts",
  line: 12,
  message: "Fix this",
  effortMin: 5,
};

function taskRow(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: "task_1",
    idem_key: "idem_1",
    shift_id: "shift_1",
    finding_keys: JSON.stringify([finding.key]),
    title: "Fix typescript:S1234 in lib/example.ts",
    priority: 1,
    risk: "low",
    state: "queued",
    attempts: 0,
    branch: "nightops/fix-1",
    pr_number: null,
    head_sha: null,
    base_sha: null,
    lease_owner: null,
    lease_expires_at: null,
    created_at: "2026-12-22T00:00:00.000Z",
    updated_at: "2026-12-22T00:00:00.000Z",
    last_error: null,
    ...overrides,
  };
}

function ledgerSink(): { ledger: Pick<Ledger, "write">; events: unknown[] } {
  const events: unknown[] = [];
  return {
    events,
    ledger: {
      write(event) {
        events.push(event);
      },
    },
  };
}

interface FakeGithub {
  getPull: ReturnType<typeof vi.fn>;
  ensureDraftPull: ReturnType<typeof vi.fn>;
  markReady: ReturnType<typeof vi.fn>;
  ensureComment: ReturnType<typeof vi.fn>;
  closePull: ReturnType<typeof vi.fn>;
  getCommitChecks?: ReturnType<typeof vi.fn>;
  getRepo?: ReturnType<typeof vi.fn>;
  getBranchSha?: ReturnType<typeof vi.fn>;
}

function fakeClients(overrides: { github?: Partial<FakeGithub>; gate?: unknown } = {}): {
  clients: RepairClients;
  github: FakeGithub;
} {
  const github: FakeGithub = {
    getPull: vi.fn(async () => ({ headSha: "head-sha" })),
    ensureDraftPull: vi.fn(async () => ({
      pull: { number: 7, nodeId: "n", state: "open", draft: true, headSha: "head-sha", headRef: "b", baseRef: "main", htmlUrl: "" },
      created: true,
    })),
    markReady: vi.fn(async () => ({ changed: true })),
    ensureComment: vi.fn(async () => ({ posted: true })),
    closePull: vi.fn(async () => undefined),
    ...overrides.github,
  };
  const clients: RepairClients = {
    gitGroup: {
      worktreeRoot: join(process.cwd(), "state", "work"),
      cacheDir: join(process.cwd(), "state", "cache"),
      baseSha: "base-sha",
      branchName: "nightops/fix-1",
      baseBranch: "main",
    },
    github: github as unknown as RepairClients["github"],
    sonar: {
      awaitGate: vi.fn(async () =>
        overrides.gate ?? {
          status: "OK",
          revision: "head-sha",
          conditions: [],
          newIssues: [],
          fetchedAt: "2026-12-22T00:00:00.000Z",
          reason: "ok",
        },
      ),
    } as unknown as RepairClients["sonar"],
  };
  return { clients, github };
}

function makeDeps(overrides: Partial<RepairTaskDeps> = {}): RepairTaskDeps {
  const { db } = createTempDb();
  const { ledger } = ledgerSink();
  const { clients } = fakeClients();
  return {
    task: taskRow(),
    findings: [finding],
    ruleName: finding.rule,
    ruleDescription: "Rule description",
    model: "echo",
    maxAttempts: 1,
    maxDiffLines: 80,
    maxFiles: 3,
    sonarWaitMinutes: 20,
    tirionTimeoutS: 1200,
    tirionMaxRequests: 40,
    testCommand: "npm test",
    clients,
    ledger,
    db,
    redact: (value) => value,
    clock: () => new Date("2026-12-22T00:00:00.000Z"),
    ...overrides,
  };
}

async function runTool<T>(tool: ToolDefinition, input: unknown): Promise<T> {
  const output = await tool.execute(input as never, {} as never);
  return output as T;
}

function toolNamed(tools: readonly ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((tool) => tool.name === name);
  if (found === undefined) throw new Error(`missing tool ${name}`);
  return found;
}

type CommandOutput = {
  omegaCommand: {
    goto: string[];
    update: { taskState: string; [key: string]: unknown };
  };
};

function commandUpdate(output: unknown): CommandOutput["omegaCommand"]["update"] {
  return (output as CommandOutput).omegaCommand.update;
}

function facts(overrides: Partial<GuardianFacts> = {}): GuardianFacts {
  return {
    findingKeys: [finding.key],
    testsPassed: true,
    testsSummary: "Tests passed",
    regressions: [],
    scopeOk: true,
    scopeViolations: [],
    gateStatus: "OK",
    gateRevisionMatchesHead: true,
    gateConditions: [],
    newIssuesCount: 0,
    attempt: 1,
    maxAttempts: 1,
    ...overrides,
  };
}

describe("repair-task workflow", () => {
  it("never templates through .content of a decision node (decision output is unwrapped)", () => {
    const bundle = buildRepairTaskWorkflow(makeDeps());
    const decisionIds = bundle.workflow.nodes
      .filter((node) => node.kind === "decision")
      .map((node) => node.id);
    expect(decisionIds).toEqual(expect.arrayContaining(["route", "decide"]));
    const serialized = JSON.stringify(bundle.workflow.nodes);
    for (const id of decisionIds) {
      expect(serialized).not.toContain(`nodes.${id}.content`);
    }
    const markReady = bundle.workflow.nodes.find((node) => node.id === "mark_ready");
    expect(JSON.stringify(markReady)).toContain("nodes.guardian_rule.content.prNumber");
  });

  it("has the required graph, branches, timeouts, and one valid output node", () => {
    const bundle = buildRepairTaskWorkflow(makeDeps());
    const ids = bundle.workflow.nodes.map((node) => node.id);
    for (const required of [
      "input",
      "prepare_worktree",
      "baseline_tests",
      "tirion_fix",
      "local_verify",
      "route",
      "publish",
      "await_sonar",
      "guardian",
      "decide",
      "mark_ready",
      "record_retry",
      "close_pr",
      "final",
    ]) {
      expect(ids).toContain(required);
    }
    expect(bundle.workflow.outputNodeId).toBe("final");
    expect(ids.filter((id) => id === "final")).toHaveLength(1);
    expect(validateAgentWorkflow(bundle.workflow).filter((i) => i.severity === "error")).toEqual(
      [],
    );

    const byId = new Map(bundle.workflow.nodes.map((node) => [node.id, node]));
    expect(byId.get("tirion_fix")?.config?.timeout).toBe(1200 * 1000 + 30_000);
    expect(byId.get("await_sonar")?.config?.timeout).toBe(20 * 60_000 + 60_000);
    for (const id of [
      "prepare_worktree",
      "baseline_tests",
      "local_verify",
      "publish",
      "mark_ready",
      "record_retry",
      "close_pr",
    ]) {
      expect(byId.get(id)?.config?.timeout).toBe(5 * 60_000);
    }
    for (const id of ["tirion_fix", "publish", "await_sonar", "mark_ready"]) {
      expect(byId.get(id)?.config?.retry).toMatchObject({ maxAttempts: 1 });
    }
    for (const node of bundle.workflow.nodes) {
      const retry = node.config?.retry;
      if (typeof retry === "object" && retry !== null && "maxAttempts" in retry) {
        expect(retry.maxAttempts).toBe(1);
      }
    }

    const branch = (source: string, target: string, equals: string): boolean =>
      bundle.workflow.edges.some(
        (edge) =>
          edge.source === source &&
          edge.target === target &&
          edge.kind === "branch" &&
          edge.condition?.path === "output.decision" &&
          edge.condition.equals === equals,
      );
    expect(branch("route", "publish", "publish")).toBe(true);
    expect(branch("route", "record_retry", "local_fail")).toBe(true);
    expect(branch("route", "close_pr", "abandon")).toBe(true);
    expect(branch("decide", "mark_ready", "accept")).toBe(true);
    expect(branch("decide", "record_retry", "retry")).toBe(true);
    expect(branch("decide", "close_pr", "abandon")).toBe(true);
    expect(
      bundle.workflow.edges.some(
        (edge) => edge.source === "record_retry" && edge.target === "final",
      ),
    ).toBe(true);
    expect(
      bundle.workflow.edges.some(
        (edge) => edge.source === "close_pr" && edge.target === "final",
      ),
    ).toBe(true);
    expect(bundle.agentForNode("guardian")).toBe("Guardian");
    expect(bundle.agentForNode("tirion_fix")).toBe("Fixer");
    expect(bundle.agentForNode("publish")).toBe("Publisher");
  });

  it("routes needs_human and retry_later without running tests", async () => {
    const deps = makeDeps();
    const bundle = buildRepairTaskWorkflow(deps);
    const localVerify = toolNamed(bundle.tools, "local_verify");
    const human = await runTool<Record<string, unknown>>(localVerify, {
      tirionAction: "needs_human",
      tirionReason: "permission_fail",
      baseSha: "base",
      worktree: "/tmp/work",
    });
    expect(human).toMatchObject({
      decision: "needs_human",
      taskState: "needs_human",
    });

    const retryDeps = makeDeps();
    const retry = await runTool<Record<string, unknown>>(
      toolNamed(buildRepairTaskWorkflow(retryDeps).tools, "local_verify"),
      {
        tirionAction: "retry_later",
        tirionReason: "connection_lost",
        baseSha: "base",
        worktree: "/tmp/work",
      },
    );
    expect(retry).toMatchObject({
      decision: "retry_later",
      taskState: "queued",
      retryable: true,
      consumeAttempt: false,
    });
  });

  it("reconciles prepared worktrees from the effects ledger", async () => {
    const deps = makeDeps();
    const idemKey = "worktree:task_1:1";
    const claimed = claim(deps.db, {
      idemKey,
      kind: "git.prepare_worktree",
      taskId: "task_1",
      request: {},
      now: "2026-12-22T00:00:00.000Z",
    });
    expect(claimed.status).toBe("claimed");
    complete(deps.db, idemKey, {
      worktree: "/tmp/work/task_1",
      baseSha: "base-sha",
      branchName: "nightops/fix-1",
      baseBranch: "main",
    }, "2026-12-22T00:00:00.000Z");

    const bundle = buildRepairTaskWorkflow(deps);
    const output = await runTool<Record<string, unknown>>(
      toolNamed(bundle.tools, "prepare_worktree"),
      {},
    );
    expect(output).toMatchObject({ baseSha: "base-sha", branchName: "nightops/fix-1" });
  });

  it("reuses a cached baseline without running the test command", async () => {
    const deps = makeDeps({ testCommand: "npm test" });
    baselines.put(deps.db, {
      baseSha: "base-sha",
      testCmd: "npm test",
      passed: 1,
      failingJson: JSON.stringify({ failingNames: [], summaryLine: "ok" }),
      ranAt: "2026-12-22T00:00:00.000Z",
    });
    const bundle = buildRepairTaskWorkflow(deps);
    const output = await runTool<Record<string, unknown>>(
      toolNamed(bundle.tools, "baseline_tests"),
      { baseSha: "base-sha", worktree: "/tmp/work" },
    );
    expect(output).toMatchObject({ passed: true, baselineKnown: true, cached: true });
  });

  it("reuses a Tirion result file after an interrupted run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nightops-tirion-"));
    tempDirs.push(dir);
    const deps = makeDeps({ tirion: { resultDir: dir } });
    attempts.create(deps.db, {
      id: "attempt_1",
      taskId: "task_1",
      n: 1,
      startedAt: "2026-12-22T00:00:00.000Z",
    });
    const idemKey = "tirion:task_1:1";
    claim(deps.db, {
      idemKey,
      kind: "tirion.fix",
      taskId: "task_1",
      request: {},
      now: "2026-12-22T00:00:00.000Z",
    });
    writeFileSync(
      join(dir, "task_1-1.json"),
      JSON.stringify({
        session_id: "sess_1",
        outcome: { status: "completed" },
        exit_code: 0,
        exit_classification: "success",
        final_text: "done",
      }),
      "utf8",
    );
    const bundle = buildRepairTaskWorkflow(deps);
    const output = await runTool<Record<string, unknown>>(
      toolNamed(bundle.tools, "tirion_fix"),
      { baseSha: "base-sha", worktree: "/tmp/work" },
    );
    expect(output).toMatchObject({ action: "ok", sessionId: "sess_1" });
  });

  it("records gate results and builds guardian facts from the gate", async () => {
    const deps = makeDeps();
    const bundle = buildRepairTaskWorkflow(deps);
    const output = await runTool<Record<string, unknown>>(
      toolNamed(bundle.tools, "await_sonar"),
      {
        prNumber: 7,
        headSha: "head-sha",
        testsPassed: true,
        testsSummary: "Tests passed",
        regressionsJson: "[]",
        scopeOk: true,
        scopeViolationsJson: "[]",
      },
    );
    expect(output).toMatchObject({
      gateStatus: "OK",
      revision: "head-sha",
      prNumber: 7,
      newIssuesCount: 0,
    });
    const row = deps.db
      .prepare("SELECT status, revision FROM gate_results WHERE task_id = ?")
      .get("task_1") as { status: string; revision: string };
    expect(row).toEqual({ status: "OK", revision: "head-sha" });
    const factsJson = (output as { factsJson: string }).factsJson;
    expect(factsJson).toContain("gateRevisionMatchesHead");
  });

  it("applies the guardian safety rule instead of the raw model verdict", async () => {
    const deps = makeDeps({ maxAttempts: 3 });
    attempts.create(deps.db, {
      id: "attempt_1",
      taskId: "task_1",
      n: 1,
      startedAt: "2026-12-22T00:00:00.000Z",
    });
    const bundle = buildRepairTaskWorkflow(deps);
    const unsafe = facts({ testsPassed: false, scopeOk: false });
    const output = await runTool<Record<string, unknown>>(
      toolNamed(bundle.tools, "guardian_rule"),
      {
        factsJson: buildGuardianPrompt(unsafe),
        guardianText: JSON.stringify({ verdict: "accept", reasons: ["looks good"] }),
        prNumber: 7,
        headSha: "head-sha",
        gateStatus: "OK",
        conditionsJson: "[]",
        newIssuesCount: 0,
      },
    );
    expect(output.decision).not.toBe("accept");
    expect(["retry", "abandon"]).toContain(output.decision);
    expect(output.feedbackForFixer).toBeNull();
  });

  it("keeps the PR a draft by default and posts the gate comment", async () => {
    const { clients, github } = fakeClients();
    const deps = makeDeps({ clients });
    const bundle = buildRepairTaskWorkflow(deps);
    const output = await runTool<unknown>(toolNamed(bundle.tools, "mark_ready"), {
      prNumber: 7,
      headSha: "head-sha",
      gateStatus: "OK",
      conditionsJson: "[]",
      newIssuesCount: 0,
    });
    expect(commandUpdate(output)).toMatchObject({ taskState: "ready_for_review", prNumber: 7 });
    expect(github.markReady).not.toHaveBeenCalled();
    expect(github.ensureComment).toHaveBeenCalled();
  });
  it("marks ready and posts the gate comment when markReadyEnabled is set", async () => {
    const { clients, github } = fakeClients();
    const deps = makeDeps({ clients, markReadyEnabled: true });
    const bundle = buildRepairTaskWorkflow(deps);
    const output = await runTool<unknown>(toolNamed(bundle.tools, "mark_ready"), {
      prNumber: 7,
      headSha: "head-sha",
      gateStatus: "OK",
      conditionsJson: JSON.stringify([
        { metric: "new_coverage", level: "OK", actual: "90", threshold: "80" },
      ]),
      newIssuesCount: 0,
    });
    expect(commandUpdate(output)).toMatchObject({
      taskState: "ready_for_review",
      prNumber: 7,
      headSha: "head-sha",
      gateStatus: "OK",
    });
    expect(github.markReady).toHaveBeenCalledWith({
      number: 7,
      expectedHeadSha: "head-sha",
    });
    expect(github.ensureComment).toHaveBeenCalled();
  });

  it("records retry state and abandons after the attempt budget", async () => {
    const { db } = createTempDb();
    insertTaskIfAbsent(db, {
      id: "task_1",
      idemKey: "idem_1",
      shiftId: "shift_1",
      title: "t",
      state: "running",
      attempts: 0,
    });
    const deps = makeDeps({ db, maxAttempts: 2 });
    const bundle = buildRepairTaskWorkflow(deps);
    const first = await runTool<unknown>(toolNamed(bundle.tools, "record_retry"), {});
    expect(commandUpdate(first)).toMatchObject({
      taskState: "failed",
      retryable: true,
      attemptsUsed: 1,
    });
    const second = await runTool<unknown>(toolNamed(bundle.tools, "record_retry"), {});
    expect(commandUpdate(second)).toMatchObject({
      taskState: "abandoned",
      retryable: false,
    });
    expect(tasks.get(db, "task_1")?.attempts).toBe(2);
  });

  it("closes a PR with an abandon reason", async () => {
    const { db } = createTempDb();
    insertTaskIfAbsent(db, {
      id: "task_1",
      idemKey: "idem_1",
      shiftId: "shift_1",
      title: "t",
      state: "running",
      attempts: 1,
      prNumber: 7,
      headSha: "head-sha",
    });
    const { clients, github } = fakeClients();
    const deps = makeDeps({ db, clients, task: tasks.get(db, "task_1") ?? taskRow() });
    const bundle = buildRepairTaskWorkflow(deps);
    const output = await runTool<unknown>(toolNamed(bundle.tools, "close_pr"), {});
    expect(commandUpdate(output)).toMatchObject({
      taskState: "abandoned",
      prNumber: 7,
    });
    expect(github.closePull).toHaveBeenCalledWith(7);
    expect(github.ensureComment).toHaveBeenCalled();
  });
});