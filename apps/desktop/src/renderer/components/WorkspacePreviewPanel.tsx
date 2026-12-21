import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ExternalLink, Monitor, MousePointer2, RotateCw, Smartphone, SquareTerminal } from "lucide-react";
import type { PreviewUrlCandidate } from "../preview-state";
import { getDesktopPreviewApi } from "../desktop-api";
import { moveTabFocus } from "../tab-keys";
import type { TileKind } from "../tile-kind";
import { TileKindIcon } from "../tile-kind-icon";
import {
  normalizeLocalPreviewUrl,
  PREVIEW_FRAME_PREFIX,
  type PreviewFrameState,
  type PreviewLog,
  type PreviewPasteOutcome,
  type PreviewPick,
} from "../../shared/preview-ipc";
import "./workspace-preview.css";

type PreviewReachability = "checking" | "online" | "offline";
type PreviewLogs = Record<PreviewLog["kind"], PreviewLog[]>;

const KEPT_LOGS = 200;
const NO_LOGS: PreviewLogs = { console: [], network: [] };

/** The deck's focused agent; a note from Point stays with the one focused when its element was picked. */
export type PreviewPointTarget = { sessionId: string; label: string; kind: TileKind };

/** Why the note was not pasted; `lost` when main no longer has the pick. */
type NoteProblem = Exclude<PreviewPasteOutcome, "pasted"> | "lost";

function noteProblemText(problem: NoteProblem, label: string): string {
  switch (problem) {
    case "ended": return `${label} ended or restarted since you pointed, so nothing was pasted.`;
    case "moved": return `${label} moved to another folder since you pointed, so nothing was pasted.`;
    case "waiting": return `${label} may be asking you something, and a paste could answer it. Answer it first, or copy the note.`;
    case "unsafe": return `${label} would take each pasted line as Enter right now. Copy the note instead.`;
    case "lost": return "Alfred no longer has this element. Point at it again.";
  }
}

export type WorkspacePreviewPanelProps = {
  candidates: PreviewUrlCandidate[];
  refreshKey: number;
  selectedUrl: string | null;
  onClose: () => void;
  onOpenExternal: (url: string) => Promise<void> | void;
  onRefresh: () => void;
  onSelectUrl: (url: string) => void;
  pointTarget: PreviewPointTarget | null;
  onPointSent: () => void;
  /** Files are in front: the page stays loaded, with its history and console, until Preview comes back. */
  behind?: boolean;
};

