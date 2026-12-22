import { spawn } from "node:child_process";
import { compareCodeUnits } from "../config.ts";
import type { Redact } from "../guards/redact.ts";
import { getBaseline, putBaseline } from "../store/repos.ts";
import type { BaselineRow } from "../store/repos.ts";
import type { Db } from "../store/sqlite.ts";
import { killProcessTree } from "./tirion.ts";

export const MAX_CAPTURED_OUTPUT_BYTES = 2 * 1024 * 1024;
export const OUTPUT_TAIL_BYTES = 4096;

const KILL_FALLBACK_MS = 1000;
const ALLOWED_EXECUTABLES: readonly string[] = [
  "npm",
  "npx",
  "node",
  "yarn",
  "pnpm",
  "vitest",
  "mocha",
  "jest",
  "tsc",
];
const WINDOWS_EXECUTABLE_SUFFIX = /\.(?:bat|cmd|exe|ps1)$/i;
const SHELL_METACHARACTERS = new Set(["|", "&", ";", ">", "<", "`", "$", "(", ")"]);
const ALWAYS_FORBIDDEN_METACHARACTERS = new Set(["`", "$", "(", ")"]);
const FORBIDDEN_WORDS = /\b(?:curl|wget|rm|del)\b/i;
const FORBIDDEN_REMOVE_ITEM = /\bremove-item\b/i;
const FORBIDDEN_GIT_PUSH = /\bgit\s+push\b/i;

export type TestRunOutcome = {
  command: string;
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  passed: boolean;
  summaryLine: string | undefined;
  failingNames: string[];
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
};

export type ParsedFailures = {
  failingNames: string[];
  summaryLine: string | undefined;
};

export interface TestChildOutput {
  on(event: string, listener: (chunk: Buffer | string) => void): unknown;
}

export interface TestChildProcess {
  pid?: number;
  stdout?: TestChildOutput | null;
  stderr?: TestChildOutput | null;
  kill(signal?: string): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface TestSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  shell: false;
  windowsHide: boolean;
}

/**
 * Spawn-style injection seam: the fake returns a minimal child-process shape
 * (`pid`, `kill`, `on`, `stdout`/`stderr` emitters). Production uses
 * `child_process.spawn` with an argument array and `shell: false`.
 */
export type SpawnTestProcess = (
  file: string,
  args: readonly string[],
  options: TestSpawnOptions,
) => TestChildProcess;

export type KillTestProcessTree = (pid: number) => Promise<void>;

export interface RunTestsOptions {
  cwd: string;
  command: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  redact: Redact;
  spawnImpl?: SpawnTestProcess;
  /** Test seam for timeout tree-kills; defaults to `killProcessTree` in production. */
  killTree?: KillTestProcessTree;
}

export class UnsafeTestCommandError extends Error {
  constructor() {
    super("refused to run an unsafe test command");
    this.name = "UnsafeTestCommandError";
  }
}

class BoundedCapture {
  private chunks: Buffer[] = [];
  private length = 0;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer | string): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (buffer.length >= this.limit) {
      this.chunks = [buffer.subarray(buffer.length - this.limit)];
      this.length = this.limit;
      return;
    }
    this.chunks.push(buffer);
    this.length += buffer.length;
    this.trim();
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }

  private trim(): void {
    let overflow = this.length - this.limit;
    while (overflow > 0 && this.chunks.length > 0) {
      const first = this.chunks[0];
      if (first === undefined) break;
      if (first.length <= overflow) {
        this.chunks.shift();
        this.length -= first.length;
        overflow -= first.length;
      } else {
        this.chunks[0] = first.subarray(overflow);
        this.length -= overflow;
        overflow = 0;
      }
    }
  }
}

