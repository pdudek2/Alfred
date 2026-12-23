import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileOperation } from "../shared/workspace-ipc.js";
import { editorArgs, importWorkspaceFiles, manageWorkspaceFile } from "./workspace-files.js";

describe("workspace files", () => {
  let base: string;
  let root: string;
  const trash = vi.fn(async (_file: string) => {});
  const run = (request: FileOperation) => manageWorkspaceFile(request, [root, path.join(root, "trees", "one")], trash);

  beforeEach(async () => {
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "alfred-files-")));
    root = path.join(base, "project");
    await fs.mkdir(root);
    trash.mockReset();
  });
  afterEach(async () => fs.rm(base, { recursive: true, force: true }));

  it("targets a text editor even for executable names and only offers folders to VS Code", () => {
    for (const name of ["run.command", "install me.sh", "Tool.app"]) {
      const file = path.join(root, name);
      expect(editorArgs(file, false, true)).toEqual(["-b", "com.microsoft.VSCode", file]);
      expect(editorArgs(file, false, false)).toEqual(["-t", file]);
    }
    const bundle = path.join(root, "Tool.app");
    expect(editorArgs(bundle, true, true)).toEqual(["-b", "com.microsoft.VSCode", bundle]);
    expect(editorArgs(bundle, true, false)).toBeNull();
  });

  it("creates and renames files and folders without replacing a concurrent winner", async () => {
    const docs = path.join(root, "docs");
    const file = path.join(docs, "a.txt");
    expect(await run({ action: "new-folder", path: root, name: "docs" })).toEqual({ ok: true, path: docs });
    expect(await run({ action: "new-file", path: docs, name: "a.txt" })).toEqual({ ok: true, path: file });
    expect(await fs.readFile(file, "utf8")).toBe("");
    await fs.writeFile(file, "original");
    const other = path.join(docs, "b.txt");
    await fs.writeFile(other, "second");
    expect((await run({ action: "new-file", path: docs, name: "a.txt" })).ok).toBe(false);
    expect((await run({ action: "rename", path: other, name: "a.txt" })).ok).toBe(false);
    expect(await fs.readFile(file, "utf8")).toBe("original");
    const race = await Promise.all([file, other].map(source => run({ action: "rename", path: source, name: "final.txt" })));
    expect(race.filter(result => result.ok)).toHaveLength(1);
    expect((await fs.readdir(docs)).length).toBe(2);
    await fs.mkdir(path.join(root, "taken"));
    expect((await run({ action: "rename", path: docs, name: "taken" })).ok).toBe(false);
    expect((await run({ action: "rename", path: docs, name: "papers" })).ok).toBe(true);
    expect(await fs.readdir(path.join(root, "papers"))).toContain("final.txt");
  });

  it.each(["file", "folder"])("changes only the case of a %s name and keeps its contents", async kind => {
    const name = kind === "file" ? "readme.md" : "docs";
    const original = path.join(root, name);
    const renamed = path.join(root, name.toUpperCase());
    const content = (entry: string) => kind === "file" ? entry : path.join(entry, "note.txt");
    if (kind === "folder") await fs.mkdir(original);
    await fs.writeFile(content(original), "keep");
    expect(await run({ action: "rename", path: original, name: name.toUpperCase() })).toEqual({ ok: true, path: renamed });
    expect(await fs.readdir(root)).toEqual([name.toUpperCase()]);
    expect(await fs.readFile(content(renamed), "utf8")).toBe("keep");
  });

  it("keeps a replacement saved by another process during a file rename", async () => {
    const source = path.join(root, "first.txt");
    const saved = path.join(root, "saved.txt");
    const target = path.join(root, "next.txt");
    await fs.writeFile(source, "original");
    await fs.writeFile(saved, "new version");
    const link = fs.link;
    const concurrentSave = vi.spyOn(fs, "link").mockImplementationOnce(async (from, to) => {
      await link(from, to);
      await fs.rename(saved, source);
    });
    try {
      const result = await run({ action: "rename", path: source, name: "next.txt" });
      expect(await fs.readFile(source, "utf8")).toBe("new version");
      expect(await fs.readFile(target, "utf8")).toBe("original");
      expect(result.ok).toBe(false);
    } finally {
      concurrentSave.mockRestore();
    }
  });

  it("protects projects, worktrees, Git metadata and both ends of a link", async () => {
    const worktree = path.join(root, "trees", "one");
    await fs.mkdir(worktree, { recursive: true });
    const git = path.join(root, ".git");
    await fs.mkdir(git);
    await fs.writeFile(path.join(git, "config"), "safe");
    const link = path.join(root, "outside");
    await fs.symlink(base, link);
    for (const target of [root, worktree, path.dirname(worktree), git, path.join(git, "config"), link, root + "/..", base]) {
      expect((await run({ action: "trash", path: target })).ok).toBe(false);
      expect((await run({ action: "rename", path: target, name: "gone" })).ok).toBe(false);
    }
    for (const name of ["..", ".Git", "x/y", "../escape", "/escape", ""]) {
      expect((await run({ action: "new-file", path: root, name })).ok).toBe(false);
    }
    expect((await run({ action: "new-file", path: link, name: "escape" })).ok).toBe(false);
    expect((await run({ action: "editor", path: link })).ok).toBe(false);
    expect(await fs.readdir(base)).toEqual(["project"]);
    expect(trash).not.toHaveBeenCalled();
  });

  it("imports local copies as a set without touching originals, links or occupied names", async () => {
    const first = path.join(base, "draft.md");
    const second = path.join(base, "sample.bin");
    const target = path.join(root, "sample.bin");
    const link = path.join(root, "link");
    const importTo = (folder: string) => importWorkspaceFiles(folder, [first, second], [root]);
    await fs.writeFile(first, "from outside");
    await fs.writeFile(second, Buffer.from([0, 1, 2, 255]));
    await fs.writeFile(target, "keep");
    expect((await importTo(root)).ok).toBe(false);
    expect(await fs.readdir(root)).toEqual(["sample.bin"]);
    expect(await fs.readFile(target, "utf8")).toBe("keep");
    await fs.symlink(base, link);
    expect((await importTo(link)).ok).toBe(false);
    const docs = path.join(root, "docs");
    await fs.mkdir(docs);
    await fs.symlink(first, path.join(base, "alias"));
    expect((await importWorkspaceFiles(docs, [path.join(base, "alias")], [root])).ok).toBe(false);
    expect((await importTo(docs)).ok).toBe(true);
    expect(await fs.readFile(path.join(docs, "sample.bin"))).toEqual(await fs.readFile(second));
    await fs.writeFile(path.join(docs, "draft.md"), "edited copy");
    expect(await fs.readFile(first, "utf8")).toBe("from outside");
  });

  it("leaves the file in place when the system trash is unavailable", async () => {
    const file = path.join(root, "keep.md");
    await fs.writeFile(file, "keep");
    trash.mockRejectedValueOnce(new Error("Trash unavailable"));
    expect(await run({ action: "trash", path: file })).toEqual({ ok: false, error: "Trash unavailable" });
    expect(await fs.readFile(file, "utf8")).toBe("keep");
  });
});
