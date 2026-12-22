import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { BrowserWindow, clipboard, webFrameMain, type WebContents, type WebFrameMain } from "electron";
import type { PointTarget } from "./terminal-manager.js";
import { isTrustedIpcRecipient, trustedIpc } from "./trusted-ipc.js";
import {
  normalizeLocalPreviewUrl,
  PREVIEW_FRAME_PREFIX,
  previewChannels,
  type PreviewBox,
  type PreviewCopyPointRequest,
  type PreviewEvent,
  type PreviewLog,
  type PreviewNavigateRequest,
  type PreviewPasteOutcome,
  type PreviewPastePointRequest,
  type PreviewPick,
  type PreviewPointRequest,
} from "../shared/preview-ipc.js";

const KEPT_CAPTURES = 50;
const LOG_MAX_CHARS = 2_000;
const PAGE_URL_MAX_CHARS = 500;
const NOTE_MAX_CHARS = 4_000;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const CSS_IDENTIFIER = /^-?[A-Za-z_][\w-]{0,39}$/;
// A source file is a plain path: no spaces, quotes or other words a page could slip into the agent's message.
const SOURCE_FILE = /^[\w./@-]{1,200}$/;

type CheckedPick = { selector: string; text: string; source?: string; rect: PreviewBox };

type PreviewIpcOptions = {
  captureDir: string;
  pointTargetFor: (sender: WebContents, sessionId: string) => PointTarget | undefined;
  pasteNote: (sender: WebContents, sessionId: string, target: PointTarget | undefined, message: string) => PreviewPasteOutcome;
};

/**
 * The window's Preview iframe: a child of its main frame named by the renderer, with a real origin. A page panel's
 * frame has an opaque one, so a page that renames its frame is still never taken for Preview.
 */
export function isPreviewFrame(frame: WebFrameMain, contents: WebContents, name?: string): boolean {
  try {
    return frame.parent === contents.mainFrame
      && frame.name.startsWith(PREVIEW_FRAME_PREFIX)
      && (name === undefined || frame.name === name)
      && frame.origin !== "null"
      && /^https?:$/.test(new URL(frame.url).protocol);
  } catch {
    return false;
  }
}

/** What the page says it picked, reduced to a short selector, ≤ 80 characters of text, a source line and its box. */
export function checkPick(raw: unknown): CheckedPick | null {
  if (!raw || typeof raw !== "object") return null;
  const { tag, id, classes, text, rect, source } = raw as Record<string, unknown>;
  if (typeof tag !== "string" || !/^[a-z][a-z0-9-]{0,39}$/i.test(tag)) return null;
  const box = checkBox(rect);
  if (!box) return null;
  const identifier = (value: unknown): string | null => typeof value === "string" && CSS_IDENTIFIER.test(value) ? value : null;
  const idPart = identifier(id);
  const classParts = Array.isArray(classes) ? classes.slice(0, 20).map(identifier).filter((part) => part !== null).slice(0, 3) : [];
  const selector = `${tag.toLowerCase()}${idPart ? `#${idPart}` : ""}${classParts.map((part) => `.${part}`).join("")}`;
  const shortText = typeof text === "string"
    ? text.slice(0, 2_000).replace(CONTROL_CHARACTERS, " ").replace(/\s+/g, " ").trim().slice(0, 80).trim()
    : "";
  const { file, line } = (source && typeof source === "object" ? source : {}) as { file?: unknown; line?: unknown };
  const sourceFile = typeof file === "string" && SOURCE_FILE.test(file) ? file : "";
  const sourceLine = typeof line === "number" && Number.isInteger(line) && line > 0 && line < 10_000_000 ? line : null;
  return {
    selector,
    text: shortText,
    ...(sourceFile && sourceLine ? { source: `${sourceFile}:${sourceLine}` } : {}),
    rect: box,
  };
}

function checkBox(raw: unknown): PreviewBox | null {
  if (!raw || typeof raw !== "object") return null;
  const { x, y, width, height } = raw as Record<string, unknown>;
  if (![x, y, width, height].every((value) => typeof value === "number" && Number.isFinite(value))) return null;
  const box = { x, y, width, height } as PreviewBox;
  return box.width >= 0 && box.height >= 0 ? box : null;
}

