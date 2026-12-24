import { execFile } from "node:child_process";
import { watch, type Dirent } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  ATTACHABLE_IMAGE_PATH,
  compareDirEntries,
  type WorkspaceDirEntry,
  type WorkspaceFileBaseResult,
  type WorkspaceFileMark,
  type WorkspaceFileListResult,
  type WorkspaceFileMarksResult,
  type WorkspaceListDirResult,
  PDF_PATH,
  PAGE_PATH,
  type WorkspaceReadTextFileResult,
  type WorkspaceRevealPathRequest,
  type WorkspaceRevealPathResult,
} from "../shared/workspace-ipc.js";

export type WorkspacePathAccessOptions = {
  allowedRoots?: string[];
};

export async function resolveWorkspacePathForReveal(
  request: unknown,
  options: WorkspacePathAccessOptions = {},
): Promise<WorkspaceRevealPathResult> {
  const normalizedRequest = normalizeRevealPathRequest(request);
  if (normalizedRequest.status === "invalid") return normalizedRequest.result;

  const revealRequest = normalizedRequest.request;
  const rawPath = revealRequest.path.trim();
  if (!rawPath) {
    return { ok: false, error: "No path to reveal." };
  }

  const resolvedPath = resolveWorkspacePath(rawPath, revealRequest.cwd);
  if (!await isAllowedWorkspacePath(resolvedPath, options.allowedRoots)) {
    return { ok: false, error: "Path is outside registered projects.", resolvedPath };
  }

  try {
    await fs.access(resolvedPath);
  } catch {
    return { ok: false, error: "Path does not exist.", resolvedPath };
  }

  return { ok: true, resolvedPath };
}

// ponytail: a cap so a hover never decodes a huge file; raise it if real screenshots hit it.
const LINKED_IMAGE_MAX_BYTES = 50 * 1024 * 1024;

/** Quick Look and Open in browser take an image, a PDF or a page. */
export const IMAGE_OR_PAGE_PATH = new RegExp(`${ATTACHABLE_IMAGE_PATH.source}|${PAGE_PATH.source}|${PDF_PATH.source}`, "i");

/**
 * An image a terminal links to, for its hover preview and Quick Look, or a page an agent changed, for the page panel.
 * Agents keep pasted images outside the workspace (Claude in its temp folder), so any file `accept` names passes,
 * but nothing else does.
 */
export async function resolveLinkedImage(
  request: unknown,
  { accept = ATTACHABLE_IMAGE_PATH, maxBytes = LINKED_IMAGE_MAX_BYTES }: { accept?: RegExp; maxBytes?: number } = {},
): Promise<{ ok: true; resolvedPath: string } | { ok: false; error: string }> {
  const { path: rawPath, cwd } = typeof request === "object" && request !== null ? request as Record<string, unknown> : {};
  // A relative path needs the session's folder; anything else as a base is ignored.
  const base = typeof cwd === "string" && path.isAbsolute(cwd) ? cwd : undefined;
  if (typeof rawPath !== "string" || (!path.isAbsolute(rawPath) && !rawPath.startsWith("~/") && !base)) {
    return { ok: false, error: "Invalid image path." };
  }

  const resolvedPath = resolveWorkspacePath(rawPath, base);
  if (!accept.test(resolvedPath)) return { ok: false, error: "Invalid image path." };
  try {
    // A link named page.html can point at an app or script, which opening it would run.
    if (!accept.test(await fs.realpath(resolvedPath))) return { ok: false, error: "Invalid image path." };
    const stat = await fs.stat(resolvedPath);
    if (!stat.isFile()) return { ok: false, error: "Not a file." };
    if (stat.size > maxBytes) return { ok: false, error: "File is too large." };
  } catch {
    return { ok: false, error: "File does not exist." };
  }

  return { ok: true, resolvedPath };
}

// ponytail: the code view reads a file whole; raise the cap if real source files hit it.
export const TEXT_FILE_MAX_BYTES = 2 * 1024 * 1024;

/**
 * A text file for the code view. Only files inside a registered project or its worktrees, after symlinks resolve, and
 * only regular files under the cap; a NUL byte near the start marks a binary file, which the view cannot show.
 */
export async function readWorkspaceTextFile(
  request: unknown,
  { allowedRoots, maxBytes = TEXT_FILE_MAX_BYTES }: { allowedRoots: string[]; maxBytes?: number },
): Promise<WorkspaceReadTextFileResult> {
  const requested = await requestedFile(request, allowedRoots);
  if (!requested.ok) return requested;
  const canonicalPath = requested.path;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(canonicalPath, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, error: "Not a file." };
    if (stat.size > maxBytes) return { ok: false, error: "File is too large to show." };
    const bytes = await handle.readFile();
    if (bytes.subarray(0, 8192).includes(0)) return { ok: false, error: "Binary file." };
    return { ok: true, text: bytes.toString("utf8"), modifiedAt: stat.mtimeMs };
  } catch {
    return { ok: false, error: "File does not exist." };
  } finally {
    await handle?.close();
  }
}

