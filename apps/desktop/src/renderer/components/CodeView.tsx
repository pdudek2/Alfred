import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, ChevronUp } from "lucide-react";
import { getDesktopWorkspaceApi } from "../desktop-api";
import { dragContext } from "../context-drag";
import { droppedPathsText } from "../dropped-paths";
import { lineChanges } from "../line-changes";
import { fileName, type PanelFile } from "../page-panel-state";
import type { CodeEditor } from "./code-editor";
import { takeWaitingFocus } from "./panel-focus";

type Loaded = { key: string; text: string } | { key: string; error: string };
type Base = { key: string; text: string | null };

/**
 * A text file read-only, in the terminal's font and colours. `version` changes when the agent edits the file; the
 * view then reads it again and keeps its scroll position. Lines changed since `since` (the session's start) are marked
 * against the commit checked out then. The editor loads on first use, in its own chunk.
 */
export function CodeView({ file, folder, since, change, revision, onPastePath, onPasteText }: {
  file: PanelFile;
  folder: string;
  since: number | undefined;
  /** The agent's counts for this file; an edit changes them, so the view reads the file again. */
  change: { additions: number; deletions: number } | undefined;
  /** Changes when the file should be read again without an agent's edit. */
  revision: string;
  onPastePath: (path: string) => void;
  onPasteText: (text: string) => void;
}) {
  const version = change ? `${change.additions}\n${change.deletions}` : "";
  const key = `${file.cwd}\n${file.path}`;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<{ key: string; editor: CodeEditor } | null>(null);
  const [base, setBase] = useState<Base | null>(null);
  const [step, setStep] = useState<{ key: string; index: number } | null>(null);
  const [selection, setSelection] = useState("");
  const [editorKey, setEditorKey] = useState<string | null>(null);

  useEffect(() => {
    if (since === undefined) return;
    let current = true;
    void getDesktopWorkspaceApi()?.fileBase({ path: file.path, cwd: file.cwd, since })
      .catch(() => null)
      .then((result) => {
        if (current) setBase({ key, text: result?.ok ? result.text : null });
      });
    return () => {
      current = false;
    };
  }, [file.cwd, file.path, key, since]);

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
  }, [file.cwd, file.path, key, revision, version]);

  const text = loaded?.key === key && "text" in loaded ? loaded.text : null;
  const baseText = since !== undefined && base?.key === key ? base.text : null;
  const changes = useMemo(() => (text !== null && baseText !== null ? lineChanges(baseText, text) : null), [baseText, text]);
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
      editorRef.current = { key, editor: createCodeEditor(host, file.path, text, setSelection) };
      setEditorKey(key);
      takeWaitingFocus(host);
    });
    return () => {
      current = false;
    };
  }, [file.path, key, text]);

  useEffect(() => {
    if (editorKey === key && editorRef.current?.key === key) editorRef.current.editor.setChanges(changes);
  }, [changes, editorKey, key]);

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
  const hunks = changes?.hunks ?? [];
  const index = step?.key === key && step.index < hunks.length ? step.index : null;
  const showChange = (offset: 1 | -1) => {
    const next = index === null ? (offset === 1 ? 0 : hunks.length - 1) : (index + offset + hunks.length) % hunks.length;
    setStep({ key, index: next });
    editorRef.current?.editor.showLine(hunks[next]!);
  };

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
          {hunks.length > 0 && (
            <span className="code-view-step">
              <span>{index === null ? `${hunks.length} ${hunks.length === 1 ? "change" : "changes"}` : `Change ${index + 1} of ${hunks.length}`}</span>
              <button type="button" aria-label="Previous change" title="Previous change" onClick={() => showChange(-1)}>
                <ChevronUp aria-hidden="true" size={13} />
              </button>
              <button type="button" aria-label="Next change" title="Next change" onClick={() => showChange(1)}>
                <ChevronDown aria-hidden="true" size={13} />
              </button>
            </span>
          )}
          {change && (change.additions > 0 || change.deletions > 0) && (
            <span className="code-view-counts" aria-label={`${change.additions} added, ${change.deletions} removed`}>
              {change.additions > 0 && <span className="details-additions">+{change.additions}</span>}
              {change.deletions > 0 && <span className="details-deletions">−{change.deletions}</span>}
            </span>
          )}
          {selection && !error ? (
            <button type="button" className="code-view-action" title="Paste into the terminal, or drag to another one"
              draggable onDragStart={event => dragContext(event, selection)} onClick={() => onPasteText(selection)}>
              Paste selection
            </button>
          ) : (
            <button type="button" className="code-view-action" title="Paste the file's path into the terminal, or drag it to another one"
              draggable onDragStart={event => dragContext(event, droppedPathsText([absolute]), { quote: false })} onClick={() => onPastePath(file.path)}>
              Paste path
            </button>
          )}
        </span>
      </div>
      {error && <p className="page-panel-missing" role="status"><strong>{fileName(file.path)}</strong> {error}</p>}
      <div ref={hostRef} onDragStart={event => dragContext(event, selection)} className="code-view-editor" data-testid="code-view" hidden={Boolean(error)} />
    </div>
  );
}
