import { describe, expect, it } from "vitest";
import { filterFiles } from "./file-filter";

describe("filterFiles", () => {
  const files = ["src/app.tsx", "src/components/AppShell.tsx", "docs/apps.md", "src/renderer/map-app.ts", "src/a/b/p/p.ts", "README.md"];

  it("ranks a name that starts with the text, then a name or path holding it, then its letters in order", () => {
    expect(filterFiles(files, "app")).toEqual(["src/app.tsx", "docs/apps.md", "src/components/AppShell.tsx", "src/renderer/map-app.ts", "src/a/b/p/p.ts"]);
    expect(filterFiles(["src/deep/weekly.ts", "output/w.ts", "weekly.ts", "x/w.ts"], "w", 3, 1))
      .toEqual(["src/deep/weekly.ts", "x/w.ts", "weekly.ts"]);
    expect(filterFiles(["src/old-weekly.ts", "output/weekly.ts"], "weekly", 2, 1))
      .toEqual(["output/weekly.ts", "src/old-weekly.ts"]);
    expect(filterFiles(files, "components/")).toEqual(["src/components/AppShell.tsx"]);
    expect(filterFiles(files, "sapp")).toEqual(["docs/apps.md", "src/app.tsx", "src/a/b/p/p.ts", "src/components/AppShell.tsx", "src/renderer/map-app.ts"]);
  });

  it("ignores case and surrounding space, and finds nothing for an empty filter or letters out of order", () => {
    expect(filterFiles(files, "  readme ")).toEqual(["README.md"]);
    expect(filterFiles(files, "   ")).toEqual([]);
    expect(filterFiles(files, "zq")).toEqual([]);
    expect(filterFiles(files, "a", 2)).toHaveLength(2);
  });
});
