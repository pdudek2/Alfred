import { X } from "lucide-react";
import { useCallback } from "react";
import { actions, shortcutLabel, shortcuts, usePreferences } from "../preferences";

const FIXED_SHORTCUTS = [
  ["Open a session beside this one", "⇧ click"],
  ["Visit a session without changing the layout", "⌥ click"],
  ["Show where a command’s control is", "⌥ Enter"],
  ["New terminal", "⌘T"],
  ["Close the focused session", "⌘W"],
  ["Next or previous session", "⌘⇧] ⌘⇧["],
  ["Maximize a pane", "⌘⇧ Enter"],
  ["New line in an agent’s prompt", "⇧ Enter"],
  ["Undo the last paste", "⌘Z"],
  ["Return from a visit or comparison", "Esc"],
] as const;

export function GuideDialog({ onClose }: { onClose: () => void }) {
  const { prefs } = usePreferences();
  // Closing it returns the keyboard to where it was.
  const open = useCallback((dialog: HTMLDialogElement) => {
    dialog.showModal();
    dialog.querySelector<HTMLElement>(".guide-body")?.focus();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={open} className="guide-dialog" aria-label="Guide and shortcuts"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <header>
        <h2>Guide and shortcuts</h2>
        <button type="button" aria-label="Close guide" title="Close" onClick={onClose}><X size={15} aria-hidden="true" /></button>
      </header>
      <div className="guide-body" tabIndex={0} role="region" aria-label="Guide">
        <h3>Put context in a terminal</h3>
        <p><b>Paste path</b>, <b>Paste selection</b>, <b>Paste row</b> and <b>Point</b> put a reference at your cursor. Alfred never presses Enter for you.</p>
        <p>Drag selected text, a path or a table row onto any session to paste it there. In Claude Code or Codex, hold ⌥ to select. Press ⌘Z before you type to take it back.</p>
        <h3>Work across projects</h3>
        <p>⇧ click a session, or drag it to the edge of a terminal, to open it beside your work. Pin a pane to keep it in place. Drag pane titles to swap them.</p>
        <p><b>Needs you</b> opens a waiting session for a moment. <b>Back to workspace</b> returns to the same layout.</p>
        <h3>Files</h3>
        <p>Files, Changes and Preview follow the focused session’s folder. Drop a file on a terminal to paste its path, or on a folder in Files to copy it there.</p>
        <h3>Find things again</h3>
        <p>Read, copy and resume past sessions in <b>History</b>. In <b>Search &amp; actions</b>, choose <b>Show me</b> to see where a command lives in the window.</p>
        <h3>Shortcuts</h3>
        <dl>
          {actions.filter(action => prefs.keys[action]).map(action => (
            <div key={action}><dt>{shortcuts[action]}</dt><dd>{shortcutLabel(prefs.keys[action])}</dd></div>
          ))}
          {FIXED_SHORTCUTS.map(([label, keys]) => <div key={label}><dt>{label}</dt><dd>{keys}</dd></div>)}
        </dl>
      </div>
    </dialog>
  );
}
