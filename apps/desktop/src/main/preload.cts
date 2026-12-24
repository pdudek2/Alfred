import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { IpcRendererEvent } from "electron";
import type { TerminalApi, TerminalDataEvent, TerminalExitEvent, TerminalWorkerRequest } from "../shared/terminal-ipc.js";
import type { AlfredApi } from "../shared/alfred-ipc.js";
import type { LayoutApi } from "../shared/layout-ipc.js";
import type { SessionsApi, SessionsChannels } from "../shared/sessions-ipc.js";
import type { AnalyticsApi, AnalyticsChannels } from "../shared/analytics-ipc.js";
import type { PreviewApi, PreviewChannels, PreviewEvent } from "../shared/preview-ipc.js";
import type { NoticesApi, NoticesChannels } from "../shared/notices-ipc.js";
import type { DesktopStateApi, DesktopSaveStatus, DesktopUpdate } from "../shared/desktop-state-ipc.js";
import type { WorkspaceApi } from "../shared/workspace-ipc.js";

const terminalChannels = {
  list: "alfred:terminal:list",
  snapshot: "alfred:terminal:snapshot",
  reconcile: "alfred:terminal:reconcile",
  prepareLaunch: "alfred:terminal:prepare-launch",
  create: "alfred:terminal:create",
  pasteContext: "alfred:terminal:paste-context",
  undoPaste: "alfred:terminal:undo-paste",
  write: "alfred:terminal:write",
  resize: "alfred:terminal:resize",
  kill: "alfred:terminal:kill",
  forget: "alfred:terminal:forget",
  rename: "alfred:terminal:rename",
  codexImages: "alfred:terminal:codex-images",
  data: "alfred:terminal:data",
  exit: "alfred:terminal:exit",
  workerRequest: "alfred:terminal:worker-request",
  workerReply: "alfred:terminal:worker-reply",
} as const;

/**
 * Every terminal tile subscribes to output and exits; one IPC listener per channel hands each event to all of them.
 * One listener per tile passed Node's limit of ten with a dozen sessions.
 */
function sharedSubscription<T>(channel: string): (callback: (payload: T) => void) => () => void {
  const subscribers = new Set<{ callback: (payload: T) => void }>();
  const listener = (_event: IpcRendererEvent, payload: T) => {
    for (const subscriber of [...subscribers]) subscriber.callback(payload);
  };
  return (callback) => {
    const subscriber = { callback };
    if (subscribers.size === 0) ipcRenderer.on(channel, listener);
    subscribers.add(subscriber);
    return () => {
      if (subscribers.delete(subscriber) && subscribers.size === 0) ipcRenderer.off(channel, listener);
    };
  };
}

const alfredChannels = {
  planClear: "alfred:plan:clear",
  planGet: "alfred:plan:get",
  planRequest: "alfred:plan:request",
  planResolve: "alfred:plan:resolve",
  planSessionUpdate: "alfred:plan:session:update",
  planSet: "alfred:plan:set",
  runtimeStatus: "alfred:runtime:status",
} as const;

const layoutChannels = {
  get: "alfred:layout:get",
  setWorkspaceViewState: "alfred:layout:set-workspace-view-state",
  setRailWidth: "alfred:layout:set-rail-width",
  setPageWidth: "alfred:layout:set-page-width",
  setPaneLayout: "alfred:layout:set-pane-layout",
  setDrawerHeight: "alfred:layout:set-drawer-height",
} as const;

const workspaceChannels = {
  bindFolder: "alfred:workspace:bind-folder",
  claudeTrust: "alfred:workspace:claude-trust",
  createFromFolder: "alfred:workspace:create-from-folder",
  get: "alfred:workspace:get",
  openExternalUrl: "alfred:workspace:open-external-url",
  openExternalTerminal: "alfred:workspace:open-external-terminal",
  imageThumbnail: "alfred:workspace:image-thumbnail",
  quickLookImage: "alfred:workspace:quick-look-image",
  openAgentPage: "alfred:workspace:open-agent-page",
  readFile: "alfred:workspace:read-file",
  readTextFile: "alfred:workspace:read-text-file",
  listDir: "alfred:workspace:list-dir",
  watchFiles: "alfred:workspace:watch-files",
  filesChanged: "alfred:workspace:files-changed",
  fileMarks: "alfred:workspace:file-marks",
  listFiles: "alfred:workspace:list-files",
  fileBase: "alfred:workspace:file-base",
  importFiles: "alfred:workspace:import-files",
  manageFile: "alfred:workspace:manage-file",
  fileMenu: "alfred:workspace:file-menu",
  contextMenu: "alfred:workspace:context-menu",
  imageSiblings: "alfred:workspace:image-siblings",
  revealPath: "alfred:workspace:reveal-path",
  set: "alfred:workspace:set",
} as const;

