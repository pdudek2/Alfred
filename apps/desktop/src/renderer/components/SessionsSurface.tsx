import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import {
  TRANSCRIPT_TEXT_LIMIT,
  SESSIONS_PAGE_SIZE,
  type ExternalSessionSummary,
  type SessionSummary,
  type SessionsApi,
  type SessionsProjectInput,
  type TranscriptBlock,
  type TranscriptPage,
} from "../../shared/sessions-ipc";
import { terminalOutputLines } from "../../shared/session-title";
import type { TerminalApi } from "../../shared/terminal-ipc";
import {
  buildSessionsProjection,
  sessionsPrimaryAction,
  type SessionsPrimaryActionRequest,
} from "../sessions-projection";
import { dayLabel } from "../session-time";
import type { SessionTile } from "../session-state";
import { sessionRelaunchSafety } from "../relaunch-safety";
import { appendTranscriptPage, type SessionsViewState } from "../sessions-view-state";
import { usePreferences } from "../preferences";
import { archivePlace, markSessions, type ArchiveMarks } from "../session-archive";
import { historyRow, type HistoryRow } from "../history-presentation";
import { SelectedSessions } from "./SelectedSessions";
import { SessionsNavigator } from "./SessionsNavigator";
import "./history.css";
import {
  SessionsReader,
  transcriptText,
  type SessionsReaderEmptyState,
  type SessionsReaderStatus,
} from "./SessionsReader";

const UNDO_MS = 10_000;
const HOUR_MS = 3_600_000;
const SAVED_ACTION_RESULT_TITLES = new Set(["Discard blocked"]);

export type SessionsSurfaceProps = {
  armedRecoverySessionIds: ReadonlySet<string>;
  externalSessions: ExternalSessionSummary[];
  externalSessionsError: string | null;
  loadingExternalSessions: boolean;
  now: number;
  marks: ArchiveMarks;
  onMarksChange: Dispatch<SetStateAction<ArchiveMarks>>;
  sessions: SessionTile[];
  sessionsApi: SessionsApi | null;
  state: SessionsViewState;
  terminalApi: Pick<TerminalApi, "snapshot"> | null;
  workspaces: SessionsProjectInput[];
  onBackToWork: () => void;
  /** Resolves to whether the session is gone. */
  onDiscardSavedSession?: (sessionId: string) => Promise<boolean>;
  sidebarControls?: ReactNode;
  dayHistory?: { day: string; note: string } | null;
  onAllHistory?: () => void;
  besideIds?: string[] | undefined;
  onPrimaryAction: ((request: SessionsPrimaryActionRequest, beside?: boolean) => void) | undefined;
  onRefreshExternalSessions: () => void;
  onStateChange: Dispatch<SetStateAction<SessionsViewState>>;
};

