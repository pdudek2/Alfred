import { usePreferences, shortcutLabel } from "../preferences";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ClipboardPaste, ExternalLink, FileText, Image as ImageIcon, Plus, RotateCw, Table2, X } from "lucide-react";
import type { TerminalFileChange } from "../../shared/terminal-ipc";
import { getDesktopWorkspaceApi } from "../desktop-api";
import { fileName, filePathOf, tabKey, type PanelTab } from "../page-panel-state";
import { moveTabFocus } from "../tab-keys";
import { PAGE_CSP, PDF_PATH } from "../../shared/workspace-ipc";
import { CodeView } from "./CodeView";
import { CSV_PATH } from "./csv-table";
import { CSV_VIEW_START, CsvView } from "./CsvView";
import { FileView } from "./FileView";
import { focusPanelBody } from "./panel-focus";
import "./page-panel.css";

const TAB_DRAG = "application/x-alfred-file-tab";

type PageContent = { path: string; url: string; modifiedAt: number } | { path: string; url: null };

export type PagePanelProps = {
  agentLabel: string;
  folder: string;
  now: number;
  tabs: PanelTab[];
  active: PanelTab;
  changedFiles: TerminalFileChange[] | undefined;
  onSelect: (tab: PanelTab) => void;
  onBeside?: ((tab: PanelTab) => void) | undefined;
  onMove: (from: string, onto: string) => void;
  onOpenFile?: (() => void) | undefined;
  hidden?: boolean;
  /** Goes up when a file is opened, also one already showing: its content is read again. */
  reads?: number;
  /** The file was just opened from Tools, so its content takes the keyboard. */
  takeFocus?: boolean;
  onTookFocus?: () => void;
  onCloseTab: (tab: PanelTab) => void;
  onFocusTerminal: () => void;
  onPastePath: (path: string) => void;
  onPasteText: (text: string) => void;
  /** When the session started; code marks the lines changed since. */
  since?: number | undefined;
  /** Where the panel takes Tools' place: buttons that bring Tools back on a tab. */
  tools?: { changes: number; onShow: () => void } | undefined;
};

// File types named by a coloured letter, as in the tree; pages, images and PDFs get a drawn mark.
const TYPE_MARKS: Record<string, [string, string]> = {
  ts: ["TS", "#5B9BF5"], tsx: ["TS", "#5B9BF5"], mts: ["TS", "#5B9BF5"], cts: ["TS", "#5B9BF5"],
  js: ["JS", "#5B9BF5"], jsx: ["JS", "#5B9BF5"], mjs: ["JS", "#5B9BF5"], cjs: ["JS", "#5B9BF5"],
  css: ["#", "#B48CF2"], scss: ["#", "#B48CF2"],
  json: ["{}", "#9AA0A6"], md: ["MD", "#9AA0A6"],
};

/** A file's type as the panel's tabs and Details' Changed files show it. */
export function TabMark({ tab }: { tab: PanelTab }) {
  if (tab.view === "file") return PDF_PATH.test(tab.path) ? <FileText aria-hidden="true" size={13} /> : <ImageIcon aria-hidden="true" size={13} />;
  if (tab.view === "code" && CSV_PATH.test(tab.path)) return <Table2 aria-hidden="true" size={13} />;
  const mark = TYPE_MARKS[tab.path.split(".").at(-1)?.toLowerCase() ?? ""];
  if (tab.view === "page" || !mark) return <span className="page-panel-mark" aria-hidden="true">{tab.view === "page" ? "<>" : ""}</span>;
  return <span className="page-panel-mark" aria-hidden="true" style={{ color: mark[1] }}>{mark[0]}</span>;
}

/**
 * Pages the session's agent wrote, live beside its terminal (board A), with images and PDFs a terminal linked to and
 * code opened from Details, one tab each. A page's scripts run in a sandboxed frame; code is read-only.
 */