/** The v5 Browser board's panel: Back, Forward, Reload, an address you can type, Desktop or Phone, then the local app. */
export function WorkspacePreviewPanel({
  candidates,
  refreshKey,
  selectedUrl,
  onClose,
  onOpenExternal,
  onRefresh,
  onSelectUrl,
  pointTarget,
  onPointSent,
  behind = false,
}: WorkspacePreviewPanelProps) {
  const selected = candidates.find((candidate) => candidate.url === selectedUrl) ?? candidates[0] ?? null;
  const [reachability, setReachability] = useState<PreviewReachability>("checking");
  // Main finds the frame by this name; a new one each time the panel opens.
  const [frameName] = useState(() => `${PREVIEW_FRAME_PREFIX}${crypto.randomUUID()}`);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [frameState, setFrameState] = useState<PreviewFrameState | null>(null);
  // Where the frame loads after a reload or an address typed while it was offline, for the server it was picked on.
  const [loaded, setLoaded] = useState<{ base: string; url: string } | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [phone, setPhone] = useState(false);
  const [pointing, setPointing] = useState(false);
  const [pointed, setPointed] = useState<{ pick: PreviewPick; target: PreviewPointTarget } | null>(null);
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<NoteProblem | null>(null);
  const [copied, setCopied] = useState(false);
  const pointButtonRef = useRef<HTMLButtonElement | null>(null);
  const pointTargetRef = useRef(pointTarget);
  const [logs, setLogs] = useState<PreviewLogs>(NO_LOGS);

  const mountUrl = selected && loaded?.base === selected.url ? loaded.url : selected?.url;
  const liveUrl = frameState?.url ?? mountUrl;
  const source = candidates.find((candidate) => sameOrigin(candidate.url, liveUrl)) ?? null;

  useEffect(() => {
    pointTargetRef.current = pointTarget;
  }, [pointTarget]);

  // A Point left running when the panel closes would keep swallowing the page's clicks.
  useEffect(() => () => getDesktopPreviewApi()?.cancelPoint(), []);

  // Main clamps the screenshot to the frame's box as measured when Point began; a frame that moves ends Point.
  useEffect(() => {
    const frame = frameRef.current;
    if (!pointing || !frame) return;
    const cancel = () => getDesktopPreviewApi()?.cancelPoint();
    let measured = false;
    const observer = new ResizeObserver(() => {
      if (measured) cancel();
      measured = true;
    });
    observer.observe(frame);
    window.addEventListener("resize", cancel);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", cancel);
    };
  }, [pointing]);

  useEffect(() => getDesktopPreviewApi()?.onEvent((event) => {
    if (event.type === "state" && event.state.name === frameName) setFrameState(event.state);
    if (event.type === "log" && event.log.name === frameName) {
      const { log } = event;
      setLogs((current) => ({ ...current, [log.kind]: [...current[log.kind], log].slice(-KEPT_LOGS) }));
    }
  }), [frameName]);

  useEffect(() => {
    if (!mountUrl) {
      setReachability("checking");
      return;
    }

    let disposed = false;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 2_500);

    setReachability("checking");
    void fetch(mountUrl, {
      cache: "no-store",
      mode: "no-cors",
      signal: controller.signal,
    })
      .then(() => {
        if (!disposed) setReachability("online");
      })
      .catch(() => {
        if (!disposed) setReachability("offline");
      })
      .finally(() => window.clearTimeout(timeout));

    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [refreshKey, mountUrl]);

  const reload = () => {
    if (selected && liveUrl) setLoaded({ base: selected.url, url: liveUrl });
    setFrameState(null);
    setLogs(NO_LOGS);
    onRefresh();
  };

  const load = (typed: string) => {
    const url = normalizeLocalPreviewUrl(/^[a-z]+:\/\//i.test(typed) ? typed : `http://${typed}`);
    if (!url || !selected) return false;
    const base = candidates.find((candidate) => sameOrigin(candidate.url, url))?.url ?? selected.url;
    // In place, so Back returns to the page you were on.
    if (base === selected.url && frameRef.current && reachability !== "offline") {
      frameRef.current.src = url;
      return true;
    }
    setLoaded({ base, url });
    setFrameState(null);
    if (base === selected.url) onRefresh();
    else onSelectUrl(base);
    return true;
  };

  const togglePoint = () => {
    const api = getDesktopPreviewApi();
    const frame = frameRef.current;
    if (pointing) {
      api?.cancelPoint();
      return;
    }
    if (!api || !frame || !pointTarget) return;
    const { x, y, width, height } = frame.getBoundingClientRect();
    setPointed(null);
    setPointing(true);
    void api.point({ name: frameName, box: { x, y, width, height } })
      .catch(() => null)
      .then((pick) => {
        setPointing(false);
        if (!pick) {
          setNote("");
          return;
        }
        setPointed({ pick, target: pointTargetRef.current ?? pointTarget });
        setProblem(null);
        setCopied(false);
      });
  };

  const closeNote = () => {
    setPointed(null);
    setNote("");
  };

  const pasteNote = () => {
    if (!pointed) return;
    const { pick, target } = pointed;
    void getDesktopPreviewApi()?.pastePoint({ pickId: pick.id, note, sessionId: target.sessionId }).then(
      (outcome) => {
        if (outcome !== "pasted") {
          setProblem(outcome);
          return;
        }
        closeNote();
        // The owner focuses the deck's current terminal, where Enter must not go for a note pasted into another one.
        if (pointTargetRef.current?.sessionId === target.sessionId) onPointSent();
        else pointButtonRef.current?.focus();
      },
      () => setProblem("lost"),
    );
  };

  const copyNote = () => {
    if (!pointed) return;
    void getDesktopPreviewApi()?.copyPoint({ pickId: pointed.pick.id, note }).then(() => setCopied(true), () => setProblem("lost"));
  };

  // Escape closes the note first, then stops Point, and only then closes Preview.
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    if (pointed) closeNote();
    else if (pointing) getDesktopPreviewApi()?.cancelPoint();
    else onClose();
  };

  const address = draft ?? (liveUrl ? previewLocationLabel(liveUrl) : "");
  const invalid = draft !== null && draft.trim() !== "" && !normalizeLocalPreviewUrl(/^[a-z]+:\/\//i.test(draft) ? draft : `http://${draft}`);

  return (
    <section
      className="workspace-preview-panel"
      hidden={behind || undefined}
      aria-label="Project preview"
      aria-busy={reachability === "checking"}
      onKeyDown={handleKeyDown}
    >
      <header className="workspace-preview-toolbar">
        <button
          type="button"
          className="workspace-preview-icon"
          aria-label="Back"
          title="Back"
          disabled={!frameState?.canGoBack}
          onClick={() => void getDesktopPreviewApi()?.navigate({ name: frameName, action: "back" })}
        >
          <ChevronLeft aria-hidden="true" size={15} />
        </button>
        <button
          type="button"
          className="workspace-preview-icon"
          aria-label="Forward"
          title="Forward"
          disabled={!frameState?.canGoForward}
          onClick={() => void getDesktopPreviewApi()?.navigate({ name: frameName, action: "forward" })}
        >
          <ChevronRight aria-hidden="true" size={15} />
        </button>
        <button
          type="button"
          className="workspace-preview-icon"
          aria-label="Reload"
          title="Reload"
          disabled={!selected}
          onClick={reload}
        >
          <RotateCw aria-hidden="true" size={14} />
        </button>
        <label className="workspace-preview-address">
          <SquareTerminal aria-hidden="true" size={13} className="workspace-preview-address-glyph" />
          <input
            type="text"
            aria-label="Address"
            aria-invalid={invalid || undefined}
            title={invalid ? "Preview opens local http addresses only" : liveUrl ?? undefined}
            spellCheck={false}
            autoComplete="off"
            list={`${frameName}-addresses`}
            disabled={!selected}
            value={address}
            placeholder="No preview URL yet"
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => setDraft(null)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && draft !== null) {
                event.preventDefault();
                event.stopPropagation();
                setDraft(null);
              } else if (event.key === "Enter" && draft !== null && load(draft)) {
                setDraft(null);
              }
            }}
          />
          <datalist id={`${frameName}-addresses`}>
            {candidates.map((candidate) => <option key={candidate.url} value={previewLocationLabel(candidate.url)} />)}
          </datalist>
          {source && <span className="workspace-preview-source">from {source.sessionTitle}</span>}
        </label>
        <div className="workspace-preview-viewport" role="group" aria-label="Viewport">
          <button type="button" aria-label="Desktop" title="Desktop" aria-pressed={!phone} onClick={() => setPhone(false)}>
            <Monitor aria-hidden="true" size={14} />
          </button>
          <button type="button" aria-label="Phone" title="Phone, 390 px wide" aria-pressed={phone} onClick={() => setPhone(true)}>
            <Smartphone aria-hidden="true" size={14} />
          </button>
        </div>
        <button
          ref={pointButtonRef}
          type="button"
          className="workspace-preview-point"
          aria-pressed={pointing}
          disabled={!pointTarget || !mountUrl || reachability === "offline"}
          title={pointTarget
            ? `Point at an element to tell ${pointTarget.label} about it`
            : "Start an agent on the deck to point it at the page"}
          onClick={togglePoint}
        >
          <MousePointer2 aria-hidden="true" size={13} />
          Point
        </button>
        {liveUrl && (
          <button
            type="button"
            className="workspace-preview-icon"
            aria-label="Open in browser"
            title="Open in browser"
            onClick={() => void onOpenExternal(liveUrl)}
          >
            <ExternalLink aria-hidden="true" size={14} />
          </button>
        )}
      </header>

      <div className={`workspace-preview-frame-shell${phone ? " phone" : ""}`}>
        {mountUrl && reachability !== "offline" && (
          <iframe
            ref={frameRef}
            key={`${mountUrl}:${refreshKey}`}
            name={frameName}
            src={mountUrl}
            title={`Preview of ${selected?.url ?? mountUrl}`}
            referrerPolicy="no-referrer"
            sandbox="allow-forms allow-same-origin allow-scripts"
            onLoad={() => {
              if (pointing) getDesktopPreviewApi()?.cancelPoint();
            }}
          />
        )}
        {pointed && (
          <form
            className="workspace-preview-note"
            aria-label={`Note to ${pointed.target.label}`}
            onSubmit={(event) => {
              event.preventDefault();
              pasteNote();
            }}
          >
            <p className="workspace-preview-note-to">
              <TileKindIcon kind={pointed.target.kind} size={13} />
              <span>To <strong>{pointed.target.label}</strong> · with element and screenshot</span>
            </p>
            <textarea
              aria-label="Note for the agent"
              autoFocus
              placeholder={`What should change in ${pointed.pick.selector}?`}
              value={note}
              onChange={(event) => {
                setNote(event.target.value);
                setCopied(false);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  pasteNote();
                }
              }}
            />
            <pre className="workspace-preview-note-lines" aria-label="Added to the note">{pointed.pick.lines}</pre>
            {problem && <p className="workspace-preview-note-error" role="alert">{noteProblemText(problem, pointed.target.label)}</p>}
            <div className="workspace-preview-note-actions">
              <button type="button" onClick={closeNote}>Cancel</button>
              <button type="button" onClick={copyNote}>{copied ? "Copied" : "Copy"}</button>
              {problem === "ended" || problem === "moved" || problem === "lost"
                ? <button type="button" className="primary" disabled={!pointTarget} onClick={togglePoint}>Point again</button>
                : <button type="submit" className="primary">Paste ↵</button>}
            </div>
          </form>
        )}
        {mountUrl && reachability === "offline" && (
          <div className="workspace-preview-fallback" role="status">
            <h2>Preview is offline</h2>
            <p><span className="workspace-preview-offline-url">{mountUrl}</span> stopped responding.</p>
            <button type="button" className="workspace-preview-retry" onClick={reload}>Retry</button>
          </div>
        )}
        {!mountUrl && (
          <div className="workspace-preview-fallback" role="status">
            <h2>No preview URL yet</h2>
            <p>Start a dev server; Alfred will catch localhost URLs from terminal output.</p>
          </div>
        )}
      </div>
      {mountUrl && <PreviewConsole frameName={frameName} logs={logs} />}
    </section>
  );
}

