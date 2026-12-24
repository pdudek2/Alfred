import { compareDirEntries, type WorkspaceDirEntry, type WorkspaceFileMark } from "../shared/workspace-ipc";

/** One visible row: a folder chain with one folder each ("apps/desktop/src") is one row, named by its last folder. */
export type TreeRow = {
  path: string;
  /** The first folder of the chain, which stays the same as the folders in it are read. */
  key: string;
  label: string;
  depth: number;
  kind: "dir" | "file";
  expanded: boolean;
  mark?: WorkspaceFileMark;
};

export function childPath(folder: string, name: string): string {
  return `${folder.replace(/\/+$/, "")}/${name}`;
}

/** The folders between `root` and `file`, outermost first; none when the file is not under root. */
export function foldersBetween(root: string, file: string): string[] {
  const base = root.replace(/\/+$/, "");
  if (!file.startsWith(`${base}/`)) return [];
  const parts = file.slice(base.length + 1).split("/").slice(0, -1);
  return parts.map((_, index) => `${base}/${parts.slice(0, index + 1).join("/")}`);
}

/** Git's mark for a path relative to the tree's root: its own, or a folder git reported whole (untracked, ignored). */
export function markFor(relative: string, kind: "dir" | "file", marks: Readonly<Record<string, WorkspaceFileMark>>): WorkspaceFileMark | undefined {
  const own = marks[kind === "dir" ? `${relative}/` : relative] ?? marks[relative];
  if (own) return own;
  const parts = relative.split("/");
  for (let index = parts.length - 1; index > 0; index -= 1) {
    const folder = marks[`${parts.slice(0, index).join("/")}/`];
    if (folder) return folder;
  }
  return undefined;
}

/** The folder a row for `path` names: the last one of a chain of folders holding one folder each. */
export function chainEnd(children: Readonly<Record<string, readonly WorkspaceDirEntry[]>>, path: string): string {
  let end = path;
  for (let only = children[end]; only?.length === 1 && only[0]!.kind === "dir"; only = children[end]) end = childPath(end, only[0]!.name);
  return end;
}

/** The rows under `root`, folders first, expanded folders followed by their loaded children. */
export function treeRows(
  root: string,
  children: Readonly<Record<string, readonly WorkspaceDirEntry[]>>,
  expanded: ReadonlySet<string>,
  marks: Readonly<Record<string, WorkspaceFileMark>> = {},
): TreeRow[] {
  const base = root.replace(/\/+$/, "");
  const rows: TreeRow[] = [];
  const walk = (folder: string, depth: number) => {
    for (const entry of [...(children[folder] ?? [])].sort(compareDirEntries)) {
      const key = childPath(folder, entry.name);
      const path = entry.kind === "dir" ? chainEnd(children, key) : key;
      const label = entry.name + path.slice(key.length);
      const open = entry.kind === "dir" && expanded.has(path);
      const mark = markFor(path.slice(base.length + 1), entry.kind, marks);
      rows.push({ path, key, label, depth, kind: entry.kind, expanded: open, ...(mark ? { mark } : {}) });
      if (open) walk(path, depth + 1);
    }
  };
  walk(base, 0);
  return rows;
}

/** The row a Left key moves to from row `index`: its parent folder's row. */
export function parentRowIndex(rows: readonly TreeRow[], index: number): number {
  const depth = rows[index]?.depth ?? 0;
  for (let at = index - 1; at >= 0; at -= 1) if (rows[at]!.depth < depth) return at;
  return index;
}
