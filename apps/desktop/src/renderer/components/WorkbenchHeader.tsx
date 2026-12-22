import { usePreferences, shortcutLabel } from "../preferences";
import { AppWindow, ArrowLeft, ArrowLeftRight, Rows2, ChevronRight, Columns2, PanelLeft, LayoutGrid, FolderOpen, PanelLeftOpen } from "lucide-react";
import { fileName, type PanelTab } from "../page-panel-state";
import { TabMark } from "./PagePanel";
import type { ReactNode, Ref } from "react";
import type { HistorySelection } from "../history-presentation";
import type { SessionTile } from "../session-state";
import { sessionState } from "../session-status";
import { sessionTileKind, tileKindMeta } from "../tile-kind";
import { TileKindIcon } from "../tile-kind-icon";
import { SessionStatusGlyph } from "./SessionStatusGlyph";

export type PrimarySurface = "work" | "sessions" | "analytics" | "settings";

const SURFACE_TITLES: Record<PrimarySurface, string> = { work: "Deck", sessions: "History", analytics: "Analytics", settings: "Settings" };

export type WorkbenchHeaderProps = {
  activeSurface: PrimarySurface;
  /** The session open in History's reader; it follows "History" in the breadcrumb. */
  historySelection?: HistorySelection | null;
  now: number;
  previewAvailable: boolean;
  previewOpen: boolean;
  /** The tab the panel beside the terminal shows or would bring back, and how many more are open; null with none. */
  openFiles: { active: PanelTab; more: number } | null;
  filesOpen: boolean;
  projectDetail: string;
  projectLabel: string;
  selectedSession: SessionTile | null;
  onCompare?: (() => void) | undefined;
  onBackToTerminal?: (() => void) | undefined;
  onReturn?: (() => void) | undefined;
  needsYouButton?: ReactNode;
  sessionMetaRef?: Ref<HTMLDivElement>;
  onTogglePreview: () => void;
  onToggleFiles: () => void;
  onShowSidebar?: (() => void) | undefined;
  onBrowseFiles?: (() => void) | undefined;
  onSplit?: (() => void) | undefined;
  multiple?: boolean;
  stacked?: boolean;
  onRotate?: (() => void) | undefined;
  onSwap?: (() => void) | undefined;
};

