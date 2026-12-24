import { usePreferences } from "../preferences";
import { ArrowLeft, ChartNoAxesColumn, ChevronDown, ChevronRight, ChevronUp, Folder, FolderOpen, FolderPlus, History, LayoutGrid, PanelLeftClose, Pin, PinOff, Settings2 } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MutableRefObject, type ReactNode } from "react";
import type { WorkspaceMissionBrief, WorkspaceRootStatus } from "../../shared/workspace-ipc";
import { deckSessions, startsInDrawer, isFreeChatScope, isFreeChatSession, isNavigableLiveSession, isShellSession } from "../session-scope";
import type { SessionTile } from "../session-state";
import { SESSION_STATE_LABELS, sessionState } from "../session-status";
import { sessionAgeLabel } from "../session-time";
import { SessionStatusGlyph } from "./SessionStatusGlyph";
import { ChromeMenu } from "./ChromeMenu";
import { RowNameField } from "./RowNameField";
import { SessionTree, type FocusSession } from "./SessionTree";
import type { ContextMenuItem } from "../../shared/workspace-ipc";
import { getDesktopWorkspaceApi } from "../desktop-api";
import { sessionTileKind } from "../tile-kind";
import { TileKindIcon } from "../tile-kind-icon";
import { AGENT_LABELS, isDeepSeekLaunch, launchedAgent } from "../../shared/agent-command";

const RECENT_RESULT_LIMIT = 2;

export type ProjectNavigatorWorkspace = {
  id: string;
  label: string;
  shortLabel: string;
  rootPath?: string;
  rootStatus?: WorkspaceRootStatus;
  gitBranch?: string;
  missionBrief?: WorkspaceMissionBrief;
};

export type ProjectNavigatorSurface = "work" | "sessions" | "analytics" | "settings";

export type ProjectNavigatorProps = {
  activeSessionId: string | null;
  paneIds?: string[] | undefined;
  actions?: ReactNode;
  onHideSidebar?: () => void;
  pinnedProjects?: ReadonlySet<string>;
  onToggleProjectPin?: (id: string) => void;
  /** Asleep conversations in the active project, as History counts them. */
  asleepCount: number;
  activeSurface: ProjectNavigatorSurface;
  activeWorkspaceId: string;
  attentionCountsByWorkspace: ReadonlyMap<string, number>;
  inert?: boolean;
  now: number;
  railResizer?: ReactNode;
  sessions: SessionTile[];
  workspaces: ProjectNavigatorWorkspace[];
  workspaceActions: ReactNode;
  onAddWorkspace: () => void;
  onFocusSession: FocusSession;
  onNewSession: (workspaceId: string) => void;
  onSessionMenu: (session: SessionTile) => void;
  /** The project or session whose name is being edited in its row. */
  renamingId: string | null;
  onRename: (id: string) => void;
  onRenamed: (name: string | null, returnFocus: boolean) => void;
  onNewWorker: (parentSessionId: string) => void;
  onOpenAsleep: () => void;
  onOpenSettings: () => void;
  onPinSession: (sessionId: string) => void;
  onSelectSessionInWorkspace: (workspaceId: string, sessionId: string, how?: "beside" | "visit") => void;
  onSelectSurface: (surface: ProjectNavigatorSurface) => void;
  onSelectWorkspace: (workspaceId: string) => void;
};

const VIEWS = [
  { id: "sessions", label: "History", detail: "Find and resume sessions", icon: History },
  { id: "analytics", label: "Analytics", detail: "Usage, costs and workflow", icon: ChartNoAxesColumn },
] as const;