function tail(text: string, bytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  return buffer.subarray(Math.max(0, buffer.length - bytes)).toString("utf8");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function splitCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "single" | "double" | undefined;
  let tokenStarted = false;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (char === undefined) continue;

    if (quote === "single") {
      if (char === "'") quote = undefined;
      else current += char;
      tokenStarted = true;
      continue;
    }
    if (quote === "double") {
      if (char === '"') {
        quote = undefined;
      } else if (char === "\\" && (command[index + 1] === '"' || command[index + 1] === "\\")) {
        current += command[index + 1];
        index += 1;
      } else {
        current += char;
      }
      tokenStarted = true;
      continue;
    }
    if (char === "'") {
      quote = "single";
      tokenStarted = true;
    } else if (char === '"') {
      quote = "double";
      tokenStarted = true;
    } else if (/\s/.test(char)) {
      if (tokenStarted) {
        tokens.push(current);
        current = "";
        tokenStarted = false;
      }
    } else if (char === "\\" && isEscapableOutsideQuotes(command[index + 1])) {
      current += command[index + 1];
      index += 1;
      tokenStarted = true;
    } else {
      current += char;
      tokenStarted = true;
    }
  }

  if (quote !== undefined) {
    throw new UnsafeTestCommandError();
  }
  if (tokenStarted) tokens.push(current);
  return tokens;
}

function isEscapableOutsideQuotes(char: string | undefined): boolean {
  return char === " " || char === "\t" || char === "'" || char === '"' || char === "\\";
}

function executableName(token: string): string {
  const base = token.split(/[\\/]/).pop() ?? token;
  return base.replace(WINDOWS_EXECUTABLE_SUFFIX, "").toLowerCase();
}

function hasForbiddenShellSyntax(command: string): boolean {
  let quote: "single" | "double" | undefined;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (char === undefined) continue;

    if (quote === "single") {
      if (char === "'") quote = undefined;
      continue;
    }
    if (quote === "double") {
      if (char === '"') quote = undefined;
      else if (ALWAYS_FORBIDDEN_METACHARACTERS.has(char)) return true;
      continue;
    }
    if (char === "'") {
      quote = "single";
    } else if (char === '"') {
      quote = "double";
    } else if (char === "\n" || char === "\r") {
      return true;
    } else if (SHELL_METACHARACTERS.has(char)) {
      return true;
    }
  }
  return false;
}

/**
 * Allow only a known test runner as the first token, and no shell syntax that
 * could turn the command into something else. Quoted metacharacters are only
 * accepted for the literal `| & ; > <` set; command-substitution characters
 * (`` ` ``, `$`, `(`, `)`) are rejected everywhere except single quotes.
 */
export function isTestCommandSafe(command: string): boolean {
  if (command.trim().length === 0) return false;
  if (FORBIDDEN_WORDS.test(command) || FORBIDDEN_REMOVE_ITEM.test(command) || FORBIDDEN_GIT_PUSH.test(command)) {
    return false;
  }
  if (hasForbiddenShellSyntax(command)) return false;

  let tokens: string[];
  try {
    tokens = splitCommand(command);
  } catch {
    return false;
  }
  const first = tokens[0];
  if (first === undefined) return false;
  return ALLOWED_EXECUTABLES.includes(executableName(first));
}

function parseMochaSummary(lines: readonly string[]): string | undefined {
  const failing = lines.find((line) => /^\s*\d+\s+failing\b/.test(line));
  if (failing !== undefined) return failing.trim();
  const passing = lines.find((line) => /^\s*\d+\s+passing\b/.test(line));
  if (passing !== undefined) return passing.trim();
  const pending = lines.find((line) => /^\s*\d+\s+pending\b/.test(line));
  return pending?.trim();
}

function numberedName(line: string): string | undefined {
  const match = /^\d+\)\s(.*)$/.exec(line.trim());
  const name = match?.[1]?.trim();
  return name === undefined || name === "" ? undefined : name;
}

function mochaNamesBeforeSummary(
  lines: readonly string[],
  failingIndex: number,
): string[] {
  const names: string[] = [];
  for (let index = 0; index < failingIndex; index += 1) {
    const name = numberedName(lines[index] ?? "");
    if (name !== undefined) names.push(name);
  }
  return names;
}

