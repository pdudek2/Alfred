import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DESKTOP_STATE, DEFAULT_WORKSPACE, createPersistedDesktopStateStore } from "./persisted-desktop-state.js";
import { shortLabelForWorkspace } from "../shared/workspace-label.js";
import { createWorkspaceStore as createWorkspaceStoreBase } from "./workspace-store.js";
import type { WorkspaceStateSnapshot } from "../shared/workspace-ipc.js";

let temporaryDirectory: string | null = null;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createWorkspaceStore(
  options: Parameters<typeof createWorkspaceStoreBase>[0] = {},
): ReturnType<typeof createWorkspaceStoreBase> {
  return createWorkspaceStoreBase({
    resolveRootStatus: async () => "available",
    ...options,
  });
}

async function temporaryStateFile(): Promise<string> {
  temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "alfred-workspace-store-"));
  return path.join(temporaryDirectory, "desktop-state.json");
}

describe("workspace-store", () => {
  afterEach(async () => {
    if (temporaryDirectory) {
      await rm(temporaryDirectory, { recursive: true, force: true });
      temporaryDirectory = null;
    }
  });

  it("loads the default workspace state from an empty persisted store", async () => {
    const store = createWorkspaceStore({ filePath: await temporaryStateFile() });

    await expect(store.getWorkspaceState()).resolves.toEqual({
      workspaces: [DEFAULT_WORKSPACE],
      activeWorkspaceId: DEFAULT_WORKSPACE.id,
    });
  });

  it("binds the default workspace to a configured root path when first read", async () => {
    const filePath = await temporaryStateFile();
    const store = createWorkspaceStore({
      filePath,
      defaultRootPath: "/Users/sample/Desktop/Alfred",
      resolveGitBranch: async () => "main",
    });
    const expected: WorkspaceStateSnapshot = {
      workspaces: [
        {
          ...DEFAULT_WORKSPACE,
          rootPath: "/Users/sample/Desktop/Alfred",
          gitBranch: "main",
        },
      ],
      activeWorkspaceId: DEFAULT_WORKSPACE.id,
    };

    await expect(store.getWorkspaceState()).resolves.toEqual(expected);
    await expect(createWorkspaceStore({ filePath, resolveGitBranch: async () => "main" }).getWorkspaceState()).resolves.toEqual(
      expected,
    );
  });

  it("binds the default workspace even when no git branch can be resolved, and names it after the folder", async () => {
    const filePath = await temporaryStateFile();
    const store = createWorkspaceStore({
      filePath,
      defaultRootPath: "/Users/sample/Desktop/PlainFolder",
      resolveGitBranch: async () => undefined,
    });

    await expect(store.getWorkspaceState()).resolves.toEqual({
      workspaces: [
        {
          ...DEFAULT_WORKSPACE,
          label: "PlainFolder",
          shortLabel: shortLabelForWorkspace("PlainFolder"),
          rootPath: "/Users/sample/Desktop/PlainFolder",
        },
      ],
      activeWorkspaceId: DEFAULT_WORKSPACE.id,
    });
  });

  it("keeps a renamed first project's name when it gets the default folder", async () => {
    const filePath = await temporaryStateFile();
    await createPersistedDesktopStateStore({ filePath }).setState({
      ...DEFAULT_DESKTOP_STATE,
      workspaces: [{ ...DEFAULT_WORKSPACE, label: "My lab", shortLabel: "ML" }],
      activeWorkspaceId: DEFAULT_WORKSPACE.id,
    });
    const store = createWorkspaceStore({ filePath, defaultRootPath: "/Users/sample/Desktop/PlainFolder", resolveGitBranch: async () => undefined });

    await expect(store.getWorkspaceState()).resolves.toMatchObject({
      workspaces: [{ label: "My lab", shortLabel: "ML", rootPath: "/Users/sample/Desktop/PlainFolder" }],
    });
  });

  it("does not overwrite a default workspace root path that already exists", async () => {
    const filePath = await temporaryStateFile();
    const persistedStateStore = createPersistedDesktopStateStore({ filePath });
    await persistedStateStore.setState({
      ...DEFAULT_DESKTOP_STATE,
      workspaces: [{ ...DEFAULT_WORKSPACE, rootPath: "/Users/sample/Desktop/Existing" }],
      activeWorkspaceId: DEFAULT_WORKSPACE.id,
    });
    const store = createWorkspaceStore({
      persistedStateStore,
      defaultRootPath: "/Users/sample/Desktop/Alfred",
      resolveGitBranch: async () => "main",
    });

    await expect(store.getWorkspaceState()).resolves.toEqual({
      workspaces: [
        {
          ...DEFAULT_WORKSPACE,
          rootPath: "/Users/sample/Desktop/Existing",
          gitBranch: "main",
        },
      ],
      activeWorkspaceId: DEFAULT_WORKSPACE.id,
    });
  });

  it("persists workspace list and active workspace id", async () => {
    const filePath = await temporaryStateFile();
    const state: WorkspaceStateSnapshot = {
      workspaces: [
        { id: "A", label: "Alfred", shortLabel: "A" },
        {
          id: "API",
          label: "API",
          shortLabel: "API",
          missionBrief: {
            goal: "Prepare API work.",
            doneWhen: ["Tests are green"],
            guardrails: ["Do not touch production data"],
          },
        },
      ],
      activeWorkspaceId: "API",
      closedWorkspaces: [{ id: "OLD", label: "Old work", shortLabel: "OW", rootPath: "/repo/old" }],
    };
    const store = createWorkspaceStore({ filePath });

    const { closedWorkspaces: _closed, ...withoutClosed } = state;
    await expect(store.setWorkspaceState(state)).resolves.toEqual(state);
    // No saved session belongs to OLD, so the next launch forgets it.
    await expect(createWorkspaceStore({ filePath }).getWorkspaceState()).resolves.toEqual(withoutClosed);

    // A rename or brief save sends no closed list and keeps it; an empty one clears it.
    await expect(store.setWorkspaceState(withoutClosed)).resolves.toEqual(state);
    await expect(store.setWorkspaceState({ ...state, closedWorkspaces: [] })).resolves.toEqual(withoutClosed);
  });

  it("creates a workspace from a folder and makes it active", async () => {
    const filePath = await temporaryStateFile();
    const store = createWorkspaceStore({ filePath, resolveGitBranch: async () => "main" });

    await expect(store.createWorkspaceFromPath("/Users/sample/Desktop/Client App")).resolves.toEqual({
      workspaces: [
        { id: "A", label: "Alfred", shortLabel: "A" },
        {
          id: "CLIENT-APP",
          label: "Client App",
          shortLabel: "CA",
          rootPath: "/Users/sample/Desktop/Client App",
          gitBranch: "main",
        },
      ],
      activeWorkspaceId: "CLIENT-APP",
    });
  });

  it("reuses an existing folder workspace instead of duplicating it", async () => {
    const filePath = await temporaryStateFile();
    const store = createWorkspaceStore({ filePath });

    await store.createWorkspaceFromPath("/Users/sample/Desktop/Client App");
    await store.createWorkspaceFromPath("/Users/sample/Desktop/Client App");

    await expect(store.getWorkspaceState()).resolves.toEqual({
      workspaces: [
        { id: "A", label: "Alfred", shortLabel: "A" },
        {
          id: "CLIENT-APP",
          label: "Client App",
          shortLabel: "CA",
          rootPath: "/Users/sample/Desktop/Client App",
        },
      ],
      activeWorkspaceId: "CLIENT-APP",
    });
  });

  it("binds a folder to an existing workspace without changing its id or mission data", async () => {
    const filePath = await temporaryStateFile();
    const persistedStateStore = createPersistedDesktopStateStore({ filePath });
    await persistedStateStore.setState({
      ...DEFAULT_DESKTOP_STATE,
      workspaces: [
        {
          id: "SCRATCH-1",
          label: "Scratch",
          shortLabel: "S",
          missionBrief: {
            goal: "Keep context while binding.",
            doneWhen: ["Workspace keeps its id"],
            guardrails: ["Do not create a duplicate workspace"],
          },
        },
      ],
      activeWorkspaceId: "SCRATCH-1",
      viewStateByWorkspace: { "SCRATCH-1": { selectedSessionId: "desk" } },
    });
    const store = createWorkspaceStore({ persistedStateStore, resolveGitBranch: async () => "feature/hardening" });

    await expect(
      store.bindWorkspaceToPath({ workspaceId: "SCRATCH-1", rootPath: "/Users/sample/Desktop/Client App" }),
    ).resolves.toEqual({
      workspaces: [
        {
          id: "SCRATCH-1",
          label: "Client App",
          shortLabel: "CA",
          rootPath: "/Users/sample/Desktop/Client App",
          gitBranch: "feature/hardening",
          missionBrief: {
            goal: "Keep context while binding.",
            doneWhen: ["Workspace keeps its id"],
            guardrails: ["Do not create a duplicate workspace"],
          },
        },
      ],
      activeWorkspaceId: "SCRATCH-1",
    });
    await expect(persistedStateStore.getState()).resolves.toEqual(
      expect.objectContaining({
        viewStateByWorkspace: { "SCRATCH-1": { selectedSessionId: "desk" } },
      }),
    );
  });

  it("refreshes persisted git branches when workspace state is read", async () => {
    const filePath = await temporaryStateFile();
    const persistedStateStore = createPersistedDesktopStateStore({ filePath });
    await persistedStateStore.setState({
      ...DEFAULT_DESKTOP_STATE,
      workspaces: [
        { id: "A", label: "Alfred", shortLabel: "A" },
        {
          id: "CLIENT",
          label: "Client",
          shortLabel: "CLI",
          rootPath: "/repo/client",
          gitBranch: "main",
          missionBrief: {
            goal: "Keep the client workspace stable.",
            doneWhen: ["Branch is refreshed"],
            guardrails: ["Preserve mission context"],
          },
        },
      ],
      activeWorkspaceId: "CLIENT",
    });
    const store = createWorkspaceStore({ persistedStateStore, resolveGitBranch: async () => "feature/agent-space" });

    await expect(store.getWorkspaceState()).resolves.toEqual({
      workspaces: [
        { id: "A", label: "Alfred", shortLabel: "A" },
        {
          id: "CLIENT",
          label: "Client",
          shortLabel: "CLI",
          rootPath: "/repo/client",
          gitBranch: "feature/agent-space",
          missionBrief: {
            goal: "Keep the client workspace stable.",
            doneWhen: ["Branch is refreshed"],
            guardrails: ["Preserve mission context"],
          },
        },
      ],
      activeWorkspaceId: "CLIENT",
    });
  });

  it.each(["main", "stale-branch"])(
    "does not overwrite a newer workspace binding when branch lookup returns %s",
    async (branchResult) => {
      const filePath = await temporaryStateFile();
      const persistedStateStore = createPersistedDesktopStateStore({ filePath });
      await persistedStateStore.setState({
        ...DEFAULT_DESKTOP_STATE,
        workspaces: [{
          id: "CLIENT",
          label: "Client",
          shortLabel: "CLI",
          rootPath: "/repo/client",
          gitBranch: "main",
        }],
        activeWorkspaceId: "CLIENT",
      });
      const branchLookup = deferred<string | undefined>();
      const resolveGitBranch = vi.fn(() => branchLookup.promise);
      const store = createWorkspaceStore({ persistedStateStore, resolveGitBranch });

      const refreshing = store.getWorkspaceState();
      await vi.waitFor(() => expect(resolveGitBranch).toHaveBeenCalledWith("/repo/client"));
      await persistedStateStore.updateState((current) => ({
        ...current,
        workspaces: current.workspaces.map((workspace) => ({
          ...workspace,
          label: "Rebound client",
          rootPath: "/repo/rebound",
        })),
      }));
      branchLookup.resolve(branchResult);

      await expect(refreshing).resolves.toEqual({
        workspaces: [{
          id: "CLIENT",
          label: "Rebound client",
          shortLabel: "CLI",
          rootPath: "/repo/rebound",
          gitBranch: "main",
        }],
        activeWorkspaceId: "CLIENT",
      });
    },
  );

  it("does not let an older branch refresh overwrite a newer result", async () => {
    const filePath = await temporaryStateFile();
    const persistedStateStore = createPersistedDesktopStateStore({ filePath });
    await persistedStateStore.setState({
      ...DEFAULT_DESKTOP_STATE,
      workspaces: [{
        id: "CLIENT",
        label: "Client",
        shortLabel: "CLI",
        rootPath: "/repo/client",
        gitBranch: "main",
      }],
      activeWorkspaceId: "CLIENT",
    });
    const olderLookup = deferred<string | undefined>();
    const newerLookup = deferred<string | undefined>();
    const resolveGitBranch = vi.fn()
      .mockImplementationOnce(() => olderLookup.promise)
      .mockImplementationOnce(() => newerLookup.promise);
    const store = createWorkspaceStore({ persistedStateStore, resolveGitBranch });

    const olderRefresh = store.getWorkspaceState();
    await vi.waitFor(() => expect(resolveGitBranch).toHaveBeenCalledTimes(1));
    const newerRefresh = store.getWorkspaceState();
    await vi.waitFor(() => expect(resolveGitBranch).toHaveBeenCalledTimes(2));
    newerLookup.resolve("newer-branch");
    await expect(newerRefresh).resolves.toEqual(expect.objectContaining({
      workspaces: [expect.objectContaining({ gitBranch: "newer-branch" })],
    }));
    olderLookup.resolve("older-branch");

    await expect(olderRefresh).resolves.toEqual(expect.objectContaining({
      workspaces: [expect.objectContaining({ gitBranch: "newer-branch" })],
    }));
  });

  it("reports a missing workspace folder without persisting the transient status", async () => {
    const filePath = await temporaryStateFile();
    const persistedStateStore = createPersistedDesktopStateStore({ filePath });
    await persistedStateStore.setState({
      ...DEFAULT_DESKTOP_STATE,
      workspaces: [
        {
          id: "CLIENT",
          label: "Client",
          shortLabel: "CLI",
          rootPath: "/path/that/does/not/exist",
        },
      ],
      activeWorkspaceId: "CLIENT",
    });

    await expect(createWorkspaceStoreBase({ persistedStateStore }).getWorkspaceState()).resolves.toEqual({
      workspaces: [
        {
          id: "CLIENT",
          label: "Client",
          shortLabel: "CLI",
          rootPath: "/path/that/does/not/exist",
          rootStatus: "missing",
        },
      ],
      activeWorkspaceId: "CLIENT",
    });
    expect((await persistedStateStore.getState()).workspaces[0]).not.toHaveProperty("rootStatus");

    // Every answer carries it: the renderer replaces its whole list with whichever one came last.
    const store = createWorkspaceStoreBase({ persistedStateStore, resolveGitBranch: async () => undefined });
    const missing = expect.objectContaining({ id: "CLIENT", rootStatus: "missing" });
    const afterCreate = await store.createWorkspaceFromPath(path.join(os.tmpdir(), "alfred-second-project"));
    expect(afterCreate.workspaces).toContainEqual(missing);
    expect((await store.setWorkspaceState(afterCreate)).workspaces).toContainEqual(missing);
    expect((await persistedStateStore.getState()).workspaces[0]).not.toHaveProperty("rootStatus");
  });

  it("keeps ids unique when two folders share a basename", async () => {
    const filePath = await temporaryStateFile();
    const store = createWorkspaceStore({ filePath });

    await store.createWorkspaceFromPath("/Users/sample/Desktop/Client App");
    const snapshot = await store.createWorkspaceFromPath("/tmp/Client App");

    expect(snapshot.workspaces.map((workspace) => workspace.id)).toEqual(["A", "CLIENT-APP", "CLIENT-APP-2"]);
  });

  it("keeps a closed project's id for its own folder", async () => {
    const store = createWorkspaceStore({ filePath: await temporaryStateFile(), resolveGitBranch: async () => undefined });
    const open = { id: "A", label: "Alfred", shortLabel: "A" };
    const closed = { id: "APP", label: "Renamed app", shortLabel: "RA", rootPath: "/old/app" };
    await store.setWorkspaceState({ workspaces: [open], activeWorkspaceId: "A", closedWorkspaces: [closed] });

    const other = await store.createWorkspaceFromPath("/new/app");
    expect(other.workspaces.at(-1)).toMatchObject({ id: "APP-2", rootPath: "/new/app" });
    expect(other.closedWorkspaces).toEqual([closed]);

    const reopened = await store.createWorkspaceFromPath("/old/app");
    expect(reopened.workspaces.at(-1)).toMatchObject(closed);
    expect(reopened.closedWorkspaces).toBeUndefined();
  });

  it("normalizes invalid updates before persisting them", async () => {
    const filePath = await temporaryStateFile();
    const store = createWorkspaceStore({ filePath });

    await expect(
      store.setWorkspaceState({
        workspaces: [
          { id: " A ", label: " Alfred ", shortLabel: " A " },
          { id: "A", label: "Duplicate", shortLabel: "D" },
          { id: "UI", label: "Interface", shortLabel: "UI" },
        ],
        activeWorkspaceId: "missing",
      }),
    ).resolves.toEqual({
      workspaces: [
        { id: "A", label: "Alfred", shortLabel: "A" },
        { id: "UI", label: "Interface", shortLabel: "UI" },
      ],
      activeWorkspaceId: "A",
    });
  });

  // A project with drafts can't be closed, so a shorter list here means a partial write, not a removal.
  it("keeps every project's plan when the workspace list is rewritten", async () => {
    const persistedStateStore = createPersistedDesktopStateStore({ filePath: await temporaryStateFile() });
    const plan = { id: "plan-a", workspaceId: "A", prompt: "prepare", sessions: [
      { id: "draft-a", kind: "shell" as const, title: "A", command: "echo", args: [], workspaceId: "A" },
    ] };
    const b = { ...plan, id: "plan-b", workspaceId: "B", sessions: [{ ...plan.sessions[0]!, id: "draft-b", workspaceId: "B" }] };
    await persistedStateStore.setState({ ...DEFAULT_DESKTOP_STATE,
      workspaces: [{ id: "A", label: "Alpha", shortLabel: "A" }, { id: "B", label: "Beta", shortLabel: "B" }],
      stagedPlans: { A: plan, B: b },
    });
    await createWorkspaceStore({ persistedStateStore }).setWorkspaceState({
      workspaces: [{ id: "B", label: "Beta", shortLabel: "B" }], activeWorkspaceId: "B",
    });
    expect((await persistedStateStore.getState()).stagedPlans).toEqual({ A: plan, B: b });
  });

  it("updates workspace state without dropping view state or staged plan data", async () => {
    const filePath = await temporaryStateFile();
    const persistedStateStore = createPersistedDesktopStateStore({ filePath });
    await persistedStateStore.setState({
      ...DEFAULT_DESKTOP_STATE,
      workspaces: [{ id: "A", label: "Alfred", shortLabel: "A" }],
      activeWorkspaceId: "A",
      viewStateByWorkspace: { A: { selectedSessionId: "one" } },
      stagedPlans: { A: {
        workspaceId: "A",
        id: "plan-1",
        prompt: "prepare",
        sessions: [{ id: "alfred-1", kind: "shell", title: "A", command: "echo", args: ["a"] }],
      } },
      restoredTerminalSessions: [
        {
          clientId: "manual-1",
          title: "Manual · zsh 1",
          source: "manual",
          cwd: "/repo",
          shell: "/bin/zsh",
          buffer: "history\n",
        },
      ],
    });

    const store = createWorkspaceStore({ persistedStateStore });
    await store.setWorkspaceState({
      workspaces: [
        { id: "A", label: "Alfred", shortLabel: "A" },
        { id: "W2", label: "Workspace 2", shortLabel: "W2" },
      ],
      activeWorkspaceId: "W2",
    });

    await expect(persistedStateStore.getState()).resolves.toEqual(
      expect.objectContaining({
        viewStateByWorkspace: { A: { selectedSessionId: "one" } },
        stagedPlans: { A: expect.objectContaining({ id: "plan-1" }) },
        restoredTerminalSessions: [expect.objectContaining({ clientId: "manual-1" })],
      }),
    );
  });
});
