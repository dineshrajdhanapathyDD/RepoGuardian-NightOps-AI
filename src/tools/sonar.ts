import { z } from "zod";
import { stripTags, trimEndChars } from "../text.ts";
import type { Redact } from "../guards/redact.ts";
import { createRedactor } from "../guards/redact.ts";
import type { Finding, FindingType, Severity } from "./prefilter.ts";
import type {
  CheckSignal,
  GateCondition,
  GateRead,
  GateResult,
  GateResultStatus,
  PullRequestAnalysis,
} from "./sonar-gate.ts";
import { combineSignals, normalizeGateLevel, parseQualityGateDetails } from "./sonar-gate.ts";

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BACKOFF_MS = 500;
const ISSUES_PAGE_SIZE = 500;
const MAX_ISSUE_WINDOW = 10_000;
const DEFAULT_MAX_ISSUES = 10_000;
const HOTSPOTS_PAGE_SIZE = 1;
const NO_GATE_ROUNDS = 3;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const OPEN_STATUSES = new Set(["OPEN", "CONFIRMED", "REOPENED"]);
const FINDING_TYPES: readonly string[] = ["BUG", "VULNERABILITY", "CODE_SMELL"];
const SEVERITIES: readonly string[] = ["INFO", "MINOR", "MAJOR", "CRITICAL", "BLOCKER"];

const textValue = z.union([z.string(), z.number()]).transform((value) => String(value));

const issueSchema = z
  .object({
    key: z.string(),
    rule: z.string(),
    severity: z.string(),
    component: z.string(),
    line: z.number().int().nullish(),
    status: z.string().nullish(),
    issueStatus: z.string().nullish(),
    message: z.string(),
    effort: z.string().nullish(),
    type: z.string(),
  })
  .passthrough();

const issuesResponseSchema = z
  .object({
    total: z.number().int().optional(),
    paging: z
      .object({ total: z.number().int().optional() })
      .passthrough()
      .optional(),
    issues: z.array(issueSchema).optional(),
  })
  .passthrough();