function mochaNamesAfterSummary(
  lines: readonly string[],
  failingIndex: number,
): string[] {
  const names: string[] = [];
  for (let index = failingIndex + 1; index < lines.length; index += 1) {
    const name = numberedName(lines[index] ?? "");
    if (name === undefined) continue;
    if (/:\s*$/.test(name)) {
      names.push(name.replace(/:\s*$/, ""));
      continue;
    }
    const next = lines[index + 1];
    const title =
      next !== undefined && /^\s{4,}\S/.test(next) && !/^\s+at\s/.test(next)
        ? next.trim().replace(/:$/, "")
        : name;
    names.push(title.length > 0 ? title : name);
  }
  return names;
}

function uniqueInOrder(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

/** Parse mocha's numbered failure list and its passing/failing count line. */
export function parseMochaFailures(text: string): ParsedFailures {
  const lines = text.split(/\r?\n/);
  const failingIndex = lines.findIndex((line) => /^\s*\d+\s+failing\b/.test(line));
  const summaryLine = parseMochaSummary(lines);

  if (failingIndex < 0) {
    return { failingNames: [], summaryLine };
  }

  const before = mochaNamesBeforeSummary(lines, failingIndex);
  const names = before.length > 0 ? before : mochaNamesAfterSummary(lines, failingIndex);
  return { failingNames: uniqueInOrder(names), summaryLine };
}

function stripDuration(name: string): string {
  const trimmed = name.trim();
  const match = /\(\d+(?:\.\d+)?\s*m?s\)$/.exec(trimmed);
  if (match === null || match.index === 0) return trimmed;
  const before = trimmed.slice(0, match.index);
  return before.trimEnd() === before ? trimmed : before.trim();
}

function genericName(line: string): string | undefined {
  const trimmedLine = line.trim();
  const fail = /^FAIL\s(.*)$/.exec(trimmedLine)?.[1]?.trim();
  if (fail !== undefined && fail !== "") return fail;
  const marked = /^\s*[✕×✗✘✖]\s(.*)$/.exec(trimmedLine)?.[1]?.trim();
  if (marked !== undefined && marked !== "") return stripDuration(marked);
  return undefined;
}

function genericSummary(lines: readonly string[]): string | undefined {
  const tests = lines.find((line) =>
    /^Tests[:\s]/.test(line.trimStart()) && /\b(?:passed|failed|total)\b/.test(line),
  );
  if (tests !== undefined) return tests.trim();
  const files = lines.find((line) => /^\s*Test Files?\s+/.test(line));
  return files?.trim();
}

/** Parse vitest/jest `FAIL` and `✕`/`×` lines plus their summary line. */
export function parseGenericFailures(text: string): ParsedFailures {
  const lines = text.split(/\r?\n/);
  const failingNames: string[] = [];
  for (const line of lines) {
    const name = genericName(line);
    if (name !== undefined) failingNames.push(name);
  }
  return { failingNames: uniqueInOrder(failingNames), summaryLine: genericSummary(lines) };
}

function parseTestOutput(text: string): ParsedFailures {
  const mocha = parseMochaFailures(text);
  const generic = parseGenericFailures(text);
  return {
    failingNames: mocha.failingNames.length > 0 ? mocha.failingNames : generic.failingNames,
    summaryLine: mocha.summaryLine ?? generic.summaryLine,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref();
  });
}

const TEST_ENV_ALLOW_LIST: readonly string[] = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "SystemDrive",
  "ComSpec",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramData",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "LANG",
  "LC_ALL",
];

/**
 * Environment for repository test and install commands. Repository code (and
 * anything an agent adds to it) runs in this process, so it receives an
 * allow-list only: no GitHub, SonarQube, AWS or git-auth variables.
 */
export function buildTestEnv(parentEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of TEST_ENV_ALLOW_LIST) {
    const value = parentEnv[name];
    if (value !== undefined) env[name] = value;
  }
  env.npm_config_update_notifier = "false";
  env.npm_config_fund = "false";
  env.npm_config_audit = "false";
  return env;
}

const WINDOWS_SCRIPT_RUNNERS = new Set(["npm", "npx", "yarn", "pnpm"]);

