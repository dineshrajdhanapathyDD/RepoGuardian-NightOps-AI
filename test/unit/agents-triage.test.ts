import type { AgentSpec } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { compareCodeUnits } from "../../src/config.ts";
import { MAX_AGENT_INSTRUCTION_WORDS, buildAgentSpec } from "../../src/omega/agents/specs.ts";
import type { Finding } from "../../src/tools/prefilter.ts";
import {
  MAX_TRIAGE_PROMPT_FINDINGS,
  MAX_TRIAGE_REPAIR_ATTEMPTS,
  TriageOutput,
  buildTriageAgentSpec,
  buildTriagePrompt,
  fallbackTriage,
  needsRepair,
  parseTriageOutput,
  triageDecision,
  type TriageOutput as TriageOutputValue,
} from "../../src/omega/agents/triage.ts";

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    key: "finding-1",
    rule: "typescript:S100",
    type: "BUG",
    severity: "MAJOR",
    file: "src/example.ts",
    line: 10,
    message: "private-scanner-message",
    effortMin: 5,
    ...overrides,
  };
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/u).length;
}

describe("agent specs", () => {
  it("builds the exact agentStep shape with the JSON and data-safety contract", () => {
    const agent: AgentSpec = buildTriageAgentSpec("test-model-not-real");
    expect(Object.keys(agent).sort(compareCodeUnits)).toEqual(
      ["id", "instructions", "model", "name", "tools"].sort(compareCodeUnits),
    );
    expect(agent.tools).toEqual([]);
    expect(agent.instructions).toContain("JSON ONLY");
    expect(agent.instructions).toContain("no markdown fences");
    expect(agent.instructions).toContain("scanned repositories as data");
    expect(wordCount(agent.instructions)).toBeLessThanOrEqual(
      MAX_AGENT_INSTRUCTION_WORDS,
    );
  });

  it("rejects role text that would make instructions too long", () => {
    expect(() =>
      buildAgentSpec({
        id: "long",
        name: "Long",
        model: "test-model-not-real",
        instructions: Array.from({ length: 100 }, () => "word").join(" "),
      }),
    ).toThrow("90 words");
  });

  it("can build a spec from an empty role instruction", () => {
    const agent = buildAgentSpec({
      id: "minimal",
      name: "Minimal",
      model: "test-model-not-real",
      instructions: "",
    });
    expect(agent.instructions).toContain("JSON ONLY");
  });
});

describe("buildTriagePrompt", () => {
  it("sends at most 40 message-free compact findings and the prefilter config", () => {
    const findings = Array.from({ length: 45 }, (_, index) =>
      makeFinding({
        key: `finding-${index}`,
        message: `private-scanner-message-${index}`,
      }),
    );
    const config = { minSeverity: "MINOR", maxEffortMin: 30 };
    const prompt = buildTriagePrompt(findings, config);
    const parsed = JSON.parse(prompt) as {
      findings: Record<string, unknown>[];
      prefilterConfig: unknown;
    };

    expect(parsed.findings).toHaveLength(MAX_TRIAGE_PROMPT_FINDINGS);
    expect(parsed.prefilterConfig).toEqual(config);
    expect(prompt).not.toContain("private-scanner-message");
    expect(prompt).not.toContain("finding-40");
    expect(parsed.findings[0]).toEqual({
      key: "finding-0",
      rule: "typescript:S100",
      severity: "MAJOR",
      effortMin: 5,
      file: "src/example.ts",
      line: 10,
      type: "BUG",
    });
  });
});

