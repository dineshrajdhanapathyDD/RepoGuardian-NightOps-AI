import { z } from "zod";
import type { AgentSpec } from "@future-agi/omega-core";
import { compareCodeUnits } from "../../config.ts";
import type { Finding, Severity } from "../../tools/prefilter.ts";
import {
  buildAgentSpec,
  parseAgentJson,
  type AgentParseResult,
} from "./specs.ts";

export const MAX_TRIAGE_REPAIR_ATTEMPTS = 1;
export const MAX_TRIAGE_PROMPT_FINDINGS = 40;

export const TriageOutput = z.object({
  ranked: z.array(
    z.object({
      key: z.string(),
      risk: z.enum(["low", "medium", "high"]),
      priority: z.number().int().min(1).max(100),
    }),
  ),
  notes: z.string().optional(),
});

export type TriageOutput = z.infer<typeof TriageOutput>;
export const TriageOutputSchema = TriageOutput;

export type TriageRisk = TriageOutput["ranked"][number]["risk"];

export type TriageParseResult =
  | { ok: true; value: TriageOutput; missingRiskKeys: string[] }
  | { ok: false; error: string };

type CompactFinding = {
  key: string;
  rule: string;
  severity: Severity;
  effortMin: number | undefined;
  file: string;
  line: number | undefined;
  type: Finding["type"];
};

const SEVERITY_PRIORITY: Readonly<Record<Severity, number>> = {
  INFO: 1,
  MINOR: 2,
  MAJOR: 3,
  CRITICAL: 4,
  BLOCKER: 5,
};

const TRIAGE_INSTRUCTIONS = [
  "Give every finding a risk and a priority.",
  "Risk is how likely the fix could break behaviour, never severity: CRITICAL can be low.",
  "Low: small mechanical fix, 15 minutes or less. Medium: 16 to 30 minutes or control-flow change. High: security, concurrency or algorithm change, or over 30 minutes.",
  'Cover each key once. Return exactly {"ranked":[{"key":"k","risk":"low|medium|high","priority":1}],"notes":"optional"}.',
  "Priority is 1 to 100; 1 is first.",
].join(" ");

export function buildTriageAgentSpec(model: string): AgentSpec {
  return buildAgentSpec({
    id: "triage",
    name: "Triage",
    instructions: TRIAGE_INSTRUCTIONS,
    model,
  });
}

export const triageAgentSpec = buildTriageAgentSpec;
export const buildTriageSpec = buildTriageAgentSpec;

function compactFinding(finding: Finding): CompactFinding {
  return {
    key: finding.key,
    rule: finding.rule,
    severity: finding.severity,
    effortMin: finding.effortMin,
    file: finding.file,
    line: finding.line,
    type: finding.type,
  };
}

/**
 * Build the model input without finding messages. Only the first 40 findings
 * are sent; the deterministic layer retains the complete Finding objects.
 */
export function buildTriagePrompt(
  findings: readonly Finding[],
  prefilterConfigJson: unknown,
): string {
  const selected = findings.slice(0, MAX_TRIAGE_PROMPT_FINDINGS).map(compactFinding);
  return JSON.stringify({ findings: selected, prefilterConfig: prefilterConfigJson });
}

function findMissingRiskKeys(
  findings: readonly Finding[],
  ranked: TriageOutput["ranked"],
): string[] {
  const covered = new Set(ranked.map((entry) => entry.key));
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const finding of findings) {
    if (!covered.has(finding.key) && !seen.has(finding.key)) {
      missing.push(finding.key);
      seen.add(finding.key);
    }
  }
  return missing;
}