function executableBase(file: string): string {
  const name = file.split(/[\\/]/).pop() ?? file;
  return name.replace(WINDOWS_EXECUTABLE_SUFFIX, "").toLowerCase();
}

/**
 * Node refuses to spawn .cmd/.bat files with shell:false on Windows (EINVAL) and
 * cannot find the extensionless npm shim (ENOENT). Route those through cmd.exe
 * with an explicit argument array; the command was already validated by
 * isTestCommandSafe, so no shell metacharacters can reach cmd.exe.
 */
export function windowsLaunch(
  file: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } {
  if (platform !== "win32") return { file, args: [...args] };
  const isScript = /\.(?:cmd|bat)$/i.test(file) || WINDOWS_SCRIPT_RUNNERS.has(executableBase(file));
  if (!isScript) return { file, args: [...args] };
  const script = /\.(?:cmd|bat)$/i.test(file) ? file : `${file}.cmd`;
  return { file: "cmd.exe", args: ["/d", "/s", "/c", script, ...args] };
}

function defaultSpawn(file: string, args: readonly string[], options: TestSpawnOptions): TestChildProcess {
  const launch = windowsLaunch(file, args);
  return spawn(launch.file, launch.args, options) as unknown as TestChildProcess;
}

interface OutcomeInput {
  command: string;
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  redact: Redact;
}

function buildOutcome(input: OutcomeInput): TestRunOutcome {
  const parsed = parseTestOutput(`${input.redact(input.stdout)}\n${input.redact(input.stderr)}`);
  return {
    command: input.command,
    cwd: input.cwd,
    exitCode: input.exitCode,
    timedOut: input.timedOut,
    passed: input.exitCode === 0 && !input.timedOut,
    summaryLine: parsed.summaryLine,
    failingNames: parsed.failingNames,
    durationMs: input.durationMs,
    stdoutTail: input.redact(tail(input.stdout, OUTPUT_TAIL_BYTES)),
    stderrTail: input.redact(tail(input.stderr, OUTPUT_TAIL_BYTES)),
  };
}

function spawnFailureOutcome(options: RunTestsOptions, error: unknown): TestRunOutcome {
  const message = errorMessage(error);
  return buildOutcome({
    command: options.command,
    cwd: options.cwd,
    exitCode: null,
    timedOut: false,
    durationMs: 0,
    stdout: "",
    stderr: message,
    redact: options.redact,
  });
}

/**
 * Run a repository test command without a shell, capture bounded output and
 * report a deterministic pass/fail outcome. The command must pass
 * `isTestCommandSafe`; an unsafe command throws before anything is spawned.
 */
export async function runTests(options: RunTestsOptions): Promise<TestRunOutcome> {
  if (!isTestCommandSafe(options.command)) {
    throw new UnsafeTestCommandError();
  }
  const tokens = splitCommand(options.command);
  const file = tokens[0];
  if (file === undefined) throw new UnsafeTestCommandError();

  const noTreeKill: KillTestProcessTree = () => Promise.resolve();
  const spawnImpl = options.spawnImpl ?? defaultSpawn;
  const killTree =
    options.killTree ?? (options.spawnImpl !== undefined ? noTreeKill : killProcessTree);
  const args = tokens.slice(1);
  const startedAt = Date.now();
  const stdout = new BoundedCapture(MAX_CAPTURED_OUTPUT_BYTES);
  const stderr = new BoundedCapture(MAX_CAPTURED_OUTPUT_BYTES);

  let child: TestChildProcess;
  try {
    child = spawnImpl(file, args, {
      cwd: options.cwd,
      env: buildTestEnv(options.env ?? process.env),
      shell: false,
      windowsHide: true,
    });
  } catch (error) {
    return spawnFailureOutcome(options, error);
  }

  return new Promise<TestRunOutcome>((resolvePromise) => {
    let exitCode: number | null = null;
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (code !== null) exitCode = code;
      resolvePromise(
        buildOutcome({
          command: options.command,
          cwd: options.cwd,
          exitCode,
          timedOut,
          durationMs: Date.now() - startedAt,
          stdout: stdout.text(),
          stderr: stderr.text(),
          redact: options.redact,
        }),
      );
    };

    const killAfterTimeout = async (): Promise<void> => {
      const pid = child.pid;
      if (pid !== undefined && Number.isInteger(pid) && pid > 0) {
        try {
          await Promise.race([killTree(pid), delay(KILL_FALLBACK_MS)]);
        } catch {
          // The direct kill below is the fallback when tree-kill fails.
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // The child has already exited.
      }
      finish(null);
    };

    child.stdout?.on("data", (chunk) => stdout.push(chunk));
    child.stderr?.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (...args: unknown[]) => {
      stderr.push(`${errorMessage(args[0])}\n`);
      finish(null);
    });
    child.on("exit", (...args: unknown[]) => {
      finish(typeof args[0] === "number" ? args[0] : null);
    });
    child.on("close", (...args: unknown[]) => {
      finish(typeof args[0] === "number" ? args[0] : null);
    });

    if (options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void killAfterTimeout();
      }, options.timeoutMs);
    }
  });
}