function ViewSwitcher({ activeSurface, onSelectSurface, onOpenSettings }: Pick<ProjectNavigatorProps, "activeSurface" | "onSelectSurface" | "onOpenSettings">) {
  const { prefs, update } = usePreferences();
  const shortcut = VIEWS.find(view => view.id === prefs.pin);
  const items = VIEWS.map(({ icon: Icon, ...view }) => ({
    ...view,
    icon: <Icon size={17} />,
    run: () => onSelectSurface(view.id),
    pin: {
      label: "Pin " + view.label,
      pressed: view.id === prefs.pin,
      run: () => update({ pin: view.id === prefs.pin ? null : view.id }),
    },
  }));
  return (
    <footer className="navigator-footer">
      <ChromeMenu label="Views" title="Views" items={items}
        current={activeSurface !== prefs.pin && VIEWS.some(view => view.id === activeSurface)}>
        <LayoutGrid size={15} /> Views <ChevronUp size={11} />
      </ChromeMenu>
      {shortcut && (
        <button type="button" aria-current={activeSurface === shortcut.id ? "page" : undefined} onClick={() => onSelectSurface(shortcut.id)}>
          <shortcut.icon size={15} /> {shortcut.label}
        </button>
      )}
      <button type="button" aria-label="Settings" title="Settings" aria-current={activeSurface === "settings" ? "page" : undefined} onClick={onOpenSettings}>
        <Settings2 size={16} />
      </button>
    </footer>
  );
}

export type ProjectRailState = "needs-you" | "your-turn" | "working" | "running";

// The head of SESSION_STATE_PRIORITY: only these put a glyph on a project row.
const RAIL_STATES: readonly ProjectRailState[] = ["needs-you", "your-turn", "working", "running"];

export function projectRailState(
  sessions: readonly SessionTile[],
  workspaceId: string,
  needsYouCount: number,
  now: number,
): ProjectRailState | null {
  if (needsYouCount > 0) return "needs-you";
  let best: number = RAIL_STATES.length;
  for (const session of sessions) {
    if (!isProjectLiveSession(session, workspaceId)) continue;
    const rank = RAIL_STATES.indexOf(sessionState(session, "ready", now).kind as ProjectRailState);
    if (rank >= 0 && rank < best) best = rank;
  }
  return RAIL_STATES[best] ?? null;
}

function highestRailState(states: readonly (ProjectRailState | null)[]): ProjectRailState | null {
  return RAIL_STATES.find((state) => states.includes(state)) ?? null;
}

// Rootless workspaces group under Sandboxes only beside real projects; alone they stay a flat list,
// which also keeps the pre-load default workspace from flashing into the group.
function railGroups<T extends ProjectNavigatorWorkspace>(workspaces: readonly T[]): { projects: T[]; sandboxes: T[] } {
  const grouped = workspaces.some((workspace) => workspace.rootPath);
  return {
    projects: grouped ? workspaces.filter((workspace) => workspace.rootPath) : [...workspaces],
    sandboxes: grouped ? workspaces.filter((workspace) => !workspace.rootPath) : [],
  };
}

/** The rail's top-to-bottom order, which ⌘1–⌘9 follow. */
export function railOrder<T extends ProjectNavigatorWorkspace>(workspaces: readonly T[], pinned?: ReadonlySet<string>): T[] {
  const { projects, sandboxes } = railGroups(workspaces);
  return [...projects.filter(p => pinned?.has(p.id)), ...projects.filter(p => !pinned?.has(p.id)), ...sandboxes];
}

function RowChevron({ open }: { open: boolean }) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return <Chevron className="project-row-chevron" aria-hidden="true" size={10} strokeWidth={2.6} />;
}