export function WorkbenchHeader({
  activeSurface,
  historySelection = null,
  now,
  previewAvailable,
  previewOpen,
  openFiles,
  filesOpen,
  projectDetail,
  projectLabel,
  selectedSession,
  needsYouButton,
  onReturn,
  onCompare,
  onBackToTerminal,
  sessionMetaRef,
  onTogglePreview,
  onToggleFiles,
  onShowSidebar,
  onBrowseFiles,
  onSplit,
  onSwap, multiple, stacked, onRotate,
}: WorkbenchHeaderProps) {
  const { prefs } = usePreferences();
  const onDeck = activeSurface === "work";
  const session = onDeck ? selectedSession : null;
  const kind = session && sessionTileKind(session);
  const state = session ? sessionState(session, "ready", now) : null;

  return (
    <header className={`workbench-header${multiple && onDeck && !onBackToTerminal ? " has-pair" : ""}`} data-testid="workbench-header">
      {onShowSidebar && (
        <button type="button" className="show-sidebar" aria-label="Show sidebar" title="Show sidebar"
          onMouseDown={event => event.preventDefault()} onClick={onShowSidebar}>
          <PanelLeftOpen size={16} />
        </button>
      )}
      {onBackToTerminal ? (
        <button type="button" className="visit-back" onClick={onBackToTerminal}>
          <ArrowLeft size={15} aria-hidden="true" />
          Back to terminal
        </button>
      ) : onReturn && (
        <button type="button" className="visit-back" onClick={onReturn}>
          <ArrowLeft size={15} aria-hidden="true" />
          Back to workspace
          <kbd aria-hidden="true">{shortcutLabel(prefs.keys.visit)}</kbd>
        </button>
      )}
      {needsYouButton}
      <nav className={multiple && onDeck && !onBackToTerminal ? "visually-hidden" : "workbench-breadcrumb"} aria-label="Breadcrumb">
        {session && kind && state ? (
          <>
            <span className={`session-meta-kind kind-${kind}`} title={tileKindMeta(kind).label}>
              <TileKindIcon kind={kind} size={15} />
              <span className="visually-hidden">{tileKindMeta(kind).label}</span>
            </span>
            <span className="workbench-breadcrumb-parent" title={projectDetail}>{projectLabel}</span>
            <ChevronRight aria-hidden="true" size={12} />
            <span className="workbench-breadcrumb-current">
              <span className="workbench-session-title">{session.title}</span>
              <SessionStatusGlyph kind={state.kind} label={state.label} size={13} />
            </span>
          </>
        ) : activeSurface === "sessions" && historySelection ? (
          <>
            <span className="workbench-breadcrumb-parent">History</span>
            <ChevronRight aria-hidden="true" size={12} />
            <span className="workbench-breadcrumb-current">
              <SessionStatusGlyph kind={historySelection.status.kind} label={historySelection.status.label} size={13} />
              <span className="workbench-session-title workbench-history-title">{historySelection.title}</span>
            </span>
          </>
        ) : (
          <span className="workbench-breadcrumb-current" title={onDeck ? projectDetail : undefined}>
            <span className="workbench-surface-title">{onDeck ? projectLabel : SURFACE_TITLES[activeSurface]}</span>
          </span>
        )}
      </nav>
      {onDeck && <div className="workbench-session-meta" ref={sessionMetaRef} />}
      {!onBackToTerminal && <div className="workbench-actions">
        {onDeck && (previewAvailable || openFiles) && (
          <>
            {openFiles && (() => {
              const label = `${filesOpen ? "Hide" : "Show"} open files, ${fileName(openFiles.active.path)}${openFiles.more > 0 ? ` and ${openFiles.more} more` : ""}`;
              return (
                <button
                  type="button"
                  className="workbench-preview-toggle workbench-files-toggle"
                  aria-pressed={filesOpen}
                  aria-label={label}
                  title={label}
                  onClick={onToggleFiles}
                >
                  <TabMark tab={openFiles.active} />
                  <span className="workbench-files-name">{fileName(openFiles.active.path)}</span>
                  {openFiles.more > 0 && <span className="workbench-files-more">+{openFiles.more}</span>}
                </button>
              );
            })()}
            {previewAvailable && (
              <button
                type="button"
                className="workbench-preview-toggle"
                aria-pressed={previewOpen}
                title={previewOpen ? "Hide Preview" : "Show Preview"}
                onClick={onTogglePreview}
              >
                <AppWindow aria-hidden="true" size={13} />
                <span>Preview</span>
              </button>
            )}
            {onCompare && (
              <button type="button" className="workbench-preview-toggle" onClick={onCompare}
                title="Compare with Preview" aria-label="Compare with Preview">
                <PanelLeft aria-hidden="true" size={14} /> Compare
              </button>
            )}
            <span className="workbench-divider" aria-hidden="true" />
          </>
        )}
        {onDeck && onBrowseFiles && !openFiles && (
          <button type="button" aria-label="Browse files" title="Browse files" onClick={onBrowseFiles}>
            <FolderOpen size={15} /> Files
          </button>
        )}
        {onDeck && onRotate && (
          <button type="button" className="workbench-preview-toggle" onClick={onRotate}
            title={stacked ? "Arrange side by side" : "Stack vertically"} aria-label={stacked ? "Arrange side by side" : "Stack vertically"}>
            {stacked ? <Columns2 size={15} /> : <Rows2 size={15} />}
          </button>
        )}
        {onDeck && onSwap && (
          <button type="button" className="workbench-preview-toggle" aria-label="Swap panes" title="Swap panes" onClick={onSwap}>
            <ArrowLeftRight size={15} />
          </button>
        )}
        {onDeck && onSplit && (
          <button type="button" className="workbench-preview-toggle terminal-split-action" aria-label={multiple ? "Layout" : "Split terminal"}
            title={multiple ? "Arrange terminals" : "Open a running terminal or start a new one beside this one"} onClick={onSplit}>
            {multiple ? <LayoutGrid size={14} /> : <Columns2 size={14} />}<span>{multiple ? "Layout" : "Split"}</span>
          </button>
        )}
      </div>}
    </header>
  );
}