export function SessionsSurface({
  armedRecoverySessionIds,
  externalSessions,
  externalSessionsError,
  loadingExternalSessions,
  now,
  marks,
  onMarksChange,
  sessions,
  sessionsApi,
  state,
  terminalApi,
  workspaces,
  onBackToWork,
  onDiscardSavedSession,
  sidebarControls,
  dayHistory,
  onAllHistory,
  besideIds,
  onPrimaryAction,
  onRefreshExternalSessions,
  onStateChange,
}: SessionsSurfaceProps) {
  const searchRef = useRef<HTMLInputElement | null>(null);
  const navigatorRef = useRef<HTMLDivElement | null>(null);
  const readerRef = useRef<HTMLDivElement | null>(null);
  const initialFocusTargetRef = useRef(state.focusTarget);
  const requestSequenceRef = useRef(0);
  const reconciliationKey = [
    state.selectedProjectId,
    state.source,
    state.query,
    state.pageIndex,
    state.archived ?? false,
  ].join("\u0000");
  const previousReconciliationKeyRef = useRef(reconciliationKey);
  const requestedSourceRef = useRef<string | null>(null);
  const [readerStatus, setReaderStatus] = useState<SessionsReaderStatus>(
    state.readerPages.length > 0 ? "ready" : state.selectedSessionKey ? "loading" : "idle",
  );
  const [readerPageError, setReaderPageError] = useState<string | null>(null);
  // Drafts are plan items, not sessions that ran: they have no place in the archive.
  const ranSessions = useMemo(() => sessions.filter((session) => session.stage !== "staged"), [sessions]);
  const { autoArchive } = usePreferences().prefs;
  const archived = !dayHistory && Boolean(state.archived);
  // Places change by the day; the clock's own tick must not rebuild a long history.
  const hour = Math.ceil(now / HOUR_MS) * HOUR_MS;
  const archive = useMemo(() => dayHistory ? undefined : {
    archived,
    placeOf: (summary: SessionSummary) => archivePlace(summary, marks, autoArchive, hour),
  }, [archived, autoArchive, dayHistory, hour, marks]);
  const projection = useMemo(
    () => {
      // A project's scope is everything launched in it, wherever a session's own folder was. This is the
      // set the deck's Asleep line counts, so the line and the list it opens agree.
      const projectId = state.selectedProjectId;
      const oneProject = projectId !== "all" && projectId !== "free-chats";
      const managed = oneProject ? ranSessions.filter((session) => session.workspaceId === projectId) : ranSessions;
      const external = oneProject ? externalSessions.filter((session) => session.project.id === projectId) : externalSessions;
      return buildSessionsProjection({
        sessions: managed,
        workspaces,
        externalSessions: external,
        query: state.query,
        pageIndex: state.pageIndex,
        projectId: oneProject ? "all" : projectId,
        source: state.source,
        ...(archive ? { archive } : {}),
      });
    },
    [archive, externalSessions, ranSessions, state.pageIndex, state.query, state.selectedProjectId, state.source, workspaces],
  );
  const projectProjection = useMemo(
    () => buildSessionsProjection({
      sessions: ranSessions,
      workspaces,
      externalSessions,
      projectId: "all",
    }),
    [externalSessions, ranSessions, workspaces],
  );
  const rowsByKey = useMemo(() => {
    const rows = new Map<string, HistoryRow>();
    for (const item of projection.items) {
      const target = projection.managedTargets.get(item.sessionKey);
      const session = target
        ? sessions.find((candidate) => candidate.id === target.sessionId && candidate.workspaceId === target.workspaceId)
        : undefined;
      rows.set(item.sessionKey, historyRow(item, session, now));
    }
    return rows;
  }, [now, projection.items, projection.managedTargets, sessions]);
  const [picks, setPicks] = useState<ReadonlySet<string>>(new Set());
  const lastPickRef = useRef<string | null>(null);
  const [undo, setUndo] = useState<{ marks: ArchiveMarks | null; text: string } | null>(null);
  // A session that went live, or that a filter hides, is no longer selected.
  const pickedItems = projection.items.filter((item) => picks.has(item.sessionKey) && item.lifecycle !== "live");
  const picked = new Set(pickedItems.map((item) => item.sessionKey));
  const [activeSessionKey, setActiveSessionKey] = useState<string | null>(
    state.selectedSessionKey ?? projection.items[0]?.sessionKey ?? null,
  );
  const selected = projection.items.find((item) => item.sessionKey === state.selectedSessionKey) ?? null;
  const selectedManagedTarget = selected
    ? projection.managedTargets.get(selected.sessionKey)
      ?? managedTargetForSummary(selected, sessions)
    : null;
  const selectedManagedSession = selectedManagedTarget
    ? sessions.find((item) => (
        item.id === selectedManagedTarget.sessionId
        && item.workspaceId === selectedManagedTarget.workspaceId
      )) ?? null
    : null;
  const selectedRecoverySafety = selected?.lifecycle === "recoverable" && selectedManagedSession
    ? sessionRelaunchSafety(selectedManagedSession)
    : null;
  const selectedRecoveryArmed = Boolean(
    selectedManagedTarget && armedRecoverySessionIds.has(selectedManagedTarget.sessionId),
  );
  const leavingSelectionRef = useRef<{ key: string; index: number } | null>(null);
  const selectedSavedActions = selectedManagedSession
    && ["restored", "exited", "error"].includes(selectedManagedSession.runtimeStatus ?? "")
    && onDiscardSavedSession
    ? {
        ended: selectedManagedSession.runtimeStatus !== "restored",
        onDiscard: () => void discard([selected!]),
      }
    : null;
  const selectedSavedActionEvent = selectedManagedSession?.activityEvents
    ? [...selectedManagedSession.activityEvents]
        .reverse()
        .find((event) => SAVED_ACTION_RESULT_TITLES.has(event.title)) ?? null
    : null;
  const primaryActionRequest = useMemo<SessionsPrimaryActionRequest | null>(() => {
    if (!selected || !onPrimaryAction) return null;
    let action = sessionsPrimaryAction(selected);
    if (!action) return null;
    const target = selectedManagedTarget;
    if (selected.source === "managed" && !target) return null;
    if (action.kind === "recover" && selectedRecoverySafety && !selectedRecoverySafety.safe) {
      action = {
        kind: "recover",
        label: selectedRecoveryArmed ? "Confirm resume" : "Review resume",
      };
    }
    return {
      action,
      summary: { ...selected, project: { ...selected.project } },
      target,
    };
  }, [onPrimaryAction, selected, selectedManagedTarget, selectedRecoveryArmed, selectedRecoverySafety]);

  const patchState = useCallback((patch: Partial<SessionsViewState>) => {
    onStateChange((current) => ({ ...current, ...patch }));
  }, [onStateChange]);
  const pick = (keys: string[], on: boolean) => {
    const next = new Set(picked);
    for (const key of keys) {
      if (on) next.add(key);
      else next.delete(key);
    }
    setPicks(next);
  };
  const pickOne = (summary: SessionSummary, range: boolean) => {
    if (summary.lifecycle === "live") return;
    const keys = projection.items.map((item) => item.sessionKey);
    const from = range && lastPickRef.current ? keys.indexOf(lastPickRef.current) : -1;
    const to = keys.indexOf(summary.sessionKey);
    lastPickRef.current = summary.sessionKey;
    if (from === -1) pick([summary.sessionKey], !picked.has(summary.sessionKey));
    else pick(keys.slice(Math.min(from, to), Math.max(from, to) + 1), true);
  };
  const leaveSelection = (items: SessionSummary[]) => {
    if (selected && items.includes(selected)) {
      leavingSelectionRef.current = { key: selected.sessionKey, index: projection.items.indexOf(selected) };
    }
    setPicks(new Set());
    lastPickRef.current = null;
  };
  const mark = (items: SessionSummary[], as: "archived" | "kept" | "discarded") => {
    const keys = items.flatMap((item) => item.source === "managed" ? [item.lineageKey, item.sessionKey] : [item.lineageKey]);
    onMarksChange((current) => markSessions(current, keys, as, Date.now()));
    const count = `${items.length} ${items.length === 1 ? "session" : "sessions"}`;
    setUndo(as === "discarded"
      ? { marks: null, text: `${count} discarded` }
      : { marks, text: as === "kept" ? `${count} moved back to Recent` : `${count} archived` });
  };
  const move = (items: SessionSummary[]) => {
    leaveSelection(items);
    mark(items, archived ? "kept" : "archived");
  };
  const undoMove = () => {
    if (undo?.marks) onMarksChange(undo.marks);
    setUndo(null);
  };
  const discard = async (items: SessionSummary[]) => {
    leaveSelection(items);
    const gone = await Promise.all(items.map(async (item) => {
      const target = projection.managedTargets.get(item.sessionKey);
      return target ? onDiscardSavedSession?.(target.sessionId) ?? false : true;
    }));
    const discarded = items.filter((_item, index) => gone[index]);
    if (discarded.length > 0) mark(discarded, "discarded");
  };
  const clearFilters = useCallback(() => {
    patchState({
      selectedProjectId: "all",
      source: dayHistory ? "managed" : "all",
      query: "",
      pageIndex: 0,
      navigatorScrollTop: 0,
    });
  }, [dayHistory, patchState]);
  const hasActiveFilters = Boolean(
    state.query.trim()
    || state.selectedProjectId !== "all"
    || state.source !== "all",
  );
  let emptyState: SessionsReaderEmptyState | null = null;
  if (!loadingExternalSessions && projection.items.length === 0) {
    if (dayHistory && !state.query) {
      emptyState = {
        title: "These sessions are no longer available",
        detail: "The activity is still counted in Analytics.",
        primaryAction: { label: "View Analytics", onClick: onBackToWork },
      };
    } else if (hasActiveFilters) {
      emptyState = {
        title: "No sessions match these filters",
        detail: "Clear the project, source and search to see every session.",
        primaryAction: { label: "Clear filters", onClick: clearFilters },
      };
    } else if (archived) {
      emptyState = {
        title: "Nothing archived yet",
        detail: "Archived sessions stay here until you resume or discard them.",
        primaryAction: { label: "Show Recent", onClick: () => patchState({ archived: false }) },
      };
    } else if (projection.placeCounts.archived > 0) {
      emptyState = {
        title: "No recent sessions",
        detail: "Older sessions are in Archived.",
        primaryAction: { label: "Show Archived", onClick: () => patchState({ archived: true }) },
      };
    } else if (externalSessionsError) {
      emptyState = {
        title: "Codex history couldn't be loaded",
        detail: "Start a session in your workspace, or try loading history again.",
        primaryAction: { label: "Go to workspace", onClick: onBackToWork },
        secondaryAction: { label: "Try again", onClick: onRefreshExternalSessions },
      };
    } else {
      emptyState = {
        title: "No sessions yet",
        detail: "Start a session in your workspace. Live and ended sessions appear here.",
        primaryAction: { label: "Go to workspace", onClick: onBackToWork },
      };
    }
  }

  useEffect(() => {
    const target = initialFocusTargetRef.current === "results"
      ? navigatorRef.current
      : initialFocusTargetRef.current === "reader"
        ? readerRef.current
        : searchRef.current;
    target?.focus();
  }, []);

  useEffect(() => {
    if (!projection.items.some((item) => item.sessionKey === activeSessionKey)) {
      setActiveSessionKey(projection.items[0]?.sessionKey ?? null);
    }
  }, [activeSessionKey, projection.items]);

  useEffect(() => {
    if (navigatorRef.current && navigatorRef.current.scrollTop !== state.navigatorScrollTop) {
      navigatorRef.current.scrollTop = state.navigatorScrollTop;
    }
    if (readerRef.current && readerRef.current.scrollTop !== state.readerScrollTop) {
      readerRef.current.scrollTop = state.readerScrollTop;
    }
  }, [state.navigatorScrollTop, state.readerScrollTop]);

  useEffect(() => {
    const handleFind = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f") return;
      event.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener("keydown", handleFind);
    return () => window.removeEventListener("keydown", handleFind);
  }, []);

  useEffect(() => {
    if (!undo) return;
    const timeout = window.setTimeout(() => setUndo(null), UNDO_MS);
    return () => window.clearTimeout(timeout);
  }, [undo]);

  useEffect(() => () => {
    requestSequenceRef.current += 1;
    requestedSourceRef.current = null;
  }, []);

  const selectSession = useCallback(async (
    summary: SessionSummary,
    readerMode: SessionsViewState["readerMode"] = "conversation",
  ) => {
    const requestSequence = requestSequenceRef.current + 1;
    requestSequenceRef.current = requestSequence;
    const sourceKey = summary.contentSessionKey ?? summary.sessionKey;
    requestedSourceRef.current = sourceKey;
    onStateChange((current) => ({
      ...current,
      selectedSessionKey: summary.sessionKey,
      readerPages: [],
      readerScrollTop: 0,
      readerMode,
    }));
    setReaderStatus("loading");
    setReaderPageError(null);

    try {
      if (summary.source !== "managed" || summary.contentSessionKey) {
        if (!sessionsApi) {
          setReaderStatus("error");
          return;
        }
        const page = await sessionsApi.readTranscriptPage({
          sessionKey: sourceKey,
          ...(readerMode === "raw" ? { mode: "raw" as const } : {}),
        });
        if (requestSequenceRef.current !== requestSequence) return;
        if (page.blocks.length === 0 && page.nextCursor === null) {
          setReaderStatus("missing");
          return;
        }
        onStateChange((current) => ({ ...current, readerPages: [page] }));
        setReaderStatus("ready");
        return;
      }

      if (summary.source === "managed") {
        const target = projection.managedTargets.get(summary.sessionKey);
        const session = target
          ? sessions.find((item) => item.id === target.sessionId && item.workspaceId === target.workspaceId) ?? null
          : null;
        const text = await readManagedTranscript(session ?? null, terminalApi);
        if (requestSequenceRef.current !== requestSequence) return;
        if (text === null || text.length === 0) {
          setReaderStatus("missing");
          return;
        }
        const page = terminalTranscriptPage(summary.sessionKey, text, session);
        onStateChange((current) => ({ ...current, readerPages: [page] }));
        setReaderStatus("ready");
        return;
      }

      setReaderStatus("error");
    } catch {
      if (requestSequenceRef.current === requestSequence) setReaderStatus("error");
    }
  }, [onStateChange, projection.managedTargets, sessions, sessionsApi, terminalApi]);

  useEffect(() => {
    const selectedSessionMissing = state.selectedSessionKey !== null
      && !projection.items.some((item) => item.sessionKey === state.selectedSessionKey);
    if (previousReconciliationKeyRef.current === reconciliationKey && !selectedSessionMissing) return;
    previousReconciliationKeyRef.current = reconciliationKey;
    if (projection.items.some((item) => item.sessionKey === state.selectedSessionKey)) return;
    const left = selectedSessionMissing && leavingSelectionRef.current?.key === state.selectedSessionKey
      ? leavingSelectionRef.current : null;
    if (left && projection.items.length === 0 && state.pageIndex > 0) {
      leavingSelectionRef.current = { ...left, index: SESSIONS_PAGE_SIZE - 1 };
      onStateChange((current) => ({ ...current, pageIndex: current.pageIndex - 1 }));
      return;
    }
    leavingSelectionRef.current = null;
    const first = projection.items[left ? Math.min(left.index, projection.items.length - 1) : 0];
    if (left) {
      setActiveSessionKey(first?.sessionKey ?? null);
      navigatorRef.current?.focus();
    }
    if (first) {
      void selectSession(first);
      return;
    }
    requestSequenceRef.current += 1;
    requestedSourceRef.current = null;
    setReaderStatus("idle");
    setReaderPageError(null);
    onStateChange((current) => {
      if (current.selectedSessionKey === null && current.readerPages.length === 0 && current.readerScrollTop === 0) {
        return current;
      }
      return {
        ...current,
        selectedSessionKey: null,
        readerPages: [],
        readerScrollTop: 0,
      };
    });
  }, [onStateChange, projection.items, reconciliationKey, selectSession, state.pageIndex, state.selectedSessionKey]);

  useEffect(() => {
    if (!selected) return;
    const source = requestedSourceRef.current ?? state.readerPages[0]?.sessionKey;
    if (!source || (selected.contentSessionKey && selected.contentSessionKey !== source)) {
      void selectSession(selected, state.readerMode);
    }
  }, [selected, selectSession, state.readerMode, state.readerPages]);

  const branch = selectedManagedSession?.workTree?.branch ?? selected?.branch
    ?? (selected?.source === "managed" && selected.contentSessionKey
      ? externalSessions.find(item => item.contentSessionKey === selected.contentSessionKey)?.branch
      : undefined);

  const loadMore = useCallback(async () => {
    if (!selected || !sessionsApi || (selected.source === "managed" && !selected.contentSessionKey)) return;
    const cursor = state.readerPages.at(-1)?.nextCursor;
    if (!cursor) return;
    const requestSequence = requestSequenceRef.current + 1;
    requestSequenceRef.current = requestSequence;
    setReaderPageError(null);
    try {
      const page = await sessionsApi.readTranscriptPage({
        sessionKey: selected.contentSessionKey ?? selected.sessionKey,
        cursor,
        ...(state.readerMode === "raw" ? { mode: "raw" as const } : {}),
      });
      if (requestSequenceRef.current !== requestSequence) return;
      onStateChange((current) => appendTranscriptPage(current, page));
      setReaderStatus("ready");
    } catch {
      if (requestSequenceRef.current === requestSequence) {
        setReaderStatus("ready");
        setReaderPageError("The next transcript page could not be loaded.");
      }
    }
  }, [onStateChange, selected, sessionsApi, state.readerMode, state.readerPages]);

  const copyTranscript = async () => {
    const program = selected && rowsByKey.get(selected.sessionKey)?.program;
    if (!program) return false;
    const pages = [...state.readerPages];
    try {
      for (let cursor = pages.at(-1)?.nextCursor; cursor && sessionsApi; cursor = pages.at(-1)?.nextCursor) {
        pages.push(await sessionsApi.readTranscriptPage({
          sessionKey: selected.contentSessionKey ?? selected.sessionKey,
          cursor,
          ...(state.readerMode === "raw" ? { mode: "raw" as const } : {}),
        }));
      }
      await navigator.clipboard.writeText(transcriptText(pages.flatMap(page => page.blocks), program));
      return true;
    } catch {
      return false;
    }
  };

  return (
    <section
      className="sessions-surface"
      aria-label="History"
      onKeyDown={(event) => {
        if (undo?.marks && event.metaKey && !event.shiftKey && event.key === "z" && !(event.target instanceof HTMLInputElement)) {
          event.preventDefault();
          undoMove();
          return;
        }
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (picked.size > 0) setPicks(new Set());
        else onBackToWork();
      }}
    >
      <SessionsNavigator
        sidebarControls={sidebarControls}
        onBack={onBackToWork}
        day={dayHistory && (
          <div className="history-day">
            <strong>{dayLabel(dayHistory.day)}</strong>
            <span>{dayHistory.note}</span>
            <button onClick={onAllHistory}>All History</button>
          </div>
        )}
        activeSessionKey={activeSessionKey}
        externalSessionsError={externalSessionsError}
        loadingExternalSessions={loadingExternalSessions}
        navigatorRef={navigatorRef}
        projection={projection}
        projectCounts={projectProjection.projectCounts}
        searchRef={searchRef}
        showControls={loadingExternalSessions || projection.placeCounts.recent + projection.placeCounts.archived > 0 || hasActiveFilters}
        state={state}
        rowsByKey={rowsByKey}
        now={now}
        workspaces={workspaces}
        onActiveSessionKeyChange={setActiveSessionKey}
        onRefreshExternalSessions={onRefreshExternalSessions}
        onSelectSession={(summary) => {
          lastPickRef.current = summary.sessionKey;
          void selectSession(summary);
        }}
        picked={picked}
        onPick={pick}
        onPickOne={pickOne}
        onSelectProject={(selectedProjectId) => {
          patchState({
            selectedProjectId,
            pageIndex: 0,
            navigatorScrollTop: 0,
          });
        }}
        onFocusTargetChange={(focusTarget) => patchState({ focusTarget })}
        onStatePatch={patchState}
      />
      {pickedItems.length > 0 ? (
        <SelectedSessions
          rows={pickedItems.map((item) => rowsByKey.get(item.sessionKey)!)}
          archived={archived}
          onMove={() => move(pickedItems)}
          onDiscard={() => void discard(pickedItems)}
          onCancel={() => setPicks(new Set())}
        />
      ) : <SessionsReader
        archiveAction={selected && !dayHistory && selected.lifecycle !== "live"
          ? { label: archived ? "Move back" : "Archive", run: () => move([selected]) }
          : null}
        pages={state.readerPages}
        primaryAction={primaryActionRequest?.action ?? null}
        savedActionFeedback={selectedSavedActionEvent
          ? {
              detail: selectedSavedActionEvent.detail,
              title: selectedSavedActionEvent.title,
              warning: selectedSavedActionEvent.kind === "error" || selectedSavedActionEvent.kind === "warning",
            }
          : null}
        savedActions={selectedSavedActions}
        recoveryReview={
          selectedRecoveryArmed && selectedManagedSession && selectedRecoverySafety && !selectedRecoverySafety.safe
            ? {
                command: [selectedManagedSession.command, ...(selectedManagedSession.args ?? [])]
                  .filter(Boolean)
                  .join(" "),
                cwd: selectedManagedSession.cwd,
                reason: selectedRecoverySafety.reason,
              }
            : null
        }
        readerRef={readerRef}
        row={selected ? rowsByKey.get(selected.sessionKey) : undefined}
        branch={branch}
        emptyState={emptyState}
        status={readerStatus}
        pageError={readerPageError}
        readerMode={state.readerMode}
        canReadRaw={Boolean(selected && (selected.source !== "managed" || selected.contentSessionKey))}
        onLoadMore={() => void loadMore()}
        onCopyTranscript={copyTranscript}
        onRetryTranscript={() => {
          if (selected) void selectSession(selected);
        }}
        onBeside={primaryActionRequest && besideIds && selectedRecoverySafety?.safe !== false
          && !besideIds.includes(primaryActionRequest.target?.sessionId ?? "")
          && ["recover", "reveal", "resume-external"].includes(primaryActionRequest.action.kind)
          ? () => onPrimaryAction?.(primaryActionRequest, true) : undefined}
        onPrimaryAction={() => {
          if (primaryActionRequest) onPrimaryAction?.(primaryActionRequest);
        }}
        onReaderModeChange={(readerMode) => {
          if (selected) void selectSession(selected, readerMode);
        }}
        onScrollTopChange={(readerScrollTop) => patchState({ readerScrollTop })}
        onFocus={() => patchState({ focusTarget: "reader" })}
      />}
      {undo && (
        <div className="history-undo" role="status">
          <span>{undo.text}</span>
          {undo.marks && <button type="button" onClick={undoMove}>Undo <kbd>⌘Z</kbd></button>}
        </div>
      )}
    </section>
  );
}

