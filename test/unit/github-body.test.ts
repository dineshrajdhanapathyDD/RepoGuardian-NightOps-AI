import { describe, expect, it } from 'vitest';
import { buildGateComment, buildPullRequestBody } from '../../src/tools/github-body.ts';
import type { Finding } from '../../src/tools/prefilter.ts';

const finding: Finding = {
  key: 'finding-1',
  rule: 'typescript:S2871',
  type: 'BUG',
  severity: 'MAJOR',
  file: 'src/example.ts',
  line: 42,
  message: 'Array#sort must provide a compare function.',
  effortMin: 5,
};

describe('buildPullRequestBody', () => {
  it('renders finding, change, verification and provenance sections', () => {
    const body = buildPullRequestBody({
      taskId: 'task-1',
      attempt: 2,
      findings: [finding],
      ruleName: 'Array sort compare function',
      summary: 'Added a numeric compare function.',
      testsSummary: 'npm test: 50 passing',
      tirionSessionId: 'sess_123',
      headSha: '10d7530bdd12274533f0493566a49323acbf57f3',
      sonarUrl: 'https://sonarcloud.io/project/issues?id=example&issues=finding-1',
    });

    expect(body).toContain('## Finding');
    expect(body).toContain('## Change');
    expect(body).toContain('## Verification');
    expect(body).toContain('## Provenance');
    expect(body).toContain('finding-1');
    expect(body).toContain('typescript:S2871');
    expect(body).toContain('src/example.ts:42');
    expect(body).toContain('Array#sort must provide a compare function.');
    expect(body).toContain(
      '[view in SonarQube](https://sonarcloud.io/project/issues?id=example&issues=finding-1)',
    );
    expect(body).toContain('Added a numeric compare function.');
    expect(body).toContain('npm test: 50 passing');
    expect(body).toContain('sess_123');
    expect(body).toContain('10d7530bdd12274533f0493566a49323acbf57f3');
    expect(body).toContain('Attempt: 2');
    expect(body).toContain('Array sort compare function');
    expect(body).toContain('<!-- nightops task=task-1 -->');
  });

  it('omits the line number and sonar link when they are not available', () => {
    const body = buildPullRequestBody({
      taskId: 'task-2',
      attempt: 1,
      findings: [{ ...finding, line: undefined }],
      ruleName: 'Rule',
      summary: 'Summary',
      testsSummary: 'Tests',
      tirionSessionId: 'sess_456',
      headSha: 'abc1234',
    });

    expect(body).toContain('src/example.ts');
    expect(body).not.toContain('src/example.ts:');
    expect(body).not.toContain('Sonar issue');
    expect(body).toContain('<!-- nightops task=task-2 -->');
  });

  it('renders an empty findings list honestly', () => {
    const body = buildPullRequestBody({
      taskId: 'task-3',
      attempt: 1,
      findings: [],
      ruleName: 'Rule',
      summary: 'Summary',
      testsSummary: 'Tests',
      tirionSessionId: 'sess_789',
      headSha: 'abc1234',
    });

    expect(body).toContain('## Finding\n- (none)');
  });
});

describe('buildGateComment', () => {
  const conditions = [
    { metric: 'new_coverage', level: 'OK', actual: '87.7', threshold: '80' },
    { metric: 'new_reliability_rating', level: 'ERROR', actual: '4', threshold: '1' },
  ];

  it('renders a conditions table and a passing verdict only for status OK', () => {
    const comment = buildGateComment({
      status: 'OK',
      revision: '10d7530bdd12274533f0493566a49323acbf57f3',
      conditions,
      newIssuesCount: 2,
    });

    expect(comment).toContain('| Metric | Level | Actual | Threshold |');
    expect(comment).toContain('| new_coverage | OK | 87.7 | 80 |');
    expect(comment).toContain('| new_reliability_rating | ERROR | 4 | 1 |');
    expect(comment).toContain('New issues: 2');
    expect(comment).toContain('Quality gate passed for revision 10d7530.');
  });

  it('never says passed for a non-OK status', () => {
    for (const status of ['ERROR', 'PENDING', 'TIMEOUT', 'NONE', 'ok']) {
      const comment = buildGateComment({
        status,
        revision: '10d7530bdd12274533f0493566a49323acbf57f3',
        conditions: [{ metric: 'new_coverage', level: 'ERROR' }],
        newIssuesCount: 0,
      });

      expect(comment).not.toContain('passed');
      expect(comment).toContain('did not pass');
      expect(comment).toContain('10d7530');
      expect(comment).toContain(`status: ${status}`);
      expect(comment).toContain('| new_coverage | ERROR | - | - |');
    }
  });
});