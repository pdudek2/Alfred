import { usePreferences, shortcutLabel, textOptions } from "../preferences";
import type { PaneLayout } from "../../shared/pane-layout";
import { singlePane, togglePin } from "../pane-layout";
import { PaneDivider, paneGrid, paneSide, startPaneDrag, usePaneDrop } from "./PaneControls";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { Check, ChevronDown, Ellipsis, Maximize2, Minimize2, Minus, Pin, PinOff, Plus } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type FocusEvent as ReactFocusEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { activitySentence, pendingApproval, sessionExitSentence, waitingSentence } from "../../shared/activity-presentation";
import { pendingRuntimeBlocker } from "../../shared/session-activity";
import { getDesktopPathForFile, getDesktopTerminalApi, getDesktopWorkspaceApi } from "../desktop-api";
import { dragTerminalSelection } from "../context-drag";
import { droppedPathsText } from "../dropped-paths";
import { codexSentMessagesAt, imagePathFromLink, imagePathsInLine, imagePlaceholdersInLine } from "../terminal-image-links";
import {
  canRelaunchRestoredSession,
  isGeneratedSessionTitle,
  type SessionTile,
} from "../session-state";
import { isRestartable, sessionState, type LocalTerminalStatus } from "../session-status";
import { sessionAgeLabel, sessionAgeTitle, sessionStripLabel } from "../session-time";
import {
  agentStartScreen,
  agentStartScreenSentence,
  watchesAgentStartScreen,
  type AgentStartScreen,
} from "../agent-start-screen";
import { isAgentTile, sessionTileKind, tileKindMeta } from "../tile-kind";
import { TileKindIcon } from "../tile-kind-icon";
import type { WorkspaceRootStatus } from "../../shared/workspace-ipc";
import type {
  TerminalCreateRequest,
  TerminalCreateResult,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalSessionId,
  TerminalSessionSnapshot,
} from "../../shared/terminal-ipc";
import { shortenPath } from "../path-display";
import { sessionRelaunchSafety } from "../relaunch-safety";
import { restoredSessionActionLabel, restoredSessionActionTitle } from "../restored-session-action";
import { sessionPresentationTitle } from "../../shared/session-presentation";
import { deckAgentSessions, deckFocusSession, drawerSessions, isWorkSession } from "../session-scope";
import { ColumnResizeHandle } from "./ColumnResizeHandle";
import { pathsReferToSameLocation, workTreeFolderLabel } from "../workspace-path-matching";
import { normalizeSessionTitle, stripTerminalControlSequencesWithRemainder, titleFromPrompt } from "../../shared/session-title";
import { ghosttyVesperTerminalProfile } from "../terminal-visual-profile";
import { ChromeMenu, type ChromeMenuItem } from "./ChromeMenu";
import { SessionStatusGlyph } from "./SessionStatusGlyph";
import { externalTerminalLabel } from "./WorkspaceActionsMenu";
import { moveTabFocus } from "../tab-keys";
import { DEFAULT_DRAWER_HEIGHT, MAX_DRAWER_HEIGHT, MIN_DRAWER_HEIGHT } from "../../shared/layout-ipc";
import { AGENT_LABELS, isCodingAgentKind, isDeepSeekLaunch, launchedAgent } from "../../shared/agent-command";
import { ATTACHABLE_IMAGE_PATH } from "../../shared/workspace-ipc";
import type { PanelFile } from "../page-panel-state";

const MIN_TERMINAL_FIT_HEIGHT = 48;
const MIN_TERMINAL_FIT_WIDTH = 80;
const MAX_CAPTURED_AGENT_INPUT = 512;

type AgentTitleInputCapture = {
  buffer: string;
  title?: string;
  terminalControlCarry?: string;
};

function captureAgentTitleInput(state: AgentTitleInputCapture, data: string): AgentTitleInputCapture {
  // ponytail: mirrors ordinary typing/backspace only; prefer runtime thread metadata if agents expose it later.
  let nextBuffer = state.buffer;
  const stripped = stripTerminalControlSequencesWithRemainder(`${state.terminalControlCarry ?? ""}${data}`);
  const visibleData = stripped.text;

  for (const character of visibleData) {
    if (character === "\r" || character === "\n") {
      const title = titleFromPrompt(nextBuffer);
      return title ? { buffer: "", title } : { buffer: "" };
    }
    if (character === "\x7f" || character === "\b") {
      nextBuffer = nextBuffer.slice(0, -1);
      continue;
    }
    if (character === "\x03" || character === "\x15") {
      nextBuffer = "";
      continue;
    }
    if (character >= " ") {
      nextBuffer = `${nextBuffer}${character}`.slice(-MAX_CAPTURED_AGENT_INPUT);
    }
  }

  return {
    buffer: nextBuffer,
    ...(stripped.remainder ? { terminalControlCarry: stripped.remainder } : {}),
  };
}

export type TerminalStartAttempt = { readonly workspaceId: string };

type TerminalSplit = {
  replaced: { by: string; title: string; undo: () => void; dismiss: () => void } | null;
  layout: PaneLayout;
  panes: SessionTile[];
  workspaces: readonly { id: string; label: string; rootPath?: string | undefined; gitBranch?: string | undefined }[];
  update: (next: PaneLayout) => void;
  resize: (next: PaneLayout) => void;
  remove: (id: string) => void;
};

type TerminalDeskProps = {
  split?: TerminalSplit | null;
  dropAnchor?: string | undefined;
  onDropPane?: (next: PaneLayout) => void;
  activeWorkspaceId: string;
  armedRecoverySessionIds: Set<string>;
  /** The app's one session clock, shared with every other surface. */
  now: number;
  /** The shell drawer under the deck: shown or hidden, its selected shell, and its height. */
  drawerOpen: boolean;
  drawerSessionId: string | null;
  drawerHeight: number;
  /** Bumped to hand the keyboard to the drawer's selected shell. */
  drawerFocusRequestKey: number;
  onDrawerHeightChange: (height: number) => void;
  onNewShell: () => void;
  onHideDrawer: () => void;
  onSelectDrawerSession: (sessionId: string) => void;
  /** With no agent on the deck, an open file takes the deck's place above the drawer. */
  filePane?: ReactNode;
  selectedSessionId: string | null;
  sessions: SessionTile[];
  /** False until the saved sessions are in; an empty deck says nothing before then. */
  sessionsLoaded: boolean;
  surfaceActive: boolean;
  terminalFocusRequestKey: number;
  onOpenFile: (sessionId: string, file: PanelFile) => void;
  workspaceGitBranch?: string | undefined;
  workspaceLabel: string;
  workspaceRootPath?: string | undefined;
  workspaceRootStatus?: WorkspaceRootStatus | undefined;
  onBindWorkspace: () => void;
  onCloseSession: (sessionId: string) => void;
  onContinueRestoredSession: (sessionId: string) => void;
  onOpenExternalTerminal: (cwd: string) => Promise<boolean>;
  onOpenHistory: () => void;
  onRestartSession: (sessionId: string) => void;
  onRuntimeSessionFailed: (tileId: string, attempt: TerminalStartAttempt, reason?: string) => void;
  onRuntimeSessionExited: (event: TerminalExitEvent) => void;
  onRuntimeSessionOutput: (event: TerminalDataEvent) => void;
  onRuntimeSessionReplayBuffer: (sessionId: string, runtimeId: TerminalSessionId, buffer: string) => void;
  onRuntimeSessionStartScreen: (sessionId: string, startScreen: AgentStartScreen | null) => void;
  onRuntimeSessionSnapshot: (sessionId: string, snapshot: TerminalSessionSnapshot) => void;
  onRuntimeSessionReady: (tileId: string, attempt: TerminalStartAttempt, runtime: TerminalCreateResult) => void;
  onRuntimeSessionStarting: (tileId: string, attempt: TerminalStartAttempt) => boolean;
  onRuntimeSessionUnavailable: (tileId: string) => void;
  onRenameSession: (sessionId: string, title: string, byYou?: boolean) => void;
  onSelectSession: (sessionId: string) => void;
  planLine?: ReactNode;
  /** The project preview while it is open and no agent is on the deck: it takes the deck's place above the drawer. */
  previewPane?: ReactNode;
  /** The top bar's place beside the breadcrumb, where the focused session shows who runs it and its menu. */
  sessionMetaSlot?: HTMLElement | null;
};