const DIR_ENTRIES_MAX = 2000;
const FILE_LIST_MAX = 20000;
const GIT_STATUS_TIMEOUT_MS = 3000;
const execFileAsync = promisify(execFile);

/** The registered folder a tree request names, canonical, or why it is refused. */
async function allowedFolder(request: unknown, allowedRoots: string[]): Promise<{ ok: true; folder: string } | { ok: false; error: string }> {
  const { path: rawPath, cwd } = typeof request === "object" && request !== null ? request as Record<string, unknown> : {};
  const base = typeof cwd === "string" && path.isAbsolute(cwd) ? cwd : undefined;
  if (typeof rawPath !== "string" || !rawPath.trim() || (!path.isAbsolute(rawPath) && !rawPath.startsWith("~/") && !base)) {
    return { ok: false, error: "Invalid folder path." };
  }
  let folder: string;
  try {
    folder = await fs.realpath(resolveWorkspacePath(rawPath, base));
  } catch {
    return { ok: false, error: "Folder does not exist." };
  }
  if (!await isAllowedWorkspacePath(folder, allowedRoots)) return { ok: false, error: "Folder is outside registered projects." };
  return { ok: true, folder };
}

export async function watchWorkspaceFiles(
  request: unknown,
  { allowedRoots, signal }: { allowedRoots: string[]; signal: AbortSignal },
  notify: () => void,
): Promise<void> {
  const allowed = await allowedFolder(request, allowedRoots);
  if (!allowed.ok || signal.aborted) return;
  if (await rootGit(allowed.folder, allowedRoots) || signal.aborted) return;

  let pending: NodeJS.Timeout | undefined;
  const watcher = watch(allowed.folder, { recursive: true, persistent: false, signal }, (event) => {
    if (event !== "rename") return;
    if (pending) pending.refresh();
    else pending = setTimeout(() => {
      pending = undefined;
      notify();
    }, 180);
  });
  watcher.on("error", () => watcher.close());
  watcher.once("close", () => clearTimeout(pending));
  // Cover changes while Files was hidden or the root was being checked.
  notify();
}

const technicalFolders = new Set([".git", ".turbo", ".pnpm-store", ".venv", "node_modules"]);

function showTechnical(request: unknown) {
  return (request as { showTechnical?: unknown } | null)?.showTechnical === true;
}

function visibleEntry(entry: Dirent, request: unknown) {
  if (showTechnical(request)) return true;
  // A worktree has a .git file rather than a directory.
  return entry.name !== ".git" && !(entry.isDirectory() && technicalFolders.has(entry.name));
}

/** One folder of the file tree. A symlink is a leaf, so the tree never walks out of the project through it. */
export async function listWorkspaceDir(
  request: unknown,
  { allowedRoots, maxEntries = DIR_ENTRIES_MAX }: { allowedRoots: string[]; maxEntries?: number },
): Promise<WorkspaceListDirResult> {
  const allowed = await allowedFolder(request, allowedRoots);
  if (!allowed.ok) return allowed;
  try {
    const dirents = await fs.readdir(allowed.folder, { withFileTypes: true });
    const entries: WorkspaceDirEntry[] = dirents
      .filter(dirent => visibleEntry(dirent, request))
      .map((dirent) => ({ name: dirent.name, kind: dirent.isDirectory() ? "dir" as const : "file" as const }))
      .sort(compareDirEntries);
    return { ok: true, entries: entries.slice(0, maxEntries), truncated: entries.length > maxEntries };
  } catch {
    return { ok: false, error: "Not a folder." };
  }
}

/** The file a request names, resolved against its cwd and real path, when it lies inside a registered root. */
async function requestedFile(request: unknown, allowedRoots: string[]): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const { path: rawPath, cwd } = typeof request === "object" && request !== null ? request as Record<string, unknown> : {};
  const base = typeof cwd === "string" && path.isAbsolute(cwd) ? cwd : undefined;
  if (typeof rawPath !== "string" || !rawPath.trim() || (!path.isAbsolute(rawPath) && !rawPath.startsWith("~/") && !base)) {
    return { ok: false, error: "Invalid file path." };
  }
  let canonicalPath: string;
  try {
    canonicalPath = await fs.realpath(resolveWorkspacePath(rawPath, base));
  } catch {
    return { ok: false, error: "File does not exist." };
  }
  if (!await isAllowedWorkspacePath(canonicalPath, allowedRoots)) {
    return { ok: false, error: "File is outside registered projects." };
  }
  return { ok: true, path: canonicalPath };
}

