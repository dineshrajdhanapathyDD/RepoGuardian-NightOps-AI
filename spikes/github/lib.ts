import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const GITHUB_API = "https://api.github.com";
const outDir = fileURLToPath(new URL("./out/", import.meta.url));

export const callsFile = join(outDir, "calls.jsonl");
export const stateFile = join(outDir, "state.json");
export const timelineFile = join(outDir, "timeline.json");

export interface GithubEnvironment {
  repo: string;
  owner: string;
  name: string;
  token: string;
}

export interface SonarEnvironment {
  host: string;
  token: string;
  projectKey: string;
}

export interface SpikeState {
  repo: string;
  owner: string;
  defaultBranch: string;
  branch: string;
  number: number;
  node_id: string;
  html_url: string;
  draft: boolean;
  headSha: string;
  remoteHeadSha?: string;
  pushedAt: string;
  prCreatedAt: string;
  updatedAt?: string;
  readyAt?: string;
  readyError?: string;
  commentId?: number;
  commentCreatedAt?: string;
  commentCount?: number;
  labelStatus?: number;
  labelMessage?: string;
  mergeable?: boolean | null;
  mergeableState?: string | null;
  closedAt?: string;
  branchDeletedAt?: string;
}

export interface ApiResponse<T> {
  status: number;
  data: T;
  acceptedGitHubPermissions: string | null;
}

export interface GraphqlError {
  message: string;
  type?: string;
  path?: string[];
}

export interface GraphqlEnvelope<T> {
  data?: T;
  errors?: GraphqlError[];
}

interface CallRecord {
  ts: string;
  service: "github" | "sonar";
  method: string;
  path: string;
  status: number;
  acceptedGitHubPermissions: string | null;
  elapsedMs: number;
}

interface RequestOptions {
  service: "github" | "sonar";
  method: string;
  url: string;
  path: string;
  token: string;
  body?: unknown;
  githubHeaders: boolean;
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redact(message).replace(/\s*\r?\n\s*/g, " ");
}

export function redact(input: string): string {
  let output = input;
  const secrets = [process.env.GITHUB_TOKEN, process.env.SONAR_TOKEN]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  const githubToken = process.env.GITHUB_TOKEN;
  if (githubToken !== undefined && githubToken !== "") {
    secrets.push(Buffer.from(`x-access-token:${githubToken}`).toString("base64"));
  }
  for (const secret of secrets) output = output.split(secret).join("[REDACTED]");
  return output
    .replace(/github_pat_[A-Za-z0-9_]+/g, "[REDACTED]")
    .replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, "[REDACTED]")
    .replace(/(Authorization:\s*(?:basic|bearer)\s+)[^\s"']+/gi, "$1[REDACTED]");
}

export function requireEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function readGithubEnvironment(): GithubEnvironment {
  const repo = requireEnvironment("TARGET_REPO");
  const token = requireEnvironment("GITHUB_TOKEN");
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repo);
  if (match === null) throw new Error("TARGET_REPO must have the form owner/repository");
  return { repo, owner: match[1], name: match[2], token };
}

export function readGitIdentity(): { name: string; email: string } {
  return {
    name: requireEnvironment("NIGHTOPS_GIT_NAME"),
    email: requireEnvironment("NIGHTOPS_GIT_EMAIL")
  };
}

export function readSonarEnvironment(): SonarEnvironment {
  return {
    host: requireEnvironment("SONAR_HOST").replace(/\/+$/, ""),
    token: requireEnvironment("SONAR_TOKEN"),
    projectKey: requireEnvironment("SONAR_PROJECT_KEY")
  };
}

function recordCall(record: CallRecord): void {
  mkdirSync(outDir, { recursive: true });
  appendFileSync(callsFile, `${JSON.stringify(record)}\n`, "utf8");
}

export function responseMessage(data: unknown): string {
  if (typeof data === "object" && data !== null) {
    const record = data as Record<string, unknown>;
    if (typeof record.message === "string") return redact(record.message);
    if (Array.isArray(record.errors)) return redact(JSON.stringify(record.errors));
  }
  if (typeof data === "string") return redact(data.slice(0, 1000));
  return redact(JSON.stringify(data) ?? "").slice(0, 1000);
}

