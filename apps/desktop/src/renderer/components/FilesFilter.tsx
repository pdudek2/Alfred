import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { ArrowDownToLine, Check, Columns2, FilePlus2, Search, X } from "lucide-react";
import { VIEWABLE_FILE_PATH, type FileOperation, type WorkspaceFileMenuRequest } from "../../shared/workspace-ipc";
import { getDesktopWorkspaceApi } from "../desktop-api";
import { filterFiles } from "../file-filter";
import { FileTree, type TreeListings } from "./FileTree";
import { fileName } from "../page-panel-state";
import { TabMark } from "./PagePanel";

export type FilesFilterProps = {
  folder: string;
  listings: TreeListings;
  /** Changes when the agent edits files, so the list is read again. */
  refreshKey: string;
  shortcut: string;
  inputRef: RefObject<HTMLInputElement | null>;
  onOpen: (path: string, beside?: boolean) => void;
  beside?: { picking: boolean; toggle: () => void } | undefined;
  onPastePath: (path: string) => void;
  activePath: string | null;
  collapseRequest: number;
  showTechnical: boolean;
  onToggleTechnical: () => void;
  onRefresh: () => void;
  onPathChange: (path: string, next: string | null) => void;
};

/** The Files tab's filter: typing lists the folder's files that match, best first; Enter opens the one picked. */
export function FilesFilter({ folder, listings, refreshKey, shortcut, inputRef, onOpen, beside, onPastePath, activePath, collapseRequest, showTechnical, onToggleTechnical, onPathChange, onRefresh }: FilesFilterProps) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState(0);
  const [list, setList] = useState<{ showTechnical: boolean; folder: string; key: string; files: string[]; priorityCount: number | undefined; truncated: boolean; error: string | null } | null>(null);
  // Enter pressed before the files were read; the first match opens once they are.
  const waitingEnter = useRef<{ beside: boolean } | null>(null);
  const listId = useId();
  const [edit, setEdit] = useState<Extract<FileOperation, { name: string }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = () => {
    setEdit(null);
    setError(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  };
  const submit = async (operation: FileOperation) => {
    if (busy) return;
    setBusy(true);
    const result = await getDesktopWorkspaceApi()?.manageFile(operation).catch(() => null);
    setBusy(false);
    if (!result?.ok) {
      inputRef.current?.closest(".tools-panel")?.scrollTo?.(0, 0);
      setError(result?.error ?? "Could not complete the file operation.");
      return;
    }
    if (operation.action === "editor") return;
    cancel();
    onRefresh();
    if (operation.action === "rename" || operation.action === "trash") {
      onPathChange(operation.path, operation.action === "trash" ? null : result.path);
    } else {
      setQuery("");
      if (operation.action === "new-file") onOpen(result.path);
    }
  };
  const importFiles = async (target: string, files?: File[]) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await getDesktopWorkspaceApi()?.importFiles(target, files).catch(() => null);
    setBusy(false);
    if (!result?.ok) {
      inputRef.current?.closest(".tools-panel")?.scrollTo?.(0, 0);
      setError(result?.error ?? "Could not import files.");
    } else if (result.paths[0]) {
      setQuery("");
      onRefresh();
      onOpen(result.paths[0]);
    }
  };
  const menu = async (path: string, kind: Exclude<WorkspaceFileMenuRequest["kind"], "tab">) => {
    const api = getDesktopWorkspaceApi();
    const choice = await api?.fileMenu({ kind }).catch(() => null);
    if (!choice || busy) return;
    setError(null);
    if (choice === "open") onOpen(path);
    else if (choice === "paste") onPastePath(path);
    else if (choice === "copy" || choice === "copy-relative") void navigator.clipboard?.writeText(choice === "copy" ? path : path.slice(folder.replace(/\/+$/, "").length + 1) || ".");
    else if (choice === "reveal") void api?.revealPath({ path });
    else if (choice === "trash" || choice === "editor") await submit({ action: choice, path });
    else if (choice === "rename") setEdit({ action: choice, path, name: fileName(path) });
    else if (choice === "new-file" || choice === "new-folder") {
      setEdit({ action: choice, path: kind === "file" ? path.slice(0, path.lastIndexOf("/")) : path, name: "" });
    }
  };
  const typed = query.trim() !== "";
  const available = list?.folder === folder && list.showTechnical === showTechnical;
  const current = available && list.key === refreshKey;

  useEffect(() => {
    if (!typed || current) return;
    let live = true;
    void getDesktopWorkspaceApi()?.listFiles({ path: folder, showTechnical }).catch(() => null).then((result) => {
      if (live) setList({
        folder, showTechnical, key: refreshKey, files: result?.ok ? result.files : [],
        priorityCount: result?.ok ? result.priorityCount : undefined, truncated: result?.ok ? result.truncated : false,
        error: result?.ok ? null : result?.error ?? "This folder cannot be read.",
      });
    });
    return () => {
      live = false;
    };
  }, [current, folder, refreshKey, showTechnical, typed]);

  const absolute = (file: string) => folder.replace(/\/+$/, "") + "/" + file;
  const matches = typed && available
    ? filterFiles(list.files, query, 200, list.priorityCount).filter(file => !beside?.picking || absolute(file) !== activePath)
    : [];
  const shown = Math.min(picked, Math.max(0, matches.length - 1));
  const open = (file: string | undefined, pair: boolean) => {
    if (file) onOpen(absolute(file), pair);
  };
  useEffect(() => {
    const waiting = waitingEnter.current;
    if (!available || !waiting) return;
    waitingEnter.current = null;
    open(matches[0], waiting.beside);
  });

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = Math.max(0, Math.min(matches.length - 1, shown + (event.key === "ArrowDown" ? 1 : -1)));
      setPicked(next);
      document.getElementById(`${listId}-${next}`)?.scrollIntoView?.({ block: "nearest" });
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (typed && !available) waitingEnter.current = { beside: event.shiftKey };
      else open(matches[shown], event.shiftKey);
    } else if (event.key === "Escape" && query) {
      // Escape empties the filter first; once empty it is the focused element's again.
      event.preventDefault();
      event.stopPropagation();
      waitingEnter.current = null;
      setQuery("");
    } else if (event.key === "Escape" && beside?.picking) {
      event.preventDefault();
      event.stopPropagation();
      beside.toggle();
    }
  };

  return (
    <>
      {edit && (
        <form key={edit.action + edit.path} className="files-name" onSubmit={(event) => {
          event.preventDefault();
          void submit(edit);
        }} onKeyDown={(event) => {
          if (event.key === "Escape" && !busy) {
            event.stopPropagation();
            cancel();
          }
        }}>
          <label>
            {edit.action === "rename" ? "Rename" : edit.action === "new-file" ? "New file" : "New folder"}
            <input autoFocus value={edit.name} required disabled={busy} spellCheck={false}
              onFocus={event => event.target.select()} onChange={event => setEdit({ ...edit, name: event.target.value })} />
          </label>
          <button type="submit" className="tools-action" aria-label="Confirm name" disabled={busy}><Check size={14} /></button>
          <button type="button" className="tools-action" aria-label="Cancel" disabled={busy} onClick={cancel}><X size={14} /></button>
        </form>
      )}
      {error && <div role="alert" className="files-error">{error}
        <button type="button" className="tools-action" aria-label="Dismiss error" onClick={() => setError(null)}><X size={14} /></button>
      </div>}
      <label className="files-filter" hidden={!!edit}>
        <Search aria-hidden="true" size={13} />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label="Filter files"
          aria-expanded={typed}
          aria-controls={listId}
          aria-activedescendant={matches.length > 0 ? `${listId}-${shown}` : undefined}
          aria-keyshortcuts="Meta+P"
          placeholder={beside?.picking ? "Choose a file to open beside" : "Filter files"}
          spellCheck={false}
          value={query}
          onChange={(event) => {
            waitingEnter.current = null;
            setQuery(event.target.value);
            setPicked(0);
          }}
          onBlur={() => {
            waitingEnter.current = null;
          }}
          onKeyDown={onKeyDown}
        />
        <kbd>{shortcut}</kbd>
      </label>
      <div className="files-list" onContextMenu={event => {
        event.preventDefault();
        void menu(folder, "root");
      }}>
        <div className="file-options">
          {beside && activePath && !edit && (
            <button type="button" className="files-beside" aria-pressed={beside.picking}
              title="Shift-click a file to open it beside this tab"
              onContextMenu={event => event.stopPropagation()}
              onClick={() => {
                beside.toggle();
                inputRef.current?.focus();
                inputRef.current?.select();
              }}>
              <Columns2 size={14} aria-hidden="true" />
              <span>{beside.picking ? "Beside " + fileName(activePath) : "Open beside…"}</span>
              {beside.picking && <X size={13} aria-hidden="true" />}
            </button>
          )}
          <button type="button" className="files-technical" role="switch" aria-checked={showTechnical}
            title="Show node_modules, .turbo, .pnpm-store, .venv and .git" onClick={onToggleTechnical}>
            Technical folders<span aria-hidden="true" />
          </button>
        </div>
        <div hidden={typed || undefined}>
          <FileTree folder={folder} listings={listings} showTechnical={showTechnical} activePath={activePath} refreshKey={refreshKey} collapseRequest={collapseRequest} onOpen={onOpen} onMenu={menu} onImport={importFiles} />
        </div>
        {typed && (
          <div id={listId} className="files-filter-results" role="listbox" aria-label="Matching files">
            {matches.map((file, index) => {
              const slash = file.lastIndexOf("/");
              return (
                <div
                  key={file}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={index === shown}
                  className="details-file-row"
                  title={file}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={event => open(file, event.shiftKey)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    void menu(absolute(file), "file");
                  }}
                >
                  <TabMark tab={{ view: VIEWABLE_FILE_PATH.test(file) ? "file" : "code", path: file, cwd: folder }} />
                  <span className="details-file-name">{file.slice(slash + 1)}</span>
                  <span className="details-file-folder">{file.slice(0, Math.max(0, slash))}</span>
                </div>
              );
            })}
            {available && matches.length === 0 && <p className="tools-empty" role="status">{list.error ?? "No file matches"}</p>}
            {available && list.truncated && <p className="tools-empty">Searched {list.files.length.toLocaleString("en-US")} files · More files available</p>}
          </div>
        )}
      </div>
      <footer className="file-commands">
        <button type="button" disabled={busy || !!edit} onClick={() => {
          setError(null);
          setEdit({ action: "new-file", path: folder, name: "" });
        }}><FilePlus2 size={14} aria-hidden="true" />New file</button>
        <button type="button" disabled={busy || !!edit} onClick={() => void importFiles(folder)}>
          <ArrowDownToLine size={14} aria-hidden="true" />Import local files…
        </button>
      </footer>
    </>
  );
}