/**
 * A file as it was in the commit checked out at `since` (ms), found in HEAD's reflog, for the code view's change marks.
 * Null when the registered root is not a repository's top level, the reflog has nothing, or the file was not in it.
 */
export async function workspaceFileBase(
  request: unknown,
  { allowedRoots, maxBytes = TEXT_FILE_MAX_BYTES }: { allowedRoots: string[]; maxBytes?: number },
): Promise<WorkspaceFileBaseResult> {
  const since = typeof request === "object" && request !== null ? (request as { since?: unknown }).since : undefined;
  if (typeof since !== "number" || !Number.isFinite(since)) return { ok: false, error: "Invalid time." };
  const requested = await requestedFile(request, allowedRoots);
  if (!requested.ok) return requested;
  const repo = await rootGit(path.dirname(requested.path), allowedRoots);
  if (!repo) return { ok: true, text: null };
  try {
    const { stdout: commit } = await repo.git(["rev-parse", "--verify", "--quiet", `HEAD@{${new Date(since).toISOString()}}`]);
    const file = path.relative(repo.root, requested.path).split(path.sep).join("/");
    const { stdout } = await repo.git(["cat-file", "blob", `${commit.trim()}:${file}`]);
    return { ok: true, text: Buffer.byteLength(stdout) > maxBytes ? null : stdout };
  } catch {
    return { ok: true, text: null };
  }
}

// Only the root's own config is trusted, as in the user's terminal; nested repos never run.
const HARDENED_GIT = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "safe.bareRepository=explicit", "-c", "core.untrackedCache=false"];

/**
 * Git's marks for the files under a folder. Git runs only at the registered root holding the folder, never at a folder
 * the renderer names, so a repository nested inside a project cannot run its config; a root that is not its own
 * repository's top level has no marks.
 */
export async function workspaceFileMarks(request: unknown, { allowedRoots }: { allowedRoots: string[] }): Promise<WorkspaceFileMarksResult> {
  const allowed = await allowedFolder(request, allowedRoots);
  if (!allowed.ok) return allowed;
  const repo = await rootGit(allowed.folder, allowedRoots);
  if (!repo) return { ok: true, marks: {} };
  const { root, git } = repo;
  try {
    const { stdout } = await git(["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal", "--ignore-submodules=all"]);
    const marks: Record<string, WorkspaceFileMark> = {};
    for (const [file, mark] of Object.entries(parseGitStatus(stdout))) {
      const relative = path.relative(allowed.folder, path.join(root, file));
      if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) marks[relative.split(path.sep).join("/") + (file.endsWith("/") ? "/" : "")] = mark;
    }
    return { ok: true, marks };
  } catch {
    return { ok: true, marks: {} };
  }
}

async function projectFiles(folder: string, allowedRoots: string[], technical: boolean): Promise<Set<string>> {
  const repo = await rootGit(folder, allowedRoots);
  if (!repo) return new Set();
  const scope = path.relative(repo.root, folder).split(path.sep).join("/");
  const prefix = scope ? scope + "/" : "";
  try {
    const { stdout } = await repo.git(["ls-files", "-z", "-t", "--stage", "--cached", "--others", "--deleted", "--exclude-standard",
      "--", ...(prefix ? [":(literal)" + prefix] : [])]);
    const files = new Set<string>();
    for (const entry of stdout.split("\0")) {
      // Tracked: "H <mode> <object> <stage>\t<path>"; untracked: "? <path>". Mode 160000 is a submodule, a folder here.
      const staged = !entry.startsWith("? ");
      if (staged && entry.startsWith("160000 ", 2)) continue;
      const listed = entry.slice(staged ? entry.indexOf("\t") + 1 : 2);
      const file = listed.slice(prefix.length);
      if (!file || file.endsWith("/") || !listed.startsWith(prefix)) continue;
      if (!technical && file.split("/").slice(0, -1).some(dir => technicalFolders.has(dir))) continue;
      // --deleted emits a second record for a missing index entry.
      if (entry.startsWith("R ")) files.delete(file);
      else files.add(file);
    }
    return files;
  } catch {
    return new Set();
  }
}

