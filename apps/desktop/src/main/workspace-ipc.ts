import { isTrustedIpcRecipient, trustedIpc } from "./trusted-ipc.js";
import { BrowserWindow, Menu, dialog, nativeImage, shell, type IpcMainInvokeEvent, type OpenDialogOptions } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import {
  ATTACHABLE_IMAGE_PATH,
  PAGE_PATH,
  VIEWABLE_FILE_PATH,
  workspaceChannels,
  type WorkspaceBindFolderRequest,
  type WorkspaceClaudeTrustRequest,
  type WorkspaceFileMenuChoice,
  type WorkspaceImageThumbnailResult,
  type WorkspaceQuickLookImageResult,
  type WorkspaceImageSiblingsResult,
  type WorkspaceReadFileResult,
  type ContextMenuItem,
  type WorkspaceStateSetRequest,
  type WorkspaceStateSnapshot,
} from "../shared/workspace-ipc.js";
import { hasVisualStudioCode, importWorkspaceFiles, manageWorkspaceFile } from "./workspace-files.js";
import { openExternalUrl } from "./external-url.js";
import { openExternalTerminal } from "./external-terminal.js";
import type { WorkspaceStore } from "./workspace-store.js";
import type { AgentPages } from "./agent-pages.js";
import { IMAGE_OR_PAGE_PATH, listWorkspaceDir, readWorkspaceTextFile, resolveLinkedImage, resolveWorkspacePathForReveal, watchWorkspaceFiles, workspaceFileBase, workspaceFileList, workspaceFileMarks } from "./workspace-path.js";
import { scratchWorkspacePath } from "./codex-scratch.js";
import { worktreesOf } from "./git-work-tree.js";
import { claudeTrustsFolder } from "./claude-trust.js";

// A PDF or screenshot goes to the renderer whole, to be drawn beside the terminal.
const VIEWED_FILE_MAX_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_SIBLINGS = 200;

type WorkspaceIpcOptions = {
  scratchRootPath?: string;
};

export function folderDialogOptions({ workspaces, activeWorkspaceId }: WorkspaceStateSnapshot): OpenDialogOptions {
  const rootPath = workspaces.find((workspace) => workspace.id === activeWorkspaceId)?.rootPath;
  // Without defaultPath Electron opens Downloads, and macOS no longer restores the last folder.
  return { properties: ["openDirectory"], ...(rootPath ? { defaultPath: path.dirname(rootPath) } : {}) };
}

function popup(sender: Electron.WebContents, menu: Menu, onClose: () => void) {
  const window = BrowserWindow.fromWebContents(sender);
  // The menu closes before its item's click runs; a pick made by then wins.
  menu.popup({ ...(window ? { window } : {}), callback: () => setTimeout(onClose) });
}