const ruleResponseSchema = z
  .object({
    rule: z
      .object({
        key: z.string().optional(),
        name: z.string().optional(),
        severity: z.string().optional(),
        type: z.string().optional(),
        htmlDesc: z.string().optional(),
        mdDesc: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const hotspotsResponseSchema = z
  .object({
    paging: z.object({ total: z.number().int() }).passthrough(),
  })
  .passthrough();

const measuresResponseSchema = z
  .object({
    component: z
      .object({
        measures: z
          .array(
            z
              .object({ metric: z.string(), value: z.string().optional() })
              .passthrough(),
          )
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const projectStatusResponseSchema = z
  .object({
    projectStatus: z
      .object({
        status: z.string().optional(),
        conditions: z
          .array(
            z
              .object({
                status: z.string().optional(),
                metricKey: z.string().optional(),
                comparator: z.string().optional(),
                errorThreshold: textValue.optional(),
                actualValue: textValue.optional(),
              })
              .passthrough(),
          )
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

const pullRequestsResponseSchema = z
  .object({
    pullRequests: z
      .array(
        z
          .object({
            key: z.union([z.string(), z.number()]).transform(String),
            analysisDate: z.string().optional(),
            status: z
              .object({ qualityGateStatus: z.string().optional() })
              .passthrough()
              .optional(),
            commit: z
              .object({ sha: z.string().optional() })
              .passthrough()
              .optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

export type SonarErrorKind = "http" | "invalid_json" | "invalid_response" | "network";

export class SonarError extends Error {
  readonly kind: SonarErrorKind;
  readonly status: number | null;
  readonly path: string;

  constructor(kind: SonarErrorKind, message: string, path: string, status: number | null = null) {
    super(message);
    this.name = "SonarError";
    this.kind = kind;
    this.path = path;
    this.status = status;
  }
}

export interface SonarHttpResponse {
  status: number;
  ok?: boolean;
  headers?: { get(name: string): string | null };
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
}

export type SonarFetch = (
  url: string,
  init: { method: "GET"; headers: Record<string, string> },
) => Promise<SonarHttpResponse>;

export interface SonarClientOptions {
  host: string;
  token: string;
  organization: string;
  projectKey: string;
  fetch?: SonarFetch;
  redact?: Redact;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
  maxRetries?: number;
}

export interface ListIssuesOptions {
  branch?: string;
  pullRequest?: number;
  directories?: readonly string[] | string;
  types?: readonly string[] | string;
  severities?: readonly string[] | string;
  maxIssues?: number;
}

export interface ListIssuesResult {
  findings: Finding[];
  total: number;
  truncated: boolean;
}

export interface RuleDescription {
  key: string;
  name: string;
  severity: string;
  type: string;
  text: string;
}

export interface AwaitGateOptions {
  prNumber: number;
  headSha: string;
  timeoutMs: number;
  pollIntervalMs: number;
  readHeadSha: () => string | Promise<string>;
  githubCheck?:
    | ((headSha: string) => CheckSignal | undefined | Promise<CheckSignal | undefined>)
    | undefined;
}

export interface SonarClient {
  listIssues(options?: ListIssuesOptions): Promise<ListIssuesResult>;
  getRule(ruleKey: string): Promise<RuleDescription>;
  countHotspots(): Promise<number>;
  getPullRequestGate(prNumber: number): Promise<GateRead>;
  getPullRequestAnalysis(prNumber: number): Promise<PullRequestAnalysis | undefined>;
  awaitGate(options: AwaitGateOptions): Promise<GateResult>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function backoffMs(attempt: number): number {
  return DEFAULT_BACKOFF_MS * 2 ** attempt;
}

function normalizeRetries(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_RETRIES;
  return Math.max(0, Math.trunc(value));
}

function normalizeMaxIssues(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_ISSUES;
  return Math.min(Math.max(0, Math.trunc(value)), MAX_ISSUE_WINDOW);
}

function componentPath(component: string): string {
  const separator = component.indexOf(":");
  return separator === -1 ? component : component.slice(separator + 1);
}

function joinList(value: readonly string[] | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value === "" ? undefined : value;
  return value.length > 0 ? value.join(",") : undefined;
}

function toFindingType(value: string): FindingType {
  return FINDING_TYPES.includes(value) ? (value as FindingType) : "CODE_SMELL";
}

function toSeverity(value: string): Severity {
  return SEVERITIES.includes(value) ? (value as Severity) : "MAJOR";
}

/** Parse SonarQube effort notation (1d = 8h) into minutes. */
export function parseEffortMinutes(effort: string): number | undefined {
  const match = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)min)?$/.exec(effort.replace(/\s/g, ""));
  if (match === null) return undefined;
  const [, days, hours, minutes] = match;
  if (days === undefined && hours === undefined && minutes === undefined) return undefined;
  return Number(days ?? 0) * 480 + Number(hours ?? 0) * 60 + Number(minutes ?? 0);
}

const ENTITY_MAP: Readonly<Record<string, string>> = {
  "&lt;": "<",
  "&gt;": ">",
  "&amp;": "&",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": " ",
};

const ENTITY_PATTERN = /&lt;|&gt;|&amp;|&quot;|&#39;|&nbsp;/g;

/** Convert an HTML rule description to bounded plain text. */
export function htmlToPlainText(html: string): string {
  const withoutTags = stripTags(html);
  const decoded = withoutTags.replace(ENTITY_PATTERN, (entity) => ENTITY_MAP[entity] ?? entity);
  return decoded.replace(/\s+/g, " ").trim().slice(0, 4000);
}

export const parseEffort = parseEffortMinutes;
export const htmlToText = htmlToPlainText;

type IssuePayload = z.infer<typeof issueSchema>;

function toFinding(raw: IssuePayload): Finding | undefined {
  const status = raw.status ?? raw.issueStatus ?? undefined;
  if (status === undefined || !OPEN_STATUSES.has(status)) return undefined;
  const finding: Finding = {
    key: raw.key,
    rule: raw.rule,
    type: toFindingType(raw.type),
    severity: toSeverity(raw.severity),
    file: componentPath(raw.component),
    message: raw.message,
  };
  if (typeof raw.line === "number") finding.line = raw.line;
  if (typeof raw.effort === "string") {
    const effortMin = parseEffortMinutes(raw.effort);
    if (effortMin !== undefined) finding.effortMin = effortMin;
  }
  return finding;
}

type ProjectStatusPayload = z.infer<typeof projectStatusResponseSchema>;
type ProjectStatusCondition = NonNullable<
  ProjectStatusPayload["projectStatus"]["conditions"]
>[number];

function toProjectGateCondition(raw: ProjectStatusCondition): GateCondition {
  const condition: GateCondition = {
    metric: raw.metricKey ?? "",
    op: raw.comparator ?? "",
    level: normalizeGateLevel(raw.status),
  };
  if (raw.actualValue !== undefined) condition.actual = raw.actualValue;
  if (raw.errorThreshold !== undefined) condition.threshold = raw.errorThreshold;
  return condition;
}

export function createSonarClient(options: SonarClientOptions): SonarClient {
  const token = options.token;
  const organization = options.organization;
  const projectKey = options.projectKey;
  const host = trimEndChars(options.host, "/");
  const redact = options.redact ?? createRedactor([token]);
  const fetchImpl = options.fetch ?? (globalThis.fetch.bind(globalThis) as SonarFetch);
  const sleep = options.sleep ?? defaultSleep;
  const clock = options.clock ?? Date.now;
  const maxRetries = normalizeRetries(options.maxRetries);

  function sanitize(value: string): string {
    let message = value;
    if (token !== "") message = message.split(token).join("[REDACTED]");
    message = message.replace(/Authorization:\s*(?:Bearer\s+)?[^\s"']+/gi, "[REDACTED_AUTH]");
    message = message.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
    message = redact(message);
    if (token !== "") message = message.split(token).join("[REDACTED]");
    return message;
  }

  function buildHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
  }

  function buildUrl(path: string, query: Record<string, string>): string {
    const search = new URLSearchParams(query).toString();
    return search === "" ? `${host}${path}` : `${host}${path}?${search}`;
  }

  function networkError(path: string, error: unknown): SonarError {
    const reason = error instanceof Error ? error.message : String(error);
    return new SonarError("network", sanitize(`GET ${path} failed: ${reason}`), path);
  }

  function httpError(path: string, status: number): SonarError {
    return new SonarError(
      "http",
      sanitize(`GET ${path} failed with HTTP ${status}`),
      path,
      status,
    );
  }

  function invalidJson(path: string, status: number): SonarError {
    return new SonarError(
      "invalid_json",
      sanitize(`GET ${path} returned invalid JSON`),
      path,
      status,
    );
  }

  function invalidResponse(path: string, status: number, detail: string): SonarError {
    return new SonarError(
      "invalid_response",
      sanitize(`GET ${path} returned an unexpected response: ${detail}`),
      path,
      status,
    );
  }

  function parseWith<T>(
    schema: z.ZodType<T>,
    data: unknown,
    path: string,
    status: number,
  ): T {
    const result = schema.safeParse(data);
    if (!result.success) {
      const detail = result.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ");
      throw invalidResponse(path, status, detail);
    }
    return result.data;
  }

  async function readBody(response: SonarHttpResponse, path: string): Promise<unknown> {
    if (typeof response.text === "function") {
      const text = await response.text();
      if (text.trim() === "") return undefined;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw invalidJson(path, response.status);
      }
    }
    if (typeof response.json === "function") {
      try {
        return await response.json();
      } catch {
        throw invalidJson(path, response.status);
      }
    }
    return undefined;
  }

  function retryAfterMs(response: SonarHttpResponse): number | undefined {
    const header = response.headers?.get?.("retry-after");
    if (header === null || header === undefined) return undefined;
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
    const date = Date.parse(trimmed);
    if (Number.isNaN(date)) return undefined;
    return Math.max(0, date - clock());
  }

  function retryDelay(response: SonarHttpResponse, attempt: number): number | undefined {
    if (!RETRYABLE_STATUSES.has(response.status)) return undefined;
    if (response.status === 429) {
      const retryAfter = retryAfterMs(response);
      if (retryAfter !== undefined) return retryAfter;
    }
    return backoffMs(attempt);
  }

  interface RawPayload {
    data: unknown;
    status: number;
  }

  async function request(path: string, query: Record<string, string>): Promise<RawPayload> {
    const url = buildUrl(path, query);
    let attempt = 0;
    for (;;) {
      let response: SonarHttpResponse;
      try {
        response = await fetchImpl(url, { method: "GET", headers: buildHeaders() });
      } catch (error) {
        if (attempt >= maxRetries) throw networkError(path, error);
        await sleep(backoffMs(attempt));
        attempt += 1;
        continue;
      }
      const status = response.status;
      const ok = response.ok ?? (status >= 200 && status < 300);
      if (ok) {
        return { data: await readBody(response, path), status };
      }
      if (attempt < maxRetries) {
        const delay = retryDelay(response, attempt);
        if (delay !== undefined) {
          await sleep(delay);
          attempt += 1;
          continue;
        }
      }
      throw httpError(path, status);
    }
  }

  async function listIssues(listOptions: ListIssuesOptions = {}): Promise<ListIssuesResult> {
    const limit = normalizeMaxIssues(listOptions.maxIssues);
    const findings: Finding[] = [];
    let total = 0;
    let fetched = 0;
    let pageIndex = 1;
    let reachedEnd = false;

    for (;;) {
      const query: Record<string, string> = {
        organization,
        componentKeys: projectKey,
        resolved: "false",
        ps: String(ISSUES_PAGE_SIZE),
        p: String(pageIndex),
      };
      if (listOptions.branch !== undefined) query.branch = listOptions.branch;
      if (listOptions.pullRequest !== undefined) {
        query.pullRequest = String(listOptions.pullRequest);
      }
      const directories = joinList(listOptions.directories);
      if (directories !== undefined) query.directories = directories;
      const types = joinList(listOptions.types);
      if (types !== undefined) query.types = types;
      const severities = joinList(listOptions.severities);
      if (severities !== undefined) query.severities = severities;

      const path = "/api/issues/search";
      const { data, status } = await request(path, query);
      const parsed = parseWith(issuesResponseSchema, data, path, status);
      const pageIssues = parsed.issues ?? [];
      if (pageIndex === 1) {
        total = parsed.total ?? parsed.paging?.total ?? pageIssues.length;
      }
      for (const raw of pageIssues) {
        const finding = toFinding(raw);
        if (finding !== undefined) findings.push(finding);
      }
      fetched += pageIssues.length;

      if (fetched >= total || pageIssues.length === 0) {
        reachedEnd = true;
        break;
      }
      if (findings.length >= limit || pageIndex * ISSUES_PAGE_SIZE >= MAX_ISSUE_WINDOW) {
        break;
      }
      pageIndex += 1;
    }

    const truncated = !reachedEnd || findings.length > limit;
    return { findings: findings.slice(0, limit), total, truncated };
  }

  async function getRule(ruleKey: string): Promise<RuleDescription> {
    const path = "/api/rules/show";
    const { data, status } = await request(path, { key: ruleKey, organization });
    const parsed = parseWith(ruleResponseSchema, data, path, status);
    const rule = parsed.rule;
    const html = rule.htmlDesc;
    const source = html !== undefined && html.trim() !== "" ? html : (rule.mdDesc ?? "");
    return {
      key: rule.key ?? ruleKey,
      name: rule.name ?? "",
      severity: rule.severity ?? "",
      type: rule.type ?? "",
      text: htmlToPlainText(source),
    };
  }

  async function countHotspots(): Promise<number> {
    const path = "/api/hotspots/search";
    const { data, status } = await request(path, {
      projectKey,
      ps: String(HOTSPOTS_PAGE_SIZE),
    });
    const parsed = parseWith(hotspotsResponseSchema, data, path, status);
    return parsed.paging.total;
  }

  function qualityGateDetailsValue(payload: unknown): string | undefined {
    const parsed = measuresResponseSchema.safeParse(payload);
    if (!parsed.success) return undefined;
    const measure = parsed.data.component?.measures?.find(
      (entry) => entry.metric === "quality_gate_details",
    );
    const value = measure?.value;
    return value !== undefined && value.trim() !== "" ? value : undefined;
  }

  async function projectStatusGate(prNumber: number): Promise<GateRead> {
    const path = "/api/qualitygates/project_status";
    const { data, status } = await request(path, {
      projectKey,
      pullRequest: String(prNumber),
    });
    const parsed = parseWith(projectStatusResponseSchema, data, path, status);
    const conditions = (parsed.projectStatus.conditions ?? []).map((condition) =>
      toProjectGateCondition(condition),
    );
    return {
      status: normalizeGateLevel(parsed.projectStatus.status),
      conditions,
      source: "project_status",
    };
  }

  async function getPullRequestGate(prNumber: number): Promise<GateRead> {
    const path = "/api/measures/component";
    let payload: RawPayload;
    try {
      payload = await request(path, {
        component: projectKey,
        pullRequest: String(prNumber),
        metricKeys: "quality_gate_details,alert_status",
      });
    } catch (error) {
      if (error instanceof SonarError && error.status === 404) {
        return projectStatusGate(prNumber);
      }
      throw error;
    }

    const value = qualityGateDetailsValue(payload.data);
    if (value === undefined) return projectStatusGate(prNumber);
    const details = parseQualityGateDetails(value);
    if (details === undefined) return projectStatusGate(prNumber);
    return { status: details.status, conditions: details.conditions, source: "measures" };
  }

  async function getPullRequestAnalysis(
    prNumber: number,
  ): Promise<PullRequestAnalysis | undefined> {
    const path = "/api/project_pull_requests/list";
    const { data, status } = await request(path, { project: projectKey });
    const parsed = parseWith(pullRequestsResponseSchema, data, path, status);
    const entry = (parsed.pullRequests ?? []).find(
      (candidate) => candidate.key === String(prNumber),
    );
    if (entry === undefined) return undefined;
    return {
      commitSha: entry.commit?.sha ?? "",
      analysisDate: entry.analysisDate ?? "",
      qualityGateStatus: entry.status?.qualityGateStatus ?? "",
    };
  }

  function makeResult(
    status: GateResultStatus,
    revision: string | undefined,
    conditions: GateCondition[],
    newIssues: Finding[],
    reason: string,
  ): GateResult {
    const result: GateResult = {
      status,
      conditions,
      newIssues,
      fetchedAt: new Date(clock()).toISOString(),
      reason,
    };
    if (revision !== undefined) result.revision = revision;
    return result;
  }

  async function awaitGate(waitOptions: AwaitGateOptions): Promise<GateResult> {
    const startedAt = clock();
    let noGateRounds = 0;
    let revision: string | undefined;

    while (clock() - startedAt < waitOptions.timeoutMs) {
      const currentHead = await waitOptions.readHeadSha();
      if (currentHead !== waitOptions.headSha) {
        return makeResult("NONE", undefined, [], [], "head_changed");
      }

      const analysis = await getPullRequestAnalysis(waitOptions.prNumber);
      if (analysis === undefined || analysis.commitSha !== waitOptions.headSha) {
        noGateRounds = 0;
      } else {
        revision = analysis.commitSha;
        const gate = await getPullRequestGate(waitOptions.prNumber);
        if (gate.status === "NONE") {
          noGateRounds += 1;
          if (noGateRounds >= NO_GATE_ROUNDS) {
            return makeResult("NONE", revision, gate.conditions, [], "no_gate");
          }
        } else {
          noGateRounds = 0;
          let check: CheckSignal | undefined;
          if (waitOptions.githubCheck !== undefined) {
            const observed = await waitOptions.githubCheck(waitOptions.headSha);
            if (
              observed !== undefined &&
              observed.status === "completed" &&
              observed.conclusion !== null
            ) {
              check = observed;
            }
          }
          if (waitOptions.githubCheck === undefined || check !== undefined) {
            const verdict = combineSignals({
              sonar: gate.status,
              check,
              analysisSha: analysis.commitSha,
              headSha: waitOptions.headSha,
            });
            if (verdict.status === "OK" || verdict.status === "ERROR") {
              const { findings } = await listIssues({
                pullRequest: waitOptions.prNumber,
              });
              return makeResult(
                verdict.status,
                revision,
                gate.conditions,
                findings,
                verdict.reason,
              );
            }
          }
        }
      }

      if (clock() - startedAt >= waitOptions.timeoutMs) break;
      await sleep(waitOptions.pollIntervalMs);
    }

    return makeResult("TIMEOUT", revision, [], [], "timeout");
  }

  return {
    listIssues,
    getRule,
    countHotspots,
    getPullRequestGate,
    getPullRequestAnalysis,
    awaitGate,
  };
}

export {
  combineSignals,
  formatConditions,
  normalizeGateLevel,
  parseQualityGateDetails,
  recordGateResult,
} from "./sonar-gate.ts";
export type {
  CheckSignal,
  CombineSignalsInput,
  GateCondition,
  GateLevel,
  GateRead,
  GateResult,
  GateResultStatus,
  GateSource,
  ParsedGateDetails,
  PullRequestAnalysis,
  RecordGateResultInput,
  Verdict,
} from "./sonar-gate.ts";