/** Only supplementary entries compete for the space left after Git's tracked and unignored files. */
export async function workspaceFileList(
  request: unknown,
  { allowedRoots, maxFiles = FILE_LIST_MAX }: { allowedRoots: string[]; maxFiles?: number },
): Promise<WorkspaceFileListResult> {
  const allowed = await allowedFolder(request, allowedRoots);
  if (!allowed.ok) return allowed;
  const priority = await projectFiles(allowed.folder, allowedRoots, showTechnical(request));
  const remaining = Math.max(0, maxFiles - priority.size);
  const extra = await walkFiles(allowed.folder, remaining + 1, request, priority);
  const truncated = extra.length > remaining;
  extra.sort();
  if (truncated) extra.pop();
  return {
    ok: true, truncated, files: [...Array.from(priority).sort(), ...extra],
    ...(priority.size && extra.length ? { priorityCount: priority.size } : {}),
  };
}

/** Files under a folder, breadth first, up to `limit`; a symlink is never followed. */
async function walkFiles(folder: string, limit: number, request: unknown, listed: ReadonlySet<string>): Promise<string[]> {
  const files: string[] = [];
  const queue = [""];
  for (const dir of queue) {
    if (files.length >= limit) break;
    const dirents = await fs.readdir(path.join(folder, dir), { withFileTypes: true }).catch(() => []);
    for (const dirent of dirents) {
      if (!visibleEntry(dirent, request)) continue;
      const relative = dir ? `${dir}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        queue.push(relative);
      } else if (!listed.has(relative) && files.push(relative) >= limit) break;
    }
  }
  return files;
}

/** Git at the registered root that holds a folder, when that root is its repository's top level; else none. */
async function rootGit(folder: string, allowedRoots: string[]) {
  const roots = await Promise.all(allowedRoots.map((root) => canonicalWorkspacePath(root)));
  const root = roots
    .filter((item) => folder === item || folder.startsWith(`${item}${path.sep}`))
    .sort((a, b) => b.length - a.length)[0];
  if (!root) return null;
  const git = (args: string[]) => execFileAsync("git", [...HARDENED_GIT, "-C", root, ...args], {
    timeout: GIT_STATUS_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: path.dirname(root) },
  });
  try {
    const { stdout: top } = await git(["rev-parse", "--show-toplevel"]);
    return await fs.realpath(top.trim()) === root ? { root, git } : null;
  } catch {
    return null;
  }
}

/** `git status --porcelain=v1 -z` by path relative to the repository: a rename's old path is skipped. */
export function parseGitStatus(output: string): Record<string, WorkspaceFileMark> {
  const marks: Record<string, WorkspaceFileMark> = {};
  const fields = output.split("\0");
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!;
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    const file = field.slice(3);
    if (code[0] === "R" || code[0] === "C") index += 1;
    marks[file] = code === "??" ? "U" : code === "!!" ? "I" : code.includes("A") ? "A" : "M";
  }
  return marks;
}

function normalizeRevealPathRequest(
  value: unknown,
): { status: "valid"; request: WorkspaceRevealPathRequest } | { status: "invalid"; result: WorkspaceRevealPathResult } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { status: "invalid", result: { ok: false, error: "Invalid reveal request." } };
  }

  const request = value as Record<string, unknown>;
  if (typeof request.path !== "string") {
    return { status: "invalid", result: { ok: false, error: "Invalid reveal path." } };
  }

  if (request.cwd !== undefined && typeof request.cwd !== "string") {
    return { status: "invalid", result: { ok: false, error: "Invalid reveal cwd." } };
  }

  return {
    status: "valid",
    request: {
      path: request.path,
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    },
  };
}

function resolveWorkspacePath(rawPath: string, cwd: string | undefined): string {
  const expandedPath = rawPath === "~" || rawPath.startsWith("~/")
    ? path.join(os.homedir(), rawPath.slice(2))
    : rawPath;

  if (path.isAbsolute(expandedPath)) {
    return path.normalize(expandedPath);
  }

  return path.resolve(cwd?.trim() || process.cwd(), expandedPath);
}

export async function isAllowedWorkspacePath(resolvedPath: string, allowedRoots: string[] | undefined): Promise<boolean> {
  const roots = await Promise.all((allowedRoots ?? []).map((root) => canonicalWorkspacePath(root)));
  if (roots.length === 0) return false;

  const normalizedPath = await canonicalWorkspacePath(resolvedPath);
  return roots.some((root) => normalizedPath === root || normalizedPath.startsWith(`${root}${path.sep}`));
}

export async function canonicalWorkspacePath(value: string): Promise<string> {
  const resolved = path.resolve(value);
  try {
    return await fs.realpath(resolved);
  } catch {
    return canonicalMissingPath(resolved);
  }
}

async function canonicalMissingPath(resolvedPath: string): Promise<string> {
  const missingSegments: string[] = [];
  let current = resolvedPath;

  while (true) {
    try {
      const existingPath = await fs.realpath(current);
      return path.join(existingPath, ...missingSegments);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolvedPath;
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }
}
