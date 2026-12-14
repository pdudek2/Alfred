import { useEffect, useId, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Search } from "lucide-react";
import { VIEWABLE_FILE_PATH } from "../../shared/workspace-ipc";
import { getDesktopWorkspaceApi } from "../desktop-api";
import { filterFiles } from "../file-filter";
import { showFileMenu } from "./FileTree";
import { TabMark } from "./PagePanel";

export type FilesFilterProps = {
  folder: string;
  /** Changes when the agent edits files, so the list is read again. */
  refreshKey: string;
  shortcut: string;
  inputRef: RefObject<HTMLInputElement | null>;
  onOpen: (path: string) => void;
  onPastePath: (path: string) => void;
  /** The tree, shown while nothing is typed. */
  children: ReactNode;
};

/** The Files tab's filter: typing lists the folder's files that match, best first; Enter opens the one picked. */
export function FilesFilter({ folder, refreshKey, shortcut, inputRef, onOpen, onPastePath, children }: FilesFilterProps) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState(0);
  const [list, setList] = useState<{ folder: string; key: string; files: string[]; truncated: boolean } | null>(null);
  const listId = useId();
  const typed = query.trim() !== "";
  const current = list?.folder === folder && list.key === refreshKey;

  useEffect(() => {
    if (!typed || current) return;
    let live = true;
    void getDesktopWorkspaceApi()?.listFiles({ path: folder }).catch(() => null).then((result) => {
      if (live) setList({ folder, key: refreshKey, files: result?.ok ? result.files : [], truncated: result?.ok ? result.truncated : false });
    });
    return () => {
      live = false;
    };
  }, [current, folder, refreshKey, typed]);

  const matches = typed && list?.folder === folder ? filterFiles(list.files, query) : [];
  const shown = Math.min(picked, Math.max(0, matches.length - 1));
  const absolute = (file: string) => `${folder.replace(/\/+$/, "")}/${file}`;
  const open = (file: string | undefined) => {
    if (file) onOpen(absolute(file));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setPicked(Math.max(0, Math.min(matches.length - 1, shown + (event.key === "ArrowDown" ? 1 : -1))));
    } else if (event.key === "Enter") {
      event.preventDefault();
      open(matches[shown]);
    } else if (event.key === "Escape" && query) {
      // Escape empties the filter first; once empty it is the focused element's again.
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
    }
  };

  return (
    <>
      <label className="files-filter">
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
          placeholder="Filter files"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPicked(0);
          }}
          onKeyDown={onKeyDown}
        />
        <kbd>{shortcut}</kbd>
      </label>
      <div hidden={typed || undefined}>{children}</div>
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
                onClick={() => open(file)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  showFileMenu({ folder, path: absolute(file), kind: "file", onOpen, onPastePath });
                }}
              >
                <TabMark tab={{ view: VIEWABLE_FILE_PATH.test(file) ? "file" : "code", path: file, cwd: folder }} />
                <span className="details-file-name">{file.slice(slash + 1)}</span>
                <span className="details-file-folder">{file.slice(0, Math.max(0, slash))}</span>
              </div>
            );
          })}
          {list?.folder === folder && matches.length === 0 && <p className="tools-empty" role="status">No file matches</p>}
          {list?.folder === folder && list.truncated && <p className="tools-empty">Searched the first 20,000 files</p>}
        </div>
      )}
    </>
  );
}