const sessionsChannels = {
  listExternal: "alfred:sessions:list-external",
  releaseListSnapshot: "alfred:sessions:release-list-snapshot",
  resolveExternal: "alfred:sessions:resolve-external",
  readTranscriptPage: "alfred:sessions:read-transcript-page",
  readTranscript: "alfred:sessions:read-transcript",
  getDiagnostics: "alfred:sessions:get-diagnostics",
} as const satisfies SessionsChannels;

const analyticsChannels = {
  planLimits: "alfred:analytics:plan-limits",
  summary: "alfred:analytics:summary",
  daySessions: "alfred:analytics:day-sessions",
} as const satisfies AnalyticsChannels;

const previewChannels = {
  navigate: "alfred:preview:navigate",
  point: "alfred:preview:point",
  cancelPoint: "alfred:preview:cancel-point",
  pastePoint: "alfred:preview:paste-point",
  copyPoint: "alfred:preview:copy-point",
  event: "alfred:preview:event",
} as const satisfies PreviewChannels;

const desktopStateChannels = {
  getPrivacySettings: "alfred:desktop-state:get-privacy-settings",
  updatePrivacySettings: "alfred:desktop-state:update-privacy-settings",
  clearSavedTerminalData: "alfred:desktop-state:clear-saved-terminal-data",
  revealStateFile: "alfred:desktop-state:reveal-state-file",
  retrySave: "alfred:desktop-state:retry-save",
  saveStatus: "alfred:desktop-state:save-status",
  getUpdate: "alfred:desktop-state:get-update",
  applyUpdate: "alfred:desktop-state:apply-update",
  takeRestartResume: "alfred:desktop-state:take-restart-resume",
  update: "alfred:desktop-state:update",
} as const;

const terminal: TerminalApi = {
  list: () => ipcRenderer.invoke(terminalChannels.list) as ReturnType<TerminalApi["list"]>,
  snapshot: (request) => ipcRenderer.invoke(terminalChannels.snapshot, request) as ReturnType<TerminalApi["snapshot"]>,
  reconcile: (request) =>
    ipcRenderer.invoke(terminalChannels.reconcile, request) as ReturnType<TerminalApi["reconcile"]>,
  prepareLaunch: (request) =>
    ipcRenderer.invoke(terminalChannels.prepareLaunch, request) as ReturnType<TerminalApi["prepareLaunch"]>,
  create: (request) => ipcRenderer.invoke(terminalChannels.create, request) as ReturnType<TerminalApi["create"]>,
  pasteContext: (request) => ipcRenderer.invoke(terminalChannels.pasteContext, request) as ReturnType<TerminalApi["pasteContext"]>,
  undoPaste: (request) => ipcRenderer.send(terminalChannels.undoPaste, request),
  write: (request) => {
    ipcRenderer.send(terminalChannels.write, request);
  },
  resize: (request) => {
    ipcRenderer.send(terminalChannels.resize, request);
  },
  kill: (request) => {
    ipcRenderer.send(terminalChannels.kill, request);
  },
  forget: (request) =>
    ipcRenderer.invoke(terminalChannels.forget, request) as ReturnType<TerminalApi["forget"]>,
  rename: (request) => ipcRenderer.invoke(terminalChannels.rename, request) as ReturnType<TerminalApi["rename"]>,
  codexImages: (request) =>
    ipcRenderer.invoke(terminalChannels.codexImages, request) as ReturnType<TerminalApi["codexImages"]>,
  onData: sharedSubscription<TerminalDataEvent>(terminalChannels.data),
  onExit: sharedSubscription<TerminalExitEvent>(terminalChannels.exit),
  onWorkerRequest: (callback) => {
    const listener = (_event: IpcRendererEvent, payload: TerminalWorkerRequest) => {
      callback(payload);
    };

    ipcRenderer.on(terminalChannels.workerRequest, listener);
    return () => {
      ipcRenderer.off(terminalChannels.workerRequest, listener);
    };
  },
  answerWorkerRequest: (reply) => {
    ipcRenderer.send(terminalChannels.workerReply, reply);
  },
};

