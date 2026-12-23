import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { FileOperation, FileOperationResult } from "../shared/workspace-ipc.js";
import { canonicalWorkspacePath } from "./workspace-path.js";

const open = promisify(execFile);
const codeBundle = "com.microsoft.VSCode";

export async function hasVisualStudioCode() {
  // With no file to reveal, Launch Services only checks the application registration.
  return process.platform === "darwin" && await open("/usr/bin/open", ["-R", "-b", codeBundle]).then(() => true, () => false);
}

export function editorArgs(file: string, directory: boolean, hasCode: boolean) {
  if (hasCode) return ["-b", codeBundle, file];
  return directory ? null : ["-t", file];
}

const occupied = "That name is already in use.";
const protectedPath = "This location is protected.";
const contains = (root: string, file: string) => file === root || file.startsWith(root + path.sep);

function validName(name: string) {
  return typeof name === "string" && name.trim() && !name.includes("/") && !name.includes("\0")
    && name !== "." && name !== ".." && name.toLowerCase() !== ".git";
}

async function workspaceEntry(raw: string, allowedRoots: string[], destructive: boolean) {
  if (typeof raw !== "string" || !path.isAbsolute(raw) || raw.includes("\0") || raw.split("/").includes("..")) {
    throw new Error(protectedPath);
  }
  const roots = await Promise.all(allowedRoots.map(canonicalWorkspacePath));
  if (![...roots, ...allowedRoots].some(root => contains(root, raw))) throw new Error(protectedPath);
  const file = await fs.realpath(raw);
  if (!roots.some(root => contains(root, file)) || file.toLowerCase().split("/").includes(".git")
    || (destructive && roots.some(root => contains(file, root)))) throw new Error(protectedPath);
  // Accept the registered root's own alias (including /var on macOS), never a link below it.
  if (!allowedRoots.some((root, index) => contains(root, raw) && path.join(roots[index]!, path.relative(root, raw)) === file)
    && !roots.some(root => contains(root, raw) && path.resolve(raw) === file)) throw new Error(protectedPath);
  const stat = await fs.lstat(file);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error(protectedPath);
  return { file, stat };
}

function sameEntry(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

async function renameEntry(from: string, to: string, source: Stats) {
  const target = await fs.lstat(to).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (target) {
    // A case-insensitive alias resolves to the original spelling. A separate hard link does not.
    if (from === to || from.toLowerCase() !== to.toLowerCase() || !sameEntry(source, target)
      || await fs.realpath(to) !== from) throw new Error(occupied);
    return fs.rename(from, to);
  }
  if (source.isDirectory()) return fs.rename(from, to);

  await fs.link(from, to);
  const [linked, current] = await Promise.all([fs.lstat(to), fs.lstat(from)]);
  if (!sameEntry(source, linked) || !sameEntry(source, current)) {
    throw new Error("The file changed during rename. Check both names before trying again.");
  }
  await fs.unlink(from);
}

function failure(error: unknown): { ok: false; error: string } {
  const message = error instanceof Error ? error.message : "";
  if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return { ok: false, error: occupied };
  return { ok: false, error: message || "Could not complete the file operation." };
}

export async function manageWorkspaceFile(
  request: FileOperation, allowedRoots: string[], trash: (file: string) => Promise<void>,
): Promise<FileOperationResult> {
  try {
    const { action } = request;
    const { file, stat } = await workspaceEntry(request.path, allowedRoots, action === "trash" || action === "rename");
    if (action === "trash") {
      await trash(file);
    } else if (action === "editor") {
      if (process.platform !== "darwin") throw new Error("Open in Editor requires macOS.");
      const args = editorArgs(file, stat.isDirectory(), await hasVisualStudioCode());
      if (!args) throw new Error("Opening a folder requires Visual Studio Code.");
      await open("/usr/bin/open", args);
    } else {
      if (!("name" in request) || !validName(request.name)) throw new Error("Enter a single file or folder name outside .git.");
      const rename = action === "rename";
      if (!rename && !stat.isDirectory()) throw new Error("Choose a folder.");
      const target = path.join(rename ? path.dirname(file) : file, request.name);
      if (rename) await renameEntry(file, target, stat);
      else if (action === "new-folder") await fs.mkdir(target);
      else if (action === "new-file") await fs.writeFile(target, "", { flag: "wx" });
      else throw new Error("Unknown file operation.");
      return { ok: true, path: path.join(rename ? path.dirname(request.path) : request.path, request.name) };
    }
    return { ok: true, path: request.path };
  } catch (error) {
    return failure(error);
  }
}

export async function importWorkspaceFiles(folder: string, sources: string[], allowedRoots: string[]) {
  const copies: Array<{ source: string; name: string; target: string; handle: fs.FileHandle }> = [];
  try {
    const { file, stat } = await workspaceEntry(folder, allowedRoots, false);
    if (!stat.isDirectory() || !Array.isArray(sources) || !sources.length) throw new Error("Choose local files to import.");
    // Reserve the entire selection before writing any data, including duplicate names in different folders.
    for (const source of sources) {
      if (typeof source !== "string" || !path.isAbsolute(source) || source.split("/").includes("..")
        || !validName(path.basename(source)) || !(await fs.lstat(source)).isFile()) {
        throw new Error("Only regular local files can be imported.");
      }
      const name = path.basename(source);
      const target = path.join(file, name);
      copies.push({ source, name, target, handle: await fs.open(target, "wx") });
    }
    for (const { source, handle } of copies) {
      const input = await fs.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        if (!(await input.stat()).isFile()) throw new Error("Only regular local files can be imported.");
        await fs.writeFile(handle, input.createReadStream());
      } finally {
        await input.close();
      }
    }
    return { ok: true, paths: copies.map(copy => path.join(folder, copy.name)) };
  } catch (error) {
    // Roll back only our own reservations, never a pre-existing or replaced item.
    for (const { handle, target } of copies) {
      const created = await handle.stat();
      const current = await fs.lstat(target).catch(() => null);
      if (current?.ino === created.ino && current.dev === created.dev) await fs.unlink(target);
    }
    return failure(error);
  } finally {
    await Promise.all(copies.map(copy => copy.handle.close()));
  }
}