/**
 * The element's box in window coordinates, cut to the Preview frame and the window, in whole pixels inside both:
 * whatever the page reports, the screenshot never shows Alfred around the frame.
 */
export function clampToFrame(rect: PreviewBox, frame: PreviewBox, window: { width: number; height: number }): PreviewBox | null {
  const left = Math.ceil(Math.max(frame.x + rect.x, frame.x, 0));
  const top = Math.ceil(Math.max(frame.y + rect.y, frame.y, 0));
  const right = Math.floor(Math.min(frame.x + rect.x + rect.width, frame.x + frame.width, window.width));
  const bottom = Math.floor(Math.min(frame.y + rect.y + rect.height, frame.y + frame.height, window.height));
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

type PointLines = { selector: string; text: string; source?: string; url: string; screenshot: string };

/** What a note carries about the pick, shown on the note card as typed; the page's own words stay quoted. */
export function pointLines(point: PointLines): string {
  const element = `Element: ${point.selector}${point.text ? ` ${quoted(point.text)}` : ""}${point.source ? ` · ${point.source}` : ""}`;
  return [element, `Page: ${quoted(point.url)}`, `Screenshot: ${point.screenshot}`].join("\n");
}

export function formatPointMessage(point: PointLines & { note: string }): string {
  const note = point.note.trim().split(/\r\n?|\n/).map((line) => line.replace(CONTROL_CHARACTERS, " ")).join("\n");
  return [...(note ? [note, ""] : []), pointLines(point)].join("\n");
}

function quoted(value: string): string {
  return `"${value.replace(/[\\"]/g, (character) => `\\${character}`)}"`;
}

/** Keeps the newest captures, named by the time they were taken. */
export async function pruneCaptures(dir: string, keep = KEPT_CAPTURES): Promise<void> {
  const captures = (await readdir(dir))
    .filter((name) => /^\d+\.png$/.test(name))
    .sort((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10));
  await Promise.all(captures.slice(0, Math.max(0, captures.length - keep)).map((name) => rm(path.join(dir, name), { force: true })));
}

// Runs in the page: outlines what the pointer is over, swallows the click that picks it and gives Escape to cancel.
function pickerScript(token: string): string {
  return `new Promise((resolve) => {
    const box = document.createElement("div");
    const label = document.createElement("div");
    box.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;border:2px solid #D97757;border-radius:4px;display:none";
    label.style.cssText = "position:absolute;left:-2px;padding:2px 8px;border-radius:6px;background:#D97757;color:#fff;font:500 11px/16px -apple-system,system-ui,sans-serif;white-space:nowrap";
    box.appendChild(label);
    document.documentElement.appendChild(box);
    const name = (el) => el.tagName.toLowerCase() + [...el.classList].slice(0, 2).map((c) => "." + c).join("");
    const move = (event) => {
      const el = event.target;
      if (!(el instanceof Element) || box.contains(el)) return;
      const r = el.getBoundingClientRect();
      Object.assign(box.style, { display: "block", left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
      label.textContent = name(el) + " · " + Math.round(r.width) + " × " + Math.round(r.height);
      label.style.top = r.top < 24 ? "100%" : "auto";
      label.style.bottom = r.top < 24 ? "auto" : "100%";
    };
    const source = (el) => {
      const tagged = el.closest("[data-source-file],[data-source]");
      if (tagged) {
        const file = tagged.getAttribute("data-source-file");
        if (file) return { file, line: Number(tagged.getAttribute("data-source-line")) };
        const match = /^(.+):(\\d+)(?::\\d+)?$/.exec(tagged.getAttribute("data-source") || "");
        if (match) return { file: match[1], line: Number(match[2]) };
      }
      const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
      for (let fiber = key && el[key], i = 0; fiber && i < 30; fiber = fiber.return, i++) {
        const s = fiber._debugSource;
        if (s && s.fileName) return { file: s.fileName, line: s.lineNumber };
      }
      return null;
    };
    const describe = (el) => {
      const r = el.getBoundingClientRect();
      return { tag: el.tagName, id: el.id, classes: [...el.classList].slice(0, 3), text: (el.innerText || el.textContent || "").slice(0, 400),
        rect: { x: r.left, y: r.top, width: r.width, height: r.height }, source: source(el) };
    };
    const swallow = (event) => { event.preventDefault(); event.stopImmediatePropagation(); };
    const pick = (event) => { swallow(event); finish(event.target instanceof Element ? describe(event.target) : null); };
    const key = (event) => { if (event.key === "Escape") { swallow(event); finish(null); } };
    const swallowed = ["pointerdown", "mousedown", "pointerup", "mouseup", "auxclick", "dblclick", "contextmenu"];
    const finish = (value) => {
      removeEventListener("mouseover", move, true);
      removeEventListener("click", pick, true);
      removeEventListener("keydown", key, true);
      for (const type of swallowed) removeEventListener(type, swallow, true);
      box.remove();
      delete window[${JSON.stringify(token)}];
      resolve(value);
    };
    addEventListener("mouseover", move, true);
    addEventListener("click", pick, true);
    addEventListener("keydown", key, true);
    for (const type of swallowed) addEventListener(type, swallow, true);
    window[${JSON.stringify(token)}] = () => finish(null);
  })`;
}

/** The Preview frame a frame belongs to: itself, or the Preview frame it is nested in. */
function previewRoot(frame: WebFrameMain | null | undefined, contents: WebContents): WebFrameMain | undefined {
  try {
    let top = frame;
    while (top?.parent && top.parent !== contents.mainFrame) top = top.parent;
    return top && isPreviewFrame(top, contents) ? top : undefined;
  } catch {
    return undefined;
  }
}

function previewFrame(contents: WebContents, name: unknown): WebFrameMain | undefined {
  if (typeof name !== "string" || !name.startsWith(PREVIEW_FRAME_PREFIX)) return undefined;
  return contents.mainFrame.framesInSubtree.find((frame) => isPreviewFrame(frame, contents, name));
}

function sendPreviewEvent(contents: WebContents, event: PreviewEvent): void {
  if (!contents.isDestroyed() && isTrustedIpcRecipient(contents)) contents.send(previewChannels.event, event);
}

export function registerPreviewIpc(options: PreviewIpcOptions): void {
  // A window can have an unfinished note in more than one project.
  const pointing = new Map<number, () => void>();
  type StoredPick = CheckedPick & { id: string; url: string; screenshot: string; sessionId: string; target: PointTarget | undefined };
  const picks = new WeakMap<WebContents, Map<string, StoredPick>>();
  const pickMessage = (contents: WebContents, request: PreviewCopyPointRequest) => {
    const pick = picks.get(contents)?.get(request?.pickId);
    if (!pick || typeof request.note !== "string") throw new Error("Point at the element again.");
    return { pick, message: formatPointMessage({ ...pick, note: request.note.slice(0, NOTE_MAX_CHARS) }) };
  };

  trustedIpc.handle(previewChannels.navigate, async (event, request: PreviewNavigateRequest): Promise<void> => {
    const frame = previewFrame(event.sender, request?.name);
    if (!frame || (request.action !== "back" && request.action !== "forward")) return;
    // The frame's own entries only: history.back() would walk the joint history into Alfred's window.
    const step = request.action === "back" ? "canGoBack && navigation.back()" : "canGoForward && navigation.forward()";
    await frame.executeJavaScript(`void (navigation.${step})?.finished?.catch(() => {})`).catch(() => undefined);
  });

  trustedIpc.handle(previewChannels.point, async (event, request: PreviewPointRequest): Promise<PreviewPick | null> => {
    const contents = event.sender;
    const frame = previewFrame(contents, request?.name);
    const frameBox = checkBox(request?.box);
    if (!frame || !frameBox || !normalizeLocalPreviewUrl(frame.url)) return null;
    pointing.get(contents.id)?.();
    const token = `__alfredPoint${randomUUID().replaceAll("-", "")}`;
    let stop = (): void => undefined;
    const stopped = new Promise<null>((resolve) => {
      stop = () => {
        resolve(null);
        void frame.executeJavaScript(`window[${JSON.stringify(token)}]?.()`).catch(() => undefined);
      };
    });
    pointing.set(contents.id, stop);
    const target = options.pointTargetFor(contents, request.sessionId);
    const raw: unknown = await Promise.race([frame.executeJavaScript(pickerScript(token)).catch(() => null), stopped]);
    if (pointing.get(contents.id) === stop) pointing.delete(contents.id);

    const pick = checkPick(raw);
    const window = BrowserWindow.fromWebContents(contents);
    if (!pick || !window || !isPreviewFrame(frame, contents, request.name) || !normalizeLocalPreviewUrl(frame.url)) return null;
    const [width = 0, height = 0] = window.getContentSize();
    const rect = clampToFrame(pick.rect, frameBox, { width, height });
    if (!rect) return null;
    const image = await contents.capturePage(rect);
    await mkdir(options.captureDir, { recursive: true });
    const screenshot = path.join(options.captureDir, `${Date.now()}.png`);
    await writeFile(screenshot, image.toPNG());
    await pruneCaptures(options.captureDir).catch(() => undefined);
    const kept = { ...pick, id: randomUUID(), url: frame.url.slice(0, PAGE_URL_MAX_CHARS), screenshot, sessionId: request.sessionId, target };
    const notes = picks.get(contents) ?? new Map<string, StoredPick>();
    if (notes.size >= KEPT_CAPTURES) notes.delete(notes.keys().next().value!);
    notes.set(kept.id, kept);
    picks.set(contents, notes);
    return {
      id: kept.id,
      selector: kept.selector,
      text: kept.text,
      ...(kept.source ? { source: kept.source } : {}),
      url: kept.url,
      screenshot,
      lines: pointLines(kept),
      width: rect.width,
      height: rect.height,
    };
  });

  trustedIpc.on(previewChannels.cancelPoint, (event) => pointing.get(event.sender.id)?.());

  trustedIpc.handle(previewChannels.pastePoint, (event, request: PreviewPastePointRequest): PreviewPasteOutcome => {
    const { pick, message } = pickMessage(event.sender, request);
    if (pick.sessionId !== request.sessionId) return "ended";
    const outcome = options.pasteNote(event.sender, pick.sessionId, pick.target, message);
    if (outcome === "pasted") picks.get(event.sender)?.delete(pick.id);
    return outcome;
  });

  trustedIpc.handle(previewChannels.copyPoint, (event, request: PreviewCopyPointRequest): Promise<void> =>
    clipboard.writeText(pickMessage(event.sender, request).message));
}

/** Tells the renderer where its Preview frame is, whether it can go back or forward, and what its page logs. */
export function watchPreviewFrames(window: BrowserWindow): void {
  const contents = window.webContents;
  const log = (frame: WebFrameMain | null | undefined, entry: Omit<PreviewLog, "name" | "at">): void => {
    const root = previewRoot(frame, contents);
    if (root) sendPreviewEvent(contents, { type: "log", log: { ...entry, name: root.name, text: entry.text.slice(0, LOG_MAX_CHARS), at: Date.now() } });
  };
  contents.on("console-message", (event) => {
    log(event.frame, { kind: "console", level: event.level === "debug" ? "info" : event.level, text: event.message });
  });
  const requests = contents.session.webRequest;
  requests.onCompleted({ urls: ["<all_urls>"] }, (details) => {
    if (details.webContentsId === contents.id && details.statusCode >= 400) {
      log(details.frame, { kind: "network", level: "error", text: `${details.statusCode} ${details.method} ${details.url}` });
    }
  });
  requests.onErrorOccurred({ urls: ["<all_urls>"] }, (details) => {
    // A request cut short by a navigation or a removed frame did not fail.
    if (details.webContentsId === contents.id && details.error !== "net::ERR_ABORTED") {
      log(details.frame, { kind: "network", level: "error", text: `${details.error} ${details.method} ${details.url}` });
    }
  });
  const report = (isMainFrame: boolean, processId: number, routingId: number): void => {
    if (isMainFrame) return;
    const frame = webFrameMain.fromId(processId, routingId);
    if (!frame || !isPreviewFrame(frame, contents)) return;
    const { name, url } = frame;
    void frame.executeJavaScript("({ back: navigation.canGoBack, forward: navigation.canGoForward })")
      .catch(() => null)
      .then((value: unknown) => {
        const history = value as { back?: unknown; forward?: unknown } | null;
        sendPreviewEvent(contents, {
          type: "state",
          state: { name, url, canGoBack: history?.back === true, canGoForward: history?.forward === true },
        });
      });
  };
  contents.on("did-frame-finish-load", (_event, isMainFrame, processId, routingId) => report(isMainFrame, processId, routingId));
  contents.on("did-navigate-in-page", (_event, _url, isMainFrame, processId, routingId) => report(isMainFrame, processId, routingId));
}
