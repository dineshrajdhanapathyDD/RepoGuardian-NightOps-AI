import { describe, expect, it } from 'vitest';
import { createRedactor } from '../../src/guards/redact.ts';

describe('createRedactor', () => {
  it('redacts every occurrence of exact secret values of length >= 8', () => {
    const redact = createRedactor(['correcthorsebatterystaple']);

    expect(redact('token=correcthorsebatterystaple;again=correcthorsebatterystaple')).toBe(
      'token=[REDACTED];again=[REDACTED]',
    );
  });

  it('ignores secret values shorter than 8 characters', () => {
    const redact = createRedactor(['short']);

    expect(redact('short stays visible')).toBe('short stays visible');
  });

  it('redacts GitHub token prefixes', () => {
    const redact = createRedactor([]);
    const tokens = [
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'gho_abcdefghijklmnopqrstuvwxyz0123456789',
      'ghs_abcdefghijklmnopqrstuvwxyz0123456789',
      'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz',
    ];

    for (const token of tokens) {
      const output = redact(`Authorization: token ${token}`);
      expect(output).toBe('Authorization: token [REDACTED]');
    }
  });

  it('redacts AWS access key ids', () => {
    const redact = createRedactor([]);

    const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');

    expect(redact(`aws_access_key_id=${awsKey}`)).toBe('aws_access_key_id=[REDACTED]');
  });

  it('redacts Bearer headers', () => {
    const redact = createRedactor([]);

    const bearer = ['Bearer', 'a'.repeat(16)].join(' ');

    expect(redact(`Authorization: ${bearer}`)).toBe('Authorization: [REDACTED]');
  });

  it('redacts SonarQube token prefixes', () => {
    const redact = createRedactor([]);

    for (const prefix of ['squ_', 'sqa_', 'sqp_']) {
      const output = redact(`sonar=${prefix}0123456789abcdef0123456789abcdef01234567`);
      expect(output).toBe('sonar=[REDACTED]');
    }
  });

  it('deep-walks nested objects and arrays without mutating the input', () => {
    const secret = 'exact-secret-value';
    const redact = createRedactor([secret]);
    const input = {
      user: {
        tokens: [`token ${secret}`, 'plain text'],
        note: ['Bearer', 'a'.repeat(16)].join(' '),
      },
      list: [{ secret }, { count: 2 }],
    };

    const output = redact(input);

    expect(output).toEqual({
      user: {
        tokens: ['token [REDACTED]', 'plain text'],
        note: '[REDACTED]',
      },
      list: [{ secret: '[REDACTED]' }, { count: 2 }],
    });
    expect(input.user.tokens[0]).toBe(`token ${secret}`);
    expect(input.list[0].secret).toBe(secret);
    expect(input.user.note).toBe(['Bearer', 'a'.repeat(16)].join(' '));
  });

  it('handles circular references without crashing', () => {
    const redact = createRedactor(['circular-secret-value']);
    interface Circular {
      name: string;
      self?: Circular;
      items?: unknown[];
    }
    const input: Circular = { name: 'circular-secret-value' };
    input.self = input;
    input.items = [input];

    const output = redact(input);

    expect(output).not.toBe(input);
    expect(output.name).toBe('[REDACTED]');
    expect(output.self).toBe(output);
    expect(output.items?.[0]).toBe(output);
  });
});