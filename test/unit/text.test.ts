import { describe, expect, it } from "vitest";
import { stripTags, trimChars, trimEndChars } from "../../src/text.ts";
import { resolveGitBinary } from "../../src/tools/git.ts";

describe("text helpers", () => {
  it("trims trailing characters from a set", () => {
    expect(trimEndChars("abc-.-", "-.")).toBe("abc");
    expect(trimEndChars("https://x//", "/")).toBe("https://x");
    expect(trimEndChars("---", "-")).toBe("");
    expect(trimEndChars("", "-")).toBe("");
  });

  it("trims both ends", () => {
    expect(trimChars(".-a-b.-", "-.")).toBe("a-b");
    expect(trimChars("plain", "-.")).toBe("plain");
  });

  it("strips tags and keeps an unclosed bracket", () => {
    expect(stripTags("<p>a</p>b")).toBe(" a b");
    expect(stripTags("a < b")).toBe("a < b");
    expect(stripTags("<<<")).toBe("<<<");
  });

  it("runs in linear time on long runs", () => {
    const long = "-".repeat(200_000);
    const start = Date.now();
    trimEndChars(`a${long}`, "-");
    stripTags("<".repeat(50_000));
    expect(Date.now() - start).toBeLessThan(2_000);
  });
});

describe("resolveGitBinary", () => {
  it("prefers an existing absolute NIGHTOPS_GIT_BIN", () => {
    const bin = process.platform === "win32" ? "D:\\tools\\git.exe" : "/tools/git";
    expect(resolveGitBinary({ NIGHTOPS_GIT_BIN: bin }, (path) => path === bin)).toBe(bin);
  });

  it("ignores a relative override and falls back to PATH when nothing exists", () => {
    expect(resolveGitBinary({ NIGHTOPS_GIT_BIN: "git" }, () => false)).toBe("git");
  });

  it("uses the first standard location that exists", () => {
    const found = resolveGitBinary({}, () => true);
    expect(found).not.toBe("git");
  });
});
