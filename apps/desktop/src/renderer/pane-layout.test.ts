import { describe, expect, it } from "vitest";
import { addPane, dropZone, paneShape, placePane, recoverLayout, reshape, resolveVisitReturn, retainPanes, selectPane, singlePane, togglePin } from "./pane-layout";
import type { SessionTile } from "./session-state";

function running(id: string): SessionTile {
  return { id, title: id, runtimeId: "pty-" + id, workspaceId: id, cwd: "/tmp", source: "manual", stage: "live", runtimeStatus: "live" };
}

describe("window panes", () => {
  const pair = addPane(singlePane("a"), "b")!;
  const trio = addPane(pair, "c")!;
  const four = addPane(trio, "d")!;

  it("keeps the right column in place, swaps on a drop and never allocates a fifth pane", () => {
    expect(trio.ids).toEqual(["a", "b", "c"]);
    expect(four.ids).toEqual(["a", "b", "d", "c"]);
    expect(addPane(four, "e")).toBeNull();
    expect(placePane(four, "b", "d", "center")?.ids).toEqual(["a", "d", "b", "c"]);
    expect(placePane(singlePane("a"), "b", "a", "top")).toMatchObject({ stacked: true, ids: ["b", "a"] });
    expect(retainPanes(four, id => id !== "d")).toEqual({ ...trio, focus: "a" });
  });

  it("splits the pane a session is dropped on and leaves the others on their side", () => {
    expect(placePane(pair, "c", "b", "top")).toEqual({ ...pair, ids: ["a", "c", "b"], focus: "c" });
    const right = placePane(pair, "c", "a", "top")!;
    expect(right).toMatchObject({ ids: ["b", "c", "a"], trio: "right" });
    expect(placePane(right, "d", "b", "bottom")).toEqual({ ...pair, ids: ["c", "b", "a", "d"], focus: "d" });
    expect(placePane({ ...pair, stacked: true }, "c", "b", "left")).toEqual({ ...pair, ids: ["c", "a", "b"], focus: "c" });
    expect(addPane({ ...pair, stacked: true }, "c")).toMatchObject({ ids: ["c", "a", "b"], trio: "right", stacked: false });
    const columns = reshape(trio, "columns");
    expect(placePane(columns, "d", "c", "top")).toMatchObject({ ids: ["a", "d", "b", "c"] });
    expect(placePane(columns, "d", "a", "top")).toMatchObject({ ids: ["d", "b", "a", "c"] });
    expect(placePane(trio, "d", "b", "top")).toBeNull();

    expect(dropZone(pair, "a", .1, .4)).toBe("top");
    expect(dropZone({ ...pair, stacked: true }, "a", .1, .4)).toBe("left");
    expect(dropZone(trio, "a", .5, .9)).toBe("bottom");
    expect(dropZone(trio, "b", .5, .9)).toBe("center");
    expect(dropZone(columns, "b", .5, .9)).toBe("center");
    expect(dropZone(columns, "c", .5, .9)).toBe("bottom");
    expect(dropZone(four, "a", .5, .9)).toBe("center");
  });

  it("rearranges the same panes and closes the gap a removed one leaves", () => {
    const right = reshape({ ...trio, x: .7, maximized: true }, "right");
    expect(right).toEqual({ ...trio, trio: "right" });
    expect(reshape(right, "columns")).toEqual({ ...trio, ids: ["b", "c", "a"], trio: "columns" });
    expect(reshape(reshape(right, "columns"), "right")).toEqual(right);
    expect(reshape(right, "left")).toEqual(trio);
    expect([reshape(pair, "rows"), trio, right, four].map(paneShape)).toEqual(["rows", "left", "right", "grid"]);
    expect(recoverLayout(right, ["a", "b", "c"].map(running))).toEqual(right);

    // Four panes read a, b over d, c.
    expect(retainPanes(four, id => id !== "a")).toMatchObject({ ids: ["d", "b", "c"] });
    expect(retainPanes(four, id => id !== "b")).toMatchObject({ ids: ["c", "a", "d"], trio: "right" });
    expect(retainPanes(right, id => id !== "b")).toEqual({ ...pair, ids: ["c", "a"], focus: "c" });
  });

  it("reuses the next unpinned panel, refuses a targeted overwrite and visits when all are pinned", () => {
    const pinned = togglePin(pair, "b");
    expect(selectPane(pinned, "c")).toMatchObject({ ids: ["c", "b"], focus: "c" });
    expect(placePane(pinned, "c", "b", "center")).toBeNull();
    const both = togglePin(pinned, "a");
    expect(selectPane(both, "c")).toBeNull();
    expect(selectPane(pinned, "c", ["a"])).toBeNull();
    expect(retainPanes({ ...both, y: .65, maximized: true }, id => id === "b")).toEqual(singlePane("b"));
    expect(addPane(pair, "a")).toBeNull();
    expect(selectPane(both, "a")).toMatchObject({ focus: "a", ids: pair.ids });
  });

  it("restores only known sessions including sleeping ones and forgets stale locks", () => {
    const asleep = { ...running("b"), runtimeStatus: "restored" as const };
    const saved = { ...four, ids: ["a", "b", "a", "d"], pinned: ["b", "d"], x: .64 };
    expect(recoverLayout(saved, [running("a"), asleep])).toMatchObject({ ids: ["a", "b"], focus: "a", pinned: ["b"], x: .64 });
    expect(recoverLayout(saved, [])).toBeNull();
    expect(recoverLayout(undefined, [running("a")])).toBeNull();
  });

  it("returns from a visit to the same processes and preserves zoom, proportions and pins", () => {
    const sessions = four.ids.map(running);
    const layout = { ...togglePin(four, "b"), maximized: true, x: .41, y: .6 };
    const origin = { focusedRuntime: "pty-d", layout, runtimes: new Map(sessions.map(s => [s.id, s.runtimeId])) };
    expect(resolveVisitReturn(sessions, origin)).toEqual({ focus: running("d"), layout });
    const failed = sessions.map(s => s.id === "a" ? { ...s, runtimeStatus: "error" as const, exitCode: 137 } : s);
    expect(resolveVisitReturn(failed, origin)?.layout).toEqual(layout);
    const restarted = sessions.map(s => s.id === "d" ? { ...s, runtimeId: "new" } : s);
    expect(resolveVisitReturn(restarted, origin)).toMatchObject({ focus: running("a"), layout: { ids: trio.ids, pinned: ["b"] } });
    expect(resolveVisitReturn([], origin)).toBeNull();
  });
});
