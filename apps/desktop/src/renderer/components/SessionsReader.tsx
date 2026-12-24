import { Check, Columns2, Copy, GitBranch } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { TranscriptBlock, TranscriptPage } from "../../shared/sessions-ipc";
import { historyTimestamp, type HistoryRow } from "../history-presentation";
import { TileKindIcon } from "../tile-kind-icon";
import type { SessionsPrimaryAction } from "../sessions-projection";
import { ghosttyVesperTerminalProfile } from "../terminal-visual-profile";

export type SessionsReaderStatus = "idle" | "loading" | "ready" | "missing" | "error";

export type SessionsReaderEmptyState = {
  title: string;
  detail: string;
  primaryAction: {
    label: string;
    onClick: () => void;
  };
  secondaryAction?: {
    label: string;
    onClick: () => void;
  };
};

export type SessionsSavedActions = {
  ended: boolean;
  onDiscard: () => void;
};

export type SessionsSavedActionFeedback = {
  detail: string;
  title: string;
  warning: boolean;
};

type SessionsReaderProps = {
  pages: TranscriptPage[];
  primaryAction: SessionsPrimaryAction | null;
  savedActionFeedback: SessionsSavedActionFeedback | null;
  savedActions: SessionsSavedActions | null;
  archiveAction: { label: string; run: () => void } | null;
  recoveryReview: {
    command: string;
    cwd: string;
    reason: string;
  } | null;
  readerRef: RefObject<HTMLDivElement | null>;
  row: HistoryRow | undefined;
  branch: string | undefined;
  emptyState: SessionsReaderEmptyState | null;
  status: SessionsReaderStatus;
  pageError: string | null;
  readerMode: "conversation" | "raw";
  canReadRaw: boolean;
  onLoadMore: () => void;
  /** Copies the whole conversation, pages not loaded yet included. */
  onCopyTranscript: () => Promise<boolean>;
  onRetryTranscript: () => void;
  onPrimaryAction: () => void;
  onBeside?: (() => void) | undefined;
  onReaderModeChange: (mode: "conversation" | "raw") => void;
  onScrollTopChange: (scrollTop: number) => void;
  onFocus: () => void;
};