const alfred: AlfredApi = {
  requestPlan: (request) =>
    ipcRenderer.invoke(alfredChannels.planRequest, request) as ReturnType<AlfredApi["requestPlan"]>,
  getRuntimeStatus: () =>
    ipcRenderer.invoke(alfredChannels.runtimeStatus) as ReturnType<AlfredApi["getRuntimeStatus"]>,
  getStagedPlans: () => ipcRenderer.invoke(alfredChannels.planGet) as ReturnType<AlfredApi["getStagedPlans"]>,
  setStagedPlan: (request) =>
    ipcRenderer.invoke(alfredChannels.planSet, request) as ReturnType<AlfredApi["setStagedPlan"]>,
  updateStagedSession: (request) =>
    ipcRenderer.invoke(alfredChannels.planSessionUpdate, request) as ReturnType<AlfredApi["updateStagedSession"]>,
  resolveStagedPlan: (request) =>
    ipcRenderer.invoke(alfredChannels.planResolve, request) as ReturnType<AlfredApi["resolveStagedPlan"]>,
  clearStagedPlan: (request) => ipcRenderer.invoke(alfredChannels.planClear, request) as ReturnType<AlfredApi["clearStagedPlan"]>,
};

const layout: LayoutApi = {
  getLayouts: () => ipcRenderer.invoke(layoutChannels.get) as ReturnType<LayoutApi["getLayouts"]>,
  setWorkspaceViewState: (request) =>
    ipcRenderer.invoke(layoutChannels.setWorkspaceViewState, request) as ReturnType<LayoutApi["setWorkspaceViewState"]>,
  setRailWidth: (width) => ipcRenderer.invoke(layoutChannels.setRailWidth, width) as ReturnType<LayoutApi["setRailWidth"]>,
  setPageWidth: (width) => ipcRenderer.invoke(layoutChannels.setPageWidth, width) as ReturnType<LayoutApi["setPageWidth"]>,
  setPaneLayout: (layout) => ipcRenderer.invoke(layoutChannels.setPaneLayout, layout) as Promise<void>,
  setDrawerHeight: (height) =>
    ipcRenderer.invoke(layoutChannels.setDrawerHeight, height) as ReturnType<LayoutApi["setDrawerHeight"]>,
};

