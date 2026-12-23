import { execFile } from "node:child_process";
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
  return { file, directory: stat.isDirectory() };
}

// fs.rename replaces the destination. Only the kernel can exclude a concurrent creator.
async function renameExclusive(from: string, to: string) {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Safe rename is unavailable on this system.");
  const { default: koffi } = await import("koffi");
  const libc = koffi.load(null);
  const darwin = process.platform === "darwin";
  const rename = libc.func(darwin ? "renameatx_np" : "renameat2", "int", ["int", "str", "int", "str", "uint"]);
  const parent = await fs.open(path.dirname(from), fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const flag = darwin ? 4 : 1; // RENAME_EXCL / RENAME_NOREPLACE
    if (rename(parent.fd, path.basename(from), parent.fd, path.basename(to), flag) !== 0) {
      if (koffi.errno() === koffi.os.errno.EEXIST) throw new Error(occupied);
      throw new Error("Could not rename this item.");
    }
  } finally {
    await parent.close();
  }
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
    const { file, directory } = await workspaceEntry(request.path, allowedRoots, action === "trash" || action === "rename");
    if (action === "trash") {
      await trash(file);
    } else if (action === "editor") {
      if (process.platform !== "darwin") throw new Error("Open in Editor requires macOS.");
      const args = editorArgs(file, directory, await hasVisualStudioCode());
      if (!args) throw new Error("Opening a folder requires Visual Studio Code.");
      await open("/usr/bin/open", args);
    } else {
      if (!("name" in request) || !validName(request.name)) throw new Error("Enter a single file or folder name outside .git.");
      const rename = action === "rename";
      if (!rename && !directory) throw new Error("Choose a folder.");
      const target = path.join(rename ? path.dirname(file) : file, request.name);
      if (rename) await renameExclusive(file, target);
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
    const { file, directory } = await workspaceEntry(folder, allowedRoots, false);
    if (!directory || !Array.isArray(sources) || !sources.length) throw new Error("Choose local files to import.");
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
