import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { BranchPolicyError } from '../../src/guards/branch-policy.ts';
import { claim, complete, get } from '../../src/store/effects.ts';
import type { Db } from '../../src/store/sqlite.ts';
import { createGithubClient } from '../../src/tools/github.ts';
import type {
  GithubClient,
  GithubClientOptions,
  GithubError,
  GithubErrorKind,
} from '../../src/tools/github.ts';
import { createTempDb } from './store-test-helpers.ts';

const REPO = 'dineshrajdhanapathyDD/async';
const TOKEN = 'test-token-not-real';
const NOW = '2026-01-01T00:00:00.000Z';
const FORBIDDEN_NAME = /merge|approve|force|delete|rebase|squash/i;

interface RepoFixture {
  full_name: string;
  default_branch: string;
  private: boolean;
  fork: boolean;
}

interface PullFixture {
  number: number;
  node_id: string;
  state: string;
  draft: boolean;
  merged: boolean;
  html_url: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  mergeable: boolean | null;
  mergeable_state: string | null;
}

interface CommentFixture {
  body: string;
}

interface CheckRunsFixture {
  check_runs: { name: string; status: string; conclusion: string | null }[];
}

interface CommitStatusFixture {
  statuses: { context: string; state: string }[];
}

interface RefFixture {
  object: { sha: string };
}

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

type FetchHandler = (call: FetchCall) => Response | Promise<Response>;

