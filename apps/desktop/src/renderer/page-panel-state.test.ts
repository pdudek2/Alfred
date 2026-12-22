import { describe, expect, it } from "vitest";
import { agentPages, closeTab, hidePanel, movePanelTab, openTab, pagePanelView, panelKey, showPanel, tabKey, updatePanelPaths, type PagePanelState, type PanelTab } from "./page-panel-state";

const file = (path: string, additions = 1) => ({ path, additions, deletions: 0 });
const page = (path: string): PanelTab => ({ view: "page", path, cwd: "/r" });
const shown = (files: Parameters<typeof pagePanelView>[0], state: PagePanelState | undefined) => pagePanelView(files, "/r", state).active?.path ?? null;

describe("page panel", () => {
  it("isolates tabs by session and worktree even when the repo and relative file names match", () => {
    const root = { workspaceId: "A", id: "agent-1", cwd: "/repo" };
    const a = { ...root, workTree: { root: "/trees/a" } };
    const b = { ...root, workTree: { root: "/trees/b" } };
    const csv: PanelTab = { path: "data.csv", cwd: "/trees/a", view: "code", csv: { raw: false, selected: 1 } };
    const panels = { [panelKey(a)]: openTab(undefined, [], csv) };
    for (const other of [root, b, { ...a, id: "agent-2" }, { ...a, workspaceId: "B" }]) {
      expect(panels[panelKey(other)]).toBeUndefined();
    }
    const reopened = openTab(panels[panelKey(a)], [], { view: "code", path: "data.csv", cwd: "/trees/a" });
    expect(pagePanelView([], "/trees/a", reopened).active).toEqual(csv);
  });

  it("keeps the chosen order across pages, file selection, renames and closing the active tab", () => {
    const files = [file("one.html"), file("two.html")];
    const csv: PanelTab = { path: "data.csv", cwd: "/r", view: "code" };
    const state = openTab(undefined, files, csv);
    const order = movePanelTab(pagePanelView(files, "/r", state).tabs, tabKey(csv), tabKey(page("one.html")));
    const selected = openTab({ ...state, order }, files, page("one.html"));
    const renamed = updatePanelPaths(selected, files, "/r", "/r/data.csv", "/r/stats.csv");
    const view = pagePanelView(files, "/r", showPanel(hidePanel(renamed)));
    expect(view.tabs.map(tab => tab.path)).toEqual(["/r/stats.csv", "one.html", "two.html"]);
    expect(view.active).toEqual(page("one.html"));
    expect(shown(files, closeTab(renamed, files, "/r", page("one.html")))).toBe("two.html");
  });

  it("keeps a renamed folder's tabs, retires old page paths and closes only removed files", () => {
    const files = [file("docs/view.html")];
    const open = (path: string): PanelTab => ({ path, cwd: "/r", view: "code" });
    const first = openTab(undefined, files, open("docs-old/keep.ts"));
    const state = openTab(first, files, open("docs/name.ts"));
    const renamed = updatePanelPaths(state, files, "/r", "/r/docs", "/r/drafts");
    expect(shown(files, renamed)).toBe("/r/drafts/name.ts");
    expect(pagePanelView(files, "/r", renamed).tabs.map(tab => tab.path)).toEqual([
      "/r/drafts/view.html", "docs-old/keep.ts", "/r/drafts/name.ts",
    ]);
    const removed = updatePanelPaths(renamed, files, "/r", "/r/drafts", null);
    expect(pagePanelView(files, "/r", removed).tabs).toEqual([open("docs-old/keep.ts")]);
    expect(shown(files, removed)).toBe("docs-old/keep.ts");
  });

  it("opens with the agent's first page and follows the page edited last", () => {
    expect(shown([file("/r/app.ts")], undefined)).toBeNull();
    expect(shown(undefined, undefined)).toBeNull();
    expect(shown([file("/r/app.ts"), file("/r/a.html")], undefined)).toBe("/r/a.html");
    // Changed files lists the file edited last at the end; tabs sort by name.
    expect(shown([file("/r/b.svg"), file("/r/a.html")], undefined)).toBe("/r/a.html");
    expect(pagePanelView([file("/r/b.svg"), file("/r/a.html")], "/r", undefined).tabs.map((tab) => tab.path)).toEqual(["/r/a.html", "/r/b.svg"]);
  });

  it("holds a picked page until the agent edits a page again", () => {
    const files = [file("/r/a.html"), file("/r/b.html")];
    const picked = openTab(undefined, files, page("/r/a.html"));
    expect(shown(files, picked)).toBe("/r/a.html");
    expect(shown([...files, file("/r/notes.ts")], picked)).toBe("/r/a.html");
    // The agent edits b.html again: same page last, new counts.
    expect(shown([file("/r/a.html"), file("/r/b.html", 2)], picked)).toBe("/r/b.html");
  });

  it("keeps an opened image or code showing when the agent edits a page", () => {
    const files = [file("/r/a.html"), file("/r/src/app.ts")];
    const shot = { view: "file" as const, path: "out/shot.png", cwd: "/r" };
    const code = { view: "code" as const, path: "src/app.ts", cwd: "/r" };
    let state = openTab(undefined, files, shot);
    state = openTab(state, files, code);
    expect(pagePanelView(files, "/r", state).active).toEqual(code);
    expect(pagePanelView([file("/r/a.html", 2)], "/r", state).active).toEqual(code);
    expect(pagePanelView(files, "/r", state).tabs).toEqual([page("/r/a.html"), shot, code]);
    expect(openTab(state, files, shot).opened).toEqual([shot, code]);
    expect(openTab(state, files, { view: "code", path: "/r/src/app.ts", cwd: "/r" }).opened).toEqual([shot, { view: "code", path: "/r/src/app.ts", cwd: "/r" }]);
    // A page can be open as a page and as code.
    expect(tabKey(page("/r/a.html"))).not.toBe(tabKey({ view: "code", path: "/r/a.html", cwd: "/r" }));
    // Without pages a file still opens.
    expect(pagePanelView(undefined, "/r", openTab(undefined, undefined, shot)).active).toEqual(shot);
  });

  it("closes one tab at a time; a closed page comes back as a tab when edited, without taking the panel", () => {
    const files = [file("/r/a.html"), file("/r/b.html")];
    const code = { view: "code" as const, path: "/r/app.ts", cwd: "/r" };
    let state = openTab(undefined, files, code);
    state = closeTab(state, files, "/r", page("/r/b.html"));
    expect(pagePanelView(files, "/r", state)).toEqual({ tabs: [page("/r/a.html"), code], active: code });
    // b.html edited again: its tab returns, code keeps the panel.
    const edited = [file("/r/a.html"), file("/r/b.html", 3)];
    expect(pagePanelView(edited, "/r", state)).toEqual({ tabs: [page("/r/a.html"), page("/r/b.html"), code], active: code });
    // Closing the shown tab shows its neighbour; closing the last one hides the panel and keeps nothing.
    state = closeTab(state, files, "/r", code);
    expect(shown(files, state)).toBe("/r/a.html");
    state = closeTab(state, files, "/r", page("/r/a.html"));
    expect(pagePanelView(files, "/r", state)).toEqual({ tabs: [], active: null });
    expect(state.hidden).toBe(true);
    // A page edited after everything was closed returns as a tab, but the panel stays hidden.
    expect(pagePanelView(edited, "/r", state)).toEqual({ tabs: [page("/r/b.html")], active: null });
  });

  it("hides without losing tabs, and shows them again", () => {
    const files = [file("/r/a.html")];
    const code = { view: "code" as const, path: "/r/app.ts", cwd: "/r" };
    const state = hidePanel(openTab(undefined, files, code));
    expect(pagePanelView(files, "/r", state)).toEqual({ tabs: [page("/r/a.html"), code], active: null });
    expect(pagePanelView([file("/r/a.html", 2)], "/r", state).active).toBeNull();
    expect(pagePanelView(files, "/r", showPanel(state)).active).toEqual(code);
    expect(pagePanelView(files, "/r", openTab(state, files, page("/r/a.html"))).active).toEqual(page("/r/a.html"));
  });

  it("keeps pages only, in the order of last edit", () => {
    expect(agentPages([file("/r/a.HTML"), file("/r/app.ts"), file("/r/b.svg"), file("/r/c.md")]).map((item) => item.path))
      .toEqual(["/r/a.HTML", "/r/b.svg"]);
  });
});
