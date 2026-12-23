export type WorkspaceMissionBrief = {
  goal: string;
  doneWhen: string[];
  guardrails: string[];
};

export type WorkspaceRootStatus = "available" | "missing";

export type WorkspaceSnapshot = {
  id: string;
  label: string;
  shortLabel: string;
  rootPath?: string;
  rootStatus?: WorkspaceRootStatus;
  gitBranch?: string;
  missionBrief?: WorkspaceMissionBrief;
};

export type WorkspaceStateSnapshot = {
  workspaces: WorkspaceSnapshot[];
  activeWorkspaceId: string;
  /** Projects closed with sessions left in History; Resume brings one back as it was. */
  closedWorkspaces?: WorkspaceSnapshot[];
};

export type WorkspaceStateSetRequest = WorkspaceStateSnapshot;

export type WorkspaceBindFolderRequest = {
  workspaceId: string;
};

export type WorkspaceClaudeTrustRequest = { workspaceId: string };

export type WorkspaceRevealPathRequest = {
  cwd?: string;
  path: string;
};

export type WorkspaceRevealPathResult =
  | { ok: true; resolvedPath: string }
  | { ok: false; error: string; resolvedPath?: string };

// An image a terminal links to: an absolute path, ~/…, or a path relative to the session's cwd.
export type WorkspaceImageRequest = {
  path: string;
  cwd?: string;
};

export type WorkspaceImageThumbnailResult = { ok: true; dataUrl: string } | { ok: false; error: string };

export type WorkspaceQuickLookImageResult = { ok: true } | { ok: false; error: string };

/** A page opened at its own `alfred-page://<uuid>/<name>` URL, for one frame. */
export type WorkspaceOpenAgentPageResult = { ok: true; url: string; modifiedAt: number } | { ok: false; error: string };

export type WorkspaceReadFileResult = { ok: true; bytes: Uint8Array<ArrayBuffer>; modifiedAt: number } | { ok: false; error: string };

/** A text file inside a registered project or one of its worktrees, read for the code view. */
export type WorkspaceReadTextFileResult = { ok: true; text: string; modifiedAt: number } | { ok: false; error: string };

/** A folder's entries for the file tree: folders first, then files, by name; `truncated` past the cap. */
export type WorkspaceDirEntry = { name: string; kind: "dir" | "file" };
export type WorkspaceListDirResult = { ok: true; entries: WorkspaceDirEntry[]; truncated: boolean } | { ok: false; error: string };

/**
 * Git's state of the files under a folder, by path relative to that folder: modified, added, untracked or ignored.
 * A folder git reports whole (untracked or ignored) ends with "/".
 */
export type WorkspaceFileMark = "M" | "A" | "U" | "I";
export type WorkspaceFileMarksResult = { ok: true; marks: Record<string, WorkspaceFileMark> } | { ok: false; error: string };

/** A row of the file tree asks for its menu; the renderer does what was picked. */
export type WorkspaceFileMenuRequest =
  | { kind: "file" | "dir" | "root" }
  | { kind: "tab"; canPair: boolean };
export type FileOperation =
  | { action: "new-file" | "new-folder" | "rename"; path: string; name: string }
  | { action: "trash" | "editor"; path: string };
export type FileOperationResult = { ok: true; path: string } | { ok: false; error: string };
export type WorkspaceFileMenuChoice = FileOperation["action"] | "beside" | "close" | "open" | "paste" | "copy" | "copy-relative" | "reveal" | null;

/** A native menu for a sidebar row; null separates groups. Answers the picked id, or null when dismissed. */
export type ContextMenuItem = { id: string; label: string } | null;

export type WorkspaceListingRequest = WorkspaceImageRequest & { showTechnical?: boolean };

/** Sorted within each group. When both groups are present, Git entries occupy the first priorityCount positions. */
export type WorkspaceFileListResult = { ok: true; files: string[]; truncated: boolean; priorityCount?: number } | { ok: false; error: string };

export type WorkspaceFileBaseRequest = { path: string; cwd?: string; since: number };
export type WorkspaceFileBaseResult = { ok: true; text: string | null } | { ok: false; error: string };

export function compareDirEntries(a: WorkspaceDirEntry, b: WorkspaceDirEntry): number {
  if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
  return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }) || a.name.localeCompare(b.name);
}

