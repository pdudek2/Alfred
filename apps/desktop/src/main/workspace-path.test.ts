import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PAGE_PATH } from "../shared/workspace-ipc.js";
import { execFileSync } from "node:child_process";
import { isAllowedWorkspacePath, listWorkspaceDir, parseGitStatus, readWorkspaceTextFile, resolveLinkedImage, resolveWorkspacePathForReveal, workspaceFileBase, workspaceFileList, workspaceFileMarks } from "./workspace-path.js";

let temporaryDirectory = "";

beforeEach(async () => {
  temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "alfred-workspace-path-"));
});

afterEach(async () => {
  if (temporaryDirectory) {
    await fs.rm(temporaryDirectory, { force: true, recursive: true });
  }
});

describe("workspace-path", () => {
  it("denies paths when no allowed roots are registered", async () => {
    await expect(isAllowedWorkspacePath("/private/etc", [])).resolves.toBe(false);
    await expect(isAllowedWorkspacePath("/private/etc", undefined)).resolves.toBe(false);
  });

  it("resolves relative activity paths from the session cwd", async () => {
    const filePath = path.join(temporaryDirectory, "src", "app.tsx");
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "export {};\n");

    await expect(
      resolveWorkspacePathForReveal(
        { cwd: temporaryDirectory, path: "src/app.tsx" },
        { allowedRoots: [temporaryDirectory] },
      ),
    ).resolves.toEqual({
      ok: true,
      resolvedPath: filePath,
    });
  });

  it("accepts absolute paths", async () => {
    const filePath = path.join(temporaryDirectory, "Dockerfile");
    await fs.writeFile(filePath, "FROM scratch\n");

    await expect(
      resolveWorkspacePathForReveal(
        { cwd: "/tmp/elsewhere", path: filePath },
        { allowedRoots: [temporaryDirectory] },
      ),
    ).resolves.toEqual({
      ok: true,
      resolvedPath: filePath,
    });
  });

  it("rejects paths outside allowed workspace roots", async () => {
    const allowedRoot = path.join(temporaryDirectory, "workspace");
    const outsideFile = path.join(temporaryDirectory, "outside.txt");
    await fs.mkdir(allowedRoot);
    await fs.writeFile(outsideFile, "secret\n");

    await expect(
      resolveWorkspacePathForReveal({ cwd: allowedRoot, path: outsideFile }, { allowedRoots: [allowedRoot] }),
    ).resolves.toEqual({
      ok: false,
      error: "Path is outside registered projects.",
      resolvedPath: outsideFile,
    });
  });

  it("rejects symlinked paths that resolve outside allowed workspace roots", async () => {
    const allowedRoot = path.join(temporaryDirectory, "workspace");
    const outsideRoot = path.join(temporaryDirectory, "outside");
    const outsideFile = path.join(outsideRoot, "secret.txt");
    const symlinkPath = path.join(allowedRoot, "linked-outside");
    await fs.mkdir(allowedRoot);
    await fs.mkdir(outsideRoot);
    await fs.writeFile(outsideFile, "secret\n");
    await fs.symlink(outsideRoot, symlinkPath, "dir");

    await expect(
      resolveWorkspacePathForReveal(
        { cwd: allowedRoot, path: "linked-outside/secret.txt" },
        { allowedRoots: [allowedRoot] },
      ),
    ).resolves.toEqual({
      ok: false,
      error: "Path is outside registered projects.",
      resolvedPath: path.join(symlinkPath, "secret.txt"),
    });
  });

  it("rejects directory aliases that escape an allowed root, including Windows junctions", async () => {
    const allowedRoot = path.join(temporaryDirectory, "junction-workspace");
    const outsideRoot = path.join(temporaryDirectory, "junction-outside");
    const outsideFile = path.join(outsideRoot, "secret.txt");
    const aliasPath = path.join(allowedRoot, "outside-alias");
    await fs.mkdir(allowedRoot);
    await fs.mkdir(outsideRoot);
    await fs.writeFile(outsideFile, "secret\n");
    await fs.symlink(
      outsideRoot,
      aliasPath,
      process.platform === "win32" ? "junction" : "dir",
    );

    await expect(
      resolveWorkspacePathForReveal(
        { cwd: allowedRoot, path: "outside-alias/secret.txt" },
        { allowedRoots: [allowedRoot] },
      ),
    ).resolves.toEqual({
      ok: false,
      error: "Path is outside registered projects.",
      resolvedPath: path.join(aliasPath, "secret.txt"),
    });
  });

  it("allows only canonical children of registered roots", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "alfred-root-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "alfred-outside-"));
    await fs.symlink(outside, path.join(root, "escape"));

    try {
      await expect(isAllowedWorkspacePath(path.join(root, "escape", "secret.txt"), [root])).resolves.toBe(false);
    } finally {
      await fs.rm(root, { force: true, recursive: true });
      await fs.rm(outside, { force: true, recursive: true });
    }
  });

  it("returns a resolved path for missing files without opening them", async () => {
    const missingPath = path.join(temporaryDirectory, "missing.ts");

    await expect(
      resolveWorkspacePathForReveal(
        { cwd: temporaryDirectory, path: "missing.ts" },
        { allowedRoots: [temporaryDirectory] },
      ),
    ).resolves.toEqual({
      ok: false,
      error: "Path does not exist.",
      resolvedPath: missingPath,
    });
  });

  it("rejects empty paths", async () => {
    await expect(resolveWorkspacePathForReveal({ cwd: temporaryDirectory, path: "  " })).resolves.toEqual({
      ok: false,
      error: "No path to reveal.",
    });
  });

  it("rejects malformed IPC payloads without throwing", async () => {
    await expect(resolveWorkspacePathForReveal(null)).resolves.toEqual({
      ok: false,
      error: "Invalid reveal request.",
    });
    await expect(resolveWorkspacePathForReveal({ cwd: temporaryDirectory })).resolves.toEqual({
      ok: false,
      error: "Invalid reveal path.",
    });
    await expect(resolveWorkspacePathForReveal({ cwd: 42, path: "app.tsx" })).resolves.toEqual({
      ok: false,
      error: "Invalid reveal cwd.",
    });
  });

  it("resolves only existing files of the accepted kind a terminal or an agent names", async () => {
    const image = path.join(temporaryDirectory, "out", "Screenshot 11.52.png");
    const notes = path.join(temporaryDirectory, "notes.txt");
    const folder = path.join(temporaryDirectory, "looks-like.png");
    await fs.mkdir(path.dirname(image), { recursive: true });
    await fs.writeFile(image, "png");
    await fs.writeFile(notes, "text");
    await fs.mkdir(folder);

    await expect(resolveLinkedImage({ path: image })).resolves.toEqual({ ok: true, resolvedPath: image });
    // An agent prints paths relative to the session's folder.
    await expect(resolveLinkedImage({ path: "out/Screenshot 11.52.png", cwd: temporaryDirectory })).resolves.toEqual({
      ok: true,
      resolvedPath: image,
    });
    await expect(resolveLinkedImage({ path: "out/Screenshot 11.52.png" })).resolves.toEqual({ ok: false, error: "Invalid image path." });
    await expect(resolveLinkedImage({ path: image, cwd: "relative" })).resolves.toEqual({ ok: true, resolvedPath: image });
    await expect(resolveLinkedImage({ path: "out/Screenshot 11.52.png", cwd: "relative" })).resolves.toEqual({
      ok: false,
      error: "Invalid image path.",
    });
    // Pages are for the page panel only: the hover preview and its thumbnail take images.
    const chart = path.join(temporaryDirectory, "out", "chart.html");
    await fs.writeFile(chart, "<html></html>");
    const pages = { accept: PAGE_PATH, maxBytes: 20 };
    await expect(resolveLinkedImage({ path: "out/chart.html", cwd: temporaryDirectory })).resolves.toEqual({ ok: false, error: "Invalid image path." });
    await expect(resolveLinkedImage({ path: "out/chart.html", cwd: temporaryDirectory }, pages)).resolves.toEqual({ ok: true, resolvedPath: chart });
    await expect(resolveLinkedImage({ path: image }, pages)).resolves.toEqual({ ok: false, error: "Invalid image path." });
    await fs.symlink(image, path.join(temporaryDirectory, "shot.html"));
    await expect(resolveLinkedImage({ path: path.join(temporaryDirectory, "shot.html") }, pages)).resolves.toEqual({ ok: false, error: "Invalid image path." });
    await fs.writeFile(path.join(temporaryDirectory, "big.html"), "<p>".repeat(10));
    await expect(resolveLinkedImage({ path: path.join(temporaryDirectory, "big.html") }, pages)).resolves.toEqual({ ok: false, error: "File is too large." });
    await fs.symlink(notes, path.join(temporaryDirectory, "notes.html"));
    await expect(resolveLinkedImage({ path: path.join(temporaryDirectory, "notes.html") }, pages)).resolves.toEqual({ ok: false, error: "Invalid image path." });
    await expect(resolveLinkedImage({ path: notes })).resolves.toEqual({ ok: false, error: "Invalid image path." });
    await expect(resolveLinkedImage({ path: folder })).resolves.toEqual({ ok: false, error: "Not a file." });
    await expect(resolveLinkedImage({ path: path.join(temporaryDirectory, "gone.png") })).resolves.toEqual({
      ok: false,
      error: "File does not exist.",
    });
    await expect(resolveLinkedImage(null)).resolves.toEqual({ ok: false, error: "Invalid image path." });
  });
  it("reads text files for the code view only inside registered roots, under the cap and not binary", async () => {
    const root = path.join(temporaryDirectory, "project");
    const outside = path.join(temporaryDirectory, "outside");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.mkdir(outside);
    const source = path.join(root, "src", "app.ts");
    await fs.writeFile(source, "export const app = 1;\n");
    await fs.writeFile(path.join(outside, "secret.ts"), "secret");
    await fs.symlink(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    await fs.writeFile(path.join(root, "big.ts"), "x".repeat(31));
    await fs.writeFile(path.join(root, "logo.bin"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    const read = (request: unknown) => readWorkspaceTextFile(request, { allowedRoots: [root], maxBytes: 30 });

    await expect(read({ path: source })).resolves.toMatchObject({ ok: true, text: "export const app = 1;\n" });
    // An agent names files relative to the session's folder.
    await expect(read({ path: "src/app.ts", cwd: root })).resolves.toMatchObject({ ok: true, text: "export const app = 1;\n" });
    await expect(read({ path: "src/app.ts" })).resolves.toEqual({ ok: false, error: "Invalid file path." });
    await expect(read({ path: path.join(outside, "secret.ts") })).resolves.toEqual({ ok: false, error: "File is outside registered projects." });
    await expect(read({ path: "linked/secret.ts", cwd: root })).resolves.toEqual({ ok: false, error: "File is outside registered projects." });
    await expect(read({ path: path.join(root, "big.ts") })).resolves.toEqual({ ok: false, error: "File is too large to show." });
    await expect(read({ path: path.join(root, "logo.bin") })).resolves.toEqual({ ok: false, error: "Binary file." });
    await expect(read({ path: path.join(root, "src") })).resolves.toEqual({ ok: false, error: "Not a file." });
    await expect(read({ path: path.join(root, "gone.ts") })).resolves.toEqual({ ok: false, error: "File does not exist." });
    await expect(readWorkspaceTextFile({ path: source }, { allowedRoots: [] })).resolves.toEqual({ ok: false, error: "File is outside registered projects." });
    await expect(read(null)).resolves.toEqual({ ok: false, error: "Invalid file path." });
  });

  it("lists a project folder for the file tree: folders first, .git hidden, symlinks as leaves, capped, inside roots only", async () => {
    const root = path.join(temporaryDirectory, "project");
    const outside = path.join(temporaryDirectory, "outside");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    for (const name of [".git", ".turbo", ".pnpm-store", ".venv", "node_modules"]) await fs.mkdir(path.join(root, name));
    await fs.mkdir(outside);
    await fs.writeFile(path.join(root, "README.md"), "");
    await fs.writeFile(path.join(root, "app.ts"), "");
    await fs.writeFile(path.join(root, ".env"), "");
    await fs.symlink(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    const list = (request: unknown, maxEntries?: number) => listWorkspaceDir(request, { allowedRoots: [root], ...(maxEntries ? { maxEntries } : {}) });

    await expect(list({ path: root })).resolves.toEqual({
      ok: true,
      truncated: false,
      entries: [
        { name: "src", kind: "dir" },
        { name: ".env", kind: "file" },
        { name: "app.ts", kind: "file" },
        { name: "linked", kind: "file" },
        { name: "README.md", kind: "file" },
      ],
    });
    const all = await list({ path: root, showTechnical: true });
    expect(all.ok && all.entries.map(entry => entry.name)).toEqual(expect.arrayContaining([".git", ".turbo", ".pnpm-store", ".venv", "node_modules"]));
    await expect(list({ path: "src", cwd: root })).resolves.toEqual({ ok: true, truncated: false, entries: [] });
    await expect(list({ path: root }, 2)).resolves.toMatchObject({ ok: true, truncated: true, entries: [{ name: "src" }, { name: ".env" }] });
    await expect(list({ path: "linked", cwd: root })).resolves.toEqual({ ok: false, error: "Folder is outside registered projects." });
    await expect(list({ path: outside })).resolves.toEqual({ ok: false, error: "Folder is outside registered projects." });
    await expect(list({ path: path.join(root, "app.ts") })).resolves.toEqual({ ok: false, error: "Not a folder." });
    await expect(list({ path: "src" })).resolves.toEqual({ ok: false, error: "Invalid folder path." });
    await expect(listWorkspaceDir({ path: root }, { allowedRoots: [] })).resolves.toEqual({ ok: false, error: "Folder is outside registered projects." });
  });

  it("reads git's marks for the files under a folder, relative to it", async () => {
    const root = path.join(temporaryDirectory, "repo");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
    git("init", "-q");
    await fs.writeFile(path.join(root, ".gitignore"), "dist/\n");
    await fs.writeFile(path.join(root, "src", "kept.ts"), "a\n");
    await fs.writeFile(path.join(root, "src", "changed.ts"), "a\n");
    git("add", ".");
    git("commit", "-q", "-m", "start");
    await fs.writeFile(path.join(root, "src", "changed.ts"), "b\n");
    await fs.writeFile(path.join(root, "src", "added.ts"), "c\n");
    git("add", "src/added.ts");
    await fs.writeFile(path.join(root, "src", "new.ts"), "d\n");
    await fs.mkdir(path.join(root, "dist"));
    await fs.writeFile(path.join(root, "dist", "out.js"), "");

    await expect(workspaceFileMarks({ path: root }, { allowedRoots: [root] })).resolves.toEqual({
      ok: true,
      marks: { "src/changed.ts": "M", "src/added.ts": "A", "src/new.ts": "U", "dist/": "I" },
    });
    await expect(workspaceFileMarks({ path: "src", cwd: root }, { allowedRoots: [root] })).resolves.toEqual({
      ok: true,
      marks: { "changed.ts": "M", "added.ts": "A", "new.ts": "U" },
    });
    await expect(workspaceFileMarks({ path: temporaryDirectory }, { allowedRoots: [temporaryDirectory] })).resolves.toEqual({ ok: true, marks: {} });
    await expect(workspaceFileMarks({ path: root }, { allowedRoots: [] })).resolves.toEqual({ ok: false, error: "Folder is outside registered projects." });
  });

  it("filters only known technical folders, including in repositories with ignored working files", async () => {
    const root = path.join(temporaryDirectory, "repo");
    await fs.mkdir(path.join(root, "src", "deep"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
    git("init", "-q");
    await fs.writeFile(path.join(root, ".gitignore"), "dist/\n");
    await fs.writeFile(path.join(root, "src", "kept.ts"), "a\n");
    git("add", ".");
    git("commit", "-q", "-m", "start");
    // A submodule is a folder in the project, not a file to open.
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/lib`);
    await fs.mkdir(path.join(root, "vendor", "lib"), { recursive: true });
    await fs.writeFile(path.join(root, "src", "deep", "new.ts"), "b\n");
    await fs.mkdir(path.join(root, "dist"));
    await fs.writeFile(path.join(root, "dist", "out.js"), "");

    await fs.writeFile(path.join(root, ".gitignore"), "dist/\ndocs/\noutput/\n.env\n");
    await fs.writeFile(path.join(root, ".env"), "");
    for (const dir of ["docs", "output", "src/node_modules", ".turbo", ".pnpm-store", ".venv"]) {
      await fs.mkdir(path.join(root, dir));
      await fs.writeFile(path.join(root, dir, "notes.txt"), "");
    }
    const all = await workspaceFileList({ path: root, showTechnical: true }, { allowedRoots: [root] });
    expect(all.ok && all.files).toEqual(expect.arrayContaining([".git/config", ".turbo/notes.txt", ".pnpm-store/notes.txt", ".venv/notes.txt", "src/node_modules/notes.txt"]));
    await expect(workspaceFileList({ path: root }, { allowedRoots: [root] })).resolves.toEqual({
      ok: true, priorityCount: 3, truncated: false,
      files: [".gitignore", "src/deep/new.ts", "src/kept.ts", ".env", "dist/out.js", "docs/notes.txt", "output/notes.txt"],
    });
    await expect(workspaceFileList({ path: "src", cwd: root }, { allowedRoots: [root] })).resolves.toEqual({
      ok: true, files: ["deep/new.ts", "kept.ts"], truncated: false,
    });
    const plain = path.join(temporaryDirectory, "plain");
    await fs.mkdir(path.join(plain, "node_modules", "x"), { recursive: true });
    await fs.mkdir(path.join(plain, "a"));
    await fs.writeFile(path.join(plain, "node_modules", "x", "index.js"), "");
    await fs.writeFile(path.join(plain, "a", "b.md"), "");
    await fs.writeFile(path.join(plain, "c.txt"), "");
    await expect(workspaceFileList({ path: plain }, { allowedRoots: [plain] })).resolves.toEqual({ ok: true, files: ["a/b.md", "c.txt"], truncated: false });
    await expect(workspaceFileList({ path: root }, { allowedRoots: [] })).resolves.toEqual({ ok: false, error: "Folder is outside registered projects." });
  });

  it("reserves picker space for tracked and new files even when ignored output exceeds the limit", async () => {
    const root = path.join(temporaryDirectory, "large");
    await fs.mkdir(path.join(root, "src", "deep"), { recursive: true });
    await fs.mkdir(path.join(root, "output"));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args]);
    git("init", "-q");
    await fs.writeFile(path.join(root, ".gitignore"), "output/\n.env\n");
    await fs.writeFile(path.join(root, ".env"), "");
    await fs.writeFile(path.join(root, "src", "deep", "new.ts"), "");
    await fs.writeFile(path.join(root, "vitest.config.ts"), "");
    await fs.writeFile(path.join(root, "src", "deep", "config.ts"), "");
    await fs.writeFile(path.join(root, "removed.ts"), "");
    git("add", ".gitignore", "vitest.config.ts", "src/deep/config.ts", "removed.ts");
    await fs.unlink(path.join(root, "removed.ts"));
    for (let i = 0; i < 10; i++) await fs.writeFile(path.join(root, "output", i + ".html"), "");
    const preferred = [".gitignore", "src/deep/config.ts", "src/deep/new.ts", "vitest.config.ts"];
    const capped = await workspaceFileList({ path: root }, { allowedRoots: [root], maxFiles: 5 });
    expect(capped.ok && capped.files).toEqual([...preferred, ".env"]);
    expect(capped).toMatchObject({ priorityCount: 4, truncated: true });
    const tight = await workspaceFileList({ path: root }, { allowedRoots: [root], maxFiles: 2 });
    expect(tight.ok && tight.files).toEqual(preferred);
  });

  it("reads a file as it was in the commit checked out when a session started", async () => {
    const root = path.join(temporaryDirectory, "repo");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    const git = (date: string, ...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
    });
    git("2026-01-01T10:00:00Z", "init", "-q");
    await fs.writeFile(path.join(root, "src", "app.ts"), "one\n");
    git("2026-01-01T10:00:00Z", "add", ".");
    git("2026-01-01T10:00:00Z", "commit", "-q", "-m", "start");
    const since = Date.parse("2026-01-02T10:00:00Z");
    // The agent commits and keeps editing; the marks still count from the session's start.
    await fs.writeFile(path.join(root, "src", "app.ts"), "two\n");
    await fs.writeFile(path.join(root, "src", "new.ts"), "new\n");
    git("2026-01-03T10:00:00Z", "add", ".");
    git("2026-01-03T10:00:00Z", "commit", "-q", "-m", "agent");
    await fs.writeFile(path.join(root, "src", "app.ts"), "three\n");

    await expect(workspaceFileBase({ path: "src/app.ts", cwd: root, since }, { allowedRoots: [root] })).resolves.toEqual({ ok: true, text: "one\n" });
    await expect(workspaceFileBase({ path: path.join(root, "src", "app.ts"), since: Date.parse("2026-01-04T10:00:00Z") }, { allowedRoots: [root] }))
      .resolves.toEqual({ ok: true, text: "two\n" });
    await expect(workspaceFileBase({ path: path.join(root, "src", "new.ts"), since }, { allowedRoots: [root] })).resolves.toEqual({ ok: true, text: null });
    await expect(workspaceFileBase({ path: path.join(root, "src", "app.ts"), since }, { allowedRoots: [] }))
      .resolves.toEqual({ ok: false, error: "File is outside registered projects." });
    await expect(workspaceFileBase({ path: path.join(root, "src", "app.ts") }, { allowedRoots: [root] })).resolves.toEqual({ ok: false, error: "Invalid time." });
    const plain = path.join(temporaryDirectory, "plain");
    await fs.mkdir(plain);
    await fs.writeFile(path.join(plain, "a.ts"), "a\n");
    await expect(workspaceFileBase({ path: path.join(plain, "a.ts"), since }, { allowedRoots: [plain] })).resolves.toEqual({ ok: true, text: null });
  });

  it("runs git only at the registered root, with repository commands off", async () => {
    const root = path.join(temporaryDirectory, "repo");
    const nested = path.join(root, "vendor", "lib");
    const marker = path.join(temporaryDirectory, "ran");
    await fs.mkdir(nested, { recursive: true });
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
    git(root, "init", "-q");
    await fs.writeFile(path.join(root, "a.ts"), "a\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "start");
    await fs.writeFile(path.join(root, "a.ts"), "b\n");
    git(nested, "init", "-q");
    // Both repositories name a command for git to run on status; neither may run.
    const command = `touch '${marker.split(path.sep).join("/")}'`;
    git(nested, "config", "core.fsmonitor", command);
    git(root, "config", "core.fsmonitor", command);

    await expect(workspaceFileMarks({ path: nested }, { allowedRoots: [root] })).resolves.toEqual({ ok: true, marks: {} });
    await expect(workspaceFileMarks({ path: root }, { allowedRoots: [root] })).resolves.toEqual({
      ok: true,
      marks: { "a.ts": "M", "vendor/": "U" },
    });
    await expect(fs.access(marker)).rejects.toThrow();
    // A registered folder that is only part of a repository has no marks.
    await expect(workspaceFileMarks({ path: path.join(root, "vendor") }, { allowedRoots: [path.join(root, "vendor")] })).resolves.toEqual({ ok: true, marks: {} });
  });

  it("parses git status records, skipping a rename's old path", () => {
    expect(parseGitStatus(" M a.ts\0A  b.ts\0R  c.ts\0old.ts\0?? d/\0!! dist/\0AM e.ts\0 D f.ts\0")).toEqual({
      "a.ts": "M",
      "b.ts": "A",
      "c.ts": "M",
      "d/": "U",
      "dist/": "I",
      "e.ts": "A",
      "f.ts": "M",
    });
  });
});
