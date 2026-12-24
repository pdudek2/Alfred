import { AGENT_LABELS, launchedAgent } from "../shared/agent-command";
import type { SessionNotice } from "../shared/notices-ipc";
import type { Preferences } from "./preferences";
import type { SessionTile } from "./session-state";
import { isAgentSession, sessionState, type SessionStateKind } from "./session-status";

export const LONG_WORK_MS = 60_000;

type Seen = { kind: SessionStateKind; workingSince?: number; noticed?: boolean };
export type SeenSessions = ReadonlyMap<string, Seen>;
export type NoticePreferences = Pick<Preferences, "noticeNeedsYou" | "noticeFinished" | "noticeFailed" | "noticeSound">;

/** What changed since `seen`: the notices to show, and the sessions whose earlier notice no longer applies. */
export function sessionNotices({ seen, sessions, projectLabel, watchedIds, prefs, now }: {
  seen: SeenSessions;
  sessions: readonly SessionTile[];
  projectLabel: (workspaceId: string) => string | undefined;
  /** Sessions on screen while Alfred is in front. */
  watchedIds: ReadonlySet<string>;
  prefs: NoticePreferences;
  now: number;
}): { seen: SeenSessions; notices: SessionNotice[]; settled: string[] } {
  const next = new Map<string, Seen>();
  const notices: SessionNotice[] = [];
  const settled = [...seen].filter(([id, before]) => before.noticed && !sessions.some((session) => session.id === id)).map(([id]) => id);
  for (const session of sessions) {
    if (session.stage === "staged" || !isAgentSession(session)) continue;
    const before = seen.get(session.id);
    const { kind } = sessionState(session, "ready", now);
    const workingSince = kind === "working" || kind === "needs-you"
      ? before?.workingSince ?? (kind === "working" ? now : undefined)
      : undefined;
    const entry: Seen = { kind, ...(workingSince === undefined ? {} : { workingSince }) };
    next.set(session.id, entry);
    const watched = watchedIds.has(session.id);
    if (before?.noticed) {
      if (watched || before.kind !== kind) settled.push(session.id);
      else entry.noticed = true;
    }
    if (!before || before.kind === kind || watched) continue;

    const worked = before.workingSince === undefined ? 0 : now - before.workingSince;
    const title = noticeTitle(session, kind, worked, prefs);
    if (!title) continue;
    entry.noticed = true;
    const project = projectLabel(session.workspaceId);
    notices.push({
      sessionId: session.id,
      title,
      body: `${session.title}${project ? `, in ${project}` : ""}${kind === "your-turn" && worked >= LONG_WORK_MS ? `, after ${workedLabel(worked)}` : ""}`,
      sound: prefs.noticeSound && kind === "needs-you",
    });
  }
  return { seen: next, notices, settled };
}

function noticeTitle(session: SessionTile, kind: SessionStateKind, worked: number, prefs: NoticePreferences): string | null {
  const kindOfAgent = session.detectedAgentKind ?? launchedAgent(session);
  const agent = kindOfAgent ? AGENT_LABELS[kindOfAgent] : "Agent";
  if (kind === "needs-you") return prefs.noticeNeedsYou ? `${agent} needs you` : null;
  if (kind === "failed") return prefs.noticeFailed ? `${agent} stopped` : null;
  // A worker's turn goes back to its orchestrator, not to the user.
  if (kind !== "your-turn" || session.parentSessionId || prefs.noticeFinished === "Never") return null;
  if (worked === 0 || (prefs.noticeFinished === "After a minute" && worked < LONG_WORK_MS)) return null;
  return `${agent} finished`;
}

function workedLabel(worked: number): string {
  const minutes = Math.floor(worked / 60_000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
