import { z } from "zod";
import type { AgentSpec } from "@future-agi/omega-core";
import {
  buildAgentSpec,
  parseAgentJson,
  type AgentParseResult,
} from "./specs.ts";

export type GuardianGateStatus = "OK" | "ERROR" | "TIMEOUT" | "NONE";
export type GuardianVerdict = "accept" | "retry" | "abandon";

export type GuardianFacts = {
  findingKeys: string[];
  testsPassed: boolean;
  testsSummary: string;
  regressions: string[];
  scopeOk: boolean;
  scopeViolations: string[];
  gateStatus: GuardianGateStatus;
  gateRevisionMatchesHead: boolean;
  gateConditions: { metric: string; level: string }[];
  newIssuesCount: number;
  attempt: number;
  maxAttempts: number;
};

export const GuardianOutput = z.object({
  verdict: z.enum(["accept", "retry", "abandon"]),
  reasons: z.array(z.string().max(160)).min(1).max(5),
  feedbackForFixer: z.string().max(400).optional(),
});

export type GuardianOutput = z.infer<typeof GuardianOutput>;
export const GuardianOutputSchema = GuardianOutput;

const TESTS_SUMMARY_LIMIT = 300;
const SCOPE_VIOLATION_LIMIT = 300;
const REASON_LIMIT = 160;
const REASON_COUNT_LIMIT = 5;
const FEEDBACK_LIMIT = 400;

const GUARDIAN_INSTRUCTIONS = [
  "Review the supplied facts and return accept, retry, or abandon.",
  "Accept only if tests and scope pass, the gate is OK for the current head, and new issues are zero.",
  'Use this exact JSON shape: {"verdict":"accept|retry|abandon","reasons":["short reason"],"feedbackForFixer":"optional guidance"}.',
  "Give one to five reasons (160 characters each) and at most 400 characters of feedback.",
  "Choose retry only when another attempt could fix the problem.",
].join(" ");

export function buildGuardianAgentSpec(model: string): AgentSpec {
  return buildAgentSpec({
    id: "quality-guardian",
    name: "Quality Guardian",
    instructions: GUARDIAN_INSTRUCTIONS,
    model,
  });
}

export const guardianAgentSpec = buildGuardianAgentSpec;
export const buildGuardianSpec = buildGuardianAgentSpec;

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : value.slice(0, limit);
}

/**
 * Build a compact fact sheet. Raw diffs and scanner messages are not part of
 * GuardianFacts; the two free-text collections are also bounded for the model.
 */
export function buildGuardianPrompt(facts: GuardianFacts): string {
  return JSON.stringify({
    findingKeys: facts.findingKeys,
    testsPassed: facts.testsPassed,
    testsSummary: truncate(facts.testsSummary, TESTS_SUMMARY_LIMIT),
    regressions: facts.regressions,
    scopeOk: facts.scopeOk,
    scopeViolations: facts.scopeViolations.map((violation) =>
      truncate(violation, SCOPE_VIOLATION_LIMIT),
    ),
    gateStatus: facts.gateStatus,
    gateRevisionMatchesHead: facts.gateRevisionMatchesHead,
    gateConditions: facts.gateConditions,
    newIssuesCount: facts.newIssuesCount,
    attempt: facts.attempt,
    maxAttempts: facts.maxAttempts,
  });
}

export function parseGuardianOutput(text: string): AgentParseResult<GuardianOutput> {
  return parseAgentJson(text, GuardianOutput);
}

function normalizeReasons(reasons: readonly string[]): string[] {
  const normalized = reasons
    .slice(0, REASON_COUNT_LIMIT)
    .map((reason) => truncate(String(reason), REASON_LIMIT));
  return normalized.length > 0 ? normalized : ["unspecified"];
}

function verdictOutput(
  verdict: GuardianVerdict,
  reasons: readonly string[],
  feedbackForFixer?: string,
): GuardianOutput {
  const output: GuardianOutput = {
    verdict,
    reasons: normalizeReasons(reasons),
  };
  if (feedbackForFixer !== undefined) {
    output.feedbackForFixer = truncate(String(feedbackForFixer), FEEDBACK_LIMIT);
  }
  return output;
}

function acceptedSafely(facts: GuardianFacts): boolean {
  return (
    facts.testsPassed === true &&
    facts.scopeOk === true &&
    facts.gateStatus === "OK" &&
    facts.gateRevisionMatchesHead === true &&
    facts.newIssuesCount === 0
  );
}

const GATE_FAILURE_REASONS: Readonly<Record<GuardianGateStatus, string>> = {
  OK: "gate_not_ok",
  ERROR: "gate_error",
  TIMEOUT: "gate_timeout",
  NONE: "gate_none",
};

function safetyFailureReasons(facts: GuardianFacts): string[] {
  const reasons: string[] = [];
  if (facts.testsPassed !== true) reasons.push("tests_failed");
  if (facts.scopeOk !== true) reasons.push("scope_violation");
  if (facts.gateStatus !== "OK") reasons.push(GATE_FAILURE_REASONS[facts.gateStatus]);
  if (facts.gateRevisionMatchesHead !== true) reasons.push("gate_head_mismatch");
  if (facts.newIssuesCount !== 0) reasons.push("new_issues_present");
  return reasons;
}

function hasRetryableFailure(facts: GuardianFacts): boolean {
  return (
    facts.gateStatus === "ERROR" ||
    facts.gateStatus === "TIMEOUT" ||
    facts.regressions.length > 0 ||
    facts.scopeViolations.length > 0
  );
}

/**
 * Enforce the hard safety rule using only the supplied facts. The model can
 * never turn failed tests, failed scope, a non-OK/stale gate, or new issues
 * into an accept.
 */
export function applyGuardianRule(
  facts: GuardianFacts,
  modelOutput: GuardianOutput,
): GuardianOutput {
  if (modelOutput.verdict === "retry" || modelOutput.verdict === "abandon") {
    return verdictOutput(
      modelOutput.verdict,
      modelOutput.reasons,
      modelOutput.feedbackForFixer,
    );
  }

  if (modelOutput.verdict !== "accept") {
    return verdictOutput("abandon", ["invalid_verdict"]);
  }

  if (acceptedSafely(facts)) {
    return verdictOutput("accept", modelOutput.reasons, modelOutput.feedbackForFixer);
  }

  if (facts.gateStatus === "NONE" && facts.gateRevisionMatchesHead !== true) {
    return verdictOutput("abandon", ["gate_head_mismatch"]);
  }

  const reasons = safetyFailureReasons(facts);
  const mayRetry =
    facts.attempt < facts.maxAttempts && hasRetryableFailure(facts);
  return verdictOutput(mayRetry ? "retry" : "abandon", reasons);
}