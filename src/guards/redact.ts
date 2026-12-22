const REDACTED = '[REDACTED]';
const MIN_SECRET_LENGTH = 8;

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:ghp|gho|ghs)_[A-Za-z0-9]+\b/g,
  /\bgithub_pat_[A-Za-z0-9_]+\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/g,
  /\b(?:squ|sqa|sqp)_[A-Za-z0-9]+\b/g,
];

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function replaceSecrets(value: string, secrets: readonly string[]): string {
  let result = value;
  for (const secret of secrets) {
    result = result.split(secret).join(REDACTED);
  }
  for (const pattern of TOKEN_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }
  return result;
}

export function createRedactor(secrets: string[]): <T>(value: T) => T {
  const activeSecrets = [...new Set(secrets)]
    .filter((secret) => secret.length >= MIN_SECRET_LENGTH)
    .sort((left, right) => right.length - left.length);

  const walk = (value: unknown, seen: WeakMap<object, unknown>): unknown => {
    if (typeof value === 'string') {
      return replaceSecrets(value, activeSecrets);
    }
    if (Array.isArray(value)) {
      const existing = seen.get(value);
      if (existing !== undefined) {
        return existing;
      }
      const copy: unknown[] = [];
      seen.set(value, copy);
      for (const item of value) {
        copy.push(walk(item, seen));
      }
      return copy;
    }
    if (typeof value === 'object' && value !== null && isPlainObject(value)) {
      const existing = seen.get(value);
      if (existing !== undefined) {
        return existing;
      }
      const copy: Record<string, unknown> = {};
      seen.set(value, copy);
      for (const [key, nested] of Object.entries(value)) {
        copy[key] = walk(nested, seen);
      }
      return copy;
    }
    return value;
  };

  return <T>(value: T): T => walk(value, new WeakMap()) as T;
}

export type Redact = <T>(value: T) => T;