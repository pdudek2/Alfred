/**
 * Files matching what was typed in the files filter, best first: a name that starts with it, then a name holding it,
 * then a path holding it, then a path holding its letters in order. Within a tier prefer project files, then tighter matches.
 */
export function filterFiles(files: readonly string[], query: string, limit = 200, priorityCount = files.length): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const scored: Array<{ score: number; file: string; group: number }> = [];
  for (const [index, file] of files.entries()) {
    const score = matchScore(file.toLowerCase(), needle);
    if (score !== null) scored.push({ score, file, group: index < priorityCount ? 0 : 1 });
  }
  scored.sort((a, b) => Math.floor(a.score) - Math.floor(b.score) || a.group - b.group
    || a.score - b.score || a.file.length - b.file.length || a.file.localeCompare(b.file));
  return scored.slice(0, limit).map(item => item.file);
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