export function ProjectNavigator({
  activeSessionId,
  paneIds,
  actions,
  onHideSidebar,
  pinnedProjects,
  onToggleProjectPin,
  asleepCount,
  activeSurface,
  activeWorkspaceId,
  attentionCountsByWorkspace,
  inert = false,
  now,
  railResizer,
  sessions,
  workspaces,
  workspaceActions,
  onAddWorkspace,
  onFocusSession,
  onNewSession,
  onSessionMenu,
  renamingId,
  onRename,
  onRenamed,
  onNewWorker,
  onOpenAsleep,
  onOpenSettings,
  onPinSession,
  onSelectSessionInWorkspace,
  onSelectSurface,
  onSelectWorkspace,
}: ProjectNavigatorProps) {
  const groups = railGroups(workspaces);
  const pinned = groups.projects.filter(project => pinnedProjects?.has(project.id));
  const projects = groups.projects.filter(project => !pinnedProjects?.has(project.id));
  const { sandboxes } = groups;
  const [expanded, setExpanded] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  // History is not inside a project, so no project row is current there.
  const onDeck = activeSurface === "work";
  const paneProjects = new Set(sessions.filter(s => paneIds?.includes(s.id)).map(s => s.workspaceId));
  const activeIsSandbox = onDeck && sandboxes.some(workspace => workspace.id === activeWorkspaceId || paneProjects.has(workspace.id));
  const [sandboxesExpanded, setSandboxesOpen] = useState(activeIsSandbox);
  const sandboxesOpen = sandboxesExpanded || sandboxes.some(workspace => workspace.id === renamingId);
  // Parents whose workers are hidden; kept while the window is open, across project switches.
  const [collapsedParentIds, setCollapsedParentIds] = useState<ReadonlySet<string>>(() => new Set());

  const toggleWorkers = (parentSessionId: string) => setCollapsedParentIds((current) => {
    const next = new Set(current);
    if (!next.delete(parentSessionId)) next.add(parentSessionId);
    return next;
  });
  const projectRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const freeChats = sessions.filter(
    (session) => session.workspaceId !== activeWorkspaceId && isFreeChatSession(session),
  );
  const recentResults = recentAgentResults(workspaces, sessions, now);
  const railStates = new Map(workspaces.map((workspace) => [
    workspace.id,
    projectRailState(sessions, workspace.id, attentionCountsByWorkspace.get(workspace.id) ?? 0, now),
  ]));
  const sandboxState = highestRailState(sandboxes.map((workspace) => railStates.get(workspace.id) ?? null));
  const visibleRows = [...pinned, ...projects, ...(sandboxesOpen ? sandboxes : [])];

  useLayoutEffect(() => {
    if (activeIsSandbox) setSandboxesOpen(true);
  }, [activeIsSandbox, activeWorkspaceId]);

  const projectMenu = async (workspace: ProjectNavigatorWorkspace) => {
    const isPinned = pinnedProjects?.has(workspace.id);
    const items: ContextMenuItem[] = [
      { id: "new", label: "New session" },
      ...(workspace.rootPath && onToggleProjectPin ? [{ id: "pin", label: isPinned ? "Unpin project" : "Pin project" }] : []),
      { id: "rename", label: "Rename project" },
      ...(workspaces.length > 1 ? [null, { id: "collapse", label: "Collapse all projects" }, { id: "expand", label: "Expand all projects" }] : []),
    ];
    const choice = await getDesktopWorkspaceApi()?.contextMenu(items).catch(() => null);
    if (choice === "new") onNewSession(workspace.id);
    else if (choice === "pin") onToggleProjectPin?.(workspace.id);
    else if (choice === "rename") onRename(workspace.id);
    else if (choice === "collapse" || choice === "expand") {
      setExpanded(new Map(workspaces.map(item => [item.id, choice === "expand"])));
    }
  };

  const renderRow = (workspace: ProjectNavigatorWorkspace) => {
    const active = onDeck && workspace.id === activeWorkspaceId;
    const state = railStates.get(workspace.id) ?? null;
    const live = sessions.some((session) => isProjectLiveSession(session, workspace.id));
    const statusId = `project-${workspace.id}-status`;
    const rowIndex = visibleRows.indexOf(workspace);
    const agents = deckSessions(sessions, workspace.id).filter(s => !startsInDrawer(s) || isNavigableLiveSession(s));
    const inLayout = onDeck && paneProjects.has(workspace.id);
    const hasChildren = agents.length > 0 || (active && asleepCount > 0);
    // A free chat already has its row in the Free Chats group.
    const chatsRunning = agents.some(s => isNavigableLiveSession(s) && !isShellSession(s) && !isFreeChatScope(s));
    const tree = hasChildren && (inLayout || (expanded.get(workspace.id) ?? (active || chatsRunning)));
    const focusSessionId = active ? activeSessionId ?? agents.find(s => !startsInDrawer(s))?.id ?? null : null;
    const branch = tree ? workspace.gitBranch : undefined;
    const FolderIcon = tree ? FolderOpen : Folder;
    const isPinned = pinnedProjects?.has(workspace.id);
    const PinIcon = isPinned ? PinOff : Pin;
    return (
      <section className="project-item" key={workspace.id} role="listitem">
        <div className={`project-row${active ? " is-active" : ""}${tree ? " has-tree" : ""}`}>
          {hasChildren && inLayout && <RowChevron open />}
          {hasChildren && !inLayout && (
            <button type="button" className="project-disclosure" aria-expanded={tree}
              aria-label={`${tree ? "Collapse" : "Expand"} ${workspace.label}`}
              onClick={() => setExpanded(current => new Map(current).set(workspace.id, !tree))}>
              <RowChevron open={tree} />
            </button>
          )}
          <button
            type="button"
            className={`project-row-button${live ? "" : " is-calm"}`}
            aria-current={active ? "location" : undefined}
            aria-describedby={state ? statusId : undefined}
            aria-label={`${workspace.label} project`}
            data-label={workspace.label}
            data-project-destination={workspace.id}
            onClick={() => {
              if (expanded.get(workspace.id) === false) setExpanded(current => new Map(current).set(workspace.id, true));
              onSelectWorkspace(workspace.id);
            }}
            onKeyDown={(event) => handleProjectKeyDown(event, visibleRows, rowIndex, onSelectWorkspace, projectRefs)}
            ref={(element) => {
              projectRefs.current[workspace.id] = element;
            }}
            onContextMenu={event => {
              event.preventDefault();
              void projectMenu(workspace);
            }}
            title={workspace.label}
          >
            <FolderIcon aria-hidden="true" size={15} />
            <span className="project-row-label">{workspace.label}</span>
            {tree
              ? branch && <span className="project-row-branch">{branch}</span>
              : state && <SessionStatusGlyph kind={state} label={SESSION_STATE_LABELS[state]} className="project-row-state" size={12} />}
            {state && <span className="visually-hidden" id={statusId}>{SESSION_STATE_LABELS[state]}</span>}
          </button>
          {renamingId === workspace.id && <RowNameField label="Project name" name={workspace.label} onDone={onRenamed} />}
          <div className="project-workspace-actions">
            {workspace.rootPath && onToggleProjectPin && (
              <button type="button" className="project-pin" title={isPinned ? "Unpin project" : "Pin project"}
                aria-label={`${isPinned ? "Unpin" : "Pin"} ${workspace.label}`} onClick={() => onToggleProjectPin(workspace.id)}>
                <PinIcon size={13} />
              </button>
            )}
            {active && workspaceActions}
          </div>
        </div>
        {tree && (
          <SessionTree
            asleepCount={active ? asleepCount : 0}
            paneIds={paneIds}
            projectActive={active}
            collapsedParentIds={collapsedParentIds}
            focusSessionId={focusSessionId}
            now={now}
            sessions={agents}
            workspaceLabel={workspace.label}
            onFocusSession={active ? onFocusSession : (id, how) => how
              ? onSelectSessionInWorkspace(workspace.id, id, how) : onSelectSessionInWorkspace(workspace.id, id)}
            onNewWorker={onNewWorker}
            onOpenAsleep={onOpenAsleep}
            onPinSession={onPinSession}
            onSessionMenu={onSessionMenu}
            renamingId={renamingId}
            onRenamed={onRenamed}
            onToggleWorkers={toggleWorkers}
          />
        )}
      </section>
    );
  };

  return (
    <aside
      className="project-navigator"
      data-testid="project-navigator"
      aria-label="Projects and Free Chats"
      role="navigation"
      inert={inert || undefined}
    >
      <div className="project-navigator-titlebar">
        {!onDeck && <button type="button" className="workspace-back" onClick={() => onSelectSurface("work")} aria-label="Back to workspace">
          <ArrowLeft size={14} /> Workspace
        </button>}
        {onHideSidebar && (
          <button type="button" title="Hide sidebar" aria-label="Hide sidebar"
            onMouseDown={event => event.preventDefault()} onClick={onHideSidebar}>
            <PanelLeftClose size={15} />
          </button>
        )}
      </div>
      {actions}
      <div className="project-navigator-scroll">
        {pinned.length > 0 && (
          <>
            <header className="project-navigator-header"><strong>Pinned</strong></header>
            <div className="project-list" role="list" aria-label="Pinned projects">{pinned.map(renderRow)}</div>
          </>
        )}
        {recentResults.length > 0 && (
          <section className="project-recents" aria-label="Recent agent results">
            <header className="project-recents-header">
              <strong>Recent</strong>
              <span aria-label={`${recentResults.length} recent result${recentResults.length === 1 ? "" : "s"}`}>
                {recentResults.length}
              </span>
            </header>
            <div className="project-recent-list">
              {recentResults.map((result) => (
                <button
                  type="button"
                  className={`project-recent-result status-${result.status}`}
                  key={result.session.id}
                  aria-label={`Open ${result.status === "done" ? "finished" : "stopped"} ${result.session.title} in ${result.workspaceLabel}`}
                  onClick={() => onSelectSessionInWorkspace(result.session.workspaceId, result.session.id)}
                  title={`${result.session.title} in ${result.workspaceLabel}, ${result.status === "done" ? "finished" : "stopped"}`}
                >
                  <SessionStatusGlyph kind={result.status} label={result.status} className="project-recent-status" size={12} />
                  <span className="project-recent-copy">
                    <strong>{result.session.title}</strong>
                    <small>{result.agentLabel} in {result.workspaceLabel}</small>
                  </span>
                  {result.ageLabel && result.activityAt !== undefined && (
                    <time dateTime={new Date(result.activityAt).toISOString()}>{result.ageLabel}</time>
                  )}
                </button>
              ))}
            </div>
          </section>
        )}

        <header className="project-navigator-header">
          <strong>Projects</strong>
          <button type="button" className="project-navigator-add" aria-label="Add project" title="Add project" onClick={onAddWorkspace}>
            <FolderPlus aria-hidden="true" size={15} />
          </button>
        </header>
        <div className="project-list" role="list" aria-label="Projects">
          {projects.map(renderRow)}
          {sandboxes.length > 0 && (
            <section className="project-item project-sandboxes" role="listitem">
              <div className={`project-row${activeIsSandbox && !sandboxesOpen ? " is-active" : ""}`}>
                <button
                  type="button"
                  className="project-row-button project-sandbox-toggle"
                  aria-controls="project-sandbox-list"
                  aria-current={activeIsSandbox && !sandboxesOpen ? "location" : undefined}
                  aria-describedby={sandboxState ? "project-sandboxes-status" : undefined}
                  aria-expanded={sandboxesOpen}
                  aria-label={`Sandboxes, ${sandboxes.length} project${sandboxes.length === 1 ? "" : "s"}`}
                  data-label="Sandboxes"
                  onClick={() => setSandboxesOpen((open) => !open)}
                  title="Projects without a folder"
                >
                  <RowChevron open={sandboxesOpen} />
                  <span className="project-row-label">Sandboxes</span>
                  <span className="project-sandbox-count" aria-hidden="true">{sandboxes.length}</span>
                  {sandboxState && <SessionStatusGlyph kind={sandboxState} label={SESSION_STATE_LABELS[sandboxState]} className="project-row-state" size={12} />}
                  {sandboxState && (
                    <span className="visually-hidden" id="project-sandboxes-status">{SESSION_STATE_LABELS[sandboxState]}</span>
                  )}
                </button>
              </div>
              {sandboxesOpen && (
                <div className="project-sandbox-list" id="project-sandbox-list" role="list" aria-label="Sandboxes">
                  {sandboxes.map(renderRow)}
                </div>
              )}
            </section>
          )}
        </div>

        {freeChats.length > 0 && (
          <section className="free-chat-section" role="group" aria-label="Free Chats">
            <header>
              <strong>Free Chats</strong>
            </header>
            <div className="free-chat-list">
              {freeChats.map((session) => (
                <NavigatorSessionButton
                  active={session.id === activeSessionId}
                  key={session.id}
                  now={now}
                  session={session}
                  onClick={() => onSelectSessionInWorkspace(session.workspaceId, session.id)}
                />
              ))}
            </div>
          </section>
        )}
      </div>
      <ViewSwitcher activeSurface={activeSurface} onSelectSurface={onSelectSurface} onOpenSettings={onOpenSettings} />
      {railResizer}
    </aside>
  );
}