/** The page's console and its failed requests, under the page; folded to its header until asked for. */
function PreviewConsole({ frameName, logs }: { frameName: string; logs: PreviewLogs }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<PreviewLog["kind"]>("console");
  // A failed request counts as an error, as in a browser's console; Chromium does not report it to the console here.
  const errors = logs.console.filter((log) => log.level === "error").length + logs.network.length;
  const warnings = logs.console.filter((log) => log.level === "warning").length;
  const count = [
    errors ? `${errors} ${errors === 1 ? "error" : "errors"}` : "",
    warnings ? `${warnings} ${warnings === 1 ? "warning" : "warnings"}` : "",
  ].filter(Boolean).join(" · ");
  const shown = logs[tab];
  const tabProps = (kind: PreviewLog["kind"]) => ({
    type: "button" as const,
    role: "tab",
    id: `${frameName}-${kind}-tab`,
    "aria-selected": tab === kind,
    "aria-controls": open && tab === kind ? `${frameName}-logs` : undefined,
    tabIndex: tab === kind ? 0 : -1,
    onClick: () => {
      setTab(kind);
      setOpen(true);
    },
  });

  return (
    <section className={`workspace-preview-console${open ? " open" : ""}`} aria-label="Page console">
      <div className="workspace-preview-console-head">
        <div className="text-tabs" role="tablist" aria-label="Page logs" onKeyDown={moveTabFocus}>
          <button {...tabProps("console")}>Console</button>
          <button {...tabProps("network")}>Network</button>
        </div>
        {count && <span className={`workspace-preview-console-count${errors ? " has-errors" : ""}`}>{count}</span>}
        <button
          type="button"
          className="workspace-preview-icon"
          aria-label={open ? "Hide page console" : "Show page console"}
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          {open ? <ChevronDown aria-hidden="true" size={14} /> : <ChevronUp aria-hidden="true" size={14} />}
        </button>
      </div>
      {open && (
        <ol className="workspace-preview-console-lines" id={`${frameName}-logs`} role="tabpanel" aria-labelledby={`${frameName}-${tab}-tab`}>
          {shown.length === 0 && (
            <li className="workspace-preview-console-empty">{tab === "console" ? "No console messages" : "No failed requests"}</li>
          )}
          {shown.map((log, index) => (
            <li key={`${log.at}-${index}`} className={`level-${log.level}`}>
              <time dateTime={new Date(log.at).toISOString()}>{new Date(log.at).toLocaleTimeString("en-GB", { hour12: false })}</time>
              <span>{log.text}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function sameOrigin(left: string, right: string | undefined): boolean {
  try {
    return right !== undefined && new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

function previewLocationLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}${parsed.search}`;
  } catch {
    return url;
  }
}
