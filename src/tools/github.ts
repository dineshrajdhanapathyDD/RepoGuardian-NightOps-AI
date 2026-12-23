import { z } from 'zod';
import { trimEndChars } from '../text.ts';
import { assertNightopsRef } from '../guards/branch-policy.ts';
import type { Redact } from '../guards/redact.ts';
import { claim, complete } from '../store/effects.ts';
import type { ClaimResult } from '../store/effects.ts';
import type { Db } from '../store/sqlite.ts';

const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BACKOFF_MS = 500;
const MAX_RATE_LIMIT_WAIT_MS = 5 * 60 * 1000;
const COMMENTS_PAGE_SIZE = 100;
const USER_AGENT = 'repoguardian-nightops';
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

const MARK_READY_MUTATION = [
  'mutation MarkPullRequestReady($pullRequestId: ID!) {',
  '  markPullRequestReadyForReview(input: {pullRequestId: $pullRequestId}) {',
  '    pullRequest { id number isDraft }',
  '  }',
  '}',
].join('\n');

const repoSchema = z.object({
  full_name: z.string(),
  default_branch: z.string(),
  private: z.boolean(),
  fork: z.boolean(),
});

const refSchema = z.object({
  object: z.object({ sha: z.string() }),
});

const pullSummarySchema = z.object({
  number: z.number().int(),
  node_id: z.string(),
  state: z.string(),
  draft: z.boolean(),
  html_url: z.string(),
  head: z.object({ ref: z.string(), sha: z.string() }),
  base: z.object({ ref: z.string() }),
});

const pullDetailsSchema = pullSummarySchema.extend({
  merged: z.boolean().optional(),
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().nullable().optional(),
});

const commentSchema = z.object({ body: z.string() });
const commentsSchema = z.array(commentSchema);

const checkRunsSchema = z.object({
  check_runs: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable().optional(),
    }),
  ),
});

const combinedStatusSchema = z.object({
  statuses: z.array(z.object({ context: z.string(), state: z.string() })),
});