export function TerminalDesk({
  split, dropAnchor, onDropPane,
  activeWorkspaceId,
  armedRecoverySessionIds,
  now,
  drawerOpen,
  drawerSessionId,
  drawerHeight,
  drawerFocusRequestKey,
  onDrawerHeightChange,
  onNewShell,
  onHideDrawer,
  onSelectDrawerSession,
  filePane,
  selectedSessionId,
  sessions,
  sessionsLoaded,
  surfaceActive,
  terminalFocusRequestKey,
  onOpenFile,
  workspaceGitBranch,
  workspaceLabel,
  workspaceRootPath,
  workspaceRootStatus,
  onBindWorkspace,
  onCloseSession,
  onContinueRestoredSession,
  onOpenExternalTerminal,
  onOpenHistory,
  onRestartSession,
  onRuntimeSessionFailed,
  onRuntimeSessionExited,
  onRuntimeSessionOutput,
  onRuntimeSessionReplayBuffer,
  onRuntimeSessionStartScreen,
  onRuntimeSessionSnapshot,
  onRuntimeSessionReady,
  onRuntimeSessionStarting,
  onRuntimeSessionUnavailable,
  onRenameSession,
  onSelectSession,
  planLine,
  previewPane,
  sessionMetaSlot = null,
}: TerminalDeskProps) {
  const { prefs } = usePreferences();
  const layout = split?.layout;
  const multiple = !!layout && layout.ids.length > 1;
  const drop = usePaneDrop(multiple ? layout : dropAnchor ? singlePane(dropAnchor) : undefined, next => {
    if (next.ids.every(id => sessions.some(s => s.id === id && s.stage === "live" && (s.runtimeStatus === "live" || layout?.ids.includes(id))))) onDropPane?.(next);
  });
  const gridColumnRef = useRef<HTMLDivElement | null>(null);
  const activeSessions = sessions.filter(
    (session) => session.workspaceId === activeWorkspaceId && isWorkSession(session),
  );
  const asleepSessions = sessions.filter(
    (session) => session.workspaceId === activeWorkspaceId && session.runtimeStatus === "restored",
  );
  const workspaceUnavailable = workspaceRootStatus === "missing";
  const liveSessions = deckAgentSessions(sessions, activeWorkspaceId);
  const shells = drawerSessions(sessions, activeWorkspaceId).filter(s => !layout?.ids.includes(s.id));
  const drawerSession = drawerOpen ? shells.find((session) => session.id === drawerSessionId) ?? shells[0] ?? null : null;
  const hasDrafts = !workspaceUnavailable && activeSessions.some((session) => session.stage === "staged");
  const draftSelected = activeSessions.some((session) => session.id === selectedSessionId && session.stage === "staged");
  const focusSession = split?.panes.find(s => s.id === selectedSessionId) ?? deckFocusSession(liveSessions, selectedSessionId);
  const renderedSessions = sessions.filter(s => s.stage === "live" && (isWorkSession(s) || layout?.ids.includes(s.id)));
  // A draft opened in Details must not hand the selection (and terminal focus) to a live tile.
  const inspectedSession = draftSelected && !split ? null : focusSession;

  useEffect(() => {
    const column = gridColumnRef.current;
    if (!column) return;

    const handleWheel = (event: WheelEvent) => {
      const scrollbarWidth = Math.max(8, column.offsetWidth - column.clientWidth);
      if (event.clientX < column.getBoundingClientRect().right - scrollbarWidth) event.preventDefault();
    };
    column.addEventListener("wheel", handleWheel, { passive: false });
    return () => column.removeEventListener("wheel", handleWheel);
  }, []);

  return (
    <section className="terminal-stage headerless" aria-label="terminals">
      <div className="terminal-stage-body">
        <div ref={gridColumnRef} className="terminal-grid-column">
          {hasDrafts && planLine}
          <div className={`terminal-grid ${multiple ? "has-pair" : ""} ${drawerOpen ? "has-drawer" : ""}`}
            data-count={layout?.ids.length} data-stacked={layout?.stacked || undefined} data-trio={layout?.trio} data-maximized={layout?.maximized || undefined}
            style={paneGrid(layout)} data-testid="terminal-grid" {...drop.handlers}>
          {multiple && !layout.maximized && layout.trio !== "columns" && split && <>
            {!layout.stacked && <PaneDivider axis="x" layout={layout} update={split.resize} />}
            {(layout.stacked || layout.ids.length > 2) && <PaneDivider axis="y" layout={layout} update={split.resize} />}
          </>}
          {drop.preview}
          {/* With no agent, Preview or an open file takes the deck's place above the drawer. */}
          {sessionsLoaded && !split && liveSessions.length === 0 && (previewPane || filePane ? (
            <div className="terminal-deck-pane">{previewPane}{filePane}</div>
          ) : (
            <EmptyWorkspaceState
              armedSessionIds={armedRecoverySessionIds}
              asleepSessions={asleepSessions}
              hasDrafts={hasDrafts}
              hasShells={shells.length > 0}
              onBindWorkspace={onBindWorkspace}
              onOpenHistory={onOpenHistory}
              onResumeSession={onContinueRestoredSession}
              workspaceLabel={workspaceLabel}
              workspaceRootPath={workspaceRootPath}
              workspaceRootStatus={workspaceRootStatus}
            />
          ))}
          {drawerOpen && (
            <div className="shell-drawer-head" role="group" aria-label="Shell drawer">
              <ColumnResizeHandle
                label="Resize shell drawer"
                edge="top"
                cssVariable="--drawer-height"
                width={drawerHeight}
                min={MIN_DRAWER_HEIGHT}
                max={MAX_DRAWER_HEIGHT}
                initial={DEFAULT_DRAWER_HEIGHT}
                room={drawerRoom}
                onChange={onDrawerHeightChange}
              />
              <div className="shell-drawer-tabs" role="tablist" aria-label="Shells" onKeyDown={moveTabFocus}>
                {shells.map((shell) => {
                  const state = sessionState(shell, "ready", now);
                  const selected = shell.id === drawerSession?.id;
                  const port = servingPort(shell.servingUrl);
                  return (
                    <button
                      type="button"
                      role="tab"
                      key={shell.id}
                      id={`shell-tab-${shell.id}`}
                      aria-selected={selected}
                      aria-controls={selected ? SHELL_DRAWER_PANEL_ID : undefined}
                      tabIndex={selected ? 0 : -1}
                      data-session-id={shell.id}
                      onClick={() => onSelectDrawerSession(shell.id)}
                    >
                      <SessionStatusGlyph kind={state.kind} label={state.label} size={12} />
                      <span className="shell-drawer-tab-title">{shell.title}</span>
                      {port && <span className="shell-drawer-tab-port">:{port}</span>}
                    </button>
                  );
                })}
              </div>
              <button type="button" className="shell-drawer-new" aria-label="New shell" title="New shell" onClick={onNewShell}>
                <Plus aria-hidden="true" size={14} />
              </button>
              <button type="button" className="shell-drawer-new shell-drawer-hide" aria-label="Hide shells" title={"Hide shells (" + shortcutLabel(prefs.keys.drawer) + ")"} onClick={onHideDrawer}>
                <ChevronDown aria-hidden="true" size={14} />
              </button>
            </div>
          )}
          {renderedSessions.map((session) => {
            // Every live terminal stays mounted; switching focus, project or drawer tab only hides it.
            const placed = !!layout && layout.ids.includes(session.id);
            const visible = placed && (!layout.maximized || session.id === layout.focus);
            const project = placed && split ? split.workspaces.find(w => w.id === session.workspaceId) : undefined;
            const workspaceHidden = !placed && session.workspaceId !== activeWorkspaceId;
            const inDrawer = !workspaceHidden && session.id === drawerSession?.id;
            const layoutHidden = !workspaceHidden && !inDrawer && (layout ? !visible : session.id !== focusSession?.id);
            return (
              <ManualTerminalTile
                cwd={session.cwd}
                createdAt={session.createdAt}
                endedAt={session.endedAt}
                exitCode={session.exitCode}
                exitReason={session.exitReason}
                key={session.id}
                now={now}
                sessionKey={session.id}
                runtimeId={session.runtimeId}
                runtimeStatus={session.runtimeStatus}
                relaunchArmed={armedRecoverySessionIds.has(session.id)}
                workspaceId={session.workspaceId}
                workspaceGitBranch={project ? project.gitBranch : workspaceGitBranch}
                workspaceRootPath={project ? project.rootPath : workspaceRootPath}
                pane={placed && split && multiple ? {
                  side: paneSide(layout, session.id),
                  project: project?.label ?? session.workspaceId,
                  pin: () => split.update(togglePin(layout, session.id)),
                  zoom: () => split.update({ ...layout, focus: session.id, maximized: !layout.maximized }),
                  maximized: layout.maximized,
                  remove: () => split.remove(session.id),
                  replaced: split.replaced?.by === session.id ? split.replaced : null,
                } : null}
                workTree={session.workTree}
                title={session.title}
                layoutHidden={layoutHidden}
                workspaceHidden={workspaceHidden}
                pinned={placed && layout.pinned.includes(session.id)}
                inDrawer={inDrawer}
                drawerFocusRequestKey={inDrawer ? drawerFocusRequestKey : 0}
                sessionMetaSlot={sessionMetaSlot}
                source={session.source}
                agentKind={session.agentKind}
                detectedAgentKind={session.detectedAgentKind}
                watchesStartScreen={watchesAgentStartScreen(session)}
                startScreen={session.startScreen}
                launchPreflight={session.launchPreflight}
                command={session.command}
                args={session.args}
                promptSubmitted={session.promptSubmitted}
                resumeTarget={session.resumeTarget}
                parentSessionId={session.parentSessionId}
                resumeMode={session.resumeMode}
                initialBuffer={session.initialBuffer}
                activityEvents={session.activityEvents}
                lastOutputAt={session.lastOutputAt}
                agentSignal={session.agentSignal}
                shellBusy={session.shellBusy}
                selected={inspectedSession?.id === session.id}
                surfaceActive={surfaceActive}
                terminalFocusRequestKey={terminalFocusRequestKey}
                onOpenFile={(file) => onOpenFile(session.id, file)}
                onClose={() => onCloseSession(session.id)}
                onContinueRestoredSession={() => onContinueRestoredSession(session.id)}
                onRestartSession={() => onRestartSession(session.id)}
                onSelectSession={placed && split ? () => { if (multiple) split.update({ ...layout, focus: session.id }); }
                  : inDrawer ? () => {} : () => onSelectSession(session.id)}
                onRuntimeSessionFailed={onRuntimeSessionFailed}
                onRuntimeSessionExited={onRuntimeSessionExited}
                onRuntimeSessionOutput={onRuntimeSessionOutput}
                onRuntimeSessionReplayBuffer={onRuntimeSessionReplayBuffer}
                onRuntimeSessionStartScreen={onRuntimeSessionStartScreen}
                onRuntimeSessionSnapshot={onRuntimeSessionSnapshot}
                onRuntimeSessionReady={onRuntimeSessionReady}
                onRuntimeSessionStarting={onRuntimeSessionStarting}
                onRuntimeSessionUnavailable={onRuntimeSessionUnavailable}
                onOpenExternalTerminal={onOpenExternalTerminal}
                onRenameSession={onRenameSession}
              />
            );
          })}
          </div>
        </div>
      </div>
    </section>
  );
}

