import { app, BrowserWindow, Notification, type WebContents } from "electron";
import { noticesChannels, type SessionNotice } from "../shared/notices-ipc.js";
import { trustedIpc } from "./trusted-ipc.js";

const MAX_TEXT = 200;

export function registerNoticesIpc(): void {
  // Electron drops the click of a notification that was garbage collected, so each one is held while it is up.
  const shown = new Map<string, Notification>();
  const dismiss = (sessionId: unknown): void => {
    if (typeof sessionId !== "string") return;
    const notification = shown.get(sessionId);
    shown.delete(sessionId);
    notification?.close();
  };

  trustedIpc.handle(noticesChannels.show, (event, value: unknown): Promise<boolean> => {
    const notice = readNotice(value);
    if (!notice || !Notification.isSupported()) return Promise.resolve(false);
    dismiss(notice.sessionId);
    const notification = new Notification({ title: notice.title, body: notice.body, silent: !notice.sound });
    shown.set(notice.sessionId, notification);
    const forget = (): void => {
      if (shown.get(notice.sessionId) === notification) shown.delete(notice.sessionId);
    };
    notification.on("click", () => {
      forget();
      open(event.sender, notice.sessionId);
    });
    return new Promise((resolve) => {
      notification.on("show", () => resolve(true));
      notification.on("failed", () => {
        forget();
        resolve(false);
      });
      notification.show();
    });
  });
  trustedIpc.on(noticesChannels.dismiss, (_event, sessionId: unknown) => dismiss(sessionId));
  trustedIpc.on(noticesChannels.setBadge, (_event, count: unknown) => {
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) app.setBadgeCount(count);
  });
}

function open(contents: WebContents, sessionId: string): void {
  if (contents.isDestroyed()) return;
  const window = BrowserWindow.fromWebContents(contents);
  if (window?.isMinimized()) window.restore();
  window?.show();
  app.focus({ steal: true });
  contents.send(noticesChannels.open, sessionId);
}

function readNotice(value: unknown): SessionNotice | null {
  if (!value || typeof value !== "object") return null;
  const { sessionId, title, body, sound } = value as Partial<SessionNotice>;
  if (typeof sessionId !== "string" || !sessionId || typeof title !== "string" || typeof body !== "string") return null;
  return { sessionId, title: title.slice(0, MAX_TEXT), body: body.slice(0, MAX_TEXT), sound: sound === true };
}