const graphqlEnvelopeSchema = z.object({
  data: z
    .object({
      markPullRequestReadyForReview: z
        .object({
          pullRequest: z.object({
            id: z.string(),
            number: z.number().int(),
            isDraft: z.boolean(),
          }),
        })
        .optional(),
    })
    .optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

const storedPullSchema = z.union([
  z.object({ number: z.number().int() }),
  z.object({ pull: z.object({ number: z.number().int() }) }),
]);

const storedChangedSchema = z.object({ changed: z.boolean() });

export type GithubErrorKind =
  | 'ambiguous'
  | 'graphql'
  | 'http'
  | 'invalid_json'
  | 'invalid_response'
  | 'network'
  | 'stale_head'
  | 'verification';

export class GithubError extends Error {
  readonly kind: GithubErrorKind;
  readonly status: number | null;
  readonly method: string;
  readonly path: string;

  constructor(
    kind: GithubErrorKind,
    message: string,
    method: string,
    path: string,
    status: number | null = null,
  ) {
    super(message);
    this.name = 'GithubError';
    this.kind = kind;
    this.method = method;
    this.path = path;
    this.status = status;
  }
}

export interface RepoInfo {
  fullName: string;
  defaultBranch: string;
  private: boolean;
  fork: boolean;
}

export interface PullSummary {
  number: number;
  nodeId: string;
  state: string;
  draft: boolean;
  headSha: string;
  headRef: string;
  baseRef: string;
  htmlUrl: string;
}

export interface PullDetails extends PullSummary {
  merged: boolean;
  mergeable: boolean | null;
  mergeableState: string | null;
}

export interface CommitChecks {
  checkRuns: { name: string; status: string; conclusion: string | null }[];
  statuses: { context: string; state: string }[];
}

export interface EnsureDraftPullInput {
  branch: string;
  base: string;
  title: string;
  body: string;
  taskId: string;
}

export interface EnsureDraftPullResult {
  pull: PullSummary;
  created: boolean;
}

export interface MarkReadyInput {
  number: number;
  expectedHeadSha: string;
}

export interface EnsureCommentInput {
  number: number;
  kind: string;
  headSha: string;
  body: string;
}

export interface GithubEffects {
  db: Db;
  now: () => string;
}

export interface GithubClientOptions {
  token: string;
  repo: string;
  fetch?: typeof fetch;
  redact?: Redact;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  effects?: GithubEffects;
  apiBase?: string;
}

export interface GithubClient {
  getRepo(): Promise<RepoInfo>;
  getBranchSha(branch: string): Promise<string | undefined>;
  findPullByBranch(branch: string): Promise<PullSummary | undefined>;
  getPull(number: number): Promise<PullDetails>;
  ensureDraftPull(input: EnsureDraftPullInput): Promise<EnsureDraftPullResult>;
  markReady(input: MarkReadyInput): Promise<{ changed: boolean }>;
  ensureComment(input: EnsureCommentInput): Promise<{ posted: boolean }>;
  addLabel(number: number, label: string): Promise<void>;
  closePull(number: number): Promise<void>;
  getCommitChecks(sha: string): Promise<CommitChecks>;
}

type HttpMethod = 'GET' | 'POST' | 'PATCH';
type PullSummaryData = z.infer<typeof pullSummarySchema>;
type PullDetailsData = z.infer<typeof pullDetailsSchema>;

interface RequestOptions {
  method: HttpMethod;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}

interface RawResponse {
  status: number;
  data: unknown;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function identityRedact<T>(value: T): T {
  return value;
}

function backoffMs(attempt: number): number {
  return DEFAULT_BACKOFF_MS * 2 ** attempt;
}

function parseRepo(repo: string): { owner: string; name: string } {
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(repo);
  if (match === null) {
    throw new Error(`Invalid repo "${repo}"; expected "owner/name"`);
  }
  return { owner: match[1], name: match[2] };
}

function encodeBranchPath(branch: string): string {
  return branch
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function buildUrl(base: string, path: string, query?: Record<string, string>): string {
  const url = `${base}${path}`;
  if (query === undefined) return url;
  return `${url}?${new URLSearchParams(query).toString()}`;
}

function toPullSummary(pull: PullSummaryData): PullSummary {
  return {
    number: pull.number,
    nodeId: pull.node_id,
    state: pull.state,
    draft: pull.draft,
    headSha: pull.head.sha,
    headRef: pull.head.ref,
    baseRef: pull.base.ref,
    htmlUrl: pull.html_url,
  };
}

function toPullDetails(pull: PullDetailsData): PullDetails {
  return {
    ...toPullSummary(pull),
    merged: pull.merged ?? false,
    mergeable: pull.mergeable ?? null,
    mergeableState: pull.mergeable_state ?? null,
  };
}

function summaryFromDetails(pull: PullDetails): PullSummary {
  return {
    number: pull.number,
    nodeId: pull.nodeId,
    state: pull.state,
    draft: pull.draft,
    headSha: pull.headSha,
    headRef: pull.headRef,
    baseRef: pull.baseRef,
    htmlUrl: pull.htmlUrl,
  };
}

function appendMarker(body: string, marker: string): string {
  if (body.includes(marker)) return body;
  const separator = body.trim() === '' ? '' : '\n\n';
  return `${body}${separator}${marker}`;
}

function storedPullNumber(resultJson: string | null): number | undefined {
  if (resultJson === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultJson);
  } catch {
    return undefined;
  }
  const result = storedPullSchema.safeParse(parsed);
  if (!result.success) return undefined;
  return 'number' in result.data ? result.data.number : result.data.pull.number;
}

function storedChanged(resultJson: string | null): boolean | undefined {
  if (resultJson === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultJson);
  } catch {
    return undefined;
  }
  const result = storedChangedSchema.safeParse(parsed);
  return result.success ? result.data.changed : undefined;
}

export function createGithubClient(options: GithubClientOptions): GithubClient {
  const token = options.token;
  const redact = options.redact ?? identityRedact;
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const sleep = options.sleep ?? defaultSleep;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const ledger = options.effects;
  const apiBase = trimEndChars(options.apiBase ?? DEFAULT_API_BASE, '/');
  const { owner, name } = parseRepo(options.repo);
  const repoRoot = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

  function sanitize(value: string): string {
    let message = value;
    if (token !== '') message = message.split(token).join('[REDACTED]');
    message = message.replace(/Authorization:\s*(?:Bearer\s+)?[^\s"']+/gi, '[REDACTED_AUTH]');
    message = message.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
    message = redact(message);
    if (token !== '') message = message.split(token).join('[REDACTED]');
    return message;
  }

  function buildHeaders(hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': USER_AGENT,
    };
    if (hasBody) headers['Content-Type'] = 'application/json';
    return headers;
  }

  function networkError(method: HttpMethod, path: string, error: unknown): GithubError {
    const reason = error instanceof Error ? error.message : String(error);
    return new GithubError(
      'network',
      sanitize(`${method} ${path} failed: ${reason}`),
      method,
      path,
    );
  }

  function httpError(
    method: HttpMethod,
    path: string,
    status: number,
    bodyText: string,
  ): GithubError {
    const detail = responseDetail(bodyText);
    const suffix = detail === '' ? '' : `: ${detail}`;
    return new GithubError(
      'http',
      sanitize(`${method} ${path} failed with HTTP ${status}${suffix}`),
      method,
      path,
      status,
    );
  }

  function parseJson(
    text: string,
    method: HttpMethod,
    path: string,
    status: number,
  ): unknown {
    if (text.trim() === '') return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new GithubError(
        'invalid_json',
        sanitize(`${method} ${path} returned invalid JSON`),
        method,
        path,
        status,
      );
    }
  }

  function parseWith<T>(
    schema: z.ZodType<T>,
    data: unknown,
    method: HttpMethod,
    path: string,
    status: number,
  ): T {
    const result = schema.safeParse(data);
    if (!result.success) {
      const detail = result.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      throw new GithubError(
        'invalid_response',
        sanitize(`${method} ${path} returned an unexpected response: ${detail}`),
        method,
        path,
        status,
      );
    }
    return result.data;
  }

  function claimEffect(
    idemKey: string,
    kind: string,
    taskId: string | null,
    requestPayload: unknown,
  ): ClaimResult | undefined {
    if (ledger === undefined) return undefined;
    return claim(ledger.db, {
      idemKey,
      kind,
      taskId,
      request: requestPayload,
      now: ledger.now(),
    });
  }

  function completeEffect(idemKey: string, result: unknown): void {
    if (ledger === undefined) return;
    complete(ledger.db, idemKey, result, ledger.now());
  }

  async function request(options: RequestOptions): Promise<RawResponse> {
    const url = buildUrl(apiBase, options.path, options.query);
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    let attempt = 0;
    for (;;) {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: options.method,
          headers: buildHeaders(body !== undefined),
          body,
        });
      } catch (error) {
        if (attempt >= maxRetries) throw networkError(options.method, options.path, error);
        await sleep(backoffMs(attempt));
        attempt += 1;
        continue;
      }
      const text = await readBody(response);
      if (response.status >= 200 && response.status < 300) {
        return {
          status: response.status,
          data: parseJson(text, options.method, options.path, response.status),
        };
      }
      if (attempt < maxRetries) {
        const delay = retryDelayMs(response, attempt);
        if (delay !== undefined) {
          await sleep(delay);
          attempt += 1;
          continue;
        }
      }
      throw httpError(options.method, options.path, response.status, text);
    }
  }

  async function getRepo(): Promise<RepoInfo> {
    const response = await request({ method: 'GET', path: repoRoot });
    const data = parseWith(repoSchema, response.data, 'GET', repoRoot, response.status);
    return {
      fullName: data.full_name,
      defaultBranch: data.default_branch,
      private: data.private,
      fork: data.fork,
    };
  }

  async function getBranchSha(branch: string): Promise<string | undefined> {
    const path = `${repoRoot}/git/ref/heads/${encodeBranchPath(branch)}`;
    try {
      const response = await request({ method: 'GET', path });
      const data = parseWith(refSchema, response.data, 'GET', path, response.status);
      return data.object.sha;
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return undefined;
      throw error;
    }
  }

  async function findPullByBranch(branch: string): Promise<PullSummary | undefined> {
    const path = `${repoRoot}/pulls`;
    const response = await request({
      method: 'GET',
      path,
      query: { head: `${owner}:${branch}`, state: 'all' },
    });
    const pulls = parseWith(
      z.array(pullSummarySchema),
      response.data,
      'GET',
      path,
      response.status,
    );
    if (pulls.length > 1) {
      throw new GithubError(
        'ambiguous',
        sanitize(`Expected at most one pull request for ${owner}:${branch}, found ${pulls.length}`),
        'GET',
        path,
        response.status,
      );
    }
    const first = pulls[0];
    return first === undefined ? undefined : toPullSummary(first);
  }

  async function getPull(number: number): Promise<PullDetails> {
    const path = `${repoRoot}/pulls/${number}`;
    const response = await request({ method: 'GET', path });
    const data = parseWith(pullDetailsSchema, response.data, 'GET', path, response.status);
    return toPullDetails(data);
  }

  async function createDraftPull(input: EnsureDraftPullInput): Promise<PullSummary> {
    const marker = `<!-- nightops task=${input.taskId} -->`;
    const path = `${repoRoot}/pulls`;
    const payload = {
      title: input.title,
      head: input.branch,
      base: input.base,
      body: appendMarker(input.body, marker),
      draft: true,
    };
    const response = await request({ method: 'POST', path, body: payload });
    const data = parseWith(pullSummarySchema, response.data, 'POST', path, response.status);
    return toPullSummary(data);
  }

  async function ensureDraftPull(input: EnsureDraftPullInput): Promise<EnsureDraftPullResult> {
    assertNightopsRef(input.branch);
    const idemKey = `pr:${options.repo}:${input.branch}`;
    const claimed = claimEffect(idemKey, 'github.create_pr', input.taskId, {
      branch: input.branch,
      base: input.base,
      title: input.title,
    });
    if (claimed?.status === 'already_done') {
      const storedNumber = storedPullNumber(claimed.row.result_json);
      if (storedNumber !== undefined) {
        return { pull: summaryFromDetails(await getPull(storedNumber)), created: false };
      }
    }
    const existing = await findPullByBranch(input.branch);
    if (existing !== undefined) {
      completeEffect(idemKey, { pull: existing });
      return { pull: existing, created: false };
    }
    const created = await createDraftPull(input);
    completeEffect(idemKey, { pull: created });
    return { pull: created, created: true };
  }

  async function runMarkReadyMutation(nodeId: string): Promise<void> {
    const path = '/graphql';
    const response = await request({
      method: 'POST',
      path,
      body: {
        query: MARK_READY_MUTATION,
        variables: { pullRequestId: nodeId },
      },
    });
    const envelope = parseWith(graphqlEnvelopeSchema, response.data, 'POST', path, response.status);
    if (envelope.errors !== undefined && envelope.errors.length > 0) {
      const messages = envelope.errors.map((error) => error.message).join('; ');
      throw new GithubError(
        'graphql',
        sanitize(`GraphQL mark-ready failed: ${messages}`),
        'POST',
        path,
        response.status,
      );
    }
    if (envelope.data?.markPullRequestReadyForReview?.pullRequest === undefined) {
      throw new GithubError(
        'verification',
        sanitize('GraphQL mark-ready response did not include the pull request'),
        'POST',
        path,
        response.status,
      );
    }
  }

  async function markReady(input: MarkReadyInput): Promise<{ changed: boolean }> {
    const pull = await getPull(input.number);
    const pullPath = `${repoRoot}/pulls/${input.number}`;
    if (pull.headSha !== input.expectedHeadSha) {
      throw new GithubError(
        'stale_head',
        sanitize(
          `Pull request #${input.number} head is ${pull.headSha}, expected ${input.expectedHeadSha}`,
        ),
        'GET',
        pullPath,
      );
    }
    const idemKey = `ready:${options.repo}:${input.number}:${input.expectedHeadSha}`;
    const claimed = claimEffect(idemKey, 'github.mark_ready', null, {
      number: input.number,
      expectedHeadSha: input.expectedHeadSha,
    });
    if (!pull.draft) {
      if (claimed !== undefined && claimed.status !== 'already_done') {
        completeEffect(idemKey, { changed: false });
      }
      return { changed: false };
    }
    if (claimed?.status === 'already_done') {
      return { changed: storedChanged(claimed.row.result_json) ?? true };
    }
    await runMarkReadyMutation(pull.nodeId);
    const verified = await getPull(input.number);
    if (verified.draft !== false) {
      throw new GithubError(
        'verification',
        sanitize(`Pull request #${input.number} is still a draft after mark-ready`),
        'GET',
        pullPath,
      );
    }
    completeEffect(idemKey, { changed: true });
    return { changed: true };
  }

  async function listAllComments(number: number): Promise<{ body: string }[]> {
    const path = `${repoRoot}/issues/${number}/comments`;
    const all: { body: string }[] = [];
    for (let page = 1; ; page += 1) {
      const response = await request({
        method: 'GET',
        path,
        query: { per_page: String(COMMENTS_PAGE_SIZE), page: String(page) },
      });
      const batch = parseWith(commentsSchema, response.data, 'GET', path, response.status);
      all.push(...batch);
      if (batch.length < COMMENTS_PAGE_SIZE) return all;
    }
  }

  async function ensureComment(input: EnsureCommentInput): Promise<{ posted: boolean }> {
    const marker = `<!-- nightops comment=${input.kind} sha=${input.headSha.slice(0, 7)} -->`;
    const idemKey = `comment:${options.repo}:${input.number}:${input.kind}:${input.headSha}`;
    const claimed = claimEffect(idemKey, 'github.comment', null, {
      number: input.number,
      kind: input.kind,
      headSha: input.headSha,
    });
    const comments = await listAllComments(input.number);
    if (comments.some((comment) => comment.body.includes(marker))) {
      if (claimed !== undefined && claimed.status !== 'already_done') {
        completeEffect(idemKey, { posted: false });
      }
      return { posted: false };
    }
    const path = `${repoRoot}/issues/${input.number}/comments`;
    await request({
      method: 'POST',
      path,
      body: { body: appendMarker(input.body, marker) },
    });
    completeEffect(idemKey, { posted: true });
    return { posted: true };
  }

  async function addLabel(number: number, label: string): Promise<void> {
    const path = `${repoRoot}/issues/${number}/labels`;
    await request({ method: 'POST', path, body: { labels: [label] } });
  }

  async function closePull(number: number): Promise<void> {
    const idemKey = `close:${options.repo}:${number}`;
    const claimed = claimEffect(idemKey, 'github.close_pr', null, { number });
    if (claimed?.status === 'already_done') return;
    const path = `${repoRoot}/pulls/${number}`;
    await request({ method: 'PATCH', path, body: { state: 'closed' } });
    completeEffect(idemKey, { closed: true });
  }

  async function getCommitChecks(sha: string): Promise<CommitChecks> {
    const checksPath = `${repoRoot}/commits/${sha}/check-runs`;
    const checksResponse = await request({ method: 'GET', path: checksPath });
    const checks = parseWith(
      checkRunsSchema,
      checksResponse.data,
      'GET',
      checksPath,
      checksResponse.status,
    );
    const statusPath = `${repoRoot}/commits/${sha}/status`;
    const statusResponse = await request({ method: 'GET', path: statusPath });
    const statuses = parseWith(
      combinedStatusSchema,
      statusResponse.data,
      'GET',
      statusPath,
      statusResponse.status,
    );
    return {
      checkRuns: checks.check_runs.map((run) => ({
        name: run.name,
        status: run.status,
        conclusion: run.conclusion ?? null,
      })),
      statuses: statuses.statuses.map((entry) => ({
        context: entry.context,
        state: entry.state,
      })),
    };
  }

  return {
    getRepo,
    getBranchSha,
    findPullByBranch,
    getPull,
    ensureDraftPull,
    markReady,
    ensureComment,
    addLabel,
    closePull,
    getCommitChecks,
  };
}

