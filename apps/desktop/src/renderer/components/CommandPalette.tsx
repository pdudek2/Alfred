import { Search } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { SessionTile } from "../session-state";
import { isRestartable, sessionState } from "../session-status";
import { MAX_PANES, type PaneLayout } from "../../shared/pane-layout";
import { addPane, singlePane, swapPanes } from "../pane-layout";
import { paneSide } from "./PaneControls";
import { isSplitCandidate } from "../session-scope";
import type { AttentionProjection } from "../attention-projection";
import type { CodingAgentKind } from "../../shared/agent-command";
import type { ProjectNavigatorWorkspace } from "./ProjectNavigator";
import { shortenPath } from "../path-display";
import { sessionFolder } from "../workspace-path-matching";
import { externalTerminalApp } from "./WorkspaceActionsMenu";
import { trapDialogFocus } from "../dialog-focus";
import { shortcutLabel, usePreferences } from "../preferences";
import { visibleControl, type Cue } from "./ControlCue";

type CommandPaletteItem = {
  id: string;
  label: string;
  /** Only what the label does not already say: a reason, a path, a state. */
  detail?: string;
  /** The key that runs it outside the palette, shown as quiet text beside the label. */
  shortcut?: string;
  disabled?: boolean;
  /** Its control in the window, for Show me. */
  place?: { at: string; detail: string; shortcut?: string };
  run: () => void;
};

const viewControl = (pinned: boolean) => pinned ? ".navigator-footer > button:not([aria-label])" : '.navigator-footer [aria-label="Views"]';

/** "⌘⇧]" on a Mac, "Ctrl Shift ]" elsewhere, as the app labels its other shortcuts. */
function shortcutKey(modifier: string, keys: string): string {
  return modifier === "Cmd" ? `⌘${keys.replace("Shift ", "⇧")}` : `Ctrl ${keys}`;
}

const quoted = (value: string) => JSON.stringify(value);
const NEW_SESSION = { at: '.navigator-actions [aria-label="New session"]', detail: "Choose the project and the program, then type in its terminal." };
const toolsTab = (tab: ":first-child" | ":last-child") => `.workbench-header [aria-label="Browse files"], .tools-tabs > ${tab}`;

type CommandPaletteProps = {
  onShow: (cue: Cue) => void;
  onOpenGuide: () => void;
  onOpenHistory: () => void;
  onOpenFiles?: (() => void) | undefined;
  onToggleSidebar: () => void;
  sidebarHidden: boolean;
  activeWorkspaceId: string;
  allSessions: SessionTile[];
  layout?: PaneLayout | null;
  split?: { arrange: (layout: PaneLayout) => void; start: () => void; pick: () => void; anchor: SessionTile; picking: boolean; open: (id: string) => void } | undefined;
  now: number;
  query: string;
  reviewQueuePreview: AttentionProjection | null;
  selectedSessionId: string | null;
  sessions: SessionTile[];
  shortcutModifier: string;
  workspaces: ProjectNavigatorWorkspace[];
  canCloseWorkspace: boolean;
  geminiAvailable?: boolean;
  onAddAgentSession: (kind: CodingAgentKind) => void;
  onAddManualSession: () => void;
  onOpenPlan?: (() => void) | undefined;
  onAddWorkspace: () => void;
  /** Adds a project from a folder you pick. */
  onAddProject: () => void;
  onChangeQuery: (query: string) => void;
  onClose: () => void;
  onCloseSession: (sessionId: string) => void;
  onCloseWorkspace: () => void;
  onCopySessionCwd: (cwd: string) => void;
  onOpenWorkspaceFolder: () => void;
  onOpenWorkspaceTerminal: () => void;
  onOpenSessionFolder: (cwd: string) => void;
  onOpenSessionTerminal: (cwd: string) => void;
  onRenameWorkspace: () => void;
  onFocusSessionInWorkspace: (workspaceId: string, sessionId: string) => void;
  onFocusNextSession: () => void;
  onFocusPreviousSession: () => void;
  onOpenContext: () => void;
  onOpenNeedsYou: () => void;
  onOpenSettings: () => void;
  onOpenAnalytics: () => void;
  onPinSession: (sessionId: string) => void;
  onRestartSession: (sessionId: string) => void;
  onSelectWorkspace: (workspaceId: string) => void;
};