const ASLEEP_ROW_LIMIT = 5;
const SHELL_DRAWER_PANEL_ID = "shell-drawer-panel";
/** The deck keeps this much height when the drawer is dragged up. */
const MIN_DECK_HEIGHT = 160;

function drawerRoom(handle: HTMLElement): number {
  return (handle.closest(".terminal-grid")?.getBoundingClientRect().height ?? MAX_DRAWER_HEIGHT) - MIN_DECK_HEIGHT;
}

function servingPort(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).port || null;
  } catch {
    return null;
  }
}

function EmptyWorkspaceState({
  armedSessionIds,
  asleepSessions,
  hasDrafts,
  hasShells,
  onOpenHistory,
  onBindWorkspace,
  onResumeSession,
  workspaceLabel,
  workspaceRootPath,
  workspaceRootStatus,
}: {
  armedSessionIds: Set<string>;
  asleepSessions: SessionTile[];
  hasDrafts: boolean;
  hasShells: boolean;
  onOpenHistory: () => void;
  onBindWorkspace: () => void;
  onResumeSession: (sessionId: string) => void;
  workspaceLabel: string;
  workspaceRootPath?: string | undefined;
  workspaceRootStatus?: WorkspaceRootStatus | undefined;
}) {
  const bound = Boolean(workspaceRootPath);
  const missing = workspaceRootStatus === "missing";
  const asleep = missing ? [] : asleepSessions;
  const copy = missing
    ? `Folder unavailable${workspaceRootPath ? `: ${shortenPath(workspaceRootPath)}` : ""}. Choose the folder again. Draft work stays parked until you reconnect this project.`
    : hasDrafts
      ? "Launch the plan above, or start a session below."
      : asleep.length > 0
        ? "Start a session below, or pick up where you left off."
        : hasShells
          ? `No agent works in ${workspaceLabel}. Its shells are in the drawer.`
          : bound
          ? "Start a session below. Each one runs in its own terminal here."
          : "Start a session below, or choose a project folder when repository context matters.";

  return (
    <div
      className="terminal-empty-state"
      role="status"
      aria-label={missing ? "Unavailable project folder" : "Empty project"}
    >
      <div className="terminal-empty-copy">
        <strong>{missing ? `Reconnect ${workspaceLabel}` : hasShells ? "No agent is running" : "Nothing is running"}</strong>
        <p>{copy}</p>
      </div>
      {(missing || !bound) && (
        <div className="terminal-empty-actions">
          <button type="button" className={missing ? "terminal-empty-primary-action" : undefined} onClick={onBindWorkspace}>
            Choose folder
          </button>
        </div>
      )}
      {!missing && (
        <AsleepSessionList
          armedSessionIds={armedSessionIds}
          asleepSessions={asleepSessions}
          onOpenHistory={onOpenHistory}
          onResumeSession={onResumeSession}
        />
      )}
    </div>
  );
}

/** The project's asleep sessions, newest first; the rest are a click away in History. */
function AsleepSessionList({
  armedSessionIds,
  asleepSessions,
  onOpenHistory,
  onResumeSession,
}: {
  armedSessionIds: Set<string>;
  asleepSessions: SessionTile[];
  onOpenHistory: () => void;
  onResumeSession: (sessionId: string) => void;
}) {
  const asleep = [...asleepSessions].sort((a, b) => asleepSessionAt(b) - asleepSessionAt(a));
  const shownAsleep = asleep.slice(0, ASLEEP_ROW_LIMIT);
  const hiddenAsleepCount = asleep.length - shownAsleep.length;
  if (shownAsleep.length === 0) return null;
  return (
    <section className="terminal-empty-asleep" aria-label="Asleep sessions">
      <h3>Asleep</h3>
      <ul>
        {shownAsleep.map((session) => {
          const kindLabel = asleepSessionKindLabel(session);
          const title = sessionPresentationTitle(session.title, `${kindLabel} session`);
          const age = sessionAgeLabel(asleepSessionAt(session) || undefined);
          const safety = sessionRelaunchSafety(session);
          const armed = armedSessionIds.has(session.id);
          const actionLabel = restoredSessionActionLabel(session, !safety.safe, armed);
          return (
            <li key={session.id} data-session-id={session.id}>
              <SessionStatusGlyph kind="asleep" label="Asleep" />
              <span className="terminal-empty-asleep-title">{title}</span>
              <span className="terminal-empty-asleep-meta">
                {age ? `${kindLabel}, ${age === "now" ? "just now" : `${age} ago`}` : kindLabel}
              </span>
              {canRelaunchRestoredSession(session) && (
                <button
                  type="button"
                  aria-label={`${actionLabel}: ${title}`}
                  title={safety.safe ? restoredSessionActionTitle(session) : safety.reason}
                  onClick={() => onResumeSession(session.id)}
                >
                  {actionLabel}
                </button>
              )}
              {!safety.safe && armed && (
                <small className="terminal-empty-asleep-warning">{`Review before resuming: ${safety.reason}.`}</small>
              )}
            </li>
          );
        })}
      </ul>
      {hiddenAsleepCount > 0 && (
        <button type="button" className="terminal-empty-asleep-more" onClick={onOpenHistory}>
          {`${hiddenAsleepCount} more in History`}
        </button>
      )}
    </section>
  );
}

// Not lastActivityAt: arming a resume logs activity, and the row must not jump.
function asleepSessionAt(session: SessionTile): number {
  return session.lastOutputAt ?? session.createdAt ?? 0;
}

function asleepSessionKindLabel(session: SessionTile): string {
  if (isDeepSeekLaunch(session.command, session.args)) return "DeepSeek";
  const agent = launchedAgent(session);
  return agent ? AGENT_LABELS[agent] : "Terminal";
}

function resumeButtonLabel(unsafe: boolean, armed: boolean): string {
  if (!unsafe) return "Resume";
  return armed ? "Confirm resume" : "Review resume";
}

type RestoredSessionButtonSession = {
  agentKind?: SessionTile["agentKind"] | undefined;
  args?: string[] | undefined;
  command?: string | undefined;
  resumeMode?: SessionTile["resumeMode"] | undefined;
  resumeTarget?: SessionTile["resumeTarget"] | undefined;
};

function restoredSessionButtonLabel(
  session: RestoredSessionButtonSession,
  unsafe: boolean,
  armed: boolean,
): string {
  const codexAgent = session.agentKind === "codex" || session.command === "codex";
  if (!codexAgent) return restoredSessionActionLabel(session, unsafe, armed);

  const conversation = codexResumeModeForLabel(session) === "latest" ? "latest Codex conversation" : "this Codex conversation";
  if (!unsafe) return `Resume ${conversation}`;
  return armed ? `Confirm resume ${conversation}` : `Review resume ${conversation}`;
}

function restoredSessionButtonTitle(session: RestoredSessionButtonSession): string {
  const codexAgent = session.agentKind === "codex" || session.command === "codex";
  if (!codexAgent) return restoredSessionActionTitle(session);

  return codexResumeModeForLabel(session) === "latest"
    ? "Resume latest Codex conversation"
    : "Resume this Codex conversation";
}

function codexResumeModeForLabel(session: RestoredSessionButtonSession): "exact" | "latest" {
  return session.resumeMode ?? (session.resumeTarget ? "exact" : "latest");
}

function terminalHostHasStableGeometry(container: HTMLElement): boolean {
  if (!container.isConnected) return false;
  const rect = container.getBoundingClientRect();
  return rect.width >= MIN_TERMINAL_FIT_WIDTH && rect.height >= MIN_TERMINAL_FIT_HEIGHT;
}

function usableTerminalDimensions(dimensions: { cols: number; rows: number } | undefined): dimensions is {
  cols: number;
  rows: number;
} {
  return Boolean(
    dimensions &&
      Number.isFinite(dimensions.cols) &&
      Number.isFinite(dimensions.rows) &&
      dimensions.cols >= 2 &&
      dimensions.rows >= 1,
  );
}