function loadFixture<T>(name: string): T {
  const url = new URL(`../fixtures/github/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as T;
}

const repoFixture = loadFixture<RepoFixture>('repo-async');
const pullFixture = loadFixture<PullFixture>('pull-closed-spike');
const listPullFixture = loadFixture<PullFixture>('pulls-list-by-head');
const commentsFixture = loadFixture<CommentFixture[]>('issue-comments');
const checkRunsFixture = loadFixture<CheckRunsFixture>('check-runs');
const commitStatusFixture = loadFixture<CommitStatusFixture>('commit-status');
const refFixture = loadFixture<RefFixture>('ref-master');

const observedCalls: FetchCall[] = [];

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function makeFetch(handler: FetchHandler): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body) as unknown;
      } catch {
        body = init.body;
      }
    }
    const call: FetchCall = { url, method: init?.method ?? 'GET', headers, body };
    calls.push(call);
    observedCalls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

function makeClient(
  fetchImpl: typeof fetch,
  overrides: Partial<GithubClientOptions> = {},
): GithubClient {
  return createGithubClient({
    token: TOKEN,
    repo: REPO,
    fetch: fetchImpl,
    redact: (value) => value,
    sleep: async () => {},
    ...overrides,
  });
}

function recordingSleep(): { sleep: (ms: number) => Promise<void>; waits: number[] } {
  const waits: number[] = [];
  return {
    waits,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  };
}

function tempEffects(): { db: Db; now: () => string } {
  const { db } = createTempDb();
  return { db, now: () => NOW };
}

async function expectGithubError(
  promise: Promise<unknown>,
  kind: GithubErrorKind,
): Promise<GithubError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    const githubError = error as GithubError;
    expect(githubError.name).toBe('GithubError');
    expect(githubError.kind).toBe(kind);
    return githubError;
  }
  throw new Error(`Expected a GithubError of kind ${kind}`);
}

function pullWith(overrides: Partial<PullFixture>): PullFixture {
  return { ...pullFixture, ...overrides };
}

function graphqlReadyResponse(): Response {
  return jsonResponse({
    data: {
      markPullRequestReadyForReview: {
        pullRequest: { id: pullFixture.node_id, number: pullFixture.number, isDraft: false },
      },
    },
  });
}

afterAll(() => {
  for (const call of observedCalls) {
    expect(call.method).not.toBe('DELETE');
    expect(call.method).not.toBe('PUT');
    expect(call.url).not.toContain('/merge');
    expect(call.url).not.toContain(TOKEN);
  }
});

describe('GitHub read methods', () => {
  it('reads repository metadata and sends the required headers', async () => {
    const { fetch, calls } = makeFetch(() => jsonResponse(repoFixture));
    const client = makeClient(fetch);

    await expect(client.getRepo()).resolves.toEqual({
      fullName: REPO,
      defaultBranch: 'master',
      private: false,
      fork: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`https://api.github.com/repos/${REPO}`);
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.headers['accept']).toBe('application/vnd.github+json');
    expect(calls[0]?.headers['x-github-api-version']).toBe('2022-11-28');
    expect(calls[0]?.headers['user-agent']).toBe('repoguardian-nightops');
  });

  it('reads a branch sha and returns undefined for a missing branch', async () => {
    const { fetch, calls } = makeFetch(() => jsonResponse(refFixture));
    const client = makeClient(fetch);

    await expect(client.getBranchSha('master')).resolves.toBe(refFixture.object.sha);
    expect(calls[0]?.url).toBe(`https://api.github.com/repos/${REPO}/git/ref/heads/master`);

    const missing = makeFetch(() => jsonResponse({ message: 'Not Found' }, 404));
    const missingClient = makeClient(missing.fetch);
    await expect(missingClient.getBranchSha('nightops/missing')).resolves.toBeUndefined();
    expect(missing.calls).toHaveLength(1);
  });

  it('finds no pull request, one pull request, or rejects an ambiguous branch', async () => {
    const none = makeFetch(() => jsonResponse([]));
    const noneClient = makeClient(none.fetch);
    await expect(noneClient.findPullByBranch('nightops/fix-abc')).resolves.toBeUndefined();
    const url = new URL(none.calls[0]?.url ?? '');
    expect(url.searchParams.get('head')).toBe(`${REPO.split('/')[0]}:nightops/fix-abc`);
    expect(url.searchParams.get('state')).toBe('all');

    const one = makeFetch(() => jsonResponse([listPullFixture]));
    const oneClient = makeClient(one.fetch);
    await expect(oneClient.findPullByBranch('nightops/fix-abc')).resolves.toEqual({
      number: listPullFixture.number,
      nodeId: listPullFixture.node_id,
      state: listPullFixture.state,
      draft: listPullFixture.draft,
      headSha: listPullFixture.head.sha,
      headRef: listPullFixture.head.ref,
      baseRef: listPullFixture.base.ref,
      htmlUrl: listPullFixture.html_url,
    });

    const ambiguous = makeFetch(() => jsonResponse([listPullFixture, listPullFixture]));
    const ambiguousClient = makeClient(ambiguous.fetch);
    const error = await expectGithubError(
      ambiguousClient.findPullByBranch('nightops/fix-abc'),
      'ambiguous',
    );
    expect(error.status).toBe(200);
  });

  it('reads pull request details', async () => {
    const { fetch } = makeFetch(() => jsonResponse(pullFixture));
    const client = makeClient(fetch);

    await expect(client.getPull(pullFixture.number)).resolves.toEqual({
      number: pullFixture.number,
      nodeId: pullFixture.node_id,
      state: pullFixture.state,
      draft: pullFixture.draft,
      merged: pullFixture.merged,
      headSha: pullFixture.head.sha,
      headRef: pullFixture.head.ref,
      baseRef: pullFixture.base.ref,
      htmlUrl: pullFixture.html_url,
      mergeable: pullFixture.mergeable,
      mergeableState: pullFixture.mergeable_state,
    });
  });

  it('reads check runs and commit statuses', async () => {
    const { fetch, calls } = makeFetch((call) =>
      call.url.endsWith('/check-runs')
        ? jsonResponse(checkRunsFixture)
        : jsonResponse(commitStatusFixture),
    );
    const client = makeClient(fetch);

    const result = await client.getCommitChecks(pullFixture.head.sha);
    expect(result.checkRuns).toHaveLength(checkRunsFixture.check_runs.length);
    expect(result.checkRuns[0]).toEqual({
      name: checkRunsFixture.check_runs[0]?.name,
      status: checkRunsFixture.check_runs[0]?.status,
      conclusion: checkRunsFixture.check_runs[0]?.conclusion ?? null,
    });
    expect(result.statuses).toEqual([]);
    expect(calls.map((call) => call.url)).toEqual([
      `https://api.github.com/repos/${REPO}/commits/${pullFixture.head.sha}/check-runs`,
      `https://api.github.com/repos/${REPO}/commits/${pullFixture.head.sha}/status`,
    ]);
  });
});

