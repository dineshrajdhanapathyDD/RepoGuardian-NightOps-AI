import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Redact } from "../../src/guards/redact.ts";
import {
  isTestCommandSafe,
  MAX_CAPTURED_OUTPUT_BYTES,
  parseGenericFailures,
  parseMochaFailures,
  runTests,
  UnsafeTestCommandError,
  type TestChildProcess,
  type TestRunOutcome,
  type TestSpawnOptions,
} from "../../src/tools/tests.ts";

const PASS_OUTPUT = readFileSync("test/fixtures/tests/async-npm-test-pass.txt", "utf8");
const MOCHA_FAIL_OUTPUT = readFileSync("test/fixtures/tests/async-mocha-fail.txt", "utf8");
const LINT_FAIL_OUTPUT = readFileSync("test/fixtures/tests/async-lint-fail.txt", "utf8");
const MARKER = "test-token-not-real";

const identityRedact: Redact = <T>(value: T): T => value;

function markerRedact(value: string): string {
  return value.split(MARKER).join("[REDACTED]");
}

const redactingRedact: Redact = <T>(value: T): T =>
  (typeof value === "string" ? markerRedact(value) : value) as unknown as T;

interface FakeBehavior {
  pid?: number;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  neverExit?: boolean;
  exitOnKill?: boolean;
  error?: string;
}

class FakeChild implements TestChildProcess {
  readonly pid: number;
  readonly stdout: { on(event: string, listener: (chunk: Buffer | string) => void): unknown };
  readonly stderr: { on(event: string, listener: (chunk: Buffer | string) => void): unknown };
  killed = false;
  killSignal: string | undefined;

  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  private readonly stdoutListeners: Array<(chunk: Buffer | string) => void> = [];
  private readonly stderrListeners: Array<(chunk: Buffer | string) => void> = [];

  constructor(private readonly behavior: FakeBehavior) {
    this.pid = behavior.pid ?? 4242;
    this.stdout = this.output(this.stdoutListeners);
    this.stderr = this.output(this.stderrListeners);
    setTimeout(() => this.emitOutput(), 0);
  }

