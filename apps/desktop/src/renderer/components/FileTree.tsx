import { Fragment, useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { VIEWABLE_FILE_PATH, type WorkspaceDirEntry, type WorkspaceFileMark } from "../../shared/workspace-ipc";
import { dragContext } from "../context-drag";
import { getDesktopWorkspaceApi } from "../desktop-api";
import { droppedPathsText } from "../dropped-paths";
import { chainEnd, childPath, foldersBetween, parentRowIndex, treeRows } from "../file-tree";
import { TabMark } from "./PagePanel";

type Listing = {
  children: Record<string, WorkspaceDirEntry[]>;
  truncated: Record<string, true>;
  failed: Record<string, string>;
  expanded: Set<string>;
};
/** What was read and open in each folder shown as a tree, so switching sessions or tabs and back finds it as it was. */
export type TreeListings = Map<string, Listing>;

export type FileTreeProps = {
  /** The session's folder (its worktree when it has one); the tree's root. */
  folder: string;
  listings: TreeListings;
  /** The file showing in the panel beside the terminal, highlighted and revealed. */
  activePath: string | null;
  /** Changes when the agent edits files, so the tree and its marks are read again. */
  refreshKey: string;
  collapseRequest: number;
  showTechnical: boolean;
  onOpen: (path: string, beside?: boolean) => void;
  onImport: (folder: string, files: File[]) => void;
  onMenu: (path: string, kind: "file" | "dir") => void;
};

/** The session's folder as a tree, read a folder at a time as it opens, with git's marks. */
export function FileTree({ folder, listings, activePath, refreshKey, collapseRequest, showTechnical, onOpen, onMenu, onImport }: FileTreeProps) {
  const listingFor = useCallback((root: string) => {
    const key = String(showTechnical) + root;
    let listing = listings.get(key);
    if (!listing) {
      const expanded = listings.get(String(!showTechnical) + root)?.expanded ?? new Set<string>();
      listing = { children: {}, truncated: {}, failed: {}, expanded };
      listings.set(key, listing);
    }
    return listing;
  }, [listings, showTechnical]);
  const [, setVersion] = useState(0);
  const redraw = useCallback(() => setVersion((version) => version + 1), []);
  const [marks, setMarks] = useState<{ folder: string; marks: Record<string, WorkspaceFileMark> }>({ folder: "", marks: {} });
  const [error, setError] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const treeRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async (root: string, dir: string): Promise<void> => {
    const result = await getDesktopWorkspaceApi()?.listDir({ path: dir, showTechnical }).catch(() => null);
    const listing = listingFor(root);
    if (!result?.ok) {
      const reason = result?.error ?? "This folder cannot be read.";
      if (dir === root) setError(reason);
      listing.failed[dir] = reason;
      delete listing.children[dir];
      delete listing.truncated[dir];
      redraw();
      return;
    }
    if (dir === root) setError(null);
    delete listing.failed[dir];
    listing.children[dir] = result.entries;
    if (result.truncated) listing.truncated[dir] = true;
    else delete listing.truncated[dir];
    redraw();
    // A folder holding one folder shows as one row, so that folder is read too.
    if (result.entries.length === 1 && result.entries[0]!.kind === "dir") await load(root, childPath(dir, result.entries[0]!.name));
  }, [listingFor, redraw, showTechnical]);

  const refresh = useCallback((root: string) => {
    const listing = listingFor(root);
    for (const dir of new Set([root, ...listing.expanded, ...Object.keys(listing.children)])) void load(root, dir);
    void getDesktopWorkspaceApi()?.fileMarks({ path: root }).catch(() => null).then((result) => {
      if (result?.ok) setMarks({ folder: root, marks: result.marks });
    });
  }, [listingFor, load]);

  useEffect(() => {
    refresh(folder);
    const onFocus = () => refresh(folder);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [folder, refresh, refreshKey]);

  const handledCollapse = useRef(collapseRequest);
  useEffect(() => {
    if (collapseRequest === handledCollapse.current) return;
    handledCollapse.current = collapseRequest;
    listingFor(folder).expanded.clear();
    redraw();
  }, [collapseRequest, folder, listingFor, redraw]);

  // The file shown beside the terminal opens its folders here.
  useEffect(() => {
    if (!activePath) return;
    const listing = listingFor(folder);
    const folders = foldersBetween(folder, activePath);
    if (folders.length === 0) return;
    for (const dir of folders) listing.expanded.add(dir);
    redraw();
    void (async () => {
      for (const dir of folders) if (!listing.children[dir]) await load(folder, dir);
      treeRef.current?.querySelector(`[data-path="${CSS.escape(activePath)}"]`)?.scrollIntoView({ block: "nearest" });
    })();
  }, [activePath, folder, listingFor, load, redraw]);

  const listing = listingFor(folder);
  // The listing changes in place; `redraw` renders it again.
  const rows = treeRows(folder, listing.children, listing.expanded, marks.folder === folder ? marks.marks : {});
  const focusedIndex = Math.max(0, rows.findIndex((row) => row.path === (focusedPath ?? activePath)));

  const toggle = (path: string, open?: boolean) => {
    const next = open ?? !listing.expanded.has(path);
    if (next) listing.expanded.add(path);
    else listing.expanded.delete(path);
    redraw();
    if (next && !listing.children[path]) void load(folder, path).then(() => {
      const end = chainEnd(listing.children, path);
      if (end === path || !listing.expanded.has(path)) return;
      listing.expanded.add(end);
      setFocusedPath((focused) => (focused === path ? end : focused));
      redraw();
    });
  };

  const activate = (index: number, beside: boolean) => {
    const row = rows[index];
    if (!row) return;
    if (row.kind === "dir") toggle(row.path);
    else onOpen(row.path, beside);
  };

  const focusRow = (index: number) => {
    const row = rows[index];
    if (!row) return;
    setFocusedPath(row.path);
    treeRef.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(row.path)}"]`)?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const row = rows[focusedIndex];
    if (!row || event.altKey || event.ctrlKey || event.metaKey) return;
    const handled = ({
      ArrowDown: () => focusRow(Math.min(rows.length - 1, focusedIndex + 1)),
      ArrowUp: () => focusRow(Math.max(0, focusedIndex - 1)),
      Home: () => focusRow(0),
      End: () => focusRow(rows.length - 1),
      ArrowRight: () => (row.kind === "dir" && !row.expanded ? toggle(row.path, true) : row.kind === "dir" ? focusRow(focusedIndex + 1) : undefined),
      ArrowLeft: () => (row.kind === "dir" && row.expanded ? toggle(row.path, false) : focusRow(parentRowIndex(rows, focusedIndex))),
      Enter: () => activate(focusedIndex, event.shiftKey),
    } as Record<string, () => void>)[event.key];
    if (!handled) return;
    event.preventDefault();
    handled();
  };

  if (error && rows.length === 0) return <p className="tools-empty" role="status">{error}</p>;

  return (
    <div ref={treeRef} className="file-tree" role="tree" aria-label="Files" onKeyDown={onKeyDown}>
      {rows.map((row, index) => {
        const selected = row.path === activePath;
        const failed = row.expanded ? listing.failed[row.path] : undefined;
        return (
          <Fragment key={row.key}>
            <div
              role="treeitem"
              aria-level={row.depth + 1}
              aria-expanded={row.kind === "dir" ? row.expanded : undefined}
              aria-selected={selected}
              tabIndex={index === focusedIndex ? 0 : -1}
              data-path={row.path}
              data-ignored={row.mark === "I" || undefined}
              className="file-tree-row"
              style={{ paddingLeft: 8 + row.depth * 16 }}
              title={relativePath(folder, row.path)}
              onClick={event => {
                setFocusedPath(row.path);
                activate(index, event.shiftKey);
              }}
              data-import={dropTarget === row.path || undefined}
              draggable
              onDragStart={event => dragContext(event, droppedPathsText([row.path]), { quote: false })}
              onDragOver={event => {
                if (row.kind !== "dir" || !event.dataTransfer.types.includes("Files")) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "copy";
                setDropTarget(row.path);
              }}
              onDragLeave={event => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(null);
              }}
              onDrop={event => {
                setDropTarget(null);
                if (row.kind !== "dir" || !event.dataTransfer.files.length) return;
                event.preventDefault();
                onImport(row.path, Array.from(event.dataTransfer.files));
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                setFocusedPath(row.path);
                event.stopPropagation();
                onMenu(row.path, row.kind);
              }}
            >
              {row.kind === "dir"
                ? (row.expanded ? <ChevronDown aria-hidden="true" size={12} /> : <ChevronRight aria-hidden="true" size={12} />)
                : <TabMark tab={{ view: VIEWABLE_FILE_PATH.test(row.path) ? "file" : "code", path: row.path, cwd: folder }} />}
              <span className="file-tree-name">{row.label}</span>
              {row.mark && row.mark !== "I" && <span className="file-tree-mark" data-mark={row.mark}>{row.mark}</span>}
            </div>
            {failed && <p className="tools-empty" role="status">{failed}</p>}
          </Fragment>
        );
      })}
      {Object.keys(listing.truncated).length > 0 && <p className="tools-empty">Showing the first 2000 entries of large folders</p>}
    </div>
  );
}

function relativePath(folder: string, path: string): string {
  return path.slice(folder.replace(/\/+$/, "").length + 1);
}
