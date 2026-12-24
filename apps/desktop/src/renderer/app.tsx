import { ListFilter, Pencil, Search, X } from "lucide-react";
import { type CSSProperties, useMemo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  getDesktopAlfredApi,
  getDesktopLayoutApi,
  getDesktopSessionsApi,
  getDesktopAnalyticsApi,
  getDesktopStateApi,
  getDesktopTerminalApi,
  getDesktopWorkspaceApi,
} from "./desktop-api";
import { CommandPalette } from "./components/CommandPalette";
import { ControlCue, visibleControl, type Cue } from "./components/ControlCue";
import { GuideDialog } from "./components/GuideDialog";
import { ContextColumn } from "./components/ContextColumn";
import { PagePanel } from "./components/PagePanel";
import { closeTab, filePathOf, hidePanel, movePanelTab, openTab, pagePanelView, panelKey, showPanel, tabKey, updatePanelPaths, type PagePanelState, type PanelFile, type PanelTab } from "./page-panel-state";
import { useContextDrop } from "./context-drag";
import { droppedPathsText } from "./dropped-paths";
import { sessionTileKind, tileKindMeta } from "./tile-kind";
import { sessionFolder } from "./workspace-path-matching";
import { NeedsYouPopover } from "./components/NeedsYouPopover";
import { NewSessionComposer, type NewSessionKind } from "./components/NewSessionComposer";
import { LayoutMenu } from "./components/LayoutMenu";
import { ProjectNavigator, railOrder, type ProjectNavigatorWorkspace } from "./components/ProjectNavigator";
import { ColumnResizeHandle } from "./components/ColumnResizeHandle";
import { SessionsSurface } from "./components/SessionsSurface";
import { AnalyticsPage, initialAnalyticsView, type DayHistory } from "./components/AnalyticsPage";
import { TerminalDesk, type TerminalStartAttempt } from "./components/TerminalDesk";
import { PlanLine } from "./components/PlanLine";
import { ShowSidebarButton, WorkbenchHeader, type PrimarySurface } from "./components/WorkbenchHeader";
import { WorkspaceActionsMenu } from "./components/WorkspaceActionsMenu";
import { WorkspacePreviewPanel, type PreviewPointNote } from "./components/WorkspacePreviewPanel";
import { isRecentSession, useArchiveMarks } from "./session-archive";
import { PreferencesContext, usePreferenceStore, actions, shortcutLabel } from "./preferences";
import { SettingsPage } from "./components/SettingsPage";
import {
  isDetailsOpen,
  NARROW_WINDOW_QUERY,
  THREE_COLUMN_QUERY,
  withDetailsOpen,
  withNarrowWindow,
  withoutWorkspace,
} from "./details-column";
import {
  blockingAttentionCountByWorkspace,
  needsYouItems,
  buildAttentionProjection,
  type AttentionProjection,
} from "./attention-projection";
import {
  canRequestPlan,
  errored,
  idle,
  thinking,
  type AlfredStatus,
  type SquadPlan,
} from "./alfred-state";
import {
  addAgentSession,
  addManualSession,
  addStagedSessions,
  appendSessionActivity,
  attachRuntimeSession,
  approveStaged,
  canRelaunchRestoredSession,
  closeSession,
  createInitialSessions,
  generatedTitleForDetectedAgent,
  hydrateStagedPlanSessions,
  hydrateLiveTerminalSessions,
  hydratePersistedTerminalSessions,
  markSessionExited,
  markSessionStartFailed,
  markSessionUnavailable,
  isLaunchBlocked,
  recordSessionOutputActivity,
  rejectStaged,
  relaunchRestoredSession,
  renameSession,
  restartSession,
  sessionInstanceKey,
  terminalEventMatchesSession,
  titleForForegroundCommand,
  type SessionActivityEvent,
  type SessionTile,
} from "./session-state";
import { isAgentSession, nextApprovalRevealAt, sessionState } from "./session-status";
import { useSessionNotices } from "./use-session-notices";
import { createInitialSessionsViewState } from "./sessions-view-state";
import {
  recordPreviewUrlsFromText,
  removePreviewSessionCandidates,
  type PreviewUrlCandidate,
} from "./preview-state";
import { shortenPath } from "./path-display";
import { sessionRelaunchSafety } from "./relaunch-safety";
import { buildSessionsProjection, type SessionsPrimaryActionRequest } from "./sessions-projection";
import { deckAgentSessions, drawerSessions, isAsleepOrEnded, isFreeChatScope, isShellSession, isSplitCandidate, isWorkSession, startsInDrawer } from "./session-scope";
import { MAX_PANES, type PaneLayout } from "../shared/pane-layout";
import { addPane, keepsPane, placePane, recoverLayout, resolveVisitReturn, retainPanes, selectPane, singlePane, togglePin, type VisitOrigin } from "./pane-layout";
import type { AgentStartScreen } from "./agent-start-screen";
import type { CodingAgentKind } from "../shared/agent-command";
import { sessionExitSentence } from "../shared/activity-presentation";
import { normalizeSessionTitle } from "../shared/session-title";
import { shortLabelForWorkspace } from "../shared/workspace-label";
import type { DesktopPrivacySettings, DesktopSaveStatus, DesktopUpdate } from "../shared/desktop-state-ipc";
import type {
  AlfredPlanResponse,
  AlfredRuntimeStatus,
  AlfredStagedSessionPatch,
  AlfredStagedPlanSnapshot,
  AlfredStagedSession,
  AlfredWorkspaceContext,
} from "../shared/alfred-ipc";
import type {
  TerminalCreateResult,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalForgetResult,
  TerminalSessionSnapshot,
} from "../shared/terminal-ipc";
import {
  clampDrawerHeight,
  clampPageWidth,
  clampRailWidth,
  DEFAULT_DRAWER_HEIGHT,
  DEFAULT_RAIL_WIDTH,
  MAX_PAGE_WIDTH,
  MAX_RAIL_WIDTH,
  MIN_PAGE_WIDTH,
  type DispatchTargetSnapshot,
  type WorkspaceLayoutsSnapshot,
  type WorkspaceViewState,
} from "../shared/layout-ipc";
import { VIEWABLE_FILE_PATH, type ContextMenuItem, type WorkspaceMissionBrief, type WorkspaceSnapshot, type WorkspaceStateSnapshot } from "../shared/workspace-ipc";
import {
  SESSIONS_PAGE_SIZE,
  SUMMARY_CACHE_COUNT_LIMIT,
  type ExternalSessionSummary,
  type SessionSummary,
} from "../shared/sessions-ipc";
import "@xterm/xterm/css/xterm.css";

type Workspace = ProjectNavigatorWorkspace;
type WorkspaceHydrationStatus =
  | { status: "loading" }
  | { status: "ready" }
  | { status: "failed"; message: string };

type ShellActionResult = {
  ok: boolean;
  error?: string;
};

const ACCESSIBLE_DISMISSAL_OWNER_SELECTOR =
  'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"]';

const NEW_SCRATCH = { id: ":new-scratch", label: "Scratch project" };
const DEFAULT_WORKSPACE_ID = "A";
const DEFAULT_WORKSPACE: Workspace = { id: DEFAULT_WORKSPACE_ID, label: "Alfred", shortLabel: "A" };
const DEFAULT_WORKSPACES: Workspace[] = [DEFAULT_WORKSPACE];
const DEFAULT_PRIVACY_SETTINGS: DesktopPrivacySettings = {
  terminalScrollbackRetention: "redactedTail",
};

