import { useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { getDesktopWorkspaceApi } from "../desktop-api";
import { fileName, type PanelFile } from "../page-panel-state";
import type { CodeEditor } from "./code-editor";

type Loaded = { key: string; text: string } | { key: string; error: string };

/**
 * A text file read-only, in the terminal's font and colours. `version` changes when the agent edits the file; the
 * view then reads it again and keeps its scroll position. The editor loads on first use, in its own chunk.
 */
export function CodeView({ file, folder, change, onPastePath }: {
  file: PanelFile;
  folder: string;
  /** The agent's counts for this file; an edit changes them, so the view reads the file again. */
  change: { additions: number; deletions: number } | undefined;
  onPastePath: (path: string) => void;
}) {
  const version = change ? `${change.additions}\n${change.deletions}` : "";
  const key = `${file.cwd}\n${file.path}`;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<{ key: string; editor: CodeEditor } | null>(null);

  useEffect(() => {
    let current = true;
    void getDesktopWorkspaceApi()?.readTextFile({ path: file.path, cwd: file.cwd })
      .catch(() => ({ ok: false as const, error: "File does not exist." }))
      .then((result) => {
        if (current) setLoaded(result.ok ? { key, text: result.text } : { key, error: result.error });
      });
    return () => {
      current = false;
    };
  }, [file.cwd, file.path, key, version]);

  const text = loaded?.key === key && "text" in loaded ? loaded.text : null;
  useEffect(() => {
    const host = hostRef.current;
    if (!host || text === null) return;
    const existing = editorRef.current;
    if (existing?.key === key) {
      existing.editor.setText(text);
      return;
    }
    let current = true;
    void import("./code-editor").then(({ createCodeEditor }) => {
      if (!current) return;
      editorRef.current?.editor.destroy();
      editorRef.current = { key, editor: createCodeEditor(host, file.path, text) };
    });
    return () => {
      current = false;
    };
  }, [file.path, key, text]);

  useEffect(() => () => {
    editorRef.current?.editor.destroy();
    editorRef.current = null;
  }, []);

  const error = loaded?.key === key && "error" in loaded ? loaded.error : null;
  const absolute = file.path.startsWith("/") ? file.path : `${file.cwd}/${file.path}`;
  // macOS names temp folders both /var/… and /private/var/…; either reads as inside the session's folder.
  const [inside, root] = [absolute, folder].map((item) => item.replace(/^\/private\//, "/"));
  const relative = inside!.startsWith(`${root}/`) ? inside!.slice(root!.length + 1) : absolute;
  const folders = relative.split("/").slice(0, -1).filter(Boolean);

  return (
    <div className="code-view">
      <div className="code-view-path" title={absolute}>
        <span className="code-view-folders">
          {folders.map((name, index) => (
            <span key={`${index}-${name}`} className="code-view-folder">
              {index > 0 && <ChevronRight aria-hidden="true" size={11} />}
              {name}
            </span>
          ))}
        </span>
        <span className="code-view-meta">
          {change && (change.additions > 0 || change.deletions > 0) && (
            <span className="code-view-counts" aria-label={`${change.additions} added, ${change.deletions} removed`}>
              {change.additions > 0 && <span className="details-additions">+{change.additions}</span>}
              {change.deletions > 0 && <span className="details-deletions">−{change.deletions}</span>}
            </span>
          )}
          <button type="button" className="code-view-action" title="Paste the file's path into the terminal" onClick={() => onPastePath(file.path)}>
            Paste path
          </button>
        </span>
      </div>
      {error && <p className="page-panel-missing" role="status"><strong>{fileName(file.path)}</strong> {error}</p>}
      <div ref={hostRef} className="code-view-editor" data-testid="code-view" hidden={Boolean(error)} />
    </div>
  );
}