describe('ensureDraftPull', () => {
  const input = {
    branch: 'nightops/fix-abc',
    base: 'master',
    title: 'Fix the thing',
    body: 'Summary of the fix.',
    taskId: 'task-1',
  };

  it('does not create a pull request when one already exists', async () => {
    const { fetch, calls } = makeFetch(() => jsonResponse([listPullFixture]));
    const client = makeClient(fetch);

    const result = await client.ensureDraftPull(input);
    expect(result.created).toBe(false);
    expect(result.pull.number).toBe(listPullFixture.number);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  });

  it('creates a draft pull request with the hidden task marker', async () => {
    const created = { ...listPullFixture, draft: true };
    const { fetch, calls } = makeFetch((call) =>
      call.method === 'POST' ? jsonResponse(created, 201) : jsonResponse([]),
    );
    const client = makeClient(fetch);

    const result = await client.ensureDraftPull(input);
    expect(result.created).toBe(true);
    const post = calls.find((call) => call.method === 'POST');
    expect(post?.url).toBe(`https://api.github.com/repos/${REPO}/pulls`);
    expect(post?.body).toMatchObject({
      title: input.title,
      head: input.branch,
      base: input.base,
      draft: true,
    });
    const body = (post?.body as { body: string }).body;
    expect(body).toContain(input.body);
    expect(body).toContain('<!-- nightops task=task-1 -->');
  });

  it.each(['main', 'master', 'feature/x', 'nightops/'])(
    'rejects %s before any network call',
    async (branch) => {
      const { fetch, calls } = makeFetch(() => jsonResponse({}));
      const client = makeClient(fetch);

      await expect(client.ensureDraftPull({ ...input, branch })).rejects.toBeInstanceOf(
        BranchPolicyError,
      );
      expect(calls).toHaveLength(0);
    },
  );

  it('completes an interrupted effect when the pull request already exists', async () => {
    const { db, now } = tempEffects();
    const idemKey = `pr:${REPO}:${input.branch}`;
    claim(db, {
      idemKey,
      kind: 'github.create_pr',
      taskId: input.taskId,
      request: { branch: input.branch },
      now: NOW,
    });
    const existing = {
      ...listPullFixture,
      head: { ...listPullFixture.head, ref: input.branch },
    };
    const { fetch, calls } = makeFetch(() => jsonResponse([existing]));
    const client = makeClient(fetch, { effects: { db, now } });

    const result = await client.ensureDraftPull(input);
    expect(result.created).toBe(false);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
    expect(get(db, idemKey)?.state).toBe('done');
    expect(JSON.parse(get(db, idemKey)?.result_json ?? '{}')).toMatchObject({
      pull: { number: existing.number },
    });
  });

  it('does not create a second pull request after a completed effect', async () => {
    const { db, now } = tempEffects();
    const created = { ...listPullFixture, draft: true };
    const { fetch, calls } = makeFetch((call) => {
      if (call.method === 'POST') return jsonResponse(created, 201);
      if (call.url.includes('/pulls?')) return jsonResponse([]);
      return jsonResponse(pullFixture);
    });
    const client = makeClient(fetch, { effects: { db, now } });

    const first = await client.ensureDraftPull(input);
    expect(first.created).toBe(true);
    const second = await client.ensureDraftPull(input);
    expect(second.created).toBe(false);
    expect(second.pull.number).toBe(pullFixture.number);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(get(db, `pr:${REPO}:${input.branch}`)?.state).toBe('done');
  });
});