function managedTargetForSummary(
  summary: SessionSummary,
  sessions: SessionTile[],
): { workspaceId: string; sessionId: string } | null {
  if (summary.source !== "managed" || !summary.sessionKey.startsWith("managed:")) return null;
  const sessionId = summary.sessionKey.slice("managed:".length);
  const session = sessions.find((item) => item.id === sessionId);
  return session ? { workspaceId: session.workspaceId, sessionId: session.id } : null;
}

async function readManagedTranscript(
  session: SessionTile | null,
  terminalApi: Pick<TerminalApi, "snapshot"> | null,
): Promise<string | null> {
  if (!session) return null;
  if (session.runtimeStatus === "restored") return session.initialBuffer ?? null;
  if (session.runtimeId && terminalApi) {
    return (await terminalApi.snapshot({ id: session.runtimeId }))?.buffer ?? session.initialBuffer ?? null;
  }
  return session.initialBuffer ?? null;
}

function terminalTranscriptPage(
  sessionKey: string,
  rawText: string,
  session: SessionTile | null,
): TranscriptPage {
  // Terminal manager bounds live and persisted snapshots below this reader's text ceiling,
  // so reading the whole output first cannot create an unbounded renderer copy or split a sequence.
  const bounded = tailUtf8(terminalOutputLines(rawText).join("\n"), TRANSCRIPT_TEXT_LIMIT);
  const lines = bounded.text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const boundedLines = lines.slice(-120);
  const blocks: TranscriptBlock[] = boundedLines.map((text, index) => ({
    id: `${sessionKey}:terminal:${index}`,
    kind: "terminal",
    text,
  }));
  return {
    sessionKey,
    blocks,
    nextCursor: null,
    revision: `managed:${session?.runtimeId ?? session?.id ?? sessionKey}:${session?.lastOutputAt ?? session?.lastActivityAt ?? 0}`,
    partial: lines.length > boundedLines.length || bounded.truncated,
  };
}

function tailUtf8(value: string, byteLimit: number): { text: string; truncated: boolean } {
  const encoded = new TextEncoder().encode(value);
  if (encoded.byteLength <= byteLimit) return { text: value, truncated: false };
  let start = encoded.byteLength - byteLimit;
  while (start < encoded.byteLength && (encoded[start]! & 0xc0) === 0x80) start += 1;
  return {
    text: new TextDecoder().decode(encoded.subarray(start)),
    truncated: true,
  };
}