const workspace: WorkspaceApi = {
  bindFolderToWorkspace: (request) =>
    ipcRenderer.invoke(workspaceChannels.bindFolder, request) as ReturnType<WorkspaceApi["bindFolderToWorkspace"]>,
  createWorkspaceFromFolder: () =>
    ipcRenderer.invoke(workspaceChannels.createFromFolder) as ReturnType<WorkspaceApi["createWorkspaceFromFolder"]>,
  getWorkspaceState: () =>
    ipcRenderer.invoke(workspaceChannels.get) as ReturnType<WorkspaceApi["getWorkspaceState"]>,
  openExternalUrl: (request) =>
    ipcRenderer.invoke(workspaceChannels.openExternalUrl, request) as ReturnType<WorkspaceApi["openExternalUrl"]>,
  openExternalTerminal: (request) =>
    ipcRenderer.invoke(workspaceChannels.openExternalTerminal, request) as ReturnType<WorkspaceApi["openExternalTerminal"]>,
  imageThumbnail: (request) =>
    ipcRenderer.invoke(workspaceChannels.imageThumbnail, request) as ReturnType<WorkspaceApi["imageThumbnail"]>,
  quickLookImage: (request) =>
    ipcRenderer.invoke(workspaceChannels.quickLookImage, request) as ReturnType<WorkspaceApi["quickLookImage"]>,
  openAgentPage: (request) =>
    ipcRenderer.invoke(workspaceChannels.openAgentPage, request) as ReturnType<WorkspaceApi["openAgentPage"]>,
  readFile: (request) => ipcRenderer.invoke(workspaceChannels.readFile, request) as ReturnType<WorkspaceApi["readFile"]>,
  readTextFile: (request) => ipcRenderer.invoke(workspaceChannels.readTextFile, request) as ReturnType<WorkspaceApi["readTextFile"]>,
  listDir: (request) => ipcRenderer.invoke(workspaceChannels.listDir, request) as ReturnType<WorkspaceApi["listDir"]>,
  watchFiles: (request, onChange) => {
    const listener = () => onChange();
    ipcRenderer.on(workspaceChannels.filesChanged, listener);
    ipcRenderer.send(workspaceChannels.watchFiles, request);
    return () => {
      ipcRenderer.off(workspaceChannels.filesChanged, listener);
      ipcRenderer.send(workspaceChannels.watchFiles, null);
    };
  },
  fileMarks: (request) => ipcRenderer.invoke(workspaceChannels.fileMarks, request) as ReturnType<WorkspaceApi["fileMarks"]>,
  listFiles: (request) => ipcRenderer.invoke(workspaceChannels.listFiles, request) as ReturnType<WorkspaceApi["listFiles"]>,
  fileBase: (request) => ipcRenderer.invoke(workspaceChannels.fileBase, request) as ReturnType<WorkspaceApi["fileBase"]>,
  importFiles: (folder, files) => ipcRenderer.invoke(workspaceChannels.importFiles, {
    folder, paths: files?.map(file => webUtils.getPathForFile(file)),
  }) as ReturnType<WorkspaceApi["importFiles"]>,
  manageFile: (request) => ipcRenderer.invoke(workspaceChannels.manageFile, request) as ReturnType<WorkspaceApi["manageFile"]>,
  fileMenu: (request) => ipcRenderer.invoke(workspaceChannels.fileMenu, request) as ReturnType<WorkspaceApi["fileMenu"]>,
  contextMenu: (items) => ipcRenderer.invoke(workspaceChannels.contextMenu, items) as ReturnType<WorkspaceApi["contextMenu"]>,
  imageSiblings: (request) =>
    ipcRenderer.invoke(workspaceChannels.imageSiblings, request) as ReturnType<WorkspaceApi["imageSiblings"]>,
  revealPath: (request) =>
    ipcRenderer.invoke(workspaceChannels.revealPath, request) as ReturnType<WorkspaceApi["revealPath"]>,
  claudeTrustsProject: (request) =>
    ipcRenderer.invoke(workspaceChannels.claudeTrust, request) as ReturnType<WorkspaceApi["claudeTrustsProject"]>,
  setWorkspaceState: (request) =>
    ipcRenderer.invoke(workspaceChannels.set, request) as ReturnType<WorkspaceApi["setWorkspaceState"]>,
};

const sessions: SessionsApi = {
  listExternalSessions: (request) =>
    ipcRenderer.invoke(sessionsChannels.listExternal, request) as ReturnType<SessionsApi["listExternalSessions"]>,
  releaseListSnapshot: (request) =>
    ipcRenderer.invoke(sessionsChannels.releaseListSnapshot, request) as ReturnType<SessionsApi["releaseListSnapshot"]>,
  resolveExternalSession: (request) =>
    ipcRenderer.invoke(sessionsChannels.resolveExternal, request) as ReturnType<SessionsApi["resolveExternalSession"]>,
  readTranscriptPage: (request) =>
    ipcRenderer.invoke(sessionsChannels.readTranscriptPage, request) as ReturnType<SessionsApi["readTranscriptPage"]>,
  readTranscript: (request) =>
    ipcRenderer.invoke(sessionsChannels.readTranscript, request) as ReturnType<SessionsApi["readTranscript"]>,
  getDiagnostics: () => ipcRenderer.invoke(sessionsChannels.getDiagnostics) as ReturnType<SessionsApi["getDiagnostics"]>,
};

const analytics: AnalyticsApi = {
  planLimits: (provider) => ipcRenderer.invoke(analyticsChannels.planLimits, provider) as ReturnType<AnalyticsApi["planLimits"]>,
  summary: (request) => ipcRenderer.invoke(analyticsChannels.summary, request) as ReturnType<AnalyticsApi["summary"]>,
  daySessions: (request) => ipcRenderer.invoke(analyticsChannels.daySessions, request) as ReturnType<AnalyticsApi["daySessions"]>,
};

