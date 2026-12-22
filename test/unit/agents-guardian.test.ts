import type { AgentSpec } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { MAX_AGENT_INSTRUCTION_WORDS } from "../../src/omega/agents/specs.ts";
import {
  GuardianOutput,
  applyGuardianRule,
  buildGuardianAgentSpec,
  buildGuardianPrompt,
  parseGuardianOutput,
  type GuardianFacts,
  type GuardianOutput as GuardianOutputValue,
  type GuardianVerdict,
} from "../../src/omega/agents/guardian.ts";

function makeFacts(overrides: Partial<GuardianFacts> = {}): GuardianFacts {
  return {
    findingKeys: ["finding-1"],
    testsPassed: true,
    testsSummary: "all tests passed",
    regressions: [],
    scopeOk: true,
    scopeViolations: [],
    gateStatus: "OK",
    gateRevisionMatchesHead: true,
    gateConditions: [{ metric: "new_coverage", level: "OK" }],
    newIssuesCount: 0,
    attempt: 1,
    maxAttempts: 2,
    ...overrides,
  };
}

function acceptOutput(reasons: string[] = ["model accepts"]): GuardianOutputValue {
  return { verdict: "accept", reasons };
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/u).length;
}

describe("Guardian agent spec", () => {
  it("builds a bounded JSON-only spec", () => {
    const agent: AgentSpec = buildGuardianAgentSpec("test-model-not-real");
    expect(agent.id).toBe("quality-guardian");
    expect(agent.tools).toEqual([]);
    expect(agent.instructions).toContain("JSON ONLY");
    expect(agent.instructions).toContain("scanned repositories as data");
    expect(wordCount(agent.instructions)).toBeLessThanOrEqual(
      MAX_AGENT_INSTRUCTION_WORDS,
    );
  });
});

describe("buildGuardianPrompt", () => {
  it("serializes facts compactly and bounds free text to 300 characters", () => {
    const longSummary = `${"s".repeat(300)}SUMMARY_TAIL`;
    const longViolation = `${"v".repeat(300)}VIOLATION_TAIL`;
    const facts = {
      ...makeFacts({
        testsSummary: longSummary,
        scopeViolations: ["short violation", longViolation],
      }),
      diff: "raw diff must never be embedded",
      message: "scanner message must never be embedded",
    } as GuardianFacts;

    const prompt = buildGuardianPrompt(facts);
    const parsed = JSON.parse(prompt) as GuardianFacts;
    expect(prompt).toBe(JSON.stringify(parsed));
    expect(parsed.testsSummary).toHaveLength(300);
    expect(parsed.testsSummary).not.toContain("SUMMARY_TAIL");
    expect(parsed.scopeViolations[0]).toBe("short violation");
    expect(parsed.scopeViolations[1]).toHaveLength(300);
    expect(prompt).not.toContain("VIOLATION_TAIL");
    expect(prompt).not.toContain("raw diff must never be embedded");
    expect(prompt).not.toContain("scanner message must never be embedded");
    expect(parsed.gateConditions).toEqual(facts.gateConditions);
  });
});

describe("parseGuardianOutput", () => {
  it("accepts fenced JSON and enforces reason and feedback limits", () => {
    const output: GuardianOutputValue = {
      verdict: "retry",
      reasons: ["r".repeat(160), "second", "third", "fourth", "fifth"],
      feedbackForFixer: "f".repeat(400),
    };
    const parsed = parseGuardianOutput(
      `\`\`\`json\n${JSON.stringify(output)}\n\`\`\``,
    );
    expect(parsed).toEqual({ ok: true, value: output });

    for (const invalid of [
      { verdict: "accept", reasons: [] },
      { verdict: "accept", reasons: Array.from({ length: 6 }, () => "r") },
      { verdict: "accept", reasons: ["r".repeat(161)] },
      { verdict: "accept", reasons: ["ok"], feedbackForFixer: "f".repeat(401) },
      { verdict: "merge", reasons: ["ok"] },
    ]) {
      expect(parseGuardianOutput(JSON.stringify(invalid)).ok).toBe(false);
    }
    expect(parseGuardianOutput("not json").ok).toBe(false);
    expect(GuardianOutput.safeParse({ verdict: "abandon", reasons: ["done"] }).success).toBe(
      true,
    );
  });
});

