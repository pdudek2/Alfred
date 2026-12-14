/**
 * Files matching what was typed in the files filter, best first: a name that starts with it, then a name holding it,
 * then a path holding it, then a path holding its letters in order (tighter first). Shorter paths win ties.
 */
export function filterFiles(files: readonly string[], query: string, limit = 200): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const scored: Array<[number, string]> = [];
  for (const file of files) {
    const score = matchScore(file.toLowerCase(), needle);
    if (score !== null) scored.push([score, file]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1].length - b[1].length || a[1].localeCompare(b[1]));
  return scored.slice(0, limit).map(([, file]) => file);
}

function matchScore(file: string, needle: string): number | null {
  const name = file.slice(file.lastIndexOf("/") + 1);
  if (name.startsWith(needle)) return 0;
  if (name.includes(needle)) return 1;
  if (file.includes(needle)) return 2;
  let at = -1;
  let first = -1;
  for (const char of needle) {
    at = file.indexOf(char, at + 1);
    if (at < 0) return null;
    if (first < 0) first = at;
  }
  return 3 + (at - first) / 10000;
}