/** Parse, validate, and check Triage's keys against the deterministic input. */
export function parseTriageOutput(
  text: string,
  findings: readonly Finding[],
): TriageParseResult {
  const parsed: AgentParseResult<TriageOutput> = parseAgentJson(text, TriageOutput);
  if (!parsed.ok) return parsed;

  const { ranked } = parsed.value;
  if (ranked.length > findings.length) {
    return { ok: false, error: "too_many_ranked_findings" };
  }

  const inputKeys = new Set(findings.map((finding) => finding.key));
  const seen = new Set<string>();
  for (const entry of ranked) {
    if (!inputKeys.has(entry.key)) {
      return { ok: false, error: "unknown_finding_key" };
    }
    if (seen.has(entry.key)) {
      return { ok: false, error: "duplicate_finding_key" };
    }
    seen.add(entry.key);
  }

  return {
    ok: true,
    value: parsed.value,
    missingRiskKeys: findMissingRiskKeys(findings, ranked),
  };
}

/** True when the caller must spend its single repair attempt (or fall back). */
export function needsRepair(parseResult: TriageParseResult): boolean {
  return !parseResult.ok || parseResult.missingRiskKeys.length > 0;
}

function compareOptionalEffort(
  left: number | undefined,
  right: number | undefined,
): number {
  if (left === undefined && right === undefined) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return left - right;
}

function compareForFallback(left: Finding, right: Finding): number {
  return (
    SEVERITY_PRIORITY[right.severity] - SEVERITY_PRIORITY[left.severity] ||
    compareOptionalEffort(left.effortMin, right.effortMin) ||
    compareCodeUnits(left.key, right.key)
  );
}

function fallbackRisk(finding: Finding): Exclude<TriageRisk, "high"> {
  if (
    finding.type === "CODE_SMELL" &&
    finding.effortMin !== undefined &&
    finding.effortMin <= 10
  ) {
    return "low";
  }
  return "medium";
}

/** Deterministic full ranking used when the model output cannot be repaired. */
export function fallbackTriage(findings: readonly Finding[]): TriageOutput {
  const ranked = [...findings].sort(compareForFallback).map((finding, index) => ({
    key: finding.key,
    risk: fallbackRisk(finding),
    priority: Math.min(index + 1, 100),
  }));
  return { ranked };
}

function strongerRisk(left: TriageRisk, right: TriageRisk): TriageRisk {
  if (left === "high" || right === "high") return "high";
  if (left === "medium" || right === "medium") return "medium";
  return "low";
}

function validPriorityDomain(ranked: readonly TriageOutput["ranked"][number][]): boolean {
  return ranked.every(
    (entry) => Number.isInteger(entry.priority) && entry.priority >= 1 && entry.priority <= 100,
  );
}

function mergeDuplicateEntries(
  ranked: readonly TriageOutput["ranked"][number][],
): TriageOutput["ranked"] {
  const merged = new Map<string, TriageOutput["ranked"][number]>();
  for (const entry of ranked) {
    const existing = merged.get(entry.key);
    if (existing === undefined) {
      merged.set(entry.key, { ...entry });
      continue;
    }
    merged.set(entry.key, {
      key: entry.key,
      risk: strongerRisk(existing.risk, entry.risk),
      priority: Math.min(existing.priority, entry.priority),
    });
  }
  return [...merged.values()];
}

/**
 * Partition a validated Triage result. High-risk findings are never enqueued.
 * Priorities are ascending (1 first); ties and invalid priority domains fall
 * back to deterministic key order.
 */
export function triageDecision(output: TriageOutput): {
  enqueue: { key: string }[];
  skipped: { key: string; reason: string }[];
} {
  const ranked = mergeDuplicateEntries(output.ranked);
  const usePriorities = validPriorityDomain(ranked);
  ranked.sort((left, right) => {
    if (usePriorities && left.priority !== right.priority) {
      return left.priority - right.priority;
    }
    return compareCodeUnits(left.key, right.key);
  });

  const enqueue: { key: string }[] = [];
  const skipped: { key: string; reason: string }[] = [];
  for (const entry of ranked) {
    if (entry.risk === "high") {
      skipped.push({ key: entry.key, reason: "risk_high" });
    } else {
      enqueue.push({ key: entry.key });
    }
  }
  return { enqueue, skipped };
}