const preview: PreviewApi = {
  navigate: (request) => ipcRenderer.invoke(previewChannels.navigate, request) as ReturnType<PreviewApi["navigate"]>,
  point: (request) => ipcRenderer.invoke(previewChannels.point, request) as ReturnType<PreviewApi["point"]>,
  cancelPoint: () => {
    ipcRenderer.send(previewChannels.cancelPoint);
  },
  pastePoint: (request) => ipcRenderer.invoke(previewChannels.pastePoint, request) as ReturnType<PreviewApi["pastePoint"]>,
  copyPoint: (request) => ipcRenderer.invoke(previewChannels.copyPoint, request) as ReturnType<PreviewApi["copyPoint"]>,
  onEvent: sharedSubscription<PreviewEvent>(previewChannels.event),
};

const desktopState: DesktopStateApi = {
  getPrivacySettings: () =>
    ipcRenderer.invoke(desktopStateChannels.getPrivacySettings) as ReturnType<DesktopStateApi["getPrivacySettings"]>,
  updatePrivacySettings: (request) =>
    ipcRenderer.invoke(desktopStateChannels.updatePrivacySettings, request) as ReturnType<
      DesktopStateApi["updatePrivacySettings"]
    >,
  clearSavedTerminalData: () =>
    ipcRenderer.invoke(desktopStateChannels.clearSavedTerminalData) as ReturnType<
      DesktopStateApi["clearSavedTerminalData"]
    >,
  revealStateFile: () =>
    ipcRenderer.invoke(desktopStateChannels.revealStateFile) as ReturnType<DesktopStateApi["revealStateFile"]>,
  retrySave: () =>
    ipcRenderer.invoke(desktopStateChannels.retrySave) as ReturnType<DesktopStateApi["retrySave"]>,
  onSaveStatus: (callback) => {
    const listener = (_event: IpcRendererEvent, payload: DesktopSaveStatus) => {
      callback(payload);
    };

    ipcRenderer.on(desktopStateChannels.saveStatus, listener);
    return () => {
      ipcRenderer.off(desktopStateChannels.saveStatus, listener);
    };
  },
  getUpdate: () => ipcRenderer.invoke(desktopStateChannels.getUpdate) as ReturnType<DesktopStateApi["getUpdate"]>,
  applyUpdate: (action, restart) => ipcRenderer.invoke(desktopStateChannels.applyUpdate, action, restart) as ReturnType<DesktopStateApi["applyUpdate"]>,
  takeRestartResume: () => ipcRenderer.invoke(desktopStateChannels.takeRestartResume) as ReturnType<DesktopStateApi["takeRestartResume"]>,
  onUpdate: (callback) => {
    const listener = (_event: IpcRendererEvent, payload: DesktopUpdate | null) => callback(payload);
    ipcRenderer.on(desktopStateChannels.update, listener);
    return () => {
      ipcRenderer.off(desktopStateChannels.update, listener);
    };
  },
};

const noticesChannels = {
  show: "alfred:notices:show",
  dismiss: "alfred:notices:dismiss",
  setBadge: "alfred:notices:set-badge",
  open: "alfred:notices:open",
} as const satisfies NoticesChannels;

const notices: NoticesApi = {
  show: (notice) => ipcRenderer.invoke(noticesChannels.show, notice) as ReturnType<NoticesApi["show"]>,
  dismiss: (sessionId) => {
    ipcRenderer.send(noticesChannels.dismiss, sessionId);
  },
  setBadge: (count) => {
    ipcRenderer.send(noticesChannels.setBadge, count);
  },
  onOpen: sharedSubscription<string>(noticesChannels.open),
};

contextBridge.exposeInMainWorld("alfredDesktop", {
  terminal,
  alfred,
  desktopState,
  layout,
  workspace,
  sessions,
  analytics,
  preview,
  notices,
  // A dropped File carries no path in the page since Electron 32; only the preload can read it.
  pathForFile: (file: File) => webUtils.getPathForFile(file),
  version: "desktop-launcher-v0",
});
