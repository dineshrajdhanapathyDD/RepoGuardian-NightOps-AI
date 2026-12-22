import { describe, expect, it } from 'vitest';
import { buildTirionArgs, type TirionArgsOptions } from '../../src/tools/tirion.ts';

const BASE: TirionArgsOptions = {
  worktree: 'D:/work/task-1',
  resultFile: 'state/tirion/attempt-1.json',
  timeoutSeconds: 1200,
  maxModelRequests: 40,
};

describe('buildTirionArgs', () => {
  it('builds the headless argument array with the prompt on stdin', () => {
    expect(buildTirionArgs(BASE)).toEqual([
      '--cd',
      'D:/work/task-1',
      '--mode',
      'build',
      '--access',
      'workspace',
      '--prompt',
      '-',
      '--format',
      'result-json',
      '--result-file',
      'state/tirion/attempt-1.json',
      '--prompt-permission-mode',
      'fail-on-ask',
      '--timeout',
      '1200',
      '--max-model-requests',
      '40',
      '--no-memory-auto-save',
    ]);
  });

  it('omits the shell sandbox flag by default and adds it when set', () => {
    expect(buildTirionArgs(BASE)).not.toContain('--shell-sandbox');

    for (const shellSandbox of ['required', 'best-effort', 'off'] as const) {
      expect(buildTirionArgs({ ...BASE, shellSandbox })).toEqual([
        ...buildTirionArgs(BASE),
        '--shell-sandbox',
        shellSandbox,
      ]);
    }
  });

  it('adds one --allow-network=<hosts> argument and never a bare flag', () => {
    const args = buildTirionArgs({
      ...BASE,
      allowNetwork: ['registry.npmjs.org', 'api.github.com'],
    });

    expect(args).toContain('--allow-network=registry.npmjs.org,api.github.com');
    expect(args).not.toContain('--allow-network');
  });

  it('omits --allow-network entirely when no hosts are given', () => {
    for (const allowNetwork of [undefined, [], ['  '], ''] as const) {
      const args = buildTirionArgs({ ...BASE, allowNetwork });
      expect(args.some((arg) => arg.startsWith('--allow-network'))).toBe(false);
    }
  });

  it('accepts comma-separated hosts and trims empty entries', () => {
    const args = buildTirionArgs({ ...BASE, allowNetwork: ' one.example , ,two.example ' });

    expect(args).toContain('--allow-network=one.example,two.example');
  });

  it('never puts finding or prompt text into the arguments', () => {
    const finding = 'SQL injection in src/db.ts:42';
    const prompt = `Fix this finding:\n${finding}`;
    const args = buildTirionArgs({
      ...BASE,
      finding,
      prompt,
      findingText: finding,
    } as TirionArgsOptions);

    expect(args).not.toContain(finding);
    expect(args).not.toContain(prompt);
    expect(args.join(' ')).not.toContain('SQL injection');
  });
});