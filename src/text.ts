/**
 * Small linear-time string helpers. They replace anchored regexes such as
 * /[-.]+$/ whose backtracking is quadratic on long runs (Sonar S8786).
 */

/** Remove every trailing character that appears in `chars`. */
export function trimEndChars(value: string, chars: string): string {
  let end = value.length;
  while (end > 0 && chars.includes(value[end - 1] ?? "")) end -= 1;
  return value.slice(0, end);
}

/** Remove every leading and trailing character that appears in `chars`. */
export function trimChars(value: string, chars: string): string {
  let start = 0;
  while (start < value.length && chars.includes(value[start] ?? "")) start += 1;
  return trimEndChars(value.slice(start), chars);
}

/** Replace each `<...>` tag with a space; an unclosed `<` is kept as text. */
export function stripTags(html: string): string {
  let out = "";
  let index = 0;
  while (index < html.length) {
    const open = html.indexOf("<", index);
    if (open === -1) break;
    const close = html.indexOf(">", open + 1);
    if (close === -1) break;
    out += `${html.slice(index, open)} `;
    index = close + 1;
  }
  return out + html.slice(index);
}
