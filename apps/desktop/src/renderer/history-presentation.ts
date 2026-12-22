import type { ExternalSessionSource, SessionSummary } from "../shared/sessions-ipc";
import type { SessionTile } from "./session-state";
import { SESSION_STATE_LABELS, sessionState, type SessionDisplayStatus } from "./session-status";
import { sessionTileKind, tileKindMeta } from "./tile-kind";

export const EXTERNAL_SOURCE_LABELS: Record<ExternalSessionSource, string> = {
  "external-codex": "Codex CLI",
  "external-claude": "Claude Code",
};

const ended: SessionDisplayStatus = { kind: "done", label: SESSION_STATE_LABELS.done };

export function historyRow(summary: SessionSummary, session: SessionTile | undefined, now: number) {
  const kind = session ? sessionTileKind(session) : summary.kind;
  const status = session ? sessionState(session, "ready", now) : ended;
  return {
    summary,
    kind,
    status,
    stateLabel: status.label.charAt(0).toUpperCase() + status.label.slice(1),
    program: summary.source === "managed" ? tileKindMeta(kind).label : EXTERNAL_SOURCE_LABELS[summary.source],
    project: summary.project.id ? summary.project.label : summary.locationLabel,
  };
}

export type HistoryRow = ReturnType<typeof historyRow>;

const date = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" });
export const timeOfDay = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function historyTimestamp(updatedAt: number) {
  return `${date.format(updatedAt)} · ${timeOfDay.format(updatedAt)}`;
}
