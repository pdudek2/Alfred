import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import type { SessionSummary } from "../shared/sessions-ipc";
import type { SessionTile } from "./session-state";

export const autoArchiveChoices = ["Never", "After 14 days", "After 30 days"] as const;
export type AutoArchive = (typeof autoArchiveChoices)[number];

/** What the user did with a conversation and when, by lineage key. */
export type ArchiveMark = { as: "archived" | "kept" | "discarded"; at: number };
export type ArchiveMarks = Readonly<Record<string, ArchiveMark>>;
export type ArchivePlace = "recent" | "archived" | "discarded";

const DAY_MS = 86_400_000;
const AUTO_DAYS: Record<AutoArchive, number> = { Never: Infinity, "After 14 days": 14, "After 30 days": 30 };

/** Where History lists a conversation. Activity after a mark outdates it, so resumed work returns to Recent. */
export function archivePlace(
  summary: Pick<SessionSummary, "lineageKey" | "lifecycle" | "updatedAt">,
  marks: ArchiveMarks,
  auto: AutoArchive,
  now: number,
): ArchivePlace {
  if (summary.lifecycle === "live") return "recent";
  const mark = Object.hasOwn(marks, summary.lineageKey) ? marks[summary.lineageKey] : undefined;
  const current = mark && summary.updatedAt <= mark.at ? mark : undefined;
  if (current && current.as !== "kept") return current.as;
  const quietSince = Math.max(summary.updatedAt, current?.at ?? 0);
  // A session with no known date must not disappear on its own.
  if (quietSince === 0) return "recent";
  return now - quietSince > AUTO_DAYS[auto] * DAY_MS ? "archived" : "recent";
}

export function markSessions(marks: ArchiveMarks, keys: readonly string[], as: ArchiveMark["as"], at: number): ArchiveMarks {
  return { ...marks, ...Object.fromEntries(keys.map((key) => [key, { as, at }])) };
}

/** Reads saved marks; anything malformed is dropped instead of hiding a conversation. */
export function parseArchiveMarks(text: string | null): ArchiveMarks {
  let value: unknown;
  try {
    value = JSON.parse(text ?? "{}");
  } catch {
    return {};
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, ArchiveMark] => {
    const mark = entry[1] as Partial<ArchiveMark> | null;
    return typeof mark === "object" && mark !== null && Number.isFinite(mark.at)
      && (mark.as === "archived" || mark.as === "kept" || mark.as === "discarded");
  }));
}

/** The place of an Alfred session outside History, whose marks also carry its own key. */
export function isRecentSession(session: SessionTile, marks: ArchiveMarks, auto: AutoArchive, now: number): boolean {
  const live = session.runtimeStatus === "live" || session.runtimeStatus === "starting";
  return archivePlace({
    lineageKey: `managed:${session.id}`,
    lifecycle: live ? "live" : "recoverable",
    updatedAt: session.lastActivityAt ?? session.lastOutputAt ?? session.createdAt ?? 0,
  }, marks, auto, now) === "recent";
}

const storageKey = "alfred.history.archive.v1";

export function useArchiveMarks(): [ArchiveMarks, Dispatch<SetStateAction<ArchiveMarks>>] {
  const [marks, setMarks] = useState(() => parseArchiveMarks(localStorage.getItem(storageKey)));
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(marks));
    } catch {
      // Storage is full: the choice holds until Alfred closes.
    }
  }, [marks]);
  return [marks, setMarks];
}
