import { createHash } from "node:crypto";
import { compareCodeUnits } from "../config.ts";

export type FindingType = "BUG" | "VULNERABILITY" | "CODE_SMELL";

export type Severity = "INFO" | "MINOR" | "MAJOR" | "CRITICAL" | "BLOCKER";

export type Finding = {
  key: string;
  rule: string;
  type: FindingType;
  severity: Severity;
  file: string;
  line?: number;
  message: string;
  effortMin?: number;
};

export type PrefilterConfig = {
  allowedTypes: FindingType[];
  minSeverity: Severity;
  maxEffortMin: number;
  allowGlobs: string[];
  denyGlobs: string[];
  deniedRules: string[];
  /** When non-empty, only findings of these rules pass (operator allow-list). */
  onlyRules?: string[];
  maxFindingsPerTask: number;
};

export type PrefilterContext = {
  openPrFindingKeys: Set<string>;
  /** Files already changed by an open NightOps PR; one PR per file avoids overlapping edits. */
  openPrFiles?: Set<string>;
  abandonedCounts: Map<string, number>;
  maxAbandoned: number;
};

export type PrefilterSkipReason =
  | "type_not_allowed"
  | "below_severity"
  | "effort_too_high"
  | "path_denied"
  | "path_not_allowed"
  | "rule_denied"
  | "in_open_pr"
  | "file_in_open_pr"
  | "file_in_batch"
  | "abandoned_too_often"
  | "duplicate";

export type PrefilterSkip = {
  key: string;
  reason: PrefilterSkipReason;
};

export type PrefilterResult = {
  candidates: Finding[];
  skipped: PrefilterSkip[];
};

const SEVERITY_ORDER: readonly Severity[] = [
  "INFO",
  "MINOR",
  "MAJOR",
  "CRITICAL",
  "BLOCKER",
];

const REGEXP_SPECIALS = new Set(["\\", "^", "$", ".", "|", "+", "(", ")", "[", "]", "{", "}"]);

/** Normalize Windows and POSIX separators so matching is platform independent. */
function normalizePath(value: string): string {
  return value.replace(/\\/g, "/");
}

function escapeRegExpChar(char: string): string {
  return REGEXP_SPECIALS.has(char) ? `\\${char}` : char;
}

/**
 * Translate a glob into an anchored regular expression.
 * `*` matches within one path segment, `?` matches one character, and `**`
 * matches any number of whole segments. Matching is case-sensitive.
 */
function globToRegExp(glob: string): RegExp {
  const normalized = normalizePath(glob);
  let source = "^";
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === "*") {
      if (normalized[index + 1] === "*") {
        while (normalized[index + 1] === "*") index += 1;
        if (normalized[index + 1] === "/") {
          index += 1;
          source += "(?:[^/]+/)*";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += escapeRegExpChar(char);
    }
  }
  return new RegExp(`${source}$`);
}

/** Match a path against a glob (`**`, `*`, `?`, literals). */
export function matchesGlob(path: string, glob: string): boolean {
  return globToRegExp(glob).test(normalizePath(path));
}

function matchesAnyGlob(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => matchesGlob(path, glob));
}