export function PagePanel({ active, agentLabel, changedFiles, folder, now, since, tabs, tools, hidden, reads = 0, takeFocus = false, onTookFocus, onBeside, onMove, onOpenFile, onCloseTab, onFocusTerminal, onPastePath, onPasteText, onSelect }: PagePanelProps) {
  const { prefs } = usePreferences();
  const [content, setContent] = useState<PageContent | null>(null);
  const change = (tab: PanelTab) => (changedFiles ?? []).find((item) => filePathOf({ ...tab, path: item.path }) === filePathOf(tab));
  const page = active.view === "page" ? change(active) ?? null : null;

  // An edit changes the counts, so the page is opened again at a new URL; the old one stays until the new one arrives.
  const pagePath = page?.path;
  const version = page ? `${page.additions}\n${page.deletions}` : "";
  useEffect(() => {
    if (!pagePath) return;
    let current = true;
    void getDesktopWorkspaceApi()?.openAgentPage({ path: pagePath, cwd: folder })
      .catch(() => ({ ok: false as const }))
      .then((result) => {
        if (current) setContent(result.ok ? { path: pagePath, url: result.url, modifiedAt: result.modifiedAt } : { path: pagePath, url: null });
      });
    return () => {
      current = false;
    };
  }, [folder, pagePath, version]);

  const [returns, setReturns] = useState(0);
  useEffect(() => {
    const onReturn = () => setReturns((count) => count + 1);
    window.addEventListener("focus", onReturn);
    return () => window.removeEventListener("focus", onReturn);
  }, []);
  const revision = `${reads}:${returns}`;

  const bodyRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!takeFocus) return;
    if (bodyRef.current) focusPanelBody(bodyRef.current);
    onTookFocus?.();
  }, [onTookFocus, takeFocus]);

  const shown = page && content?.path === pagePath ? content : null;
  const activeKey = tabKey(active);
  const [drag, setDrag] = useState<{ from: number; over: number } | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  // A closed tab takes the focus inside it along, so the tab in its place gets the keyboard.
  const close = (tab: PanelTab, index: number) => {
    const focused = tabsRef.current?.children[index]?.contains(document.activeElement);
    flushSync(() => onCloseTab(tab));
    if (!focused) return;
    const rest = tabsRef.current?.querySelectorAll<HTMLElement>('[role="tab"]');
    rest?.[Math.min(index, rest.length - 1)]?.focus();
  };
  const menu = async (tab: PanelTab, index: number) => {
    const choice = await getDesktopWorkspaceApi()?.fileMenu({ kind: "tab", canPair: !!onBeside }).catch(() => null);
    if (choice === "beside") onBeside?.(tab);
    else if (choice === "copy") await navigator.clipboard.writeText(filePathOf(tab));
    else if (choice === "close") close(tab, index);
  };
  const selectedTab = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = selectedTab.current;
    if (hidden || !slot?.parentElement) return;
    const reveal = () => slot.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(slot.parentElement);
    return () => observer.disconnect();
  }, [activeKey, hidden]);
  const codeChange = active.view === "code" ? change(active) : undefined;

  return (
    <section className="page-panel" hidden={hidden} aria-label={`${active.view === "page" ? "Page" : active.view === "code" ? "Code" : "File"} ${fileName(active.path)}`}>
      <header className="page-panel-top">
        <div ref={tabsRef} className="page-panel-tabs" role="tablist" aria-label="Pages and files" onKeyDown={moveTabFocus}>
          {tabs.map((tab, index) => {
            const selected = tabKey(tab) === activeKey;
            return (
              <div key={tabKey(tab)} ref={selected ? selectedTab : null} className="page-panel-tab-slot" role="presentation" data-selected={selected}
                data-insert={drag?.over === index && drag.from !== index ? drag.from < index ? "after" : "before" : undefined}
                onContextMenu={event => {
                  event.preventDefault();
                  void menu(tab, index);
                }}
                onDragOver={event => {
                  if (!drag || !event.dataTransfer.types.includes(TAB_DRAG)) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  if (drag.over !== index) setDrag({ ...drag, over: index });
                }}
                onDrop={event => {
                  if (!drag) return;
                  event.preventDefault();
                  const from = event.dataTransfer.getData(TAB_DRAG);
                  if (from && from !== tabKey(tab)) onMove(from, tabKey(tab));
                  setDrag(null);
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-keyshortcuts="Delete"
                  tabIndex={selected ? 0 : -1}
                  className="page-panel-tab"
                  title={tab.path}
                  draggable={tabs.length > 1}
                  onDragStart={event => {
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData(TAB_DRAG, tabKey(tab));
                    setDrag({ from: index, over: index });
                  }}
                  onDragEnd={() => setDrag(null)}
                  onClick={event => event.shiftKey && onBeside && !selected ? onBeside(tab) : onSelect(tab)}
                  onKeyDown={(event) => {
                    if (event.key === "Delete" || event.key === "Backspace") close(tab, index);
                  }}
                >
                  <TabMark tab={tab} />
                  <span className="page-panel-tab-name">{fileName(tab.path)}</span>
                </button>
                {/* The tab closes from the keyboard with Delete; this mark is for the pointer. */}
                <button
                  type="button"
                  tabIndex={-1}
                  aria-hidden="true"
                  className="page-panel-tab-close"
                  title={`Close ${fileName(tab.path)}`}
                  onClick={() => close(tab, index)}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>
        {onOpenFile && (
          <button type="button" className="page-panel-icon" title={"Open file (" + shortcutLabel(prefs.keys.files) + ")"} aria-label="Open file" onClick={onOpenFile}>
            <Plus aria-hidden="true" size={15} />
          </button>
        )}
        {shown?.url != null && <span className="page-panel-age">{updatedLabel(shown.modifiedAt, now)}</span>}
        {active.view === "file" && (
          <button
            type="button"
            className="page-panel-icon"
            aria-label="Paste path into the terminal"
            title="Paste path into the terminal"
            onClick={() => onPastePath(active.path)}
          >
            <ClipboardPaste aria-hidden="true" size={13} />
          </button>
        )}
        {active.view !== "code" && (
          <button
            type="button"
            className="page-panel-icon"
            aria-label={active.view === "file" ? "Open in Quick Look" : "Open in browser"}
            title={active.view === "file" ? "Open in Quick Look" : "Open in browser"}
            onClick={() => void getDesktopWorkspaceApi()?.quickLookImage({ path: active.path, cwd: active.cwd })}
          >
            <ExternalLink aria-hidden="true" size={13} />
          </button>
        )}
        {tools && (
          <div className="page-panel-tools">
            <button type="button" onClick={tools.onShow}>
              Changes{tools.changes > 0 && <>{" "}<span className="tools-tab-count">{tools.changes}</span></>}
            </button>
          </div>
        )}
      </header>
      {active.view === "file" && <div ref={bodyRef} tabIndex={-1} className="page-panel-body"><FileView file={active} revision={revision} /></div>}
      {active.view === "code" && (
        <div ref={bodyRef} tabIndex={-1} className="page-panel-body">
          {CSV_PATH.test(active.path) ? (
            <CsvView
              key={activeKey}
              file={active}
              folder={folder}
              since={since}
              change={codeChange}
              revision={revision}
              state={active.csv ?? CSV_VIEW_START}
              onStateChange={(csv) => onSelect({ ...active, csv })}
              onPastePath={onPastePath}
              onPasteText={onPasteText}
            />
          ) : <CodeView key={activeKey} file={active} folder={folder} since={since} change={codeChange} revision={revision} onPastePath={onPastePath} onPasteText={onPasteText} />}
        </div>
      )}
      {page && <PageBody agentLabel={agentLabel} folder={folder} page={page} shown={shown} onFocusTerminal={onFocusTerminal} />}
    </section>
  );
}

function PageBody({ agentLabel, folder, page, shown, onFocusTerminal }: {
  agentLabel: string;
  folder: string;
  page: TerminalFileChange;
  shown: PageContent | null;
  onFocusTerminal: () => void;
}) {
  const name = fileName(page.path);
  const relativePath = page.path.startsWith(`${folder}/`) ? page.path.slice(folder.length + 1) : page.path;

  return (
    <>
      <div className="page-panel-body">
        {shown?.url != null && <PageFrame key={shown.url} name={name} src={shown.url} onFocusTerminal={onFocusTerminal} />}
        {shown?.url === null && (
          <p className="page-panel-missing" role="status"><strong>{name}</strong> This page is no longer there</p>
        )}
      </div>
      <footer className="page-panel-foot">
        <RotateCw aria-hidden="true" size={12} />
        <span>Redraws when {agentLabel} edits it</span>
        <span className="page-panel-path" title={page.path}>{relativePath}</span>
      </footer>
    </>
  );
}

function PageFrame({ name, src, onFocusTerminal }: { name: string; src: string; onFocusTerminal: () => void }) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  // A page may focus itself on every load. Unless the user pointed at it or tabbed into it, the terminal keeps the keys.
  const focusTerminal = useRef(onFocusTerminal);
  focusTerminal.current = onFocusTerminal;
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let pointerOver = false;
    let tabbing = false;
    let lastFocused: Element | null = null;
    const enter = () => { pointerOver = true; };
    const leave = () => { pointerOver = false; };
    const keyDown = (event: KeyboardEvent) => { tabbing = event.key === "Tab"; };
    const keyUp = () => { tabbing = false; };
    // Focus reaches the frame after the element that had it lets go (focusout), or as the window blurs; either may come.
    const taken = (event: Event) => {
      if (event.type === "focusout" && event.target !== frame) lastFocused = event.target as Element;
      setTimeout(() => {
        const intended = pointerOver || tabbing;
        tabbing = false;
        if (document.activeElement !== frame || intended) return;
        // The keyboard goes back where the user was typing: a field, a dialog, or else the terminal.
        if (lastFocused instanceof HTMLElement && lastFocused.isConnected) lastFocused.focus();
        else focusTerminal.current();
      });
    };
    frame.addEventListener("pointerenter", enter);
    frame.addEventListener("pointerleave", leave);
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("keyup", keyUp, true);
    window.addEventListener("blur", taken);
    document.addEventListener("focusout", taken, true);
    return () => {
      frame.removeEventListener("pointerenter", enter);
      frame.removeEventListener("pointerleave", leave);
      window.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("keyup", keyUp, true);
      window.removeEventListener("blur", taken);
      document.removeEventListener("focusout", taken, true);
    };
  }, []);

  return (
    <iframe
      ref={frameRef}
      className="page-panel-frame"
      title={name}
      sandbox="allow-scripts"
      // Chromium's embedded CSP: the page runs under it whatever it declares. React's types do not list it.
      {...{ csp: PAGE_CSP }}
      referrerPolicy="no-referrer"
      src={src}
    />
  );
}

function updatedLabel(modifiedAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - modifiedAt) / 1000));
  if (seconds < 60) return `updated ${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `updated ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `updated ${hours}h ago` : `updated ${Math.floor(hours / 24)}d ago`;
}
