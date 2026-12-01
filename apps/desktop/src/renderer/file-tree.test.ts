import { describe, expect, it } from "vitest";
import { foldersBetween, markFor, parentRowIndex, treeRows } from "./file-tree";

const dir = (name: string) => ({ name, kind: "dir" as const });
const file = (name: string) => ({ name, kind: "file" as const });

describe("file tree", () => {
  it("shows folders first by name, compacts single-folder chains and opens only expanded folders", () => {
    const children = {
      "/p": [file("README.md"), dir("src"), file("b.ts"), dir("apps"), file("A.ts")],
      "/p/apps": [dir("desktop")],
      "/p/apps/desktop": [dir("src")],
      "/p/apps/desktop/src": [file("main.ts"), dir("lib")],
      "/p/src": [file("x.ts")],
    };
    const rows = treeRows("/p/", children, new Set(["/p/apps/desktop/src"]));
    expect(rows.map((row) => [row.label, row.depth, row.expanded])).toEqual([
      ["apps/desktop/src", 0, true],
      ["lib", 1, false],
      ["main.ts", 1, false],
      ["src", 0, false],
      ["A.ts", 0, false],
      ["b.ts", 0, false],
      ["README.md", 0, false],
    ]);
    expect(rows[0]!.path).toBe("/p/apps/desktop/src");
    // A folder whose one child is a file is not compacted.
    expect(treeRows("/p", { "/p": [dir("src")], "/p/src": [file("x.ts")] }, new Set()).map((row) => row.label)).toEqual(["src"]);
  });

  it("marks files from git, and files inside a folder git reported whole", () => {
    const marks = { "src/a.ts": "M", "src/b.ts": "A", "new/": "U", "dist/": "I" } as const;
    expect(markFor("src/a.ts", "file", marks)).toBe("M");
    expect(markFor("src/b.ts", "file", marks)).toBe("A");
    expect(markFor("new/deep/c.ts", "file", marks)).toBe("U");
    expect(markFor("dist", "dir", marks)).toBe("I");
    expect(markFor("src", "dir", marks)).toBeUndefined();
    const rows = treeRows("/p", { "/p": [dir("dist"), dir("src")], "/p/src": [file("a.ts")] }, new Set(["/p/src"]), marks);
    expect(rows.map((row) => [row.label, row.mark])).toEqual([["dist", "I"], ["src", undefined], ["a.ts", "M"]]);
  });

  it("finds the folders to open to reveal a file, and a row's parent", () => {
    expect(foldersBetween("/p", "/p/a/b/c.ts")).toEqual(["/p/a", "/p/a/b"]);
    expect(foldersBetween("/p", "/q/c.ts")).toEqual([]);
    const rows = treeRows("/p", { "/p": [dir("a"), file("z.ts")], "/p/a": [file("b.ts"), file("c.ts")] }, new Set(["/p/a"]));
    expect(parentRowIndex(rows, 2)).toBe(0);
    expect(parentRowIndex(rows, 3)).toBe(3);
  });
});
