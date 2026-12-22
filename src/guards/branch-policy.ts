import { trimChars, trimEndChars } from '../text.ts';
export const NIGHTOPS_REF_PATTERN = /^nightops\/[a-z0-9._-]{3,80}$/;

const MAX_SUFFIX_LENGTH = 80;
const MIN_SUFFIX_LENGTH = 3;
const MAX_ECHO_LENGTH = 100;
const FALLBACK_SLUG = 'task';

export class BranchPolicyError extends Error {
  readonly rule = 'branch_policy';

  constructor(ref: string) {
    const echoed = ref.length > MAX_ECHO_LENGTH ? `${ref.slice(0, MAX_ECHO_LENGTH)}...` : ref;
    super(
      `Branch ref violates the NightOps branch policy: it must match ${NIGHTOPS_REF_PATTERN.source}; received "${echoed}"`,
    );
    this.name = 'BranchPolicyError';
  }
}

export function isNightopsRef(ref: string): boolean {
  return NIGHTOPS_REF_PATTERN.test(ref);
}

export function assertNightopsRef(ref: string): void {
  if (!isNightopsRef(ref)) {
    throw new BranchPolicyError(ref);
  }
}

function normalizeSegment(value: string): string {
  return trimChars(value.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'), '-.');
}

export function branchNameFor(taskSlug: string, shortId: string): string {
  const slug = normalizeSegment(taskSlug);
  const id = normalizeSegment(shortId).slice(0, MAX_SUFFIX_LENGTH);
  const separatorLength = slug.length > 0 && id.length > 0 ? 1 : 0;
  const slugBudget = MAX_SUFFIX_LENGTH - id.length - separatorLength;
  const slugPart = slugBudget > 0 ? trimEndChars(slug.slice(0, slugBudget), '-.') : '';
  const combined = [slugPart, id].filter((part) => part.length > 0).join('-');
  const truncated = trimEndChars(combined.slice(0, MAX_SUFFIX_LENGTH), '-.');
  const base = truncated.length >= MIN_SUFFIX_LENGTH ? truncated : `${FALLBACK_SLUG}-${truncated}`;
  const suffix = trimEndChars(base.slice(0, MAX_SUFFIX_LENGTH), '-.');
  return `nightops/${suffix}`;
}