function severityRank(severity: Severity): number {
  return SEVERITY_ORDER.indexOf(severity);
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareOptionalNumber(
  left: number | undefined,
  right: number | undefined,
): number {
  if (left === undefined && right === undefined) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return left - right;
}

/** Severity desc, effort asc (missing last), file, line (missing last), key. */
function compareFindings(left: Finding, right: Finding): number {
  return (
    severityRank(right.severity) - severityRank(left.severity) ||
    compareOptionalNumber(left.effortMin, right.effortMin) ||
    compareText(left.file, right.file) ||
    compareOptionalNumber(left.line, right.line) ||
    compareText(left.key, right.key)
  );
}

function compareSkips(left: PrefilterSkip, right: PrefilterSkip): number {
  return compareText(left.key, right.key) || compareText(left.reason, right.reason);
}

function wasAbandonedTooOften(
  key: string,
  context: PrefilterContext,
): boolean {
  const count = context.abandonedCounts.get(key) ?? 0;
  return count > 0 && count >= context.maxAbandoned;
}

function skipReasonFor(
  finding: Finding,
  config: PrefilterConfig,
  context: PrefilterContext,
): PrefilterSkipReason | undefined {
  if (!config.allowedTypes.includes(finding.type)) return "type_not_allowed";
  if (severityRank(finding.severity) < severityRank(config.minSeverity)) {
    return "below_severity";
  }
  if (finding.effortMin !== undefined && finding.effortMin > config.maxEffortMin) {
    return "effort_too_high";
  }
  if (matchesAnyGlob(finding.file, config.denyGlobs)) return "path_denied";
  if (config.allowGlobs.length > 0 && !matchesAnyGlob(finding.file, config.allowGlobs)) {
    return "path_not_allowed";
  }
  if (config.deniedRules.includes(finding.rule)) return "rule_denied";
  if (
    config.onlyRules !== undefined &&
    config.onlyRules.length > 0 &&
    !config.onlyRules.includes(finding.rule)
  ) {
    return "rule_denied";
  }
  if (context.openPrFindingKeys.has(finding.key)) return "in_open_pr";
  if (context.openPrFiles?.has(finding.file)) return "file_in_open_pr";
  if (wasAbandonedTooOften(finding.key, context)) return "abandoned_too_often";
  return undefined;
}

/**
 * Deterministic candidate filter. Candidates and skipped entries are sorted so
 * identical input always produces byte-identical output, regardless of the
 * order in which findings were supplied.
 */
export function prefilter(
  findings: readonly Finding[],
  config: PrefilterConfig,
  context: PrefilterContext,
): PrefilterResult {
  const accepted: Finding[] = [];
  const skipped: PrefilterSkip[] = [];

  for (const finding of findings) {
    const reason = skipReasonFor(finding, config, context);
    if (reason === undefined) {
      accepted.push(finding);
    } else {
      skipped.push({ key: finding.key, reason });
    }
  }

  accepted.sort(compareFindings);
  const candidates: Finding[] = [];
  let previousKey: string | undefined;
  for (const finding of accepted) {
    if (finding.key === previousKey) {
      skipped.push({ key: finding.key, reason: "duplicate" });
    } else {
      candidates.push(finding);
      previousKey = finding.key;
    }
  }

  skipped.sort(compareSkips);
  return { candidates, skipped };
}

/**
 * Keep the first (highest-ranked) candidate per file, so two NightOps PRs
 * never edit the same file. The rest are skipped as `file_in_batch`.
 */
export function onePerFile(result: PrefilterResult): PrefilterResult {
  const candidates: Finding[] = [];
  const skipped = [...result.skipped];
  const seenFiles = new Set<string>();
  for (const finding of result.candidates) {
    if (seenFiles.has(finding.file)) {
      skipped.push({ key: finding.key, reason: "file_in_batch" });
    } else {
      seenFiles.add(finding.file);
      candidates.push(finding);
    }
  }
  skipped.sort(compareSkips);
  return { candidates, skipped };
}

/** Same-rule/same-file grouping key used to batch findings into a task. */
export function groupKey(finding: Finding): string {
  return `${finding.rule}\n${finding.file}`;
}

/** Stable task idempotency key: sha256(repo + sorted finding keys). */
export function taskIdemKey(repo: string, findingKeys: readonly string[]): string {
  const sortedKeys = [...findingKeys].sort(compareCodeUnits);
  return createHash("sha256")
    .update(`${repo}\n${sortedKeys.join(",")}`, "utf8")
    .digest("hex");
}

export function defaultPrefilterConfig(): PrefilterConfig {
  return {
    allowedTypes: ["BUG", "VULNERABILITY", "CODE_SMELL"],
    minSeverity: "MINOR",
    maxEffortMin: 30,
    allowGlobs: ["**"],
    denyGlobs: [
      "docs/**",
      "**/node_modules/**",
      "dist/**",
      "build/**",
      "coverage/**",
      ".github/**",
      "**/*.min.js",
      "**/package-lock.json",
      "**/*.lock",
      "sonar-project.properties",
      ".env*",
    ],
    deniedRules: [],
    maxFindingsPerTask: 1,
  };
}