import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronLeft, ChevronRight, ExternalLink, Monitor, RotateCw, Smartphone, SquareTerminal } from "lucide-react";
import type { PreviewUrlCandidate } from "../preview-state";
import { getDesktopPreviewApi } from "../desktop-api";
import { normalizeLocalPreviewUrl, PREVIEW_FRAME_PREFIX, type PreviewFrameState } from "../../shared/preview-ipc";
import "./workspace-preview.css";

type PreviewReachability = "checking" | "online" | "offline";

export type WorkspacePreviewPanelProps = {
  candidates: PreviewUrlCandidate[];
  refreshKey: number;
  selectedUrl: string | null;
  onClose: () => void;
  onOpenExternal: (url: string) => Promise<void> | void;
  onRefresh: () => void;
  onSelectUrl: (url: string) => void;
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

  const mountUrl = selected && loaded?.base === selected.url ? loaded.url : selected?.url;
  const liveUrl = frameState?.url ?? mountUrl;
  const source = candidates.find((candidate) => sameOrigin(candidate.url, liveUrl)) ?? null;

  useEffect(() => getDesktopPreviewApi()?.onEvent((event) => {
    if (event.state.name === frameName) setFrameState(event.state);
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

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };

  const address = draft ?? (liveUrl ? previewLocationLabel(liveUrl) : "");
  const invalid = draft !== null && draft.trim() !== "" && !normalizeLocalPreviewUrl(/^[a-z]+:\/\//i.test(draft) ? draft : `http://${draft}`);

  return (
    <section
      className="workspace-preview-panel"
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
          />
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