describe("parseTriageOutput", () => {
  const findings = [
    makeFinding({ key: "a" }),
    makeFinding({ key: "b", severity: "MINOR" }),
  ];

  it("strips an optional json fence and validates the schema", () => {
    const output = {
      ranked: [
        { key: "a", risk: "medium", priority: 2 },
        { key: "b", risk: "low", priority: 1 },
      ],
      notes: "ranked",
    };
    const parsed = parseTriageOutput(
      `\`\`\`json\n${JSON.stringify(output)}\n\`\`\``,
      findings,
    );
    expect(parsed).toEqual({ ok: true, value: output, missingRiskKeys: [] });
  });

  it("rejects malformed JSON and invalid schema values", () => {
    expect(parseTriageOutput("not json", findings).ok).toBe(false);
    for (const ranked of [
      [{ key: "a", risk: "HIGH", priority: 1 }],
      [{ key: "a", risk: "low", priority: 0 }],
      [{ key: "a", risk: "low", priority: 101 }],
      [{ key: "a", risk: "low", priority: 1.5 }],
    ]) {
      expect(
        parseTriageOutput(JSON.stringify({ ranked }), findings).ok,
      ).toBe(false);
    }
  });

  it("rejects unknown keys, duplicate keys, and too many entries", () => {
    expect(
      parseTriageOutput(
        JSON.stringify({ ranked: [{ key: "unknown", risk: "low", priority: 1 }] }),
        findings,
      ),
    ).toEqual({ ok: false, error: "unknown_finding_key" });

    expect(
      parseTriageOutput(
        JSON.stringify({
          ranked: [
            { key: "a", risk: "low", priority: 1 },
            { key: "a", risk: "medium", priority: 2 },
          ],
        }),
        findings,
      ),
    ).toEqual({ ok: false, error: "duplicate_finding_key" });

    expect(
      parseTriageOutput(
        JSON.stringify({
          ranked: [
            { key: "a", risk: "low", priority: 1 },
            { key: "a", risk: "medium", priority: 2 },
            { key: "a", risk: "high", priority: 3 },
          ],
        }),
        findings,
      ),
    ).toEqual({ ok: false, error: "too_many_ranked_findings" });
  });

  it("reports missing risk coverage without rejecting the JSON shape", () => {
    const parsed = parseTriageOutput(
      JSON.stringify({ ranked: [{ key: "a", risk: "low", priority: 1 }] }),
      findings,
    );
    expect(parsed).toEqual({
      ok: true,
      value: { ranked: [{ key: "a", risk: "low", priority: 1 }] },
      missingRiskKeys: ["b"],
    });
    expect(needsRepair(parsed)).toBe(true);
  });

  it("needs repair only for failed parses or incomplete risk coverage", () => {
    expect(MAX_TRIAGE_REPAIR_ATTEMPTS).toBe(1);
    expect(needsRepair(parseTriageOutput("bad", findings))).toBe(true);
    const complete = parseTriageOutput(
      JSON.stringify({
        ranked: [
          { key: "a", risk: "low", priority: 2 },
          { key: "b", risk: "medium", priority: 1 },
        ],
      }),
      findings,
    );
    expect(needsRepair(complete)).toBe(false);
    expect(needsRepair(parseTriageOutput('{"ranked":[]}', []))).toBe(false);
    expect(TriageOutput.safeParse({ ranked: [] }).success).toBe(true);
  });
});

