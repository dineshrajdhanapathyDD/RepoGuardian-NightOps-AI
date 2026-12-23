import type {
  Facts,
  GateConditionFact,
  ReportTask,
} from "./facts.ts";
import { templateNarrative, verifyNarrative } from "./verify-narrative.ts";

export interface RenderedReport {
  markdown: string;
  json: Facts & { narrativeVerified: boolean };
}

const SECTION_HEADINGS = [
  "Night shift handover",
  "Needs you first",
  "What was fixed",
  "What went wrong",
  "Crashes and recovery",
  "Run facts",
  "Evidence",
] as const;

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function listOrNone(lines: readonly string[]): string[] {
  return lines.length === 0 ? ["None."] : [...lines];
}

function readyTasks(facts: Facts): ReportTask[] {
  return facts.tasks.filter((task) => task.state === "ready_for_review");
}

function needsYouTasks(facts: Facts): ReportTask[] {
  return facts.tasks.filter(
    (task) =>
      task.state === "needs_human" ||
      task.state === "abandoned" ||
      task.state === "failed" ||
      task.state === "gate_timeout",
  );
}

function readyPrLines(facts: Facts): string[] {
  return readyTasks(facts).map((task) => {
    const label =
      task.prNumber === null ? task.taskId : `PR #${task.prNumber}`;
    return task.prUrl === null
      ? `- ${label} (${task.taskId})`
      : `- [${label}](${task.prUrl}) (${task.taskId})`;
  });
}

function needsYouLines(facts: Facts): string[] {
  const lines = readyPrLines(facts);
  for (const task of needsYouTasks(facts)) {
    const error = facts.taskErrors[task.taskId];
    const suffix = error === undefined ? "" : `: ${error}`;
    lines.push(`- ${task.taskId}: ${task.state}${suffix}`);
  }
  return lines;
}

function fixedTable(facts: Facts): string[] {
  const lines = [
    "| Task | Rule | File | Gate | Tests |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const task of readyTasks(facts)) {
    lines.push(
      `| ${cell(task.taskId)} | ${cell(task.rules.join(", ") || "unknown")} | ${cell(task.files.join(", ") || "unknown")} | ${cell(task.gate?.status ?? "unknown")} | passed |`,
    );
  }
  return lines;
}

function failingMetricNames(conditions: readonly GateConditionFact[]): string[] {
  const failing = conditions.filter(
    (condition) =>
      condition.level === "" || condition.level.toUpperCase() !== "OK",
  );
  return [...new Set(failing.map((condition) => condition.metric))];
}

function failedGateLines(facts: Facts): string[] {
  const lines: string[] = [];
  for (const task of facts.tasks) {
    if (task.gate === null || task.gate.status === "OK") continue;
    const conditions = facts.gateConditions[task.taskId] ?? [];
    const metrics = failingMetricNames(conditions);
    const metricText =
      metrics.length === 0 ? "" : `; failing conditions: ${metrics.join(", ")}`;
    lines.push(`- ${task.taskId}: gate ${task.gate.status}${metricText}`);
  }
  return lines;
}

function attemptFailureLines(facts: Facts): string[] {
  const lines: string[] = [];
  for (const attempt of facts.attempts) {
    if (attempt.outcome === null) continue;
    const outcome = attempt.outcome.toLowerCase();
    if (["accept", "accepted", "passed", "success", "succeeded"].includes(outcome)) {
      continue;
    }
    lines.push(
      `- ${attempt.taskId} attempt ${attempt.attempt}: ${attempt.outcome}`,
    );
  }
  return lines;
}

function taskErrorLines(facts: Facts): string[] {
  return Object.entries(facts.taskErrors).map(
    ([taskId, error]) => `- ${taskId}: ${error}`,
  );
}

