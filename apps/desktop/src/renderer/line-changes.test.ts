import { describe, expect, it } from "vitest";
import { lineChanges } from "./line-changes";

const lines = (...items: string[]) => `${items.join("\n")}\n`;

describe("lineChanges", () => {
  it("marks added and rewritten lines, and where lines went away", () => {
    const base = lines("a", "b", "c", "d", "e", "f", "g");
    // b rewritten, x added after c, e removed, g removed at the end.
    const text = lines("a", "B", "c", "x", "d", "f");
    expect(lineChanges(base, text)).toEqual({ changed: [2, 4], removedBefore: [6, 7], hunks: [2, 4, 6, 7] });
  });

  it("marks nothing for the same text, and counts a removed tail at the last line", () => {
    expect(lineChanges(lines("a", "b"), lines("a", "b"))).toEqual({ changed: [], removedBefore: [], hunks: [] });
    expect(lineChanges("a\nb\nc", "a")).toEqual({ changed: [], removedBefore: [2], hunks: [1] });
  });

  it("counts a stretch past the edit limit as rewritten", () => {
    const many = (prefix: string) => Array.from({ length: 1200 }, (_, index) => `${prefix}${index}`);
    const result = lineChanges(lines("top", ...many("old"), "end"), lines("top", ...many("new"), "end"));
    expect(result.changed).toHaveLength(1200);
    expect(result.changed[0]).toBe(2);
    expect(result.removedBefore).toEqual([]);
    expect(result.hunks).toEqual([2]);
  });
});
