import { describe, expect, it } from "vitest";
import { addPane, placePane, recoverLayout, resolveVisitReturn, retainPanes, selectPane, singlePane, togglePin } from "./pane-layout";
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
    expect(placePane(pair, "c", "a", "top")?.ids).toEqual(["b", "c", "a"]);
    expect(placePane(singlePane("a"), "b", "a", "top")).toMatchObject({ stacked: true, ids: ["b", "a"] });
    expect(retainPanes(four, id => id !== "d")).toEqual({ ...trio, focus: "a" });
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
