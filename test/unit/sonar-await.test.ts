import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type {
  SonarClient,
  SonarFetch,
  SonarHttpResponse,
} from "../../src/tools/sonar.ts";
import { createSonarClient } from "../../src/tools/sonar.ts";

const HOST = "https://sonarcloud.io";
const TOKEN = "test-token-not-real";
const ORG = "dineshrajdhanapathydd";
const PROJECT = "project-key";
const HEAD = "head-sha";

function loadFixture<T>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/sonar/${name}.json`, import.meta.url), "utf8"),
  ) as T;
}

function jsonResponse(body: unknown, status = 200): SonarHttpResponse {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface FetchCall {
  url: string;
  method: string;
}

function makeFetch(handler: (url: URL) => SonarHttpResponse): {
  fetchImpl: SonarFetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetchImpl: SonarFetch = async (url, init) => {
    calls.push({ url, method: init.method });
    return handler(new URL(url));
  };
  return { fetchImpl, calls };
}

function pullRequestList(sha: string, qualityGateStatus = "OK"): unknown {
  return {
    pullRequests: [
      {
        key: "1",
        analysisDate: "2026-12-22T11:08:24+0000",
        status: { qualityGateStatus },
        commit: { sha },
      },
    ],
  };
}

function gateWithLevel(level: string): unknown {
  return {
    component: {
      measures: [
        {
          metric: "quality_gate_details",
          value: JSON.stringify({ level, conditions: [] }),
        },
      ],
    },
  };
}

const issuesFixture = loadFixture<unknown>("issues-async-lib");
const gateOk = loadFixture<unknown>("gate-pr-ok");
const gateError = loadFixture<unknown>("gate-pr-error");

interface FakeTime {
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  sleeps: number[];
  now: () => number;
}

function fakeTime(start = 0): FakeTime {
  let now = start;
  const sleeps: number[] = [];
  return {
    clock: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    sleeps,
    now: () => now,
  };
}

function sequence<T>(values: readonly T[]): () => T {
  let index = 0;
  return () => {
    const value = values[Math.min(index, values.length - 1)] as T;
    index += 1;
    return value;
  };
}

interface AwaitFetchOptions {
  analysisShas: readonly (string | undefined)[];
  gate?: unknown;
  issues?: unknown;
}

function makeAwaitFetch(options: AwaitFetchOptions): {
  fetchImpl: SonarFetch;
  calls: FetchCall[];
  analysisCalls: () => number;
  gateCalls: () => number;
  issueCalls: () => number;
} {
  let analysisCalls = 0;
  let gateCalls = 0;
  let issueCalls = 0;
  const { fetchImpl, calls } = makeFetch((url) => {
    if (url.pathname === "/api/project_pull_requests/list") {
      const index = Math.min(analysisCalls, options.analysisShas.length - 1);
      const sha = options.analysisShas[index];
      analysisCalls += 1;
      return jsonResponse(sha === undefined ? { pullRequests: [] } : pullRequestList(sha));
    }
    if (url.pathname === "/api/measures/component") {
      gateCalls += 1;
      return jsonResponse(options.gate ?? gateOk);
    }
    if (url.pathname === "/api/issues/search") {
      issueCalls += 1;
      return jsonResponse(options.issues ?? issuesFixture);
    }
    throw new Error(`unexpected path ${url.pathname}`);
  });
  return {
    fetchImpl,
    calls,
    analysisCalls: () => analysisCalls,
    gateCalls: () => gateCalls,
    issueCalls: () => issueCalls,
  };
}

function makeClient(
  fetchImpl: SonarFetch,
  time: FakeTime,
): SonarClient {
  return createSonarClient({
    host: HOST,
    token: TOKEN,
    organization: ORG,
    projectKey: PROJECT,
    fetch: fetchImpl,
    clock: time.clock,
    sleep: time.sleep,
  });
}

describe("awaitGate", () => {
  it("waits for the analysis of the head commit and returns OK", async () => {
    const time = fakeTime();
    const awaitFetch = makeAwaitFetch({ analysisShas: ["old-sha", HEAD] });
    const client = makeClient(awaitFetch.fetchImpl, time);

    const result = await client.awaitGate({
      prNumber: 1,
      headSha: HEAD,
      timeoutMs: 10_000,
      pollIntervalMs: 1000,
      readHeadSha: async () => HEAD,
    });

    expect(result.status).toBe("OK");
    expect(result.reason).toBe("ok");
    expect(result.revision).toBe(HEAD);
    expect(result.conditions).toHaveLength(6);
    expect(result.newIssues).toHaveLength(12);
    expect(result.fetchedAt).toBe(new Date(time.now()).toISOString());
    expect(awaitFetch.analysisCalls()).toBeGreaterThanOrEqual(2);
    expect(time.sleeps).toEqual([1000]);
  });

  it("returns ERROR with conditions for the right commit", async () => {
    const time = fakeTime();
    const awaitFetch = makeAwaitFetch({ analysisShas: [HEAD], gate: gateError });
    const client = makeClient(awaitFetch.fetchImpl, time);

    const result = await client.awaitGate({
      prNumber: 1,
      headSha: HEAD,
      timeoutMs: 10_000,
      pollIntervalMs: 1000,
      readHeadSha: async () => HEAD,
    });

    expect(result.status).toBe("ERROR");
    expect(result.reason).toBe("gate_error");
    expect(result.revision).toBe(HEAD);
    expect(
      result.conditions.find((condition) => condition.metric === "new_reliability_rating")
        ?.actual,
    ).toBe("4");
    expect(
      result.conditions.find((condition) => condition.metric === "new_coverage")?.actual,
    ).toBe("76.8");
    expect(result.newIssues).toHaveLength(12);
  });

  it("returns TIMEOUT, never OK, when the analysis never matches", async () => {
    const time = fakeTime();
    const awaitFetch = makeAwaitFetch({ analysisShas: ["old-sha"] });
    const client = makeClient(awaitFetch.fetchImpl, time);

    const result = await client.awaitGate({
      prNumber: 1,
      headSha: HEAD,
      timeoutMs: 250,
      pollIntervalMs: 100,
      readHeadSha: async () => HEAD,
    });

    expect(result.status).toBe("TIMEOUT");
    expect(result.reason).toBe("timeout");
    expect(result.revision).toBeUndefined();
    expect(result.conditions).toEqual([]);
    expect(result.newIssues).toEqual([]);
    expect(awaitFetch.gateCalls()).toBe(0);
    expect(awaitFetch.issueCalls()).toBe(0);
  });

  it("never returns a gate for an older commit", async () => {
    const time = fakeTime();
    const awaitFetch = makeAwaitFetch({ analysisShas: ["old-sha"], gate: gateOk });
    const client = makeClient(awaitFetch.fetchImpl, time);

    const result = await client.awaitGate({
      prNumber: 1,
      headSha: HEAD,
      timeoutMs: 250,
      pollIntervalMs: 100,
      readHeadSha: async () => HEAD,
    });

    expect(result.status).toBe("TIMEOUT");
    expect(result.status).not.toBe("OK");
    expect(result.status).not.toBe("ERROR");
    expect(result.revision).toBeUndefined();
    expect(awaitFetch.gateCalls()).toBe(0);
  });

  it("returns NONE head_changed as soon as the pull request moves", async () => {
    const time = fakeTime();
    const awaitFetch = makeAwaitFetch({ analysisShas: ["old-sha", HEAD] });
    const client = makeClient(awaitFetch.fetchImpl, time);

    const result = await client.awaitGate({
      prNumber: 1,
      headSha: HEAD,
      timeoutMs: 10_000,
      pollIntervalMs: 1000,
      readHeadSha: sequence([HEAD, "moved-sha"]),
    });

    expect(result.status).toBe("NONE");
    expect(result.reason).toBe("head_changed");
    expect(result.revision).toBeUndefined();
    expect(awaitFetch.gateCalls()).toBe(0);
    expect(awaitFetch.issueCalls()).toBe(0);
  });

  it("returns NONE no_gate after a few rounds without gate details", async () => {
    const time = fakeTime();
    const awaitFetch = makeAwaitFetch({
      analysisShas: [HEAD],
      gate: gateWithLevel("WARN"),
    });
    const client = makeClient(awaitFetch.fetchImpl, time);

    const result = await client.awaitGate({
      prNumber: 1,
      headSha: HEAD,
      timeoutMs: 10_000,
      pollIntervalMs: 100,
      readHeadSha: async () => HEAD,
    });

    expect(result.status).toBe("NONE");
    expect(result.reason).toBe("no_gate");
    expect(result.revision).toBe(HEAD);
    expect(time.sleeps).toEqual([100, 100]);
    expect(awaitFetch.issueCalls()).toBe(0);
  });

  it("returns OK only when both the gate and the check pass", async () => {
    const time = fakeTime();
    const awaitFetch = makeAwaitFetch({ analysisShas: [HEAD] });
    const client = makeClient(awaitFetch.fetchImpl, time);

    const result = await client.awaitGate({
      prNumber: 1,
      headSha: HEAD,
      timeoutMs: 10_000,
      pollIntervalMs: 1000,
      readHeadSha: async () => HEAD,
      githubCheck: async () => ({
        name: "SonarCloud Code Analysis",
        status: "completed",
        conclusion: "success",
      }),
    });

    expect(result.status).toBe("OK");
    expect(result.reason).toBe("ok");
    expect(result.newIssues).toHaveLength(12);
  });

  it("returns ERROR signals_disagree when Sonar is OK but the check fails", async () => {
    const time = fakeTime();
    const awaitFetch = makeAwaitFetch({ analysisShas: [HEAD] });
    const client = makeClient(awaitFetch.fetchImpl, time);

    const result = await client.awaitGate({
      prNumber: 1,
      headSha: HEAD,
      timeoutMs: 10_000,
      pollIntervalMs: 1000,
      readHeadSha: async () => HEAD,
      githubCheck: async () => ({
        name: "SonarCloud Code Analysis",
        status: "completed",
        conclusion: "failure",
      }),
    });

    expect(result.status).toBe("ERROR");
    expect(result.reason).toBe("signals_disagree");
  });

  it("returns ERROR signals_disagree when Sonar fails but the check passes", async () => {
    const time = fakeTime();
    const awaitFetch = makeAwaitFetch({ analysisShas: [HEAD], gate: gateError });
    const client = makeClient(awaitFetch.fetchImpl, time);

    const result = await client.awaitGate({
      prNumber: 1,
      headSha: HEAD,
      timeoutMs: 10_000,
      pollIntervalMs: 1000,
      readHeadSha: async () => HEAD,
      githubCheck: async () => ({
        name: "SonarCloud Code Analysis",
        status: "completed",
        conclusion: "success",
      }),
    });

    expect(result.status).toBe("ERROR");
    expect(result.reason).toBe("signals_disagree");
  });

  it("waits for a supplied check to appear", async () => {
    const time = fakeTime();
    const awaitFetch = makeAwaitFetch({ analysisShas: [HEAD] });
    const client = makeClient(awaitFetch.fetchImpl, time);
    let checkCalls = 0;

    const result = await client.awaitGate({
      prNumber: 1,
      headSha: HEAD,
      timeoutMs: 10_000,
      pollIntervalMs: 1000,
      readHeadSha: async () => HEAD,
      githubCheck: () => {
        checkCalls += 1;
        if (checkCalls < 2) return undefined;
        return {
          name: "SonarCloud Code Analysis",
          status: "completed",
          conclusion: "success",
        };
      },
    });

    expect(result.status).toBe("OK");
    expect(checkCalls).toBeGreaterThanOrEqual(2);
    expect(time.sleeps).toEqual([1000]);
  });
});