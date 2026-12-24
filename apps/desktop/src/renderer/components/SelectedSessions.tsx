import { useEffect, useState } from "react";
import type { HistoryRow } from "../history-presentation";
import { TileKindIcon } from "../tile-kind-icon";

/** The reader's place while History rows are selected. */
export function SelectedSessions({ rows, archived, onMove, onDiscard, onCancel }: {
  rows: HistoryRow[];
  archived: boolean;
  onMove: () => void;
  onDiscard: () => void;
  onCancel: () => void;
}) {
  const [armed, setArmed] = useState(false);
  const count = rows.length;
  useEffect(() => { setArmed(false); }, [count]);
  return (
    <main className="sessions-reader sessions-selected" aria-label="Selected sessions">
      <h2 role="status">{count} {count === 1 ? "session" : "sessions"} selected</h2>
      <p>{armed
        ? "Discard removes the screens Alfred saved and hides these from History. The conversations stay in Claude Code and Codex. This cannot be undone."
        : archived
          ? "Move them back to Recent, or discard them."
          : "Archived sessions leave the sidebar and Recent. You can still search and resume them."}</p>
      <ul>
        {rows.map((row) => (
          <li key={row.summary.sessionKey}>
            <TileKindIcon kind={row.kind} size={14} />
            <span title={row.summary.title}>{row.summary.title}</span>
            <span>{row.project}</span>
          </li>
        ))}
      </ul>
      <footer>
        <button type="button" className="sessions-selected__move" onClick={onMove}>{archived ? "Move back" : "Archive"}</button>
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="button" className="sessions-selected__discard" onClick={() => armed ? onDiscard() : setArmed(true)}>
          {armed ? `Discard ${count}?` : "Discard…"}
        </button>
      </footer>
    </main>
  );
}
