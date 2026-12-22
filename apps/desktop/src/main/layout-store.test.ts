import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearLayoutSnapshots,
  configureLayoutPersistence,
  getLayoutsSnapshot,
  resetLayoutPersistence,
  setDrawerHeightSnapshot,
  setPaneLayoutSnapshot,
  setPageWidthSnapshot,
  setRailWidthSnapshot,
  setWorkspaceViewStateSnapshot,
} from "./layout-store.js";
import { DESKTOP_STATE_VERSION, createPersistedDesktopStateStore } from "./persisted-desktop-state.js";
import {
  autoPageWidth,
  DEFAULT_PAGE_WIDTH,
  DEFAULT_RAIL_WIDTH,
  MAX_DRAWER_HEIGHT,
  MAX_PAGE_WIDTH,
  MAX_RAIL_WIDTH,
  MIN_PAGE_WIDTH,
} from "../shared/layout-ipc.js";

let temporaryDirectory: string | null = null;

async function temporaryStateFile(): Promise<string> {
  temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "alfred-layout-store-"));
  return path.join(temporaryDirectory, "desktop-state.json");
}

describe("layout-store", () => {
  beforeEach(async () => {
    resetLayoutPersistence();
    await clearLayoutSnapshots();
  });

  afterEach(async () => {
    if (temporaryDirectory) {
      await rm(temporaryDirectory, { recursive: true, force: true });
      temporaryDirectory = null;
    }
  });

  it("stores view state per workspace", async () => {
    const response = await setWorkspaceViewStateSnapshot({
      workspaceId: "A",
      viewState: { selectedSessionId: "manual-1", previewDockOpen: true },
    });
    await setWorkspaceViewStateSnapshot({ workspaceId: "W2", viewState: { selectedSessionId: "codex-1" } });

    expect(response.viewStateByWorkspace.A).toEqual({ selectedSessionId: "manual-1", previewDockOpen: true });
    await expect(getLayoutsSnapshot()).resolves.toEqual({
      viewStateByWorkspace: {
        A: { selectedSessionId: "manual-1", previewDockOpen: true },
        W2: { selectedSessionId: "codex-1" },
      },
    });
  });

  it("keeps the rail's width within its range across a restart", async () => {
    const filePath = await temporaryStateFile();
    configureLayoutPersistence(createPersistedDesktopStateStore({ filePath }));
    await expect(getLayoutsSnapshot()).resolves.not.toHaveProperty("railWidth");

    await setRailWidthSnapshot(1000);
    await expect(getLayoutsSnapshot()).resolves.toMatchObject({ railWidth: MAX_RAIL_WIDTH });
    await setRailWidthSnapshot("wide");
    await expect(getLayoutsSnapshot()).resolves.toMatchObject({ railWidth: DEFAULT_RAIL_WIDTH });

    await setRailWidthSnapshot(320);
    configureLayoutPersistence(createPersistedDesktopStateStore({ filePath }));
    await expect(getLayoutsSnapshot()).resolves.toMatchObject({ railWidth: 320 });
  });

  it("sizes an undragged panel so the terminal keeps about 80 columns", () => {
    expect(autoPageWidth(1446)).toBe(761);
    expect(autoPageWidth(1176)).toBe(491);
    expect(autoPageWidth(900)).toBe(MIN_PAGE_WIDTH);
    expect(autoPageWidth(4000)).toBe(MAX_PAGE_WIDTH);
  });

  it("keeps panel sizes and the split across a restart and an older build’s save", async () => {
    const filePath = await temporaryStateFile();
    configureLayoutPersistence(createPersistedDesktopStateStore({ filePath }));
    await expect(getLayoutsSnapshot()).resolves.not.toHaveProperty("pageWidth");

    await setPageWidthSnapshot(5000);
    await expect(getLayoutsSnapshot()).resolves.toMatchObject({ pageWidth: MAX_PAGE_WIDTH });
    await setPageWidthSnapshot(100);
    await expect(getLayoutsSnapshot()).resolves.toMatchObject({ pageWidth: MIN_PAGE_WIDTH });
    await setPageWidthSnapshot(Number.NaN);
    await expect(getLayoutsSnapshot()).resolves.toMatchObject({ pageWidth: DEFAULT_PAGE_WIDTH });
    await setPageWidthSnapshot(null);
    await expect(getLayoutsSnapshot()).resolves.not.toHaveProperty("pageWidth");

    await setPageWidthSnapshot(812.4);
    await setDrawerHeightSnapshot(9000);
    await expect(getLayoutsSnapshot()).resolves.toMatchObject({ drawerHeight: MAX_DRAWER_HEIGHT });
    await setDrawerHeightSnapshot(310);
    await setPaneLayoutSnapshot({ ids: ["a", "b", "b", null], pinned: ["b", "alien"], focus: "stale", x: 900, y: .35, input: "private" });
    configureLayoutPersistence(createPersistedDesktopStateStore({ filePath }));
    await expect(getLayoutsSnapshot()).resolves.toMatchObject({ pageWidth: 812, drawerHeight: 310 });
    expect((await getLayoutsSnapshot()).paneLayout).toEqual({
      ids: ["a", "b"], pinned: ["b"], focus: "a", x: .8, y: .35, stacked: false, maximized: false,
    });
    // Preview serializes the v1 fields it knows and drops the rest.
    const written = JSON.parse(await readFile(filePath, "utf8"));
    const { paneLayout: _unsupported, ...preview } = written;
    await writeFile(filePath, JSON.stringify({ ...preview, railWidth: 315 }));
    configureLayoutPersistence(createPersistedDesktopStateStore({ filePath }));
    await expect(getLayoutsSnapshot()).resolves.toMatchObject({
      railWidth: 315, paneLayout: { ids: ["a", "b"], pinned: ["b"], focus: "a" },
    });

    const withLayout = await getLayoutsSnapshot();
    await setPaneLayoutSnapshot(null);
    await writeFile(filePath, JSON.stringify({ ...preview, paneLayout: withLayout.paneLayout,
      restoredTerminalSessions: [{ clientId: "a", eventLogKey: "original", title: "First", source: "manual" }] }));
    configureLayoutPersistence(createPersistedDesktopStateStore({ filePath }));
    expect((await getLayoutsSnapshot()).paneLayout).toEqual(withLayout.paneLayout);
    await setRailWidthSnapshot(310);
    const migrated = JSON.parse(await readFile(filePath, "utf8"));
    expect(migrated).not.toHaveProperty("paneLayout");
    migrated.restoredTerminalSessions[0].eventLogKey = "replacement";
    await writeFile(filePath, JSON.stringify(migrated));
    configureLayoutPersistence(createPersistedDesktopStateStore({ filePath }));
    expect((await getLayoutsSnapshot()).paneLayout?.ids).toEqual(["b"]);
    await setPaneLayoutSnapshot(null);
    configureLayoutPersistence(createPersistedDesktopStateStore({ filePath }));
    await expect(getLayoutsSnapshot()).resolves.not.toHaveProperty("paneLayout");
  });

  it("retries a failed pane save without holding back the session data", async () => {
    const filePath = await temporaryStateFile();
    const store = createPersistedDesktopStateStore({ filePath });
    configureLayoutPersistence(store);
    await store.getState();
    await mkdir(`${filePath}.panes`);
    await expect(setPaneLayoutSnapshot({ ids: ["a"] })).rejects.toThrow("Failed to persist");
    await expect(setRailWidthSnapshot(310)).rejects.toThrow("Failed to persist");
    expect(JSON.parse(await readFile(filePath, "utf8")).railWidth).toBe(310);
    expect(store.getSaveStatus().status).toBe("saveFailed");
    await rm(`${filePath}.panes`, { recursive: true });
    await store.retrySave();
    configureLayoutPersistence(createPersistedDesktopStateStore({ filePath }));
    await expect(getLayoutsSnapshot()).resolves.toMatchObject({ railWidth: 310, paneLayout: { ids: ["a"] } });
  });

  it("does not expose a retired context drawer value from persisted layout state", async () => {
    const filePath = await temporaryStateFile();
    await writeFile(
      filePath,
      JSON.stringify({
        version: DESKTOP_STATE_VERSION,
        viewStateByWorkspace: {
          A: { contextDrawerOpen: true },
        },
      }),
      "utf8",
    );
    configureLayoutPersistence(createPersistedDesktopStateStore({ filePath }));

    await expect(getLayoutsSnapshot()).resolves.toEqual({ viewStateByWorkspace: {} });
  });

  it("reads a file saved with the retired tile grid and drops its layouts and work modes on the next save", async () => {
    const filePath = await temporaryStateFile();
    await writeFile(
      filePath,
      JSON.stringify({
        version: DESKTOP_STATE_VERSION,
        workspaces: [{ id: "A", label: "Alfred", shortLabel: "A" }, { id: "B", label: "Beta", shortLabel: "B" }],
        activeWorkspaceId: "A",
        layoutsByWorkspace: { A: { one: { tileId: "one", col: 1, row: 1, colSpan: 6, rowSpan: 4 } } },
        viewStateByWorkspace: {
          A: { workMode: "focus", selectedSessionId: "one", previewDockOpen: true, collapsedSessionIds: ["two"] },
          B: { workMode: "desk" },
        },
      }),
      "utf8",
    );
    configureLayoutPersistence(createPersistedDesktopStateStore({ filePath }));

    // The selected session and Preview survive; the grid's layouts, work modes and collapsed stack do not.
    await expect(getLayoutsSnapshot()).resolves.toEqual({
      viewStateByWorkspace: { A: { selectedSessionId: "one", previewDockOpen: true } },
    });

    await setWorkspaceViewStateSnapshot({ workspaceId: "A", viewState: { selectedSessionId: "two" } });
    const saved = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
    expect(saved).not.toHaveProperty("layoutsByWorkspace");
    expect(saved.viewStateByWorkspace).toEqual({ A: { selectedSessionId: "two", previewDockOpen: true } });
  });

  it("keeps concurrent persisted view-state updates", async () => {
    const filePath = await temporaryStateFile();
    configureLayoutPersistence(createPersistedDesktopStateStore({ filePath }));

    await Promise.all([
      setWorkspaceViewStateSnapshot({ workspaceId: "A", viewState: { selectedSessionId: "one" } }),
      setWorkspaceViewStateSnapshot({ workspaceId: "A", viewState: { previewDockOpen: true } }),
    ]);

    await expect(getLayoutsSnapshot()).resolves.toEqual({
      viewStateByWorkspace: { A: { selectedSessionId: "one", previewDockOpen: true } },
    });
  });
});