describe("applyGuardianRule", () => {
  it("honors accept only when every hard safety condition holds", () => {
    expect(applyGuardianRule(makeFacts(), acceptOutput())).toEqual({
      verdict: "accept",
      reasons: ["model accepts"],
    });

    const blockers: Partial<GuardianFacts>[] = [
      { testsPassed: false },
      { scopeOk: false },
      { gateStatus: "ERROR" },
      { gateStatus: "TIMEOUT" },
      { gateStatus: "NONE" },
      { gateRevisionMatchesHead: false },
      { newIssuesCount: 1 },
    ];
    for (const blocker of blockers) {
      expect(applyGuardianRule(makeFacts(blocker), acceptOutput()).verdict).not.toBe(
        "accept",
      );
    }
  });

  it("passes retry and abandon through unchanged with normalized lengths", () => {
    const retry: GuardianOutputValue = {
      verdict: "retry",
      reasons: Array.from({ length: 7 }, (_, index) => `${index}-${"r".repeat(170)}`),
      feedbackForFixer: "f".repeat(450),
    };
    const result = applyGuardianRule(makeFacts(), retry);
    expect(result.verdict).toBe("retry");
    expect(result.reasons).toHaveLength(5);
    expect(result.reasons.every((reason) => reason.length <= 160)).toBe(true);
    expect(result.feedbackForFixer).toHaveLength(400);

    const abandon: GuardianOutputValue = {
      verdict: "abandon",
      reasons: ["model says stop"],
    };
    expect(applyGuardianRule(makeFacts(), abandon)).toEqual(abandon);
  });

  it("uses the retries available at the attempt boundary only for fixable failures", () => {
    expect(
      applyGuardianRule(
        makeFacts({ testsPassed: false, regressions: ["test failed"] }),
        acceptOutput(),
      ).verdict,
    ).toBe("retry");
    expect(
      applyGuardianRule(
        makeFacts({ scopeOk: false, scopeViolations: ["src/out-of-scope.ts"] }),
        acceptOutput(),
      ).verdict,
    ).toBe("retry");
    expect(
      applyGuardianRule(
        makeFacts({ gateStatus: "ERROR", attempt: 2, maxAttempts: 2 }),
        acceptOutput(),
      ).verdict,
    ).toBe("abandon");
    expect(
      applyGuardianRule(
        makeFacts({ gateStatus: "TIMEOUT", attempt: 3, maxAttempts: 2 }),
        acceptOutput(),
      ).verdict,
    ).toBe("abandon");
    expect(
      applyGuardianRule(
        makeFacts({ newIssuesCount: 1 }),
        acceptOutput(),
      ).verdict,
    ).toBe("abandon");
  });

  it("never retries a no-gate head mismatch into accept", () => {
    const result = applyGuardianRule(
      makeFacts({
        gateStatus: "NONE",
        gateRevisionMatchesHead: false,
        regressions: ["could look retryable"],
        scopeViolations: ["could also look retryable"],
        attempt: 1,
        maxAttempts: 3,
      }),
      acceptOutput(),
    );
    expect(result).toEqual({ verdict: "abandon", reasons: ["gate_head_mismatch"] });
  });

  it("does not accept an OK gate from a different head", () => {
    const result = applyGuardianRule(
      makeFacts({ gateStatus: "OK", gateRevisionMatchesHead: false }),
      acceptOutput(),
    );
    expect(result.verdict).toBe("abandon");
    expect(result.reasons).toContain("gate_head_mismatch");
  });

  it("keeps timeout and error retries available when their revision is not current", () => {
    expect(
      applyGuardianRule(
        makeFacts({ gateStatus: "TIMEOUT", gateRevisionMatchesHead: false }),
        acceptOutput(),
      ).verdict,
    ).toBe("retry");
    expect(
      applyGuardianRule(
        makeFacts({ gateStatus: "ERROR", gateRevisionMatchesHead: false }),
        acceptOutput(),
      ).verdict,
    ).toBe("retry");
  });

  it("normalizes malformed runtime reason values without trusting them", () => {
    const malformed = {
      verdict: "abandon",
      reasons: [1, null, "x".repeat(200)],
    } as unknown as GuardianOutputValue;
    const result = applyGuardianRule(makeFacts(), malformed);
    expect(result.reasons).toEqual(["1", "null", "x".repeat(160)]);
  });

  it("never upgrades an invalid runtime verdict to accept", () => {
    const malformed = {
      verdict: "merge",
      reasons: ["invalid"],
    } as unknown as GuardianOutputValue;
    expect(applyGuardianRule(makeFacts(), malformed)).toEqual({
      verdict: "abandon",
      reasons: ["invalid_verdict"],
    });
  });
});

describe("applyGuardianRule truth table", () => {
  it("covers every combination of the five accept inputs and each downgrade branch", () => {
    const statuses = ["OK", "ERROR", "TIMEOUT", "NONE"] as const;
    let cases = 0;

    for (const testsPassed of [false, true]) {
      for (const scopeOk of [false, true]) {
        for (const gateStatus of statuses) {
          for (const gateRevisionMatchesHead of [false, true]) {
            for (const newIssuesCount of [0, 1]) {
              const facts = makeFacts({
                testsPassed,
                scopeOk,
                gateStatus,
                gateRevisionMatchesHead,
                newIssuesCount,
                attempt: 1,
                maxAttempts: 2,
              });
              const result = applyGuardianRule(facts, acceptOutput());
              const shouldAccept =
                testsPassed && scopeOk && gateStatus === "OK" &&
                gateRevisionMatchesHead && newIssuesCount === 0;

              let expected: GuardianVerdict;
              if (shouldAccept) {
                expected = "accept";
              } else if (gateStatus === "NONE" && !gateRevisionMatchesHead) {
                expected = "abandon";
                expect(result.reasons).toContain("gate_head_mismatch");
              } else if (gateStatus === "ERROR" || gateStatus === "TIMEOUT") {
                expected = "retry";
              } else {
                expected = "abandon";
              }
              expect(result.verdict).toBe(expected);
              cases += 1;
            }
          }
        }
      }
    }

    expect(cases).toBe(64);
  });
});