describe('markReady', () => {
  const expectedHeadSha = pullFixture.head.sha;

  it('refuses to mark a pull request whose head moved', async () => {
    const { fetch, calls } = makeFetch(() => jsonResponse(pullFixture));
    const client = makeClient(fetch);

    const error = await expectGithubError(
      client.markReady({ number: 1, expectedHeadSha: 'different-sha' }),
      'stale_head',
    );
    expect(error.method).toBe('GET');
    expect(calls).toHaveLength(1);
  });

  it('does nothing when the pull request is already ready', async () => {
    const { fetch, calls } = makeFetch(() => jsonResponse(pullWith({ draft: false })));
    const client = makeClient(fetch);

    await expect(client.markReady({ number: 1, expectedHeadSha })).resolves.toEqual({
      changed: false,
    });
    expect(calls.filter((call) => call.url.endsWith('/graphql'))).toHaveLength(0);
  });

  it('sends the node id to GraphQL and verifies the pull request afterwards', async () => {
    let draft = true;
    const { fetch, calls } = makeFetch((call) => {
      if (call.url.endsWith('/graphql')) {
        draft = false;
        return graphqlReadyResponse();
      }
      return jsonResponse(pullWith({ draft }));
    });
    const client = makeClient(fetch);

    await expect(client.markReady({ number: 1, expectedHeadSha })).resolves.toEqual({
      changed: true,
    });
    const graphql = calls.find((call) => call.url.endsWith('/graphql'));
    expect(graphql?.url).toBe('https://api.github.com/graphql');
    const payload = graphql?.body as { query: string; variables: { pullRequestId: string } };
    expect(payload.query).toContain('markPullRequestReadyForReview');
    expect(payload.variables.pullRequestId).toBe(pullFixture.node_id);
    expect(calls.filter((call) => call.url.endsWith('/graphql'))).toHaveLength(1);
  });

  it('throws when the pull request is still a draft after the mutation', async () => {
    const { fetch, calls } = makeFetch((call) =>
      call.url.endsWith('/graphql') ? graphqlReadyResponse() : jsonResponse(pullWith({ draft: true })),
    );
    const client = makeClient(fetch);

    await expectGithubError(client.markReady({ number: 1, expectedHeadSha }), 'verification');
    expect(calls.filter((call) => call.url.endsWith('/graphql'))).toHaveLength(1);
  });

  it('surfaces GraphQL errors', async () => {
    const { fetch } = makeFetch((call) =>
      call.url.endsWith('/graphql')
        ? jsonResponse({ errors: [{ message: 'mutation failed' }] })
        : jsonResponse(pullWith({ draft: true })),
    );
    const client = makeClient(fetch);

    await expectGithubError(client.markReady({ number: 1, expectedHeadSha }), 'graphql');
  });

  it('trusts a completed effect when the remote is still a draft', async () => {
    const { db, now } = tempEffects();
    const idemKey = `ready:${REPO}:1:${expectedHeadSha}`;
    claim(db, {
      idemKey,
      kind: 'github.mark_ready',
      taskId: null,
      request: { number: 1 },
      now: NOW,
    });
    complete(db, idemKey, { changed: true }, NOW);
    const { fetch, calls } = makeFetch(() => jsonResponse(pullWith({ draft: true })));
    const client = makeClient(fetch, { effects: { db, now } });

    await expect(client.markReady({ number: 1, expectedHeadSha })).resolves.toEqual({
      changed: true,
    });
    expect(calls.filter((call) => call.url.endsWith('/graphql'))).toHaveLength(0);
  });
});

