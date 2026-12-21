import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { TerminalWorkTree } from "../shared/terminal-ipc.js";
import { resolveWorkTree } from "./git-work-tree.js";

const execFileAsync = promisify(execFile);
/** A large repository takes a while to check out. */
const WORKTREE_TIMEOUT_MS = 120_000;
const OPEN_CONVERSATION = /\/antigravity-cli\/presence\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.lock$/gm;

/** The conversation `agy` has open: it names it nowhere on screen until it quits, but holds a lock file with its id. */
export async function openGeminiConversation(pid: number): Promise<string | undefined> {
  // lsof exits 1 when it cannot list some of the files, and still prints the rest.
  const { stdout } = await execFileAsync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-Fn"], { timeout: 5_000 })
    .catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
  return conversationFromOpenFiles(stdout);
}

export function conversationFromOpenFiles(lsof: string): string | undefined {
  const ids = new Set([...lsof.matchAll(OPEN_CONVERSATION)].map((match) => match[1]!));
  return ids.size === 1 ? [...ids][0] : undefined;
}

/** `agy` has no --worktree of its own, so Alfred makes the worktree it starts in, on a branch from the project's HEAD. */
export async function createGeminiWorkTree(projectPath: string, parentDir: string): Promise<TerminalWorkTree> {
  const project = await resolveWorkTree(projectPath);
  if (!project) throw new Error("A new worktree needs the project to be a git repository.");
  const branch = `gemini-${randomBytes(3).toString("hex")}`;
  const root = path.join(parentDir, path.basename(project.root), branch);
  await mkdir(path.dirname(root), { recursive: true });
  try {
    await execFileAsync("git", ["-C", project.root, "worktree", "add", "-b", branch, root], { timeout: WORKTREE_TIMEOUT_MS });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim().split("\n").at(-1);
    throw new Error(`Git could not make the worktree${stderr ? `: ${stderr}` : "."}`, { cause: error });
  }
  // As git names it, so that a resume starts in the very path agy was told to trust.
  return (await resolveWorkTree(root)) ?? { root, branch };
}