function responseDetail(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') return '';
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === 'object' && parsed !== null && 'message' in parsed) {
      const message = (parsed as { message?: unknown }).message;
      if (typeof message === 'string') return message;
    }
  } catch {
    return trimmed.slice(0, 500);
  }
  return trimmed.slice(0, 500);
}

async function readBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function parseSeconds(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.round(seconds * 1000);
}

function parseReset(value: string | null): number | undefined {
  if (value === null) return undefined;
  const epochSeconds = Number(value);
  if (!Number.isFinite(epochSeconds)) return undefined;
  return Math.max(0, epochSeconds * 1000 - Date.now());
}

function rateLimitDelay(response: Response, attempt: number): number {
  const retryAfter = parseSeconds(response.headers.get('retry-after'));
  if (retryAfter !== undefined) return Math.min(retryAfter, MAX_RATE_LIMIT_WAIT_MS);
  const reset = parseReset(response.headers.get('x-ratelimit-reset'));
  if (reset !== undefined) return Math.min(reset, MAX_RATE_LIMIT_WAIT_MS);
  return backoffMs(attempt);
}

function retryDelayMs(response: Response, attempt: number): number | undefined {
  if (response.status === 403) {
    const rateLimited =
      response.headers.get('x-ratelimit-remaining') === '0' ||
      response.headers.get('retry-after') !== null;
    return rateLimited ? rateLimitDelay(response, attempt) : undefined;
  }
  return RETRYABLE_STATUSES.has(response.status) ? backoffMs(attempt) : undefined;
}