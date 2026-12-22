import type { Facts } from "./facts.ts";

export interface NarrativeVerification {
  ok: boolean;
  problems: string[];
}

const PR_REFERENCE_PATTERN = /(?:\bPR\s*)?#(\d+)/gi;
const INTEGER_PATTERN = /(?<![#\d])\d+/g;

function uniqueMatches(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

function integerTokens(narrative: string): string[] {
  return uniqueMatches(narrative.match(INTEGER_PATTERN) ?? []);
}

function prReferences(narrative: string): number[] {
  const references = new Set<number>();
  for (const match of narrative.matchAll(PR_REFERENCE_PATTERN)) {
    const value = match[1];
    if (value !== undefined) {
      references.add(Number(value));
    }
  }
  return [...references];
}

/**
 * Rejects narrative text that introduces a number or PR reference that is not
 * present in the computed facts. PR references are checked as PR numbers so
 * an invented PR does not also produce a duplicate generic integer problem.
 */
export function verifyNarrative(
  narrative: string,
  facts: Facts,
): NarrativeVerification {
  const factsJson = JSON.stringify(facts);
  const problems: string[] = [];

  for (const token of integerTokens(narrative)) {
    if (!factsJson.includes(token)) {
      problems.push(`integer ${token} is not present in facts`);
    }
  }

  const knownPrNumbers = new Set(
    facts.tasks
      .map((task) => task.prNumber)
      .filter((prNumber): prNumber is number => prNumber !== null),
  );
  for (const prNumber of prReferences(narrative)) {
    if (!knownPrNumbers.has(prNumber)) {
      problems.push(`PR #${prNumber} is not a task pull request`);
    }
  }

  return { ok: problems.length === 0, problems };
}

function costLine(facts: Facts): string {
  return facts.costTotalUsd === null
    ? "- Cost: unknown"
    : `- Cost: ${String(facts.costTotalUsd)} USD`;
}

function readyPrLine(facts: Facts): string | undefined {
  const ready = facts.tasks.filter(
    (task) => task.state === "ready_for_review" && task.prNumber !== null,
  );
  if (ready.length === 0) return undefined;
  const links = ready.map((task) => {
    const label = `PR #${task.prNumber}`;
    return task.prUrl === null ? label : `[${label}](${task.prUrl})`;
  });
  return `- Ready for review: ${links.join(", ")}`;
}

/** A deterministic narrative whose every number and PR is drawn from facts. */
export function templateNarrative(facts: Facts): string {
  const headline = `${facts.counts.repairsReady} PRs ready for review, ${facts.counts.repairsFailed} failed, ${facts.counts.abandoned} abandoned, ${facts.recovery.crashed} crashed.`;
  const lines = [headline];

  const ready = readyPrLine(facts);
  if (ready !== undefined) {
    lines.push(ready);
  }
  lines.push(`- Failed gates: ${facts.counts.repairsFailed}`);
  lines.push(
    `- Recovery: ${facts.recovery.crashed} crashed, ${facts.recovery.resumed} resumed, ${facts.recovery.requeued} requeued, ${facts.recovery.duplicateEffects} duplicate effects`,
  );
  lines.push(costLine(facts));
  return lines.join("\n");
}