function ManualTerminalTile({
  cwd,
  createdAt,
  endedAt,
  exitCode,
  exitReason,
  now,
  agentKind,
  detectedAgentKind,
  launchPreflight,
  activityEvents,
  initialBuffer,
  lastOutputAt,
  agentSignal,
  shellBusy,
  relaunchArmed,
  onClose,
  onContinueRestoredSession,
  onRestartSession,
  onSelectSession,
  onRuntimeSessionFailed,
  onRuntimeSessionExited,
  onRuntimeSessionOutput,
  onRuntimeSessionReplayBuffer,
  onRuntimeSessionStartScreen,
  onRuntimeSessionSnapshot,
  onRuntimeSessionReady,
  onRuntimeSessionStarting,
  onRuntimeSessionUnavailable,
  onOpenExternalTerminal,
  onRenameSession,
  pane,
  pinned = false,
  inDrawer = false,
  drawerFocusRequestKey = 0,
  selected,
  surfaceActive,
  terminalFocusRequestKey,
  onOpenFile,
  runtimeId,
  runtimeStatus,
  sessionKey,
  source,
  workspaceId,
  workspaceGitBranch,
  workspaceRootPath,
  workTree,
  title,
  layoutHidden = false,
  workspaceHidden,
  sessionMetaSlot,
  command,
  args,
  promptSubmitted,
  resumeTarget,
  resumeMode,
  parentSessionId,
  watchesStartScreen,
  startScreen,
}: {
  cwd: string;
  createdAt?: number | undefined;
  endedAt?: number | undefined;
  exitCode?: number | undefined;
  exitReason?: SessionTile["exitReason"];
  now: number;
  agentKind?: SessionTile["agentKind"];
  detectedAgentKind?: SessionTile["detectedAgentKind"];
  watchesStartScreen: boolean;
  startScreen?: AgentStartScreen | undefined;
  launchPreflight?: SessionTile["launchPreflight"];
  activityEvents?: SessionTile["activityEvents"];
  initialBuffer?: string | undefined;
  lastOutputAt?: number | undefined;
  agentSignal?: SessionTile["agentSignal"] | undefined;
  shellBusy?: boolean | undefined;
  relaunchArmed: boolean;
  onClose: () => void;
  onContinueRestoredSession: () => void;
  onRestartSession: () => void;
  onSelectSession: () => void;
  onRuntimeSessionFailed: (tileId: string, attempt: TerminalStartAttempt, reason?: string) => void;
  onRuntimeSessionExited: (event: TerminalExitEvent) => void;
  onRuntimeSessionOutput: (event: TerminalDataEvent) => void;
  onRuntimeSessionReplayBuffer: (sessionId: string, runtimeId: TerminalSessionId, buffer: string) => void;
  onRuntimeSessionStartScreen: (sessionId: string, startScreen: AgentStartScreen | null) => void;
  onRuntimeSessionSnapshot: (sessionId: string, snapshot: TerminalSessionSnapshot) => void;
  onRuntimeSessionReady: (tileId: string, attempt: TerminalStartAttempt, runtime: TerminalCreateResult) => void;
  onRuntimeSessionStarting: (tileId: string, attempt: TerminalStartAttempt) => boolean;
  onRuntimeSessionUnavailable: (tileId: string) => void;
  onOpenExternalTerminal: (cwd: string) => Promise<boolean>;
  onRenameSession: (sessionId: string, title: string, byYou?: boolean) => void;
  pinned?: boolean | undefined;
  pane?: { side: string; project: string; remove: () => void; pin: () => void; zoom: () => void; maximized: boolean; replaced: TerminalSplit["replaced"] } | null;
  /** The drawer's selected shell, shown under its tabs. */
  inDrawer?: boolean;
  /** Bumped while the tile is in the drawer to give it the keyboard. */
  drawerFocusRequestKey?: number;
  selected: boolean;
  surfaceActive: boolean;
  terminalFocusRequestKey: number;
  onOpenFile: (file: PanelFile) => void;
  runtimeId?: TerminalSessionId | undefined;
  runtimeStatus?: SessionTile["runtimeStatus"] | undefined;
  sessionKey: string;
  source: SessionTile["source"];
  workspaceId: string;
  workspaceGitBranch?: string | undefined;
  workspaceRootPath?: string | undefined;
  workTree?: SessionTile["workTree"];
  title: string;
  layoutHidden?: boolean;
  workspaceHidden: boolean;
  sessionMetaSlot: HTMLElement | null;
  command?: string | undefined;
  args?: string[] | undefined;
  promptSubmitted?: boolean | undefined;
  resumeTarget?: SessionTile["resumeTarget"] | undefined;
  resumeMode?: SessionTile["resumeMode"] | undefined;
  parentSessionId?: string | undefined;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const agentTitleInputRef = useRef<AgentTitleInputCapture>({ buffer: "" });
  const lastResizeRef = useRef<{ id: TerminalSessionId; cols: number; rows: number } | null>(null);
  const sessionIdRef = useRef<TerminalSessionId | null>(null);
  const [status, setStatus] = useState<LocalTerminalStatus>("connecting");
  const statusRef = useRef<LocalTerminalStatus>("connecting");
  const fitAndResizeRef = useRef<(() => boolean) | null>(null);
  const scheduleRepaintRef = useRef<((passes?: number) => void) | null>(null);
  const tileHidden = workspaceHidden || layoutHidden;
  const previousTileHiddenRef = useRef(tileHidden);
  const previousSurfaceActiveRef = useRef(surfaceActive);
  const writeOutputRef = useRef<((data: string) => void) | null>(null);
  const watchesStartScreenRef = useRef(watchesStartScreen);
  watchesStartScreenRef.current = watchesStartScreen;
  const startScreenRef = useRef(startScreen);
  startScreenRef.current = startScreen;
  useEffect(() => {
    const wasHidden = previousTileHiddenRef.current;
    previousTileHiddenRef.current = tileHidden;
    if (wasHidden && !tileHidden) {
      scheduleRepaintRef.current?.(3);
    }
  }, [tileHidden]);
  const [resolvedCwd, setResolvedCwd] = useState<string>(cwd);
  const resolvedCwdRef = useRef(resolvedCwd);
  const openFileRef = useRef(onOpenFile);
  openFileRef.current = onOpenFile;
  resolvedCwdRef.current = resolvedCwd;
  const tileRef = useRef<HTMLElement>(null);
  const [hoveredImage, setHoveredImage] = useState<HoveredImage | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(title);
  const kind = sessionTileKind({ agentKind, detectedAgentKind, source, command, args });
  const kindMeta = tileKindMeta(kind);
  const restoredTranscript = runtimeStatus === "restored" && !runtimeId;
  const tileStatus = restoredTranscript ? "restored" : status;
  // The focused tile puts its details in the top bar.
  const focusBox = !workspaceHidden && !layoutHidden && !inDrawer && (!pane || selected);
  // A file dragged over a connected terminal: its path is pasted at the prompt on drop, as Ghostty does.
  const [fileDragOver, setFileDragOver] = useState(false);
  const fileDragDepthRef = useRef(0);
  const acceptsFileDrag = (event: ReactDragEvent) =>
    tileStatus === "ready" && event.dataTransfer.types.includes("Files");
  const endFileDrag = () => {
    fileDragDepthRef.current = 0;
    setFileDragOver(false);
  };
  const dropFiles = (event: ReactDragEvent) => {
    if (!acceptsFileDrag(event)) return;
    event.preventDefault();
    endFileDrag();
    const text = droppedPathsText(Array.from(event.dataTransfer.files, getDesktopPathForFile));
    if (!text) return;
    terminalRef.current?.paste(text);
    terminalRef.current?.focus();
  };
  const displaySession = {
    stage: "live",
    ...(agentKind === undefined ? {} : { agentKind }),
    ...(detectedAgentKind === undefined ? {} : { detectedAgentKind }),
    ...(command === undefined ? {} : { command }),
    ...(args === undefined ? {} : { args }),
    ...(promptSubmitted === undefined ? {} : { promptSubmitted }),
    ...(runtimeStatus === undefined ? {} : { runtimeStatus }),
    ...(lastOutputAt === undefined ? {} : { lastOutputAt }),
    ...(agentSignal === undefined ? {} : { agentSignal }),
    ...(shellBusy === undefined ? {} : { shellBusy }),
    ...(activityEvents === undefined ? {} : { activityEvents }),
    ...(startScreen === undefined ? {} : { startScreen }),
  } satisfies Parameters<typeof sessionState>[0];
  const displayStatus = sessionState(displaySession, tileStatus, now);
  const restartable = isRestartable(displayStatus, runtimeStatus);
  const discardableSession = displayStatus.kind === "asleep" || restartable;
  const relaunchCapable = canRelaunchRestoredSession({
    ...(resumeTarget === undefined ? {} : { resumeTarget }),
    cwd,
    source,
    ...(agentKind === undefined ? {} : { agentKind }),
    ...(command === undefined ? {} : { command }),
    ...(runtimeStatus === undefined ? {} : { runtimeStatus }),
  });
  const relaunchSafety = sessionRelaunchSafety({
    source,
    ...(agentKind === undefined ? {} : { agentKind }),
    ...(args === undefined ? {} : { args }),
    ...(command === undefined ? {} : { command }),
  });
  const relaunchNeedsReview = !relaunchSafety.safe;
  const restoredActionSession = { agentKind, args, command, resumeMode, resumeTarget };
  const restoredActionLabel = restoredSessionButtonLabel(
    restoredActionSession,
    relaunchNeedsReview,
    relaunchArmed,
  );
  const latestActivity = latestVisibleActivity(activityEvents);
  const stripLabel = runtimeStatus === "exited"
    ? sessionStripLabel("Ended", endedAt, now)
    : runtimeStatus === "error"
      ? sessionStripLabel("Failed", endedAt, now)
      : sessionStripLabel("Started", createdAt, now);
  const locationMatchesWorkspaceRoot = pathsReferToSameLocation(cwd, workspaceRootPath)
    && pathsReferToSameLocation(resolvedCwd, workspaceRootPath);
  // Where the session works: the agent's worktree and branch, a folder other than the project root, or the project's branch.
  const workTreeFolder = workTree ? workTreeFolderLabel(workTree.root, workspaceRootPath) : undefined;
  const locationLabel = workTree
    ? (workTreeFolder ? workTree.branch : workspaceGitBranch ?? workTree.branch) ?? null
    : locationMatchesWorkspaceRoot
      ? workspaceGitBranch ?? null
      : (resolvedCwd ? shortenPath(resolvedCwd) : "runtime cwd");
  const locationTitle = workTree ? workTree.root : locationMatchesWorkspaceRoot ? workspaceRootPath : resolvedCwd ?? "runtime cwd";
  const externalTerminalCwd = workTree?.root || resolvedCwd || cwd;
  const closeActionLabel = discardableSession ? "Discard" : "Close";
  const closeActionTitle = discardableSession ? "Discard this session" : "Close terminal";
  const runtimeBindingKey = runtimeId
    ?? (runtimeStatus === "starting" || runtimeStatus === "restored" ? runtimeStatus : "inactive");
  const runtimeMetadataRef = useRef({
    cwd,
    title,
    source,
    workspaceId,
    agentKind,
    detectedAgentKind,
    launchPreflight,
    command,
    args,
    resumeTarget,
    parentSessionId,
    initialBuffer,
    runtimeStatus,
    restoredTranscript,
  });
  const runtimeCallbacksRef = useRef({
    onRuntimeSessionFailed,
    onRuntimeSessionExited,
    onRuntimeSessionOutput,
    onRuntimeSessionReplayBuffer,
    onRuntimeSessionStartScreen,
    onRuntimeSessionSnapshot,
    onRuntimeSessionReady,
    onRuntimeSessionStarting,
    onRuntimeSessionUnavailable,
  });
  const setTileStatus = useCallback((nextStatus: LocalTerminalStatus) => {
    statusRef.current = nextStatus;
    setStatus(nextStatus);
  }, []);

  useEffect(() => {
    if (!renaming) {
      setRenameDraft(title);
    }
  }, [renaming, title]);

  useEffect(() => {
    runtimeMetadataRef.current = {
      cwd,
      title,
      source,
      workspaceId,
      agentKind,
      detectedAgentKind,
      launchPreflight,
      command,
      args,
      resumeTarget,
      parentSessionId,
      initialBuffer,
      runtimeStatus,
      restoredTranscript,
    };
    setResolvedCwd(cwd);
  }, [
    cwd,
    title,
    source,
    workspaceId,
    agentKind,
    detectedAgentKind,
    launchPreflight,
    command,
    args,
    resumeTarget,
    parentSessionId,
    initialBuffer,
    runtimeStatus,
    restoredTranscript,
  ]);

  useEffect(() => {
    runtimeCallbacksRef.current = {
      onRuntimeSessionFailed,
      onRuntimeSessionExited,
      onRuntimeSessionOutput,
      onRuntimeSessionReplayBuffer,
      onRuntimeSessionStartScreen,
      onRuntimeSessionSnapshot,
      onRuntimeSessionReady,
      onRuntimeSessionStarting,
      onRuntimeSessionUnavailable,
    };
  }, [
    onRuntimeSessionFailed,
    onRuntimeSessionExited,
    onRuntimeSessionOutput,
    onRuntimeSessionReplayBuffer,
    onRuntimeSessionStartScreen,
    onRuntimeSessionSnapshot,
    onRuntimeSessionReady,
    onRuntimeSessionStarting,
    onRuntimeSessionUnavailable,
  ]);

  // The rename field replaces the session's menu in the top bar, so hand focus back to the terminal when it closes.
  const endRename = () => {
    setRenaming(false);
    requestAnimationFrame(() => terminalRef.current?.focus());
  };
  const submitRename = () => {
    const nextTitle = normalizeSessionTitle(renameDraft);
    if (nextTitle) {
      onRenameSession(sessionKey, nextTitle, true);
    }
    endRename();
  };
  const beginRename = () => {
    setRenameDraft(title);
    setRenaming(true);
  };
  // What the agent waits for, in one sentence, when the focused session needs you: "Claude wants to edit app.tsx".
  const waitingOn = displayStatus.kind === "needs-you" && displayStatus.reason === "approval"
    ? pendingApproval(activityEvents)
    : displayStatus.kind === "needs-you" && displayStatus.reason === "runtime-blocker"
      ? pendingRuntimeBlocker(activityEvents)
      : latestActivity;
  const attentionCopy = displayStatus.kind === "needs-you" && displayStatus.reason === "start-screen" && startScreen
    ? agentStartScreenSentence(startScreen)
    : displayStatus.kind === "needs-you" && waitingOn
      ? waitingSentence(waitingOn, isAgentTile(kind) ? kindMeta.label : undefined)
      : null;
  const resumeAction = tileStatus === "restored" && relaunchCapable
    ? {
        copy: "This session is asleep.",
        label: restoredActionLabel,
        run: onContinueRestoredSession,
        title: restoredSessionButtonTitle(restoredActionSession),
      }
    : restartable
      ? {
          copy: displayStatus.kind === "done"
            ? "This session ended."
            : displayStatus.kind === "failed"
              ? exitCode === undefined ? "This session failed." : `${sessionExitSentence(exitCode, exitReason)}.`
              : attentionCopy ?? "This session is blocked.",
          label: resumeButtonLabel(relaunchNeedsReview, relaunchArmed),
          run: onRestartSession,
          title: "Resume this session",
        }
      : null;
  // With nothing to press, the strip still says in words why the session cannot run.
  const stripNote = resumeAction ? null
    : tileStatus === "restored" ? "This session is asleep."
    : displayStatus.kind === "unavailable" ? "This session is unavailable." : null;
  const actionItems: ChromeMenuItem[] = [
    ...(externalTerminalCwd
      ? [{
          id: "external-terminal",
          label: externalTerminalLabel(),
          detail: shortenPath(externalTerminalCwd),
          run: () => void onOpenExternalTerminal(externalTerminalCwd),
        } satisfies ChromeMenuItem]
      : []),
    { id: "rename", label: "Rename session", run: beginRename },
    // Plain Close needs no second line; a discard says what it throws away.
    { id: "close", label: closeActionLabel, ...(discardableSession ? { detail: closeActionTitle } : {}), run: onClose },
  ];

  useEffect(() => {
    const container = containerRef.current;
    const terminalApi = getDesktopTerminalApi();
    let disposed = false;
    const metadata = runtimeMetadataRef.current;
    agentTitleInputRef.current = { buffer: "" };

    if (!container) {
      return;
    }

    // An image a terminal links to shows while the pointer rests on the link; ⌘-click opens it, or a PDF, beside the terminal.
    const showImage = (path: string, event: MouseEvent) => {
      if (!ATTACHABLE_IMAGE_PATH.test(path)) return;
      const tile = tileRef.current?.getBoundingClientRect();
      if (!tile) return;
      setHoveredImage({ path, x: event.clientX - tile.left, y: event.clientY - tile.top, width: tile.width, height: tile.height });
    };
    const hideImage = () => setHoveredImage(null);
    const openImage = (path: string, event: MouseEvent) => {
      if (event.metaKey) openFileRef.current({ path, cwd: resolvedCwdRef.current });
    };
    const terminal = new Terminal({
      allowProposedApi: false,
      // OSC 8 links, such as the one Claude Code puts on a sent [Image #1]. Only image files react.
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (event, uri) => {
          const path = imagePathFromLink(uri);
          if (path) openImage(path, event);
        },
        hover: (event, uri) => {
          const path = imagePathFromLink(uri);
          if (path) showImage(path, event);
        },
        leave: hideImage,
      },
      cursorBlink: ghosttyVesperTerminalProfile.cursorBlink,
      cursorStyle: ghosttyVesperTerminalProfile.cursorStyle,
      disableStdin: metadata.restoredTranscript || !terminalApi,
      drawBoldTextInBrightColors: ghosttyVesperTerminalProfile.drawBoldTextInBrightColors,
      fontFamily: ghosttyVesperTerminalProfile.fontFamily,
      fontSize: ghosttyVesperTerminalProfile.fontSize,
      fontWeight: ghosttyVesperTerminalProfile.fontWeight,
      lineHeight: ghosttyVesperTerminalProfile.lineHeight,
      theme: ghosttyVesperTerminalProfile.theme,
    });
    const fitAddon = new FitAddon();

    const terminalCanScroll = (direction: number) => {
      const buffer = terminal.buffer.active;
      return direction > 0 ? buffer.viewportY < buffer.baseY : buffer.viewportY > 0;
    };

    terminal.loadAddon(fitAddon);
    terminal.open(container);
    container.style.setProperty("--terminal-cursor", ghosttyVesperTerminalProfile.theme.cursor ?? null);
    // Image paths printed as plain text, such as an agent's "saved to out/shot.png" or a pasted path.
    terminal.registerLinkProvider({
      provideLinks(y, callback) {
        // ponytail: one buffer row, with string offsets taken as cells; a path that wraps or follows wide characters is not linked.
        const text = terminal.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
        const links = imagePathsInLine(text).map(({ start, end, path }) => ({
          range: { start: { x: start + 1, y }, end: { x: end, y } },
          text: path,
          activate: (event: MouseEvent) => openImage(path, event),
          hover: (event: MouseEvent) => showImage(path, event),
          leave: hideImage,
        }));
        callback(links.length > 0 ? links : undefined);
      },
    });
    // Codex shows a sent image as an unlinked [Image #1], numbered again in every message; its rollout says which file it
    // is, and the messages shown around it say which sent message it is.
    // While Codex works it redraws the rows around a message many times a second, and xterm drops the link and asks
    // again after each redraw. Answering from the last answer for the same messages on screen keeps the link, so the
    // preview stays and a ⌘-click lands. The answer lives briefly, so what Codex sends next is asked about.
    // ponytail: if the screen then shows the same messages again, with the newest one sent since, the earlier answer
    // can stand for up to 1.5 s, as it can anyway until Codex writes the new message to its rollout.
    const recentCodexImages = new Map<string, { images: Record<string, string>; at: number }>();
    terminal.registerLinkProvider({
      provideLinks(y, callback) {
        const buffer = terminal.buffer.active;
        const row = (index: number) => buffer.getLine(index)?.translateToString(true) ?? "";
        const placeholders = imagePlaceholdersInLine(row(y - 1));
        const sent = placeholders.length > 0 ? codexSentMessagesAt(row, y - 1, buffer.length) : null;
        if (!sent || !terminalApi) {
          callback(undefined);
          return;
        }
        const answer = (images: Record<string, string>) => {
          const links = placeholders.flatMap(({ start, end, placeholder }) => {
            const path = images[placeholder];
            if (!path) return [];
            return [{
              range: { start: { x: start + 1, y }, end: { x: end, y } },
              text: placeholder,
              activate: (event: MouseEvent) => openImage(path, event),
              hover: (event: MouseEvent) => showImage(path, event),
              leave: hideImage,
            }];
          });
          callback(links.length > 0 ? links : undefined);
        };
        const key = `${sent.index}\n${sent.messages.join("\n\0")}`;
        const fetchImages = () => terminalApi.codexImages({ clientId: sessionKey, ...sent }).then(({ images }) => {
          if (recentCodexImages.size > 64) recentCodexImages.clear();
          recentCodexImages.set(key, { images, at: Date.now() });
          return images;
        });
        const recent = recentCodexImages.get(key);
        const age = recent ? Date.now() - recent.at : Infinity;
        if (recent && age < CODEX_IMAGES_FRESH_MS) {
          // Refreshed while the pointer rests, so a long hover over a working Codex keeps answering at once.
          if (age > CODEX_IMAGES_FRESH_MS / 2) void fetchImages().catch(() => {});
          answer(recent.images);
          return;
        }
        void fetchImages().then(answer, () => callback(undefined));
      },
    });
    // xterm.js sends Shift+Enter as a plain Enter; Claude Code and Codex take Alt+Enter (ESC CR) as a new line.
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.metaKey && !event.shiftKey && !event.altKey && !event.ctrlKey && event.key === "z") {
        event.preventDefault();
        if (event.type === "keydown" && sessionIdRef.current) terminalApi?.undoPaste({ id: sessionIdRef.current });
        return false;
      }
      const { agentKind: kind, detectedAgentKind } = runtimeMetadataRef.current;
      const agent = isCodingAgentKind(detectedAgentKind ?? kind);
      if (event.key !== "Enter" || !event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || !agent) return true;
      if (event.type === "keydown") terminal.input("\x1b\r", true);
      return false;
    });
    terminal.attachCustomWheelEventHandler((event) => {
      // A program on the alternate screen, such as Codex, vim or less, or one that tracks the mouse scrolls itself:
      // xterm passes it the wheel as mouse reports or arrow keys, and keeps the event from the deck column.
      if (terminal.buffer.active.type === "alternate" || terminal.modes.mouseTrackingMode !== "none") return true;
      if (event.deltaY === 0) return true;

      const direction = Math.sign(event.deltaY);
      if (terminalCanScroll(direction)) {
        terminal.scrollLines(direction * Math.max(1, Math.round(Math.abs(event.deltaY) / 40)));
      }

      event.preventDefault();
      event.stopPropagation();
      return false;
    });
    terminalRef.current = terminal;
    // xterm 6.0 redraws the last selection on a resize even after it was cleared.
    terminal.onResize(() => { if (!terminal.hasSelection()) terminal.clearSelection(); });
    const stopSelectionDrag = dragTerminalSelection(container, terminal, sessionKey);

    const fitAndResize = () => {
      if (!terminalHostHasStableGeometry(container)) return false;
      const proposedDimensions = fitAddon.proposeDimensions();
      if (!usableTerminalDimensions(proposedDimensions)) return false;

      // fit() clears the screen a frame before xterm draws it again, which flashes every pane that changes size.
      terminal.resize(proposedDimensions.cols, proposedDimensions.rows);
      const sessionId = sessionIdRef.current;

      if (
        sessionId &&
        terminalApi &&
        (lastResizeRef.current?.id !== sessionId ||
          lastResizeRef.current.cols !== terminal.cols ||
          lastResizeRef.current.rows !== terminal.rows)
      ) {
        terminalApi.resize({ id: sessionId, cols: terminal.cols, rows: terminal.rows });
        lastResizeRef.current = { id: sessionId, cols: terminal.cols, rows: terminal.rows };
      }
      return true;
    };
    const repaintTerminal = () => {
      if (!fitAndResize()) return;
      const refresh = (terminal as { refresh?: (start: number, end: number) => void }).refresh;
      refresh?.call(terminal, 0, Math.max(0, terminal.rows - 1));
    };
    const scheduleRepaint = (passes = 2) => {
      requestAnimationFrame(() => {
        if (disposed) return;
        repaintTerminal();
        if (passes > 1) scheduleRepaint(passes - 1);
      });
    };
    // The rendered screen, not the stream: Codex redraws only the cells that change.
    const readStartScreen = () => {
      const page = terminal.buffer.active;
      const rows = Array.from({ length: terminal.rows }, (_, row) => page.getLine(page.baseY + row)?.translateToString(true) ?? "");
      const screen = agentStartScreen(rows);
      if (screen !== (startScreenRef.current ?? null)) runtimeCallbacksRef.current.onRuntimeSessionStartScreen(sessionKey, screen);
    };
    // xterm draws what it is written; size changes reach the observer below.
    const writeOutput = (data: string) => {
      terminal.write(data, () => {
        if (!disposed && watchesStartScreenRef.current) readStartScreen();
      });
    };
    const resizeObserver = new ResizeObserver(() => scheduleRepaint());
    fitAndResizeRef.current = fitAndResize;
    scheduleRepaintRef.current = scheduleRepaint;
    writeOutputRef.current = writeOutput;

    resizeObserver.observe(container);
    scheduleRepaint();

    return () => {
      disposed = true;
      stopSelectionDrag();
      resizeObserver.disconnect();
      fitAndResizeRef.current = null;
      scheduleRepaintRef.current = null;
      writeOutputRef.current = null;
      terminalRef.current = null;
      terminal.dispose();
    };
  }, [sessionKey]);

  const { prefs } = usePreferences();
  const { fontSize, fontFamily, lineHeight, cursorStyle } = textOptions(prefs);
  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    Object.assign(terminal.options, { fontSize, fontFamily, lineHeight, cursorStyle });
    scheduleRepaintRef.current?.();
  }, [sessionKey, fontSize, fontFamily, lineHeight, cursorStyle]);

  useEffect(() => {
    const terminal = terminalRef.current;
    const terminalApi = getDesktopTerminalApi();
    const metadata = runtimeMetadataRef.current;
    const callbacks = runtimeCallbacksRef.current;
    let disposed = false;
    const writeOutput = (data: string) => {
      const writer = writeOutputRef.current;
      if (writer) {
        writer(data);
        return;
      }
      terminal?.write(data);
    };
    const scheduleRepaint = () => scheduleRepaintRef.current?.();
    const fitAndResize = () => fitAndResizeRef.current?.() ?? false;
    let snapshotHandshakePending = false;
    let snapshotHandshakeOutput = "";
    let exitObserved = false;

    if (!terminal) {
      return;
    }
    const replaceOutput = (data: string) => {
      terminal.reset();
      writeOutput(data);
    };

    sessionIdRef.current = runtimeId ?? null;
    terminal.options.disableStdin = metadata.restoredTranscript || !terminalApi;

    if (metadata.restoredTranscript) {
      setTileStatus("restored");
      if (metadata.initialBuffer) {
        writeOutput(metadata.initialBuffer);
      }
      return () => {
        disposed = true;
      };
    }

    if (!runtimeId && (metadata.runtimeStatus === "error" || metadata.runtimeStatus === "exited")) {
      const previousStatus = statusRef.current;
      const nextStatus = metadata.runtimeStatus === "exited" ? "exited" : "error";
      setTileStatus(nextStatus);
      if (metadata.initialBuffer) {
        writeOutput(metadata.initialBuffer);
      } else if (previousStatus !== nextStatus) {
        terminal.writeln(
          metadata.runtimeStatus === "exited"
            ? "This terminal process has ended."
            : "This terminal failed to start. Use Resume to create a fresh runtime.",
        );
        scheduleRepaint();
      }
      return () => {
        disposed = true;
      };
    }

    if (!terminalApi) {
      if (metadata.runtimeStatus !== "unavailable") {
        callbacks.onRuntimeSessionUnavailable(sessionKey);
      }
      const wasBrowser = statusRef.current === "browser";
      setTileStatus("browser");
      if (!wasBrowser) {
        terminal.writeln("Terminal unavailable outside Electron.");
        terminal.writeln("Open Alfred Desktop to attach a real local PTY.");
        terminal.writeln("Dev fallback: pnpm --filter @alfred/desktop dev:electron");
        scheduleRepaint();
      }
      return () => {
        disposed = true;
      };
    }

    const removeDataListener = terminalApi.onData((event) => {
      const resolvedRuntimeId = sessionIdRef.current;
      if (resolvedRuntimeId ? event.id === resolvedRuntimeId : event.clientId === sessionKey) {
        if (event.data === "") {
          // Signal-only event: state changed without terminal output.
        } else if (snapshotHandshakePending) {
          snapshotHandshakeOutput += event.data;
        } else {
          writeOutput(event.data);
        }
        runtimeCallbacksRef.current.onRuntimeSessionOutput(event);
      }
    });
    const reportExit = (event: TerminalExitEvent) => {
      exitObserved = true;
      runtimeCallbacksRef.current.onRuntimeSessionExited(event);
      setTileStatus(event.exitCode === 0 ? "exited" : "error");
      terminal.writeln("");
      terminal.writeln(`[process exited with code ${event.exitCode}]`);
      scheduleRepaint();
    };
    const removeExitListener = terminalApi.onExit((event) => {
      const resolvedRuntimeId = sessionIdRef.current;
      if (resolvedRuntimeId ? event.id === resolvedRuntimeId : event.clientId === sessionKey) {
        reportExit(event);
      }
    });
    const inputDisposable = terminal.onData((data) => {
      const sessionId = sessionIdRef.current;
      const currentMetadata = runtimeMetadataRef.current;
      const currentAgentKind = currentMetadata.detectedAgentKind ?? currentMetadata.agentKind;

      if (
        isCodingAgentKind(currentAgentKind)
        && isGeneratedSessionTitle(currentMetadata.title)
      ) {
        const capture = captureAgentTitleInput(agentTitleInputRef.current, data);
        agentTitleInputRef.current = capture;
        if (capture.title) {
          currentMetadata.title = capture.title;
          onRenameSession(sessionKey, capture.title);
        }
      } else {
        agentTitleInputRef.current = { buffer: "" };
      }

      if (sessionId) {
        terminalApi.write({ id: sessionId, data, ...(startScreenRef.current ? { answersStartScreen: true } : {}) });
      }
    });

    if (runtimeId) {
      sessionIdRef.current = runtimeId;
      setTileStatus("ready");
      snapshotHandshakePending = true;
      void terminalApi
        .reconcile({ id: runtimeId, clientId: sessionKey })
        .then((result) => {
          if (disposed) return;
          snapshotHandshakePending = false;
          if (result.state === "missing") {
            const fallbackBuffer = mergeTerminalReplayBuffer(metadata.initialBuffer, snapshotHandshakeOutput);
            if (fallbackBuffer) {
              runtimeCallbacksRef.current.onRuntimeSessionReplayBuffer(sessionKey, runtimeId, fallbackBuffer);
              replaceOutput(fallbackBuffer);
            }
            return;
          }

          const snapshot = result.snapshot;
          const replayBuffer = mergeTerminalReplayBuffer(snapshot.buffer, snapshotHandshakeOutput);
          runtimeCallbacksRef.current.onRuntimeSessionSnapshot(sessionKey, { ...snapshot, buffer: replayBuffer });
          if (replayBuffer) {
            replaceOutput(replayBuffer);
          }
          if (result.state === "exited" && !exitObserved) {
            reportExit(result.event);
          }
        })
        .catch(() => {
          snapshotHandshakePending = false;
          if (!disposed) {
            const fallbackBuffer = mergeTerminalReplayBuffer(metadata.initialBuffer, snapshotHandshakeOutput);
            if (fallbackBuffer) {
              runtimeCallbacksRef.current.onRuntimeSessionReplayBuffer(sessionKey, runtimeId, fallbackBuffer);
              replaceOutput(fallbackBuffer);
            }
          }
        });
      scheduleRepaint();

      return () => {
        disposed = true;
        inputDisposable.dispose();
        removeDataListener();
        removeExitListener();
      };
    }

    setTileStatus("connecting");

    if (metadata.runtimeStatus !== "starting") {
      return () => {
        disposed = true;
        inputDisposable.dispose();
        removeDataListener();
        removeExitListener();
      };
    }

    const attempt: TerminalStartAttempt = { workspaceId: metadata.workspaceId };
    if (!callbacks.onRuntimeSessionStarting(sessionKey, attempt)) {
      return () => {
        disposed = true;
        inputDisposable.dispose();
        removeDataListener();
        removeExitListener();
      };
    }

    const baseRequest: TerminalCreateRequest = {
      cols: terminal.cols,
      rows: terminal.rows,
      clientId: sessionKey,
      title: metadata.title,
      source: metadata.source,
      workspaceId: metadata.workspaceId,
    };
    if (metadata.agentKind) baseRequest.agentKind = metadata.agentKind;
    if (metadata.cwd) baseRequest.cwd = metadata.cwd;
    if (metadata.command) {
      baseRequest.command = metadata.command;
      baseRequest.args = metadata.args ?? [];
    }
    if (metadata.resumeTarget) {
      baseRequest.resumeTarget = metadata.resumeTarget;
    }
    if (metadata.parentSessionId) baseRequest.parentClientId = metadata.parentSessionId;
    const createTerminalSession = metadata.command
      ? terminalApi.prepareLaunch(baseRequest).then((prepared) =>
          terminalApi.create({ ...baseRequest, launchTicketId: prepared.launchTicketId }),
        )
      : terminalApi.create(baseRequest);

    createTerminalSession
      .then((session) => {
        runtimeCallbacksRef.current.onRuntimeSessionReady(sessionKey, attempt, session);

        if (disposed) {
          return;
        }

        sessionIdRef.current = session.id;
        setResolvedCwd(session.cwd);
        setTileStatus("ready");
        fitAndResize();
      })
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        runtimeCallbacksRef.current.onRuntimeSessionFailed(sessionKey, attempt, reason);
        if (disposed) {
          return;
        }

        setTileStatus("error");
        terminal.writeln("Failed to start manual terminal.");
        terminal.writeln(reason.replace(/\r?\n/g, "\r\n"));
        scheduleRepaint();
      });

    return () => {
      disposed = true;
      inputDisposable.dispose();
      removeDataListener();
      removeExitListener();
    };
  }, [onRenameSession, runtimeBindingKey, runtimeId, sessionKey, setTileStatus]);

  useEffect(() => {
    const wasSurfaceActive = previousSurfaceActiveRef.current;
    previousSurfaceActiveRef.current = surfaceActive;
    if (!surfaceActive) return;
    if (!wasSurfaceActive) {
      scheduleRepaintRef.current?.(3);
    }
    // A terminal that becomes ready while a dialog or New session has the keyboard leaves it there.
    if (selected && status === "ready" && !document.activeElement?.closest('[role="dialog"], .new-session-composer')) {
      terminalRef.current?.focus();
    }
  }, [selected, status, surfaceActive, terminalFocusRequestKey]);

  // Each drawer request focuses once, so coming back to the project does not take the keyboard from the deck. A new
  // shell takes it once connected, after New session has handed focus back on closing.
  const handledDrawerFocusKeyRef = useRef(0);
  useEffect(() => {
    if (!drawerFocusRequestKey || drawerFocusRequestKey === handledDrawerFocusKeyRef.current || status === "connecting") return;
    handledDrawerFocusKeyRef.current = drawerFocusRequestKey;
    terminalRef.current?.focus();
  }, [drawerFocusRequestKey, status]);

  return (
    <article
      ref={tileRef}
      data-pane={pane?.side}
      className={`terminal-tile manual real-terminal kind-${kindMeta.className} ${tileStatus} session-${displayStatus.kind} ${selected ? "selected" : ""} ${pinned ? "pinned" : ""} ${inDrawer ? "in-drawer" : ""} ${workspaceHidden ? "workspace-hidden" : ""} ${layoutHidden ? "focus-hidden" : ""}`}
      data-testid={workspaceHidden ? "background-terminal-tile" : inDrawer ? "drawer-terminal-tile" : "terminal-tile"}
      data-session-id={sessionKey}
      onKeyDownCapture={pane?.replaced ? event => {
        if (!event.metaKey && (event.target as Element).matches(".xterm-helper-textarea")) pane.replaced?.dismiss();
      } : undefined}
      onDragEnter={(event) => {
        if (!acceptsFileDrag(event)) return;
        event.preventDefault();
        fileDragDepthRef.current += 1;
        setFileDragOver(true);
      }}
      onDragOver={(event) => {
        if (!acceptsFileDrag(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        // The whole box takes a file, strip included. Enter and leave also fire for its inner layers, so only the last
        // leave ends the drag.
        fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
        if (fileDragDepthRef.current === 0) setFileDragOver(false);
      }}
      onDrop={dropFiles}
      aria-label={`${pinned ? "Pinned: " : ""}${latestActivity ? `${title}, ${activitySentence(latestActivity)}` : title}`}
      aria-hidden={workspaceHidden || layoutHidden ? "true" : undefined}
      inert={workspaceHidden || layoutHidden ? true : undefined}
      tabIndex={workspaceHidden || layoutHidden ? -1 : 0}
      onFocus={(event) => {
        if (focusEnteredTile(event) && (!pane || (!selected && !event.target.closest(".terminal-pane-head")))) onSelectSession();
      }}
    >
      {/* The strip is drawn under the terminal but comes first in the DOM: the terminal keeps Tab for the shell,
          so anything after it could not be reached by tabbing forward. */}
      {pane && (
        <header className="terminal-pane-head">
          <button type="button" className="pane-label" onClick={onSelectSession}
            draggable={runtimeStatus === "live"} onDragStart={event => startPaneDrag(event, sessionKey)}
            onDoubleClick={pane.zoom}
            aria-pressed={selected} title={locationTitle}>
            <span className={`pane-kind kind-${kind}`} title={kindMeta.label}><TileKindIcon kind={kind} size={15} /></span>
            <span className="pane-project">{pane.project}</span>
            <span aria-hidden="true">›</span>
            <strong>{title}</strong>
            {workspaceGitBranch && <span className="pane-branch">{workTree?.branch ?? workspaceGitBranch}</span>}
          </button>
          {pane.replaced && (
            <span className="pane-replaced" role="status">
              <span>Replaced {pane.replaced.title}</span>
              <button type="button" onClick={pane.replaced.undo}>Undo</button>
            </span>
          )}
          <button type="button" className="pane-pin" aria-label={`${pinned ? "Unpin" : "Pin"} ${title}`}
            title={pinned ? "Unpin pane" : "Pin to prevent replacement"} onClick={pane.pin} aria-pressed={pinned}>
            {pinned ? <PinOff size={14} /> : <Pin size={14} />}
          </button>
          <button type="button" className="pane-zoom" aria-label={pane.maximized ? "Restore panes" : "Maximize " + title}
            title={(pane.maximized ? "Restore panes" : "Maximize pane") + " (⌘⇧Enter)"} onClick={pane.zoom}>
            {pane.maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button type="button" className="pane-remove" onClick={pane.remove}
            title="Take out of the view and keep running" aria-label={`Remove ${pane.project} / ${title} from split`}>
            <Minus size={14} aria-hidden="true" />
          </button>
        </header>
      )}
      {(stripNote || resumeAction) && (
        <footer className="session-strip">
          {stripNote && <p className="session-strip-note" role="note">{stripNote}</p>}
          {resumeAction && (
            <div className="session-strip-action">
              <span>{relaunchNeedsReview ? relaunchSafety.reason : resumeAction.copy}</span>
              <button
                type="button"
                className={`continue-button ${relaunchNeedsReview ? "unsafe" : ""} ${relaunchArmed ? "armed" : ""}`}
                aria-label={`${resumeAction.label} ${title}`}
                title={relaunchNeedsReview ? undefined : resumeAction.title}
                onClick={resumeAction.run}
              >
                {resumeAction.label}
              </button>
            </div>
          )}
        </footer>
      )}
      {focusBox && sessionMetaSlot && createPortal(
        <div className="session-meta">
          {renaming ? (
            <form
              className="session-rename-form"
              onSubmit={(event) => {
                event.preventDefault();
                submitRename();
              }}
            >
              <input
                aria-label={`Rename ${title}`}
                value={renameDraft}
                maxLength={80}
                onChange={(event) => setRenameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    submitRename();
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    endRename();
                  }
                }}
                autoFocus
              />
              <button type="submit" aria-label={`Save title for ${title}`} disabled={!renameDraft.trim()}>
                <Check size={12} />
              </button>
            </form>
          ) : (
            <>
              {locationLabel && (
                <span className="session-location-value" title={locationTitle}>{locationLabel}</span>
              )}
              {workTreeFolder && workTreeFolder !== locationLabel && (
                <span className="session-location-value" title={locationTitle}>{workTreeFolder}</span>
              )}
              {stripLabel && (
                <span className="session-meta-age" title={sessionAgeTitle(createdAt)}>{stripLabel}</span>
              )}
              <div className="session-meta-menu">
                <ChromeMenu label={`More actions for ${title}`} title={`${title} actions`} items={actionItems}>
                  <Ellipsis size={14} />
                </ChromeMenu>
              </div>
            </>
          )}
        </div>,
        sessionMetaSlot,
      )}
      {fileDragOver && (
        <div className="terminal-drop-overlay" aria-hidden="true">
          <strong>{isAgentTile(kind) ? `Drop to attach to ${kindMeta.label}` : "Drop to paste the file path"}</strong>
          <span>The file path goes into the prompt</span>
        </div>
      )}
      {hoveredImage && <TerminalImagePeek image={hoveredImage} cwd={resolvedCwd} />}
      <div
        className="xterm-host"
        data-testid={workspaceHidden ? "background-xterm-host" : inDrawer ? "drawer-xterm-host" : "xterm-host"}
        data-session-id={sessionKey}
        {...(inDrawer ? { id: SHELL_DRAWER_PANEL_ID, role: "tabpanel", "aria-labelledby": `shell-tab-${sessionKey}` } : {})}
        ref={containerRef}
      />
    </article>
  );
}