type RecentAgentResult = {
  session: SessionTile;
  workspaceLabel: string;
  agentLabel: string;
  status: "done" | "failed";
  activityAt?: number;
  ageLabel: string | null;
};

function recentAgentResults(
  workspaces: ProjectNavigatorWorkspace[],
  sessions: SessionTile[],
  now: number,
): RecentAgentResult[] {
  const workspaceLabels = new Map(workspaces.map((workspace) => [workspace.id, workspace.label]));

  return sessions.flatMap((session): RecentAgentResult[] => {
    const agentLabel = recentAgentLabel(session);
    const state = sessionState(session, "ready", now);
    // Finished results only: an agent stopped by a login or a failed MCP server is still running.
    if (!agentLabel || (state.kind !== "done" && state.kind !== "failed")) return [];
    const status = state.kind;

    const activityAt = session.lastActivityAt ?? session.lastOutputAt ?? session.createdAt;
    return [{
      session,
      workspaceLabel: workspaceLabels.get(session.workspaceId) ?? session.workspaceId,
      agentLabel,
      status,
      ...(activityAt === undefined ? {} : { activityAt }),
      ageLabel: sessionAgeLabel(activityAt, now),
    }];
  }).sort((left, right) => (
    (right.activityAt ?? 0) - (left.activityAt ?? 0)
    || left.session.id.localeCompare(right.session.id)
  )).slice(0, RECENT_RESULT_LIMIT);
}