export interface BaselineRequest {
  db: Db;
  baseSha: string;
  testCommand: string;
}

export interface StoreBaselineRequest extends BaselineRequest {
  outcome: TestRunOutcome;
}

export interface BaselineSnapshot {
  passed?: number | null;
  failing_json?: string | null;
}

export interface BaselineComparison {
  regressions: string[];
  fixed: string[];
  unchangedFailing: string[];
  baselineUnknown: boolean;
}

/** Thin wrapper over the baselines repository, keyed by base SHA + command. */
export function baselineFor(request: BaselineRequest): BaselineRow | undefined {
  return getBaseline(request.db, request.baseSha, request.testCommand);
}

/** Thin wrapper over the baselines repository; failing names are JSON. */
export function storeBaseline(request: StoreBaselineRequest): void {
  const { outcome } = request;
  putBaseline(request.db, {
    baseSha: request.baseSha,
    testCmd: request.testCommand,
    passed: outcome.exitCode === null ? (null as unknown as number) : outcome.passed ? 1 : 0,
    failingJson: JSON.stringify({
      failingNames: outcome.failingNames,
      summaryLine: outcome.summaryLine ?? null,
      summary: outcome.summaryLine ?? null,
    }),
    ranAt: new Date().toISOString(),
  });
}

function parseBaselineNames(json: string | null | undefined): string[] {
  if (json === null || json === undefined || json.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (Array.isArray(parsed)) {
    return parsed.filter((value): value is string => typeof value === "string");
  }
  if (typeof parsed === "object" && parsed !== null && "failingNames" in parsed) {
    const names = (parsed as { failingNames?: unknown }).failingNames;
    if (Array.isArray(names)) {
      return names.filter((value): value is string => typeof value === "string");
    }
  }
  return [];
}

/**
 * Compare the current failing test names against a baseline. A baseline with
 * `passed = null` (or no baseline at all) is unknown: no comparison is made.
 */
export function compareWithBaseline(
  outcome: Pick<TestRunOutcome, "failingNames">,
  baseline: BaselineSnapshot | null | undefined,
): BaselineComparison {
  if (baseline === null || baseline === undefined || baseline.passed === null || baseline.passed === undefined) {
    return { regressions: [], fixed: [], unchangedFailing: [], baselineUnknown: true };
  }

  const current = uniqueInOrder(outcome.failingNames);
  const baselineNames = uniqueInOrder(parseBaselineNames(baseline.failing_json));
  const currentSet = new Set(current);
  const baselineSet = new Set(baselineNames);

  return {
    regressions: current.filter((name) => !baselineSet.has(name)).sort(compareCodeUnits),
    fixed: baselineNames.filter((name) => !currentSet.has(name)).sort(compareCodeUnits),
    unchangedFailing: current.filter((name) => baselineSet.has(name)).sort(compareCodeUnits),
    baselineUnknown: false,
  };
}