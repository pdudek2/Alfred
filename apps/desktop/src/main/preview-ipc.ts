import { webFrameMain, type BrowserWindow, type WebContents, type WebFrameMain } from "electron";
import { isTrustedIpcRecipient, trustedIpc } from "./trusted-ipc.js";
import {
  PREVIEW_FRAME_PREFIX,
  previewChannels,
  type PreviewEvent,
  type PreviewNavigateRequest,
} from "../shared/preview-ipc.js";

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

function previewFrame(contents: WebContents, name: unknown): WebFrameMain | undefined {
  if (typeof name !== "string" || !name.startsWith(PREVIEW_FRAME_PREFIX)) return undefined;
  return contents.mainFrame.framesInSubtree.find((frame) => isPreviewFrame(frame, contents, name));
}

function sendPreviewEvent(contents: WebContents, event: PreviewEvent): void {
  if (!contents.isDestroyed() && isTrustedIpcRecipient(contents)) contents.send(previewChannels.event, event);
}

export function registerPreviewIpc(): void {
  trustedIpc.handle(previewChannels.navigate, async (event, request: PreviewNavigateRequest): Promise<void> => {
    const frame = previewFrame(event.sender, request?.name);
    if (!frame || (request.action !== "back" && request.action !== "forward")) return;
    // The frame's own entries only: history.back() would walk the joint history into Alfred's window.
    const step = request.action === "back" ? "canGoBack && navigation.back()" : "canGoForward && navigation.forward()";
    await frame.executeJavaScript(`void (navigation.${step})?.finished?.catch(() => {})`).catch(() => undefined);
  });
}

/** Tells the renderer where its Preview frame is and whether it can go back or forward. */
export function watchPreviewFrames(window: BrowserWindow): void {
  const contents = window.webContents;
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