// Where the pointer rests on an image link, in the tile's own coordinates, and the tile's size.
type HoveredImage = { path: string; x: number; y: number; width: number; height: number };

const IMAGE_PEEK_WIDTH = 320;
/** How long the images of a Codex message answer a redrawn row without asking the main process again. */
const CODEX_IMAGES_FRESH_MS = 1500;
const IMAGE_PEEK_HEIGHT = 260;

function TerminalImagePeek({ image, cwd }: { image: HoveredImage; cwd: string }) {
  const [thumbnail, setThumbnail] = useState<{ path: string; cwd: string; dataUrl: string } | null>(null);
  useEffect(() => {
    let current = true;
    void getDesktopWorkspaceApi()?.imageThumbnail({ path: image.path, cwd }).then((result) => {
      if (current && result.ok) setThumbnail({ path: image.path, cwd, dataUrl: result.dataUrl });
    });
    return () => {
      current = false;
    };
  }, [cwd, image.path]);
  // A file's name never shows over another file's thumbnail, and a redraw never blanks the one it shows.
  if (thumbnail?.path !== image.path || thumbnail.cwd !== cwd) return null;
  const { dataUrl } = thumbnail;
  // Below and right of the pointer, flipped to the other side near the tile's edge.
  const left = image.x + 14 + IMAGE_PEEK_WIDTH > image.width ? image.x - 14 - IMAGE_PEEK_WIDTH : image.x + 14;
  const top = image.y + 18 + IMAGE_PEEK_HEIGHT > image.height ? image.y - 8 - IMAGE_PEEK_HEIGHT : image.y + 18;
  return (
    <div className="terminal-image-peek" style={{ left: Math.max(8, left), top: Math.max(8, top) }} aria-hidden="true">
      <img src={dataUrl} alt="" />
      <span>{image.path.split("/").at(-1)}</span>
      <span className="terminal-image-peek-hint">⌘-click to open</span>
    </div>
  );
}

function latestVisibleActivity(events: SessionTile["activityEvents"] | undefined): NonNullable<SessionTile["activityEvents"]>[number] | null {
  const latest = events?.at(-1);
  if (!latest || latest.kind === "lifecycle" || latest.kind === "output") return null;
  return latest;
}

function mergeTerminalReplayBuffer(baseBuffer: string | undefined, pendingOutput: string): string {
  const stableBaseBuffer = baseBuffer ?? "";
  if (!pendingOutput) return stableBaseBuffer;
  if (!stableBaseBuffer) return pendingOutput;
  if (stableBaseBuffer.endsWith(pendingOutput)) return stableBaseBuffer;

  const maxOverlap = Math.min(stableBaseBuffer.length, pendingOutput.length);
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    if (stableBaseBuffer.endsWith(pendingOutput.slice(0, overlap))) {
      return `${stableBaseBuffer}${pendingOutput.slice(overlap)}`;
    }
  }

  return `${stableBaseBuffer}${pendingOutput}`;
}

function focusEnteredTile(event: ReactFocusEvent<HTMLElement>): boolean {
  const relatedTarget = event.relatedTarget;
  return !(relatedTarget instanceof Node) || !event.currentTarget.contains(relatedTarget);
}
