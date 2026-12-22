import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { FileOperation, FileOperationResult } from "../shared/workspace-ipc.js";
import { canonicalWorkspacePath } from "./workspace-path.js";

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

function failure(error: unknown): FileOperationResult {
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
      await promisify(execFile)("/usr/bin/open", ["-b", "com.apple.TextEdit", file]);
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
