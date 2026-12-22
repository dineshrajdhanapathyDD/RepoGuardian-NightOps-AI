const globCache = new Map<string, RegExp>();

interface StarToken {
  token: string;
  endIndex: number;
}

function consumeStars(glob: string, index: number): StarToken {
  if (glob[index + 1] !== '*') {
    return { token: '[^/]*', endIndex: index };
  }
  let end = index;
  while (glob[end + 1] === '*') {
    end += 1;
  }
  if (glob[end + 1] === '/') {
    return { token: '(?:.*/)?', endIndex: end + 1 };
  }
  return { token: '.*', endIndex: end };
}

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/');
  let source = '^';

  let index = 0;
  while (index < normalized.length) {
    const char = normalized[index];
    if (char === '*') {
      const star = consumeStars(normalized, index);
      source += star.token;
      index = star.endIndex;
    } else if (char === '?') {
      source += '[^/]';
    } else if ('\\.+^$()|{}[]'.includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
    index += 1;
  }

  return new RegExp(`${source}$`);
}

export function matchesGlob(path: string, pattern: string): boolean {
  const normalizedPath = path.replace(/\\/g, '/').replace(/^\.\//, '');
  let regex = globCache.get(pattern);
  if (regex === undefined) {
    regex = globToRegExp(pattern);
    globCache.set(pattern, regex);
  }
  return regex.test(normalizedPath);
}

export function matchesAnyGlob(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesGlob(path, pattern));
}