export function App() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>(DEFAULT_WORKSPACES);
  const [closedWorkspaces, setClosedWorkspaces] = useState<WorkspaceSnapshot[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>(DEFAULT_WORKSPACE_ID);
  const [terminalSessions, setTerminalSessions] = useState<SessionTile[]>([]);
  const [sessionStatusAnnouncement, setSessionStatusAnnouncement] = useState<string>("");
  const [selectedSessionIdsByWorkspace, setSelectedSessionIdsByWorkspace] = useState<Record<string, string>>({});
  const [layout, setLayout] = useState<PaneLayout | null>(null);
  const [layoutDrawer, setLayoutDrawer] = useState(false);
  // The last session that took over a pane, and the one it took it from.
  const [replaced, setReplaced] = useState<{ id: string; by: string } | null>(null);
  const startBeside = useRef<PaneLayout | null>(null);
  const [visit, setVisit] = useState<{ targetId: string; origin: VisitOrigin } | null>(null);
  const [lastTerminalId, setLastTerminalId] = useState<string | null>(null);
  const [reviewedDraftId, setReviewedDraftId] = useState<string | null>(null);
  const layoutTriggerRef = useRef<HTMLButtonElement>(null);
  const [alfredStatus, setAlfredStatus] = useState<AlfredStatus>(idle());
  const [shellActionError, setShellActionError] = useState<string | { message: string; text: string } | null>(null);
  const [pendingPlans, setPendingPlans] = useState<Record<string, SquadPlan>>({});
  const [commandPaletteOpen, setCommandPaletteOpen] = useState<boolean>(false);
  const [commandQuery, setCommandQuery] = useState<string>("");
  const [privacySettings, setPrivacySettings] = useState<DesktopPrivacySettings>(DEFAULT_PRIVACY_SETTINGS);
  const [desktopSaveStatus, setDesktopSaveStatus] = useState<DesktopSaveStatus>({ status: "saved" });
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdate | null>(null);
  const [laterUpdateSha, setLaterUpdateSha] = useState<string | null>(null);
  // The release a "Restart when idle" waits to load, and a count bumped when Alfred was not quiet yet, to wait again.
  const [restartWhenIdleSha, setRestartWhenIdleSha] = useState<string | null>(null);
  const [restartAttempt, setRestartAttempt] = useState(0);
  const [restartBlockedBy, setRestartBlockedBy] = useState<string[]>([]);
  const [activeSurface, setActiveSurface] = useState<PrimarySurface>("work");
  const [sessionsViewState, setSessionsViewState] = useState(createInitialSessionsViewState);
  const [analyticsView, setAnalyticsView] = useState(initialAnalyticsView);
  const [dayHistory, setDayHistory] = useState<DayHistory | null>(null);
  const [dayView, setDayView] = useState(createInitialSessionsViewState);
  if (dayHistory && activeSurface !== "sessions") setDayHistory(null);
  const [workspaceHydrationStatus, setWorkspaceHydrationStatus] = useState<WorkspaceHydrationStatus>({
    status: "loading",
  });
  const [workspaceHydrationRetryIndex, setWorkspaceHydrationRetryIndex] = useState<number>(0);
  // Until the saved sessions are in, a new session could take one of their ids, and loading them would replace it.
  const workspacesReady = workspaceHydrationStatus.status === "ready";
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [cue, setCue] = useState<(Cue & { hideSidebar: boolean }) | null>(null);
  const { store, toolsTabs, setToolsTabs, detailsColumn, setDetailsColumn } = usePreferenceStore();
  const [archiveMarks, setArchiveMarks] = useArchiveMarks();
  const { prefs, update } = store;
  const { keys } = prefs;
  const restoreAtLaunch = useRef(prefs.restore);
  const pinnedProjects = useMemo(() => new Set(prefs.projects), [prefs.projects]);
  const [railWidth, setRailWidth] = useState(DEFAULT_RAIL_WIDTH);
  // null until the user drags the panel: then it sizes itself in styles.css.
  const [pageWidth, setPageWidth] = useState<number | null>(null);
  const [drawerHeight, setDrawerHeight] = useState(DEFAULT_DRAWER_HEIGHT);
  // Per project for this run: the drawer shown or hidden by you (else shown when it has shells) and its selected shell.
  const [drawerOpenByWorkspace, setDrawerOpenByWorkspace] = useState<Record<string, boolean>>({});
  const [drawerSessionIdsByWorkspace, setDrawerSessionIdsByWorkspace] = useState<Record<string, string>>({});
  const [drawerFocusRequestKey, setDrawerFocusRequestKey] = useState(0);
  const [externalSessions, setExternalSessions] = useState<ExternalSessionSummary[]>([]);
  const [externalSessionsError, setExternalSessionsError] = useState<string | null>(null);
  const [externalSessionsLoading, setExternalSessionsLoading] = useState<boolean>(false);
  const externalSessionsRequestGenerationRef = useRef(0);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState<boolean>(false);
  // The project or session whose sidebar row holds the name field.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [needsYouOpen, setNeedsYouOpen] = useState(false);
  const [sessionMetaSlot, setSessionMetaSlot] = useState<HTMLDivElement | null>(null);
  const [terminalFocusRequestKey, setTerminalFocusRequestKey] = useState(0);
  const [armedRecoverySessionIds, setArmedRecoverySessionIds] = useState<Set<string>>(() => new Set());
  const [runtimeStatus, setRuntimeStatus] = useState<AlfredRuntimeStatus | null>(null);
  const [previewCandidates, setPreviewCandidates] = useState<PreviewUrlCandidate[]>([]);
  const [selectedPreviewUrlsByWorkspace, setSelectedPreviewUrlsByWorkspace] = useState<Record<string, string>>({});
  // What Preview shows while it is open, by pane or project: a newer address in the terminal does not replace the page.
  const [shownPreviewUrls, setShownPreviewUrls] = useState<Record<string, string | undefined>>({});
  const [previewRefreshKeysByWorkspace, setPreviewRefreshKeysByWorkspace] = useState<Record<string, number>>({});
  const [previewDockOpenByWorkspace, setPreviewDockOpenByWorkspace] = useState<Record<string, boolean>>({});
  const [previewBehindByWorkspace, setPreviewBehindByWorkspace] = useState<Record<string, boolean>>({});
  const [toolsOverByWorkspace, setToolsOverByWorkspace] = useState<Record<string, boolean>>({});
  const [filterFocusKey, setFilterFocusKey] = useState(0);
  const [threeColumns, setThreeColumns] = useState(() => window.matchMedia(THREE_COLUMN_QUERY).matches);
  const [pointNotes, setPointNotes] = useState<Record<string, PreviewPointNote>>({});
  const [fileReads, setFileReads] = useState(0);
  // The tab just opened from Tools, until its content has the keyboard.
  const [focusFile, setFocusFile] = useState<string | null>(null);
  const [comparison, setComparison] = useState<{ key: string; reference?: string } | null>(null);
  const [besidePicker, setBesidePicker] = useState<string | null>(null);
  const [pagePanelStates, setPagePanelStates] = useState<Record<string, PagePanelState>>({});
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [newSessionDraftsByWorkspace, setNewSessionDraftsByWorkspace] = useState<Record<string, string>>({});
  const commandPaletteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const newSessionRestRef = useRef<HTMLButtonElement | null>(null);
  const [planGoals, setPlanGoals] = useState<Record<string, string>>({});
  const [planning, setPlanning] = useState(false);
  const defaultKind = prefs.program === "last" ? prefs.last : prefs.program;
  const [newSessionKind, setNewSessionKind] = useState<Exclude<NewSessionKind, "plan">>(defaultKind);
  const [newSessionProjectId, setNewSessionProjectId] = useState(DEFAULT_WORKSPACE_ID);
  // "New worker" on a rail row: the session the new one is started under.
  const [newSessionParentId, setNewSessionParentId] = useState<string | null>(null);
  const [newSessionOpening, setNewSessionOpening] = useState(0);
  const newSessionGenerationRef = useRef(0);
  const composerProjectId = newSessionOpen ? newSessionProjectId : activeWorkspaceId;
  const [claudeTrustByProject, setClaudeTrustByProject] = useState<Record<string, boolean>>({});
  const closeNewSession = useCallback(() => {
    newSessionGenerationRef.current += 1;
    setNewSessionOpen(false);
    startBeside.current = null;
  }, []);
  const openNewSession = useCallback((kind?: NewSessionKind) => {
    if (!workspacesReady) return;
    newSessionGenerationRef.current += 1;
    startBeside.current = null;
    setNewSessionOpening(newSessionGenerationRef.current);
    setPlanning(kind === "plan");
    if (kind && kind !== "plan") setNewSessionKind(kind);
    else if (!kind && prefs.program !== "last") setNewSessionKind(prefs.program);
    setNewSessionProjectId(activeWorkspaceId);
    setNewSessionParentId(null);
    setNewSessionOpen(true);
    setNeedsYouOpen(false);
    setActiveSurface("work");
  }, [activeWorkspaceId, workspacesReady, prefs.program]);
  const showNewSession = useCallback(() => {
    if (!newSessionOpen || activeSurface !== "work" || planning || newSessionParentId) openNewSession();
    else document.querySelector<HTMLElement>(".new-session-composer textarea, .new-session-composer input:checked")?.focus();
  }, [activeSurface, newSessionOpen, openNewSession, planning, newSessionParentId]);
  const openNewWorker = useCallback((parentSessionId: string) => {
    const parent = terminalSessions.find(session => session.id === parentSessionId);
    if (!parent) return;
    openNewSession(newSessionKind === "terminal" ? "codex" : newSessionKind);
    setNewSessionProjectId(parent.workspaceId);
    setNewSessionParentId(parentSessionId);
  }, [openNewSession, newSessionKind, terminalSessions]);
  const needsYouTriggerRef = useRef<HTMLButtonElement | null>(null);
  const contextReturnFocusRef = useRef<HTMLElement | null>(null);
  const workReturnFocusRef = useRef<HTMLElement | null>(null);
  const workReturnFocusLabelRef = useRef<string | null>(null);
  const restoreWorkFocusPendingRef = useRef(false);
  const contextFocusRequestKeyRef = useRef(0);
  const closingSessionIdsRef = useRef(new Map<string, { instanceKey: string; attempt?: TerminalStartAttempt }>());
  // Every id a session had in this run. A new session never takes one, so it cannot inherit a closed session's saved
  // screen; after a restart, the sessions Alfred keeps come back with theirs.
  const seenSessionIdsRef = useRef(new Set<string>());
  const startingSessionIdsRef = useRef(new Map<string, { attempt: TerminalStartAttempt; cancelled: boolean }>());
  const resumingExternalSessionKeysRef = useRef<Set<string>>(new Set());
  const externalResumeReservationsRef = useRef<Map<string, { beside: boolean }>>(new Map());
  const terminalSessionsRef = useRef<SessionTile[]>([]);
  const pendingPlansRef = useRef<Record<string, SquadPlan>>({});
  const announcedSessionStatusesRef = useRef<Map<string, string>>(new Map());
  const sessionStatusAnnouncementsReadyRef = useRef<boolean>(false);
  const workspaceStateHydratedRef = useRef<boolean>(false);
  const workspaceStatePersistenceSkipRef = useRef<WorkspaceStateSnapshot | null>(null);
  const shortcutModifier = navigator.platform.includes("Mac") ? "Cmd" : "Ctrl";
  const activeWorkspace = workspaces.find((workspace) => workspace.id === activeWorkspaceId) ?? DEFAULT_WORKSPACE;
  const workSessions = terminalSessions.filter(isWorkSession);
  const activeSessions = terminalSessions.filter((session) => session.workspaceId === activeWorkspace.id);
  const activeWorkSessions = workSessions.filter((session) => session.workspaceId === activeWorkspace.id);
  const activeDrafts = activeWorkSessions.filter((session) => session.stage === "staged");
  const now = useSessionClock(terminalSessions);
  const activeSavedSessions = activeSessions.filter((session) => !isWorkSession(session)
    && isRecentSession(session, archiveMarks, store.prefs.autoArchive, now));
  const activeSavedSessionCount = buildSessionsProjection({
    sessions: activeSavedSessions,
    workspaces,
    externalSessions: [],
  }).total;
  const activeWorkSessionsById = new Map(activeWorkSessions.map((session) => [session.id, session]));
  const activeSelectedSessionId = selectedSessionIdsByWorkspace[activeWorkspace.id] ?? null;
  const currentLayout = layout && retainPanes(layout, id => terminalSessions.some(s =>
    s.id === id && keepsPane(s)));
  if (layout !== currentLayout) {
    setLayout(currentLayout);
    const survivor = terminalSessions.find(s => s.id === currentLayout?.focus);
    if (survivor && !visit && layout?.focus !== survivor.id) {
      setActiveWorkspaceId(survivor.workspaceId);
      setSelectedSessionIdsByWorkspace({ ...selectedSessionIdsByWorkspace, [survivor.workspaceId]: survivor.id });
      setTerminalFocusRequestKey(terminalFocusRequestKey + 1);
    }
  }
  const paneFocus = terminalSessions.find(s => s.id === currentLayout?.focus);
  const visitor = visit && terminalSessions.find(s => s.id === visit.targetId);
  const visibleLayout = visitor ? singlePane(visitor.id) : paneFocus?.workspaceId === activeWorkspace.id ? currentLayout : null;
  const split = visibleLayout?.ids.map(id => terminalSessions.find(s => s.id === id)!) ?? null;
  const focusedPane = visitor ?? (visibleLayout ? paneFocus : undefined);
  useEffect(() => {
    if (workspacesReady) void getDesktopLayoutApi()?.setPaneLayout?.(currentLayout);
  }, [workspacesReady, currentLayout]);
  const activePreviewCandidates = previewCandidates.flatMap((candidate) => {
    if (focusedPane && candidate.sessionId !== focusedPane.id) return [];
    const source = candidate.workspaceId === activeWorkspace.id ? activeWorkSessionsById.get(candidate.sessionId) : undefined;
    // Named as the session is now: a shell takes its program's name after that program has printed its address.
    return source ? [{ ...candidate, sessionTitle: source.title }] : [];
  });
  const previewScope = focusedPane?.id ?? activeWorkspace.id;
  const activeSelectedPreviewUrl =
    activePreviewCandidates.find((candidate) => candidate.url === selectedPreviewUrlsByWorkspace[activeWorkspace.id])
      ?.url ??
    activePreviewCandidates.find((candidate) => candidate.url === shownPreviewUrls[previewScope])?.url ??
    activePreviewCandidates[0]?.url ??
    null;
  const activePreviewRefreshKey = previewRefreshKeysByWorkspace[activeWorkspace.id] ?? 0;
  const previewVisible = activePreviewCandidates.length > 0;
  const activePreviewDockOpen = previewVisible && (previewDockOpenByWorkspace[activeWorkspace.id] ?? false);
  const newSessionParent = newSessionParentId === null || !newSessionOpen ? null : terminalSessions.find((session) => session.id === newSessionParentId) ?? null;
  const activeDeckAgents = deckAgentSessions(terminalSessions, activeWorkspace.id);
  const activeDrawerShells = drawerSessions(terminalSessions, activeWorkspace.id).filter(s => !visibleLayout?.ids.includes(s.id));
  const activeDrawerOpen = !visit && (split ? layoutDrawer : drawerOpenByWorkspace[activeWorkspace.id] ?? activeDrawerShells.length > 0);
  const activeDrawerShell =
    activeDrawerShells.find((session) => session.id === drawerSessionIdsByWorkspace[activeWorkspace.id]) ?? activeDrawerShells[0] ?? null;
  const activeFocusSessionId = focusedPane?.id ?? activeSelectedSessionId;
  const activeFocusableSessions = activeWorkSessions.filter((session) =>
    session === focusedPane || session.stage === "staged" || activeDeckAgents.includes(session),
  );
  const activeSelectedSession = focusedPane ??
    activeFocusableSessions.find((session) => session.id === activeFocusSessionId) ?? activeDeckAgents[0] ?? null;
  if (visit && visitor && visitor.workspaceId !== activeWorkspaceId) {
    // Another project was opened, so the view stays there.
    setVisit(null);
  } else if (visit) {
    const previous = resolveVisitReturn(terminalSessions, visit.origin);
    if (!previous || !visitor || isAsleepOrEnded(visitor)) {
      setVisit(null);
      if (previous) {
        setActiveWorkspaceId(previous.focus.workspaceId);
        setSelectedSessionIdsByWorkspace({ ...selectedSessionIdsByWorkspace, [previous.focus.workspaceId]: previous.focus.id });
        setTerminalFocusRequestKey(terminalFocusRequestKey + 1);
      }
    }
  }
  const visiting = (!!visit || (!!currentLayout && !visibleLayout)) && activeSurface === "work";
  // A draft has no pane, so Details shows the one under review until a terminal takes the keyboard.
  const reviewedDraft = activeWorkSessions.find((session) => session.id === reviewedDraftId && session.stage === "staged");
  const activeInspectedSession = reviewedDraft ?? activeSelectedSession;
  const lastVisibleTerminal = !split && activeDrawerOpen && lastTerminalId === activeDrawerShell?.id ? activeDrawerShell : undefined;
  const splitAnchor = [lastVisibleTerminal, activeSelectedSession, activeDrawerShell].find(session => session && isSplitCandidate(session));
  const canArrange = !visit && activeSurface === "work" && splitAnchor && isSplitCandidate(splitAnchor);
  const canSplit = canArrange && (split?.length ?? 0) < MAX_PANES;
  // Details holds the column the session stack had, so it starts open in a wide window; ⌘I hides it.
  const activeContextDrawerOpen = isDetailsOpen(detailsColumn, activeWorkspace.id);
  // Details describes the deck's focused session. History has its own reader and no side column, and a project with
  // nothing running has nothing to describe (v4 Fresh board), so the empty deck takes the whole width.
  // A page the inspected session's agent wrote takes Details' column while it is open. With no agent, a file opened
  // from the drawer's shell takes the deck's place above the drawer instead.
  const pageSession = activeSurface === "work" ? activeInspectedSession ?? activeDrawerShell : null;
  const pageKey = pageSession ? panelKey(pageSession) : "";
  const pageState = pagePanelStates[pageKey];
  const pageView = pageSession
    ? pagePanelView(pageSession.changedFiles, sessionFolder(pageSession), pageState)
    : { tabs: [], active: null };
  const activePage = pageView.active;
  const pageInColumn = activePage !== null && activeInspectedSession !== null;
  const canCompare = pageInColumn && previewVisible;
  const reference = comparison?.reference ? pageView.tabs.find(tab => tabKey(tab) === comparison.reference) : undefined;
  const comparisonOpen = comparison?.key === pageKey && pageInColumn
    && (comparison.reference ? !!reference && reference !== activePage : canCompare);
  if (comparison && !comparisonOpen) setComparison(null);
  const previewOpen = activePreviewDockOpen || (comparisonOpen && !reference);
  const shownPreviewUrl = previewOpen ? activeSelectedPreviewUrl ?? undefined : undefined;
  if (shownPreviewUrls[previewScope] !== shownPreviewUrl) setShownPreviewUrls({ ...shownPreviewUrls, [previewScope]: shownPreviewUrl });
  const comparing = comparisonOpen && !newSessionOpen;
  const toolsBeside = threeColumns && !comparing;
  // Preview and the files share one place and hide each other without closing; with the files gone Preview shows
  // again. With no session to sit beside, the place is the deck's.
  const previewInFront = activePreviewDockOpen && !(activePage !== null && previewBehindByWorkspace[activeWorkspace.id]);
  const previewInColumn = previewInFront && activeInspectedSession !== null;
  const columnOpen = pageInColumn || previewInColumn;
  // Without room for three columns Tools covers the panel or Preview, which stay as they were until it goes.
  const toolsOver = !toolsBeside && columnOpen && (toolsOverByWorkspace[activeWorkspace.id] ?? false);
  const detailsVisible = !comparing && (toolsBeside || !columnOpen || toolsOver) && activeContextDrawerOpen && activeSurface === "work" && activeInspectedSession !== null;
  const activeToolsTab = toolsTabs[activeWorkspace.id] ?? "files";
  const canPair = pageInColumn && !comparisonOpen;
  if (besidePicker && (besidePicker !== pageKey || !detailsVisible || activeToolsTab !== "files" || !canPair)) setBesidePicker(null);
  // The tree highlights the tab the panel shows, or showed before Tools took its place.
  const panelFile = activeInspectedSession
    ? pagePanelView(activeInspectedSession.changedFiles, sessionFolder(activeInspectedSession), { ...pageState, hidden: false }).active
    : null;
  // An empty deck shows the composer expanded but unfocused, unless Preview or a file fills it; elsewhere it opens only
  // on ⌘N or a click.
  // With nothing else to show, the deck rests on the composer.
  const composerRests = activeSurface === "work" && !split && activeDeckAgents.length === 0 && !activePreviewDockOpen && activePage === null;
  const composerExpanded = workspacesReady && (newSessionOpen || composerRests);
  const planAvailable = runtimeStatus?.openRouterConfigured === true;
  const deepSeekAvailable = runtimeStatus?.deepSeekConfigured === true;
  const geminiAvailable = runtimeStatus?.geminiInstalled === true;
  const cliUnavailable = (newSessionKind === "deepseek" && !deepSeekAvailable) || (newSessionKind === "gemini" && !geminiAvailable);
  const composerKind = newSessionOpen && planning && planAvailable ? "plan" : cliUnavailable ? "codex" : newSessionKind;
  const [drafts, setDrafts] = composerKind === "plan"
    ? [planGoals, setPlanGoals] as const
    : [newSessionDraftsByWorkspace, setNewSessionDraftsByWorkspace] as const;
  // Asked on every opening: you may have trusted the folder in Claude since.
  useEffect(() => {
    const workspaceApi = getDesktopWorkspaceApi();
    if (!composerExpanded || composerProjectId === NEW_SCRATCH.id || (composerKind !== "claude" && composerKind !== "deepseek") || !workspaceApi?.claudeTrustsProject) return;
    let current = true;
    void workspaceApi.claudeTrustsProject({ workspaceId: composerProjectId }).then(
      (trusted) => {
        if (current) setClaudeTrustByProject((known) => ({ ...known, [composerProjectId]: trusted }));
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [composerExpanded, newSessionOpening, composerKind, composerProjectId]);
  // A project closes once nothing runs in it; its asleep and ended sessions stay in History.
  const canCloseActiveWorkspace =
    activeWorkspace.id !== DEFAULT_WORKSPACE_ID && workspaces.length > 1 && activeSessions.every(isAsleepOrEnded);
  const unavailableWorkspaceIds = new Set(
    workspaces.filter((workspace) => workspace.rootStatus === "missing").map((workspace) => workspace.id),
  );
  // A restart waits for agents that work or wait for you, and for a New session draft; main adds what it knows of.
  const restartWaitsFor = [
    ...terminalSessions
      .filter((session) => isAgentSession(session) && ["working", "needs-you"].includes(sessionState(session, "ready", now).kind))
      .map((session) => session.title),
    ...([...Object.values(newSessionDraftsByWorkspace), ...Object.values(planGoals)].some((draft) => draft.trim()) ? ["your New session draft"] : []),
  ];
  // It stops running commands and the agents that cannot return to their own conversation; the banner names both.
  const restartStops = terminalSessions.filter((session) => isAgentSession(session)
    ? (session.runtimeStatus === "live" || session.runtimeStatus === "starting") && !session.resumeTarget
    : sessionState(session, "ready", now).kind === "running");
  const restartQuiet = restartWaitsFor.length === 0;
  const restartArmed = desktopUpdate !== null && restartWhenIdleSha === desktopUpdate.sha;
  const restartPending = restartArmed ? [...restartWaitsFor, ...(restartQuiet ? restartBlockedBy : [])] : [];
  useEffect(() => {
    if (!restartArmed || !restartQuiet) return;
    // Quiet has to hold before main is asked; main then checks the work only it can see, and the window asks again.
    const timer = setTimeout(() => {
      void getDesktopStateApi()?.applyUpdate("restart").then((result) => {
        setRestartBlockedBy(result?.waitingFor ?? []);
        if (result) setRestartAttempt((attempt) => attempt + 1);
      }, () => undefined);
    }, RESTART_QUIET_MS);
    return () => clearTimeout(timer);
  }, [restartArmed, restartQuiet, restartAttempt]);
  const attentionItems = buildAttentionProjection(workspaces, terminalSessions, now).filter((item) => {
    if (unavailableWorkspaceIds.has(item.workspaceId)) return false;
    // A closed project's sessions wait in History, not in Needs you.
    if (!workspaces.some((workspace) => workspace.id === item.workspaceId)) return false;
    const session = terminalSessions.find((candidate) => candidate.id === item.sessionId);
    return item.section !== "recovery"
      || session?.runtimeStatus !== "restored"
      || canRelaunchRestoredSession(session);
  });
  const needsYouAttention = needsYouItems(attentionItems);
  const needsYouCount = needsYouAttention.length;
  const activeNeedsYouIds = new Set(
    needsYouAttention.filter((item) => item.workspaceId === activeWorkspace.id).map((item) => item.sessionId),
  );
  const activePlan = pendingPlans[activeWorkspace.id];
  const activePlanName = activePlan && activeDrafts.some((draft) => activePlan.sessionIds.includes(draft.id))
    ? activePlan.name ?? activePlan.prompt
    : "Draft plan";
  const projectSessionIds = new Set(terminalSessions.filter((session) => !isFreeChatScope(session)).map((session) => session.id));
  const attentionCountsByWorkspace = blockingAttentionCountByWorkspace(
    attentionItems.filter((item) => projectSessionIds.has(item.sessionId)),
  );
  const reviewQueuePreview = attentionItems.find((item) => item.blocksAgent) ?? null;
  const composerBlockedReason =
    terminalSessions.some((session) => session.workspaceId === newSessionProjectId && session.stage === "staged")
      ? "Resolve the current Alfred plan before asking for another."
      : alfredStatus.kind === "thinking"
        ? "Alfred is preparing a plan. Please wait."
      : runtimeStatus && !runtimeStatus.openRouterConfigured
        ? "Set OPENROUTER_API_KEY in repo .env to use Alfred."
        : undefined;

  useLayoutEffect(() => {
    terminalSessionsRef.current = terminalSessions;
    for (const session of terminalSessions) seenSessionIdsRef.current.add(session.id);
  }, [terminalSessions]);

  useEffect(() => {
    const previousStatuses = announcedSessionStatusesRef.current;
    const nextStatuses = new Map<string, string>();
    let nextAnnouncement: string | null = null;

    for (const session of terminalSessions) {
      const status = sessionState(session, "ready", now).label;
      nextStatuses.set(session.id, status);
      const previousStatus = previousStatuses.get(session.id);
      if (previousStatus && previousStatus !== status) {
        nextAnnouncement = `${session.title} is now ${status}.`;
      }
    }

    announcedSessionStatusesRef.current = nextStatuses;

    if (!sessionStatusAnnouncementsReadyRef.current) {
      sessionStatusAnnouncementsReadyRef.current = true;
      return;
    }

    if (nextAnnouncement) {
      setSessionStatusAnnouncement(nextAnnouncement);
    }
  }, [now, terminalSessions]);

  useEffect(() => {
    const desktopStateApi = getDesktopStateApi();
    if (!desktopStateApi) return;
    let cancelled = false;

    void desktopStateApi.getPrivacySettings()
      .then((settings) => {
        if (!cancelled) setPrivacySettings(settings);
      })
      .catch(() => undefined);
    const unsubscribe = desktopStateApi.onSaveStatus((status) => {
      if (!cancelled) setDesktopSaveStatus(status);
    });
    void desktopStateApi.getUpdate()
      .then((update) => {
        if (!cancelled) setDesktopUpdate(update);
      })
      .catch(() => undefined);
    const unsubscribeUpdate = desktopStateApi.onUpdate((update) => {
      if (!cancelled) setDesktopUpdate(update);
    });

    return () => {
      cancelled = true;
      unsubscribe();
      unsubscribeUpdate();
    };
  }, []);

  // A shell shows in the drawer, on its tab and with the keyboard; the deck's focus and Preview stay as they are.
  const revealShell = useCallback((workspaceId: string, sessionId: string) => {
    setVisit(null);
    setLayoutDrawer(true);
    setNeedsYouOpen(false);
    setActiveSurface("work");
    setActiveWorkspaceId(workspaceId);
    setDrawerOpenByWorkspace((current) => ({ ...current, [workspaceId]: true }));
    setDrawerSessionIdsByWorkspace((current) => ({ ...current, [workspaceId]: sessionId }));
    setDrawerFocusRequestKey((key) => key + 1);
  }, []);

  const focusPane = useCallback((session: SessionTile) => {
    setActiveWorkspaceId(session.workspaceId);
    setSelectedSessionIdsByWorkspace(current => current[session.workspaceId] === session.id
      ? current : { ...current, [session.workspaceId]: session.id });
    setActiveSurface("work");
    setReviewedDraftId(null);
    setTerminalFocusRequestKey(key => key + 1);
  }, []);

  const applyLayout = useCallback((next: PaneLayout) => {
    const target = terminalSessionsRef.current.find(s => s.id === next.focus);
    if (!target) return;
    setVisit(null);
    setLayout(next);
    focusPane(target);
  }, [focusPane]);

  const visitSession = useCallback((target: SessionTile) => {
    const from = paneFocus ?? lastVisibleTerminal ?? activeSelectedSession ?? activeDrawerShell;
    if (from && from.id !== target.id && (from.runtimeId || currentLayout)) {
      const origin = visit?.origin ?? {
        focusedRuntime: from.runtimeId ?? "",
        layout: currentLayout,
        runtimes: new Map(terminalSessionsRef.current
          .filter(s => currentLayout ? currentLayout.ids.includes(s.id) : s.id === from.id)
          .map(s => [s.id, s.runtimeId])),
      };
      setVisit({ targetId: target.id, origin });
    } else if (!visit && !currentLayout && startsInDrawer(target)) {
      revealShell(target.workspaceId, target.id);
      return;
    }
    focusPane(target);
  }, [paneFocus, lastVisibleTerminal, activeSelectedSession, activeDrawerShell, currentLayout, visit, focusPane, revealShell]);

  const showSession = useCallback((session: SessionTile) => {
    if (!layout?.ids.includes(session.id) && isShellSession(session) && session.stage === "live" && !isAsleepOrEnded(session)) {
      // A pane of the shell's project keeps the split in view above its drawer.
      const pane = layout?.ids.map(id => terminalSessionsRef.current.find(s => s.id === id)).find(s => s?.workspaceId === session.workspaceId);
      if (layout && pane && paneFocus?.workspaceId !== session.workspaceId) setLayout({ ...layout, focus: pane.id });
      revealShell(session.workspaceId, session.id);
      return;
    }
    if (layout && (layout.ids.includes(session.id) || (session.stage === "live" && !isAsleepOrEnded(session)))) {
      const failed = terminalSessionsRef.current.filter(s => s.runtimeStatus === "error").map(s => s.id);
      const next = selectPane(layout, session.id, failed);
      if (next) {
        const gone = layout.ids.find(id => !next.ids.includes(id));
        if (gone) setReplaced({ id: gone, by: session.id });
        applyLayout(next);
      } else visitSession(session);
      return;
    }
    setVisit(null);
    if (startsInDrawer(session) && session.stage === "live" && !isAsleepOrEnded(session)) {
      setLayoutDrawer(false);
      applyLayout(singlePane(session.id));
      return;
    }
    setLayout(null);
    focusPane(session);
    void getDesktopLayoutApi()?.setWorkspaceViewState({
      workspaceId: session.workspaceId, viewState: { selectedSessionId: session.id },
    });
  }, [applyLayout, focusPane, layout, paneFocus, revealShell, visitSession]);

  const commitAddedSession = useCallback((nextSessions: SessionTile[]) => {
    const addedSession = nextSessions.at(-1);
    if (!addedSession || !workspacesReady) return;
    const layoutApi = getDesktopLayoutApi();

    terminalSessionsRef.current = nextSessions;
    setTerminalSessions(nextSessions);
    const beside = startBeside.current;
    startBeside.current = null;
    if (beside) {
      const next = addPane(beside, addedSession.id);
      if (next) {
        setLayoutDrawer(false);
        applyLayout(next);
        return;
      }
    }
    if (layout && !isShellSession(addedSession)) {
      showSession(addedSession);
      return;
    }
    if (isShellSession(addedSession)) {
      revealShell(addedSession.workspaceId, addedSession.id);
      return;
    }
    setVisit(null);
    setReviewedDraftId(null);
    setNeedsYouOpen(false);
    setActiveSurface("work");
    setActiveWorkspaceId(addedSession.workspaceId);
    setSelectedSessionIdsByWorkspace((current) => ({
      ...current,
      [addedSession.workspaceId]: addedSession.id,
    }));
    void layoutApi?.setWorkspaceViewState({
      workspaceId: addedSession.workspaceId,
      viewState: { selectedSessionId: addedSession.id },
    });
  }, [applyLayout, layout, revealShell, showSession, workspacesReady]);

  const handleAddAgentSession = useCallback((kind: CodingAgentKind | "deepseek", workspace: Workspace = activeWorkspace, prompt = "", parentSessionId?: string, worktree = false) => {
    if (workspace.rootStatus === "missing") return;
    commitAddedSession(
      addAgentSession(
        terminalSessionsRef.current,
        kind,
        workspace.rootPath ?? "",
        workspace.id,
        prompt,
        parentSessionId,
        seenSessionIdsRef.current,
        worktree,
      ),
    );
  }, [
    activeWorkspace,
    commitAddedSession,
  ]);

  // An orchestrator agent asked for a worker: it goes under its parent, and your focus, selection and project stay put.
  useEffect(() => {
    const terminalApi = getDesktopTerminalApi();
    if (!terminalApi?.onWorkerRequest) return;
    return terminalApi.onWorkerRequest((request) => {
      const parent = terminalSessionsRef.current.find((session) => session.id === request.parentClientId && session.stage === "live");
      const workspace = workspaces.find((candidate) => candidate.id === parent?.workspaceId);
      if (!parent || !workspace || workspace.rootStatus === "missing") {
        terminalApi.answerWorkerRequest({
          requestId: request.requestId,
          error: parent ? "The project folder is missing, so Alfred cannot start a worker there." : "Alfred no longer shows this session.",
        });
        return;
      }
      const added = addAgentSession(
        terminalSessionsRef.current,
        request.agent,
        workspace.rootPath ?? "",
        workspace.id,
        request.prompt,
        parent.id,
        seenSessionIdsRef.current,
      );
      const generated = added.at(-1)!;
      // The orchestrator's model and effort, as each CLI takes them; main has checked the values.
      const flags = request.agent === "claude"
        ? [...(request.model ? ["--model", request.model] : []), ...(request.effort ? ["--effort", request.effort] : [])]
        : [...(request.model ? ["-m", request.model] : []), ...(request.effort ? ["-c", `model_reasoning_effort="${request.effort}"`] : [])];
      const worker = {
        ...generated,
        args: [...flags, ...(generated.args ?? [])],
        title: normalizeSessionTitle(request.title ?? "") || generated.title,
      };
      const nextSessions = [...added.slice(0, -1), worker];
      terminalSessionsRef.current = nextSessions;
      setTerminalSessions(nextSessions);
      terminalApi.answerWorkerRequest({ requestId: request.requestId, clientId: worker.id, title: worker.title });
    });
  }, [workspaces]);

  // The rail names the active project's branch, and a checkout in any terminal changes it while Alfred runs.
  useEffect(() => {
    const workspaceApi = getDesktopWorkspaceApi();
    if (!workspaceApi || !workspacesReady) return;
    let cancelled = false;
    const refresh = () => {
      if (!document.hasFocus()) return;
      void workspaceApi.getWorkspaceState().then((state) => {
        if (cancelled) return;
        // The same answer says whether a project's folder went missing (or came back) since.
        const fresh = new Map(state.workspaces.map((workspace) => [workspace.id, workspace]));
        setWorkspaces((current) =>
          current.some((workspace) => {
            const latest = fresh.get(workspace.id);
            return latest !== undefined && (latest.gitBranch !== workspace.gitBranch || latest.rootStatus !== workspace.rootStatus);
          })
            ? current.map((workspace) => withFreshRoot(workspace, fresh.get(workspace.id)))
            : current);
      }, () => {});
    };
    // shortcut: asks git every 15 s while the window has focus; a .git/HEAD watcher in main would push instead.
    const timer = window.setInterval(refresh, 15_000);
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [workspacesReady]);

  const handleAddWorkspace = useCallback(async () => {
    const snapshot = createScratchWorkspaceState(workspaces, [
      ...closedWorkspaces.map((workspace) => workspace.id),
      ...terminalSessionsRef.current.map((session) => session.workspaceId),
    ]);
    const workspaceApi = getDesktopWorkspaceApi();

    const persisted = workspaceApi ? await workspaceApi.setWorkspaceState(snapshot) : snapshot;
    setWorkspaces(persisted.workspaces);
    setActiveWorkspaceId(persisted.activeWorkspaceId);
    return persisted.workspaces.find(item => item.id === snapshot.activeWorkspaceId);
  }, [closedWorkspaces, workspaces]);

  const handleBindWorkspaceFromFolder = useCallback(async () => {
    const workspaceApi = getDesktopWorkspaceApi();
    if (workspaceApi) {
      // A project whose folder is gone, or a sandbox without one, takes the folder you pick.
      if (activeWorkspace.rootStatus === "missing" || !activeWorkspace.rootPath) {
        const snapshot = await workspaceApi.bindFolderToWorkspace({ workspaceId: activeWorkspace.id });
        const workspace = snapshot.workspaces.find((item) => item.id === snapshot.activeWorkspaceId);
        setWorkspaces(snapshot.workspaces);
        setActiveWorkspaceId(snapshot.activeWorkspaceId);
        const rootPath = workspace?.rootPath;
        if (workspace && rootPath && workspace.rootStatus !== "missing") {
          setTerminalSessions((sessions) => {
            const workspaceSessions = sessions.filter((session) => session.workspaceId === workspace.id);
            if (workspaceSessions.length === 0) return addManualSession(sessions, rootPath, workspace.id, undefined, seenSessionIdsRef.current);

            return sessions.map((session) => {
              if (
                session.workspaceId !== workspace.id
                || session.stage !== "staged"
                || session.cwd !== activeWorkspace.rootPath
              ) return session;

              return { ...session, cwd: rootPath };
            });
          });
        }
        return;
      }

      return;
    }
  }, [activeWorkspace.id, activeWorkspace.rootPath, activeWorkspace.rootStatus]);

  // The rail's + and the palette's Add project: a folder you pick becomes a project; cancelling adds nothing.
  const handleAddProjectFromFolder = useCallback(async () => {
    const workspaceApi = getDesktopWorkspaceApi();
    if (!workspaceApi) return;
    const previousWorkspaceIds = new Set(workspaces.map((workspace) => workspace.id));
    const snapshot = await workspaceApi.createWorkspaceFromFolder();
    const workspace = snapshot.workspaces.find((item) => item.id === snapshot.activeWorkspaceId);

    setWorkspaces(snapshot.workspaces);
    setActiveWorkspaceId(snapshot.activeWorkspaceId);
    if (workspace && !previousWorkspaceIds.has(workspace.id)) {
      setTerminalSessions((sessions) => addManualSession(sessions, workspace.rootPath ?? "", workspace.id, undefined, seenSessionIdsRef.current));
    }
  }, [workspaces]);

  const handleCloseActiveWorkspace = useCallback(() => {
    if (!canCloseActiveWorkspace) return;

    const remainingWorkspaces = workspaces.filter((workspace) => workspace.id !== activeWorkspace.id);
    const nextActiveWorkspaceId =
      remainingWorkspaces.find((workspace) => workspace.id === DEFAULT_WORKSPACE_ID)?.id ??
      remainingWorkspaces[0]?.id ??
      DEFAULT_WORKSPACE_ID;
    const workspaceApi = getDesktopWorkspaceApi();
    const { rootStatus: _rootStatus, gitBranch: _gitBranch, ...closedRecord } = activeWorkspace;
    // Only a project that leaves sessions in History can be resumed, so only that one is kept.
    const nextClosedWorkspaces = [
      ...closedWorkspaces.filter((workspace) => workspace.id !== activeWorkspace.id),
      ...(activeSessions.length > 0 ? [closedRecord] : []),
    ];

    setWorkspaces(remainingWorkspaces);
    setClosedWorkspaces(nextClosedWorkspaces);
    setActiveWorkspaceId(nextActiveWorkspaceId);
    setSelectedSessionIdsByWorkspace((current) => omitWorkspaceRecord(current, activeWorkspace.id));
    setDetailsColumn((current) => withoutWorkspace(current, activeWorkspace.id));
    setNewSessionDraftsByWorkspace((current) => omitWorkspaceRecord(current, activeWorkspace.id));
    setPlanGoals((current) => omitWorkspaceRecord(current, activeWorkspace.id));
    setPointNotes((current) => omitWorkspaceRecord(current, activeWorkspace.id));
    setSelectedPreviewUrlsByWorkspace((current) => omitWorkspaceRecord(current, activeWorkspace.id));
    setPreviewRefreshKeysByWorkspace((current) => omitWorkspaceRecord(current, activeWorkspace.id));
    setPreviewDockOpenByWorkspace((current) => omitWorkspaceRecord(current, activeWorkspace.id));
    setPreviewCandidates((current) => current.filter((candidate) => candidate.workspaceId !== activeWorkspace.id));
    void workspaceApi?.setWorkspaceState({
      workspaces: remainingWorkspaces,
      activeWorkspaceId: nextActiveWorkspaceId,
      closedWorkspaces: nextClosedWorkspaces,
    });
  }, [activeSessions.length, activeWorkspace, canCloseActiveWorkspace, closedWorkspaces, setDetailsColumn, workspaces]);

  const persistActiveWorkspaceViewState = useCallback((patch: WorkspaceViewState = {}) => {
    void getDesktopLayoutApi()?.setWorkspaceViewState({
      workspaceId: activeWorkspace.id,
      viewState: {
        ...(activeSelectedSessionId === null ? {} : { selectedSessionId: activeSelectedSessionId }),
        ...patch,
      },
    });
  }, [activeSelectedSessionId, activeWorkspace.id]);

  const coverWithTools = useCallback((workspaceId: string, over: boolean) => {
    setToolsOverByWorkspace((current) => (Boolean(current[workspaceId]) === over ? current : { ...current, [workspaceId]: over }));
  }, []);

  const putPreviewBehind = useCallback((workspaceId: string, behind: boolean) => {
    setPreviewBehindByWorkspace((current) => (Boolean(current[workspaceId]) === behind ? current : { ...current, [workspaceId]: behind }));
  }, []);

  const closePreviewIn = useCallback((workspaceId: string) => {
    setPreviewDockOpenByWorkspace((current) => (current[workspaceId] ? { ...current, [workspaceId]: false } : current));
    void getDesktopLayoutApi()?.setWorkspaceViewState({ workspaceId, viewState: { previewDockOpen: false } });
  }, []);

  // Hiding the panel keeps its tabs and brings Details back; the header's Files button shows it again.
  const handleHidePagePanel = useCallback((key: string, focusDetails: boolean) => {
    setPagePanelStates((current) => ({ ...current, [key]: hidePanel(current[key]) }));
    contextReturnFocusRef.current = null;
    if (focusDetails) contextFocusRequestKeyRef.current += 1;
    else setTerminalFocusRequestKey((key) => key + 1);
    if (!threeColumns || focusDetails) setDetailsColumn((current) => withDetailsOpen(current, activeWorkspace.id, true));
  }, [activeWorkspace.id, setDetailsColumn, threeColumns]);

  // A page, an image or PDF a terminal links to, or code from Details opens as a tab beside the terminal.
  const handleOpenTab = useCallback((sessionId: string, tab: PanelTab) => {
    const session = terminalSessionsRef.current.find((item) => item.id === sessionId);
    if (!session) return;
    const key = panelKey(session);
    setPagePanelStates((current) => ({ ...current, [key]: openTab(current[key], session.changedFiles, tab) }));
    // A table's own state comes back as a tab too; picking a row is not opening the file.
    if (!tab.csv) setFileReads((count) => count + 1);
    if (comparison?.key !== key) putPreviewBehind(session.workspaceId, true);
    coverWithTools(session.workspaceId, false);
  }, [comparison, coverWithTools, putPreviewBehind]);

  const openTabBeside = (tab: PanelTab) => {
    if (!activePage || !pageSession || tabKey(tab) === tabKey(activePage)) return;
    setPagePanelStates(current => {
      const next = openTab(current[pageKey], pageSession.changedFiles, tab);
      return { ...current, [pageKey]: openTab(next, pageSession.changedFiles, activePage) };
    });
    coverWithTools(pageSession.workspaceId, false);
    setComparison({ key: pageKey, reference: tabKey(tab) });
  };

  const handleFilePathChange = (from: string, to: string | null) => {
    setPagePanelStates(current => {
      const updated = { ...current };
      for (const session of terminalSessions) {
        const key = panelKey(session);
        const next = updatePanelPaths(current[key], session.changedFiles, sessionFolder(session), from, to);
        if (next) updated[key] = next;
      }
      return updated;
    });
  };

  const handleOpenFile = useCallback((sessionId: string, file: PanelFile) => {
    handleOpenTab(sessionId, { ...file, view: "file" });
  }, [handleOpenTab]);

  const handleCloseTab = useCallback((sessionId: string, tab: PanelTab) => {
    const session = terminalSessionsRef.current.find((item) => item.id === sessionId);
    if (!session) return;
    const key = panelKey(session);
    const next = closeTab(pagePanelStates[key], session.changedFiles, sessionFolder(session), tab);
    setPagePanelStates((current) => ({ ...current, [key]: next }));
    if (next.hidden) handleHidePagePanel(key, false);
  }, [handleHidePagePanel, pagePanelStates]);

  // The header's Files button: shows the tabs in front of Preview, or hides them when they show.
  const handleToggleFiles = useCallback(() => {
    if (!pageSession) return;
    if (activePage && !previewInColumn && !toolsOver) {
      handleHidePagePanel(pageKey, false);
      return;
    }
    putPreviewBehind(activeWorkspace.id, true);
    coverWithTools(activeWorkspace.id, false);
    setPagePanelStates((current) => ({ ...current, [pageKey]: showPanel(current[pageKey]) }));
  }, [activePage, activeWorkspace.id, coverWithTools, handleHidePagePanel, pageKey, pageSession, previewInColumn, putPreviewBehind, toolsOver]);

  const returnToTerminal = useCallback(() => {
    if (comparing) {
      setComparison(null);
      coverWithTools(activeWorkspace.id, false);
    }
    if (activeInspectedSession) setTerminalFocusRequestKey((key) => key + 1);
    else setDrawerFocusRequestKey((key) => key + 1);
  }, [activeInspectedSession, activeWorkspace.id, comparing, coverWithTools]);

  const pasteContext = async (target: SessionTile, text: string, carried = false) => {
    const input = document.activeElement;
    const api = getDesktopTerminalApi();
    setShellActionError(null);
    const outcome = api && target.runtimeId && text ? await api.pasteContext({
      id: target.runtimeId,
      folder: sessionFolder(target),
      agentKind: target.detectedAgentKind ?? target.agentKind,
      text,
    }).catch(() => "unavailable") : "ended";
    if (outcome !== "pasted") {
      const reason = outcome === "waiting" ? "The terminal is waiting for an answer."
        : outcome === "unsafe" ? "The terminal can’t paste this text safely."
        : "The original terminal is no longer available.";
      setShellActionError({ message: `${target.title} · ${reason}`, text });
      return;
    }
    if (carried && target.id !== activeFocusSessionId) showPasteTarget(target);
    else if (carried || input === document.activeElement) returnToTerminal();
  };

  const handleToggleDrawer = useCallback(() => {
    if (visit) return;
    const open = !activeDrawerOpen;
    if (visibleLayout) setLayoutDrawer(open);
    else setDrawerOpenByWorkspace((current) => ({ ...current, [activeWorkspace.id]: open }));
    if (open) setDrawerFocusRequestKey((key) => key + 1);
    // Hiding the drawer that has the keyboard hands it back to the deck.
    else if (document.activeElement?.closest(".terminal-tile.in-drawer, .shell-drawer-head")) setTerminalFocusRequestKey((key) => key + 1);
  }, [activeDrawerOpen, activeWorkspace.id, visibleLayout, visit]);

  const handleSelectDrawerSession = useCallback((sessionId: string) => {
    setDrawerSessionIdsByWorkspace((current) => ({ ...current, [activeWorkspace.id]: sessionId }));
    setDrawerFocusRequestKey((key) => key + 1);
  }, [activeWorkspace.id]);

  const handleDrawerHeightChange = useCallback((height: number) => {
    setDrawerHeight(height);
    void getDesktopLayoutApi()?.setDrawerHeight(height);
  }, []);

  const focusCurrentView = useCallback(() => {
    if (comparing) document.querySelector<HTMLElement>(".page-panel-tab[aria-selected=true]")?.focus();
    else setTerminalFocusRequestKey((key) => key + 1);
  }, [comparing]);

  useLayoutEffect(() => {
    if (comparing) focusCurrentView();
  }, [comparing, focusCurrentView]);

  const handleToggleContextDrawer = useCallback(() => {
    // Without room for three columns ⌘I lays Tools over the panel or Preview and takes it off again.
    if (columnOpen && !toolsBeside) {
      coverWithTools(activeWorkspace.id, !toolsOver);
      if (toolsOver) {
        focusCurrentView();
        return;
      }
      contextReturnFocusRef.current = null;
      contextFocusRequestKeyRef.current += 1;
      setDetailsColumn((current) => withDetailsOpen(current, activeWorkspace.id, true));
      return;
    }
    const nextOpen = !activeContextDrawerOpen;
    if (nextOpen) {
      contextReturnFocusRef.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement : null;
      setNeedsYouOpen(false);
      contextFocusRequestKeyRef.current += 1;
    }
    if (!nextOpen) {
      // With nothing left to return to, the focused terminal takes the keyboard back.
      if (contextReturnFocusRef.current?.isConnected) contextReturnFocusRef.current.focus();
      else setTerminalFocusRequestKey((key) => key + 1);
    }
    setDetailsColumn((current) => withDetailsOpen(current, activeWorkspace.id, nextOpen));
  }, [activeContextDrawerOpen, activeWorkspace.id, columnOpen, coverWithTools, focusCurrentView, setDetailsColumn, toolsBeside, toolsOver]);

  // ⌘P: Tools on Files with its filter taking the keyboard, over the panel or Preview when they share the place.
  // Pressed again from the filter, it hands the place and the keyboard back.
  const handleFilterFiles = useCallback(() => {
    if (!activeInspectedSession) return;
    if (document.activeElement?.closest(".files-filter")) {
      coverWithTools(activeWorkspace.id, false);
      focusCurrentView();
      return;
    }
    setToolsTabs((current) => ({ ...current, [activeWorkspace.id]: "files" }));
    coverWithTools(activeWorkspace.id, true);
    setNeedsYouOpen(false);
    setDetailsColumn((current) => withDetailsOpen(current, activeWorkspace.id, true));
    setFilterFocusKey((key) => key + 1);
  }, [activeInspectedSession, activeWorkspace.id, coverWithTools, focusCurrentView, setDetailsColumn, setToolsTabs]);

  const handleOpenContextFromCommandPalette = useCallback(() => {
    setToolsTabs((current) => ({ ...current, [activeWorkspace.id]: "details" }));
    coverWithTools(activeWorkspace.id, true);
    setActiveSurface("work");
    contextReturnFocusRef.current = commandPaletteTriggerRef.current;
    setNeedsYouOpen(false);
    contextFocusRequestKeyRef.current += 1;
    setDetailsColumn((current) => withDetailsOpen(current, activeWorkspace.id, true));
  }, [activeWorkspace.id, coverWithTools, setDetailsColumn, setToolsTabs]);

  useEffect(() => {
    const wide = window.matchMedia(THREE_COLUMN_QUERY);
    const handleChange = () => setThreeColumns(wide.matches);
    wide.addEventListener("change", handleChange);
    return () => wide.removeEventListener("change", handleChange);
  }, []);

  useEffect(() => {
    const narrowWindow = window.matchMedia(NARROW_WINDOW_QUERY);
    const handleChange = () => {
      // Details turns inert as it hides, so the keyboard goes back to the focused terminal.
      if (narrowWindow.matches && document.activeElement?.closest(".context-column")) {
        setTerminalFocusRequestKey((key) => key + 1);
      }
      setDetailsColumn((current) => withNarrowWindow(current, narrowWindow.matches));
    };
    narrowWindow.addEventListener("change", handleChange);
    return () => narrowWindow.removeEventListener("change", handleChange);
  }, [setDetailsColumn]);

  const handleBeginRenameActiveWorkspace = useCallback(() => {
    setNeedsYouOpen(false);
    setActiveSurface("work");
    setWorkspaceMenuOpen(false);
    setSidebarHidden(false);
    setRenamingId(activeWorkspace.id);
  }, [activeWorkspace.id]);

  const handleRenameWorkspace = useCallback((id: string, label: string) => {
    const workspaceApi = getDesktopWorkspaceApi();
    const nextWorkspaces = workspaces.map((workspace) =>
      workspace.id === id ? { ...workspace, label, shortLabel: shortLabelForWorkspace(label) } : workspace,
    );
    setWorkspaces(nextWorkspaces);
    if (workspaceApi) {
      workspaceStatePersistenceSkipRef.current = {
        workspaces: nextWorkspaces,
        activeWorkspaceId: activeWorkspace.id,
      };
      void workspaceApi.setWorkspaceState({
        workspaces: nextWorkspaces,
        activeWorkspaceId: activeWorkspace.id,
      });
    }
  }, [activeWorkspace.id, workspaces]);

  const handleSaveWorkspaceMissionBrief = useCallback((missionBrief: WorkspaceMissionBrief | undefined) => {
    const workspaceApi = getDesktopWorkspaceApi();
    setWorkspaceMenuOpen(false);
    const nextWorkspaces = workspaces.map((workspace) => {
      if (workspace.id !== activeWorkspace.id) return workspace;
      const { missionBrief: _previousMissionBrief, ...rest } = workspace;
      return missionBrief ? { ...rest, missionBrief } : rest;
    });
    setWorkspaces(nextWorkspaces);
    if (workspaceApi) {
      workspaceStatePersistenceSkipRef.current = {
        workspaces: nextWorkspaces,
        activeWorkspaceId: activeWorkspace.id,
      };
      void workspaceApi.setWorkspaceState({
        workspaces: nextWorkspaces,
        activeWorkspaceId: activeWorkspace.id,
      });
    }
  }, [activeWorkspace.id, workspaces]);

  const runShellAction = useCallback(async (
    action: () => Promise<ShellActionResult> | undefined,
    fallbackMessage: string,
  ): Promise<boolean> => {
    setShellActionError(null);
    try {
      const result = await action();
      if (!result?.ok) {
        setShellActionError(result?.error ?? fallbackMessage);
        return false;
      }
      return true;
    } catch (error) {
      setShellActionError(error instanceof Error ? error.message : fallbackMessage);
      return false;
    }
  }, []);

  const handleRevealActiveWorkspace = useCallback(async () => {
    const rootPath = activeWorkspace.rootPath;
    if (!rootPath) return;
    await runShellAction(
      () => getDesktopWorkspaceApi()?.revealPath({ cwd: rootPath, path: "." }),
      "Project folder is unavailable.",
    );
  }, [activeWorkspace.rootPath, runShellAction]);

  const handleOpenActiveWorkspaceTerminal = useCallback(async () => {
    const rootPath = activeWorkspace.rootPath;
    if (!rootPath) return;
    await runShellAction(
      () => getDesktopWorkspaceApi()?.openExternalTerminal({ cwd: rootPath }),
      "Project terminal is unavailable.",
    );
  }, [activeWorkspace.rootPath, runShellAction]);

  const handleCopyActivityText = useCallback(async (value: string) => {
    if (!navigator.clipboard?.writeText) {
      throw new Error("Clipboard is unavailable.");
    }
    await navigator.clipboard.writeText(value);
  }, []);

  const handleRevealActivityFile = useCallback(async (filePath: string, cwd: string) => {
    const succeeded = await runShellAction(
      () => getDesktopWorkspaceApi()?.revealPath({ cwd, path: filePath }),
      "Project runtime is unavailable.",
    );
    if (!succeeded) throw new Error("Project runtime is unavailable.");
  }, [runShellAction]);

  const handleOpenExternalTerminalForCwd = useCallback(async (cwd: string) => {
    const succeeded = await runShellAction(
      () => getDesktopWorkspaceApi()?.openExternalTerminal({ cwd }),
      "Project runtime is unavailable.",
    );
    if (!succeeded) throw new Error("Project runtime is unavailable.");
  }, [runShellAction]);

  const handleCopySessionCwd = useCallback((cwd: string) => {
    void navigator.clipboard?.writeText(cwd);
  }, []);

  const handleOpenSessionFolder = useCallback(async (cwd: string) => {
    await runShellAction(
      () => getDesktopWorkspaceApi()?.revealPath({ cwd, path: "." }),
      "Session folder is unavailable.",
    );
  }, [runShellAction]);

  const handleOpenSessionTerminal = useCallback((cwd: string) =>
    runShellAction(
      () => getDesktopWorkspaceApi()?.openExternalTerminal({ cwd }),
      "Session terminal is unavailable.",
    ), [runShellAction]);

  const handleSelectPreviewUrl = useCallback((url: string) => {
    setSelectedPreviewUrlsByWorkspace((current) => ({
      ...current,
      [activeWorkspace.id]: url,
    }));
  }, [activeWorkspace.id]);

  const handleRefreshPreview = useCallback(() => {
    setPreviewRefreshKeysByWorkspace((current) => ({
      ...current,
      [activeWorkspace.id]: (current[activeWorkspace.id] ?? 0) + 1,
    }));
  }, [activeWorkspace.id]);

  const handleOpenPreviewExternal = useCallback(async (url: string) => {
    await runShellAction(
      () => getDesktopWorkspaceApi()?.openExternalUrl({ url }),
      "Preview URL is unavailable.",
    );
  }, [runShellAction]);

  const handleClosePreviewDock = useCallback(() => {
    setPreviewDockOpenByWorkspace((current) => ({
      ...current,
      [activeWorkspace.id]: false,
    }));
    persistActiveWorkspaceViewState({ previewDockOpen: false });
    // With Preview closed the keyboard belongs to the terminal again.
    setTerminalFocusRequestKey((key) => key + 1);
  }, [activeWorkspace.id, persistActiveWorkspaceViewState]);

  const handleTogglePreviewDock = useCallback(() => {
    if (!previewVisible) return;
    putPreviewBehind(activeWorkspace.id, false);
    coverWithTools(activeWorkspace.id, false);
    if (previewInFront && !toolsOver) {
      handleClosePreviewDock();
      return;
    }
    setNeedsYouOpen(false);
    setPreviewDockOpenByWorkspace((current) => ({
      ...current,
      [activeWorkspace.id]: true,
    }));
    persistActiveWorkspaceViewState({ previewDockOpen: true });
  }, [activeWorkspace.id, coverWithTools, handleClosePreviewDock, persistActiveWorkspaceViewState, previewInFront, previewVisible, putPreviewBehind, toolsOver]);

  const handleSelectSession = useCallback((sessionId: string) => {
    if (activeSelectedSessionId === sessionId || visit) return;
    setSelectedSessionIdsByWorkspace(current => ({ ...current, [activeWorkspace.id]: sessionId }));
    void getDesktopLayoutApi()?.setWorkspaceViewState({ workspaceId: activeWorkspace.id, viewState: { selectedSessionId: sessionId } });
  }, [activeWorkspace.id, activeSelectedSessionId, visit]);

  const handleAddManualSession = useCallback((workspace: Workspace = activeWorkspace, parentSessionId?: string) => {
    if (workspace.rootStatus === "missing") return;
    commitAddedSession(
      addManualSession(
        terminalSessionsRef.current,
        workspace.rootPath ?? "",
        workspace.id,
        parentSessionId,
        seenSessionIdsRef.current,
      ),
    );
  }, [
    activeWorkspace,
    commitAddedSession,
  ]);

  const handlePinSession = (target: string) => {
    if (!splitAnchor || visit) return;
    const base = visibleLayout ?? singlePane(splitAnchor.id);
    if (base.ids.includes(target)) {
      if (base.ids.length > 1) applyLayout(togglePin(base, target));
    } else {
      const pair = addPane(base, target);
      if (!pair) return;
      setLayoutDrawer(false);
      applyLayout(togglePin({ ...pair, stacked: base.ids.length === 1, y: base.ids.length === 1 ? .6 : pair.y, focus: base.focus }, target));
    }
  };

  const handleFocusSession = (sessionId: string, how?: "beside" | "visit") => {
    const session = terminalSessionsRef.current.find(s => s.id === sessionId);
    if (!session) return;
    if (how && isSplitCandidate(session) && !currentLayout?.ids.includes(sessionId) && splitAnchor?.id !== sessionId) {
      // With no room beside, a visit still shows the session without replacing a pane.
      if (how === "visit" || !openBeside(sessionId)) {
        closeNewSession();
        visitSession(session);
      }
    } else showSession(session);
  };

  // Text carried to another terminal lands there; the view follows without changing the layout.
  function showPasteTarget(target: SessionTile) {
    if (activeDrawerOpen && target.id === activeDrawerShell?.id) setDrawerFocusRequestKey(key => key + 1);
    else handleFocusSession(target.id, "visit");
  }

  useContextDrop(
    id => {
      const session = terminalSessions.find(item => item.id === id);
      return session ? { title: session.title, running: isSplitCandidate(session) } : null;
    },
    (id, { text, quote, from = activeFocusSessionId }) => {
      const target = terminalSessions.find(session => session.id === id);
      const source = terminalSessions.find(session => session.id === from);
      if (!target) return;
      const elsewhere = quote && source && sessionFolder(source) !== sessionFolder(target);
      const workspace = elsewhere && workspaces.find(item => item.id === source.workspaceId);
      const branch = source?.workTree?.branch ?? (workspace ? workspace.gitBranch : undefined);
      void pasteContext(target, workspace ? `[${[workspace.label, branch].filter(Boolean).join(" / ")}] ${text}` : text, true);
    },
  );

  const handleSessionMenu = async (session: SessionTile) => {
    const live = isSplitCandidate(session);
    const inLayout = visibleLayout?.ids.includes(session.id) ?? false;
    const several = (visibleLayout?.ids.length ?? 1) > 1;
    const shown = inLayout || splitAnchor?.id === session.id;
    const canAdd = live && !shown && canSplit;
    const pane = visibleLayout && inLayout && several && !visit ? visibleLayout : null;
    const agent = !startsInDrawer(session) || !!session.detectedAgentKind;
    const ended = isAsleepOrEnded(session);
    const items: ContextMenuItem[] = [
      ...(agent && !session.parentSessionId && !ended ? [{ id: "worker", label: "New worker…" }] : []),
      { id: "copy", label: "Copy path" },
      ...(live && !shown ? [null, { id: "visit", label: "Visit" }] : []),
      ...(canAdd ? [{ id: "beside", label: "Open beside" }] : []),
      ...(canAdd && !several ? [{ id: "below", label: "Open below" }] : []),
      ...(pane ? [
        null,
        { id: "only", label: "Show only this session" },
        { id: "remove", label: "Remove pane" },
        { id: "pin", label: pane.pinned.includes(session.id) ? "Unpin pane" : "Pin pane" },
      ] : []),
      null,
      { id: "rename", label: "Rename session" },
      { id: "close", label: ended ? "Discard session" : "Close session" },
    ];
    const choice = await getDesktopWorkspaceApi()?.contextMenu(items).catch(() => null);
    if (choice === "worker") openNewWorker(session.id);
    else if (choice === "copy") handleCopySessionCwd(sessionFolder(session));
    else if (choice === "visit" || choice === "beside") handleFocusSession(session.id, choice);
    else if (choice === "below") openBeside(session.id, true);
    else if (choice === "only") applyLayout(singlePane(session.id));
    else if (choice === "remove") removePane(session.id);
    else if (choice === "pin" && pane) applyLayout(togglePin(pane, session.id));
    else if (choice === "rename") setRenamingId(session.id);
    else if (choice === "close") void handleCloseSession(session.id);
  };

  // The deck links to History for this project and for what Alfred ran here: ended sessions can be
  // resumed too, not only asleep ones.
  const openProjectHistory = useCallback((selectedSessionKey: string | null = null) => {
    setNeedsYouOpen(false);
    setDayHistory(null);
    setSessionsViewState((current) => ({
      ...current,
      query: "",
      selectedProjectId: activeWorkspace.id,
      filtersOpen: true,
      archived: false,
      source: "managed",
      pageIndex: 0,
      selectedSessionKey,
      navigatorScrollTop: 0,
      readerScrollTop: 0,
      readerPages: [],
      focusTarget: "search",
    }));
    setActiveSurface("sessions");
  }, [activeWorkspace.id]);
  // The Asleep line lands on the most recent asleep session, with the project's other sessions around it.
  const handleOpenSavedSessions = useCallback(() => {
    const at = (session: SessionTile) => session.lastActivityAt ?? session.lastOutputAt ?? session.createdAt ?? 0;
    const newestAsleep = [...activeSavedSessions].sort((a, b) => at(b) - at(a))[0];
    openProjectHistory(newestAsleep ? `managed:${newestAsleep.id}` : null);
  }, [activeSavedSessions, openProjectHistory]);
  const handleOpenRecoveryHistory = useCallback(() => openProjectHistory(), [openProjectHistory]);

  const handleFocusSessionByDelta = useCallback((delta: number) => {
    if (visibleLayout && visibleLayout.ids.length > 1) {
      const { ids, focus } = visibleLayout;
      const next = (ids.indexOf(focus) + delta + ids.length) % ids.length;
      applyLayout({ ...visibleLayout, focus: ids[next]! });
      return;
    }
    if (activeDeckAgents.length === 0) return;
    const currentIndex = Math.max(
      0,
      activeDeckAgents.findIndex((session) => session.id === activeSelectedSession?.id),
    );
    const nextIndex = (currentIndex + delta + activeDeckAgents.length) % activeDeckAgents.length;
    const nextSession = activeDeckAgents[nextIndex];
    if (nextSession) {
      showSession(nextSession);
    }
  }, [activeDeckAgents, activeSelectedSession?.id, applyLayout, showSession, visibleLayout]);

  const refreshLiveSessions = useCallback(async () => {
    const terminalApi = getDesktopTerminalApi();
    if (!terminalApi) return;

    const terminalResult = await terminalApi.list();
    const liveSessions = hydrateLiveTerminalSessions(terminalResult.sessions).filter(
      (session) => !closingSessionIdsRef.current.has(session.id),
    );
    setWorkspaces((current) => ensureWorkspacesForSessions(current, liveSessions));
    setTerminalSessions((sessions) => mergeLiveSessions(sessions, liveSessions));
  }, []);

  const handleSelectWorkspace = useCallback((workspaceId: string) => {
    const sessions = terminalSessionsRef.current;
    const available = sessions.filter(s => s.workspaceId === workspaceId && isSplitCandidate(s));
    const visible = available.find(s => layout?.ids.includes(s.id) && s.id === selectedSessionIdsByWorkspace[workspaceId])
      ?? available.find(s => layout?.ids.includes(s.id));
    const target = visible ?? available.find(s => s.id === selectedSessionIdsByWorkspace[workspaceId])
      ?? available.find(s => !isShellSession(s)) ?? available[0];
    if (layout && target) showSession(target);
    else {
      setVisit(null);
      setActiveWorkspaceId(workspaceId);
    }
    void refreshLiveSessions();
  }, [layout, refreshLiveSessions, selectedSessionIdsByWorkspace, showSession]);

  const handleFocusSessionInWorkspace = useCallback((workspaceId: string, sessionId: string, beside = false) => {
    const target = terminalSessionsRef.current.find(s => s.id === sessionId && s.workspaceId === workspaceId);
    if (!target) return;
    const next = beside && splitAnchor && addPane(visibleLayout ?? singlePane(splitAnchor.id), sessionId);
    if (next) {
      setLayoutDrawer(false);
      applyLayout(next);
    } else if (layout?.ids.includes(sessionId)) applyLayout({ ...layout, focus: sessionId });
    else if (!layout && startsInDrawer(target)) revealShell(workspaceId, sessionId);
    else showSession(target);
    void refreshLiveSessions();
  }, [applyLayout, layout, refreshLiveSessions, revealShell, showSession, splitAnchor, visibleLayout]);

  const openNotice = useCallback((sessionId: string) => {
    const session = terminalSessionsRef.current.find((candidate) => candidate.id === sessionId);
    if (session) handleFocusSessionInWorkspace(session.workspaceId, sessionId);
  }, [handleFocusSessionInWorkspace]);
  const paneIds = visibleLayout
    ? visibleLayout.maximized ? [visibleLayout.focus] : visibleLayout.ids
    : activeSelectedSession ? [activeSelectedSession.id] : [];
  const noticesBlocked = useSessionNotices({
    sessions: terminalSessions,
    projectLabel: (workspaceId) => workspaces.find((workspace) => workspace.id === workspaceId)?.label,
    shownIds: activeSurface !== "work" ? [] : activeDrawerOpen && activeDrawerShell ? [...paneIds, activeDrawerShell.id] : paneIds,
    needsYouCount,
    now,
    onOpen: openNotice,
  });

  useEffect(() => {
    for (const [conversationId, reservation] of externalResumeReservationsRef.current) {
      const actual = terminalSessions.find((session) => session.resumeTarget?.sessionId === conversationId);
      if (!actual) continue;
      externalResumeReservationsRef.current.delete(conversationId);
      handleFocusSessionInWorkspace(actual.workspaceId, actual.id, reservation.beside);
    }
  }, [handleFocusSessionInWorkspace, terminalSessions]);

  useEffect(() => {
    setSelectedSessionIdsByWorkspace((current) => {
      const currentId = current[activeWorkspace.id];
      // A pick made after this render (a new session) is checked by the next render, whose lists hold it.
      if ((currentId ?? null) !== activeSelectedSessionId) return current;
      if (currentId && activeFocusableSessions.some((session) => session.id === currentId)) {
        return current;
      }
      // Fall back to an agent only; a draft is selected when someone opens it, and shells live in the drawer.
      const fallbackId = activeDeckAgents[0]?.id;
      if (!fallbackId) {
        if (!currentId) return current;
        const next = { ...current };
        delete next[activeWorkspace.id];
        return next;
      }
      return {
        ...current,
        [activeWorkspace.id]: fallbackId,
      };
    });
  }, [activeSelectedSessionId, activeDeckAgents, activeFocusableSessions, activeWorkspace.id]);

  const handleCloseSession = useCallback(async (sessionId: string) => {
    const terminalApi = getDesktopTerminalApi();
    const session = terminalSessionsRef.current.find((item) => item.id === sessionId);
    if (!session || closingSessionIdsRef.current.has(sessionId)) return false;

    const closingOperation: { instanceKey: string; attempt?: TerminalStartAttempt } = {
      instanceKey: sessionInstanceKey(session),
    };
    const finishClosing = () => {
      if (closingSessionIdsRef.current.get(sessionId) === closingOperation) {
        closingSessionIdsRef.current.delete(sessionId);
      }
    };
    closingSessionIdsRef.current.set(sessionId, closingOperation);
    const forgetsSavedSession =
      session.runtimeStatus === "restored" || session.runtimeStatus === "exited" || session.runtimeStatus === "error";
    const pendingStart = startingSessionIdsRef.current.get(sessionId);
    if (pendingStart) {
      pendingStart.cancelled = true;
      closingOperation.attempt = pendingStart.attempt;
    }

    if (forgetsSavedSession) {
      let result: TerminalForgetResult;
      try {
        result = terminalApi
          ? await terminalApi.forget({ clientId: session.id })
          : { ok: false, error: "Desktop terminal API is unavailable." };
      } catch {
        result = { ok: false, error: "Desktop terminal request failed. Try again." };
      }
      const currentSession = terminalSessionsRef.current.find((item) => item.id === sessionId);
      if (!currentSession || sessionInstanceKey(currentSession) !== closingOperation.instanceKey) {
        finishClosing();
        return false;
      }
      if (!result.ok) {
        finishClosing();
        setTerminalSessions((current) =>
          current.some(
            (item) => item.id === sessionId && sessionInstanceKey(item) === closingOperation.instanceKey,
          )
            ? appendSessionActivity(current, session.id, {
                kind: "warning",
                title: "Discard blocked",
                detail: result.error,
              })
            : current,
        );
        return false;
      }
    }

    setArmedRecoverySessionIds((current) => {
      if (!current.has(sessionId)) return current;
      const next = new Set(current);
      next.delete(sessionId);
      return next;
    });
    setPreviewCandidates((candidates) => removePreviewSessionCandidates(candidates, sessionId));

    if (forgetsSavedSession) {
      finishClosing();
    } else if (session.runtimeId) {
      terminalApi?.kill({ id: session.runtimeId });
      window.setTimeout(finishClosing, 5_000);
    } else {
      finishClosing();
    }
    setTerminalSessions((sessions) =>
      sessions.some(
        (item) => item.id === sessionId && sessionInstanceKey(item) === closingOperation.instanceKey,
      )
        ? closeSession(sessions, sessionId)
        : sessions,
    );
    return true;
  }, []);

  const handleContinueRestoredSession = useCallback((sessionId: string) => {
    const sessions = terminalSessionsRef.current;
    const session = sessions.find((item) => item.id === sessionId);
    if (!session || !canRelaunchRestoredSession(session)) return;
    const relaunchSafety = sessionRelaunchSafety(session);
    if (!relaunchSafety.safe && !armedRecoverySessionIds.has(sessionId)) {
      setArmedRecoverySessionIds(new Set(armedRecoverySessionIds).add(sessionId));
      setTerminalSessions(appendSessionActivity(sessions, sessionId, {
        kind: "warning",
        title: "Review before resuming",
        detail: relaunchSafety.reason,
      }));
      return;
    }

    const nextArmed = new Set(armedRecoverySessionIds);
    nextArmed.delete(sessionId);
    setArmedRecoverySessionIds(nextArmed);
    const nextSessions = appendSessionActivity(relaunchRestoredSession(sessions, sessionId), sessionId, {
      kind: "lifecycle",
      title: "Resuming session",
      detail: "Resumed",
    });
    terminalSessionsRef.current = nextSessions;
    setTerminalSessions(nextSessions);
    if (layout?.ids.includes(sessionId)) applyLayout({ ...layout, focus: sessionId });
    else if (isShellSession(session)) revealShell(session.workspaceId, sessionId);
  }, [applyLayout, armedRecoverySessionIds, layout, revealShell]);

  const handleRestartSession = useCallback((sessionId: string) => {
    const sessions = terminalSessionsRef.current;
    const session = sessions.find((item) => item.id === sessionId);
    if (!session || (session.runtimeStatus !== "exited" && session.runtimeStatus !== "error")) return;
    const restartSafety = sessionRelaunchSafety(session);
    if (!restartSafety.safe && !armedRecoverySessionIds.has(sessionId)) {
      setArmedRecoverySessionIds(new Set(armedRecoverySessionIds).add(sessionId));
      setTerminalSessions(appendSessionActivity(sessions, sessionId, {
        kind: "warning",
        title: "Review before resuming",
        detail: restartSafety.reason,
      }));
      return;
    }

    const nextArmed = new Set(armedRecoverySessionIds);
    nextArmed.delete(sessionId);
    setArmedRecoverySessionIds(nextArmed);
    const nextSessions = appendSessionActivity(restartSession(sessions, sessionId), sessionId, {
      kind: "lifecycle",
      title: "Resuming session",
      detail: "Resumed",
    });
    terminalSessionsRef.current = nextSessions;
    setTerminalSessions(nextSessions);
    if (layout?.ids.includes(sessionId)) applyLayout({ ...layout, focus: sessionId });
    else if (isShellSession(session)) revealShell(session.workspaceId, sessionId);
  }, [applyLayout, armedRecoverySessionIds, layout, revealShell]);

  const handleRenameSession = useCallback((sessionId: string, title: string, byYou = false) => {
    const normalizedTitle = normalizeSessionTitle(title);
    if (!normalizedTitle) return;
    setTerminalSessions((sessions) => renameSession(sessions, sessionId, normalizedTitle, byYou));
    void getDesktopTerminalApi()?.rename({ clientId: sessionId, title: normalizedTitle, ...(byYou ? { byYou: true } : {}) });
  }, []);

  const handleRailWidthChange = useCallback((width: number) => {
    setRailWidth(width);
    void getDesktopLayoutApi()?.setRailWidth(width);
  }, []);

  // The panel may take what the terminal has beyond its 420px (the grid's minimum for it).
  const pageColumnRoom = useCallback((handle: HTMLElement) => {
    const column = handle.parentElement!;
    const terminal = column.parentElement!.firstElementChild!;
    return column.getBoundingClientRect().width + terminal.getBoundingClientRect().width - 420;
  }, []);

  const handlePageWidthChange = useCallback((width: number | null) => {
    setPageWidth(width);
    void getDesktopLayoutApi()?.setPageWidth(width);
  }, []);
  const handlePageWidthReset = useCallback(() => handlePageWidthChange(null), [handlePageWidthChange]);

  // In the drawer ⌘W closes its shell; elsewhere the deck's focus.
  const handleCloseSelectedSession = useCallback(() => {
    const drawerSessionId = document.activeElement?.closest<HTMLElement>(".terminal-tile.in-drawer")?.dataset.sessionId;
    const sessionId = drawerSessionId ?? activeSelectedSession?.id;
    if (!drawerSessionId && visibleLayout && activeSelectedSession && isAsleepOrEnded(activeSelectedSession)) {
      const remaining = retainPanes(visibleLayout, id => id !== activeSelectedSession.id);
      if (remaining) applyLayout({ ...remaining, maximized: false });
      else setLayout(null);
    } else if (sessionId) void handleCloseSession(sessionId);
  }, [activeSelectedSession, applyLayout, handleCloseSession, visibleLayout]);

  const handleRuntimeSessionStarting = useCallback((tileId: string, attempt: TerminalStartAttempt): boolean => {
    const current = startingSessionIdsRef.current.get(tileId);
    if (current && !current.cancelled) {
      return false;
    }

    startingSessionIdsRef.current.set(tileId, { attempt, cancelled: false });
    const closingOperation = closingSessionIdsRef.current.get(tileId);
    if (closingOperation && !closingOperation.attempt) closingOperation.attempt = attempt;
    return true;
  }, []);

  const handleRuntimeSessionReady = useCallback((tileId: string, attempt: TerminalStartAttempt, runtime: TerminalCreateResult) => {
    const terminalApi = getDesktopTerminalApi();
    const alfredApi = getDesktopAlfredApi();
    const pendingStart = startingSessionIdsRef.current.get(tileId);
    const closingOperation = closingSessionIdsRef.current.get(tileId);
    const currentSession = terminalSessionsRef.current.find((session) => session.id === tileId);
    if (
      !pendingStart
      || pendingStart.attempt !== attempt
      || pendingStart.cancelled
      || closingOperation
      || !currentSession
      || currentSession.workspaceId !== attempt.workspaceId
      || runtime.clientId !== tileId
      || runtime.workspaceId !== attempt.workspaceId
      || (currentSession.runtimeId && currentSession.runtimeId !== runtime.id)
    ) {
      terminalApi?.kill({ id: runtime.id });
      if (pendingStart?.attempt === attempt) startingSessionIdsRef.current.delete(tileId);
      if (closingOperation?.attempt === attempt && closingSessionIdsRef.current.get(tileId) === closingOperation) {
        closingSessionIdsRef.current.delete(tileId);
      }
      return;
    }

    startingSessionIdsRef.current.delete(tileId);
    setTerminalSessions((sessions) => attachRuntimeSession(sessions, tileId, runtime));
    if (runtime.source === "alfred") {
      void alfredApi?.resolveStagedPlan({ sessionIds: [tileId] });
      pendingPlansRef.current = removePendingPlanSession(pendingPlansRef.current, tileId);
      setPendingPlans(pendingPlansRef.current);
    }
  }, []);

  const handleRuntimeSessionFailed = useCallback((tileId: string, attempt: TerminalStartAttempt, reason?: string) => {
    const pendingStart = startingSessionIdsRef.current.get(tileId);
    if (pendingStart?.attempt !== attempt) return;
    startingSessionIdsRef.current.delete(tileId);
    if (pendingStart.cancelled) return;
    setTerminalSessions((sessions) =>
      appendSessionActivity(markSessionStartFailed(sessions, tileId), tileId, {
        kind: "error",
        title: "Start failed",
        detail: reason?.trim() || "The runtime could not create this terminal.",
      }),
    );
  }, []);

  const handleRuntimeSessionUnavailable = useCallback((tileId: string) => {
    startingSessionIdsRef.current.delete(tileId);
    setTerminalSessions((sessions) =>
      appendSessionActivity(markSessionUnavailable(sessions, tileId), tileId, {
        kind: "warning",
        title: "Desktop terminal unavailable",
        detail: "Open Alfred Desktop to attach a real local PTY.",
      }),
    );
  }, []);

  const handleRuntimeSessionExited = useCallback((event: TerminalExitEvent) => {
    const exitedSession = terminalSessionsRef.current.find((item) => terminalEventMatchesSession(item, event));
    if (exitedSession) {
      setPreviewCandidates((candidates) => removePreviewSessionCandidates(candidates, exitedSession.id));
    }
    setTerminalSessions((sessions) => {
      const session = sessions.find((item) => terminalEventMatchesSession(item, event));
      const failed = event.exitCode !== 0;
      const next = markSessionExited(sessions, event.id, event.exitCode, event.clientId, Date.now(), event.reason);
      if (!session) return next;
      return appendSessionActivity(next, session.id, {
        kind: failed ? "error" : "lifecycle",
        title: failed ? "Process failed" : "Process exited",
        detail: sessionExitSentence(event.exitCode, event.reason),
      });
    });
  }, []);

  const handleRuntimeSessionOutput = useCallback((event: TerminalDataEvent) => {
    const session = terminalSessionsRef.current.find((item) => terminalEventMatchesSession(item, event));
    if (session) {
      const generatedTitle = generatedTitleForDetectedAgent(terminalSessionsRef.current, session, event.foregroundAgentKind);
      if (generatedTitle !== session.title) {
        void getDesktopTerminalApi()?.rename({ clientId: session.id, title: generatedTitle });
      }
      setPreviewCandidates((candidates) =>
        recordPreviewUrlsFromText(candidates, {
          workspaceId: session.workspaceId,
          sessionId: session.id,
          sessionTitle: session.title,
          text: event.data,
        }),
      );
    }
    setTerminalSessions((sessions) => recordSessionOutputActivity(sessions, event));
  }, []);

  const handleRuntimeSessionSnapshot = useCallback((sessionId: string, snapshot: TerminalSessionSnapshot) => {
    setTerminalSessions((sessions) =>
      sessions.map((session) => {
        if (session.id !== sessionId && session.runtimeId !== snapshot.id) {
          return session;
        }

        const mergedActivityEvents = mergeSnapshotActivityEvents(session.activityEvents, snapshot.activityEvents);
        const mergedLastActivityAt = maxDefinedTimestamp(
          session.lastActivityAt,
          snapshot.lastActivityAt,
          mergedActivityEvents?.at(-1)?.at,
        );
        const mergedLastOutputAt = maxDefinedTimestamp(session.lastOutputAt, snapshot.lastOutputAt);
        const { shellTitle: _shellTitle, ...withoutShellTitle } = session;

        return {
          ...withoutShellTitle,
          ...titleForForegroundCommand(session, snapshot),
          detectedAgentKind: snapshot.foregroundAgentKind,
          initialBuffer: snapshot.buffer,
          ...(snapshot.agentSignal === undefined ? {} : { agentSignal: snapshot.agentSignal }),
          ...(snapshot.shellBusy === undefined ? {} : { shellBusy: snapshot.shellBusy }),
          ...(snapshot.promptSubmitted ? { promptSubmitted: true } : {}),
          ...(mergedActivityEvents === undefined ? {} : { activityEvents: mergedActivityEvents }),
          ...(mergedLastActivityAt === undefined ? {} : { lastActivityAt: mergedLastActivityAt }),
          ...(mergedLastOutputAt === undefined ? {} : { lastOutputAt: mergedLastOutputAt }),
        };
      }),
    );
  }, []);

  const handleRuntimeSessionStartScreen = useCallback((sessionId: string, startScreen: AgentStartScreen | null) => {
    setTerminalSessions((sessions) => {
      const current = sessions.find((session) => session.id === sessionId);
      if (!current || (current.startScreen ?? null) === startScreen) return sessions;
      return sessions.map((session) => {
        if (session !== current) return session;
        const { startScreen: _previous, ...rest } = session;
        return startScreen ? { ...rest, startScreen } : rest;
      });
    });
  }, []);

  const handleRuntimeSessionReplayBuffer = useCallback(
    (sessionId: string, runtimeId: TerminalCreateResult["id"], buffer: string) => {
      setTerminalSessions((sessions) =>
        sessions.map((session) =>
          session.id === sessionId || session.runtimeId === runtimeId
            ? {
                ...session,
                initialBuffer: buffer,
              }
            : session,
        ),
      );
    },
    [],
  );

  const handleSubmitPrompt = useCallback(async (dispatchTarget: DispatchTargetSnapshot, draft: string, workspace: Workspace): Promise<boolean> => {
    const prompt = draft.trim();
    if (!prompt) return false;
    if (!canRequestPlan(alfredStatus, terminalSessionsRef.current.filter((session) => session.workspaceId === workspace.id && session.stage === "staged").length)) return false;
    const alfredApi = getDesktopAlfredApi();
    if (!alfredApi) {
      setAlfredStatus(errored({ code: "network", message: "Alfred runtime is unavailable. Open the desktop app." }));
      return false;
    }
    setAlfredStatus(thinking());
    let response: AlfredPlanResponse;
    try {
      response = await alfredApi.requestPlan({
        dispatchTarget,
        prompt,
        workspace: workspacePlanContext(workspace, terminalSessionsRef.current.filter((session) => session.workspaceId === workspace.id), dispatchTarget),
      });
    } catch {
      setAlfredStatus(errored({ code: "network", message: "Alfred runtime request failed. Try again." }));
      return false;
    }
    if (!response.ok) {
      setAlfredStatus(errored(response.error));
      return false;
    }
    setAlfredStatus(idle());
    const before = terminalSessionsRef.current;
    const after = addStagedSessions(
      before,
      response.plan.sessions,
      workspace.rootPath ?? "",
      workspace.id,
      seenSessionIdsRef.current,
    );
    const stagedSessions = after.slice(before.length);
    const stagedPlan = createStagedPlanSnapshot({
      ...(response.plan.name === undefined ? {} : { name: response.plan.name }),
      prompt,
      workspaceId: workspace.id,
      sessions: stagedSessions,
    });
    const nextPendingPlan = toSquadPlan({ plan: stagedPlan });

    setTerminalSessions((current) => [...current, ...stagedSessions]);
    pendingPlansRef.current = nextPendingPlan
      ? { ...pendingPlansRef.current, [workspace.id]: nextPendingPlan }
      : omitWorkspaceRecord(pendingPlansRef.current, workspace.id);
    setPendingPlans(pendingPlansRef.current);
    if (stagedPlan) void alfredApi.setStagedPlan(stagedPlan);
    else void alfredApi.clearStagedPlan({ workspaceId: workspace.id });
    return true;
  }, [alfredStatus]);

  const handleStartNewSession = async (worktree: boolean) => {
    const generation = newSessionGenerationRef.current;
    const workspace = composerProjectId === NEW_SCRATCH.id
      ? await handleAddWorkspace()
      : workspaces.find(item => item.id === composerProjectId);
    if (!workspace || workspace.rootStatus === "missing" || newSessionGenerationRef.current !== generation) return false;
    const draft = drafts[composerProjectId] ?? "";
    const parentSessionId = newSessionParent?.workspaceId === workspace.id ? newSessionParent.id : undefined;
    if (composerKind === "plan") {
      if (composerBlockedReason) return false;
      const submitted = await handleSubmitPrompt({ kind: "workspace", id: workspace.id, label: workspace.label }, draft, workspace);
      if (!submitted || newSessionGenerationRef.current !== generation) return false;
      handleSelectWorkspace(workspace.id);
      setActiveSurface("work");
    } else if (composerKind === "terminal") {
      handleAddManualSession(workspace, parentSessionId);
    } else {
      handleAddAgentSession(composerKind, workspace, draft.trim(), parentSessionId, worktree);
    }
    setComparison(null);
    if (composerKind === "terminal") setNewSessionKind(defaultKind);
    else if (composerKind !== "plan" && composerKind !== prefs.last) update({last: composerKind});
    if (composerKind !== "terminal") setDrafts(current => omitWorkspaceRecord(current, composerProjectId));
    return true;
  };

  const handleApproveTile = useCallback((tileId: string) => {
    const tile = terminalSessions.find((session) => session.id === tileId);
    if (tile && workspaces.find((workspace) => workspace.id === tile.workspaceId)?.rootStatus === "missing") {
      return;
    }
    if (tile && isLaunchBlocked(tile)) {
      setTerminalSessions((sessions) =>
        appendSessionActivity(sessions, tileId, {
          kind: "warning",
          title: "Launch blocked",
          detail: tile.launchPreflight?.status === "blocked" ? tile.launchPreflight.reason : "Preflight failed.",
        }),
      );
      return;
    }
    if (tile?.safetyNote) {
      setTerminalSessions((sessions) =>
        appendSessionActivity(sessions, tileId, {
          kind: "warning",
          title: "Launch blocked",
          detail: tile.safetyNote ?? "This command needs to be edited before launch.",
        }),
      );
      return;
    }

    setTerminalSessions((sessions) =>
      appendSessionActivity(approveStaged(sessions, tileId), tileId, {
        // A record of your launch, not a question: it must not read as one, nor make the session wait.
        kind: "lifecycle",
        title: "Approved for launch",
        detail: "Launched from the plan.",
      }),
    );
  }, [terminalSessions, workspaces]);

  const handleLaunchDrafts = useCallback((sessionIds: string[]) => {
    sessionIds.forEach(handleApproveTile);
  }, [handleApproveTile]);

  const handleRecoverSession = useCallback((workspaceId: string, sessionId: string, beside = false) => {
    const session = terminalSessions.find((item) => item.id === sessionId);
    if (!session) return;
    // A session of a closed project resumes in its project: the one added again for that folder, or the closed one
    // brought back as it was.
    let targetWorkspaceId = workspaceId;
    if (!workspaces.some((workspace) => workspace.id === workspaceId)) {
      const rootPath = projectRootOf(session.cwd);
      const returned = workspaces.find((workspace) => workspace.rootPath === rootPath);
      if (returned) {
        targetWorkspaceId = returned.id;
        const moved = terminalSessionsRef.current.map((item) => item.id === sessionId ? { ...item, workspaceId: returned.id } : item);
        terminalSessionsRef.current = moved;
        setTerminalSessions(moved);
      } else {
        const label = rootPath.split("/").filter(Boolean).at(-1) ?? workspaceId;
        const restored = closedWorkspaces.find((workspace) => workspace.id === workspaceId)
          ?? { id: workspaceId, label, shortLabel: shortLabelForWorkspace(label), rootPath };
        setWorkspaces((current) => [...current, restored]);
      }
      setClosedWorkspaces((current) => current.filter((workspace) => workspace.id !== workspaceId));
    }
    const shouldFocusAfterRecovery = sessionRelaunchSafety(session).safe || armedRecoverySessionIds.has(sessionId);
    if (session?.runtimeStatus === "restored") {
      handleContinueRestoredSession(sessionId);
    } else if (session?.runtimeStatus === "exited" || session?.runtimeStatus === "error") {
      handleRestartSession(sessionId);
    } else {
      return;
    }
    // Beside a split a resumed shell is already in the drawer, as a new one would be.
    const staysInDrawer = !beside && layout && !layout.ids.includes(sessionId) && isShellSession(session);
    if (shouldFocusAfterRecovery && !staysInDrawer) handleFocusSessionInWorkspace(targetWorkspaceId, sessionId, beside);
  }, [
    armedRecoverySessionIds,
    closedWorkspaces,
    handleContinueRestoredSession,
    handleFocusSessionInWorkspace,
    handleRestartSession,
    layout,
    terminalSessions,
    workspaces,
  ]);

  const handleSelectPrimarySurface = useCallback((nextSurface: PrimarySurface) => {
    if (
      activeSurface === "sessions" &&
      nextSurface !== activeSurface &&
      armedRecoverySessionIds.size > 0
    ) {
      setArmedRecoverySessionIds(new Set());
      return;
    }
    setNeedsYouOpen(false);
    if (nextSurface === "sessions") setDayHistory(null);
    setActiveSurface(nextSurface);
  }, [activeSurface, armedRecoverySessionIds]);

  // The rail stays visible on History; picking a project there returns to its deck.
  const handleSelectWorkspaceFromRail = useCallback((workspaceId: string) => {
    if (activeSurface === "sessions" && armedRecoverySessionIds.size > 0) {
      setArmedRecoverySessionIds(new Set());
      return;
    }
    setActiveSurface("work");
    handleSelectWorkspace(workspaceId);
  }, [activeSurface, armedRecoverySessionIds, handleSelectWorkspace]);

  const handleExitToDeck = useCallback(() => {
    if (armedRecoverySessionIds.size > 0) {
      setArmedRecoverySessionIds(new Set());
      return;
    }
    restoreWorkFocusPendingRef.current = true;
    setActiveSurface("work");
  }, [armedRecoverySessionIds]);

  useEffect(() => {
    setArmedRecoverySessionIds((current) => current.size === 0 ? current : new Set());
  }, [activeSurface, activeWorkspaceId]);

  const handleRejectTile = useCallback((tileId: string) => {
    const alfredApi = getDesktopAlfredApi();
    const owningPlan = Object.values(pendingPlansRef.current).find((plan) => plan.sessionIds.includes(tileId));
    setTerminalSessions((sessions) => rejectStaged(sessions, tileId));
    if (!owningPlan) return;

    pendingPlansRef.current = removePendingPlanSession(pendingPlansRef.current, tileId);
    setPendingPlans(pendingPlansRef.current);
    void alfredApi?.resolveStagedPlan({ sessionIds: [tileId] });
  }, []);

  const handleUpdateStagedSession = useCallback(async (sessionId: string, patch: AlfredStagedSessionPatch) => {
    const alfredApi = getDesktopAlfredApi();
    const owningPlan = Object.values(pendingPlansRef.current).find((plan) => plan.sessionIds.includes(sessionId));
    const owningWorkspace = workspaces.find((workspace) => workspace.id === owningPlan?.workspaceId);
    if (!alfredApi || !owningPlan || !owningWorkspace) {
      throw new Error("No draft plan is available to edit.");
    }

    setTerminalSessions((sessions) =>
      sessions.map((session) =>
        session.id === sessionId && session.stage === "staged"
          ? { ...session, stagedReviewStatus: "checking" }
          : session,
      ),
    );

    const response = await alfredApi.updateStagedSession({
      planId: owningPlan.id,
      sessionId,
      patch,
      workspace: workspacePlanContext(
        owningWorkspace,
        terminalSessionsRef.current.filter((session) => session.workspaceId === owningWorkspace.id && isWorkSession(session)),
      ),
    });

    if (!response.ok) {
      setTerminalSessions((sessions) =>
        appendSessionActivity(
          sessions.map((session) =>
            session.id === sessionId && session.stagedReviewStatus === "checking"
              ? withoutStagedReviewStatus(session)
              : session,
          ),
          sessionId,
          {
            kind: "warning",
            title: "Edit was not saved",
            detail: response.error.message,
          },
        ),
      );
      throw new Error(response.error.message);
    }

    setTerminalSessions((sessions) =>
      appendSessionActivity(
        replaceStagedSessionsFromPlan(sessions, response.plan, owningWorkspace.rootPath ?? "").map((session) =>
          session.id === sessionId ? { ...session, stagedReviewStatus: "edited" } : session,
        ),
        sessionId,
        {
          kind: "plan",
          title: "Draft command edited",
          detail: "Alfred rechecked the command before launch.",
        },
      ),
    );
    const nextPendingPlan = toSquadPlan({ plan: response.plan });
    pendingPlansRef.current = nextPendingPlan
      ? { ...pendingPlansRef.current, [owningWorkspace.id]: nextPendingPlan }
      : omitWorkspaceRecord(pendingPlansRef.current, owningWorkspace.id);
    setPendingPlans(pendingPlansRef.current);
  }, [workspaces]);

  function openBeside(id: string, below = false): boolean {
    if (!splitAnchor || !canSplit) return false;
    const sessions = terminalSessionsRef.current;
    if (!sessions.some(s => s.id === id && isSplitCandidate(s))
      || !sessions.some(s => s.id === splitAnchor.id && s.runtimeId === splitAnchor.runtimeId && isSplitCandidate(s))) return false;
    const base = visibleLayout ?? singlePane(splitAnchor.id);
    const next = below ? placePane(base, id, base.focus, "bottom") : addPane(base, id);
    if (!next) return false;
    closeNewSession();
    setLayoutDrawer(false);
    applyLayout(next);
    return true;
  }

  const replacedSession = replaced && visibleLayout?.ids.includes(replaced.by) && !visibleLayout.ids.includes(replaced.id)
    && terminalSessions.find(session => session.id === replaced.id && isSplitCandidate(session));
  const undoable = replaced && replacedSession && visibleLayout ? {
    by: replaced.by,
    title: replacedSession.title,
    undo: () => {
      setReplaced(null);
      applyLayout({ ...visibleLayout, ids: visibleLayout.ids.map(id => id === replaced.by ? replaced.id : id), focus: replaced.id });
    },
    dismiss: () => setReplaced(null),
  } : null;

  function removePane(id: string) {
    if (!visibleLayout) return;
    const next = retainPanes(visibleLayout, key => key !== id);
    if (next) applyLayout({ ...next, maximized: false });
  }

  const handleOpenCommandPalette = useCallback(() => {
    setCommandQuery("");
    setCommandPaletteOpen(true);
  }, []);

  const handleCloseCommandPalette = useCallback(() => {
    setCommandPaletteOpen(false);
    setCommandQuery("");
  }, []);

  const handleRefreshExternalSessions = useCallback(async () => {
    const sessionsApi = getDesktopSessionsApi();
    if (!sessionsApi) {
      setExternalSessionsError("Session history is unavailable in this build.");
      return;
    }

    const requestGeneration = externalSessionsRequestGenerationRef.current + 1;
    externalSessionsRequestGenerationRef.current = requestGeneration;
    setExternalSessionsLoading(true);
    setExternalSessionsError(null);
    let snapshotCursorToRelease: string | undefined;
    try {
      const accumulated: ExternalSessionSummary[] = [];
      const seenSessionKeys = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;

      for (let requestCount = 0; requestCount < SUMMARY_CACHE_COUNT_LIMIT; requestCount += 1) {
        snapshotCursorToRelease = cursor;
        const result = await sessionsApi.listExternalSessions({
          projects: workspaces,
          limit: Math.min(SESSIONS_PAGE_SIZE, SUMMARY_CACHE_COUNT_LIMIT - accumulated.length),
          ...(cursor ? { cursor } : {}),
        });
        snapshotCursorToRelease = result.nextCursor ?? undefined;
        if (externalSessionsRequestGenerationRef.current !== requestGeneration) return;

        const previousCount = accumulated.length;
        for (const session of result.sessions) {
          if (seenSessionKeys.has(session.sessionKey)) continue;
          seenSessionKeys.add(session.sessionKey);
          accumulated.push(session);
          if (accumulated.length === SUMMARY_CACHE_COUNT_LIMIT) break;
        }
        setExternalSessions((current) => {
          const merged = new Map(current.map((session) => [session.sessionKey, session]));
          for (const session of accumulated) merged.set(session.sessionKey, session);
          return [...merged.values()];
        });

        const nextCursor = result.nextCursor;
        if (
          !nextCursor
          || accumulated.length === SUMMARY_CACHE_COUNT_LIMIT
          || accumulated.length === previousCount
          || nextCursor === cursor
          || seenCursors.has(nextCursor)
        ) break;
        if (cursor) seenCursors.add(cursor);
        cursor = nextCursor;
      }

      if (externalSessionsRequestGenerationRef.current !== requestGeneration) return;
      setExternalSessions(accumulated);
      setExternalSessionsError(null);
    } catch {
      if (externalSessionsRequestGenerationRef.current !== requestGeneration) return;
      setExternalSessionsError("Refresh failed. Retry when the local session index is available.");
    } finally {
      if (snapshotCursorToRelease) {
        await sessionsApi.releaseListSnapshot({ cursor: snapshotCursorToRelease }).catch(() => {});
      }
      if (externalSessionsRequestGenerationRef.current === requestGeneration) setExternalSessionsLoading(false);
    }
  }, [workspaces]);

  // The main process already dropped the saved plans; drop their draft sessions from the view too.
  const dropPendingPlan = useCallback(() => {
    pendingPlansRef.current = {};
    setPendingPlans({});
    setTerminalSessions((sessions) => sessions.filter((session) => session.stage !== "staged"));
  }, []);

  const handleUpdatePrivacySettings = useCallback(async (nextSettings: DesktopPrivacySettings) => {
    const desktopStateApi = getDesktopStateApi();
    setPrivacySettings(nextSettings);

    if (!desktopStateApi) return;
    try {
      const persisted = await desktopStateApi.updatePrivacySettings(nextSettings);
      setPrivacySettings(persisted);
      if (persisted.terminalScrollbackRetention === "off") dropPendingPlan();
    } catch {
      setDesktopSaveStatus({ status: "saveFailed", message: "Failed to persist desktop state.", failedAt: Date.now() });
    }
  }, [dropPendingPlan]);

  const handleClearSavedTerminalData = useCallback(async () => {
    const desktopStateApi = getDesktopStateApi();
    if (!desktopStateApi) return { ok: false as const, error: "Desktop state controls are unavailable in this build." };

    const result = await desktopStateApi.clearSavedTerminalData();
    if (result.ok) {
      dropPendingPlan();
      setTerminalSessions((sessions) =>
        sessions.map((session) => {
          const {
            activityEvents: _activityEvents,
            initialBuffer: _initialBuffer,
            lastActivityAt: _lastActivityAt,
            lastOutputAt: _lastOutputAt,
            ...rest
          } = session;
          return rest;
        }),
      );
    }
    return result;
  }, [dropPendingPlan]);

  const handleRevealStateFile = useCallback(async () => {
    const desktopStateApi = getDesktopStateApi();
    if (!desktopStateApi) return { ok: false as const, error: "Desktop state controls are unavailable in this build." };
    return desktopStateApi.revealStateFile();
  }, []);

  const handleRetryStateSave = useCallback(async () => {
    const desktopStateApi = getDesktopStateApi();
    if (!desktopStateApi) return;
    const status = await desktopStateApi.retrySave();
    setDesktopSaveStatus(status);
  }, []);

  const handleRetryWorkspaceHydration = useCallback(() => {
    setWorkspaceHydrationStatus({ status: "loading" });
    setWorkspaceHydrationRetryIndex((index) => index + 1);
  }, []);

  const handleReviewBlockedSession = useCallback((workspaceId: string, sessionId: string) => {
    // Details is where the review happens, so a page panel or Preview open beside that session gives way.
    const session = terminalSessionsRef.current.find(item => item.id === sessionId);
    if (!session) return;
    const key = panelKey(session);
    setPagePanelStates((current) => ({ ...current, [key]: hidePanel(current[key]) }));
    setToolsTabs((current) => ({ ...current, [workspaceId]: "details" }));
    closePreviewIn(workspaceId);
    contextReturnFocusRef.current = null;
    contextFocusRequestKeyRef.current += 1;
    const layoutApi = getDesktopLayoutApi();
    if (terminalSessionsRef.current.some((session) => session.id === sessionId && session.stage === "staged")) {
      // Drafts are not in the grid, so select the draft for Details instead of focusing a tile.
      setActiveSurface("work");
      setActiveWorkspaceId(workspaceId);
      setReviewedDraftId(sessionId);
      setSelectedSessionIdsByWorkspace((current) => ({ ...current, [workspaceId]: sessionId }));
      void layoutApi?.setWorkspaceViewState({ workspaceId, viewState: { selectedSessionId: sessionId } });
    } else {
      handleFocusSessionInWorkspace(workspaceId, sessionId);
    }
    setDetailsColumn((current) => withDetailsOpen(current, workspaceId, true));
  }, [closePreviewIn, handleFocusSessionInWorkspace, setDetailsColumn, setToolsTabs]);

  function handleRunNeedsYouAction(item: AttentionProjection) {
    setNeedsYouOpen(false);
    if (item.action.kind === "review-edit") {
      handleReviewBlockedSession(item.workspaceId, item.sessionId);
      return;
    }
    const target = terminalSessions.find(session => session.id === item.sessionId);
    if (target && isSplitCandidate(target)) {
      closeNewSession();
      if (currentLayout?.ids.includes(target.id)) applyLayout({ ...currentLayout, focus: target.id });
      else visitSession(target);
      return;
    }
    handleFocusSessionInWorkspace(item.workspaceId, item.sessionId);
  }

  const returnToWorkspace = useCallback(() => {
    if (!visit) {
      if (currentLayout) applyLayout(currentLayout);
      return;
    }
    const previous = resolveVisitReturn(terminalSessionsRef.current, visit.origin);
    setVisit(null);
    setNeedsYouOpen(false);
    if (!previous) return;
    closeNewSession();
    const { focus, layout: previousLayout } = previous;
    if (previousLayout) applyLayout(previousLayout);
    else if (startsInDrawer(focus)) revealShell(focus.workspaceId, focus.id);
    else focusPane(focus);
  }, [visit, currentLayout, closeNewSession, revealShell, applyLayout, focusPane]);

  const handleOpenNeedsYou = useCallback(() => {
    flushSync(() => {
      setCommandPaletteOpen(false);
      setCommandQuery("");
    });
    setNeedsYouOpen(true);
  }, []);

  const handleToggleNeedsYou = useCallback(() => {
    setNeedsYouOpen((open) => !open);
  }, []);

  const handleCloseNeedsYou = useCallback(() => {
    setNeedsYouOpen(false);
  }, []);

  const handleResumeExternalSession = useCallback(async (summary: SessionSummary, beside: boolean) => {
    const sessionKey = summary.sessionKey;
    if (resumingExternalSessionKeysRef.current.has(sessionKey)) return;
    resumingExternalSessionKeysRef.current.add(sessionKey);
    const now = Date.now();
    const sessionsApi = getDesktopSessionsApi();
    try {
      if (!sessionsApi) return;
      const resolved = await sessionsApi.resolveExternalSession({ sessionKey });
      if (resolved.kind !== "resume") return;
      const targetWorkspace = workspaces.find((workspace) => workspace.id === resolved.projectId);
      if (!targetWorkspace) return;
      const { agentKind } = resolved;
      const agentLabel = agentKind === "claude" ? "Claude" : "Codex";
      const alreadyManaged = terminalSessionsRef.current.find((session) => (
        session.resumeTarget?.agentKind === agentKind
        && session.resumeTarget?.sessionId === resolved.sessionId
      ));
      if (alreadyManaged) {
        // An asleep or ended session that holds the conversation resumes it in place, as its own Resume would.
        const { runtimeStatus } = alreadyManaged;
        if (runtimeStatus === "restored" || runtimeStatus === "exited" || runtimeStatus === "error") {
          handleRecoverSession(alreadyManaged.workspaceId, alreadyManaged.id, beside);
        } else {
          handleFocusSessionInWorkspace(alreadyManaged.workspaceId, alreadyManaged.id, beside);
        }
        return;
      }
      if (externalResumeReservationsRef.current.has(resolved.sessionId)) return;
      const title = normalizeSessionTitle(summary.title ?? "") || `${agentLabel} resume`;
      const tile: SessionTile = {
        id: `external-${agentKind}-${resolved.sessionId.slice(0, 8)}-${now}`,
        title,
        workspaceId: targetWorkspace.id,
        cwd: resolved.cwd,
        source: "manual",
        stage: "live",
        runtimeStatus: "starting",
        agentKind,
        command: agentKind,
        // shortcut: a DeepSeek transcript resumed from History runs on Claude; carry its model once History records it.
        args: agentKind === "claude" ? ["--resume", resolved.sessionId] : ["resume", resolved.sessionId],
        resumeTarget: { agentKind, sessionId: resolved.sessionId, source: "external-session-index" },
        resumeMode: "exact",
        createdAt: now,
        activityEvents: [
          {
            id: `external-${agentKind}-${resolved.sessionId.slice(0, 8)}-${now}-resume`,
            kind: "lifecycle",
            title: `External ${agentLabel} session resumed`,
            detail: `Alfred is opening this ${agentLabel} transcript in a managed terminal.`,
            at: now,
          },
        ],
        lastActivityAt: now,
      };
      externalResumeReservationsRef.current.set(resolved.sessionId, { beside });
      setTerminalSessions((sessions) => {
        if (sessions.some((session) => (
          session.resumeTarget?.agentKind === agentKind
          && session.resumeTarget?.sessionId === resolved.sessionId
        ))) return sessions;
        return [...sessions, tile];
      });
    } finally {
      resumingExternalSessionKeysRef.current.delete(sessionKey);
    }
  }, [handleFocusSessionInWorkspace, handleRecoverSession, workspaces]);

  const handleAddExternalProject = useCallback(async () => {
    const workspaceApi = getDesktopWorkspaceApi();
    if (!workspaceApi) return;

    const snapshot = await workspaceApi.createWorkspaceFromFolder();
    setWorkspaces(snapshot.workspaces);
    setActiveWorkspaceId(snapshot.activeWorkspaceId);
  }, []);

  const handleSessionsPrimaryAction = useCallback((request: SessionsPrimaryActionRequest, beside = false) => {
    switch (request.action.kind) {
      case "reveal":
        if (request.target) handleFocusSessionInWorkspace(request.target.workspaceId, request.target.sessionId, beside);
        return;
      case "recover":
        if (request.target) handleRecoverSession(request.target.workspaceId, request.target.sessionId, beside);
        return;
      case "resume-external":
        void handleResumeExternalSession(request.summary, beside);
        return;
      case "add-project":
        void handleAddExternalProject();
        return;
      case "open-project": {
        const workspaceId = request.summary.project.id;
        if (!workspaceId || !workspaces.some((workspace) => workspace.id === workspaceId)) return;
        const workspaceSessions = terminalSessionsRef.current.filter(
          (session) => session.workspaceId === workspaceId && isWorkSession(session),
        );
        const savedSessionId = selectedSessionIdsByWorkspace[workspaceId];
        const targetSession = workspaceSessions.find((session) => session.id === savedSessionId)
          ?? workspaceSessions[0];
        if (targetSession) {
          handleFocusSessionInWorkspace(workspaceId, targetSession.id);
        } else {
          setActiveWorkspaceId(workspaceId);
          setActiveSurface("work");
        }
      }
    }
  }, [
    handleAddExternalProject,
    handleFocusSessionInWorkspace,
    handleRecoverSession,
    handleResumeExternalSession,
    selectedSessionIdsByWorkspace,
    workspaces,
  ]);

  useEffect(() => {
    if (activeSurface !== "sessions") return;
    void handleRefreshExternalSessions();
  }, [activeSurface, handleRefreshExternalSessions]);

  useEffect(() => {
    if (activeSurface !== "work") return;
    if (restoreWorkFocusPendingRef.current) {
      restoreWorkFocusPendingRef.current = false;
      requestAnimationFrame(() => {
        queueMicrotask(() => {
          // ⌘N from History lands on the deck with the composer already focused.
          if (document.activeElement?.closest(".new-session-composer")) return;
          if (workReturnFocusRef.current?.isConnected) {
            workReturnFocusRef.current.focus();
            return;
          }
          const shell = document.querySelector<HTMLElement>("[data-testid='workbench-shell']");
          const labeledFallback = workReturnFocusLabelRef.current
            ? Array.from(shell?.querySelectorAll<HTMLElement>("[aria-label]") ?? []).find(
              (element) => element.getAttribute("aria-label") === workReturnFocusLabelRef.current,
            )
            : null;
          // The rail sits outside the shell, so look for the current project across the frame.
          const fallback = document.querySelector<HTMLElement>(
            ".project-session[aria-current='page'], .project-row-button[aria-current='location'], [data-testid='terminal-input']",
          );
          (labeledFallback ?? fallback)?.focus();
        });
      });
    }
  }, [activeSurface]);

  useLayoutEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (guideOpen) return;
      // On a Mac, Control keys edit text (Control W deletes a word), so only Command takes app shortcuts.
      const primary = navigator.platform.includes("Mac") ? event.metaKey : event.ctrlKey;
      const action = primary && !event.shiftKey && !event.altKey && !event.isComposing
        ? actions.find(id => keys[id] && keys[id] === event.key.toLowerCase()) : undefined;
      if (action === "drawer") {
        event.preventDefault();
        if (activeSurface === "work" && !commandPaletteOpen) {
          setComparison(null);
          handleToggleDrawer();
        }
        return;
      }
      if (commandPaletteOpen) {
        const key = event.key.toLowerCase();
        const appShortcut =
          primary && (
            /^[1-9]$/.test(event.key) ||
            action || key === "t" || key === "w" ||
            (event.shiftKey && key === "o") ||
            (event.shiftKey && (event.code === "BracketRight" || event.code === "BracketLeft"))
          );

        if (appShortcut) {
          event.preventDefault();
          if (action === "search") {
            if (commandPaletteOpen) {
              handleCloseCommandPalette();
            } else {
              handleOpenCommandPalette();
            }
          }
        }
        return;
      }

      if (action === "sidebar") {
        event.preventDefault();
        setSidebarHidden(hidden => !hidden);
        return;
      }
      if (action === "sessions" || action === "analytics" || action === "settings") {
        event.preventDefault();
        handleSelectPrimarySurface(action);
        return;
      }
      if (action === "new") {
        event.preventDefault();
        showNewSession();
        return;
      }

      if (primary && /^[1-9]$/.test(event.key)) {
        const index = Number.parseInt(event.key, 10) - 1;
        const workspace = railOrder(workspaces, pinnedProjects)[index];
        if (workspace) {
          event.preventDefault();
          handleSelectWorkspaceFromRail(workspace.id);
        }
        return;
      }

      // The Deck's session shortcuts act on sessions you can see; History hides the Deck. The keys are still taken,
      // or Command W would reach the window menu.
      const key = event.key.toLowerCase();
      const sessionShortcut = primary && (
        key === "t" || key === "w"
        || (event.shiftKey && (key === "o" || event.code === "BracketRight" || event.code === "BracketLeft"))
      );
      if (sessionShortcut && activeSurface !== "work") {
        event.preventDefault();
        return;
      }

      if (action === "tools") {
        event.preventDefault();
        if (activeSurface === "work" && !workspaceMenuOpen) {
          handleToggleContextDrawer();
        }
        return;
      }

      if (action === "files") {
        event.preventDefault();
        if (activeSurface === "work" && !workspaceMenuOpen) handleFilterFiles();
        return;
      }

      if (action === "visit") {
        event.preventDefault();
        if (visiting) returnToWorkspace();
        else handleToggleNeedsYou();
        return;
      }

      if (action === "search") {
        event.preventDefault();
        if (commandPaletteOpen) {
          handleCloseCommandPalette();
        } else {
          handleOpenCommandPalette();
        }
        return;
      }

      if (primary && event.key.toLowerCase() === "t") {
        event.preventDefault();
        setComparison(null);
        handleAddManualSession();
        return;
      }

      if (primary && event.key.toLowerCase() === "w") {
        event.preventDefault();
        if (comparing) returnToTerminal();
        else handleCloseSelectedSession();
        return;
      }

      if (primary && event.shiftKey && event.key.toLowerCase() === "o") {
        if (activeSelectedSession?.cwd) {
          event.preventDefault();
          void handleOpenSessionTerminal(sessionFolder(activeSelectedSession));
        }
        return;
      }

      if (primary && event.shiftKey && event.code === "BracketRight") {
        event.preventDefault();
        handleFocusSessionByDelta(1);
        return;
      }

      if (primary && event.shiftKey && event.code === "BracketLeft") {
        event.preventDefault();
        handleFocusSessionByDelta(-1);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [
    guideOpen,
    activeSelectedSession,
    activeSurface,
    commandPaletteOpen,
    comparing,
    returnToTerminal,
    handleAddManualSession,
    showNewSession,
    handleCloseSelectedSession,
    handleCloseCommandPalette,
    handleFocusSessionByDelta,
    handleOpenCommandPalette,
    handleOpenSessionTerminal,
    handleSelectWorkspaceFromRail,
    handleToggleNeedsYou,
    visiting,
    returnToWorkspace,
    handleFilterFiles,
    handleToggleContextDrawer,
    handleToggleDrawer,
    keys,
    handleSelectPrimarySurface,
    pinnedProjects,
    workspaceMenuOpen,
    workspaces,
  ]);

  useEffect(() => {
    const terminalApi = getDesktopTerminalApi();
    const alfredApi = getDesktopAlfredApi();
    const layoutApi = getDesktopLayoutApi();
    const workspaceApi = getDesktopWorkspaceApi();
    let cancelled = false;

    workspaceStateHydratedRef.current = false;
    if (!terminalApi) {
      setTerminalSessions([]);
      setWorkspaceHydrationStatus({ status: "ready" });
      return;
    }

    setWorkspaceHydrationStatus({ status: "loading" });

    const emptyLayouts: WorkspaceLayoutsSnapshot = { viewStateByWorkspace: {} };

    Promise.all([
      terminalApi.list(),
      alfredApi?.getStagedPlans().catch(() => ({ plans: [] })) ?? Promise.resolve({ plans: [] }),
      alfredApi?.getRuntimeStatus().catch(() => null) ?? Promise.resolve(null),
      layoutApi?.getLayouts() ?? Promise.resolve(emptyLayouts),
      workspaceApi?.getWorkspaceState() ?? Promise.resolve(null),
    ])
      .then(([terminalResult, stagedPlanResult, runtimeStatusResult, layoutResult, workspaceStateResult]) => {
        if (cancelled) return;
        const hydratedWorkspaceId = workspaceStateResult?.activeWorkspaceId ?? DEFAULT_WORKSPACE_ID;
        setRuntimeStatus(runtimeStatusResult);
        setRailWidth(clampRailWidth(layoutResult.railWidth));
        setPageWidth(layoutResult.pageWidth === undefined ? null : clampPageWidth(layoutResult.pageWidth));
        setDrawerHeight(clampDrawerHeight(layoutResult.drawerHeight));
        const savedViews = restoreAtLaunch.current ? Object.entries(layoutResult.viewStateByWorkspace) : [];
        const hydratedSelectedSessionIds = Object.fromEntries(
          savedViews.flatMap(([workspaceId, viewState]) =>
            viewState.selectedSessionId ? [[workspaceId, viewState.selectedSessionId]] : [],
          ),
        );
        setSelectedSessionIdsByWorkspace((current) => ({
          ...hydratedSelectedSessionIds,
          ...current,
        }));
        setPreviewDockOpenByWorkspace(
          Object.fromEntries(
            savedViews.flatMap(([workspaceId, viewState]) =>
              viewState.previewDockOpen === undefined ? [] : [[workspaceId, viewState.previewDockOpen]],
            ),
          ),
        );
        if (workspaceStateResult) {
          setWorkspaces(workspaceStateResult.workspaces);
          setClosedWorkspaces(workspaceStateResult.closedWorkspaces ?? []);
          setActiveWorkspaceId(workspaceStateResult.activeWorkspaceId);
        }
        const liveSessions = hydrateLiveTerminalSessions(terminalResult.sessions);
        const liveClientIds = new Set(
          terminalResult.sessions.map((session) => session.clientId).filter((id): id is string => Boolean(id)),
        );
        const restoredSessions = hydratePersistedTerminalSessions(terminalResult.restoredSessions ?? []).filter(
          (session) => !liveClientIds.has(session.id),
        );
        const restoredClientIds = new Set(restoredSessions.map((session) => session.id));
        const hydratedWorkspaceRootPath = workspaceRootPath(workspaceStateResult, hydratedWorkspaceId);
        const hydratedWorkspaceMissing =
          workspaceStateResult?.workspaces.find((workspace) => workspace.id === hydratedWorkspaceId)?.rootStatus
          === "missing";
        const stagedSessions = stagedPlanResult.plans.flatMap((plan) =>
          hydrateStagedPlanSessions(plan, workspaceRootPath(workspaceStateResult, plan.workspaceId)),
        ).filter(
          (session) => !liveClientIds.has(session.id) && !restoredClientIds.has(session.id),
        );
        const alreadyLaunchedStagedIds = stagedPlanResult.plans
          .flatMap((plan) => plan.sessions.map((session) => session.id))
          .filter((id) => liveClientIds.has(id) || restoredClientIds.has(id));
        if (alreadyLaunchedStagedIds.length > 0) {
          void alfredApi?.resolveStagedPlan({ sessionIds: alreadyLaunchedStagedIds });
        }
        const hydratedSessions =
          liveSessions.length + restoredSessions.length + stagedSessions.length > 0
            ? [...liveSessions, ...restoredSessions, ...stagedSessions]
            : hydratedWorkspaceRootPath && !hydratedWorkspaceMissing
              ? createInitialSessions(
                  hydratedWorkspaceRootPath,
                  hydratedWorkspaceId,
                )
              : [];
        // Asleep sessions of a closed project wait in History; only running ones bring a project back.
        setWorkspaces((current) => ensureWorkspacesForSessions(
          workspaceStateResult?.workspaces ?? current,
          hydratedSessions.filter((session) => !isAsleepOrEnded(session)),
        ));
        setTerminalSessions(hydratedSessions);
        const saved = recoverLayout(restoreAtLaunch.current ? layoutResult.paneLayout : null, hydratedSessions.filter(s =>
          !workspaceStateResult || workspaceStateResult.workspaces.some(w => w.id === s.workspaceId && w.rootStatus !== "missing")));
        setLayout(saved);
        const selected = hydratedSessions.find(s => s.id === saved?.focus);
        if (selected) {
          setActiveWorkspaceId(selected.workspaceId);
          setSelectedSessionIdsByWorkspace(state => ({ ...state, [selected.workspaceId]: selected.id }));
        }
        setPreviewCandidates(previewCandidatesFromSessions(hydratedSessions));
        const hydratedPendingPlans = Object.fromEntries(stagedPlanResult.plans.flatMap((plan) => {
          const pendingPlan = toSquadPlan({ plan, omittedSessionIds: alreadyLaunchedStagedIds });
          return pendingPlan ? [[plan.workspaceId, pendingPlan]] : [];
        }));
        pendingPlansRef.current = hydratedPendingPlans;
        setPendingPlans(hydratedPendingPlans);
        workspaceStateHydratedRef.current = true;
        setWorkspaceHydrationStatus({ status: "ready" });
        // Asked only now the window holds its sessions: the list is handed out once.
        void getDesktopStateApi()?.takeRestartResume().then((ids) => {
          if (!cancelled && ids.length > 0) setTerminalSessions((sessions) => resumeAfterUpdateRestart(sessions, ids));
        }, () => undefined);
      })
      .catch(() => {
        if (!cancelled) {
          workspaceStateHydratedRef.current = false;
          setWorkspaceHydrationStatus({
            status: "failed",
            message: "Failed to hydrate desktop state.",
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [workspaceHydrationRetryIndex]);

  useEffect(() => {
    if (!workspaceStateHydratedRef.current) return;
    const workspaceApi = getDesktopWorkspaceApi();
    if (!workspaceApi) return;
    const alreadyPersisted = workspaceStatePersistenceSkipRef.current;
    if (
      alreadyPersisted?.workspaces === workspaces
      && alreadyPersisted.activeWorkspaceId === activeWorkspaceId
    ) {
      workspaceStatePersistenceSkipRef.current = null;
      return;
    }

    const snapshot: WorkspaceStateSnapshot = {
      workspaces,
      activeWorkspaceId,
      closedWorkspaces,
    };
    void workspaceApi.setWorkspaceState(snapshot);
  }, [activeWorkspaceId, closedWorkspaces, workspaces]);

  const forgetFocusFile = useCallback(() => setFocusFile(null), []);
  const workSurfaceHidden = activeSurface !== "work";
  const renderPanel = (shown: PanelTab, secondary: boolean) => pageSession ? (
    <PagePanel
      key={secondary ? pageKey + "-reference" : pageKey}
      hidden={previewInColumn && !comparing}
      reads={fileReads}
      takeFocus={focusFile === tabKey(shown)}
      onTookFocus={forgetFocusFile}
      onOpenFile={pageInColumn && !secondary ? handleFilterFiles : undefined}
      agentLabel={tileKindMeta(sessionTileKind(pageSession)).label}
      folder={sessionFolder(pageSession)}
      now={now}
      since={pageSession.createdAt}
      tabs={secondary ? [shown] : pageView.tabs.filter(tab => !comparing || tab !== reference)}
      active={shown}
      changedFiles={pageSession.changedFiles}
      onBeside={canPair ? tab => {
        if (tab !== activePage) openTabBeside(tab);
        else {
          handleFilterFiles();
          setBesidePicker(pageKey);
        }
      } : undefined}
      onMove={(from, onto) => {
        const order = movePanelTab(pageView.tabs, from, onto);
        setPagePanelStates(current => ({ ...current, [pageKey]: { ...current[pageKey], order } }));
      }}
      onSelect={(tab) => secondary ? openTabBeside(tab) : handleOpenTab(pageSession.id, tab)}
      onCloseTab={(tab) => {
        handleCloseTab(pageSession.id, tab);
        if (!pageInColumn && pageView.tabs.length === 1) returnToTerminal();
      }}
      onPastePath={(path) => void pasteContext(pageSession, droppedPathsText([path]))}
      onPasteText={(text) => void pasteContext(pageSession, text)}
      onFocusTerminal={returnToTerminal}
      tools={pageInColumn && !secondary && !toolsBeside ? {
        changes: pageSession.changedFiles?.length ?? 0,
        onShow: () => {
          setToolsTabs((current) => ({ ...current, [activeWorkspace.id]: "changes" }));
          coverWithTools(activeWorkspace.id, true);
          contextFocusRequestKeyRef.current += 1;
          setDetailsColumn((current) => withDetailsOpen(current, activeWorkspace.id, true));
        },
      } : undefined}
    />
  ) : null;
  const pagePanel = activePage && renderPanel(activePage, false);
  const pointSession = activeSelectedSession && !isShellSession(activeSelectedSession) ? activeSelectedSession : null;
  const previewPanel = previewOpen ? (
    <WorkspacePreviewPanel
      key={activeWorkspace.id}
      pointNote={pointNotes[activeWorkspace.id] ?? null}
      onPointNoteChange={(note) => setPointNotes(current => note
        ? { ...current, [activeWorkspace.id]: note }
        : omitWorkspaceRecord(current, activeWorkspace.id))}
      pointTarget={pointSession?.runtimeId ? {
        sessionId: pointSession.runtimeId,
        label: pointSession.title,
        kind: sessionTileKind(pointSession),
      } : null}
      onPointSent={(sessionId) => {
        const target = terminalSessionsRef.current.find(session => session.runtimeId === sessionId && isSplitCandidate(session));
        if (!target) return;
        setComparison(null);
        if (target.id === activeSelectedSession?.id) focusPane(target);
        else showSession(target);
      }}
      behind={comparing ? !!reference : !previewInFront}
      candidates={activePreviewCandidates}
      refreshKey={activePreviewRefreshKey}
      selectedUrl={activeSelectedPreviewUrl}
      onClose={comparing ? returnToTerminal : handleClosePreviewDock}
      onOpenExternal={handleOpenPreviewExternal}
      onRefresh={handleRefreshPreview}
      onSelectUrl={handleSelectPreviewUrl}
    />
  ) : null;

  const showSidebar = () => setSidebarHidden(false);
  const beside = canSplit ? terminalSessions
    .filter(session => isSplitCandidate(session) && session.id !== splitAnchor.id && !visibleLayout?.ids.includes(session.id))
    .sort((a, b) => Number(b.workspaceId === activeWorkspaceId) - Number(a.workspaceId === activeWorkspaceId))
    .map(session => ({ session, project: workspaces.find(item => item.id === session.workspaceId)?.label ?? session.workspaceId })) : [];
  const needsYouButton = (
    <button type="button" className="needs-you-trigger" ref={needsYouTriggerRef} aria-expanded={needsYouOpen} aria-haspopup="dialog"
      aria-label={needsYouCount ? `Needs you, ${needsYouCount} session${needsYouCount === 1 ? "" : "s"}` : "Needs you"}
      onClick={handleToggleNeedsYou} title={visiting ? "Needs you" : "Needs you (" + shortcutLabel(keys.visit) + ")"}>
      <ListFilter size={16} /> Needs you
      {needsYouCount ? <span className="navigator-count">{needsYouCount}</span> : !visiting && <kbd>{shortcutLabel(keys.visit)}</kbd>}
    </button>
  );

  const headerNeedsYou = sidebarHidden && needsYouCount > 0 && needsYouButton;
  const sidebarControls = sidebarHidden && <><ShowSidebarButton onClick={showSidebar} />{headerNeedsYou}</>;

  return (
    <PreferencesContext value={store}>
    <main
      className="agent-space-shell"
      onFocusCapture={(event) => {
        if (activeSurface !== "work" || !(event.target instanceof HTMLElement)) return;
        if (
          document.activeElement === event.target
          && event.target.closest("[data-testid='workbench-shell']")
        ) {
          const terminalId = event.target.closest<HTMLElement>("article.terminal-tile")?.dataset.sessionId;
          if (terminalId) {
            setLastTerminalId(terminalId);
            setReviewedDraftId(null);
          }
          workReturnFocusRef.current = event.target;
          workReturnFocusLabelRef.current = event.target.getAttribute("aria-label");
        }
      }}
      onKeyDownCapture={(event) => {
        const primary = shortcutModifier === "Cmd" ? event.metaKey : event.ctrlKey;
        if (primary && event.shiftKey && event.key === "Enter" && activeSurface === "work" && visibleLayout
          && visibleLayout.ids.length > 1 && !newSessionOpen && !needsYouOpen && !commandPaletteOpen) {
          event.preventDefault();
          event.stopPropagation();
          applyLayout({ ...visibleLayout, maximized: !visibleLayout.maximized });
          return;
        }
        // The composer is not a dialog, so it claims Escape only while it holds the keyboard.
        if (event.key === "Escape" && !visiting && activeSurface === "work" && armedRecoverySessionIds.size > 0
          && !activeAccessibleDismissalOwner(event.currentTarget)
          && !(event.target instanceof Element && event.target.closest(".new-session-composer"))) {
          event.preventDefault();
          event.stopPropagation();
          setArmedRecoverySessionIds(new Set());
          return;
        }
      }}
    >
      <div
        className="visually-hidden"
        aria-live="polite"
        aria-atomic="true"
        data-testid="session-status-announcer"
      >
        {sessionStatusAnnouncement}
      </div>
      <section
        data-solid={prefs.solid || undefined}
        data-compact={prefs.compact || undefined}
        data-sidebar-hidden={sidebarHidden || undefined}
        className={`desktop-frame ${shortcutModifier === "Cmd" ? "mac-frame" : ""}`}
        style={{ "--rail-width": `${railWidth}px`, ...(pageWidth === null ? {} : { "--page-width": `${pageWidth}px` }), "--drawer-height": `${drawerHeight}px` } as CSSProperties}
        aria-label="Alfred Agent Space desktop shell"
      >
        <ProjectNavigator
          activeSessionId={activeFocusSessionId}
          paneIds={visibleLayout?.ids}
          onHideSidebar={() => setSidebarHidden(true)}
          pinnedProjects={pinnedProjects}
          onToggleProjectPin={id => update({ projects: pinnedProjects.has(id)
            ? prefs.projects.filter(project => project !== id) : [...prefs.projects, id] })}
          actions={(
            <div className="navigator-actions">
              <button type="button" ref={commandPaletteTriggerRef} aria-label="Open command palette" onClick={handleOpenCommandPalette}>
                <Search size={16} /> Search &amp; actions <kbd>{shortcutLabel(keys.search)}</kbd>
              </button>
              {workspacesReady && (
                <button type="button" aria-label="New session" aria-expanded={composerExpanded && activeSurface === "work"}
                  ref={newSessionRestRef} onClick={showNewSession}>
                  <Pencil size={15} /> New session <kbd>{shortcutLabel(keys.new)}</kbd>
                </button>
              )}
              {!sidebarHidden && needsYouButton}
            </div>
          )}
          asleepCount={activeSavedSessionCount}
          activeSurface={activeSurface}
          activeWorkspaceId={activeWorkspace.id}
          attentionCountsByWorkspace={attentionCountsByWorkspace}
          now={now}
          railResizer={(
            <ColumnResizeHandle
              label="Resize sidebar"
              edge="right"
              cssVariable="--rail-width"
              width={railWidth}
              min={DEFAULT_RAIL_WIDTH}
              max={MAX_RAIL_WIDTH}
              initial={DEFAULT_RAIL_WIDTH}
              onChange={handleRailWidthChange}
            />
          )}
          sessions={terminalSessions}
          workspaces={workspaces}
          workspaceActions={(
            <WorkspaceActionsMenu
              canCloseWorkspace={canCloseActiveWorkspace}
              detail={workspaceDetail(activeWorkspace)}
              menuOpen={workspaceMenuOpen}
              missionBrief={activeWorkspace.missionBrief}
              {...(activeWorkspace.rootPath ? { rootPath: activeWorkspace.rootPath } : {})}
              workspaceLabel={activeWorkspace.label}
              onClose={() => {
                setWorkspaceMenuOpen(false);
                          }}
              onCloseWorkspace={handleCloseActiveWorkspace}
              onOpenExternalTerminal={() => void handleOpenActiveWorkspaceTerminal()}
              onRevealFolder={() => void handleRevealActiveWorkspace()}
              onSaveMissionBrief={handleSaveWorkspaceMissionBrief}
              onStartRename={handleBeginRenameActiveWorkspace}
              onToggleMenu={() => {
                setWorkspaceMenuOpen((open) => !open);
                          }}
            />
          )}
          onAddWorkspace={handleAddProjectFromFolder}
          onFocusSession={handleFocusSession}
          onNewWorker={openNewWorker}
          onOpenAsleep={handleOpenSavedSessions}
          onOpenSettings={() => handleSelectPrimarySurface("settings")}
          canOpenBeside={!!canSplit}
          onSelectSessionInWorkspace={(_workspaceId, id, how) => handleFocusSession(id, how)}
          onNewSession={(id) => {
            openNewSession();
            setNewSessionProjectId(id);
          }}
          onSessionMenu={(session) => void handleSessionMenu(session)}
          renamingId={renamingId}
          onRename={setRenamingId}
          onRenamed={(name, returnFocus) => {
            const id = renamingId;
            setRenamingId(null);
            if (name && id) {
              if (workspaces.some(workspace => workspace.id === id)) handleRenameWorkspace(id, name);
              else handleRenameSession(id, name, true);
            }
            if (returnFocus) requestAnimationFrame(focusCurrentView);
          }}
          onSelectSurface={handleSelectPrimarySurface}
          onSelectWorkspace={handleSelectWorkspaceFromRail}
        />
        <div className="mission-bar">
          <WorkbenchHeader
            activeSurface={activeSurface}
            onShowSidebar={sidebarHidden ? showSidebar : undefined}
            onBackToTerminal={comparing ? returnToTerminal : undefined}
            onCompare={canCompare && !newSessionOpen && !toolsOver ? () => {
              coverWithTools(activeWorkspace.id, false);
              setComparison({ key: pageKey });
            } : undefined}
            onReturn={visiting ? returnToWorkspace : undefined}
            needsYouButton={headerNeedsYou}
            onBrowseFiles={activeInspectedSession && !detailsVisible ? handleFilterFiles : undefined}
            now={now}
            previewAvailable={previewVisible}
            previewOpen={previewInFront && !toolsOver}
            openFiles={panelFile && pageView.tabs.length > 0 ? { active: panelFile, more: pageView.tabs.length - 1 } : null}
            filesOpen={pageInColumn && !previewInColumn && !toolsOver}
            onToggleFiles={handleToggleFiles}
            projectDetail={workspaceDetail(activeWorkspace)}
            projectLabel={activeWorkspace.label}
            selectedSession={activeSelectedSession}
            sessionMetaRef={setSessionMetaSlot}
            layoutMenu={canArrange && <LayoutMenu
              layout={visibleLayout ?? singlePane(splitAnchor.id)}
              candidates={beside}
              canAdd={!!canSplit}
              triggerRef={layoutTriggerRef}
              onApply={applyLayout}
              onAdd={openBeside}
              onNewSession={() => {
                openNewSession();
                startBeside.current = visibleLayout ?? singlePane(splitAnchor.id);
              }}
            />}
            multiple={!!visibleLayout && visibleLayout.ids.length > 1}
            onTogglePreview={handleTogglePreviewDock}
          />
        </div>

        {shellActionError && (
          <div className="shell-action-alert" role="alert" aria-label="Shell action failed">
            <div>
              <strong>Action unavailable</strong>
              <span>{typeof shellActionError === "string" ? shellActionError : shellActionError.message}</span>
            </div>
            {typeof shellActionError !== "string" && shellActionError.text && (
              <button type="button" className="copy-context" onClick={() => {
                void navigator.clipboard.writeText(shellActionError.text).then(
                  () => setShellActionError(null),
                  () => setShellActionError("Could not copy to the clipboard."),
                );
              }}>Copy</button>
            )}
            <button
              type="button"
              aria-label="Dismiss action error"
              onClick={() => setShellActionError(null)}
            >
              <X aria-hidden="true" size={14} />
            </button>
          </div>
        )}

        <div className="desktop-alert-stack">
          {desktopUpdate && desktopUpdate.sha !== laterUpdateSha && (
            <div className="desktop-save-banner" role="status" aria-label="New version">
              <div>
                <strong>
                  {desktopUpdate.reloadFailed
                    ? "The new version did not load"
                    : restartArmed ? (restartPending.length > 0 ? "Restart waits for" : "Restarting…") : "New version ready"}
                </strong>
                {restartPending.length > 0
                  ? <span>{restartPending.join(", ")}</span>
                  : <span title={desktopUpdate.ref}>{desktopUpdate.sha.slice(0, 7)} {desktopUpdate.subject}</span>}
                {desktopUpdate.action === "restart" && restartStops.length > 0 && (
                  <span>Stops {restartStops.map((session) => session.title).join(", ")}</span>
                )}
              </div>
              <div className="desktop-update-actions">
                {desktopUpdate.action === "reload" && !desktopUpdate.reloadFailed ? (
                  <button type="button" onClick={() => void getDesktopStateApi()?.applyUpdate("reload")}>Reload window</button>
                ) : restartArmed ? (
                  <>
                    <button type="button" onClick={() => {
                      // Disarmed first: if you then keep Alfred open in the quit dialog, nothing restarts it later.
                      setRestartWhenIdleSha(null);
                      void getDesktopStateApi()?.applyUpdate("restart", { now: true });
                    }}>Restart now</button>
                    <button type="button" onClick={() => setRestartWhenIdleSha(null)}>Cancel</button>
                  </>
                ) : (
                  <button type="button" onClick={() => {
                    setRestartBlockedBy([]);
                    setRestartWhenIdleSha(desktopUpdate.sha);
                  }}>
                    {restartQuiet ? "Restart Alfred" : "Restart when idle"}
                  </button>
                )}
                {!restartArmed && <button type="button" onClick={() => setLaterUpdateSha(desktopUpdate.sha)}>Later</button>}
              </div>
            </div>
          )}

          {desktopSaveStatus.status === "saveFailed" && (
            <div className="desktop-save-banner" role="alert">
              <div>
                <strong>State not saved</strong>
                <span>{desktopSaveStatus.message}</span>
              </div>
              <button type="button" onClick={() => void handleRetryStateSave()}>
                Retry
              </button>
            </div>
          )}

          {workspaceHydrationStatus.status === "failed" && (
            <div className="desktop-save-banner" role="alert">
              <div>
                <strong>Project not loaded</strong>
                <span>{workspaceHydrationStatus.message}</span>
              </div>
              <button type="button" onClick={handleRetryWorkspaceHydration}>
                Retry
              </button>
            </div>
          )}
        </div>

        <div
          className={[
            "workspace-layout",
            comparing ? "comparing" : "",
            visibleLayout && visibleLayout.ids.length > 1 && !visibleLayout.stacked && !visibleLayout.maximized ? "pane-columns" : "",
            `surface-${activeSurface}`,
            activePreviewDockOpen ? "preview-visible" : "",
            detailsVisible ? "context-visible" : "",
            columnOpen && (!toolsOver || comparing) ? "page-visible" : "",
          ].filter(Boolean).join(" ")}
          data-testid="workbench-shell"
        >
          <div className="orchestrator-surface" data-testid="workbench-surface">
            <div
              className={`surface-panel desk-surface-panel ${workSurfaceHidden ? "inactive" : "active"}`}
              data-testid="desk-runtime-surface"
              aria-hidden={workSurfaceHidden || comparing ? "true" : undefined}
              inert={workSurfaceHidden || comparing || undefined}
            >
                <TerminalDesk
                  split={visibleLayout && split ? { layout: visibleLayout, panes: split, workspaces, update: applyLayout, resize: setLayout, remove: removePane, replaced: undoable } : null}
                  dropAnchor={canSplit && splitAnchor ? splitAnchor.id : undefined}
                  onDropPane={next => { setLayoutDrawer(false); applyLayout(next); }}
                  activeWorkspaceId={activeWorkspace.id}
                  sessionsLoaded={workspacesReady}
                  sessionMetaSlot={sessionMetaSlot}
                  armedRecoverySessionIds={armedRecoverySessionIds}
                  now={now}
                  previewPane={activeInspectedSession ? null : previewPanel}
                  drawerOpen={activeDrawerOpen}
                  drawerSessionId={activeDrawerShell?.id ?? null}
                  drawerHeight={drawerHeight}
                  drawerFocusRequestKey={drawerFocusRequestKey}
                  onDrawerHeightChange={handleDrawerHeightChange}
                  onNewShell={() => handleAddManualSession()}
                  onHideDrawer={handleToggleDrawer}
                  onSelectDrawerSession={handleSelectDrawerSession}
                  filePane={pageInColumn || previewInFront ? null : pagePanel}
                  selectedSessionId={activeFocusSessionId}
                  sessions={terminalSessions}
                  surfaceActive={!workSurfaceHidden}
                  terminalFocusRequestKey={terminalFocusRequestKey}
                  onOpenFile={handleOpenFile}
                  workspaceGitBranch={activeWorkspace.gitBranch}
                  workspaceLabel={activeWorkspace.label}
                  workspaceRootPath={activeWorkspace.rootPath}
                  workspaceRootStatus={activeWorkspace.rootStatus}
                  onBindWorkspace={handleBindWorkspaceFromFolder}
                  onCloseSession={handleCloseSession}
                  onContinueRestoredSession={handleContinueRestoredSession}
                  onOpenExternalTerminal={handleOpenSessionTerminal}
                  onOpenHistory={handleOpenRecoveryHistory}
                  onRestartSession={handleRestartSession}
                  onRuntimeSessionFailed={handleRuntimeSessionFailed}
                  onRuntimeSessionExited={handleRuntimeSessionExited}
                  onRuntimeSessionOutput={handleRuntimeSessionOutput}
                  onRuntimeSessionReplayBuffer={handleRuntimeSessionReplayBuffer}
                  onRuntimeSessionStartScreen={handleRuntimeSessionStartScreen}
                  onRuntimeSessionSnapshot={handleRuntimeSessionSnapshot}
                  onRuntimeSessionReady={handleRuntimeSessionReady}
                  onRuntimeSessionStarting={handleRuntimeSessionStarting}
                  onRuntimeSessionUnavailable={handleRuntimeSessionUnavailable}
                  onRenameSession={handleRenameSession}
                  onSelectSession={handleSelectSession}
                  planLine={
                    <PlanLine
                      key={activeWorkspace.id}
                      drafts={activeDrafts}
                      name={activePlanName}
                      needsYouIds={activeNeedsYouIds}
                      onDiscard={handleRejectTile}
                      onEdit={(sessionId) => handleReviewBlockedSession(activeWorkspace.id, sessionId)}
                      onLaunch={handleApproveTile}
                      onLaunchAll={handleLaunchDrafts}
                    />
                  }
                />
                {workspacesReady && (
                  <NewSessionComposer
                    key={newSessionOpening}
                    expanded={composerExpanded}
                    autoFocus={newSessionOpen}
                    canCancel={!composerRests || planning || newSessionParentId !== null || composerProjectId !== activeWorkspaceId}
                    restRef={newSessionRestRef}
                    projects={newSessionParent ? workspaces.filter(item => item.id === newSessionParent.workspaceId)
                      : composerKind === "plan" ? workspaces : [...workspaces, NEW_SCRATCH]}
                    projectId={composerProjectId}
                    kind={composerKind}
                    deepSeekAvailable={deepSeekAvailable}
                    geminiAvailable={geminiAvailable}
                    parentTitle={newSessionParent?.workspaceId === composerProjectId ? newSessionParent.title : undefined}
                    draft={drafts[composerProjectId] ?? ""}
                    claudeTrusted={claudeTrustByProject[composerProjectId]}
                    initialWorktree={terminalSessions.some((session) => session.workspaceId === composerProjectId && (session.runtimeStatus === "live" || session.runtimeStatus === "starting") && isAgentSession(session))}
                    disabled={commandPaletteOpen}
                    blockedReason={composerBlockedReason}
                    requestError={alfredStatus.kind === "error" ? alfredStatus.error.message : undefined}
                    onProjectChange={(id) => {
                      if (!newSessionOpen) {
                        setNewSessionParentId(null);
                        setPlanning(false);
                      }
                      setNewSessionProjectId(id);
                      setNewSessionOpen(true);
                    }}
                    onKindChange={setNewSessionKind}
                    onDraftChange={(draft) => setDrafts((current) => ({ ...current, [composerProjectId]: draft }))}
                    onStart={handleStartNewSession}
                    onClose={closeNewSession}
                  />
                )}
            </div>
            {activeSurface === "sessions" && (
              <div className="surface-panel active">
                <SessionsSurface
                  sidebarControls={sidebarControls}
                  armedRecoverySessionIds={armedRecoverySessionIds}
                  externalSessions={externalSessions}
                  externalSessionsError={externalSessionsError}
                  loadingExternalSessions={externalSessionsLoading}
                  now={now}
                  marks={archiveMarks}
                  onMarksChange={setArchiveMarks}
                  key={dayHistory?.day ?? "archive"}
                  sessions={dayHistory ? terminalSessions.filter(s => dayHistory.ids.includes(s.id)) : terminalSessions}
                  sessionsApi={getDesktopSessionsApi()}
                  state={dayHistory ? dayView : sessionsViewState}
                  dayHistory={dayHistory}
                  onAllHistory={() => handleSelectPrimarySurface("sessions")}
                  terminalApi={getDesktopTerminalApi()}
                  workspaces={workspaces}
                  onBackToWork={dayHistory && !armedRecoverySessionIds.size ? () => setActiveSurface("analytics") : handleExitToDeck}
                  onDiscardSavedSession={handleCloseSession}
                  besideIds={!visit && splitAnchor && (visibleLayout?.ids.length ?? 1) < MAX_PANES
                    ? visibleLayout?.ids ?? [splitAnchor.id] : undefined}
                  onPrimaryAction={handleSessionsPrimaryAction}
                  onRefreshExternalSessions={() => void handleRefreshExternalSessions()}
                  onStateChange={dayHistory ? setDayView : setSessionsViewState}
                />
              </div>
            )}
            {activeSurface === "analytics" && (
              <div className="surface-panel active">
                <AnalyticsPage api={getDesktopAnalyticsApi()} onLeave={handleExitToDeck} projects={workspaces}
                  sidebarControls={sidebarControls}
                  view={analyticsView} setView={setAnalyticsView}
                  onHistory={selection => {
                    setDayHistory(selection);
                    setDayView({ ...createInitialSessionsViewState(), source: "managed" });
                    setActiveSurface("sessions");
                  }}
                />
              </div>
            )}
            {activeSurface === "settings" && (
              <div className="surface-panel active">
                <SettingsPage
                  sidebarControls={sidebarControls}
                  gemini={geminiAvailable}
                  deepSeek={deepSeekAvailable}
                  noticesBlocked={noticesBlocked}
                  saveStatus={desktopSaveStatus}
                  settings={privacySettings}
                  onClearSavedTerminalData={handleClearSavedTerminalData}
                  onLeave={handleExitToDeck}
                  onRevealStateFile={handleRevealStateFile}
                  onRetrySave={handleRetryStateSave}
                  onUpdateSettings={handleUpdatePrivacySettings}
                />
              </div>
            )}
          </div>
          <ContextColumn
            contextOpen={detailsVisible}
            onClose={handleToggleContextDrawer}
            dismissalSuspended={
              commandPaletteOpen ||
              workspaceMenuOpen ||
              needsYouOpen
            }
            focusRequestKey={contextFocusRequestKeyRef.current}
            filterFocusKey={filterFocusKey}
            shortcutModifier={shortcutModifier}
            tab={activeToolsTab}
            onSelectTab={(tab) => setToolsTabs((current) => ({ ...current, [activeWorkspace.id]: tab }))}
            session={activeInspectedSession ? {
              folder: sessionFolder(activeInspectedSession),
              changedFiles: activeInspectedSession.changedFiles ?? [],
              // The tree names files the way the session's folder is named, /private/var or /var.
              activePath: panelFile ? `${sessionFolder(activeInspectedSession).startsWith("/private/") ? "/private" : ""}${filePathOf(panelFile)}` : null,
              ...(canPair && {
                beside: { picking: besidePicker === pageKey, toggle: () => setBesidePicker(besidePicker ? null : pageKey) },
              }),
              onOpen: (path: string, beside?: boolean) => {
                const tab: PanelTab = {
                  view: VIEWABLE_FILE_PATH.test(path) ? "file" : "code",
                  path,
                  cwd: sessionFolder(activeInspectedSession),
                };
                const pair = canPair && (beside || besidePicker === pageKey);
                if (pair) openTabBeside(tab);
                else handleOpenTab(activeInspectedSession.id, tab);
                // A row in a tree or list that stays on screen keeps the keyboard, to go on to the next file.
                if (pair || !toolsBeside || document.activeElement?.closest(".files-filter")) setFocusFile(tabKey(tab));
              },
              onPathChange: handleFilePathChange,
              onPastePath: (path: string) => void pasteContext(activeInspectedSession, droppedPathsText([path])),
            } : null}
            timelineProps={{
              session: activeInspectedSession,
              now,
              projectName: activeWorkspace.label,
              onCopyActivityText: handleCopyActivityText,
              onOpenExternalTerminal: handleOpenExternalTerminalForCwd,
              onRevealActivityFile: handleRevealActivityFile,
              onUpdateStagedSession: handleUpdateStagedSession,
              onFocusTerminal: () => setTerminalFocusRequestKey((key) => key + 1),
              ...(activeInspectedSession ? {
                onOpenPage: (path: string) => handleOpenTab(activeInspectedSession.id, { view: "page", path, cwd: sessionFolder(activeInspectedSession) }),
              } : {}),
            }}
          />
          {columnOpen && (
            <div className="page-column" hidden={(toolsOver && !comparing) || undefined}>
              {!comparing && <ColumnResizeHandle
                label="Resize page"
                edge="left"
                cssVariable="--page-width"
                width={pageWidth}
                min={MIN_PAGE_WIDTH}
                max={MAX_PAGE_WIDTH}
                initial={null}
                room={pageColumnRoom}
                onChange={handlePageWidthChange}
                onReset={handlePageWidthReset}
              />}
              {activeInspectedSession && previewPanel}
              {comparing && reference && renderPanel(reference, true)}
              {pagePanel}
            </div>
          )}
        </div>
        {needsYouOpen && (
          <NeedsYouPopover
            dismissalSuspended={commandPaletteOpen}
            items={needsYouAttention}
            shortcutLabel={visiting ? "Esc" : shortcutLabel(keys.visit)}
            triggerRef={needsYouTriggerRef}
            onClose={handleCloseNeedsYou}
            onRunAction={handleRunNeedsYouAction}
          />
        )}
        {commandPaletteOpen && (
          <CommandPalette
            sidebarHidden={sidebarHidden}
            onToggleSidebar={() => setSidebarHidden(hidden => !hidden)}
            onShow={(next) => {
              const inSidebar = sidebarHidden && !visibleControl(next.at);
              if (inSidebar) setSidebarHidden(false);
              setCue({ ...next, hideSidebar: inSidebar });
            }}
            onOpenGuide={() => setGuideOpen(true)}
            onOpenHistory={() => handleSelectPrimarySurface("sessions")}
            onOpenFiles={activeInspectedSession ? handleFilterFiles : undefined}
            split={canArrange && splitAnchor ? {
              pick: () => requestAnimationFrame(() => layoutTriggerRef.current?.click()),
              anchor: splitAnchor, open: openBeside,
              arrange: applyLayout,
            } : undefined}
            layout={visibleLayout}
            activeWorkspaceId={activeWorkspace.id}
            allSessions={workSessions}
            now={now}
            query={commandQuery}
            reviewQueuePreview={reviewQueuePreview}
            selectedSessionId={activeSelectedSession?.id ?? null}
            sessions={activeWorkSessions}
            shortcutModifier={shortcutModifier}
            workspaces={workspaces}
            canCloseWorkspace={canCloseActiveWorkspace}
            geminiAvailable={geminiAvailable}
            onAddAgentSession={(kind) => openNewSession(kind)}
            onAddManualSession={() => openNewSession("terminal")}
            onOpenPlan={planAvailable ? () => openNewSession("plan") : undefined}
            onAddWorkspace={handleAddWorkspace}
            onAddProject={handleAddProjectFromFolder}
            onChangeQuery={setCommandQuery}
            onClose={handleCloseCommandPalette}
            onCloseSession={handleCloseSession}
            onCloseWorkspace={handleCloseActiveWorkspace}
            onCopySessionCwd={handleCopySessionCwd}
            onOpenWorkspaceFolder={() => void handleRevealActiveWorkspace()}
            onOpenWorkspaceTerminal={() => void handleOpenActiveWorkspaceTerminal()}
            onOpenSessionFolder={(cwd) => void handleOpenSessionFolder(cwd)}
            onOpenSessionTerminal={(cwd) => void handleOpenSessionTerminal(cwd)}
            onRenameWorkspace={handleBeginRenameActiveWorkspace}
            onFocusSessionInWorkspace={handleFocusSessionInWorkspace}
            onFocusNextSession={() => handleFocusSessionByDelta(1)}
            onFocusPreviousSession={() => handleFocusSessionByDelta(-1)}
            onOpenNeedsYou={handleOpenNeedsYou}
            onOpenContext={handleOpenContextFromCommandPalette}
            onOpenSettings={() => handleSelectPrimarySurface("settings")}
            onOpenAnalytics={() => handleSelectPrimarySurface("analytics")}
            onPinSession={handlePinSession}
            onRestartSession={handleRestartSession}
            onSelectWorkspace={handleSelectWorkspace}
          />
        )}
        {cue && (
          <ControlCue
            cue={cue}
            onClose={() => {
              if (cue.hideSidebar) setSidebarHidden(true);
              setCue(null);
            }}
          />
        )}
        {guideOpen && <GuideDialog onClose={() => setGuideOpen(false)} />}
      </section>
    </main>
    </PreferencesContext>
  );
}

function createStagedPlanSnapshot({
  name,
  prompt,
  workspaceId,
  sessions,
}: {
  name?: string;
  prompt: string;
  workspaceId: string;
  sessions: SessionTile[];
}): AlfredStagedPlanSnapshot | null {
  if (sessions.length === 0) return null;
  const planSessions: AlfredStagedSession[] = sessions.map((session) => ({
    id: session.id,
    kind: session.agentKind ?? "shell",
    title: session.title,
    workspaceId: session.workspaceId,
    ...(session.cwd === "" ? {} : { cwd: session.cwd }),
    command: session.command ?? "",
    args: session.args ?? [],
    ...(session.safetyNote === undefined ? {} : { safetyNote: session.safetyNote }),
    ...(session.launchPreflight === undefined ? {} : { launchPreflight: { ...session.launchPreflight } }),
  }));

  return {
    id: crypto.randomUUID(),
    workspaceId,
    ...(name === undefined ? {} : { name }),
    prompt,
    sessions: planSessions,
  };
}

function removePendingPlanSession(plans: Record<string, SquadPlan>, sessionId: string): Record<string, SquadPlan> {
  const plan = Object.values(plans).find((candidate) => candidate.sessionIds.includes(sessionId));
  if (!plan) return plans;
  const sessionIds = plan.sessionIds.filter((id) => id !== sessionId);
  return sessionIds.length === 0
    ? omitWorkspaceRecord(plans, plan.workspaceId)
    : { ...plans, [plan.workspaceId]: { ...plan, sessionIds } };
}

function toSquadPlan({
  omittedSessionIds = [],
  plan,
}: {
  omittedSessionIds?: string[];
  plan: AlfredStagedPlanSnapshot | null;
}): SquadPlan | null {
  if (!plan || plan.sessions.length === 0) return null;
  const omitted = new Set(omittedSessionIds);
  const sessionIds = plan.sessions.map((session) => session.id).filter((id) => !omitted.has(id));
  if (sessionIds.length === 0) return null;
  return {
    id: plan.id,
    ...(plan.name === undefined ? {} : { name: plan.name }),
    prompt: plan.prompt,
    sessionIds,
    workspaceId: plan.workspaceId,
  };
}

function replaceStagedSessionsFromPlan(
  sessions: SessionTile[],
  plan: AlfredStagedPlanSnapshot,
  defaultCwd: string,
): SessionTile[] {
  const replacements = hydrateStagedPlanSessions(plan, defaultCwd);
  const replacementsById = new Map(replacements.map((session) => [session.id, session]));
  const existingIds = new Set(sessions.map((session) => session.id));
  const replacedIds = new Set<string>();

  const nextSessions = sessions.map((session) => {
    const replacement = replacementsById.get(session.id);
    if (!replacement || session.stage !== "staged") return session;
    replacedIds.add(session.id);
    return replacement;
  });

  const additions = replacements.filter((session) => !replacedIds.has(session.id) && !existingIds.has(session.id));
  return additions.length === 0 ? nextSessions : [...nextSessions, ...additions];
}

function withoutStagedReviewStatus(session: SessionTile): SessionTile {
  const { stagedReviewStatus: _stagedReviewStatus, ...next } = session;
  return next;
}

function ensureWorkspacesForSessions(workspaces: Workspace[], sessions: SessionTile[]): Workspace[] {
  const existingIds = new Set(workspaces.map((workspace) => workspace.id));
  const additions: Workspace[] = [];

  for (const session of sessions) {
    if (existingIds.has(session.workspaceId)) continue;
    existingIds.add(session.workspaceId);
    additions.push({
      id: session.workspaceId,
      label: `Project ${session.workspaceId}`,
      shortLabel: session.workspaceId,
    });
  }

  return additions.length === 0 ? workspaces : [...workspaces, ...additions];
}

function previewCandidatesFromSessions(sessions: SessionTile[]): PreviewUrlCandidate[] {
  return sessions.reduce<PreviewUrlCandidate[]>((candidates, session) => {
    if (!session.initialBuffer) return candidates;
    const seenAt = session.lastOutputAt ?? session.lastActivityAt ?? session.createdAt;

    return recordPreviewUrlsFromText(candidates, {
      workspaceId: session.workspaceId,
      sessionId: session.id,
      sessionTitle: session.title,
      text: session.initialBuffer,
      ...(seenAt === undefined ? {} : { seenAt }),
    });
  }, []);
}

function mergeSnapshotActivityEvents(
  currentEvents: SessionActivityEvent[] | undefined,
  snapshotEvents: SessionActivityEvent[] | undefined,
): SessionActivityEvent[] | undefined {
  if (snapshotEvents === undefined) return currentEvents;
  if (currentEvents === undefined) return snapshotEvents;

  const mergedByKey = new Map<string, SessionActivityEvent>();
  for (const event of [...snapshotEvents, ...currentEvents]) {
    const key = event.id || `${event.kind}:${event.title}:${event.detail}:${event.at}`;
    const previous = mergedByKey.get(key);
    if (!previous || previous.at <= event.at) {
      mergedByKey.set(key, event);
    }
  }

  return Array.from(mergedByKey.values())
    .sort((left, right) => left.at - right.at)
    .slice(-40);
}

function maxDefinedTimestamp(...values: Array<number | undefined>): number | undefined {
  const definedValues = values.filter((value): value is number => value !== undefined);
  return definedValues.length > 0 ? Math.max(...definedValues) : undefined;
}

function mergeSessionInitialBuffer(
  currentBuffer: string | undefined,
  incomingBuffer: string | undefined,
): string | undefined {
  if (currentBuffer === undefined) return incomingBuffer;
  if (incomingBuffer === undefined) return currentBuffer;
  if (currentBuffer === incomingBuffer) return incomingBuffer;
  if (incomingBuffer.includes(currentBuffer)) return incomingBuffer;
  if (currentBuffer.includes(incomingBuffer)) return currentBuffer;
  if (incomingBuffer.endsWith(currentBuffer)) return incomingBuffer;
  if (currentBuffer.endsWith(incomingBuffer)) return currentBuffer;

  const maxOverlap = Math.min(currentBuffer.length, incomingBuffer.length);
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    if (currentBuffer.endsWith(incomingBuffer.slice(0, overlap))) {
      return `${currentBuffer}${incomingBuffer.slice(overlap)}`;
    }
  }

  return incomingBuffer.length >= currentBuffer.length ? incomingBuffer : currentBuffer;
}

function workspaceRootPath(state: WorkspaceStateSnapshot | null, workspaceId: string): string {
  return state?.workspaces.find((workspace) => workspace.id === workspaceId)?.rootPath ?? "";
}

function createScratchWorkspaceState(workspaces: Workspace[], heldIds: string[]): WorkspaceStateSnapshot {
  const usedIds = new Set([...workspaces.map((workspace) => workspace.id), ...heldIds]);
  let index = workspaces.length + 1;
  let id = `W${index}`;

  while (usedIds.has(id)) {
    index += 1;
    id = `W${index}`;
  }

  const workspace: Workspace = {
    id,
    label: `Project ${index}`,
    shortLabel: id,
  };

  return {
    workspaces: [...workspaces, workspace],
    activeWorkspaceId: workspace.id,
  };
}

function omitWorkspaceRecord<T>(record: Record<string, T>, workspaceId: string): Record<string, T> {
  if (!(workspaceId in record)) return record;
  const next = { ...record };
  delete next[workspaceId];
  return next;
}

function withFreshRoot(workspace: Workspace, latest: Pick<Workspace, "gitBranch" | "rootStatus"> | undefined): Workspace {
  if (!latest) return workspace;
  const { gitBranch: _branch, rootStatus: _status, ...rest } = workspace;
  return {
    ...rest,
    ...(latest.gitBranch === undefined ? {} : { gitBranch: latest.gitBranch }),
    ...(latest.rootStatus === undefined ? {} : { rootStatus: latest.rootStatus }),
  };
}

function workspacePlanContext(
  workspace: Workspace,
  sessions: SessionTile[],
  dispatchTarget?: DispatchTargetSnapshot,
): AlfredWorkspaceContext {
  const contextSessions =
    dispatchTarget?.kind === "session" ? sessions.filter((session) => session.id === dispatchTarget.id) : sessions;
  return {
    id: workspace.id,
    label: workspace.label,
    ...(workspace.rootPath === undefined ? {} : { rootPath: workspace.rootPath }),
    ...(workspace.gitBranch === undefined ? {} : { gitBranch: workspace.gitBranch }),
    ...(workspace.missionBrief === undefined ? {} : { missionBrief: workspace.missionBrief }),
    ...(contextSessions.length === 0
      ? {}
      : {
          sessions: contextSessions.slice(0, 8).map((session) => {
            const command = [session.command, ...(session.args ?? [])].filter(Boolean).join(" ");
            return {
              title: session.title,
              kind: session.agentKind ?? "shell",
              status: sessionState(session).label,
              ...(session.cwd ? { cwd: session.cwd } : {}),
              ...(command ? { command } : {}),
            };
          }),
        }),
  };
}

/**
 * The one clock every surface reads a session's state from, so the rail, the deck, Details and Needs you
 * never disagree. It ticks every 5 s for ages and decaying busy states, and at the moment an approval
 * stops being masked by recent output.
 */
/** The agents an update restart stopped go back to their own conversations, as Resume would take them. */
function resumeAfterUpdateRestart(sessions: SessionTile[], ids: string[]): SessionTile[] {
  return ids.reduce((current, id) => {
    const session = current.find((item) => item.id === id);
    // Without its conversation's id it would take the project's latest, which may be another session's.
    if (!session?.resumeTarget || !session.command || !canRelaunchRestoredSession(session) || !sessionRelaunchSafety(session).safe) return current;
    return appendSessionActivity(relaunchRestoredSession(current, id), id, {
      kind: "lifecycle",
      title: "Resuming session",
      detail: "Resumed after the update restart",
    });
  }, sessions);
}

/** How long no agent may work before a waiting restart goes ahead. */
const RESTART_QUIET_MS = 3_000;

function useSessionClock(sessions: SessionTile[]): number {
  const [now, setNow] = useState(() => Date.now());
  const revealAt = nextApprovalRevealAt(sessions, now);
  useEffect(() => {
    const nextAt = Math.min(now + 5_000, revealAt ?? Infinity);
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, nextAt - Date.now()));
    return () => clearTimeout(timer);
  }, [now, revealAt]);
  return now;
}

function workspaceDetail(workspace: Workspace): string {
  const location = workspace.rootPath ? shortenPath(workspace.rootPath) : "local project";
  return workspace.gitBranch ? `${location} on ${workspace.gitBranch}` : location;
}

function activeAccessibleDismissalOwner(root: HTMLElement): HTMLElement | null {
  const owners = Array.from(root.querySelectorAll<HTMLElement>(ACCESSIBLE_DISMISSAL_OWNER_SELECTOR));
  return owners.filter((owner) => {
    if (owner.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
    const style = window.getComputedStyle(owner);
    return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse";
  }).at(-1) ?? null;
}

function mergeLiveSessions(sessions: SessionTile[], liveSessions: SessionTile[]): SessionTile[] {
  const liveById = new Map(liveSessions.map((session) => [session.id, session]));
  const existingIds = new Set(sessions.map((session) => session.id));
  const merged = sessions.map((session) => {
    const liveSession = liveById.get(session.id);
    if (!liveSession) return session;

    const mergedInitialBuffer = mergeSessionInitialBuffer(session.initialBuffer, liveSession.initialBuffer);
    const mergedActivityEvents = mergeSnapshotActivityEvents(session.activityEvents, liveSession.activityEvents);
    const mergedLastActivityAt = maxDefinedTimestamp(
      session.lastActivityAt,
      liveSession.lastActivityAt,
      mergedActivityEvents?.at(-1)?.at,
    );
    const mergedLastOutputAt = maxDefinedTimestamp(session.lastOutputAt, liveSession.lastOutputAt);

    return {
      ...liveSession,
      // The main process sends these again only when they change, so a list read before the last change keeps them.
      ...(liveSession.agentSignal === undefined && session.agentSignal !== undefined ? { agentSignal: session.agentSignal } : {}),
      ...(liveSession.shellBusy === undefined && session.shellBusy !== undefined ? { shellBusy: session.shellBusy } : {}),
      // Read off the terminal here, so the main process never sends it.
      ...(session.startScreen ? { startScreen: session.startScreen } : {}),
      ...(session.promptSubmitted ? { promptSubmitted: true } : {}),
      ...(mergedInitialBuffer === undefined ? {} : { initialBuffer: mergedInitialBuffer }),
      ...(mergedActivityEvents === undefined ? {} : { activityEvents: mergedActivityEvents }),
      ...(mergedLastActivityAt === undefined ? {} : { lastActivityAt: mergedLastActivityAt }),
      ...(mergedLastOutputAt === undefined ? {} : { lastOutputAt: mergedLastOutputAt }),
    };
  });
  const additions = liveSessions.filter((session) => !existingIds.has(session.id));

  return [...merged, ...additions];
}

/** The project folder a session ran in: the repo around an agent's worktree inside it, else the folder itself. */
function projectRootOf(cwd: string): string {
  return cwd.replace(/\/\.(?:claude\/)?worktrees\/[^/]+\/?$/, "");
}