export function registerWorkspaceIpc(store: WorkspaceStore, agentPages: AgentPages, options: WorkspaceIpcOptions = {}): void {
  const pickFolder = async (event: IpcMainInvokeEvent): Promise<string | undefined> => {
    const dialogOptions = folderDialogOptions(await store.getWorkspaceState());
    const window = BrowserWindow.fromWebContents(event.sender);
    const result = window
      ? await dialog.showOpenDialog(window, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    return result.canceled ? undefined : result.filePaths[0];
  };

  trustedIpc.handle(
    workspaceChannels.bindFolder,
    async (event, request: WorkspaceBindFolderRequest): Promise<WorkspaceStateSnapshot> => {
      const rootPath = await pickFolder(event);
      return rootPath
        ? store.bindWorkspaceToPath({ workspaceId: request.workspaceId, rootPath })
        : store.getWorkspaceState();
    },
  );
  trustedIpc.handle(workspaceChannels.createFromFolder, async (event): Promise<WorkspaceStateSnapshot> => {
    const rootPath = await pickFolder(event);
    return rootPath ? store.createWorkspaceFromPath(rootPath) : store.getWorkspaceState();
  });
  trustedIpc.handle(workspaceChannels.get, (): Promise<WorkspaceStateSnapshot> => store.getWorkspaceState());
  trustedIpc.handle(workspaceChannels.openExternalUrl, (_event, request) => openExternalUrl(request));
  trustedIpc.handle(workspaceChannels.openExternalTerminal, async (_event, request) =>
    openExternalTerminal(request, { allowedRoots: await allowedWorkspaceRoots(store, options) }),
  );
  trustedIpc.handle(workspaceChannels.imageThumbnail, async (_event, request): Promise<WorkspaceImageThumbnailResult> => {
    const result = await resolveLinkedImage(request);
    if (!result.ok) return result;
    try {
      // 640px covers a hover card at 2x. Linux has no system thumbnailer, so it decodes the file.
      const image = process.platform === "linux"
        ? nativeImage.createFromPath(result.resolvedPath).resize({ width: 640 })
        : await nativeImage.createThumbnailFromPath(result.resolvedPath, { width: 640, height: 640 });
      if (image.isEmpty()) return { ok: false, error: "Unsupported image." };
      return { ok: true, dataUrl: image.toDataURL() };
    } catch {
      return { ok: false, error: "Unsupported image." };
    }
  });
  trustedIpc.handle(workspaceChannels.quickLookImage, async (event, request): Promise<WorkspaceQuickLookImageResult> => {
    const result = await resolveLinkedImage(request, { accept: IMAGE_OR_PAGE_PATH });
    if (!result.ok) return result;
    // Quick Look shows a page without running its scripts, which draw most charts and diagrams.
    if (PAGE_PATH.test(result.resolvedPath)) {
      const error = await shell.openPath(result.resolvedPath);
      return error ? { ok: false, error } : { ok: true };
    }
    // ponytail: Quick Look is macOS only; other systems need their own viewer (shell.openPath) if Alfred ships there.
    if (process.platform !== "darwin") return { ok: false, error: "Quick Look is not available on this system." };
    BrowserWindow.fromWebContents(event.sender)?.previewFile(result.resolvedPath);
    return { ok: true };
  });
  trustedIpc.handle(workspaceChannels.openAgentPage, (_event, request) => agentPages.open(request));
  trustedIpc.handle(workspaceChannels.readFile, async (_event, request): Promise<WorkspaceReadFileResult> => {
    const result = await resolveLinkedImage(request, { accept: VIEWABLE_FILE_PATH, maxBytes: VIEWED_FILE_MAX_BYTES });
    if (!result.ok) return result;
    try {
      const [bytes, stat] = await Promise.all([fs.readFile(result.resolvedPath), fs.stat(result.resolvedPath)]);
      return { ok: true, bytes: new Uint8Array(bytes), modifiedAt: stat.mtimeMs };
    } catch {
      return { ok: false, error: "File does not exist." };
    }
  });
  trustedIpc.handle(workspaceChannels.readTextFile, async (_event, request) =>
    readWorkspaceTextFile(request, { allowedRoots: await allowedWorkspaceRoots(store, options) }),
  );
  trustedIpc.handle(workspaceChannels.listDir, async (_event, request) =>
    listWorkspaceDir(request, { allowedRoots: await allowedWorkspaceRoots(store, options) }),
  );
  let stopWatching: (() => void) | undefined;
  trustedIpc.on(workspaceChannels.watchFiles, ({ sender }, request) => {
    stopWatching?.();
    if (!request) return;
    const controller = new AbortController();
    const stop = () => {
      controller.abort();
      sender.off("destroyed", stop);
      sender.off("did-navigate", stop);
      sender.off("render-process-gone", stop);
      stopWatching = undefined;
    };
    stopWatching = stop;
    sender.once("destroyed", stop);
    sender.once("did-navigate", stop);
    sender.once("render-process-gone", stop);
    const { signal } = controller;
    void allowedWorkspaceRoots(store, options).then((allowedRoots) =>
      watchWorkspaceFiles(request, { allowedRoots, signal }, () => {
        if (!signal.aborted && !sender.isDestroyed() && isTrustedIpcRecipient(sender)) sender.send(workspaceChannels.filesChanged);
      }),
    ).catch(() => {
      if (!signal.aborted) stop();
    });
  });
  trustedIpc.handle(workspaceChannels.fileMarks, async (_event, request) =>
    workspaceFileMarks(request, { allowedRoots: await allowedWorkspaceRoots(store, options) }),
  );
  trustedIpc.handle(workspaceChannels.listFiles, async (_event, request) =>
    workspaceFileList(request, { allowedRoots: await allowedWorkspaceRoots(store, options) }),
  );
  trustedIpc.handle(workspaceChannels.fileBase, async (_event, request) =>
    workspaceFileBase(request, { allowedRoots: await allowedWorkspaceRoots(store, options) }),
  );
  trustedIpc.handle(workspaceChannels.imageSiblings, async (_event, request): Promise<WorkspaceImageSiblingsResult> => {
    const result = await resolveLinkedImage(request);
    if (!result.ok) return result;
    const folder = path.dirname(result.resolvedPath);
    try {
      const names = (await fs.readdir(folder)).filter((name) => ATTACHABLE_IMAGE_PATH.test(name)).sort();
      return { ok: true, images: names.slice(0, MAX_IMAGE_SIBLINGS).map((name) => path.join(folder, name)) };
    } catch {
      return { ok: false, error: "Folder does not exist." };
    }
  });
  trustedIpc.handle(workspaceChannels.importFiles, async (event, request) => {
    let paths = request?.paths;
    if (paths === undefined) {
      const window = BrowserWindow.fromWebContents(event.sender);
      const options: OpenDialogOptions = { title: "Import local files", properties: ["openFile", "multiSelections", "noResolveAliases"] };
      const selection = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options));
      if (selection.canceled) return { ok: true, paths: [] };
      paths = selection.filePaths;
    }
    return importWorkspaceFiles(request?.folder, paths, await allowedWorkspaceRoots(store, options));
  });
  trustedIpc.handle(workspaceChannels.manageFile, async (_event, request) =>
    manageWorkspaceFile(request, await allowedWorkspaceRoots(store, options), path => shell.trashItem(path)),
  );
  trustedIpc.handle(workspaceChannels.fileMenu, async (event, request) => {
    const kind = request?.kind;
    const canEdit = kind === "file" || (kind !== "tab" && await hasVisualStudioCode());
    return new Promise<WorkspaceFileMenuChoice>((resolve) => {
      const item = (label: string, choice: WorkspaceFileMenuChoice) => ({ label, click: () => resolve(choice) });
      const menu = Menu.buildFromTemplate(kind === "tab" ? [
        ...(request.canPair ? [item("Open beside", "beside")] : []),
        item("Copy path", "copy"),
        { type: "separator" },
        item("Close tab", "close"),
      ] : [
        ...(kind === "file" ? [item("Open", "open")] : []),
        ...(canEdit ? [item("Open in Editor", "editor"), { type: "separator" as const }] : []),
        item("New File", "new-file"),
        item("New Folder", "new-folder"),
        ...(kind === "root" ? [] : [item("Rename", "rename"), item("Move to Trash", "trash")]),
        { type: "separator" },
        item("Paste Path into Terminal", "paste"),
        item("Copy Path", "copy"),
        item("Copy Relative Path", "copy-relative"),
        { type: "separator" },
        item("Show in Finder", "reveal"),
      ]);
      popup(event.sender, menu, () => resolve(null));
    });
  });
  trustedIpc.handle(workspaceChannels.contextMenu, (event, items: ContextMenuItem[]) => new Promise<string | null>((resolve) => {
    popup(event.sender, Menu.buildFromTemplate(items.map(item => item
      ? { label: item.label, click: () => resolve(item.id) }
      : { type: "separator" })), () => resolve(null));
  }));
  trustedIpc.handle(workspaceChannels.revealPath, async (_event, request) => {
    const result = await resolveWorkspacePathForReveal(request, { allowedRoots: await allowedWorkspaceRoots(store, options) });
    if (result.ok) {
      shell.showItemInFolder(result.resolvedPath);
    }
    return result;
  });
  trustedIpc.handle(workspaceChannels.claudeTrust, async (_event, request: WorkspaceClaudeTrustRequest) => {
    const { workspaces } = await store.getWorkspaceState();
    const rootPath = workspaces.find((workspace) => workspace.id === request?.workspaceId)?.rootPath;
    return rootPath ? claudeTrustsFolder(rootPath) : true;
  });
  trustedIpc.handle(
    workspaceChannels.set,
    (_event, request: WorkspaceStateSetRequest): Promise<WorkspaceStateSnapshot> => store.setWorkspaceState(request),
  );
}

export async function allowedWorkspaceRoots(store: WorkspaceStore, options: WorkspaceIpcOptions = {}): Promise<string[]> {
  const state = await store.getWorkspaceState();
  const projectRoots = state.workspaces.flatMap((workspace) => workspace.rootPath ? [path.resolve(workspace.rootPath)] : []);
  const workspaceRoots = [...projectRoots, ...(await Promise.all(projectRoots.map(worktreesOf))).flat()];
  const scratchRoot = options.scratchRootPath?.trim();
  const scratchWorkspaceRoots = scratchRoot
    ? [
        scratchWorkspacePath(scratchRoot),
        ...state.workspaces.map((workspace) => scratchWorkspacePath(scratchRoot, workspace.id)),
      ]
    : [];
  return [...workspaceRoots, ...scratchWorkspaceRoots];
}
