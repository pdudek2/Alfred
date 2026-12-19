import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { conversationFromOpenFiles, createGeminiWorkTree } from "./gemini-sessions.js";

const CONVERSATION = "affd4071-9160-4a90-9ab2-daf87e2fbe01";
const folders: string[] = [];

async function temporaryFolder(): Promise<string> {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "alfred-gemini-")));
  folders.push(folder);
  return folder;
}

afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("conversationFromOpenFiles", () => {
  const home = "n/Users/me/.gemini/antigravity-cli";

  it("reads the conversation from the lock agy holds, and not from another conversation's database", () => {
    expect(conversationFromOpenFiles([
      "p4242",
      "fcwd",
      "n/Users/me/project",
      "f12",
      `${home}/conversations/d74f6d3e-d7d2-4966-a506-9de5ef11e628.db`,
      "f13",
      `${home}/presence/${CONVERSATION}.lock`,
      "",
    ].join("\n"))).toBe(CONVERSATION);
  });

  it("names none when agy holds no lock or more than one", () => {
    expect(conversationFromOpenFiles("p4242\nfcwd\nn/Users/me/project\n")).toBeUndefined();
    expect(conversationFromOpenFiles(
      `${home}/presence/${CONVERSATION}.lock\n${home}/presence/d74f6d3e-d7d2-4966-a506-9de5ef11e628.lock\n`,
    )).toBeUndefined();
  });
});

describe("createGeminiWorkTree", () => {
  it("checks the project's HEAD out on a branch of its own, outside the project", async () => {
    const project = path.join(await temporaryFolder(), "project");
    const worktrees = path.join(await temporaryFolder(), "worktrees");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main", project);
    await writeFile(path.join(project, "a.txt"), "a\n");
    git("-C", project, "add", ".");
    git("-C", project, "commit", "-qm", "first");

    const first = await createGeminiWorkTree(project, worktrees);
    const second = await createGeminiWorkTree(project, worktrees);

    expect(first.root).toBe(path.join(worktrees, "project", first.branch!));
    expect(second.root).not.toBe(first.root);
    expect(git("-C", first.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe(first.branch);
    expect(git("-C", first.root, "rev-parse", "HEAD")).toBe(git("-C", project, "rev-parse", "HEAD"));
    expect(git("-C", project, "status", "--porcelain")).toBe("");
  });

  it("says why when there is nothing to branch from", async () => {
    const folder = await temporaryFolder();
    await expect(createGeminiWorkTree(folder, folder)).rejects.toThrow("git repository");
    const empty = path.join(folder, "empty");
    execFileSync("git", ["init", "-q", empty]);
    await expect(createGeminiWorkTree(empty, path.join(folder, "worktrees"))).rejects.toThrow(/Git could not make the worktree|git repository/);
  });
});