export function CommandPalette({
  onShow, onOpenGuide, onOpenHistory, onOpenFiles, onToggleSidebar, sidebarHidden,
  activeWorkspaceId,
  allSessions,
  split, layout,
  now,
  query,
  reviewQueuePreview,
  selectedSessionId,
  sessions,
  shortcutModifier,
  workspaces,
  canCloseWorkspace,
  geminiAvailable = false,
  onAddAgentSession,
  onAddManualSession,
  onOpenPlan,
  onAddWorkspace,
  onAddProject,
  onChangeQuery,
  onClose,
  onCloseSession,
  onCloseWorkspace,
  onCopySessionCwd,
  onOpenWorkspaceFolder,
  onOpenWorkspaceTerminal,
  onOpenSessionFolder,
  onOpenSessionTerminal,
  onRenameWorkspace,
  onFocusSessionInWorkspace,
  onFocusNextSession,
  onFocusPreviousSession,
  onOpenContext,
  onOpenNeedsYou,
  onOpenSettings,
  onOpenAnalytics,
  onPinSession,
  onRestartSession,
  onSelectWorkspace,
}: CommandPaletteProps) {
  const { prefs } = usePreferences();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const queryRef = useRef<string>(query);
  const [activeCommandId, setActiveCommandId] = useState<string | null>(null);

  useLayoutEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusInput = () => inputRef.current?.focus();

    focusInput();
    const frame = window.requestAnimationFrame(focusInput);

    return () => {
      window.cancelAnimationFrame(frame);
      if (previousFocus && document.contains(previousFocus)) {
        previousFocus.focus();
      }
    };
  }, []);

  useEffect(() => {
    queryRef.current = query;
  }, [query]);

  const runAndClose = useCallback((run: () => void) => {
    run();
    onClose();
  }, [onClose]);
  const selectedSession = sessions.find((session) => session.id === selectedSessionId) ?? sessions[0] ?? null;
  const selectedFolder = selectedSession ? sessionFolder(selectedSession) : "";
  const selectedRestartable = selectedSession ? isRestartableSession(selectedSession) : false;
  const activeWorkspace = workspaces.find((workspace) => workspace.id === activeWorkspaceId);
  const activeWorkspaceAvailable = activeWorkspace?.rootStatus !== "missing";
  const launchBlocked = activeWorkspaceAvailable ? undefined : "Choose the project folder first";
  const normalizedQuery = query.trim().toLowerCase();
  const workspaceById = useMemo(
    () => new Map(workspaces.map((workspace) => [workspace.id, workspace])),
    [workspaces],
  );
  const activeSearchableSessions = useMemo(
    () => [...sessions].sort((a, b) => compareSessionsForPalette(a, b, activeWorkspaceId)),
    [activeWorkspaceId, sessions],
  );
  const globalSearchableSessions = useMemo(
    () => [...allSessions].sort((a, b) => compareSessionsForPalette(a, b, activeWorkspaceId)),
    [activeWorkspaceId, allSessions],
  );
  const searchableSessions = normalizedQuery ? globalSearchableSessions : activeSearchableSessions;

  const standardCommands: CommandPaletteItem[] = useMemo(
    () => [
      {
        id: "new-terminal",
        label: "New terminal",
        ...(launchBlocked && { detail: launchBlocked }),
        ...(activeWorkspaceAvailable ? { shortcut: shortcutKey(shortcutModifier, "T") } : {}),
        disabled: !activeWorkspaceAvailable,
        place: NEW_SESSION,
        run: onAddManualSession,
      },
      {
        id: "new-codex-session",
        label: "New Codex session",
        ...(launchBlocked && { detail: launchBlocked }),
        disabled: !activeWorkspaceAvailable,
        place: NEW_SESSION,
        run: () => onAddAgentSession("codex"),
      },
      {
        id: "new-claude-session",
        label: "New Claude session",
        ...(launchBlocked && { detail: launchBlocked }),
        disabled: !activeWorkspaceAvailable,
        place: NEW_SESSION,
        run: () => onAddAgentSession("claude"),
      },
      ...(geminiAvailable ? [{
        id: "new-gemini-session",
        label: "New Gemini session",
        ...(launchBlocked && { detail: launchBlocked }),
        disabled: !activeWorkspaceAvailable,
        place: NEW_SESSION,
        run: () => onAddAgentSession("gemini"),
      }] : []),
      ...(onOpenPlan ? [{ id: "new-plan", label: "Plan with Alfred", run: onOpenPlan }] : []),
      {
        id: "add-project",
        label: "Add project…",
        place: { at: ".project-navigator-add", detail: "Choose a folder to work in." },
        run: onAddProject,
      },
      {
        id: "new-workspace",
        label: "New scratch project",
        detail: "Without a folder",
        run: onAddWorkspace,
      },
      {
        id: "close-workspace",
        label: "Close current project",
        detail: canCloseWorkspace
          ? `Remove ${activeWorkspace?.label ?? "this project"} from the sidebar`
          : activeWorkspaceId === "A"
            ? "Pinned project"
            : sessions.length > 0
              ? "Close its running sessions first"
              : "No project selected",
        disabled: !canCloseWorkspace,
        run: onCloseWorkspace,
      },
      {
        id: "rename-workspace",
        label: "Rename current project",
        detail: activeWorkspace ? `Current name: ${activeWorkspace.label}` : "No active project",
        disabled: !activeWorkspace,
        ...(activeWorkspace && { place: {
          at: `.project-navigator [aria-label=${quoted(activeWorkspace.label + " project")}]`,
          detail: "Right-click a project to rename it, pin it or start a session in it.", shortcut: "Right-click",
        } }),
        run: onRenameWorkspace,
      },
      {
        id: "reveal-workspace-folder",
        label: "Show project in Finder",
        detail: activeWorkspace?.rootPath ? shortenPath(activeWorkspace.rootPath) : "No folder bound",
        disabled: !activeWorkspace?.rootPath,
        run: onOpenWorkspaceFolder,
      },
      {
        id: "open-workspace-terminal",
        label: `Open project in ${externalTerminalApp()}`,
        detail: activeWorkspace?.rootPath ? shortenPath(activeWorkspace.rootPath) : "No folder bound",
        disabled: !activeWorkspace?.rootPath,
        run: onOpenWorkspaceTerminal,
      },
      ...workspaces.map((workspace) => ({
        id: `switch-workspace-${workspace.id}`,
        label: `Switch to ${workspace.label}`,
        detail:
          workspace.id === activeWorkspaceId
            ? "Current project"
            : workspace.gitBranch
              ? `${shortenPath(workspace.rootPath ?? "local project")} on ${workspace.gitBranch}`
              : shortenPath(workspace.rootPath ?? "local project"),
        place: {
          at: `.project-navigator [aria-label=${quoted(workspace.label + " project")}]`,
          detail: "Click a project to work in it. Right-click it for more actions.",
        },
        run: () => onSelectWorkspace(workspace.id),
      })),
      ...searchableSessions.map((session) => {
        const workspace = workspaceById.get(session.workspaceId);
        const workspaceLabel = workspace?.label ?? `Project ${session.workspaceId}`;
        const location = session.cwd ?? workspace?.rootPath ?? "default project";
        return {
          id: `focus-session-${session.workspaceId}-${session.id}`,
          label: `Open ${session.title}`,
          detail: `${sessionStatusLabel(session, now)} in ${workspaceLabel}, ${shortenPath(location)}`,
          place: {
            at: `.session-tree-row[data-session-id=${quoted(session.id)}]`,
            detail: "⇧ click opens a session beside your work. ⌥ click visits it without changing the layout.",
          },
          run: () => onFocusSessionInWorkspace(session.workspaceId, session.id),
        };
      }),
      ...(normalizedQuery ? sessions : [])
        .filter(s => isSplitCandidate(s) && (layout && layout.ids.length > 1 ? layout.ids.includes(s.id) : s.id !== selectedSessionId))
        .map(s => ({
          id: "pin-session-" + s.id,
          label: layout && layout.ids.length > 1 ? (layout.pinned.includes(s.id) ? "Unpin " : "Pin ") + s.title : "Pin " + s.title + " under the focus",
          place: {
            at: `article[data-session-id=${quoted(s.id)}] .pane-pin`,
            detail: "A pinned pane stays in place when you open another session.",
          },
          run: () => onPinSession(s.id),
        })),
      ...(split && !split.picking ? [{
        id: "open-split",
        label: layout && layout.ids.length > 1 ? "Arrange split terminals" : "Split terminal",
        place: { at: ".terminal-split-action", detail: "Bring a running session beside this one, or start a new one there.", shortcut: "⇧ click a session" },
        run: split.pick,
      }] : []),
      ...(onOpenFiles ? [{
        id: "open-files",
        label: "Open files",
        ...(prefs.keys.files && { shortcut: shortcutLabel(prefs.keys.files) }),
        place: { at: toolsTab(":first-child"), detail: "Browse the focused session’s folder. Right-click a file for more actions." },
        run: onOpenFiles,
      }] : []),
      {
        id: "open-history",
        label: "History",
        detail: "Read, copy and resume past sessions",
        ...(prefs.keys.sessions && { shortcut: shortcutLabel(prefs.keys.sessions) }),
        place: { at: viewControl(prefs.pin === "sessions"), detail: "Search past sessions, read them and pick one up again." },
        run: onOpenHistory,
      },
      {
        id: "open-analytics",
        label: "Analytics",
        detail: "Cost, tokens and how you work with agents",
        place: { at: viewControl(prefs.pin === "analytics"), detail: "Views holds History and Analytics. Pin one to keep it at hand." },
        run: onOpenAnalytics,
      },
      {
        id: "open-settings",
        label: "Settings",
        detail: "Local Data & Privacy",
        ...(prefs.keys.settings && { shortcut: shortcutLabel(prefs.keys.settings) }),
        place: { at: '.navigator-footer [aria-label="Settings"]', detail: "Adjust the look, the terminal, shortcuts and saved data." },
        run: onOpenSettings,
      },
      {
        id: "open-context",
        label: "Details",
        place: { at: toolsTab(":last-child"), detail: "What the focused session is doing, beside Files and Changes." },
        run: onOpenContext,
      },
      {
        id: "toggle-sidebar",
        label: sidebarHidden ? "Show sidebar" : "Hide sidebar",
        ...(prefs.keys.sidebar && { shortcut: shortcutLabel(prefs.keys.sidebar) }),
        place: { at: sidebarHidden ? ".show-sidebar" : '[aria-label="Hide sidebar"]', detail: "Make room for terminals. Your projects stay as they are." },
        run: onToggleSidebar,
      },
      { id: "open-guide", label: "Guide and shortcuts", detail: "Help with terminals, files and keys", run: onOpenGuide },
      {
        id: "open-needs-you",
        label: "Open Needs you",
        detail: reviewQueuePreview
          ? `${reviewQueuePreview.sessionTitle} in ${reviewQueuePreview.workspaceLabel}`
          : "No queued decisions",
        ...(prefs.keys.visit && { shortcut: shortcutLabel(prefs.keys.visit) }),
        place: { at: ".needs-you-trigger", detail: "Answer a waiting session, then go back to the same layout." },
        run: onOpenNeedsYou,
      },
      {
        id: "close-selected-session",
        label: "Close focused session",
        detail: selectedSession ? selectedSession.title : "No focused session",
        ...(selectedSession ? { shortcut: shortcutKey(shortcutModifier, "W") } : {}),
        disabled: !selectedSession,
        run: () => {
          if (selectedSession) onCloseSession(selectedSession.id);
        },
      },
      {
        id: "restart-selected-session",
        label: "Resume focused session",
        detail: selectedSession
          ? selectedRestartable
            ? selectedSession.title
            : "Available after a session exits or errors"
          : "No focused session",
        disabled: !selectedSession || !selectedRestartable,
        run: () => {
          if (selectedSession && selectedRestartable) onRestartSession(selectedSession.id);
        },
      },
      {
        id: "open-focused-session-terminal",
        label: `Open focused session in ${externalTerminalApp()}`,
        detail: selectedFolder ? shortenPath(selectedFolder) : "No focused session folder",
        ...(selectedFolder ? { shortcut: shortcutKey(shortcutModifier, "Shift O") } : {}),
        disabled: !selectedFolder,
        run: () => {
          if (selectedFolder) onOpenSessionTerminal(selectedFolder);
        },
      },
      {
        id: "reveal-focused-session-folder",
        label: "Show focused session in Finder",
        detail: selectedFolder ? shortenPath(selectedFolder) : "No focused session folder",
        disabled: !selectedFolder,
        run: () => {
          if (selectedFolder) onOpenSessionFolder(selectedFolder);
        },
      },
      {
        id: "copy-focused-session-cwd",
        label: "Copy focused session path",
        detail: selectedFolder || "No focused session folder",
        disabled: !selectedFolder,
        run: () => {
          if (selectedFolder) onCopySessionCwd(selectedFolder);
        },
      },
      {
        id: "next-session",
        label: "Next session",
        shortcut: shortcutKey(shortcutModifier, "Shift ]"),
        disabled: sessions.length < 2 && (layout?.ids.length ?? 0) < 2,
        run: onFocusNextSession,
      },
      {
        id: "previous-session",
        label: "Previous session",
        shortcut: shortcutKey(shortcutModifier, "Shift ["),
        disabled: sessions.length < 2 && (layout?.ids.length ?? 0) < 2,
        run: onFocusPreviousSession,
      },
    ],
    [
      activeWorkspaceId,
      activeWorkspace,
      activeWorkspaceAvailable,
      launchBlocked,
      canCloseWorkspace,
      now,
      geminiAvailable,
      onAddAgentSession,
      onAddManualSession,
      onOpenPlan,
      onAddWorkspace,
      onAddProject,
      onCloseSession,
      onCloseWorkspace,
      onCopySessionCwd,
      onOpenWorkspaceFolder,
      onOpenWorkspaceTerminal,
      onOpenSessionFolder,
      onOpenSessionTerminal,
      onRenameWorkspace,
      onFocusSessionInWorkspace,
      onFocusNextSession,
      onFocusPreviousSession,
      onOpenContext,
      onOpenNeedsYou,
      onOpenSettings,
      onOpenAnalytics,
      onOpenGuide,
      onOpenHistory,
      onOpenFiles,
      onToggleSidebar,
      sidebarHidden,
      prefs,
      split,
      layout,
      onPinSession,
      onRestartSession,
      onSelectWorkspace,
      normalizedQuery,
      reviewQueuePreview,
      selectedFolder,
      selectedRestartable,
      selectedSession,
      selectedSessionId,
      sessions,
      shortcutModifier,
      searchableSessions,
      workspaceById,
      workspaces,
    ],
  );
  const base = layout ?? (split && singlePane(split.anchor.id));
  const hasRoom = base && base.ids.length < MAX_PANES;
  const arranging = split?.picking && base && base.ids.length > 1;
  const beside: CommandPaletteItem[] = split && hasRoom && (split.picking || normalizedQuery) ? globalSearchableSessions
    .filter(session => isSplitCandidate(session) && !base.ids.includes(session.id))
    .map(session => {
      const project = workspaceById.get(session.workspaceId)?.label ?? session.workspaceId;
      return {
        id: "beside-" + session.id,
        label: (split.picking ? "" : "Open beside · ") + project + " / " + session.title,
        detail: shortenPath(session.cwd),
        run: () => split.open(session.id),
      };
    }) : [];
  if (split?.picking && hasRoom) beside.push({
    id: "beside-new", label: "New session…", detail: "Choose a project and terminal", run: split.start,
  });
  if (arranging && base.ids.length > 2) {
    for (const id of base.ids) {
      const session = allSessions.find(s => s.id === id);
      if (!session || id === base.focus) continue;
      const project = workspaceById.get(session.workspaceId)?.label ?? session.workspaceId;
      beside.push({
        id: "swap-pane-" + id, label: project + " / " + session.title, detail: "Swap with " + split.anchor.title,
        run: () => split.arrange({ ...swapPanes(base, base.focus, id), maximized: false }),
      });
    }
  }
  const commands: CommandPaletteItem[] = split?.picking ? beside : standardCommands.concat(beside);
  const filteredCommands = filterCommands(commands, normalizedQuery);
  const paletteRows = groupPaletteCommands(filteredCommands, normalizedQuery !== "");
  // The rows in the order they are drawn, which the arrows walk and Enter falls back to.
  const enabledCommands = enabledRows(paletteRows);

  useEffect(() => {
    const activeStillVisible = filteredCommands.some((command) => command.id === activeCommandId && !command.disabled);
    if (activeStillVisible) return;
    setActiveCommandId(enabledCommands[0]?.id ?? null);
  }, [activeCommandId, enabledCommands, filteredCommands]);

  const choice = enabledCommands.find(item => item.id === activeCommandId) ?? enabledCommands[0];
  const preview = split?.picking && base && choice
    ? choice.id.startsWith("swap-pane-")
      ? { ...swapPanes(base, base.focus, choice.id.slice("swap-pane-".length)), maximized: false }
      : addPane(base, choice.id === "beside-new" ? "" : choice.id.slice("beside-".length))
    : null;

  const canShow = ({ place }: CommandPaletteItem) => place !== undefined
    && (visibleControl(place.at) !== null || (sidebarHidden && /^\.(project-navigator|navigator-|session-tree)/.test(place.at)));
  const show = (command: CommandPaletteItem) => {
    if (!command.place || !canShow(command)) return;
    const shortcut = command.place.shortcut ?? command.shortcut;
    const cue = { label: command.label, at: command.place.at, detail: command.place.detail, ...(shortcut && { shortcut }) };
    runAndClose(() => onShow(cue));
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      trapDialogFocus(event, panelRef.current);
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (enabledCommands.length === 0) return;
      const currentIndex = Math.max(
        0,
        enabledCommands.findIndex((command) => command.id === activeCommandId),
      );
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const nextId = enabledCommands[(currentIndex + delta + enabledCommands.length) % enabledCommands.length]?.id ?? null;
      setActiveCommandId(nextId);
      if (nextId) panelRef.current?.querySelector(`[data-command-id="${CSS.escape(nextId)}"]`)?.scrollIntoView?.({ block: "nearest" });
      return;
    }

    if (event.key === "Enter" && event.altKey) {
      event.preventDefault();
      if (choice) show(choice);
      return;
    }

    // A focused row runs itself, as any button does.
    if (event.key === "Enter" && event.target === inputRef.current) {
      const currentQuery = queryRef.current.trim().toLowerCase();
      const currentEnabledCommands = enabledRows(groupPaletteCommands(filterCommands(commands, currentQuery), currentQuery !== ""));
      const command =
        currentEnabledCommands.find((item) => item.id === activeCommandId) ?? currentEnabledCommands[0];
      if (!command) return;
      event.preventDefault();
      runAndClose(command.run);
    }
  };

  return (
    <div className="command-palette-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        ref={panelRef}
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label={arranging ? "Arrange terminals" : split?.picking ? "Open beside" : "Command palette"}
        onKeyDown={handleKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="command-palette-search">
          <Search size={15} />
          <input
            ref={inputRef}
            value={query}
            placeholder={arranging && !hasRoom ? "Find a pane to swap with…" : split?.picking ? "Find a running terminal by project or session…" : "Type a command..."}
            aria-label="Search commands"
            onChange={(event) => {
              queryRef.current = event.target.value;
              onChangeQuery(event.target.value);
            }}
          />
          <kbd>esc</kbd>
        </div>
        {preview && (
          <div className="pane-map" data-count={preview.ids.length} aria-hidden="true">
            {preview.ids.map(id => {
              const session = allSessions.find(s => s.id === id) ?? (split?.anchor.id === id ? split.anchor : undefined);
              return <div key={id} data-pane={paneSide(preview, id)} className={preview.focus === id ? "destination" : undefined}>
                {session && <span>{workspaceById.get(session.workspaceId)?.label}</span>}
                <strong>{session?.title ?? "New session"}</strong>
              </div>;
            })}
          </div>
        )}
        <div className="command-palette-list" role="listbox" aria-label="Commands">
          {paletteRows.map((row) =>
            row.type === "group" ? (
              <div className="command-palette-group" key={row.id} role="presentation">
                {split?.picking && row.label !== "Swap panes" ? (arranging ? "Add a pane" : "Open beside " + split.anchor.title) : row.label}
              </div>
            ) : (
              <div key={row.command.id} className="command-palette-row" role="presentation">
                <button
                  type="button"
                  className={row.command.id === activeCommandId ? "active" : ""}
                  role="option"
                  aria-selected={row.command.id === activeCommandId}
                  disabled={row.command.disabled}
                  data-command-id={row.command.id}
                  onClick={() => runAndClose(row.command.run)}
                  onFocus={() => setActiveCommandId(row.command.id)}
                  // Move, not enter: a list scrolling under a resting pointer must not take the highlight.
                  onMouseMove={() => setActiveCommandId(row.command.id)}
                >
                  <span>{row.command.label}</span>
                  {row.command.detail && <small>{row.command.detail}</small>}
                  {row.command.shortcut && <kbd className="command-palette-shortcut">{row.command.shortcut}</kbd>}
                </button>
                {row.command.id === activeCommandId && canShow(row.command) && (
                  <button type="button" className="command-palette-show" tabIndex={-1} title={`Show where to find “${row.command.label}”`}
                    onClick={() => show(row.command)}>
                    Show me <kbd>⌥ Enter</kbd>
                  </button>
                )}
              </div>
            ),
          )}
          {filteredCommands.length === 0 && (
            <div className="command-palette-empty" role="status">
              {split?.picking ? "No matching terminals." : "No matching command."}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function sessionStatusLabel(session: SessionTile, now: number): string {
  return sessionState(session, "ready", now).label;
}

function compareSessionsForPalette(a: SessionTile, b: SessionTile, activeWorkspaceId: string): number {
  const aWorkspaceBias = a.workspaceId === activeWorkspaceId ? 0 : 1;
  const bWorkspaceBias = b.workspaceId === activeWorkspaceId ? 0 : 1;
  if (aWorkspaceBias !== bWorkspaceBias) return aWorkspaceBias - bWorkspaceBias;

  const aActivity = a.lastActivityAt ?? a.lastOutputAt ?? a.createdAt ?? 0;
  const bActivity = b.lastActivityAt ?? b.lastOutputAt ?? b.createdAt ?? 0;
  return bActivity - aActivity;
}

function isRestartableSession(session: SessionTile): boolean {
  return isRestartable(sessionState(session), session.runtimeStatus);
}

function filterCommands(commands: CommandPaletteItem[], normalizedQuery: string): CommandPaletteItem[] {
  if (!normalizedQuery) return commands;

  const labelMatches = commands.filter((command) => command.label.toLowerCase().includes(normalizedQuery));
  const labelMatchIds = new Set(labelMatches.map((command) => command.id));
  const detailMatches = commands.filter(
    (command) => !labelMatchIds.has(command.id) && Boolean(command.detail?.toLowerCase().includes(normalizedQuery)),
  );

  return [...labelMatches, ...detailMatches];
}

type CommandPaletteRow =
  | { type: "group"; id: string; label: string }
  | { type: "command"; command: CommandPaletteItem };

function enabledRows(rows: CommandPaletteRow[]): CommandPaletteItem[] {
  return rows.flatMap((row) => row.type === "command" && !row.command.disabled ? [row.command] : []);
}

/** Without a query the groups keep a fixed order; with one, the group of the best match comes first. */
function groupPaletteCommands(commands: CommandPaletteItem[], ranked: boolean): CommandPaletteRow[] {
  const rows: CommandPaletteRow[] = [];
  const groupOrder = ranked
    ? [...new Set(commands.map((command) => commandGroupLabel(command.id)))]
    : ["Launch", "Projects", "Review and resume", "Focused session", "Layout", "Swap panes", "Commands"];

  for (const group of groupOrder) {
    const groupCommands = commands.filter((command) => commandGroupLabel(command.id) === group);
    if (groupCommands.length > 0) {
      rows.push({
        type: "group",
        id: `group-${rows.length}-${group.toLowerCase().replace(/\W+/g, "-")}`,
        label: group,
      });
      rows.push(...groupCommands.map((command) => ({ type: "command" as const, command })));
    }
  }

  return rows;
}

function commandGroupLabel(commandId: string): string {
  if (commandId.startsWith("swap-pane-")) return "Swap panes";
  if (commandId.startsWith("beside-") || commandId === "open-split") return "Layout";
  if (
    commandId.includes("review") ||
    commandId === "open-needs-you"
  ) {
    return "Review and resume";
  }

  if (
    commandId.includes("workspace") ||
    commandId.startsWith("switch-workspace")
  ) {
    return "Projects";
  }

  if (commandId === "new-terminal" || (commandId.startsWith("new-") && commandId.endsWith("-session"))) {
    return "Launch";
  }

  if (
    commandId.includes("selected-session") ||
    commandId.includes("focused-session") ||
    commandId === "next-session" ||
    commandId === "previous-session"
  ) {
    return "Focused session";
  }

  return "Commands";
}
