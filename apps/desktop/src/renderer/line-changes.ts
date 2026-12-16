/**
 * What a file's lines did since `base`, on the new side (lines count from 1): `changed` lines are new or rewritten,
 * `removedBefore` names the line that now sits where lines went away (one past the end for the file's tail), and
 * `hunks` gives each group's first line, in order.
 */
export type LineChanges = { changed: number[]; removedBefore: number[]; hunks: number[] };

const MAX_EDITS = 1000;

export function lineChanges(base: string, text: string): LineChanges {
  const a = base.split("\n");
  const b = text.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const middleA = a.slice(start, endA);
  const middleB = b.slice(start, endB);
  // Past the limit the whole differing stretch counts as rewritten.
  const ops = editScript(middleA, middleB) ?? [...middleA.map(() => "-" as const), ...middleB.map(() => "+" as const)];
  const result: LineChanges = { changed: [], removedBefore: [], hunks: [] };
  let line = start + 1;
  for (let index = 0; index < ops.length;) {
    if (ops[index] === "=") {
      line += 1;
      index += 1;
      continue;
    }
    result.hunks.push(Math.min(line, b.length));
    let added = 0;
    for (; index < ops.length && ops[index] !== "="; index += 1) {
      if (ops[index] === "+") {
        result.changed.push(line + added);
        added += 1;
      }
    }
    if (added === 0) result.removedBefore.push(line);
    line += added;
  }
  return result;
}

/** Myers' shortest edit script, or null when the two differ by more than MAX_EDITS lines. */
function editScript(a: string[], b: string[]): Array<"=" | "-" | "+"> | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, n, m, offset);
    }
  }
  return null;
}

function backtrack(trace: Int32Array[], n: number, m: number, offset: number): Array<"=" | "-" | "+"> {
  const ops: Array<"=" | "-" | "+"> = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d -= 1) {
    const v = trace[d]!;
    const k = x - y;
    const down = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!);
    const previousK = down ? k + 1 : k - 1;
    const previousX = v[offset + previousK]!;
    const previousY = previousX - previousK;
    while (x > previousX && y > previousY) {
      ops.push("=");
      x -= 1;
      y -= 1;
    }
    ops.push(down ? "+" : "-");
    x = previousX;
    y = previousY;
  }
  while (x > 0 && y > 0) {
    ops.push("=");
    x -= 1;
    y -= 1;
  }
  return ops.reverse();
}
