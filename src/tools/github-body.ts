import type { Finding } from './prefilter.ts';

export interface PullRequestBodyInput {
  taskId: string;
  attempt: number;
  findings: Finding[];
  ruleName: string;
  summary: string;
  testsSummary: string;
  tirionSessionId: string;
  headSha: string;
  sonarUrl?: string;
}

export interface GateCondition {
  metric: string;
  level: string;
  actual?: string;
  threshold?: string;
}

export interface GateCommentInput {
  status: string;
  revision: string;
  conditions: GateCondition[];
  newIssuesCount: number;
}

const TABLE_HEADER = '| Metric | Level | Actual | Threshold |';
const TABLE_DIVIDER = '| --- | --- | --- | --- |';

function formatFinding(finding: Finding, sonarUrl: string | undefined): string {
  const location = finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;
  const lines = [
    `- Finding key: ${finding.key}`,
    `  - Rule: ${finding.rule}`,
    `  - Location: ${location}`,
    `  - Message: ${finding.message}`,
  ];
  if (sonarUrl !== undefined && sonarUrl !== '') {
    lines.push(`  - Sonar issue: [view in SonarQube](${sonarUrl})`);
  }
  return lines.join('\n');
}

function formatCondition(condition: GateCondition): string {
  const actual = condition.actual ?? '-';
  const threshold = condition.threshold ?? '-';
  return `| ${condition.metric} | ${condition.level} | ${actual} | ${threshold} |`;
}

export function buildPullRequestBody(input: PullRequestBodyInput): string {
  const findings =
    input.findings.length === 0
      ? '- (none)'
      : input.findings.map((finding) => formatFinding(finding, input.sonarUrl)).join('\n');
  return [
    '## Finding',
    findings,
    '',
    '## Change',
    input.summary,
    '',
    '## Verification',
    input.testsSummary,
    '',
    '## Provenance',
    `- Rule: ${input.ruleName}`,
    `- Tirion session: ${input.tirionSessionId}`,
    `- Head SHA: ${input.headSha}`,
    `- Attempt: ${input.attempt}`,
    '',
    `<!-- nightops task=${input.taskId} -->`,
  ].join('\n');
}

export function buildGateComment(input: GateCommentInput): string {
  const rows = input.conditions.map(formatCondition);
  const table = [TABLE_HEADER, TABLE_DIVIDER, ...rows].join('\n');
  const revision = input.revision.slice(0, 7);
  const verdict =
    input.status === 'OK'
      ? `Quality gate passed for revision ${revision}.`
      : `Quality gate did not pass for revision ${revision} (status: ${input.status}).`;
  return [
    '## NightOps quality gate',
    '',
    table,
    '',
    `New issues: ${input.newIssuesCount}`,
    '',
    verdict,
  ].join('\n');
}