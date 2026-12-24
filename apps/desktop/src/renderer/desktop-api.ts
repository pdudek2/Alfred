import type { TerminalApi } from "../shared/terminal-ipc";
import type { AlfredApi } from "../shared/alfred-ipc";
import type { DesktopStateApi } from "../shared/desktop-state-ipc";
import type { LayoutApi } from "../shared/layout-ipc";
import type { SessionsApi } from "../shared/sessions-ipc";
import type { AnalyticsApi } from "../shared/analytics-ipc";
import type { NoticesApi } from "../shared/notices-ipc";
import type { PreviewApi } from "../shared/preview-ipc";
import type { WorkspaceApi } from "../shared/workspace-ipc";

declare global {
  interface Window {
    alfredDesktop?: {
      terminal: TerminalApi;
      alfred: AlfredApi;
      desktopState?: DesktopStateApi;
      layout: LayoutApi;
      sessions?: SessionsApi;
      analytics?: AnalyticsApi;
      preview?: PreviewApi;
      notices?: NoticesApi;
      workspace?: WorkspaceApi;
      pathForFile?: (file: File) => string;
      version: string;
    };
  }
}

export function getDesktopTerminalApi(): TerminalApi | null {
  return window.alfredDesktop?.terminal ?? null;
}

export function getDesktopAlfredApi(): AlfredApi | null {
  return window.alfredDesktop?.alfred ?? null;
}

export function getDesktopStateApi(): DesktopStateApi | null {
  return window.alfredDesktop?.desktopState ?? null;
}

export function getDesktopLayoutApi(): LayoutApi | null {
  return window.alfredDesktop?.layout ?? null;
}

export function getDesktopWorkspaceApi(): WorkspaceApi | null {
  return window.alfredDesktop?.workspace ?? null;
}

/** The local path of a file dropped on the window, or "" when it has none (an image dragged from a browser). */
export function getDesktopPathForFile(file: File): string {
  return window.alfredDesktop?.pathForFile?.(file) ?? "";
}

export function getDesktopAnalyticsApi(): AnalyticsApi | null {
  return window.alfredDesktop?.analytics ?? null;
}

export function getDesktopPreviewApi(): PreviewApi | null {
  return window.alfredDesktop?.preview ?? null;
}

export function getDesktopNoticesApi(): NoticesApi | null {
  return window.alfredDesktop?.notices ?? null;
}

export function getDesktopSessionsApi(): SessionsApi | null {
  return window.alfredDesktop?.sessions ?? null;
}