export function requireStatus<T>(response: ApiResponse<T>, expected: number[], action: string): T {
  if (!expected.includes(response.status)) {
    throw new Error(
      `${action}: expected HTTP ${expected.join("/")}, got ${response.status}: ${responseMessage(response.data)}`
    );
  }
  return response.data;
}

async function requestJson<T>(options: RequestOptions): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token}`,
    Accept: options.githubHeaders ? "application/vnd.github+json" : "application/json",
    "User-Agent": "nightops-github-spike"
  };
  if (options.githubHeaders) headers["X-GitHub-Api-Version"] = "2022-11-28";
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  const started = Date.now();
  let status = 0;
  try {
    const response = await fetch(options.url, {
      method: options.method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(30_000)
    });
    status = response.status;
    const text = await response.text();
    let data: unknown = null;
    if (text !== "") {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    const accepted = response.headers.get("x-accepted-github-permissions");
    recordCall({
      ts: new Date().toISOString(),
      service: options.service,
      method: options.method,
      path: redact(options.path),
      status,
      acceptedGitHubPermissions: accepted,
      elapsedMs: Date.now() - started
    });
    return { status, data: data as T, acceptedGitHubPermissions: accepted };
  } catch (error) {
    if (status === 0) {
      recordCall({
        ts: new Date().toISOString(),
        service: options.service,
        method: options.method,
        path: redact(options.path),
        status: 0,
        acceptedGitHubPermissions: null,
        elapsedMs: Date.now() - started
      });
    }
    throw error;
  }
}

export async function api<T>(
  token: string,
  method: string,
  path: string,
  body?: unknown
): Promise<ApiResponse<T>> {
  assert(path.startsWith("/"), "GitHub API path must start with /");
  return requestJson<T>({
    service: "github",
    method,
    url: `${GITHUB_API}${path}`,
    path,
    token,
    body,
    githubHeaders: true
  });
}

export async function graphql<T>(
  token: string,
  query: string,
  variables: Record<string, unknown>
): Promise<ApiResponse<GraphqlEnvelope<T>>> {
  return requestJson<GraphqlEnvelope<T>>({
    service: "github",
    method: "POST",
    url: `${GITHUB_API}/graphql`,
    path: "/graphql",
    token,
    body: { query, variables },
    githubHeaders: true
  });
}

export async function sonarApi<T>(
  environment: SonarEnvironment,
  path: string
): Promise<ApiResponse<T>> {
  assert(path.startsWith("/"), "Sonar API path must start with /");
  return requestJson<T>({
    service: "sonar",
    method: "GET",
    url: `${environment.host}${path}`,
    path,
    token: environment.token,
    githubHeaders: false
  });
}

export function saveJson(path: string, value: unknown): void {
  mkdirSync(outDir, { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

export function saveState(state: SpikeState): void {
  saveJson(stateFile, { ...state, updatedAt: new Date().toISOString() });
}

export function readState(): SpikeState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read ${stateFile}: ${errorMessage(error)}`, { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null) throw new Error("state.json is not an object");
  const record = parsed as Record<string, unknown>;
  const requiredStrings = [
    "repo",
    "owner",
    "defaultBranch",
    "branch",
    "node_id",
    "html_url",
    "headSha",
    "pushedAt",
    "prCreatedAt"
  ];
  for (const field of requiredStrings) {
    if (typeof record[field] !== "string" || record[field] === "") {
      throw new Error(`state.json is missing string field ${field}`);
    }
  }
  if (typeof record.number !== "number" || !Number.isInteger(record.number)) {
    throw new Error("state.json is missing integer field number");
  }
  if (typeof record.draft !== "boolean") throw new Error("state.json is missing boolean field draft");
  return parsed as SpikeState;
}

function gitEnvironment(token: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "http.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: "",
    GIT_TERMINAL_PROMPT: "0"
  };
}

export async function git(token: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env: gitEnvironment(token),
        shell: false,
        windowsHide: true,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = stderr.trim() === "" ? errorMessage(error) : redact(stderr.trim());
          reject(new Error(`git ${args[0] ?? "command"} failed: ${detail}`));
          return;
        }
        resolve(stdout.trim());
      }
    );
  });
}

export function makeTempDirectory(): string {
  const directory = join(tmpdir(), `nightops-s4-${process.pid}-${Date.now()}`);
  mkdirSync(directory, { recursive: true });
  return directory;
}