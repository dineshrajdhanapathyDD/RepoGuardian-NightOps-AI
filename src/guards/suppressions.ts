export type SuppressionMarker =
  | 'NOSONAR'
  | 'eslint-disable'
  | '@ts-ignore'
  | '@ts-nocheck'
  | '@ts-expect-error'
  | 'istanbul ignore'
  | 'c8 ignore'
  | 'jshint ignore'
  | '/* jshint';

export interface SuppressionViolation {
  rule: 'suppression';
  file: string;
  line: number;
  marker: SuppressionMarker;
  text: string;
}

export interface PatchLine {
  kind: 'added' | 'removed' | 'context';
  file: string;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_GIT_PATTERN = /^diff --git a\/(.*?) b\/(.*)$/;
const MAX_TEXT_LENGTH = 120;

const MARKER_PATTERNS: readonly { marker: SuppressionMarker; pattern: RegExp }[] = [
  { marker: 'NOSONAR', pattern: /\bNOSONAR\b/i },
  { marker: 'eslint-disable', pattern: /\beslint-disable(?:-next-line|-line)?\b/i },
  { marker: '@ts-ignore', pattern: /@ts-ignore\b/i },
  { marker: '@ts-nocheck', pattern: /@ts-nocheck\b/i },
  { marker: '@ts-expect-error', pattern: /@ts-expect-error\b/i },
  { marker: 'istanbul ignore', pattern: /\bistanbul\s+ignore\b/i },
  { marker: 'c8 ignore', pattern: /\bc8\s+ignore\b/i },
  { marker: 'jshint ignore', pattern: /\bjshint\s+ignore\b/i },
  { marker: '/* jshint', pattern: /\/\*\s*jshint\b/i },
];

function parsePath(raw: string): string {
  let path = raw.trim();
  const tabIndex = path.indexOf('\t');
  if (tabIndex !== -1) {
    path = path.slice(0, tabIndex);
  }
  if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) {
    path = path.slice(1, -1);
  }
  if (path === '/dev/null') {
    return path;
  }
  if (path.startsWith('a/') || path.startsWith('b/')) {
    return path.slice(2);
  }
  return path;
}

function isAddedDiffHeader(line: string): boolean {
  return line.startsWith('++');
}

interface HunkCursor {
  oldLine: number;
  newLine: number;
  oldRemaining: number;
  newRemaining: number;
}

function parseDiffGitPaths(line: string): { oldPath: string; currentPath: string } {
  const diffGit = DIFF_GIT_PATTERN.exec(line);
  return {
    oldPath: diffGit?.[1] ?? '/dev/null',
    currentPath: diffGit?.[2] ?? '/dev/null',
  };
}

function parseHunkCursor(line: string): HunkCursor | undefined {
  const hunk = HUNK_HEADER_PATTERN.exec(line);
  if (hunk === null) {
    return undefined;
  }
  return {
    oldLine: Number.parseInt(hunk[1], 10),
    newLine: Number.parseInt(hunk[3], 10),
    oldRemaining: hunk[2] === undefined ? 1 : Number.parseInt(hunk[2], 10),
    newRemaining: hunk[4] === undefined ? 1 : Number.parseInt(hunk[4], 10),
  };
}

function consumeHunkLine(
  cursor: HunkCursor,
  bodyLine: string,
  file: string,
  result: PatchLine[],
): boolean {
  if (bodyLine.startsWith('+')) {
    result.push({
      kind: 'added',
      file,
      oldLine: null,
      newLine: cursor.newLine,
      text: bodyLine.slice(1),
    });
    cursor.newLine += 1;
    cursor.newRemaining -= 1;
    return true;
  }
  if (bodyLine.startsWith('-')) {
    result.push({
      kind: 'removed',
      file,
      oldLine: cursor.oldLine,
      newLine: null,
      text: bodyLine.slice(1),
    });
    cursor.oldLine += 1;
    cursor.oldRemaining -= 1;
    return true;
  }
  if (bodyLine.startsWith(' ') || bodyLine === '') {
    result.push({
      kind: 'context',
      file,
      oldLine: cursor.oldLine,
      newLine: cursor.newLine,
      text: bodyLine === '' ? '' : bodyLine.slice(1),
    });
    cursor.oldLine += 1;
    cursor.newLine += 1;
    cursor.oldRemaining -= 1;
    cursor.newRemaining -= 1;
    return true;
  }
  return bodyLine.startsWith('\\');
}

export function parseUnifiedDiff(patch: string): PatchLine[] {
  const lines = patch.split(/\r?\n/);
  const result: PatchLine[] = [];
  let oldPath = '/dev/null';
  let currentPath = '/dev/null';
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];

    if (line.startsWith('diff --git ')) {
      const paths = parseDiffGitPaths(line);
      oldPath = paths.oldPath;
      currentPath = paths.currentPath;
      index += 1;
      continue;
    }
    if (line.startsWith('--- ')) {
      oldPath = parsePath(line.slice(4));
      index += 1;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const newPath = parsePath(line.slice(4));
      currentPath = newPath === '/dev/null' ? oldPath : newPath;
      index += 1;
      continue;
    }

    const cursor = parseHunkCursor(line);
    if (cursor === undefined) {
      index += 1;
      continue;
    }
    index += 1;

    while (index < lines.length && (cursor.oldRemaining > 0 || cursor.newRemaining > 0)) {
      if (!consumeHunkLine(cursor, lines[index], currentPath, result)) {
        break;
      }
      index += 1;
    }
  }

  return result;
}

export function findSuppressions(patch: string): SuppressionViolation[] {
  const violations: SuppressionViolation[] = [];

  for (const line of parseUnifiedDiff(patch)) {
    if (line.kind !== 'added' || line.newLine === null || isAddedDiffHeader(line.text)) {
      continue;
    }
    const match = MARKER_PATTERNS.find(({ pattern }) => pattern.test(line.text));
    if (match === undefined) {
      continue;
    }
    violations.push({
      rule: 'suppression',
      file: line.file,
      line: line.newLine,
      marker: match.marker,
      text: line.text.trim().slice(0, MAX_TEXT_LENGTH),
    });
  }

  return violations;
}