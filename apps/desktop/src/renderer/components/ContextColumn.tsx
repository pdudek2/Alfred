import { usePreferences } from "../preferences";
import { useEffect, useRef, useState } from "react";
import { ListCollapse, PanelRightClose } from "lucide-react";
import type { TerminalFileChange } from "../../shared/terminal-ipc";
import { getDesktopWorkspaceApi } from "../desktop-api";
import { moveTabFocus } from "../tab-keys";
import { AgentTimelinePanel, type AgentTimelinePanelProps } from "./AgentTimelinePanel";
import { ChangesList } from "./ChangesList";
import { FilesFilter, type FilesFilterProps } from "./FilesFilter";
import type { TreeListings } from "./FileTree";
import "./tools-column.css";

export type ToolsTab = "files" | "changes" | "details";

export type ContextColumnProps = {
  contextOpen: boolean;
  onClose: () => void;
  dismissalSuspended?: boolean;
  focusRequestKey: number;
  /** ⌘P: the Files tab's filter takes the keyboard. */
  filterFocusKey: number;
  shortcutModifier: "Cmd" | "Ctrl";
  tab: ToolsTab;
  onSelectTab: (tab: ToolsTab) => void;
  /** The focused session's folder and changes; none without a session. */
  session: {
    folder: string;
    changedFiles: readonly TerminalFileChange[];
    /** The file showing in the panel beside the terminal. */
    activePath: string | null;
    onOpen: FilesFilterProps["onOpen"];
    beside?: FilesFilterProps["beside"];
    onPastePath: (path: string) => void;
    onPathChange: (path: string, next: string | null) => void;
  } | null;
  timelineProps: AgentTimelinePanelProps;
};

const TAB_LABELS: Record<ToolsTab, string> = { files: "Files", changes: "Changes", details: "Details" };

/**
 * Tools holds the column the session stack had: the session's files, the files its agent changed, and Details. It is
 * a column, not a drawer: ⌘I hides and shows it, and Escape stays with whatever has focus.
 */
export function ContextColumn({
  contextOpen,
  onClose,
  dismissalSuspended = false,
  focusRequestKey,
  filterFocusKey,
  shortcutModifier,
  tab,
  onSelectTab,
  session,
  timelineProps,
}: ContextColumnProps) {
  const { prefs } = usePreferences();
  const shortcut = (key: string) => (shortcutModifier === "Cmd" ? "⌘" : "Ctrl ") + key.toUpperCase();
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const handledFocusRequestKeyRef = useRef(0);
  const [showTechnical, setShowTechnical] = useState(false);
  const [listings] = useState<TreeListings>(() => new Map());
  const [collapseRequest, setCollapseRequest] = useState(0);
  const filterRef = useRef<HTMLInputElement | null>(null);
  const handledFilterKeyRef = useRef(filterFocusKey);

  useEffect(() => {
    if (!contextOpen || tab !== "files" || filterFocusKey === handledFilterKeyRef.current) return;
    handledFilterKeyRef.current = filterFocusKey;
    const frame = requestAnimationFrame(() => {
      filterRef.current?.focus();
      filterRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [contextOpen, filterFocusKey, tab]);

  useEffect(() => {
    if (!contextOpen || focusRequestKey === handledFocusRequestKeyRef.current) return;
    handledFocusRequestKeyRef.current = focusRequestKey;
    if (dismissalSuspended) return;
    const frame = requestAnimationFrame(() => tabsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
    return () => cancelAnimationFrame(frame);
  }, [contextOpen, dismissalSuspended, focusRequestKey]);

  const watchedFolder = contextOpen && tab === "files" ? session?.folder : null;
  const [filesRevision, setFilesRevision] = useState(0);
  useEffect(() => {
    if (!watchedFolder) return;
    return getDesktopWorkspaceApi()?.watchFiles({ path: watchedFolder }, () => setFilesRevision(value => value + 1));
  }, [watchedFolder]);

  const changes = session?.changedFiles.length ?? 0;
  const changesSignature = session?.changedFiles.map((file) => `${file.path}:${file.additions}:${file.deletions}`).join("|") ?? "";
  const refreshKey = `${filesRevision}:${changesSignature}`;

  return (
    <aside
      aria-label="Tools"
      className={`context-column ${contextOpen ? "open" : "closed"}`}
      data-testid="context-column"
    >
      <div
        className={`context-drawer ${contextOpen ? "open" : "closed"}`}
        data-testid="context-drawer"
        aria-hidden={contextOpen ? "false" : "true"}
        inert={!contextOpen || undefined}
      >
        <div className="tools-head">
          <div ref={tabsRef} className="tools-tabs" role="tablist" aria-label="Tools" onKeyDown={moveTabFocus}>
            {(["files", "changes", "details"] as const).map((name) => (
              <button
                key={name}
                type="button"
                role="tab"
                id={`tools-tab-${name}`}
                aria-selected={tab === name}
                aria-controls="tools-panel"
                tabIndex={tab === name ? 0 : -1}
                onClick={() => onSelectTab(name)}
              >
                {TAB_LABELS[name]}
                {name === "changes" && changes > 0 && <>{" "}<span className="tools-tab-count">{changes}</span></>}
              </button>
            ))}
          </div>
          {tab === "files" && session && (
            <button
              type="button"
              className="tools-action"
              aria-label="Collapse all folders"
              title="Collapse all folders"
              onClick={() => setCollapseRequest((count) => count + 1)}
            >
              <ListCollapse aria-hidden="true" size={14} />
            </button>
          )}
          <button type="button" className="tools-action" aria-label="Close tools" onClick={onClose}
            title={"Close tools (" + shortcut(prefs.keys.tools) + ")"}>
            <PanelRightClose aria-hidden="true" size={14} />
          </button>
        </div>
        <div id="tools-panel" className={`tools-panel tools-panel-${tab}`} role="tabpanel" aria-labelledby={`tools-tab-${tab}`}>
          {tab === "details" && <AgentTimelinePanel {...timelineProps} />}
          {tab === "files" && (session
            ? (
              <FilesFilter
                key={session.folder}
                folder={session.folder}
                listings={listings}
                refreshKey={refreshKey}
                shortcut={shortcut(prefs.keys.files)}
                inputRef={filterRef}
                onOpen={session.onOpen}
                onPastePath={session.onPastePath}
                activePath={session.activePath}
                beside={session.beside}
                collapseRequest={collapseRequest}
                showTechnical={showTechnical}
                onToggleTechnical={() => setShowTechnical(value => !value)}
                onPathChange={session.onPathChange}
                onRefresh={() => setFilesRevision(value => value + 1)}
              />
            )
            : <p className="tools-empty">No session is focused</p>)}
          {tab === "changes" && (session
            ? <ChangesList files={session.changedFiles} folder={session.folder} onOpen={session.onOpen} />
            : <p className="tools-empty">No session is focused</p>)}
        </div>
      </div>
    </aside>
  );
}