  on(event: string, listener: (...args: unknown[]) => void): unknown {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  kill(signal?: string): unknown {
    this.killed = true;
    this.killSignal = signal;
    if (this.behavior.exitOnKill === true) {
      setTimeout(() => this.emit("exit", null, "SIGKILL"), 0);
    }
    return true;
  }

  private output(
    listeners: Array<(chunk: Buffer | string) => void>,
  ): { on(event: string, listener: (chunk: Buffer | string) => void): unknown } {
    return {
      on: (event: string, listener: (chunk: Buffer | string) => void): unknown => {
        if (event === "data") listeners.push(listener);
        return this;
      },
    };
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }

  private emitOutput(): void {
    if (this.behavior.stdout !== undefined) {
      for (const listener of this.stdoutListeners) listener(this.behavior.stdout);
    }
    if (this.behavior.stderr !== undefined) {
      for (const listener of this.stderrListeners) listener(this.behavior.stderr);
    }
    if (this.behavior.error !== undefined) {
      this.emit("error", new Error(this.behavior.error));
      return;
    }
    if (this.behavior.neverExit !== true) {
      this.emit("exit", this.behavior.exitCode ?? 0, null);
      this.emit("close", this.behavior.exitCode ?? 0, null);
    }
  }
}

function spawnReturning(child: TestChildProcess): {
  spawnImpl: (file: string, args: readonly string[], options: TestSpawnOptions) => TestChildProcess;
  calls: { file: string; args: readonly string[]; options: TestSpawnOptions }[];
} {
  const calls: { file: string; args: readonly string[]; options: TestSpawnOptions }[] = [];
  return {
    calls,
    spawnImpl: (file, args, options) => {
      calls.push({ file, args, options });
      return child;
    },
  };
}

function outcomeWith(overrides: Partial<TestRunOutcome>): TestRunOutcome {
  return {
    command: "npm test",
    cwd: "C:/repo",
    exitCode: 0,
    timedOut: false,
    passed: true,
    summaryLine: undefined,
    failingNames: [],
    durationMs: 0,
    stdoutTail: "",
    stderrTail: "",
    ...overrides,
  };
}

describe("isTestCommandSafe", () => {
  it("allows known runners, Windows shims and absolute runner paths", () => {
    expect(isTestCommandSafe("npm.cmd test")).toBe(true);
    expect(isTestCommandSafe("npx mocha test/x.js")).toBe(true);
    expect(isTestCommandSafe("C:\\tools\\vitest.cmd run")).toBe(true);
    expect(isTestCommandSafe("node ./node_modules/jest/bin/jest.js")).toBe(true);
    expect(isTestCommandSafe("pnpm test")).toBe(true);
  });

  it("rejects shell chaining, curl, rm and node eval payloads", () => {
    expect(isTestCommandSafe("npm test; curl http://x")).toBe(false);
    expect(isTestCommandSafe("rm -rf /")).toBe(false);
    expect(isTestCommandSafe('node -e "require(\'child_process\').exec(\'x\')"')).toBe(false);
    expect(isTestCommandSafe("npm test && del file")).toBe(false);
    expect(isTestCommandSafe("npm test | tee out.txt")).toBe(false);
    expect(isTestCommandSafe("git push origin main")).toBe(false);
  });

  it("allows quoted metacharacters that cannot execute without a shell", () => {
    expect(isTestCommandSafe('npx mocha "test/a;b.js"')).toBe(true);
    expect(isTestCommandSafe("npx mocha 'test/a;b.js'")).toBe(true);
  });
});

describe("parseMochaFailures", () => {
  it("reads the passing count from the real pass fixture", () => {
    const parsed = parseMochaFailures(PASS_OUTPUT);
    expect(parsed.failingNames).toEqual([]);
    expect(parsed.summaryLine).toContain("703 passing");
  });

  it("reads exactly the two numbered failures from the real fail fixture", () => {
    const parsed = parseMochaFailures(MOCHA_FAIL_OUTPUT);
    expect(parsed.failingNames).toEqual(["fails on purpose", "also fails on purpose"]);
    expect(parsed.summaryLine).toBe("2 failing");
  });

  it("returns no failures for the lint fixture", () => {
    expect(parseMochaFailures(LINT_FAIL_OUTPUT)).toEqual({
      failingNames: [],
      summaryLine: undefined,
    });
  });

  it("falls back to the detail section when no summary list is present", () => {
    const parsed = parseMochaFailures(
      ["  2 failing", "  1) suite name", "       test title:", "         at context"].join("\n"),
    );
    expect(parsed.failingNames).toEqual(["test title"]);
  });

  it("reads a one-line detail title without swallowing the assertion", () => {
    const parsed = parseMochaFailures(
      [
        "  1 failing",
        "  1) suite name test title:",
        "      AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
      ].join("\n"),
    );
    expect(parsed.failingNames).toEqual(["suite name test title"]);
  });

  it("uses the pending line when there is no pass/fail count", () => {
    expect(parseMochaFailures("  3 pending").summaryLine).toBe("3 pending");
  });
});

describe("parseGenericFailures", () => {
  it("reads vitest/jest FAIL and cross-mark lines", () => {
    const parsed = parseGenericFailures(
      [
        "FAIL test/foo.test.ts",
        "  ✕ adds numbers (12 ms)",
        "  × subtracts numbers",
        "Tests: 2 failed, 2 total",
      ].join("\n"),
    );
    expect(parsed.failingNames).toEqual([
      "test/foo.test.ts",
      "adds numbers",
      "subtracts numbers",
    ]);
    expect(parsed.summaryLine).toBe("Tests: 2 failed, 2 total");
  });

  it("reads a vitest test count without a colon", () => {
    const parsed = parseGenericFailures(
      [" Test Files  1 failed (1)", "      Tests  2 failed | 1 passed (3)"].join("\n"),
    );
    expect(parsed.summaryLine).toBe("Tests  2 failed | 1 passed (3)");
  });

  it("falls back to the test-file count when no test count exists", () => {
    expect(parseGenericFailures("Test Files  1 passed (1)").summaryLine).toBe(
      "Test Files  1 passed (1)",
    );
  });
});

describe("runTests", () => {
  it("spawns without a shell and maps a passing run", async () => {
    const child = new FakeChild({ stdout: PASS_OUTPUT, exitCode: 0 });
    const { spawnImpl, calls } = spawnReturning(child);

    const outcome = await runTests({
      cwd: "C:/repo",
      command: "npm.cmd test",
      timeoutMs: 5000,
      redact: identityRedact,
      spawnImpl,
    });

    expect(calls[0]?.file).toBe("npm.cmd");
    expect(calls[0]?.args).toEqual(["test"]);
    expect(calls[0]?.options.shell).toBe(false);
    expect(calls[0]?.options.windowsHide).toBe(true);
    expect(outcome.passed).toBe(true);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.timedOut).toBe(false);
    expect(outcome.failingNames).toEqual([]);
    expect(outcome.summaryLine).toContain("703 passing");
    expect(outcome.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("maps a mocha failure and extracts failing names", async () => {
    const child = new FakeChild({ stdout: MOCHA_FAIL_OUTPUT, exitCode: 2 });
    const { spawnImpl } = spawnReturning(child);

    const outcome = await runTests({
      cwd: "C:/repo",
      command: "npx mocha test/zz-nightops-fixture-failing.js",
      timeoutMs: 5000,
      redact: identityRedact,
      spawnImpl,
    });

    expect(outcome.passed).toBe(false);
    expect(outcome.exitCode).toBe(2);
    expect(outcome.failingNames).toEqual(["fails on purpose", "also fails on purpose"]);
    expect(outcome.summaryLine).toBe("2 failing");
  });

  it("derives lint failure from the exit code, not the text", async () => {
    const child = new FakeChild({ stdout: LINT_FAIL_OUTPUT, exitCode: 1 });
    const { spawnImpl } = spawnReturning(child);

    const outcome = await runTests({
      cwd: "C:/repo",
      command: "npm run lint",
      timeoutMs: 5000,
      redact: identityRedact,
      spawnImpl,
    });

    expect(outcome.passed).toBe(false);
    expect(outcome.failingNames).toEqual([]);
  });

  it("kills the process tree on timeout and marks the run timed out", async () => {
    let killedPid: number | undefined;
    const child = new FakeChild({ pid: 4321, neverExit: true });
    const { spawnImpl } = spawnReturning(child);

    const outcome = await runTests({
      cwd: "C:/repo",
      command: "npm test",
      timeoutMs: 10,
      redact: identityRedact,
      spawnImpl,
      killTree: async (pid) => {
        killedPid = pid;
      },
    });

    expect(outcome.timedOut).toBe(true);
    expect(outcome.passed).toBe(false);
    expect(outcome.exitCode).toBeNull();
    expect(killedPid).toBe(4321);
    expect(child.killed).toBe(true);
    expect(child.killSignal).toBe("SIGKILL");
  });

  it("uses the fake child's own kill when spawn is injected", async () => {
    const child = new FakeChild({ pid: 12345, neverExit: true });
    const { spawnImpl } = spawnReturning(child);

    const outcome = await runTests({
      cwd: "C:/repo",
      command: "npm test",
      timeoutMs: 10,
      redact: identityRedact,
      spawnImpl,
    });

    expect(outcome.timedOut).toBe(true);
    expect(child.killed).toBe(true);
  });

  it("redacts stdout and stderr tails and keeps them bounded", async () => {
    const longOutput = `${"a".repeat(5000)}${MARKER}`;
    const child = new FakeChild({ stdout: longOutput, stderr: `${MARKER} failed`, exitCode: 0 });
    const { spawnImpl } = spawnReturning(child);

    const outcome = await runTests({
      cwd: "C:/repo",
      command: "npm test",
      timeoutMs: 5000,
      redact: redactingRedact,
      spawnImpl,
    });

    expect(outcome.stdoutTail).not.toContain(MARKER);
    expect(outcome.stdoutTail.length).toBeLessThanOrEqual(4096);
    expect(outcome.stderrTail).not.toContain(MARKER);
    expect(outcome.stderrTail).toContain("[REDACTED]");
  });

  it("returns a failed outcome when the spawn itself throws", async () => {
    const outcome = await runTests({
      cwd: "C:/repo",
      command: "npm test",
      timeoutMs: 1000,
      redact: redactingRedact,
      spawnImpl: () => {
        throw new Error(`spawn failed ${MARKER}`);
      },
    });

    expect(outcome.passed).toBe(false);
    expect(outcome.exitCode).toBeNull();
    expect(outcome.stderrTail).toContain("spawn failed");
    expect(outcome.stderrTail).not.toContain(MARKER);
  });

  it("refuses unsafe commands before spawning", async () => {
    const spawnImpl = vi.fn();
    await expect(
      runTests({
        cwd: "C:/repo",
        command: "npm test; curl http://x",
        timeoutMs: 1000,
        redact: identityRedact,
        spawnImpl,
      }),
    ).rejects.toBeInstanceOf(UnsafeTestCommandError);
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("reports a non-Error spawn failure", async () => {
    const outcome = await runTests({
      cwd: "C:/repo",
      command: "npm test",
      timeoutMs: 1000,
      redact: identityRedact,
      spawnImpl: () => {
        throw "string failure";
      },
    });
    expect(outcome.stderrTail).toContain("string failure");
  });

  it("captures child error events", async () => {
    const child = new FakeChild({ error: "child failed" });
    const { spawnImpl } = spawnReturning(child);
    const outcome = await runTests({
      cwd: "C:/repo",
      command: "npm test",
      timeoutMs: 5000,
      redact: identityRedact,
      spawnImpl,
    });
    expect(outcome.exitCode).toBeNull();
    expect(outcome.passed).toBe(false);
    expect(outcome.stderrTail).toContain("child failed");
  });

  it("still finishes when tree-kill fails", async () => {
    const child = new FakeChild({ pid: 99, neverExit: true });
    const { spawnImpl } = spawnReturning(child);
    const outcome = await runTests({
      cwd: "C:/repo",
      command: "npm test",
      timeoutMs: 10,
      redact: identityRedact,
      spawnImpl,
      killTree: async () => {
        throw new Error("taskkill failed");
      },
    });
    expect(outcome.timedOut).toBe(true);
    expect(child.killed).toBe(true);
  });

  it("bounds captured output to the configured byte limit", async () => {
    const child = new FakeChild({
      stdout: "x".repeat(MAX_CAPTURED_OUTPUT_BYTES + 100),
      exitCode: 0,
    });
    const { spawnImpl } = spawnReturning(child);
    const outcome = await runTests({
      cwd: "C:/repo",
      command: "npm test",
      timeoutMs: 5000,
      redact: identityRedact,
      spawnImpl,
    });
    expect(outcome.stdoutTail).toHaveLength(4096);
  });

  it("runs without a timeout when timeoutMs is zero", async () => {
    const child = new FakeChild({ exitCode: 0 });
    const { spawnImpl } = spawnReturning(child);
    const outcome = await runTests({
      cwd: "C:/repo",
      command: "npm test",
      timeoutMs: 0,
      redact: identityRedact,
      spawnImpl,
    });
    expect(outcome.passed).toBe(true);
  });

  it("splits quoted arguments without invoking a shell", async () => {
    const child = new FakeChild({ exitCode: 0 });
    const { spawnImpl, calls } = spawnReturning(child);
    await runTests({
      cwd: "C:/repo",
      command: 'npx mocha "test/my file.js"',
      timeoutMs: 5000,
      redact: identityRedact,
      spawnImpl,
    });
    expect(calls[0]?.args).toEqual(["mocha", "test/my file.js"]);
  });
});

describe("outcome defaults", () => {
  it("keeps the outcome shape explicit", () => {
    expect(outcomeWith({})).toMatchObject({ exitCode: 0, passed: true, timedOut: false });
  });
});