function wrongLines(facts: Facts): string[] {
  const lines = [
    `Failed tasks: ${facts.counts.repairsFailed}`,
    `Gate timeouts: ${facts.counts.gateTimeout}`,
    `Abandoned: ${facts.counts.abandoned}`,
    `Needs human: ${facts.counts.needsHuman}`,
  ];
  const details = [
    ...failedGateLines(facts),
    ...attemptFailureLines(facts),
    ...taskErrorLines(facts),
  ];
  return [...lines, ...listOrNone(details)];
}

function recoveryLines(facts: Facts): string[] {
  const { recovery } = facts;
  const lines = [
    `Crashes: ${recovery.crashed}`,
    `Resumed: ${recovery.resumed}`,
    `Requeued: ${recovery.requeued}`,
    `Duplicate effects: ${recovery.duplicateEffects}`,
  ];
  const anyRecovery =
    recovery.crashed > 0 ||
    recovery.resumed > 0 ||
    recovery.requeued > 0 ||
    recovery.duplicateEffects > 0;
  if (anyRecovery) {
    lines.push("- Recovery events are recorded in the ledger.");
  } else {
    lines.push("None.");
  }
  return lines;
}

function runFactLines(facts: Facts): string[] {
  const { shift, heartbeat } = facts;
  return [
    `Shift: ${shift.id}`,
    `Status: ${shift.status ?? "unknown"}`,
    `Repo: ${shift.repo ?? "unknown"}`,
    `Base branch: ${shift.baseBranch ?? "unknown"}`,
    `Started: ${shift.startedAt ?? "unknown"}`,
    `Ends: ${shift.endsAt ?? "unknown"}`,
    `Duration seconds: ${facts.durationSeconds ?? "unknown"}`,
    `Findings scanned: ${facts.counts.findingsScanned}`,
    `Findings triaged: ${facts.counts.findingsTriaged}`,
    `Tasks queued: ${facts.counts.tasksQueued}`,
    `Attempts: ${facts.counts.attempts}`,
    `Heartbeats: ${heartbeat.count}`,
    `First event: ${heartbeat.firstEventAt ?? "unknown"}`,
    `Last event: ${heartbeat.lastEventAt ?? "unknown"}`,
    `Cost: ${facts.costTotalUsd === null ? "unknown" : `${String(facts.costTotalUsd)} USD`}`,
  ];
}

function markdownFor(facts: Facts, narrative: string | undefined): string {
  const sections: Record<(typeof SECTION_HEADINGS)[number], string[]> = {
    "Night shift handover": [narrative ?? templateNarrative(facts)],
    "Needs you first": [
      `Ready PRs: ${facts.counts.repairsReady}`,
      `Needs human: ${facts.counts.needsHuman}`,
      `Abandoned: ${facts.counts.abandoned}`,
      ...listOrNone(needsYouLines(facts)),
    ],
    "What was fixed": [
      `Ready PRs: ${facts.counts.repairsReady}`,
      ...fixedTable(facts),
      ...(readyTasks(facts).length === 0 ? ["None."] : []),
    ],
    "What went wrong": wrongLines(facts),
    "Crashes and recovery": recoveryLines(facts),
    "Run facts": runFactLines(facts),
    Evidence: [
      `Ledger: ${facts.evidence.ledgerFile}`,
      `Verify: \`nightops verify-run ${facts.shift.id}\``,
    ],
  };

  const parts: string[] = [];
  for (const heading of SECTION_HEADINGS) {
    parts.push(`## ${heading}`, "", ...sections[heading], "");
  }
  return `${parts.join("\n").trimEnd()}\n`;
}

/** Renders the deterministic Markdown report and the dashboard JSON payload. */
export function renderMorningReport(
  facts: Facts,
  narrative?: string,
): RenderedReport {
  const narrativeVerified =
    narrative !== undefined && verifyNarrative(narrative, facts).ok;
  return {
    markdown: markdownFor(facts, narrative),
    json: { ...facts, narrativeVerified },
  };
}