describe('ensureComment', () => {
  const headSha = pullFixture.head.sha;
  const marker = `<!-- nightops comment=gate sha=${headSha.slice(0, 7)} -->`;

  it('finds a marker on page 2 of a paginated listing and does not post', async () => {
    const firstPage = [
      ...commentsFixture,
      ...Array.from({ length: 100 - commentsFixture.length }, (_, index) => ({
        body: `comment ${index}`,
      })),
    ];
    const { fetch, calls } = makeFetch((call) => {
      const page = new URL(call.url).searchParams.get('page');
      return jsonResponse(page === '1' ? firstPage : [{ body: `gate result\n\n${marker}` }]);
    });
    const client = makeClient(fetch);

    await expect(
      client.ensureComment({ number: 1, kind: 'gate', headSha, body: 'Gate result' }),
    ).resolves.toEqual({ posted: false });
    const gets = calls.filter((call) => call.method === 'GET');
    expect(gets).toHaveLength(2);
    expect(new URL(gets[0]?.url ?? '').searchParams.get('per_page')).toBe('100');
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  });

  it('posts once when the marker is absent and nothing on the second run', async () => {
    let storedBody: string | undefined;
    const { fetch, calls } = makeFetch((call) => {
      if (call.method === 'POST') {
        storedBody = (call.body as { body: string }).body;
        return jsonResponse({ id: 1, body: storedBody }, 201);
      }
      return jsonResponse(storedBody === undefined ? [] : [{ body: storedBody }]);
    });
    const client = makeClient(fetch);

    const first = await client.ensureComment({
      number: 1,
      kind: 'gate',
      headSha,
      body: 'Gate result',
    });
    expect(first.posted).toBe(true);
    const second = await client.ensureComment({
      number: 1,
      kind: 'gate',
      headSha,
      body: 'Gate result',
    });
    expect(second.posted).toBe(false);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(storedBody).toContain('Gate result');
    expect(storedBody).toContain(marker);
  });
});

describe('labels and closing', () => {
  it('adds a label to the issue', async () => {
    const { fetch, calls } = makeFetch(() => jsonResponse([]));
    const client = makeClient(fetch);

    await client.addLabel(1, 'nightops');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe(`https://api.github.com/repos/${REPO}/issues/1/labels`);
    expect(calls[0]?.body).toEqual({ labels: ['nightops'] });
  });

  it('closes a pull request once through the effects ledger', async () => {
    const { db, now } = tempEffects();
    const { fetch, calls } = makeFetch(() => jsonResponse(pullFixture));
    const client = makeClient(fetch, { effects: { db, now } });

    await client.closePull(1);
    await client.closePull(1);

    const patches = calls.filter((call) => call.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0]?.url).toBe(`https://api.github.com/repos/${REPO}/pulls/1`);
    expect(patches[0]?.body).toEqual({ state: 'closed' });
    expect(get(db, `close:${REPO}:1`)?.state).toBe('done');
  });
});

