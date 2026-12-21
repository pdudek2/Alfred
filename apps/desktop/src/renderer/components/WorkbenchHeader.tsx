import { AppWindow, ArrowLeftRight, ChevronRight, Columns2, Search } from "lucide-react";
import { fileName, type PanelTab } from "../page-panel-state";
import { TabMark } from "./PagePanel";
import type { Ref } from "react";
import type { HistorySelection } from "../history-presentation";
import type { SessionTile } from "../session-state";
import { sessionState } from "../session-status";
import { AlfredSignalGlyph } from "./AlfredSignalGlyph";
import { SessionStatusGlyph } from "./SessionStatusGlyph";

export type PrimarySurface = "work" | "sessions" | "analytics" | "settings";

const SURFACE_TITLES: Record<PrimarySurface, string> = { work: "Deck", sessions: "History", analytics: "Analytics", settings: "Settings" };

export type WorkbenchHeaderProps = {
  activeSurface: PrimarySurface;
  commandPaletteTriggerRef?: Ref<HTMLButtonElement>;
  /** The session open in History's reader; it follows "History" in the breadcrumb. */
  historySelection?: HistorySelection | null;
  needsYouCount: number;
  needsYouOpen: boolean;
  needsYouTriggerRef?: Ref<HTMLButtonElement>;
  now: number;
  previewAvailable: boolean;
  previewOpen: boolean;
  /** The tab the panel beside the terminal shows or would bring back, and how many more are open; null with none. */
  openFiles: { active: PanelTab; more: number } | null;
  filesOpen: boolean;
  projectDetail: string;
  projectLabel: string;
  selectedSession: SessionTile | null;
  /** Where the focused terminal puts who runs it, since when, and its menu. */
  sessionMetaRef?: Ref<HTMLDivElement>;
  shortcutModifier: "Cmd" | "Ctrl";
  onOpenCommandPalette: () => void;
  onToggleNeedsYou: () => void;
  onTogglePreview: () => void;
  onToggleFiles: () => void;
  onSplit?: (() => void) | undefined;
  onSwap?: (() => void) | undefined;
};

export function WorkbenchHeader({
  activeSurface,
  commandPaletteTriggerRef,
  historySelection = null,
  needsYouCount,
  needsYouOpen,
  needsYouTriggerRef,
  now,
  previewAvailable,
  previewOpen,
  openFiles,
  filesOpen,
  projectDetail,
  projectLabel,
  selectedSession,
  sessionMetaRef,
  shortcutModifier,
  onOpenCommandPalette,
  onToggleNeedsYou,
  onTogglePreview,
  onToggleFiles,
  onSplit,
  onSwap,
}: WorkbenchHeaderProps) {
  const onDeck = activeSurface === "work";
  const session = onDeck ? selectedSession : null;
  const state = session ? sessionState(session, "ready", now) : null;
  const key = (letter: string) => shortcutModifier === "Cmd" ? `⌘${letter}` : `Ctrl ${letter}`;

  return (
    <header className="workbench-header" data-testid="workbench-header">
      <nav className="workbench-breadcrumb" aria-label="Breadcrumb">
        {session && state ? (
          <>
            <span className="workbench-breadcrumb-parent" title={projectDetail}>{projectLabel}</span>
            <ChevronRight aria-hidden="true" size={12} />
            <span className="workbench-breadcrumb-current">
              <SessionStatusGlyph kind={state.kind} label={state.label} size={13} />
              <span className="workbench-session-title">{session.title}</span>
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
      <div className="workbench-actions">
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
            <span className="workbench-divider" aria-hidden="true" />
          </>
        )}
        {onDeck && (onSplit || onSwap) && (
          <button
            type="button"
            className="workbench-preview-toggle terminal-split-action"
            aria-label={onSwap ? "Swap panes" : "Split terminal"}
            title={onSwap ? "Swap panes" : "Open another running terminal beside this one"}
            onClick={onSwap ?? onSplit}
          >
            {onSwap ? <ArrowLeftRight size={14} /> : <Columns2 size={14} />}
            <span>{onSwap ? "Swap" : "Split"}</span>
          </button>
        )}
        {needsYouCount > 0 && (
          <button
            ref={needsYouTriggerRef}
            type="button"
            className="workbench-needs-you"
            aria-label={`Needs you, ${needsYouCount} session${needsYouCount === 1 ? "" : "s"}`}
            aria-expanded={needsYouOpen}
            aria-haspopup="dialog"
            title={`Needs you (${key("J")})`}
            onClick={onToggleNeedsYou}
          >
            <AlfredSignalGlyph />
            <span>{needsYouCount} {needsYouCount === 1 ? "needs" : "need"} you</span>
          </button>
        )}
        <button
          ref={commandPaletteTriggerRef}
          type="button"
          className="workbench-control"
          aria-label="Open command palette"
          title={`Search (${key("K")})`}
          onClick={onOpenCommandPalette}
        >
          <Search aria-hidden="true" size={13} />
          <kbd>{key("K")}</kbd>
        </button>
      </div>
    </header>
  );
}
