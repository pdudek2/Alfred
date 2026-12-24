import { useEffect, useRef, useState } from "react";
import { getDesktopNoticesApi } from "./desktop-api";
import { usePreferences } from "./preferences";
import { sessionNotices, type SeenSessions } from "./session-notices";
import type { SessionTile } from "./session-state";

/** Tells macOS about agents that need the user while they look elsewhere. Returns whether macOS refused the last notice. */
export function useSessionNotices({ sessions, projectLabel, shownIds, needsYouCount, now, onOpen }: {
  sessions: readonly SessionTile[];
  projectLabel: (workspaceId: string) => string | undefined;
  /** Sessions whose terminal is on screen in the window. */
  shownIds: readonly string[];
  needsYouCount: number;
  now: number;
  onOpen: (sessionId: string) => void;
}): boolean {
  const { prefs } = usePreferences();
  const [blocked, setBlocked] = useState(false);
  const seen = useRef<SeenSessions>(new Map());
  const [focused, setFocused] = useState(() => document.hasFocus());

  useEffect(() => {
    const update = () => setFocused(document.hasFocus());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, []);

  useEffect(() => {
    const api = getDesktopNoticesApi();
    if (!api) return;
    const result = sessionNotices({
      seen: seen.current, sessions, projectLabel, prefs, now: Math.max(now, Date.now()), watchedIds: new Set(focused ? shownIds : []),
    });
    seen.current = result.seen;
    result.settled.forEach((id) => api.dismiss(id));
    for (const notice of result.notices) void api.show(notice).then((shown) => setBlocked(!shown), () => setBlocked(true));
  });

  const badge = prefs.dockBadge ? needsYouCount : 0;
  useEffect(() => getDesktopNoticesApi()?.setBadge(badge), [badge]);
  useEffect(() => getDesktopNoticesApi()?.onOpen(onOpen), [onOpen]);
  return blocked;
}