export function SessionsReader({
  pages,
  primaryAction,
  savedActionFeedback,
  savedActions,
  archiveAction,
  recoveryReview,
  readerRef,
  row,
  branch,
  emptyState,
  status,
  pageError,
  readerMode,
  canReadRaw,
  onLoadMore,
  onCopyTranscript,
  onRetryTranscript,
  onPrimaryAction,
  onBeside,
  onReaderModeChange,
  onScrollTopChange,
  onFocus,
}: SessionsReaderProps) {
  const selected = row?.summary;
  const Pane = selected ? "article" : "div";
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [discardArmed, setDiscardArmed] = useState(false);
  useEffect(() => { setDiscardArmed(false); }, [selected?.sessionKey]);
  useEffect(() => {
    if (!discardArmed) return;
    const timeout = window.setTimeout(() => setDiscardArmed(false), 5_000);
    return () => window.clearTimeout(timeout);
  }, [discardArmed]);
  const detailsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const detailsCloseRef = useRef<HTMLButtonElement | null>(null);
  const blocks = pages.flatMap((page) => page.blocks);
  // A session Alfred ran in a terminal has scrollback; a Codex conversation has a transcript.
  const transcriptLabel = selected?.source === "managed" && !selected.contentSessionKey ? "Scrollback" : "Transcript";
  const nextCursor = pages.at(-1)?.nextCursor ?? null;
  const partial = pages.some((page) => page.partial);

  const closeDetails = (focus: "trigger" | "reader" = "trigger") => {
    setDetailsOpen(false);
    requestAnimationFrame(() => {
      if (focus === "reader") readerRef.current?.focus();
      else detailsTriggerRef.current?.focus();
    });
  };

  useEffect(() => {
    setDetailsOpen(false);
  }, [selected?.sessionKey]);

  useEffect(() => {
    if (detailsOpen) detailsCloseRef.current?.focus();
  }, [detailsOpen]);

  return (
    <main
      className={`sessions-reader${detailsOpen ? " sessions-reader--details-open" : ""}`}
      aria-label="Session reader"
      onFocusCapture={onFocus}
      onKeyDownCapture={(event) => {
        if (event.key === "Escape" && discardArmed) {
          event.preventDefault();
          event.stopPropagation();
          setDiscardArmed(false);
          return;
        }
        if (!detailsOpen || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        closeDetails();
      }}
    >
      <div className="sessions-reader__body">
        <Pane className="sessions-transcript" aria-label={selected?.title}>
          {selected && row && (
            <>
              {(primaryAction || savedActions || archiveAction) && (
                <footer className="sessions-reader__actions">
                  {primaryAction && (
                    <button type="button" className="sessions-reader__primary" onClick={onPrimaryAction}>
                      {primaryAction.label}
                    </button>
                  )}
                  {onBeside && (
                    <button type="button" onClick={onBeside}>
                      <Columns2 size={14} aria-hidden="true" /> Open beside
                    </button>
                  )}
                  {archiveAction && <button type="button" onClick={archiveAction.run}>{archiveAction.label}</button>}
                  {savedActions && (
                    <div
                      className="sessions-reader__saved-actions"
                      role="toolbar"
                      aria-label={savedActions.ended ? "Ended session actions" : "Asleep session actions"}
                    >
                      <button
                        type="button"
                        className="sessions-reader__discard"
                        aria-label={savedActions.ended ? "Discard ended session" : "Discard asleep session"}
                        onClick={() => {
                          if (!discardArmed) {
                            setDiscardArmed(true);
                            return;
                          }
                          setDiscardArmed(false);
                          savedActions.onDiscard();
                        }}
                      >
                        {discardArmed ? "Discard?" : "Discard"}
                      </button>
                    </div>
                  )}
                </footer>
              )}
              {savedActionFeedback && (
                <section
                  className={`sessions-saved-action-feedback${savedActionFeedback.warning ? " warning" : ""}`}
                  role={savedActionFeedback.warning ? "alert" : "status"}
                  aria-label={savedActionFeedback.warning
                    ? "Asleep session action failed"
                    : "Asleep session action result"}
                >
                  <strong>{savedActionFeedback.title}</strong>
                  <span>{savedActionFeedback.detail}</span>
                </section>
              )}
              {recoveryReview && (
                <section className="sessions-recovery-review" aria-label="Resume review">
                  <strong>Confirm resume</strong>
                  <span>{recoveryReview.reason}</span>
                  <code>{recoveryReview.command}</code>
                  <span>{recoveryReview.cwd}</span>
                </section>
              )}
              <header>
                <div className="sessions-transcript__location">
                  <span title={row.project}>{row.project}</span>
                  {branch && (
                    <span className="sessions-transcript__branch" title={branch}>
                      <GitBranch size={13} aria-label="Branch" />
                      <span>{branch}</span>
                    </span>
                  )}
                  {status === "ready" && blocks.length > 0 && (
                    <CopyTranscript key={`${selected.sessionKey}\n${readerMode}`} label={transcriptLabel} onCopy={onCopyTranscript} />
                  )}
                  <button
                    ref={detailsTriggerRef}
                    type="button"
                    aria-controls="sessions-run-details"
                    aria-expanded={detailsOpen}
                    onClick={() => setDetailsOpen(true)}
                  >
                    Run details
                  </button>
                </div>
                <h2 title={selected.title}>{selected.title}</h2>
                <p>
                  {selected.source === "managed" && "Alfred · "}{row.program} ·{" "}
                  <time dateTime={new Date(selected.updatedAt).toISOString()}>{historyTimestamp(selected.updatedAt)}</time>
                  {" · "}<span data-state={row.status.kind}>{row.stateLabel}</span>
                </p>
              </header>
            </>
          )}
          <div
            ref={readerRef}
            className="sessions-reader__scroll"
            role={selected ? "region" : undefined}
            aria-label={selected ? transcriptLabel : undefined}
            tabIndex={-1}
            onScroll={(event) => onScrollTopChange(event.currentTarget.scrollTop)}
          >
            {!row && emptyState ? (
              <div className="sessions-reader__start" role="status">
                <strong>{emptyState.title}</strong>
                <p>{emptyState.detail}</p>
                <div className="sessions-reader__start-actions">
                  <button type="button" onClick={emptyState.primaryAction.onClick}>
                    {emptyState.primaryAction.label}
                  </button>
                  {emptyState.secondaryAction && (
                    <button type="button" onClick={emptyState.secondaryAction.onClick}>
                      {emptyState.secondaryAction.label}
                    </button>
                  )}
                </div>
              </div>
            ) : !row ? (
              <div className="sessions-reader__empty">
                <strong>Choose a session from the list.</strong>
              </div>
            ) : status === "loading" ? (
              <div className="sessions-reader__empty"><strong>Loading transcript…</strong></div>
            ) : status === "missing" || status === "error" ? (
              <div className="sessions-reader__empty">
                <strong>Transcript is unavailable.</strong>
                {status === "error" && (
                  <button type="button" onClick={onRetryTranscript}>Refresh transcript</button>
                )}
              </div>
            ) : (
              <>
                {partial && <p className="sessions-transcript__partial">Transcript is incomplete.</p>}
                {pages[0]?.earlier && (
                  <p className="sessions-transcript__partial">Latest messages. Copy transcript takes the whole conversation.</p>
                )}
                <TranscriptBlocks blocks={blocks} row={row} />
                {pageError && (
                  <p className="sessions-transcript__partial">
                    {pageError}{" "}
                    <button type="button" onClick={onRetryTranscript}>Refresh transcript</button>
                  </p>
                )}
                {nextCursor && (
                  <button type="button" className="sessions-transcript__more" onClick={onLoadMore}>
                    Load more transcript
                  </button>
                )}
              </>
            )}
          </div>
        </Pane>
        {detailsOpen && selected && row && (
          <aside
            id="sessions-run-details"
            className="sessions-run-details"
            aria-labelledby="sessions-run-details-title"
          >
            <header>
              <h2 id="sessions-run-details-title">Run details</h2>
              <button
                ref={detailsCloseRef}
                type="button"
                aria-label="Close Run details"
                onClick={() => closeDetails()}
              >
                ×
              </button>
            </header>
            <dl>
              <RunDetail label="Project" value={selected.project.label} />
              <RunDetail label="Source" value={selected.source === "managed" ? "From Alfred" : row.program} />
              <RunDetail label="Location" value={selected.locationLabel} technical />
              {branch && <RunDetail label="Branch" value={branch} technical />}
              {selected.model && <RunDetail label="Model" value={selected.model} technical />}
              {(selected.delegatedRunCount ?? 0) > 0 && (
                <RunDetail
                  label="Delegated work"
                  value={`${selected.delegatedRunCount} internal run${selected.delegatedRunCount === 1 ? "" : "s"}`}
                />
              )}
            </dl>
            <footer>
              {canReadRaw && (
                <button
                  type="button"
                  className="sessions-reader__mode"
                  onClick={() => {
                    onReaderModeChange(readerMode === "raw" ? "conversation" : "raw");
                    closeDetails("reader");
                  }}
                >
                  {readerMode === "raw" ? "Clean transcript" : "Raw transcript"}
                </button>
              )}
              <button type="button" onClick={() => closeDetails()}>Done</button>
            </footer>
          </aside>
        )}
      </div>
    </main>
  );
}

function CopyTranscript({ label, onCopy }: { label: string; onCopy: () => Promise<boolean> }) {
  const [state, setState] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  return (
    <button
      type="button"
      disabled={state === "copying"}
      onBlur={() => setState(current => current === "copying" ? current : "idle")}
      onClick={() => {
        setState("copying");
        void onCopy().then(copied => setState(copied ? "copied" : "failed"));
      }}
    >
      {state === "copied" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      <span aria-live="polite">
        {state === "copied" ? "Copied" : state === "failed" ? "Couldn’t copy" : state === "copying" ? "Copying…" : `Copy ${label.toLowerCase()}`}
      </span>
    </button>
  );
}

export function transcriptText(blocks: TranscriptBlock[], program: string): string {
  return blocks.map(block => block.kind === "message"
    ? `${block.role === "assistant" ? program : block.role === "user" ? "You" : "System"}:\n${block.text.trim()}`
    : block.text).join(blocks.some(block => block.kind === "terminal") ? "\n" : "\n\n");
}

function RunDetail({
  label,
  value,
  technical = false,
}: {
  label: string;
  value: string;
  technical?: boolean;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd title={value} className={technical ? "technical" : undefined}>{value}</dd>
    </div>
  );
}

function TranscriptBlocks({ blocks, row }: { blocks: TranscriptBlock[]; row: HistoryRow }) {
  const terminalBlocks = blocks.filter((block) => block.kind === "terminal");
  let renderedTerminal = false;

  return (
    <div className="sessions-transcript__blocks">
      {blocks.map((block) => {
        if (block.kind === "terminal") {
          if (renderedTerminal) return null;
          renderedTerminal = true;
          return (
            <pre role="document" aria-label="Terminal transcript" key="terminal-transcript" style={{ fontFamily: ghosttyVesperTerminalProfile.fontFamily }}>
              {terminalBlocks.map((terminalBlock) => (
                <span data-testid="transcript-block" key={terminalBlock.id}>{terminalBlock.text}{"\n"}</span>
              ))}
            </pre>
          );
        }
        if (block.kind === "message") {
          return (
            <section className={`sessions-message ${block.role}`} data-testid="transcript-block" key={block.id}>
              <strong className="sessions-message__role">
                {block.role === "assistant" ? (
                  <><TileKindIcon kind={row.kind} size={14} />{row.program}</>
                ) : block.role === "user" ? "You" : "System"}
              </strong>
              <div className="sessions-message__body">{block.text}</div>
            </section>
          );
        }
        return (
          <section className="sessions-transcript__notice" data-testid="transcript-block" key={block.id}>
            {block.text}
          </section>
        );
      })}
    </div>
  );
}
