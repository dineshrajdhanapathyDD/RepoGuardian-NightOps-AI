import { validateAgentWorkflow, type ToolDefinition } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { createTempDb } from "./store-test-helpers.ts";
import type { Ledger } from "../../src/store/ledger.ts";
import {
  buildScanTriageWorkflow,
  type ScanTriageDeps,
} from "../../src/omega/workflows/scan-triage.ts";
import type { Finding } from "../../src/tools/prefilter.ts";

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

const secondFinding: Finding = {
  ...finding,
  key: "issue-2",
  file: "test/example.test.ts",
  line: 20,
};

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

function deps(overrides: Partial<ScanTriageDeps> = {}): ScanTriageDeps {
  const { db } = createTempDb();
  const { ledger } = ledgerSink();
  return {
    model: "echo",
    findingsLimit: 50,
    listIssues: async () => ({ findings: [finding], total: 1, truncated: false }),
    db,
    ledger,
    repo: "octo/repo",
    shiftId: "shift_1",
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

function triageJson(entries: { key: string; risk: string; priority: number }[]): string {
  return JSON.stringify({ ranked: entries });
}

describe("scan-triage workflow", () => {
  it("has the required graph, one output node, and valid edges", () => {
    const bundle = buildScanTriageWorkflow(deps());
    const ids = bundle.workflow.nodes.map((node) => node.id);
    expect(ids).toEqual([
      "input",
      "scout_sonar",
      "prefilter",
      "triage",
      "enqueue",
      "final",
    ]);
    expect(bundle.workflow.outputNodeId).toBe("final");
    expect(
      bundle.workflow.edges.some(
        (edge) => edge.source === "scout_sonar" && edge.target === "prefilter",
      ),
    ).toBe(true);
    expect(
      bundle.workflow.edges.some(
        (edge) => edge.source === "enqueue" && edge.target === "final",
      ),
    ).toBe(true);
    expect(validateAgentWorkflow(bundle.workflow).filter((i) => i.severity === "error")).toEqual(
      [],
    );

    const scout = bundle.workflow.nodes.find((node) => node.id === "scout_sonar");
    expect(scout?.config?.retry).toMatchObject({ maxAttempts: 3, backoffMs: 2000 });
    expect(scout?.config?.timeout).toBe(5 * 60_000);
    const triage = bundle.workflow.nodes.find((node) => node.id === "triage");
    expect(triage?.config?.input).toBe("{{nodes.prefilter.content.prompt}}");
    expect(bundle.agentForNode("triage")).toBe("Triage");
    expect(bundle.agentForNode("enqueue")).toBe("Scout");
    expect(bundle.agents).toHaveLength(1);
  });

  it("scouts Sonar with the configured limit", async () => {
    let seenLimit: number | undefined;
    const bundle = buildScanTriageWorkflow(
      deps({
        findingsLimit: 7,
        listIssues: async (options) => {
          seenLimit = options?.maxIssues;
          return { findings: [], total: 0, truncated: false };
        },
      }),
    );
    const output = await runTool<{ total: number; findingsJson: string }>(
      toolNamed(bundle.tools, "sonar_scan"),
      {},
    );
    expect(seenLimit).toBe(7);
    expect(output.total).toBe(0);
  });

  it("prefilters, prioritizes lib over test, and builds a compact prompt", async () => {
    const bundle = buildScanTriageWorkflow(deps());
    const output = await runTool<{
      candidatesJson: string;
      prompt: string;
      total: number;
    }>(toolNamed(bundle.tools, "prefilter_findings"), {
      findingsJson: JSON.stringify([secondFinding, finding]),
      total: 2,
      truncated: false,
    });
    const candidates = JSON.parse(output.candidatesJson) as Finding[];
    expect(candidates.map((entry) => entry.key)).toEqual(["issue-1", "issue-2"]);
    expect(output.prompt).not.toContain("Fix this");
    expect(output.total).toBe(2);
  });

  it("enqueues once, never enqueues high risk, and honors the shift cap", async () => {
    const { db } = createTempDb();
    const { ledger, events } = ledgerSink();
    const base = deps({ db, ledger, maxTasksPerShift: 2 });
    const bundle = buildScanTriageWorkflow(base);
    const enqueue = toolNamed(bundle.tools, "enqueue_tasks");
    const input = {
      triageJson: triageJson([{ key: finding.key, risk: "low", priority: 1 }]),
      candidatesJson: JSON.stringify([finding]),
      skippedJson: "[]",
      total: 1,
    };

    const first = await runTool<{ queued: number; skipped: number; total: number }>(
      enqueue,
      input,
    );
    expect(first).toEqual({ queued: 1, skipped: 0, total: 1 });
    const second = await runTool<{ queued: number; skipped: number; total: number }>(
      enqueue,
      input,
    );
    expect(second.queued).toBe(0);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM tasks").get() as { count: number },
    ).toEqual({ count: 1 });
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM findings").get() as { count: number },
    ).toEqual({ count: 1 });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "triage.skipped" }),
      ]),
    );

    const high = await runTool<{ queued: number }>(
      enqueue,
      {
        ...input,
        triageJson: triageJson([{ key: finding.key, risk: "high", priority: 1 }]),
      },
    );
    expect(high.queued).toBe(0);

    const capped = buildScanTriageWorkflow(
      deps({ db: createTempDb().db, ledger, maxTasksPerShift: 1 }),
    );
    const cappedResult = await runTool<{ queued: number; skipped: number }>(
      toolNamed(capped.tools, "enqueue_tasks"),
      {
        triageJson: triageJson([
          { key: finding.key, risk: "low", priority: 1 },
          { key: secondFinding.key, risk: "low", priority: 2 },
        ]),
        candidatesJson: JSON.stringify([finding, secondFinding]),
        skippedJson: "[]",
        total: 2,
      },
    );
    expect(cappedResult.queued).toBe(1);
    expect(cappedResult.skipped).toBe(1);
  });

  it("falls back to deterministic triage when model output is invalid", async () => {
    const { db } = createTempDb();
    const { ledger, events } = ledgerSink();
    const bundle = buildScanTriageWorkflow(deps({ db, ledger }));
    const result = await runTool<{ queued: number }>(
      toolNamed(bundle.tools, "enqueue_tasks"),
      {
        triageJson: "not json",
        candidatesJson: JSON.stringify([finding]),
        skippedJson: "[]",
        total: 1,
      },
    );
    expect(result.queued).toBe(1);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "triage.fallback" }),
      ]),
    );
  });
});