/** The images in an image's folder, by absolute path, to compare it with. */
export type WorkspaceImageSiblingsResult = { ok: true; images: string[] } | { ok: false; error: string };

// The image types Claude Code attaches from a pasted path (its own check, as of 2.1.302).
export const ATTACHABLE_IMAGE_PATH = /\.(?:png|jpe?g|gif|webp)$/i;
// The pages agents draw diagrams, charts and mockups in, which the page panel shows.
export const PAGE_PATH = /\.(?:svg|html?)$/i;
// The files a terminal links to and the page panel shows beside the terminal: images and PDFs.
export const VIEWABLE_FILE_PATH = /\.(?:png|jpe?g|gif|webp|pdf)$/i;
export const PDF_PATH = /\.pdf$/i;

export const AGENT_PAGE_SCHEME = "alfred-page";
// A page's frame and its responses both carry it. Libraries come from a CDN over https, images and stylesheets also
// from the page's own folder ('self'); nothing over http, from localhost or from Alfred.
export const PAGE_CSP = [
  "default-src 'none'",
  "script-src https: data: blob: 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' https: data: 'unsafe-inline'",
  "img-src 'self' https: data: blob:",
  "font-src https: data:",
  "connect-src https:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'",
].join("; ");

export type WorkspaceOpenExternalTerminalRequest = {
  cwd: string;
};

export type WorkspaceOpenExternalTerminalResult =
  | { ok: true; resolvedPath: string; terminal: string }
  | { ok: false; error: string; resolvedPath?: string; terminal?: string };

export type WorkspaceOpenExternalUrlRequest = {
  url: string;
};

export type WorkspaceOpenExternalUrlResult =
  | { ok: true; url: string }
  | { ok: false; error: string; url?: string };

export type WorkspaceApi = {
  bindFolderToWorkspace(request: WorkspaceBindFolderRequest): Promise<WorkspaceStateSnapshot>;
  /** Whether Claude Code trusts the project's folder; `claude --worktree` needs it. */
  claudeTrustsProject(request: WorkspaceClaudeTrustRequest): Promise<boolean>;
  createWorkspaceFromFolder(): Promise<WorkspaceStateSnapshot>;
  getWorkspaceState(): Promise<WorkspaceStateSnapshot>;
  openExternalUrl(request: WorkspaceOpenExternalUrlRequest): Promise<WorkspaceOpenExternalUrlResult>;
  openExternalTerminal(request: WorkspaceOpenExternalTerminalRequest): Promise<WorkspaceOpenExternalTerminalResult>;
  imageThumbnail(request: WorkspaceImageRequest): Promise<WorkspaceImageThumbnailResult>;
  quickLookImage(request: WorkspaceImageRequest): Promise<WorkspaceQuickLookImageResult>;
  openAgentPage(request: WorkspaceImageRequest): Promise<WorkspaceOpenAgentPageResult>;
  readFile(request: WorkspaceImageRequest): Promise<WorkspaceReadFileResult>;
  readTextFile(request: WorkspaceImageRequest): Promise<WorkspaceReadTextFileResult>;
  listDir(request: WorkspaceListingRequest): Promise<WorkspaceListDirResult>;
  watchFiles(request: WorkspaceImageRequest, onChange: () => void): () => void;
  fileMarks(request: WorkspaceImageRequest): Promise<WorkspaceFileMarksResult>;
  listFiles(request: WorkspaceListingRequest): Promise<WorkspaceFileListResult>;
  fileBase(request: WorkspaceFileBaseRequest): Promise<WorkspaceFileBaseResult>;
  importFiles(folder: string, files?: File[]): Promise<{ ok: true; paths: string[] } | { ok: false; error: string }>;
  manageFile(request: FileOperation): Promise<FileOperationResult>;
  fileMenu(request: WorkspaceFileMenuRequest): Promise<WorkspaceFileMenuChoice>;
  contextMenu(items: ContextMenuItem[]): Promise<string | null>;
  imageSiblings(request: WorkspaceImageRequest): Promise<WorkspaceImageSiblingsResult>;
  revealPath(request: WorkspaceRevealPathRequest): Promise<WorkspaceRevealPathResult>;
  setWorkspaceState(request: WorkspaceStateSetRequest): Promise<WorkspaceStateSnapshot>;
};

export const workspaceChannels = {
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