describe('transport', () => {
  it('retries a 502 and then succeeds', async () => {
    let calls = 0;
    const { sleep, waits } = recordingSleep();
    const { fetch } = makeFetch(() => {
      calls += 1;
      return calls === 1 ? jsonResponse({ message: 'bad gateway' }, 502) : jsonResponse(repoFixture);
    });
    const client = makeClient(fetch, { sleep });

    await expect(client.getRepo()).resolves.toMatchObject({ fullName: REPO });
    expect(calls).toBe(2);
    expect(waits).toEqual([500]);
  });

  it('retries network errors', async () => {
    let calls = 0;
    const { sleep, waits } = recordingSleep();
    const { fetch } = makeFetch(() => {
      calls += 1;
      if (calls === 1) throw new Error('socket closed');
      return jsonResponse(repoFixture);
    });
    const client = makeClient(fetch, { sleep });

    await expect(client.getRepo()).resolves.toMatchObject({ defaultBranch: 'master' });
    expect(calls).toBe(2);
    expect(waits).toEqual([500]);
  });

  it('honours retry-after on a rate limited 403', async () => {
    let calls = 0;
    const { sleep, waits } = recordingSleep();
    const { fetch } = makeFetch(() => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ message: 'rate limited' }, 403, { 'retry-after': '2' })
        : jsonResponse(repoFixture);
    });
    const client = makeClient(fetch, { sleep });

    await expect(client.getRepo()).resolves.toMatchObject({ fullName: REPO });
    expect(waits).toEqual([2000]);
  });

  it('caps a rate limit wait at five minutes', async () => {
    let calls = 0;
    const { sleep, waits } = recordingSleep();
    const { fetch } = makeFetch(() => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ message: 'rate limited' }, 403, { 'retry-after': '9999' })
        : jsonResponse(repoFixture);
    });
    const client = makeClient(fetch, { sleep });

    await expect(client.getRepo()).resolves.toMatchObject({ fullName: REPO });
    expect(waits).toEqual([300_000]);
  });

  it('backs off when a rate limited 403 has no retry headers', async () => {
    let calls = 0;
    const { sleep, waits } = recordingSleep();
    const { fetch } = makeFetch(() => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ message: 'rate limited' }, 403, { 'x-ratelimit-remaining': '0' })
        : jsonResponse(repoFixture);
    });
    const client = makeClient(fetch, { sleep });

    await expect(client.getRepo()).resolves.toMatchObject({ fullName: REPO });
    expect(waits).toEqual([500]);
  });

  it('uses x-ratelimit-reset when retry-after is absent', async () => {
    let calls = 0;
    const { sleep, waits } = recordingSleep();
    const reset = Math.floor(Date.now() / 1000) + 2;
    const { fetch } = makeFetch(() => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ message: 'rate limited' }, 403, {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(reset),
          })
        : jsonResponse(repoFixture);
    });
    const client = makeClient(fetch, { sleep });

    await expect(client.getRepo()).resolves.toMatchObject({ fullName: REPO });
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(0);
    expect(waits[0]).toBeLessThanOrEqual(2000);
  });

  it('stops after the retry cap', async () => {
    const { sleep, waits } = recordingSleep();
    const { fetch, calls } = makeFetch(() => jsonResponse({ message: 'unavailable' }, 503));
    const client = makeClient(fetch, { sleep, maxRetries: 2 });

    const error = await expectGithubError(client.getRepo(), 'http');
    expect(error.status).toBe(503);
    expect(calls).toHaveLength(3);
    expect(waits).toEqual([500, 1000]);
  });

  it.each([404, 422])('does not retry HTTP %i', async (status) => {
    const { sleep, waits } = recordingSleep();
    const { fetch, calls } = makeFetch(() => jsonResponse({ message: 'nope' }, status));
    const client = makeClient(fetch, { sleep });

    const error = await expectGithubError(client.getRepo(), 'http');
    expect(error.status).toBe(status);
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('does not retry a 403 without rate limit headers', async () => {
    const { sleep, waits } = recordingSleep();
    const { fetch, calls } = makeFetch(() => jsonResponse({ message: 'forbidden' }, 403));
    const client = makeClient(fetch, { sleep });

    const error = await expectGithubError(client.getRepo(), 'http');
    expect(error.status).toBe(403);
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('turns invalid JSON and unexpected payloads into GithubError', async () => {
    const invalidJson = makeFetch(
      () => new Response('{not json', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    await expectGithubError(makeClient(invalidJson.fetch).getRepo(), 'invalid_json');

    const invalidShape = makeFetch(() => jsonResponse({ unexpected: true }));
    await expectGithubError(makeClient(invalidShape.fetch).getRepo(), 'invalid_response');
  });

  it('never includes the token or Authorization header in errors or URLs', async () => {
    const { fetch, calls } = makeFetch(() =>
      jsonResponse(
        { message: `bad ${TOKEN} Authorization: Bearer ${TOKEN}` },
        401,
      ),
    );
    const client = makeClient(fetch, { maxRetries: 0 });

    const error = await expectGithubError(client.getRepo(), 'http');
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain('Authorization');
    expect(error.message).not.toContain(`Bearer ${TOKEN}`);
    for (const call of calls) {
      expect(call.url).not.toContain(TOKEN);
    }
  });
});

describe('export surface', () => {
  it('exposes no forbidden names on the module or the client', async () => {
    const githubModule = await import('../../src/tools/github.ts');
    for (const name of Object.keys(githubModule)) {
      expect(name).not.toMatch(FORBIDDEN_NAME);
    }

    const { fetch } = makeFetch(() => jsonResponse({}));
    const client = makeClient(fetch);
    expect(Object.keys(client).sort()).toEqual(
      [
        'addLabel',
        'closePull',
        'ensureComment',
        'ensureDraftPull',
        'findPullByBranch',
        'getBranchSha',
        'getCommitChecks',
        'getPull',
        'getRepo',
        'markReady',
      ].sort(),
    );
    for (const name of Object.keys(client)) {
      expect(name).not.toMatch(FORBIDDEN_NAME);
    }
  });
});