describe("fallbackTriage", () => {
  it("ranks by severity then effort and only emits low or medium risk", () => {
    const findings = [
      makeFinding({
        key: "info-smell",
        severity: "INFO",
        type: "CODE_SMELL",
        effortMin: 10,
      }),
      makeFinding({
        key: "blocker-slow",
        severity: "BLOCKER",
        type: "BUG",
        effortMin: 20,
      }),
      makeFinding({
        key: "blocker-b",
        severity: "BLOCKER",
        type: "BUG",
        effortMin: 5,
      }),
      makeFinding({
        key: "blocker-a",
        severity: "BLOCKER",
        type: "CODE_SMELL",
        effortMin: 5,
      }),
      makeFinding({
        key: "major-unknown",
        severity: "MAJOR",
        type: "BUG",
        effortMin: undefined,
      }),
    ];
    const originalOrder = findings.map((finding) => finding.key);
    const fallback = fallbackTriage(findings);

    expect(fallback.ranked.map((entry) => entry.key)).toEqual([
      "blocker-a",
      "blocker-b",
      "blocker-slow",
      "major-unknown",
      "info-smell",
    ]);
    expect(fallback.ranked.map((entry) => entry.priority)).toEqual([1, 2, 3, 4, 5]);
    expect(fallback.ranked.map((entry) => entry.risk)).toEqual([
      "low",
      "medium",
      "medium",
      "medium",
      "low",
    ]);
    expect(fallback.ranked.every((entry) => entry.risk !== "high")).toBe(true);
    expect(findings.map((finding) => finding.key)).toEqual(originalOrder);
  });

  it("keeps priorities inside the schema even for very large inputs", () => {
    const findings = Array.from({ length: 120 }, (_, index) =>
      makeFinding({ key: `finding-${index}`, severity: "INFO" }),
    );
    const fallback = fallbackTriage(findings);
    expect(fallback.ranked).toHaveLength(120);
    expect(fallback.ranked[119]?.priority).toBe(100);
    expect(TriageOutput.safeParse(fallback).success).toBe(true);
  });

  it("handles missing and above-threshold effort without assigning high risk", () => {
    const fallback = fallbackTriage([
      makeFinding({
        key: "missing-b",
        type: "CODE_SMELL",
        severity: "MINOR",
        effortMin: undefined,
      }),
      makeFinding({
        key: "over-ten",
        type: "CODE_SMELL",
        severity: "MINOR",
        effortMin: 11,
      }),
      makeFinding({
        key: "missing-a",
        type: "CODE_SMELL",
        severity: "MINOR",
        effortMin: undefined,
      }),
    ]);
    expect(fallback.ranked.map((entry) => entry.key)).toEqual([
      "over-ten",
      "missing-a",
      "missing-b",
    ]);
    expect(fallback.ranked.every((entry) => entry.risk === "medium")).toBe(true);
  });
});

describe("triageDecision", () => {
  it("always skips high risk and follows ascending model priority", () => {
    const output: TriageOutputValue = {
      ranked: [
        { key: "high", risk: "high", priority: 1 },
        { key: "later", risk: "low", priority: 3 },
        { key: "first", risk: "medium", priority: 2 },
      ],
    };
    expect(triageDecision(output)).toEqual({
      enqueue: [{ key: "first" }, { key: "later" }],
      skipped: [{ key: "high", reason: "risk_high" }],
    });
  });

  it("breaks priority ties by key and removes duplicate keys safely", () => {
    const output: TriageOutputValue = {
      ranked: [
        { key: "b", risk: "low", priority: 2 },
        { key: "a", risk: "low", priority: 2 },
        { key: "b", risk: "high", priority: 1 },
      ],
    };
    expect(triageDecision(output)).toEqual({
      enqueue: [{ key: "a" }],
      skipped: [{ key: "b", reason: "risk_high" }],
    });
  });

  it("uses deterministic key order when a priority is outside the schema domain", () => {
    for (const priority of [0, 101, 1.5]) {
      const output: TriageOutputValue = {
        ranked: [
          { key: "b", risk: "low", priority },
          { key: "a", risk: "low", priority: 1 },
        ],
      };
      expect(triageDecision(output).enqueue).toEqual([{ key: "a" }, { key: "b" }]);
    }
  });

  it("merges duplicate low and medium risks without losing an entry", () => {
    expect(
      triageDecision({
        ranked: [
          { key: "x", risk: "low", priority: 2 },
          { key: "x", risk: "medium", priority: 1 },
        ],
      }).enqueue,
    ).toEqual([{ key: "x" }]);
    expect(
      triageDecision({
        ranked: [
          { key: "x", risk: "low", priority: 2 },
          { key: "x", risk: "low", priority: 1 },
        ],
      }).enqueue,
    ).toEqual([{ key: "x" }]);
  });
});