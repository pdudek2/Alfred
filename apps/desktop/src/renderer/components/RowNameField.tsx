import { useRef, useState } from "react";

/** Renames a sidebar row in place. Enter or leaving the field saves; Escape keeps the old name. */
export function RowNameField({ label, name, onDone }: {
  label: string;
  name: string;
  onDone: (name: string | null, returnFocus: boolean) => void;
}) {
  const [draft, setDraft] = useState(name);
  const finished = useRef(false);
  const finish = (save: boolean, returnFocus: boolean) => {
    if (finished.current) return;
    finished.current = true;
    const next = draft.trim();
    onDone(save && next && next !== name ? next : null, returnFocus);
  };
  return (
    <input
      className="row-name-field"
      aria-label={label}
      value={draft}
      maxLength={80}
      autoFocus
      spellCheck={false}
      onFocus={event => event.currentTarget.select()}
      onChange={event => setDraft(event.target.value)}
      onBlur={() => { if (document.hasFocus()) finish(true, false); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
        event.preventDefault();
        event.stopPropagation();
        finish(event.key === "Enter", true);
      }}
    />
  );
}
