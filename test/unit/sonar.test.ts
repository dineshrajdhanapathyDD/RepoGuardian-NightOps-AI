import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createRedactor } from "../../src/guards/redact.ts";
import type { Finding } from "../../src/tools/prefilter.ts";
import {
  createSonarClient,
  htmlToPlainText,
  parseEffort,
  parseEffortMinutes,
  SonarError,
} from "../../src/tools/sonar.ts";
import type {
  SonarClient,
  SonarClientOptions,
  SonarFetch,
  SonarHttpResponse,
} from "../../src/tools/sonar.ts";

const HOST = "https://sonarcloud.io";
const TOKEN = "test-token-not-real";
const ORG = "dineshrajdhanapathydd";
const PROJECT = "project-key";

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
}

type FetchHandler = (
  url: URL,
  call: FetchCall,
) => SonarHttpResponse | Promise<SonarHttpResponse>;

function loadFixture<T>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/sonar/${name}.json`, import.meta.url), "utf8"),
  ) as T;
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): SonarHttpResponse {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function errorResponse(status: number, headers: Record<string, string> = {}): SonarHttpResponse {
  return new Response("", { status, headers });
}

function makeFetch(handler: FetchHandler): { fetchImpl: SonarFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: SonarFetch = async (url, init) => {
    const call: FetchCall = { url, method: init.method, headers: init.headers };
    calls.push(call);
    return handler(new URL(url), call);
  };
  return { fetchImpl, calls };
}

function makeClient(
  fetchImpl: SonarFetch,
  overrides: Partial<SonarClientOptions> = {},
): SonarClient {
  return createSonarClient({
    host: HOST,
    token: TOKEN,
    organization: ORG,
    projectKey: PROJECT,
    fetch: fetchImpl,
    redact: createRedactor([TOKEN]),
    sleep: async () => {},
    ...overrides,
  });
}

interface IssuesFixture {
  total: number;
  issues: Record<string, unknown>[];
}

const issuesFixture = loadFixture<IssuesFixture>("issues-async-lib");
const hotspotsFixture = loadFixture<unknown>("hotspots-async");
const ruleS9383 = loadFixture<unknown>("rule-javascript-S9383");
const ruleS6861 = loadFixture<unknown>("rule-javascript-S6861");
const gateOk = loadFixture<unknown>("gate-pr-ok");
const gateError = loadFixture<unknown>("gate-pr-error");
const projectStatusOk = loadFixture<unknown>("project-status-pr-ok");
const pullRequestsNightops = loadFixture<unknown>("pull-requests-nightops");

function issuePage(count: number, offset: number): Record<string, unknown>[] {
  const source = issuesFixture.issues;
  return Array.from({ length: count }, (_, index) => ({
    ...source[(offset + index) % source.length],
    key: `synthetic-${offset + index}`,
  }));
}

describe("listIssues", () => {
  it("maps the real fixture into findings and drops author data", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(issuesFixture));
    const result = await makeClient(fetchImpl).listIssues();

    expect(result.total).toBe(12);
    expect(result.truncated).toBe(false);
    expect(result.findings).toHaveLength(12);

    const mutable = result.findings.find(
      (finding) =>
        finding.rule === "javascript:S6861" &&
        finding.file === "lib/internal/setImmediate.js",
    );
    expect(mutable).toMatchObject({
      key: "AaKdDMhvvdg4iIux-P9J",
      type: "CODE_SMELL",
      severity: "CRITICAL",
      line: 3,
      effortMin: 5,
      message: "Exporting mutable 'var' binding, use 'const' instead.",
    });

    const fileLevel = result.findings.find((finding) => finding.rule === "javascript:S2187");
    expect(fileLevel?.file).toBe("support/es.test.js");
    expect(fileLevel?.line).toBeUndefined();

    expect(JSON.stringify(result.findings)).not.toContain("redacted@example.invalid");
    for (const finding of result.findings) {
      expect(finding).not.toHaveProperty("author");
    }

    const url = new URL(calls[0]?.url ?? "");
    expect(url.pathname).toBe("/api/issues/search");
    expect(url.searchParams.get("organization")).toBe(ORG);
    expect(url.searchParams.get("componentKeys")).toBe(PROJECT);
    expect(url.searchParams.get("resolved")).toBe("false");
    expect(url.searchParams.get("ps")).toBe("500");
    expect(url.searchParams.get("p")).toBe("1");
    expect(calls[0]?.method).toBe("GET");
  });

  it("keeps only OPEN, CONFIRMED and REOPENED issues", async () => {
    const base = issuesFixture.issues[0] ?? {};
    const response = {
      total: 7,
      issues: [
        { ...base, key: "open", status: "OPEN" },
        { ...base, key: "confirmed", status: "CONFIRMED" },
        { ...base, key: "reopened", status: "REOPENED" },
        { ...base, key: "resolved", status: "RESOLVED" },
        { ...base, key: "accepted", status: "ACCEPTED" },
        { ...base, key: "issue-status", status: undefined, issueStatus: "CONFIRMED" },
        { ...base, key: "closed", status: undefined, issueStatus: "CLOSED" },
      ],
    };
    const { fetchImpl } = makeFetch(() => jsonResponse(response));
    const result = await makeClient(fetchImpl).listIssues();
    expect(result.findings.map((finding) => finding.key)).toEqual([
      "open",
      "confirmed",
      "reopened",
      "issue-status",
    ]);
  });

  it("passes branch, pull request and filter parameters", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ total: 0, issues: [] }));
    await makeClient(fetchImpl).listIssues({
      branch: "main",
      pullRequest: 7,
      directories: ["lib", "test"],
      types: ["BUG", "CODE_SMELL"],
      severities: ["MAJOR", "CRITICAL"],
    });
    const url = new URL(calls[0]?.url ?? "");
    expect(url.searchParams.get("branch")).toBe("main");
    expect(url.searchParams.get("pullRequest")).toBe("7");
    expect(url.searchParams.get("directories")).toBe("lib,test");
    expect(url.searchParams.get("types")).toBe("BUG,CODE_SMELL");
    expect(url.searchParams.get("severities")).toBe("MAJOR,CRITICAL");
  });

  it("accepts scalar and empty list filters", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ total: 0, issues: [] }));
    await makeClient(fetchImpl).listIssues({
      directories: "lib",
      types: "",
      severities: [],
    });
    const url = new URL(calls[0]?.url ?? "");
    expect(url.searchParams.get("directories")).toBe("lib");
    expect(url.searchParams.has("types")).toBe(false);
    expect(url.searchParams.has("severities")).toBe(false);
  });

  it("pages through three synthetic pages", async () => {
    const total = 1200;
    const { fetchImpl, calls } = makeFetch((url) => {
      const page = Number(url.searchParams.get("p"));
      const count = page === 3 ? total - 1000 : 500;
      return jsonResponse({ total, p: page, ps: 500, issues: issuePage(count, (page - 1) * 500) });
    });
    const result = await makeClient(fetchImpl).listIssues({ maxIssues: 5000 });
    expect(result.total).toBe(total);
    expect(result.findings).toHaveLength(total);
    expect(result.truncated).toBe(false);
    expect(calls).toHaveLength(3);
  });

  it("stops at the 10000 issue window and reports truncation", async () => {
    const total = 15_000;
    const { fetchImpl, calls } = makeFetch((url) => {
      const page = Number(url.searchParams.get("p"));
      return jsonResponse({ total, p: page, ps: 500, issues: issuePage(500, (page - 1) * 500) });
    });
    const result = await makeClient(fetchImpl).listIssues();
    expect(result.total).toBe(total);
    expect(result.findings).toHaveLength(10_000);
    expect(result.truncated).toBe(true);
    expect(calls).toHaveLength(20);
  });

  it("honours maxIssues and marks the result truncated", async () => {
    const { fetchImpl } = makeFetch(() => jsonResponse(issuesFixture));
    const result = await makeClient(fetchImpl).listIssues({ maxIssues: 5 });
    expect(result.findings).toHaveLength(5);
    expect(result.truncated).toBe(true);
  });

  it("accepts a response that only exposes json()", async () => {
    const fetchImpl: SonarFetch = async () => ({
      status: 200,
      json: async () => hotspotsFixture,
    });
    await expect(makeClient(fetchImpl).countHotspots()).resolves.toBe(0);
  });
});

describe("parseEffortMinutes", () => {
  it("parses days, hours and minutes", () => {
    expect(parseEffortMinutes("5min")).toBe(5);
    expect(parseEffortMinutes("1h")).toBe(60);
    expect(parseEffortMinutes("1h 5min")).toBe(65);
    expect(parseEffortMinutes("2d")).toBe(960);
    expect(parseEffortMinutes("2d 1h 5min")).toBe(1025);
    expect(parseEffort("1h 5min")).toBe(65);
  });

  it("returns undefined for absent or garbage values", () => {
    expect(parseEffortMinutes("")).toBeUndefined();
    expect(parseEffortMinutes("garbage")).toBeUndefined();
    expect(parseEffortMinutes("5 minutes")).toBeUndefined();
    expect(parseEffortMinutes("1h 5")).toBeUndefined();
  });
});

describe("getRule", () => {
  it("converts the real S9383 description to plain text", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(ruleS9383));
    const rule = await makeClient(fetchImpl).getRule("javascript:S9383");
    expect(rule.key).toBe("javascript:S9383");
    expect(rule.name).toBe("Promises should not be left unhandled");
    expect(rule.severity).toBe("MAJOR");
    expect(rule.type).toBe("BUG");
    expect(rule.text.length).toBeGreaterThan(0);
    expect(rule.text.length).toBeLessThanOrEqual(4000);
    expect(rule.text).not.toMatch(/<[a-z!/][^>]*>/i);
    expect(rule.text).not.toContain("<p>");

    const url = new URL(calls[0]?.url ?? "");
    expect(url.pathname).toBe("/api/rules/show");
    expect(url.searchParams.get("key")).toBe("javascript:S9383");
    expect(url.searchParams.get("organization")).toBe(ORG);
  });

  it("converts the real S6861 description to plain text", async () => {
    const { fetchImpl } = makeFetch(() => jsonResponse(ruleS6861));
    const rule = await makeClient(fetchImpl).getRule("javascript:S6861");
    expect(rule.key).toBe("javascript:S6861");
    expect(rule.text.length).toBeLessThanOrEqual(4000);
    expect(rule.text).not.toMatch(/<[a-z!/][^>]*>/i);
  });

  it("falls back to mdDesc when htmlDesc is missing", async () => {
    const response = {
      rule: {
        key: "javascript:X1",
        name: "Example",
        severity: "MINOR",
        type: "CODE_SMELL",
        mdDesc: "<p>Hello &amp; goodbye</p>",
      },
    };
    const { fetchImpl } = makeFetch(() => jsonResponse(response));
    const rule = await makeClient(fetchImpl).getRule("javascript:X1");
    expect(rule.text).toBe("Hello & goodbye");
  });

  it("decodes entities, strips tags and caps the text", () => {
    expect(htmlToPlainText('<p>&lt;b&gt; &amp; &quot;q&quot; &#39;x&#39;&nbsp;y</p>')).toBe(
      '<b> & "q" \'x\' y',
    );
    expect(htmlToPlainText(`<p>${"a".repeat(5000)}</p>`)).toHaveLength(4000);
  });
});

describe("countHotspots", () => {
  it("returns paging.total from the real fixture", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(hotspotsFixture));
    await expect(makeClient(fetchImpl).countHotspots()).resolves.toBe(0);
    const url = new URL(calls[0]?.url ?? "");
    expect(url.pathname).toBe("/api/hotspots/search");
    expect(url.searchParams.get("projectKey")).toBe(PROJECT);
    expect(url.searchParams.has("ps")).toBe(true);
  });
});

describe("getPullRequestGate", () => {
  it("reads an OK gate from measures", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(gateOk));
    const gate = await makeClient(fetchImpl).getPullRequestGate(1);
    expect(gate.status).toBe("OK");
    expect(gate.source).toBe("measures");
    expect(gate.conditions).toHaveLength(6);
    const coverage = gate.conditions.find((condition) => condition.metric === "new_coverage");
    expect(coverage).toEqual({
      metric: "new_coverage",
      op: "LT",
      actual: "87.7",
      threshold: "80",
      level: "OK",
    });

    const url = new URL(calls[0]?.url ?? "");
    expect(url.pathname).toBe("/api/measures/component");
    expect(url.searchParams.get("component")).toBe(PROJECT);
    expect(url.searchParams.get("pullRequest")).toBe("1");
    expect(url.searchParams.get("metricKeys")).toBe("quality_gate_details,alert_status");
  });

  it("reads an ERROR gate with the real failing conditions", async () => {
    const { fetchImpl } = makeFetch(() => jsonResponse(gateError));
    const gate = await makeClient(fetchImpl).getPullRequestGate(1);
    expect(gate.status).toBe("ERROR");
    expect(gate.source).toBe("measures");
    expect(
      gate.conditions.find((condition) => condition.metric === "new_reliability_rating")
        ?.actual,
    ).toBe("4");
    const coverage = gate.conditions.find((condition) => condition.metric === "new_coverage");
    expect(coverage?.actual).toBe("76.8");
    expect(coverage?.threshold).toBe("80");
    expect(coverage?.level).toBe("ERROR");
  });

  it("falls back to project_status when measures returns 404", async () => {
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.pathname === "/api/measures/component") return errorResponse(404);
      return jsonResponse(projectStatusOk);
    });
    const gate = await makeClient(fetchImpl).getPullRequestGate(1);
    expect(gate.status).toBe("OK");
    expect(gate.source).toBe("project_status");
    expect(gate.conditions).toHaveLength(6);
    const coverage = gate.conditions.find((condition) => condition.metric === "new_coverage");
    expect(coverage).toEqual({
      metric: "new_coverage",
      op: "LT",
      actual: "87.7",
      threshold: "80",
      level: "OK",
    });
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1]?.url ?? "").pathname).toBe(
      "/api/qualitygates/project_status",
    );
  });

  it("falls back when the measures response has no quality_gate_details", async () => {
    const measures = { component: { measures: [{ metric: "alert_status", value: "OK" }] } };
    const { fetchImpl } = makeFetch((url) => {
      if (url.pathname === "/api/measures/component") return jsonResponse(measures);
      return jsonResponse(projectStatusOk);
    });
    const gate = await makeClient(fetchImpl).getPullRequestGate(1);
    expect(gate.source).toBe("project_status");
    expect(gate.status).toBe("OK");
  });

  it("does not fall back on authorization errors", async () => {
    const { fetchImpl, calls } = makeFetch(() => errorResponse(403));
    const failure = await makeClient(fetchImpl)
      .getPullRequestGate(1)
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SonarError);
    expect((failure as SonarError).status).toBe(403);
    expect(calls).toHaveLength(1);
  });
});

describe("getPullRequestAnalysis", () => {
  it("matches the pull request key and returns its analyzed commit", async () => {
    const { fetchImpl } = makeFetch(() => jsonResponse(pullRequestsNightops));
    const analysis = await makeClient(fetchImpl).getPullRequestAnalysis(1);
    expect(analysis).toEqual({
      commitSha: "badb0b0f7018c184750ebbd05ca83e6be3c03ba3",
      analysisDate: "2026-12-22T11:08:24+0000",
      qualityGateStatus: "OK",
    });
    await expect(makeClient(fetchImpl).getPullRequestAnalysis(999)).resolves.toBeUndefined();
  });
});

describe("request retry and redaction", () => {
  it("honours retry-after on 429 then succeeds", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const { fetchImpl } = makeFetch(() => {
      calls += 1;
      if (calls === 1) return errorResponse(429, { "retry-after": "2" });
      return jsonResponse(issuesFixture);
    });
    const client = makeClient(fetchImpl, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const result = await client.listIssues();
    expect(result.findings).toHaveLength(12);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([2000]);
  });

  it("backs off through 502, 503 and 504", async () => {
    const sleeps: number[] = [];
    const statuses = [503, 502, 504];
    let calls = 0;
    const { fetchImpl } = makeFetch(() => {
      const status = statuses[calls];
      calls += 1;
      if (status !== undefined) return errorResponse(status);
      return jsonResponse(hotspotsFixture);
    });
    const client = makeClient(fetchImpl, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(client.countHotspots()).resolves.toBe(0);
    expect(calls).toBe(4);
    expect(sleeps).toEqual([500, 1000, 2000]);
  });

  it("retries network errors with exponential backoff", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const fetchImpl: SonarFetch = async () => {
      calls += 1;
      if (calls < 3) throw new Error("socket down");
      return jsonResponse(hotspotsFixture);
    };
    const client = makeClient(fetchImpl, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(client.countHotspots()).resolves.toBe(0);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([500, 1000]);
  });

  it("does not retry 401 and never exposes the token in error or URL", async () => {
    const { fetchImpl, calls } = makeFetch(() => errorResponse(401));
    const client = makeClient(fetchImpl, { maxRetries: 3 });
    const failure = await client
      .getRule("javascript:S1")
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SonarError);
    const sonarError = failure as SonarError;
    expect(sonarError.kind).toBe("http");
    expect(sonarError.status).toBe(401);
    expect(sonarError.path).toBe("/api/rules/show");
    expect(sonarError.message).toContain("401");
    expect(sonarError.message).not.toContain(TOKEN);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.url).not.toContain(TOKEN);
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("redacts network error text through the injected redactor", async () => {
    const fetchImpl: SonarFetch = async () => {
      throw new Error(`socket failure ${TOKEN}`);
    };
    const client = makeClient(fetchImpl, {
      maxRetries: 0,
      redact: createRedactor([TOKEN, "socket failure"]),
    });
    const failure = await client
      .countHotspots()
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SonarError);
    const sonarError = failure as SonarError;
    expect(sonarError.kind).toBe("network");
    expect(sonarError.message).not.toContain(TOKEN);
    expect(sonarError.message).not.toContain("socket failure");
    expect(sonarError.message).toContain("[REDACTED]");
  });

  it("exposes only read methods and never writes a non-GET request", async () => {
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.pathname === "/api/issues/search") return jsonResponse(issuesFixture);
      if (url.pathname === "/api/rules/show") return jsonResponse(ruleS9383);
      if (url.pathname === "/api/hotspots/search") return jsonResponse(hotspotsFixture);
      if (url.pathname === "/api/measures/component") return jsonResponse(gateOk);
      if (url.pathname === "/api/project_pull_requests/list") {
        return jsonResponse(pullRequestsNightops);
      }
      return jsonResponse(projectStatusOk);
    });
    const client = makeClient(fetchImpl);

    expect(Object.keys(client).sort()).toEqual(
      [
        "awaitGate",
        "countHotspots",
        "getPullRequestAnalysis",
        "getPullRequestGate",
        "getRule",
        "listIssues",
      ].sort(),
    );

    await client.listIssues();
    await client.getRule("javascript:S9383");
    await client.countHotspots();
    await client.getPullRequestGate(1);
    await client.getPullRequestAnalysis(1);

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.method).toBe("GET");

    const source = readFileSync(new URL("../../src/tools/sonar.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\b(?:POST|PUT|DELETE|PATCH)\b/);
  });
});

describe("error bodies and retry-after parsing", () => {
  it("throws invalid_json for a non-JSON success body", async () => {
    const fetchImpl: SonarFetch = async () => ({ status: 200, text: async () => "not json" });
    const failure = await makeClient(fetchImpl)
      .countHotspots()
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SonarError);
    expect((failure as SonarError).kind).toBe("invalid_json");
    expect((failure as SonarError).status).toBe(200);
  });

  it("throws invalid_json when json() rejects", async () => {
    const fetchImpl: SonarFetch = async () => ({
      status: 200,
      json: async () => {
        throw new Error("bad json");
      },
    });
    const failure = await makeClient(fetchImpl)
      .countHotspots()
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SonarError);
    expect((failure as SonarError).kind).toBe("invalid_json");
  });

  it("throws invalid_response for an unexpected body shape", async () => {
    const fetchImpl: SonarFetch = async () => ({ status: 200, json: async () => ({}) });
    const failure = await makeClient(fetchImpl)
      .countHotspots()
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SonarError);
    expect((failure as SonarError).kind).toBe("invalid_response");
  });

  it("throws invalid_response when the response has no body reader", async () => {
    const fetchImpl: SonarFetch = async () => ({ status: 200 });
    const failure = await makeClient(fetchImpl)
      .countHotspots()
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SonarError);
    expect((failure as SonarError).kind).toBe("invalid_response");
  });

  it("honours an HTTP-date retry-after", async () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const retryAt = new Date(now + 2000).toUTCString();
    const sleeps: number[] = [];
    let calls = 0;
    const { fetchImpl } = makeFetch(() => {
      calls += 1;
      if (calls === 1) return errorResponse(429, { "retry-after": retryAt });
      return jsonResponse(hotspotsFixture);
    });
    const client = makeClient(fetchImpl, {
      clock: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(client.countHotspots()).resolves.toBe(0);
    expect(sleeps).toEqual([2000]);
  });

  it("falls back to backoff for an invalid retry-after", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const { fetchImpl } = makeFetch(() => {
      calls += 1;
      if (calls === 1) return errorResponse(429, { "retry-after": "not-a-date" });
      return jsonResponse(hotspotsFixture);
    });
    const client = makeClient(fetchImpl, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(client.countHotspots()).resolves.toBe(0);
    expect(sleeps).toEqual([500]);
  });

  it("uses the default sleep when none is injected", async () => {
    let calls = 0;
    const fetchImpl: SonarFetch = async () => {
      calls += 1;
      if (calls === 1) return errorResponse(429, { "retry-after": "0" });
      return jsonResponse(hotspotsFixture);
    };
    const client = createSonarClient({
      host: HOST,
      token: TOKEN,
      organization: ORG,
      projectKey: PROJECT,
      fetch: fetchImpl,
      redact: createRedactor([TOKEN]),
    });
    await expect(client.countHotspots()).resolves.toBe(0);
    expect(calls).toBe(2);
  });

  it("honours maxIssues 0", async () => {
    const { fetchImpl } = makeFetch(() => jsonResponse(issuesFixture));
    const result = await makeClient(fetchImpl).listIssues({ maxIssues: 0 });
    expect(result.findings).toEqual([]);
    expect(result.total).toBe(12);
    expect(result.truncated).toBe(true);
  });
});

describe("Finding type", () => {
  it("uses the shared prefilter Finding shape", () => {
    const finding: Finding = {
      key: "k",
      rule: "r",
      type: "BUG",
      severity: "MAJOR",
      file: "f",
      message: "m",
    };
    expect(finding.key).toBe("k");
  });
});