function recentAgentLabel(session: SessionTile): string | null {
  if (isDeepSeekLaunch(session.command, session.args)) return "DeepSeek";
  const kind = launchedAgent(session) ?? session.detectedAgentKind;
  return kind ? AGENT_LABELS[kind] : null;
}

function NavigatorSessionButton({
  active,
  now,
  session,
  onClick,
}: {
  active: boolean;
  now: number;
  session: SessionTile;
  onClick: () => void;
}) {
  const status = sessionState(session, "ready", now);
  const kind = sessionTileKind(session);
  const statusId = useId();
  const agentLabel = recentAgentLabel(session) ?? "Terminal";
  return (
    <button
      type="button"
      className={`project-session${active ? " is-active" : ""}`}
      aria-current={active ? "page" : undefined}
      aria-describedby={statusId}
      aria-label={session.title}
      data-label={session.title}
      data-session-id={session.id}
      onClick={onClick}
      title={`${session.title}, ${status.label.toLowerCase()}`}
    >
      <span className={`project-session-kind kind-${kind}`} aria-hidden="true">
        <TileKindIcon kind={kind} size={14} />
      </span>
      <span className="project-session-copy">
        <span className="project-session-title">{session.title}</span>
        <small className="project-session-meta" id={statusId}>{agentLabel}, {status.label.toLowerCase()}</small>
      </span>
    </button>
  );
}

function isProjectLiveSession(session: SessionTile, workspaceId: string): boolean {
  return session.workspaceId === workspaceId
    && isNavigableLiveSession(session)
    && !isFreeChatScope(session);
}

function handleProjectKeyDown(
  event: KeyboardEvent<HTMLButtonElement>,
  projects: ProjectNavigatorWorkspace[],
  currentIndex: number,
  onSelectWorkspace: (workspaceId: string) => void,
  refs: MutableRefObject<Record<string, HTMLButtonElement | null>>,
): void {
  let nextIndex: number | null = null;
  if (event.key === "ArrowDown" || event.key === "ArrowRight") {
    nextIndex = (currentIndex + 1) % projects.length;
  } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
    nextIndex = (currentIndex - 1 + projects.length) % projects.length;
  } else if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = projects.length - 1;
  }
  if (nextIndex === null) return;
  const nextProject = projects[nextIndex];
  if (!nextProject) return;
  event.preventDefault();
  onSelectWorkspace(nextProject.id);
  window.requestAnimationFrame(() => refs.current[nextProject.id]?.focus());
}
