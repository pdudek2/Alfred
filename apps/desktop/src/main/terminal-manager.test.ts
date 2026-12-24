import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { BrowserWindow, ipcMain } from "electron";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  applyTerminalPrivacyPolicyInMemory,
  configureTerminalPersistence,
  flushTerminalPersistence,
  getTerminalSessionCount,
  killAllTerminalSessions,
  pastePreviewNote,
  pointTargetFor,
  registerTerminalIpc as registerTerminalIpcBase,
  resetTerminalPersistenceForTests,
  liveAgentClientIds,
  restartBlockers,
  savesTerminalData,
  waitForTerminalExits,
} from "./terminal-manager.js";
import { pendingRuntimeBlocker, type SessionActivityInput } from "../shared/session-activity.js";
import { CODEX_LAUNCH_ARGS } from "./agent-signals.js";
import * as workerTools from "./worker-tools.js";
import { terminalChannels } from "../shared/terminal-ipc.js";
import type {
  PersistedTerminalSessionSnapshot,
  TerminalCreateResult,
  TerminalCreateRequest,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalWorkerRequest,
  TerminalListResult,
} from "../shared/terminal-ipc.js";
import type { TerminalSnapshotResult } from "../shared/terminal-ipc.js";
import { DEFAULT_DESKTOP_STATE, type DesktopStateSnapshot, type PersistedDesktopStateStore } from "./persisted-desktop-state.js";

type IpcInvokeHandler = (event: { sender: object }, request?: unknown) => unknown;
type IpcEventHandler = (event: { sender: object }, request: unknown) => void;

const invokeHandlers = new Map<string, IpcInvokeHandler>();
const eventHandlers = new Map<string, IpcEventHandler>();
const sentEvents: Array<{ channel: string; payload: unknown; windowId: number }> = [];
let liveWindows: Array<ReturnType<typeof fakeWindow>> = [];

class FakePty {
  onDataHandler: ((data: string) => void) | null = null;
  onExitHandler: ((event: { exitCode: number; signal?: number }) => void) | null = null;
  process = "zsh";
  killed = false;
  cols = 80;
  rows = 24;
  resized: Array<{ cols: number; rows: number }> = [];
  writes: string[] = [];

  onData(handler: (data: string) => void): void {
    this.onDataHandler = handler;
  }

  onExit(handler: (event: { exitCode: number; signal?: number }) => void): void {
    this.onExitHandler = handler;
  }

  write(data: string): void {
    this.writes.push(data);
  }

  resize(cols: number, rows: number): void {
    this.resized.push({ cols, rows });
    this.cols = cols;
    this.rows = rows;
  }

  kill(): void {
    this.killed = true;
  }
}

vi.mock("electron", () => ({
  app: {
    getAppPath: () => "/Users/sample/Desktop/Alfred/apps/desktop",
  },
  BrowserWindow: {
    fromWebContents: vi.fn(),
    getAllWindows: vi.fn(() => liveWindows),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: IpcInvokeHandler) => {
      invokeHandlers.set(channel, handler);
    }),
    on: vi.fn((channel: string, handler: IpcEventHandler) => {
      eventHandlers.set(channel, handler);
    }),
  },
}));

function fakeWindow(id = 1, destroyed = false) {
  return {
    id,
    isDestroyed: () => destroyed,
    webContents: {
      send: (channel: string, payload: unknown) => {
        sentEvents.push({ channel, payload, windowId: id });
      },
    },
  };
}

function fakeNodePty(pty: FakePty) {
  return {
    spawn: vi.fn(() => pty),
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function defaultAllowedCwdRoots(): string[] {
  return [
    "/repo",
    "/tmp/alfred-scratch",
    "/alfred/userData/scratch",
    path.join(os.homedir(), "Desktop"),
    os.homedir(),
  ];
}

function persistedStateStoreMethods(getState: () => DesktopStateSnapshot): Pick<
  PersistedDesktopStateStore,
  "getFilePath" | "getSaveStatus" | "onSaveStatus" | "retrySave"
> {
  return {
    getFilePath: vi.fn(() => "/test/desktop-state.json"),
    getSaveStatus: vi.fn(() => ({ status: "saved" as const })),
    onSaveStatus: vi.fn(() => () => {}),
    retrySave: vi.fn(async () => getState()),
  };
}

function storeWithRestoredSessions(
  restoredTerminalSessions: PersistedTerminalSessionSnapshot[],
): PersistedDesktopStateStore {
  let state = stateWithRestoredSessions(restoredTerminalSessions);
  return {
    ...persistedStateStoreMethods(() => state),
    getState: vi.fn(async () => state),
    setState: vi.fn(async (next) => {
      state = next;
      return state;
    }),
    updateState: vi.fn(async (updater) => {
      state = await updater(state);
      return state;
    }),
  };
}

function stateWithRestoredSessions(
  restoredTerminalSessions: PersistedTerminalSessionSnapshot[],
): DesktopStateSnapshot {
  return {
    ...DEFAULT_DESKTOP_STATE,
    restoredTerminalSessions,
  };
}

function expectIdentityOnly(session: object | undefined): void {
  expect(session).toBeDefined();
  for (const key of ["buffer", "command", "args", "activityEvents", "shell"]) expect(session).not.toHaveProperty(key);
}

function staleHydrationSessions(prefix: string): PersistedTerminalSessionSnapshot[] {
  return [
    {
      clientId: `${prefix}-shared`,
      title: "Stale shared",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      command: "node",
      args: ["stale-secret"],
      buffer: "stale output",
    },
    {
      clientId: `${prefix}-agent`,
      title: "Stale agent",
      source: "alfred",
      agentKind: "codex",
      workspaceId: "workspace-a",
      cwd: "/repo",
      shell: "codex",
      command: "codex",
      args: ["stale-secret"],
      buffer: "stale output",
    },
  ];
}

function registerTerminalIpc(options: Parameters<typeof registerTerminalIpcBase>[0] = {}): void {
  registerTerminalIpcBase({
    allowedCwdRoots: async () => defaultAllowedCwdRoots(),
    ...options,
  });
}

function senderFor(window: ReturnType<typeof fakeWindow>): object {
  return { window };
}

async function invoke<T>(
  channel: string,
  request?: unknown,
  sender: object = senderFor(liveWindows[0] ?? fakeWindow()),
): Promise<T> {
  const handler = invokeHandlers.get(channel);
  if (!handler) throw new Error(`Missing invoke handler for ${channel}`);
  return handler({ sender }, request) as Promise<T>;
}

function emit(channel: string, request: unknown, sender: object = senderFor(liveWindows[0] ?? fakeWindow())): void {
  const handler = eventHandlers.get(channel);
  if (!handler) throw new Error(`Missing event handler for ${channel}`);
  handler({ sender }, request);
}

vi.mock("./trusted-ipc.js", async () => {
  const { ipcMain } = await import("electron");
  return { trustedIpc: ipcMain, isTrustedIpcRecipient: () => true };
});

describe("terminal-manager IPC", () => {
  beforeEach(() => {
    killAllTerminalSessions();
    resetTerminalPersistenceForTests();
    invokeHandlers.clear();
    eventHandlers.clear();
    sentEvents.length = 0;
    vi.clearAllMocks();
    liveWindows = [fakeWindow(1)];
    vi.mocked(BrowserWindow.fromWebContents).mockImplementation(
      (sender) => (sender as { window?: ReturnType<typeof fakeWindow> }).window as never,
    );
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(os.tmpdir(), "alfred-test-no-claude-home"));
    vi.stubEnv("CODEX_HOME", path.join(os.tmpdir(), "alfred-test-no-codex-home"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("persists transcript snapshots and returns them as restored sessions after restart", async () => {
    let state: DesktopStateSnapshot = { ...DEFAULT_DESKTOP_STATE, restoredTerminalSessions: [] };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const pty = new FakePty();
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "manual-1",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      title: "Manual terminal",
    });
    pty.onDataHandler?.("Server ready\nBash(\"pnpm test\")\n");
    await flushTerminalPersistence();

    expect(state.restoredTerminalSessions).toEqual([
      expect.objectContaining({
        clientId: "manual-1",
        title: "Manual terminal",
        buffer: "Server ready\nBash(\"pnpm test\")\n",
        activityEvents: [
          expect.objectContaining({
            kind: "output",
            title: "Progress reported",
            detail: "Server ready",
          }),
          expect.objectContaining({
            kind: "command",
            title: "Ran command",
            detail: "\"pnpm test\"",
            payload: { type: "command", command: "pnpm test" },
          }),
        ],
      }),
    ]);

    killAllTerminalSessions();
    const listed = await invoke<{ sessions: unknown[]; restoredSessions: unknown[] }>(terminalChannels.list);

    expect(listed.sessions).toEqual([]);
    expect(listed.restoredSessions).toEqual([
      expect.objectContaining({
        clientId: "manual-1",
        buffer: "Server ready\nBash(\"pnpm test\")\n",
        activityEvents: expect.arrayContaining([
          expect.objectContaining({
            kind: "output",
            title: "Progress reported",
            detail: "Server ready",
          }),
          expect.objectContaining({
            kind: "command",
            title: "Ran command",
            detail: "\"pnpm test\"",
            payload: { type: "command", command: "pnpm test" },
          }),
          expect.objectContaining({
            kind: "lifecycle",
            title: "Stopped on quit",
          }),
        ]),
      }),
    ]);
  });

  it("saves a new session while another terminal keeps printing", async () => {
    vi.useFakeTimers();
    try {
      let state: DesktopStateSnapshot = { ...DEFAULT_DESKTOP_STATE, restoredTerminalSessions: [] };
      const store: PersistedDesktopStateStore = {
        ...persistedStateStoreMethods(() => state),
        getState: vi.fn(async () => state),
        setState: vi.fn(async (next) => {
          state = next;
          return state;
        }),
        updateState: vi.fn(async (updater) => {
          state = await updater(state);
          return state;
        }),
      };
      const busy = new FakePty();
      const spawn = vi.fn(() => new FakePty()).mockReturnValueOnce(busy);
      configureTerminalPersistence(store, { debounceMs: 250 });
      registerTerminalIpc({ loadNodePty: async () => ({ spawn }) as never });
      await invoke(terminalChannels.create, { clientId: "manual-1", command: "zsh", cols: 80, cwd: "/repo", rows: 24 });
      await invoke(terminalChannels.create, { clientId: "manual-2", command: "zsh", cols: 80, cwd: "/repo", rows: 24 });

      // Output every 100 ms never leaves the 250 ms of quiet a save waited for.
      for (let tick = 0; tick < 30; tick += 1) {
        busy.onDataHandler?.(".");
        await vi.advanceTimersByTimeAsync(100);
      }

      expect(state.restoredTerminalSessions.map((session) => session.clientId)).toEqual(["manual-1", "manual-2"]);

      // Output alone is saved every 30 s, not every 2 s.
      await vi.advanceTimersByTimeAsync(30_000);
      const saves = vi.mocked(store.updateState).mock.calls.length;
      for (let tick = 0; tick < 299; tick += 1) {
        busy.onDataHandler?.("x");
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(vi.mocked(store.updateState).mock.calls.length).toBe(saves);
      await vi.advanceTimersByTimeAsync(100);
      expect(vi.mocked(store.updateState).mock.calls.length).toBe(saves + 1);
      expect(state.restoredTerminalSessions[0]?.buffer).toContain("x".repeat(299));

      // A new session is not held back by output waiting for its save.
      busy.onDataHandler?.("y");
      await invoke(terminalChannels.create, { clientId: "manual-3", command: "zsh", cols: 80, cwd: "/repo", rows: 24 });
      await vi.advanceTimersByTimeAsync(250);
      expect(state.restoredTerminalSessions.map((session) => session.clientId)).toContain("manual-3");

      // Nor is an agent started in the shell, which its output is the first to show.
      busy.process = "claude";
      busy.onDataHandler?.("z");
      await vi.advanceTimersByTimeAsync(250);
      expect(state.restoredTerminalSessions.find((session) => session.clientId === "manual-1")).toMatchObject({ agentKind: "claude" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the parent a worker was started under and drops one that is not a client id", async () => {
    let state: DesktopStateSnapshot = { ...DEFAULT_DESKTOP_STATE, restoredTerminalSessions: [] };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(new FakePty()) as never });

    const worker = await invoke<{ parentClientId?: string }>(terminalChannels.create, {
      clientId: "manual-2", cols: 80, cwd: "/repo", rows: 24, parentClientId: "codex-1",
    });
    await invoke(terminalChannels.create, { clientId: "manual-3", cols: 80, cwd: "/repo", rows: 24, parentClientId: "../x y" });
    await invoke(terminalChannels.create, { clientId: "manual-4", cols: 80, cwd: "/repo", rows: 24, parentClientId: 7 });
    await flushTerminalPersistence();

    expect(worker.parentClientId).toBe("codex-1");
    const listed = await invoke<{ sessions: Array<{ clientId?: string; parentClientId?: string }> }>(terminalChannels.list);
    expect(listed.sessions.map((session) => [session.clientId, session.parentClientId])).toEqual([
      ["manual-2", "codex-1"],
      ["manual-3", undefined],
      ["manual-4", undefined],
    ]);
    expect(state.restoredTerminalSessions.map((session) => [session.clientId, session.parentClientId])).toEqual([
      ["manual-2", "codex-1"],
      ["manual-3", undefined],
      ["manual-4", undefined],
    ]);
  });

  it("handles a rejected background terminal persistence write", async () => {
    const rejection = new Error("disk unavailable");
    const store = storeWithRestoredSessions([]);
    vi.mocked(store.updateState).mockRejectedValue(rejection);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(new FakePty()) as never });

    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      await invoke(terminalChannels.create, {
        clientId: "manual-persistence-failure",
        command: "node",
        cols: 80,
        cwd: "/repo",
        rows: 24,
        title: "Manual terminal",
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledWith(
        "Failed to persist terminal snapshots in background.",
        rejection,
      );
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("limits persisted terminal scrollback to the latest 80,000 characters", async () => {
    let state: DesktopStateSnapshot = { ...DEFAULT_DESKTOP_STATE, restoredTerminalSessions: [] };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const pty = new FakePty();
    const retainedTail = "b".repeat(80_000);
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "manual-large-buffer",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      title: "Manual terminal",
    });
    pty.onDataHandler?.(`${"a".repeat(20_000)}${retainedTail}`);
    await flushTerminalPersistence();

    expect(state.restoredTerminalSessions[0]?.buffer).toHaveLength(80_000);
    expect(state.restoredTerminalSessions[0]?.buffer).toBe(retainedTail);

    // A cut inside an escape sequence would replay its rest as text; the kept end starts at the next line.
    pty.onDataHandler?.(`\u001b[7;1Hstatus\n${"c".repeat(79_990)}`);
    await flushTerminalPersistence();
    expect(state.restoredTerminalSessions[0]?.buffer).toBe("c".repeat(79_990));
    const live = await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "manual-live-tail", command: "node", cols: 80, cwd: "/repo", rows: 24,
    });
    pty.onDataHandler?.(`\u001b[5;9Hdone\n${"d".repeat(199_990)}`);
    await expect(invoke(terminalChannels.reconcile, { id: live.id, clientId: "manual-live-tail" }))
      .resolves.toMatchObject({ state: "running", snapshot: { buffer: "d".repeat(199_990) } });
  });

  const keyLines = Array.from({ length: 25 }, () => "K".repeat(70));
  it.each([
    { name: "a token", secret: `ghp_${"S".repeat(36)}`, cutInto: 2, body: "S".repeat(36) },
    {
      name: "a private key",
      secret: ["-----BEGIN OPENSSH PRIVATE KEY-----", ...keyLines, "-----END OPENSSH PRIVATE KEY-----"].join("\n"),
      cutInto: 10,
      body: keyLines[0]!,
    },
  ])("redacts $name that the saved tail cuts through", async ({ secret, cutInto, body }) => {
    let state: DesktopStateSnapshot = { ...DEFAULT_DESKTOP_STATE, restoredTerminalSessions: [] };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const pty = new FakePty();
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "manual-secret-tail",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      title: "Manual terminal",
    });

    // The 80k tail starts `cutInto` characters into the secret, past "gh" or into the key's BEGIN line.
    pty.onDataHandler?.(`${"a".repeat(1_000)}\n${secret}\n${"b".repeat(80_000 - secret.length - 1 + cutInto)}`);
    await flushTerminalPersistence();

    const saved = state.restoredTerminalSessions[0]?.buffer ?? "";
    expect(saved.length).toBeLessThanOrEqual(80_000);
    expect(saved).not.toContain(body);
  });

  it("redacts persisted terminal scrollback and activity", async () => {
    let state: DesktopStateSnapshot = { ...DEFAULT_DESKTOP_STATE, restoredTerminalSessions: [] };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const pty = new FakePty();
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "manual-secret-output",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      title: "Manual /Users/sample/Desktop/Alfred",
    });
    pty.onDataHandler?.("Authorization: Bearer abc.def.ghi\nBash(\"echo sk-proj-1234567890abcdef\")\n");
    await flushTerminalPersistence();

    const session = state.restoredTerminalSessions[0];
    expect(session?.title).toBe("Manual [redacted-path:cd97628a]");
    expect(session?.buffer).toContain("Authorization: [redacted]");
    expect(session?.buffer).toContain("Bash(\"echo [redacted]\")");
    expect(session?.buffer).not.toContain("abc.def.ghi");
    expect(session?.buffer).not.toContain("sk-proj-1234567890abcdef");
    expect(session?.activityEvents).toEqual([
      expect.objectContaining({
        kind: "command",
        detail: "\"echo [redacted]\"",
        payload: { type: "command", command: "echo [redacted]" },
      }),
    ]);
  });

  it("redacts persisted restored snapshots without redacting the same-process restore cache", async () => {
    const rawBuffer = "/Users/sample/project\nsecret=abc123def4567890\n";
    const rawTitle = "/Users/sample/project";
    let state: DesktopStateSnapshot = {
      ...DEFAULT_DESKTOP_STATE,
      restoredTerminalSessions: [
        {
          clientId: "manual-sensitive-restore",
          title: rawTitle,
          source: "manual",
          cwd: "/Users/sample/project",
          createdAt: 1,
          shell: "/bin/zsh",
          buffer: rawBuffer,
        },
      ],
    };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(new FakePty()) as never });

    await invoke<TerminalListResult>(terminalChannels.list);
    await flushTerminalPersistence();

    const persisted = state.restoredTerminalSessions[0];
    expect(persisted?.title).toContain("[redacted-path:");
    expect(persisted?.buffer).toContain("[redacted-path:");
    expect(persisted?.buffer).toContain("[redacted]");
    expect(persisted?.buffer).not.toContain("abc123def4567890");

    const listed = await invoke<TerminalListResult>(terminalChannels.list);
    const restored = listed.restoredSessions?.[0];
    expect(restored?.title).toBe(rawTitle);
    expect(restored?.buffer).toBe(rawBuffer);
  });

  it("saves only the identity of a session started while retention is off", async () => {
    let state: DesktopStateSnapshot = {
      ...DEFAULT_DESKTOP_STATE,
      privacySettings: {
        ...DEFAULT_DESKTOP_STATE.privacySettings,
        terminalScrollbackRetention: "off",
      },
      restoredTerminalSessions: [],
    };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const pty = new FakePty();
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "manual-no-retention",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      title: "Manual terminal",
    });
    pty.onDataHandler?.("Server ready\nBash(\"pnpm test\")\n");
    await flushTerminalPersistence();

    expect(state.restoredTerminalSessions).toEqual([
      expect.objectContaining({ clientId: "manual-no-retention", title: "Manual terminal", cwd: "/repo" }),
    ]);
    expectIdentityOnly(state.restoredTerminalSessions[0]);
  });

  it("applies retention off immediately without killing live terminals or permanently disabling new runtimes", async () => {
    const sharedRestored: PersistedTerminalSessionSnapshot = {
      clientId: "shared-restored",
      title: "Shared restored",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      command: "node",
      args: ["shared-secret"],
      buffer: "shared old buffer",
      lastActivityAt: 10,
      lastOutputAt: 11,
    };
    let state = stateWithRestoredSessions([sharedRestored]);
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const oldPty = new FakePty();
    const newPty = new FakePty();
    const ptys = [oldPty, newPty];
    configureTerminalPersistence(store, { debounceMs: 60_000 });
    registerTerminalIpc({
      loadNodePty: async () => fakeNodePty(ptys.shift() ?? new FakePty()) as never,
    });

    await invoke<TerminalListResult>(terminalChannels.list);
    await invoke(terminalChannels.create, {
      agentKind: "codex",
      args: ["resume", "live-secret"],
      clientId: "live-runtime",
      command: "codex",
      cols: 80,
      cwd: "/repo",
      resumeTarget: {
        agentKind: "codex",
        sessionId: "live-secret",
        source: "codex-session-index",
      },
      rows: 24,
      source: "alfred",
      title: "Live runtime",
      workspaceId: "workspace-a",
    });
    oldPty.onDataHandler?.("old live buffer\nBash(\"old-secret\")\n");

    state = {
      ...state,
      privacySettings: {
        terminalScrollbackRetention: "off",
      },
    };
    const cleared = applyTerminalPrivacyPolicyInMemory(state.privacySettings);
    const immediateList = await invoke<TerminalListResult>(terminalChannels.list);

    expect(immediateList.restoredSessions?.map(({ clientId }) => clientId)).toEqual(["shared-restored"]);
    expectIdentityOnly(immediateList.restoredSessions?.[0]);
    expect(immediateList.sessions).toHaveLength(1);
    expect(cleared).toBe(2);
    expect(oldPty.killed).toBe(false);

    state = {
      ...state,
      privacySettings: {
        terminalScrollbackRetention: "redactedTail",
      },
    };
    applyTerminalPrivacyPolicyInMemory(state.privacySettings);
    oldPty.onDataHandler?.("fresh output\n");
    await flushTerminalPersistence();

    expectIdentityOnly(state.restoredTerminalSessions.find(({ clientId }) => clientId === "shared-restored"));
    expect(state.restoredTerminalSessions.find(({ clientId }) => clientId === "live-runtime")).toEqual(
      expect.objectContaining({ resumeTarget: expect.objectContaining({ sessionId: "live-secret" }) }),
    );
    expectIdentityOnly(state.restoredTerminalSessions.find(({ clientId }) => clientId === "live-runtime"));

    await invoke(terminalChannels.create, {
      agentKind: "codex",
      args: ["new-safe-arg"],
      clientId: "new-runtime",
      command: "codex",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "alfred",
      title: "New runtime",
      workspaceId: "workspace-a",
    });
    newPty.onDataHandler?.("new runtime output\n");
    await flushTerminalPersistence();

    expect(oldPty.killed).toBe(false);
    expect(state.restoredTerminalSessions.find(({ clientId }) => clientId === "new-runtime")).toEqual(
      expect.objectContaining({
        args: ["new-safe-arg"],
        command: "codex",
        cwd: "/repo",
        shell: "codex",
      }),
    );
  });

  it("does not persist launch data or output produced by a runtime created while retention is off", async () => {
    let state: DesktopStateSnapshot = {
      ...DEFAULT_DESKTOP_STATE,
      privacySettings: {
        terminalScrollbackRetention: "off",
      },
      restoredTerminalSessions: [],
    };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const pty = new FakePty();
    configureTerminalPersistence(store, { debounceMs: 60_000 });
    registerTerminalIpc({
      loadNodePty: async () => fakeNodePty(pty) as never,
    });

    await invoke(terminalChannels.create, {
      agentKind: "codex",
      args: ["off-secret-arg"],
      clientId: "created-off",
      command: "codex",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "alfred",
      workspaceId: "workspace-a",
    });
    pty.onDataHandler?.("off-secret-output\nBash(\"off-secret-activity\")\n");
    state = { ...state, privacySettings: DEFAULT_DESKTOP_STATE.privacySettings };
    applyTerminalPrivacyPolicyInMemory(state.privacySettings);
    await flushTerminalPersistence();

    expectIdentityOnly(state.restoredTerminalSessions.find(({ clientId }) => clientId === "created-off"));
    expect(JSON.stringify(state)).not.toMatch(/off-secret/);
    expect(pty.killed).toBe(false);
  });

  it("keeps launch persistence disabled when terminal creation crosses Clear", async () => {
    let state = stateWithRestoredSessions([]);
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const pendingPty = deferred<ReturnType<typeof fakeNodePty>>();
    const pty = new FakePty();
    const loadNodePty = vi.fn(async () => pendingPty.promise as never);
    configureTerminalPersistence(store, { debounceMs: 60_000 });
    registerTerminalIpc({
      loadNodePty,
    });

    const creating = invoke(terminalChannels.create, {
      agentKind: "codex",
      args: ["cross-clear-secret"],
      clientId: "cross-clear",
      command: "codex",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "alfred",
      workspaceId: "workspace-a",
    });
    await vi.waitFor(() => expect(loadNodePty).toHaveBeenCalledOnce());
    applyTerminalPrivacyPolicyInMemory(state.privacySettings, true);
    pendingPty.resolve(fakeNodePty(pty));
    await creating;
    pty.onDataHandler?.("fresh output\n");
    await flushTerminalPersistence();

    expectIdentityOnly(state.restoredTerminalSessions.find(({ clientId }) => clientId === "cross-clear"));
    expect(pty.killed).toBe(false);
  });

  it("sanitizes stale restored snapshots when hydration resolves after retention is disabled", async () => {
    const hydration = deferred<DesktopStateSnapshot>();
    const store = storeWithRestoredSessions([]);
    vi.mocked(store.getState).mockReturnValue(hydration.promise);
    configureTerminalPersistence(store, { debounceMs: 60_000 });
    registerTerminalIpc();

    const pendingList = invoke<TerminalListResult>(terminalChannels.list);
    applyTerminalPrivacyPolicyInMemory({
      terminalScrollbackRetention: "off",
    });
    hydration.resolve(stateWithRestoredSessions([
      {
        clientId: "stale-shared",
        title: "Stale shared",
        source: "manual",
        cwd: "/repo",
        shell: "/bin/zsh",
        command: "node",
        args: ["stale-secret"],
        buffer: "stale output",
      },
    ]));

    const listed = await pendingList;
    expect(listed.restoredSessions?.map(({ clientId }) => clientId)).toEqual(["stale-shared"]);
    expectIdentityOnly(listed.restoredSessions?.[0]);
  });

  it("keeps explicit Off authoritative when later hydration returns stale redactedTail data", async () => {
    const hydration = deferred<DesktopStateSnapshot>();
    let state = stateWithRestoredSessions([]);
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(() => hydration.promise),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const pty = new FakePty();
    configureTerminalPersistence(store, { debounceMs: 60_000 });
    registerTerminalIpc({
      loadNodePty: async () => fakeNodePty(pty) as never,
    });
    applyTerminalPrivacyPolicyInMemory({
      terminalScrollbackRetention: "off",
    });

    const pendingList = invoke<TerminalListResult>(terminalChannels.list);
    hydration.resolve(stateWithRestoredSessions(staleHydrationSessions("after-off")));
    const listed = await pendingList;

    expect(listed.restoredSessions?.map(({ clientId }) => clientId)).toEqual(["after-off-shared", "after-off-agent"]);
    for (const session of listed.restoredSessions ?? []) expectIdentityOnly(session);

    await invoke(terminalChannels.create, {
      agentKind: "codex",
      args: ["future-off-secret"],
      clientId: "after-explicit-off",
      command: "codex",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "alfred",
      workspaceId: "workspace-a",
    });
    pty.onDataHandler?.("future-off-output\n");
    state = { ...state, privacySettings: DEFAULT_DESKTOP_STATE.privacySettings };
    applyTerminalPrivacyPolicyInMemory(state.privacySettings);
    await flushTerminalPersistence();

    expectIdentityOnly(state.restoredTerminalSessions.find(({ clientId }) => clientId === "after-explicit-off"));
  });

  it("sanitizes hydration started after explicit Clear even when disk still returns raw records", async () => {
    const hydration = deferred<DesktopStateSnapshot>();
    const store = storeWithRestoredSessions([]);
    vi.mocked(store.getState).mockReturnValue(hydration.promise);
    configureTerminalPersistence(store, { debounceMs: 60_000 });
    registerTerminalIpc();
    applyTerminalPrivacyPolicyInMemory(DEFAULT_DESKTOP_STATE.privacySettings, true);

    const pendingList = invoke<TerminalListResult>(terminalChannels.list);
    hydration.resolve(stateWithRestoredSessions(staleHydrationSessions("after-clear")));
    const listed = await pendingList;

    expect(listed.restoredSessions).toEqual([]);
  });

  it("keeps explicit redactedTail authoritative when later hydration returns stale Off", async () => {
    const hydration = deferred<DesktopStateSnapshot>();
    let state: DesktopStateSnapshot = {
      ...stateWithRestoredSessions([]),
      privacySettings: {
        terminalScrollbackRetention: "off",
      },
    };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(() => hydration.promise),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const pty = new FakePty();
    configureTerminalPersistence(store, { debounceMs: 60_000 });
    registerTerminalIpc({
      loadNodePty: async () => fakeNodePty(pty) as never,
    });
    applyTerminalPrivacyPolicyInMemory(DEFAULT_DESKTOP_STATE.privacySettings);

    const pendingList = invoke<TerminalListResult>(terminalChannels.list);
    hydration.resolve(state);
    await pendingList;
    state = { ...state, privacySettings: DEFAULT_DESKTOP_STATE.privacySettings };

    await invoke(terminalChannels.create, {
      agentKind: "codex",
      args: ["allowed-after-relaxation"],
      clientId: "after-relaxation",
      command: "codex",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "alfred",
      workspaceId: "workspace-a",
    });
    pty.onDataHandler?.("allowed output\n");
    await flushTerminalPersistence();

    expect(state.restoredTerminalSessions.find(({ clientId }) => clientId === "after-relaxation")).toEqual(
      expect.objectContaining({
        args: ["allowed-after-relaxation"],
        buffer: "allowed output\n",
        command: "codex",
        cwd: "/repo",
      }),
    );
  });

  it("preserves post-Clear redactedTail mutations while pending hydration sanitizes stale disk records", async () => {
    const hydration = deferred<DesktopStateSnapshot>();
    let state = stateWithRestoredSessions([]);
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(() => hydration.promise),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const pty = new FakePty();
    configureTerminalPersistence(store, { debounceMs: 60_000 });
    registerTerminalIpc({
      loadNodePty: async () => fakeNodePty(pty) as never,
    });
    applyTerminalPrivacyPolicyInMemory(DEFAULT_DESKTOP_STATE.privacySettings, true);
    applyTerminalPrivacyPolicyInMemory(DEFAULT_DESKTOP_STATE.privacySettings);

    const pendingList = invoke<TerminalListResult>(terminalChannels.list);
    await invoke(terminalChannels.create, {
      agentKind: "codex",
      args: ["allowed-post-clear"],
      clientId: "post-clear",
      command: "codex",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "alfred",
      workspaceId: "workspace-a",
    });
    pty.onDataHandler?.("post-clear output\n");
    hydration.resolve(stateWithRestoredSessions(staleHydrationSessions("pre-clear")));

    const listed = await pendingList;
    await flushTerminalPersistence();

    expect(listed.restoredSessions).toEqual([]);
    expect(state.restoredTerminalSessions.find(({ clientId }) => clientId === "pre-clear-shared")).toBeUndefined();
    expect(state.restoredTerminalSessions.find(({ clientId }) => clientId === "post-clear")).toEqual(
      expect.objectContaining({
        args: ["allowed-post-clear"],
        buffer: "post-clear output\n",
        command: "codex",
        cwd: "/repo",
      }),
    );
    expect(pty.killed).toBe(false);
  });

  it("renames live sessions and persists the updated title", async () => {
    let state: DesktopStateSnapshot = { ...DEFAULT_DESKTOP_STATE, restoredTerminalSessions: [] };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(new FakePty()) as never });

    await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "manual-1",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      title: "Manual terminal",
    });

    await invoke(terminalChannels.rename, {
      clientId: "manual-1",
      title: "  \u001b[31mSpec\u001b[0m \u001b]0;spoof\u0007 reviewer  ",
    });
    await flushTerminalPersistence();

    expect(state.restoredTerminalSessions).toEqual([
      expect.objectContaining({
        clientId: "manual-1",
        title: "Spec reviewer",
      }),
    ]);
    expect((await invoke<TerminalListResult>(terminalChannels.list)).sessions[0]).toEqual(
      expect.objectContaining({ clientId: "manual-1", title: "Spec reviewer" }),
    );
  });

  it("forgets restored terminal snapshots without reviving them on process exit", async () => {
    let state: DesktopStateSnapshot = {
      ...DEFAULT_DESKTOP_STATE,
      restoredTerminalSessions: [
        {
          clientId: "manual-1",
          title: "Manual terminal",
          source: "manual",
          cwd: "/repo",
          shell: "/bin/zsh",
          buffer: "saved output\n",
        },
      ],
    };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(new FakePty()) as never });

    await invoke(terminalChannels.list);
    await expect(invoke(terminalChannels.forget, { clientId: "manual-1" })).resolves.toEqual({ ok: true });

    expect(state.restoredTerminalSessions).toEqual([]);
  });

  it("hydrates persisted snapshots before a quit-time flush", async () => {
    const persistedSnapshot: PersistedTerminalSessionSnapshot = {
      clientId: "persisted-before-quit",
      title: "Persisted before quit",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      buffer: "saved transcript\n",
    };
    let state = stateWithRestoredSessions([persistedSnapshot]);
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    configureTerminalPersistence(store, { debounceMs: 0 });

    await flushTerminalPersistence();

    expect(store.getState).toHaveBeenCalledOnce();
    expect(state.restoredTerminalSessions).toEqual([persistedSnapshot]);
  });

  it("hydrates persisted terminal snapshots once across concurrent readers", async () => {
    const hydration = deferred<DesktopStateSnapshot>();
    const store = storeWithRestoredSessions([]);
    vi.mocked(store.getState).mockReturnValue(hydration.promise);
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc();

    const firstList = invoke<TerminalListResult>(terminalChannels.list);
    const secondList = invoke<TerminalListResult>(terminalChannels.list);

    expect(store.getState).toHaveBeenCalledTimes(1);
    hydration.resolve(stateWithRestoredSessions([]));
    await expect(Promise.all([firstList, secondList])).resolves.toHaveLength(2);
  });

  it("does not resurrect a forgotten snapshot when in-flight hydration completes", async () => {
    const hydration = deferred<DesktopStateSnapshot>();
    const snapshot: PersistedTerminalSessionSnapshot = {
      clientId: "forgotten-during-hydration",
      title: "Forget me",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      buffer: "stale\n",
    };
    const store = storeWithRestoredSessions([]);
    vi.mocked(store.getState).mockReturnValue(hydration.promise);
    configureTerminalPersistence(store, { debounceMs: 60_000 });
    registerTerminalIpc();

    const pendingList = invoke<TerminalListResult>(terminalChannels.list);
    const pendingForget = invoke(terminalChannels.forget, { clientId: snapshot.clientId });
    hydration.resolve(stateWithRestoredSessions([snapshot]));

    await expect(Promise.all([pendingList, pendingForget])).resolves.toEqual([
      expect.objectContaining({ sessions: [] }),
      { ok: true },
    ]);
    expect((await invoke<TerminalListResult>(terminalChannels.list)).restoredSessions).toEqual([]);
  });

  it("does not erase a locally remembered snapshot when in-flight hydration completes", async () => {
    const hydration = deferred<DesktopStateSnapshot>();
    const staleSnapshot: PersistedTerminalSessionSnapshot = {
      clientId: "remembered-during-hydration",
      title: "Stale title",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      buffer: "stale\n",
    };
    let persistedState = stateWithRestoredSessions([]);
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => persistedState),
      getState: vi.fn(() => hydration.promise),
      setState: vi.fn(async (next) => {
        persistedState = next;
        return persistedState;
      }),
      updateState: vi.fn(async (updater) => {
        persistedState = await updater(persistedState);
        return persistedState;
      }),
    };
    const pty = new FakePty();
    configureTerminalPersistence(store, { debounceMs: 60_000 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    const pendingList = invoke<TerminalListResult>(terminalChannels.list);
    await invoke(terminalChannels.create, {
      clientId: staleSnapshot.clientId,
      cols: 80,
      cwd: "/repo",
      rows: 24,
      title: "Fresh title",
    });
    persistedState = stateWithRestoredSessions([staleSnapshot]);
    hydration.resolve(persistedState);
    await pendingList;
    await flushTerminalPersistence();

    expect(persistedState.restoredTerminalSessions).toEqual([
      expect.objectContaining({ clientId: staleSnapshot.clientId, title: "Fresh title" }),
    ]);
  });

  it("does not flush a partial snapshot map while zero-debounce hydration is in flight", async () => {
    const hydration = deferred<DesktopStateSnapshot>();
    const persistedSnapshot: PersistedTerminalSessionSnapshot = {
      clientId: "persisted-before-hydration",
      title: "Persisted before hydration",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      buffer: "persisted\n",
    };
    let persistedState = stateWithRestoredSessions([persistedSnapshot]);
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => persistedState),
      getState: vi.fn(() => hydration.promise),
      setState: vi.fn(async (next) => {
        persistedState = next;
        return persistedState;
      }),
      updateState: vi.fn(async (updater) => {
        persistedState = await updater(persistedState);
        return persistedState;
      }),
    };
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(new FakePty()) as never });

    const pendingList = invoke<TerminalListResult>(terminalChannels.list);
    await invoke(terminalChannels.create, {
      clientId: "remembered-during-hydration",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      title: "Fresh title",
    });
    await Promise.resolve();
    expect(store.updateState).not.toHaveBeenCalled();
    hydration.resolve(stateWithRestoredSessions([persistedSnapshot]));
    await pendingList;
    await flushTerminalPersistence();

    expect(persistedState.restoredTerminalSessions.map((session) => session.clientId).sort()).toEqual([
      "persisted-before-hydration",
      "remembered-during-hydration",
    ]);
  });

  it("flushes pending terminal snapshots without waiting for the debounce timer", async () => {
    let state: DesktopStateSnapshot = { ...DEFAULT_DESKTOP_STATE, restoredTerminalSessions: [] };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const pty = new FakePty();
    configureTerminalPersistence(store, { debounceMs: 60_000 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "manual-1",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      title: "Manual terminal",
    });
    pty.onDataHandler?.("Server ready\n");

    await flushTerminalPersistence();

    expect(state.restoredTerminalSessions).toEqual([
      expect.objectContaining({
        clientId: "manual-1",
        buffer: "Server ready\n",
      }),
    ]);
  });

  it("records a stopped-on-quit event before killing app-scoped sessions", async () => {
    let state: DesktopStateSnapshot = { ...DEFAULT_DESKTOP_STATE, restoredTerminalSessions: [] };
    const store: PersistedDesktopStateStore = {
      ...persistedStateStoreMethods(() => state),
      getState: vi.fn(async () => state),
      setState: vi.fn(async (next) => {
        state = next;
        return state;
      }),
      updateState: vi.fn(async (updater) => {
        state = await updater(state);
        return state;
      }),
    };
    const pty = new FakePty();
    configureTerminalPersistence(store, { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "manual-1",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      title: "Manual terminal",
    });
    killAllTerminalSessions();
    await flushTerminalPersistence();

    expect(pty.killed).toBe(true);
    expect(state.restoredTerminalSessions[0]?.activityEvents).toEqual([
      expect.objectContaining({
        kind: "lifecycle",
        title: "Stopped on quit",
        detail: "Alfred stopped this terminal while quitting.",
      }),
    ]);
  });

  it("creates a terminal session, streams data to the attached window, and rehydrates from list", async () => {
    const pty = new FakePty();
    const nodePty = fakeNodePty(pty);
    registerTerminalIpc({ loadNodePty: async () => nodePty as never });

    const request: TerminalCreateRequest = {
      args: ["--version"],
      clientId: "manual-1",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "manual",
      title: "Manual terminal",
    };

    const created = await invoke<{ id: string }>(terminalChannels.create, request);
    // A program run on its own holds the foreground, so the terminal reads as busy.
    pty.process = "node";
    pty.onDataHandler?.("hello\n");
    pty.onExitHandler?.({ exitCode: 0 });
    const listed = await invoke<{ sessions: Array<{ id: string; buffer: string }> }>(terminalChannels.list);

    expect(ipcMain.handle).toHaveBeenCalledWith(terminalChannels.create, expect.any(Function));
    expect(nodePty.spawn).toHaveBeenCalledWith(
      "node",
      ["--version"],
      expect.objectContaining({ cols: 80, cwd: "/repo", rows: 24 }),
    );
    expect(sentEvents).toContainEqual({
      channel: terminalChannels.data,
      payload: { id: created.id, clientId: "manual-1", data: "hello\n", activities: [], at: expect.any(Number), shellBusy: true },
      windowId: 1,
    });
    expect(sentEvents).toContainEqual({
      channel: terminalChannels.exit,
      payload: { id: created.id, clientId: "manual-1", exitCode: 0 },
      windowId: 1,
    });
    expect(listed.sessions).toEqual([]);
  });

  it("uses the same output timestamp in data events and list snapshots", async () => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, {
      command: "node", cols: 80, cwd: "/repo", rows: 24,
    });

    pty.onDataHandler?.("fixture\n");

    const dataEvent = sentEvents.find((event) => event.channel === terminalChannels.data)?.payload as TerminalDataEvent;
    const listed = await invoke<TerminalListResult>(terminalChannels.list);
    expect(dataEvent.at).toEqual(expect.any(Number));
    expect(dataEvent.at).toBe(listed.sessions.find((session) => session.id === created.id)?.lastOutputAt);
  });

  it("waits for closed and quit-killed terminals to report exit, bounded by a timeout", async () => {
    const closedPty = new FakePty();
    const quitPty = new FakePty();
    const ptys = [closedPty, quitPty];
    registerTerminalIpc({
      loadNodePty: async () => ({ spawn: vi.fn(() => ptys.shift()) }) as never,
    });
    const closed = await invoke<{ id: string }>(terminalChannels.create, { command: "node", cols: 80, cwd: "/repo", rows: 24 });
    await invoke(terminalChannels.create, { command: "node", cols: 80, cwd: "/repo", rows: 24 });

    emit(terminalChannels.kill, { id: closed.id });
    killAllTerminalSessions();
    let settled = false;
    const waiting = waitForTerminalExits(60_000).then(() => { settled = true; });

    closedPty.onExitHandler?.({ exitCode: 0, signal: 1 });
    await Promise.resolve();
    expect(settled).toBe(false);

    quitPty.onExitHandler?.({ exitCode: 0, signal: 1 });
    await waiting;
    expect(settled).toBe(true);

    vi.useFakeTimers();
    try {
      const stuckPty = new FakePty();
      ptys.push(stuckPty);
      await invoke(terminalChannels.create, { command: "node", cols: 80, cwd: "/repo", rows: 24 });
      killAllTerminalSessions();
      const timedOut = waitForTerminalExits(2_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(timedOut).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps app-only environment out of terminal sessions while preserving the user environment", async () => {
    vi.stubEnv("ALFRED_TEST_APP_ONLY_SECRET", "synthetic-app-secret");
    vi.stubEnv("ALFRED_TEST_USER_TOKEN", "synthetic-user-token");
    const pty = new FakePty();
    const nodePty = fakeNodePty(pty);
    registerTerminalIpc({
      appOnlyEnvKeys: new Set(["ALFRED_TEST_APP_ONLY_SECRET"]),
      loadNodePty: async () => nodePty as never,
    });

    await invoke(terminalChannels.create, { command: "node", cols: 80, cwd: "/repo", rows: 24 });

    const env = (nodePty.spawn.mock.calls[0] as unknown as [string, string[], { env: Record<string, string> }])[2].env;
    expect(env).not.toHaveProperty("ALFRED_TEST_APP_ONLY_SECRET");
    expect(env).toMatchObject({
      ALFRED_TEST_USER_TOKEN: "synthetic-user-token",
      PATH: process.env.PATH,
      TERM: "xterm-256color",
      FORCE_HYPERLINK: "1",
    });
  });

  it("gives a terminal a UTF-8 locale only when the app was started without one", async () => {
    vi.stubEnv("LANG", "");
    vi.stubEnv("LC_ALL", "");
    vi.stubEnv("LC_CTYPE", "");
    const spawn = vi.fn(() => new FakePty());
    registerTerminalIpc({ loadNodePty: async () => ({ spawn }) as never });
    const envOf = (call: number) => (spawn.mock.calls[call] as unknown as [string, string[], { env: Record<string, string> }])[2].env;

    await invoke(terminalChannels.create, { command: "node", cols: 80, cwd: "/repo", rows: 24 });
    vi.stubEnv("LANG", "pl_PL.UTF-8");
    await invoke(terminalChannels.create, { command: "node", cols: 80, cwd: "/repo", rows: 24 });
    vi.stubEnv("LANG", "");
    vi.stubEnv("LC_CTYPE", "UTF-8");
    await invoke(terminalChannels.create, { command: "node", cols: 80, cwd: "/repo", rows: 24 });

    expect(envOf(0).LANG).toBe("en_US.UTF-8");
    expect(envOf(1).LANG).toBe("pl_PL.UTF-8");
    expect(envOf(2).LANG).toBe("");
  });

  it("points only a claude session on a DeepSeek model at DeepSeek, with the key and without an Anthropic key", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "synthetic-deepseek-key");
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-anthropic-key");
    const spawn = vi.fn(() => new FakePty());
    registerTerminalIpc({ appOnlyEnvKeys: new Set(["DEEPSEEK_API_KEY"]), loadNodePty: async () => ({ spawn }) as never });
    const envOf = (call: number) => (spawn.mock.calls[call] as unknown as [string, string[], { env: Record<string, string> }])[2].env;

    await invoke(terminalChannels.create, { agentKind: "claude", command: "claude", args: ["--model", "deepseek-flash[1m]", "--", "hi"], cols: 80, cwd: "/repo", rows: 24 });
    await invoke(terminalChannels.create, { agentKind: "claude", command: "claude", args: ["--", "--model", "deepseek-flash"], cols: 80, cwd: "/repo", rows: 24 });

    expect(envOf(0)).toMatchObject({ ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic", ANTHROPIC_AUTH_TOKEN: "synthetic-deepseek-key" });
    expect(envOf(0)).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(envOf(0)).not.toHaveProperty("DEEPSEEK_API_KEY");
    expect(envOf(1)).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(envOf(1)).toMatchObject({ ANTHROPIC_API_KEY: "synthetic-anthropic-key" });

    vi.stubEnv("DEEPSEEK_API_KEY", "");
    await expect(invoke(terminalChannels.create, { agentKind: "claude", command: "claude", args: ["--model", "deepseek-flash[1m]"], cols: 80, cwd: "/repo", rows: 24 }))
      .rejects.toThrow("DEEPSEEK_API_KEY");
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("hands each agent the event log's environment and arguments after its own", async () => {
    const spawn = vi.fn(() => new FakePty());
    registerTerminalIpc({
      agentEvents: {
        clear: async () => {},
        close: async () => {},
        env: (session, command) => (command === "claude" ? { OTEL_LOGS_EXPORTER: "otlp", EVENT_SESSION: `${session.clientId}/${session.id}` } : {}),
        launchArgs: (session, command) => (command === "codex" ? ["-c", `otel.session=${session.clientId}/${session.id}`] : []),
        programStatus: () => {},
        workerStarted: () => {},
      },
      loadNodePty: async () => ({ spawn }) as never,
    });

    const claude = await invoke<{ id: string }>(terminalChannels.create, { clientId: "claude-1", command: "claude", cols: 80, cwd: "/repo", rows: 24 });
    const codex = await invoke<{ id: string }>(terminalChannels.create, { clientId: "codex-1", command: "codex", cols: 80, cwd: "/repo", rows: 24 });

    // The log gets the session's own key, which a resumed process keeps, as well as the process's id.
    const [claudeCall, codexCall] = spawn.mock.calls as unknown as Array<[string, string[], { env: Record<string, string> }]>;
    expect(claudeCall![2].env).toMatchObject({
      OTEL_LOGS_EXPORTER: "otlp",
      EVENT_SESSION: expect.stringMatching(new RegExp(`^claude-1\\.[0-9a-f]{8}/${claude.id}$`)),
    });
    expect(codexCall![1]).toEqual([
      ...CODEX_LAUNCH_ARGS,
      "-c",
      expect.stringMatching(new RegExp(`^otel\\.session=codex-1\\.[0-9a-f]{8}/${codex.id}$`)),
    ]);
    expect(codexCall![2].env).not.toHaveProperty("OTEL_LOGS_EXPORTER");
  });

  it("says it speaks OSC 7501 when asked, and records what an agent reports through it", async () => {
    const ptys: FakePty[] = [];
    const reports: unknown[] = [];
    registerTerminalIpc({
      agentEvents: {
        clear: async () => {},
        close: async () => {},
        env: () => ({}),
        launchArgs: () => [],
        programStatus: (session, agent, report) => reports.push([session.clientId, agent, report]),
        workerStarted: () => {},
      },
      loadNodePty: async () => ({ spawn: () => ptys[ptys.push(new FakePty()) - 1] }) as never,
    });
    await invoke(terminalChannels.create, { clientId: "claude-1", command: "claude", cols: 80, cwd: "/repo", rows: 24 });
    await invoke(terminalChannels.create, { clientId: "shell-1", cols: 80, cwd: "/repo", rows: 24 });
    const [claude, shell] = ptys;

    // Claude Code asks, then sends a device attributes query; the answer has to come first.
    claude!.onDataHandler?.("Welcome\x1b]75");
    claude!.onDataHandler?.("01;?\x07\x1b[c");
    expect(claude!.writes).toEqual(["\x1b]7501;?\x1b\\"]);
    claude!.onDataHandler?.("\x1b]7501;state=working:app=claude-code\x1b\\\x1b]7501;state=bogus\x07");
    expect(reports).toEqual([[expect.stringMatching(/^claude-1\./), "claude", { state: "working", app: "claude-code" }]]);

    // Any program may ask; only an agent's reports go on record.
    shell!.onDataHandler?.("\x1b]7501;?\x1b\\\x1b]7501;state=done\x07");
    expect(shell!.writes).toEqual(["\x1b]7501;?\x1b\\"]);
    expect(reports).toHaveLength(1);
  });

  it("keeps a session's event log key across a resume, but not for a later session under its id", async () => {
    const spawn = vi.fn(() => new FakePty());
    const snapshot = (clientId: string, eventLogKey?: string): PersistedTerminalSessionSnapshot => ({
      clientId,
      title: "Claude",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      ...(eventLogKey ? { eventLogKey } : {}),
    });
    configureTerminalPersistence(
      storeWithRestoredSessions([snapshot("claude-1", "claude-1.0a1b2c3d"), snapshot("claude-2")]),
      { debounceMs: 0 },
    );
    registerTerminalIpc({
      agentEvents: {
        clear: async () => {},
        close: async () => {},
        env: (session) => ({ EVENT_SESSION: session.clientId ?? "" }),
        launchArgs: () => [],
        programStatus: () => {},
        workerStarted: () => {},
      },
      loadNodePty: async () => ({ spawn }) as never,
    });
    await invoke(terminalChannels.list);
    const launch = async (clientId: string): Promise<string> => {
      await invoke(terminalChannels.create, { clientId, cols: 80, cwd: "/repo", rows: 24, source: "manual" });
      return (spawn.mock.lastCall as unknown as [string, string[], { env: Record<string, string> }])[2].env.EVENT_SESSION!;
    };

    const resumed = await launch("claude-1");
    expect(resumed).toBe("claude-1.0a1b2c3d");
    await expect(launch("claude-2")).resolves.toBe("claude-2");

    const live = (await invoke<TerminalListResult>(terminalChannels.list)).sessions.find((item) => item.clientId === "claude-1");
    emit(terminalChannels.kill, { id: live!.id });
    await invoke(terminalChannels.forget, { clientId: "claude-1" });

    const later = await launch("claude-1");
    expect(later).toMatch(/^claude-1\.[0-9a-f]{8}$/);
    expect(later).not.toBe(resumed);
  });

  it("reports whether terminal data is saved, which the agent event log follows", () => {
    applyTerminalPrivacyPolicyInMemory({ ...DEFAULT_DESKTOP_STATE.privacySettings, terminalScrollbackRetention: "off" });
    expect(savesTerminalData()).toBe(false);
    applyTerminalPrivacyPolicyInMemory({ ...DEFAULT_DESKTOP_STATE.privacySettings, terminalScrollbackRetention: "redactedTail" });
    expect(savesTerminalData()).toBe(true);
  });

  it.each([
    ["Clear", () => applyTerminalPrivacyPolicyInMemory({ ...DEFAULT_DESKTOP_STATE.privacySettings }, true)],
    [
      "retention off",
      () => applyTerminalPrivacyPolicyInMemory({ ...DEFAULT_DESKTOP_STATE.privacySettings, terminalScrollbackRetention: "off" }),
    ],
  ])("drops the exited terminal output and launch arguments on %s", async (_name, applyPolicy) => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, {
      args: ["PRIVATE_ARGUMENT"],
      clientId: "exited-private",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
    });
    pty.onDataHandler?.("PRIVATE_OUTPUT_BEFORE_CLEAR\n");
    pty.onExitHandler?.({ exitCode: 0 });

    applyPolicy();

    const reconciled = await invoke<{ state: string; snapshot: object; event: { exitCode: number } }>(
      "alfred:terminal:reconcile",
      { id: created.id, clientId: "exited-private" },
    );
    expect(reconciled.state).toBe("exited");
    expect(reconciled.event.exitCode).toBe(0);
    expect(JSON.stringify(reconciled.snapshot)).not.toMatch(/PRIVATE_OUTPUT_BEFORE_CLEAR|PRIVATE_ARGUMENT/);
  });

  it("does not keep output of a terminal that exits while retention is off", async () => {
    applyTerminalPrivacyPolicyInMemory({ ...DEFAULT_DESKTOP_STATE.privacySettings, terminalScrollbackRetention: "off" });
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "exits-off",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
    });
    pty.onDataHandler?.("PRIVATE_OUTPUT_WHILE_OFF\n");
    pty.onExitHandler?.({ exitCode: 1 });

    const snapshot = await invoke<object>(terminalChannels.snapshot, { id: created.id });
    expect(JSON.stringify(snapshot)).not.toContain("PRIVATE_OUTPUT_WHILE_OFF");
  });

  it("says macOS kept a session out of its folder when its last output says so", async () => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, {
      agentKind: "claude", clientId: "no-access", command: "claude", cols: 80, cwd: "/repo", rows: 24,
    });
    pty.onDataHandler?.("Can't read the current directory (EPERM). Start Claude Code from a different directory.\r\n");
    pty.onExitHandler?.({ exitCode: 1 });

    const reconciled = await invoke<{ event: TerminalExitEvent; snapshot: { activityEvents: Array<{ detail?: string }> } }>(
      terminalChannels.reconcile, { id: created.id, clientId: "no-access" },
    );
    expect(reconciled.event).toEqual({ id: created.id, clientId: "no-access", exitCode: 1, reason: "folder-access" });
    expect(reconciled.snapshot.activityEvents.at(-1)?.detail).toBe("macOS does not let Alfred read this folder (Privacy & Security, Files and Folders)");
  });

  it.each([false, true])("discards ended scrollback from persistence and the exit cache (retention off: %s)", async (retentionOff) => {
    const store = storeWithRestoredSessions([]);
    configureTerminalPersistence(store, { debounceMs: 0 });
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "discard-ended", command: "node", cols: 80, cwd: "/repo", rows: 24,
    });
    pty.onDataHandler?.("kept output");
    pty.onExitHandler?.({ exitCode: 1 });
    await expect(invoke(terminalChannels.snapshot, { id: created.id })).resolves.toMatchObject({ buffer: "kept output" });
    if (retentionOff) {
      applyTerminalPrivacyPolicyInMemory({ ...DEFAULT_DESKTOP_STATE.privacySettings, terminalScrollbackRetention: "off" });
    }
    await expect(invoke(terminalChannels.forget, { clientId: "discard-ended" })).resolves.toEqual({ ok: true });
    expect((await store.getState()).restoredTerminalSessions).toEqual([]);
    expect((await invoke<TerminalListResult>(terminalChannels.list)).restoredSessions).toEqual([]);
    await expect(invoke(terminalChannels.snapshot, { id: created.id })).resolves.toBeNull();
    await expect(invoke(terminalChannels.reconcile, { id: created.id })).resolves.toEqual({ state: "missing" });
  });

  it("keeps ended scrollback available when Discard persistence fails", async () => {
    const store = storeWithRestoredSessions([]);
    configureTerminalPersistence(store, { debounceMs: 0 });
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "discard-failure", command: "node", cols: 80, cwd: "/repo", rows: 24,
    });
    pty.onDataHandler?.("keep on failure");
    pty.onExitHandler?.({ exitCode: 1 });
    await flushTerminalPersistence();
    vi.mocked(store.updateState).mockRejectedValueOnce(new Error("disk full"));
    await expect(invoke(terminalChannels.forget, { clientId: "discard-failure" })).resolves.toEqual({ ok: false, error: "disk full" });
    expect((await store.getState()).restoredTerminalSessions).toEqual([expect.objectContaining({ clientId: "discard-failure" })]);
    await expect(invoke(terminalChannels.snapshot, { id: created.id })).resolves.toMatchObject({ buffer: "keep on failure" });
    await expect(invoke(terminalChannels.reconcile, { id: created.id })).resolves.toMatchObject({ state: "exited" });
  });

  it("makes the program holding the foreground repaint when a window attaches again", async () => {
    vi.useFakeTimers();
    try {
      const pty = new FakePty();
      registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
      const created = await invoke<{ id: string }>(terminalChannels.create, {
        clientId: "agent-reattach", cols: 80, cwd: "/repo", rows: 24,
      });
      const reconcile = () => invoke(terminalChannels.reconcile, { id: created.id, clientId: "agent-reattach" });

      // The shell at its prompt redraws nothing it has to.
      await reconcile();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pty.resized).toEqual([]);

      // A program that paints only what changed gets one row less and back, a gap apart, so it reads a new size.
      pty.process = "claude";
      await reconcile();
      expect(pty.resized).toEqual([{ cols: 80, rows: 23 }]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pty.resized).toEqual([{ cols: 80, rows: 23 }, { cols: 80, rows: 24 }]);

      // The size a reloaded window sends at once waits out the gap, or the program would never see a change.
      await reconcile();
      emit(terminalChannels.resize, { id: created.id, cols: 100, rows: 30 });
      expect(pty.resized.slice(2)).toEqual([{ cols: 80, rows: 23 }]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pty.resized.slice(2)).toEqual([{ cols: 80, rows: 23 }, { cols: 100, rows: 30 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles a terminal that exits before the renderer attaches its exit listener", async () => {
    vi.spyOn(Date, "now").mockReturnValue(5_000);
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "fast-exit",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
    });

    pty.onDataHandler?.("failed before attach\n");
    pty.onExitHandler?.({ exitCode: 0, signal: 9 });

    const reconciled = await invoke<{
      state: string;
      snapshot: { buffer: string; activityEvents?: Array<{ kind: string; title: string }> };
      event: { id: string; clientId?: string; exitCode: number; signal?: number };
    }>("alfred:terminal:reconcile", { id: created.id, clientId: "fast-exit" });

    expect(reconciled).toEqual({
      state: "exited",
      snapshot: expect.objectContaining({
        id: created.id,
        clientId: "fast-exit",
        buffer: "failed before attach\n",
        activityEvents: expect.arrayContaining([
          expect.objectContaining({
            kind: "lifecycle",
            title: "Process exited",
            detail: "Failed with exit code 137",
          }),
        ]),
      }),
      event: { id: created.id, clientId: "fast-exit", exitCode: 137, signal: 9 },
    });
    await expect(
      invoke<TerminalSnapshotResult>(terminalChannels.snapshot, { id: created.id }),
    ).resolves.toEqual(expect.objectContaining({ buffer: "failed before attach\n" }));

    const otherWindow = fakeWindow(2);
    liveWindows.push(otherWindow);
    await expect(
      invoke("alfred:terminal:reconcile", { id: created.id }, senderFor(otherWindow)),
    ).resolves.toEqual({ state: "missing" });
    await expect(
      invoke<TerminalSnapshotResult>(terminalChannels.snapshot, { id: created.id }, senderFor(otherWindow)),
    ).resolves.toBeNull();
  });

  it("keeps only the newest 64 terminal exit records available for reconciliation", async () => {
    const ptys: FakePty[] = [];
    const nodePty = {
      spawn: vi.fn(() => {
        const pty = new FakePty();
        ptys.push(pty);
        return pty;
      }),
    };
    registerTerminalIpc({ loadNodePty: async () => nodePty as never });
    const ids: string[] = [];

    for (let index = 0; index < 65; index += 1) {
      const created = await invoke<{ id: string }>(terminalChannels.create, {
        command: "node",
        cols: 80,
        cwd: "/repo",
        rows: 24,
      });
      ids.push(created.id);
      ptys[index]?.onExitHandler?.({ exitCode: index });
    }

    await expect(
      invoke("alfred:terminal:reconcile", { id: ids[0] }),
    ).resolves.toEqual({ state: "missing" });
    await expect(
      invoke("alfred:terminal:reconcile", { id: ids[64] }),
    ).resolves.toEqual(expect.objectContaining({
      state: "exited",
      event: expect.objectContaining({ id: ids[64], exitCode: 64 }),
    }));
  });

  it("does not reconcile a terminal that the user explicitly killed", async () => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, {
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
    });

    emit(terminalChannels.kill, { id: created.id });
    pty.onExitHandler?.({ exitCode: 0 });

    await expect(
      invoke("alfred:terminal:reconcile", { id: created.id }),
    ).resolves.toEqual({ state: "missing" });
  });

  it("reserves a client id while terminal creation is in flight", async () => {
    const loadPty = deferred<ReturnType<typeof fakeNodePty>>();
    const nodePty = fakeNodePty(new FakePty());
    registerTerminalIpc({ loadNodePty: async () => loadPty.promise as never });
    const request: TerminalCreateRequest = {
      clientId: "one-generation",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "manual",
    };

    const first = invoke(terminalChannels.create, request);
    const second = invoke(terminalChannels.create, request);
    loadPty.resolve(nodePty);

    const results = await Promise.allSettled([first, second]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((result) => result.status === "rejected")).toEqual(expect.objectContaining({
      reason: expect.objectContaining({ message: "Terminal client id is already active." }),
    }));
    expect(nodePty.spawn).toHaveBeenCalledTimes(1);
  });

  it("classifies a split approval once and sends the persisted event with terminal data", async () => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, {
      command: "node", cols: 80, cwd: "/repo", rows: 24,
    });

    pty.process = "node";
    pty.onDataHandler?.("Approval re");
    pty.onDataHandler?.("quired: apply patch?");

    const dataEvents = sentEvents.filter((event) => event.channel === terminalChannels.data);
    const emittedActivity = (dataEvents[1]?.payload as TerminalDataEvent).activities[0];
    const listed = await invoke<TerminalListResult>(terminalChannels.list);
    const persistedActivity = listed.sessions[0]?.activityEvents?.[0];

    expect(dataEvents[0]).toEqual({
      channel: terminalChannels.data,
      payload: { id: created.id, data: "Approval re", activities: [], at: expect.any(Number), shellBusy: true },
      windowId: 1,
    });
    expect(emittedActivity).toEqual(persistedActivity);
    expect(emittedActivity).toEqual(expect.objectContaining({
      id: expect.any(String),
      at: expect.any(Number),
      kind: "approval",
      title: "Waiting for approval",
      detail: "Approval required: apply patch?",
      payload: { type: "approval", prompt: "Approval required: apply patch?" },
    }));
  });

  it.each([
    { agentKind: "codex" as const, foregroundProcess: "node" },
    { agentKind: "claude" as const, foregroundProcess: "2.1.220" },
  ])("reports $agentKind with foreground process $foregroundProcess in terminal data and live snapshots", async ({
    agentKind,
    foregroundProcess,
  }) => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<TerminalCreateResult>(terminalChannels.create, {
      clientId: `manual-${agentKind}`,
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "manual",
    });

    emit(terminalChannels.write, { id: created.id, data: `${agentKind}\r` });
    pty.process = foregroundProcess;
    pty.onDataHandler?.("Ready\n");

    const dataEvent = sentEvents
      .filter((event) => event.channel === terminalChannels.data)
      .at(-1)?.payload;
    const listed = await invoke<TerminalListResult>(terminalChannels.list);

    expect(dataEvent).toMatchObject({
      id: created.id,
      clientId: `manual-${agentKind}`,
      foregroundAgentKind: agentKind,
    });
    expect(listed.sessions[0]).toMatchObject({ foregroundAgentKind: agentKind });

    pty.process = path.basename(created.shell);
    pty.onDataHandler?.("% ");

    const shellEvent = sentEvents
      .filter((event) => event.channel === terminalChannels.data)
      .at(-1)?.payload;
    const shellList = await invoke<TerminalListResult>(terminalChannels.list);
    expect(shellEvent).not.toHaveProperty("foregroundAgentKind");
    expect(shellList.sessions[0]).not.toHaveProperty("foregroundAgentKind");
  });

  it.each([
    ["recalled with the up arrow", "\x1b[A\r", "node /opt/homebrew/bin/codex", "codex"],
    ["completed with Tab", "cla\t\r", "/Users/sample/.local/bin/claude --resume", "claude"],
  ])("recognises an agent %s from its foreground process", async (_how, typed, args, agentKind) => {
    const pty = new FakePty();
    const inspectForegroundCommand = vi.fn(async () => args);
    registerTerminalIpc({ inspectForegroundCommand, loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<TerminalCreateResult>(terminalChannels.create, {
      clientId: "manual-1", cols: 80, cwd: "/repo", rows: 24, source: "manual",
    });

    emit(terminalChannels.write, { id: created.id, data: typed });
    pty.process = agentKind === "codex" ? "node" : "2.1.302";
    pty.onDataHandler?.("Starting\n");
    await vi.waitFor(() => expect(inspectForegroundCommand).toHaveBeenCalledOnce());

    await vi.waitFor(async () => {
      const listed = await invoke<TerminalListResult>(terminalChannels.list);
      expect(listed.sessions[0]).toMatchObject({ foregroundAgentKind: agentKind });
    });
    expect(sentEvents.filter((event) => event.channel === terminalChannels.data).at(-1)?.payload)
      .toMatchObject({ data: "", foregroundAgentKind: agentKind });
    // Asked once per foreground process, not on every chunk of its output.
    pty.onDataHandler?.("More output\n");
    expect(inspectForegroundCommand).toHaveBeenCalledOnce();
  });

  it("does not take a file named after an agent for the agent", async () => {
    const pty = new FakePty();
    registerTerminalIpc({
      inspectForegroundCommand: async () => "vim codex-notes.md",
      loadNodePty: async () => fakeNodePty(pty) as never,
    });
    const created = await invoke<TerminalCreateResult>(terminalChannels.create, {
      clientId: "manual-1", cols: 80, cwd: "/repo", rows: 24, source: "manual",
    });
    emit(terminalChannels.write, { id: created.id, data: "\x1b[A\r" });
    pty.process = "vim";
    pty.onDataHandler?.("~\n");
    await new Promise((resolve) => setTimeout(resolve, 10));

    const listed = await invoke<TerminalListResult>(terminalChannels.list);
    expect(listed.sessions[0]).not.toHaveProperty("foregroundAgentKind");
  });

  it("keeps a typed agent's kind on an update that carries only its signal", async () => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<TerminalCreateResult>(terminalChannels.create, {
      clientId: "manual-1", cols: 80, cwd: "/repo", rows: 24, source: "manual",
    });
    emit(terminalChannels.write, { id: created.id, data: "codex\r" });
    pty.process = "codex";
    pty.onDataHandler?.("\x1b]9;Approval requested: ls\x07");

    // Your answer clears Needs you with an update that has no output.
    emit(terminalChannels.write, { id: created.id, data: "y" });

    const update = sentEvents.filter((event) => event.channel === terminalChannels.data).at(-1)?.payload;
    expect(update).toMatchObject({ data: "", agentSignal: null, foregroundAgentKind: "codex" });
  });

  it("does not emit a classified activity suppressed as a duplicate", async () => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, {
      command: "node", cols: 80, cwd: "/repo", rows: 24,
    });

    pty.onDataHandler?.("Bash(\"pnpm test\")\n");
    pty.onDataHandler?.("Bash(\"pnpm test\")\n");

    const dataEvents = sentEvents.filter((event) => event.channel === terminalChannels.data);
    expect(dataEvents.at(-1)).toEqual({
      channel: terminalChannels.data,
      payload: { id: created.id, data: "Bash(\"pnpm test\")\n", activities: [], at: expect.any(Number) },
      windowId: 1,
    });
  });

  it("keeps same-chunk activity ids unique after the retained event cap", async () => {
    vi.spyOn(Date, "now").mockReturnValue(5_000);
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "manual-capped",
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
    });
    for (let index = 0; index < 40; index += 1) {
      pty.onDataHandler?.(`Bash("seed-${index}")\n`);
    }

    const overflowChunk = 'Bash("overflow-a")\nBash("overflow-b")\n';
    pty.onDataHandler?.(overflowChunk);

    const emitted = sentEvents
      .filter((event) => event.channel === terminalChannels.data)
      .at(-1)?.payload as TerminalDataEvent;
    const listed = await invoke<TerminalListResult>(terminalChannels.list);
    const retainedLatest = listed.sessions[0]?.activityEvents?.slice(-2);

    expect(emitted).toMatchObject({ id: created.id, data: overflowChunk });
    expect(emitted.activities.map((activity) => activity.detail)).toEqual([
      '"overflow-a"',
      '"overflow-b"',
    ]);
    expect([...new Set(emitted.activities.map((activity) => activity.id))]).toHaveLength(2);
    expect(emitted.activities).toEqual(retainedLatest);
    expect(listed.sessions[0]?.activityEvents).toHaveLength(40);
  });

  it("blocks unsafe terminal commands in the main process", async () => {
    const nodePty = fakeNodePty(new FakePty());
    registerTerminalIpc({ loadNodePty: async () => nodePty as never });

    await expect(
      invoke(terminalChannels.create, {
        args: ["-rf", "/"],
        command: "rm",
        cols: 80,
        cwd: "/repo",
        rows: 24,
      }),
    ).rejects.toThrow("Terminal command blocked: rm -rf detected.");

    expect(nodePty.spawn).not.toHaveBeenCalled();
  });

  it("blocks terminal cwd values outside registered workspaces, and the failed session can be discarded", async () => {
    const nodePty = fakeNodePty(new FakePty());
    registerTerminalIpc({
      allowedCwdRoots: async () => ["/repo"],
      loadNodePty: async () => nodePty as never,
    });

    await expect(
      invoke(terminalChannels.create, {
        clientId: "outside-start",
        command: "node",
        cols: 80,
        cwd: "/tmp/outside",
        rows: 24,
      }),
    ).rejects.toThrow("Terminal cwd is outside registered projects.");

    expect(nodePty.spawn).not.toHaveBeenCalled();
    await expect(invoke(terminalChannels.forget, { clientId: "outside-start" })).resolves.toEqual({ ok: true });
  });

  it("relaunches an exact saved manual cwd when its legacy workspace is no longer bound", async () => {
    const nodePty = fakeNodePty(new FakePty());
    const snapshot: PersistedTerminalSessionSnapshot = {
      clientId: "manual-legacy",
      title: "Legacy manual terminal",
      workspaceId: "W16",
      cwd: "/legacy/unbound/project",
      source: "manual",
      shell: "/bin/zsh",
      buffer: "saved transcript\n",
    };
    configureTerminalPersistence(storeWithRestoredSessions([snapshot]), { debounceMs: 0 });
    registerTerminalIpc({
      allowedCwdRoots: async () => ["/repo"],
      loadNodePty: async () => nodePty as never,
    });

    const created = await invoke<TerminalCreateResult>(terminalChannels.create, {
      clientId: snapshot.clientId,
      cols: 80,
      cwd: snapshot.cwd,
      rows: 24,
      source: snapshot.source,
      workspaceId: snapshot.workspaceId,
    });

    const relaunched = await invoke<TerminalSnapshotResult>(terminalChannels.snapshot, { id: created.id });

    expect(nodePty.spawn).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ cwd: snapshot.cwd }),
    );
    expect(relaunched?.buffer).toBe("saved transcript\n");
  });

  it.each(["codex", "claude"] as const)("persists a manually started %s session as resumable", async (agentKind) => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    const created = await invoke<TerminalCreateResult>(terminalChannels.create, {
      clientId: `manual-${agentKind}`,
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "manual",
      title: "Manual terminal",
    });
    emit(terminalChannels.write, { id: created.id, data: `${agentKind}\r` });
    pty.process = agentKind;
    pty.onDataHandler?.(`${agentKind} ready\n`);
    pty.onExitHandler?.({ exitCode: 0 });

    const listed = await invoke<TerminalListResult>(terminalChannels.list);
    expect(listed.restoredSessions).toContainEqual(expect.objectContaining({
      clientId: `manual-${agentKind}`,
      agentKind,
      command: agentKind,
      args: [],
      buffer: `${agentKind} ready\n`,
    }));
  });

  const savedConversation = "6f1c2a4e-8b1d-4c3e-9f2a-0d5e7b8c9a10";

  it.each([
    { agentKind: "codex" as const, args: ["resume", "--last"] },
    { agentKind: "claude" as const, args: ["--continue"] },
    {
      agentKind: "claude" as const,
      args: ["--resume", savedConversation],
      resumeTarget: { agentKind: "claude" as const, sessionId: savedConversation, source: "agent-hook" as const },
    },
  ])("resumes an exact saved $agentKind session ($args) when its legacy workspace is no longer bound", async ({
    agentKind,
    args,
    resumeTarget,
  }) => {
    const nodePty = fakeNodePty(new FakePty());
    const snapshot: PersistedTerminalSessionSnapshot = {
      clientId: `${agentKind}-legacy`,
      title: `${agentKind} legacy session`,
      workspaceId: "W16",
      cwd: "/legacy/unbound/project",
      source: "manual",
      agentKind,
      shell: agentKind,
      command: agentKind,
      args: ["original prompt"],
      ...(resumeTarget === undefined ? {} : { resumeTarget }),
      buffer: "saved transcript\n",
    };
    configureTerminalPersistence(storeWithRestoredSessions([snapshot]), { debounceMs: 0 });
    registerTerminalIpc({
      allowedCwdRoots: async () => ["/repo"],
      loadNodePty: async () => nodePty as never,
      requireLaunchTickets: true,
    });
    const request: TerminalCreateRequest = {
      agentKind,
      args,
      clientId: snapshot.clientId,
      cols: 80,
      command: agentKind,
      ...(snapshot.cwd === undefined ? {} : { cwd: snapshot.cwd }),
      rows: 24,
      source: snapshot.source,
      ...(snapshot.workspaceId === undefined ? {} : { workspaceId: snapshot.workspaceId }),
      ...(resumeTarget === undefined ? {} : { resumeTarget }),
    };

    const prepared = await invoke<{ launchTicketId: string }>(terminalChannels.prepareLaunch, request);
    await invoke(terminalChannels.create, { ...request, launchTicketId: prepared.launchTicketId });

    expect(nodePty.spawn).toHaveBeenCalledWith(
      agentKind,
      agentKind === "codex" ? [...CODEX_LAUNCH_ARGS, ...args] : args,
      expect.objectContaining({ cwd: snapshot.cwd }),
    );
  });

  it("does not let a saved Claude session outside the bound folders resume a different conversation", async () => {
    const snapshot: PersistedTerminalSessionSnapshot = {
      clientId: "claude-legacy",
      title: "Claude legacy session",
      workspaceId: "W16",
      cwd: "/legacy/unbound/project",
      source: "manual",
      agentKind: "claude",
      shell: "claude",
      command: "claude",
      args: [],
      resumeTarget: { agentKind: "claude", sessionId: savedConversation, source: "agent-hook" },
      buffer: "saved transcript\n",
    };
    configureTerminalPersistence(storeWithRestoredSessions([snapshot]), { debounceMs: 0 });
    registerTerminalIpc({
      allowedCwdRoots: async () => ["/repo"],
      loadNodePty: async () => fakeNodePty(new FakePty()) as never,
      requireLaunchTickets: true,
    });
    const other = "7a2d3b5f-9c2e-4d4f-8a3b-1e6f8c9dab21";

    await expect(invoke(terminalChannels.prepareLaunch, {
      agentKind: "claude",
      args: ["--resume", other],
      clientId: snapshot.clientId,
      cols: 80,
      command: "claude",
      cwd: snapshot.cwd,
      resumeTarget: { agentKind: "claude", sessionId: other, source: "agent-hook" },
      rows: 24,
      source: snapshot.source,
      workspaceId: snapshot.workspaceId,
    })).rejects.toThrow("Terminal cwd is outside registered projects.");
  });

  it("lets Codex report its turns through OSC 9 when the hook bridge is unavailable", async () => {
    const nodePty = fakeNodePty(new FakePty());
    registerTerminalIpc({ loadNodePty: async () => nodePty as never });
    const request = { clientId: "codex-1", cols: 80, command: "codex", cwd: "/repo", rows: 24 };

    const prepared = await invoke<{ launchTicketId: string }>(terminalChannels.prepareLaunch, request);
    await invoke(terminalChannels.create, { ...request, launchTicketId: prepared.launchTicketId });

    expect(nodePty.spawn).toHaveBeenCalledWith(
      "codex",
      [
        "-c", "tui.notifications=true", "-c", 'tui.notification_method="osc9"', "-c", 'tui.notification_condition="always"',
        "-c", "check_for_update_on_startup=false",
      ],
      expect.objectContaining({ cwd: "/repo" }),
    );
  });

  it("rejects terminal cwd when allowed roots are empty", async () => {
    const nodePty = fakeNodePty(new FakePty());
    registerTerminalIpc({
      allowedCwdRoots: async () => [],
      loadNodePty: async () => nodePty as never,
    });

    await expect(
      invoke(terminalChannels.create, {
        command: "node",
        cols: 80,
        cwd: "/private/etc",
        rows: 24,
      }),
    ).rejects.toThrow("Terminal cwd is outside registered projects.");

    expect(nodePty.spawn).not.toHaveBeenCalled();
  });

  it("blocks terminal cwd symlinks that resolve outside registered workspaces", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "alfred-terminal-cwd-"));
    const workspaceRoot = path.join(root, "workspace");
    const outsideRoot = path.join(root, "outside");
    const symlinkPath = path.join(workspaceRoot, "linked-outside");
    await fs.mkdir(workspaceRoot);
    await fs.mkdir(outsideRoot);
    await fs.symlink(outsideRoot, symlinkPath, "dir");
    const nodePty = fakeNodePty(new FakePty());
    registerTerminalIpc({
      allowedCwdRoots: async () => [workspaceRoot],
      loadNodePty: async () => nodePty as never,
    });

    try {
      await expect(
        invoke(terminalChannels.create, {
          command: "node",
          cols: 80,
          cwd: symlinkPath,
          rows: 24,
        }),
      ).rejects.toThrow("Terminal cwd is outside registered projects.");
      expect(nodePty.spawn).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { force: true, recursive: true });
    }
  });

  it("spawns using the canonical cwd after symlink validation", async () => {
    const fs = await import("node:fs/promises");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "alfred-terminal-cwd-"));
    const actual = path.join(root, "actual");
    const link = path.join(root, "link");
    await fs.mkdir(actual);
    await fs.symlink(actual, link, "dir");
    const canonicalLink = await fs.realpath(link);
    const nodePty = fakeNodePty(new FakePty());
    registerTerminalIpc({
      allowedCwdRoots: async () => [root],
      loadNodePty: async () => nodePty as never,
    });

    try {
      await invoke(terminalChannels.create, {
        command: "node",
        cols: 80,
        cwd: link,
        rows: 24,
      });

      expect(nodePty.spawn).toHaveBeenCalledWith(
        "node",
        [],
        expect.objectContaining({ cwd: canonicalLink }),
      );
    } finally {
      await fs.rm(root, { force: true, recursive: true });
    }
  });

  it("blocks custom renderer commands unless they are approved staged launches", async () => {
    const nodePty = fakeNodePty(new FakePty());
    registerTerminalIpc({
      isStagedCommandAllowed: async () => false,
      loadNodePty: async () => nodePty as never,
    });

    await expect(
      invoke(terminalChannels.create, {
        command: "python3",
        args: ["-c", "print('surprise')"],
        cols: 80,
        cwd: "/repo",
        rows: 24,
        source: "manual",
      }),
    ).rejects.toThrow("Terminal command is not approved for launch.");

    expect(nodePty.spawn).not.toHaveBeenCalled();
  });

  it("prepares an exact persisted restored command and consumes its launch ticket once", async () => {
    const pty = new FakePty();
    const nodePty = fakeNodePty(pty);
    const snapshot: PersistedTerminalSessionSnapshot = {
      clientId: "restored-manual",
      title: "Restored manual",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      command: "/bin/sh",
      args: ["-c", "/usr/bin/printf 'confirmed restore\\n'"],
      buffer: "saved transcript\n",
    };
    configureTerminalPersistence(storeWithRestoredSessions([snapshot]), { debounceMs: 0 });
    registerTerminalIpc({
      isStagedCommandAllowed: async () => false,
      loadNodePty: async () => nodePty as never,
      requireLaunchTickets: true,
    });
    const request: TerminalCreateRequest = {
      clientId: snapshot.clientId,
      ...(snapshot.command === undefined ? {} : { command: snapshot.command }),
      ...(snapshot.args === undefined ? {} : { args: snapshot.args }),
      cols: 80,
      ...(snapshot.cwd === undefined ? {} : { cwd: snapshot.cwd }),
      rows: 24,
      source: "manual",
    };

    const prepared = await invoke<{ launchTicketId: string }>(terminalChannels.prepareLaunch, request);
    await invoke(terminalChannels.create, { ...request, launchTicketId: prepared.launchTicketId });
    await expect(
      invoke(terminalChannels.create, { ...request, launchTicketId: prepared.launchTicketId }),
    ).rejects.toThrow("Terminal launch ticket is invalid or expired.");

    expect(nodePty.spawn).toHaveBeenCalledTimes(1);
    expect(nodePty.spawn).toHaveBeenCalledWith(
      snapshot.command,
      snapshot.args,
      expect.objectContaining({ cwd: "/repo" }),
    );
  });

  it("rejects an exact persisted restored command when the cwd differs", async () => {
    const snapshot: PersistedTerminalSessionSnapshot = {
      clientId: "restored-manual",
      title: "Restored manual",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      command: "/bin/sh",
      args: ["-c", "/usr/bin/printf 'confirmed restore\\n'"],
      buffer: "saved transcript\n",
    };
    configureTerminalPersistence(storeWithRestoredSessions([snapshot]), { debounceMs: 0 });
    registerTerminalIpc({
      isStagedCommandAllowed: async () => false,
      requireLaunchTickets: true,
    });

    await expect(
      invoke(terminalChannels.prepareLaunch, {
        clientId: snapshot.clientId,
        command: snapshot.command,
        args: snapshot.args,
        cols: 80,
        cwd: "/tmp/alfred-scratch",
        rows: 24,
        source: "manual",
      }),
    ).rejects.toThrow("Terminal command is not approved for launch.");
  });

  it("keeps only one concurrent prepared authorization redeemable for one restored client", async () => {
    const nodePty = fakeNodePty(new FakePty());
    const snapshot: PersistedTerminalSessionSnapshot = {
      clientId: "restored-manual",
      title: "Restored manual",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      command: "/bin/sh",
      args: ["-c", "/usr/bin/printf 'confirmed restore\\n'"],
      buffer: "saved transcript\n",
    };
    configureTerminalPersistence(storeWithRestoredSessions([snapshot]), { debounceMs: 0 });
    registerTerminalIpc({
      isStagedCommandAllowed: async () => false,
      loadNodePty: async () => nodePty as never,
      requireLaunchTickets: true,
    });
    const request: TerminalCreateRequest = {
      clientId: snapshot.clientId,
      ...(snapshot.command === undefined ? {} : { command: snapshot.command }),
      ...(snapshot.args === undefined ? {} : { args: snapshot.args }),
      cols: 80,
      ...(snapshot.cwd === undefined ? {} : { cwd: snapshot.cwd }),
      rows: 24,
      source: "manual",
    };

    const [first, second] = await Promise.all([
      invoke<{ launchTicketId: string }>(terminalChannels.prepareLaunch, request),
      invoke<{ launchTicketId: string }>(terminalChannels.prepareLaunch, request),
    ]);

    const redemptions = await Promise.allSettled([
      invoke(terminalChannels.create, { ...request, launchTicketId: first.launchTicketId }),
      invoke(terminalChannels.create, { ...request, launchTicketId: second.launchTicketId }),
    ]);

    expect(redemptions.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(redemptions.find(({ status }) => status === "rejected")).toEqual(expect.objectContaining({
      reason: expect.objectContaining({ message: "Terminal launch ticket is invalid or expired." }),
    }));
    expect(nodePty.spawn).toHaveBeenCalledTimes(1);
  });

  it("rejects a restored authorization redeemed after that client becomes live", async () => {
    const loadPty = deferred<ReturnType<typeof fakeNodePty>>();
    const nodePty = fakeNodePty(new FakePty());
    const snapshot: PersistedTerminalSessionSnapshot = {
      clientId: "restored-manual",
      title: "Restored manual",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      command: "/bin/sh",
      args: ["-c", "/usr/bin/printf 'confirmed restore\\n'"],
      buffer: "saved transcript\n",
    };
    configureTerminalPersistence(storeWithRestoredSessions([snapshot]), { debounceMs: 0 });
    registerTerminalIpc({
      isStagedCommandAllowed: async () => false,
      loadNodePty: async () => loadPty.promise as never,
      requireLaunchTickets: true,
    });
    const request: TerminalCreateRequest = {
      clientId: snapshot.clientId,
      ...(snapshot.command === undefined ? {} : { command: snapshot.command }),
      ...(snapshot.args === undefined ? {} : { args: snapshot.args }),
      cols: 80,
      ...(snapshot.cwd === undefined ? {} : { cwd: snapshot.cwd }),
      rows: 24,
      source: "manual",
    };

    const first = await invoke<{ launchTicketId: string }>(terminalChannels.prepareLaunch, request);
    const firstCreate = invoke(terminalChannels.create, { ...request, launchTicketId: first.launchTicketId });
    const second = await invoke<{ launchTicketId: string }>(terminalChannels.prepareLaunch, request);
    loadPty.resolve(nodePty);
    await firstCreate;

    await expect(
      invoke(terminalChannels.create, { ...request, launchTicketId: second.launchTicketId }),
    ).rejects.toThrow("Terminal launch ticket is invalid or expired.");
    expect(nodePty.spawn).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "command",
      request: { command: "/usr/bin/printf", args: ["persisted\\n"], clientId: "restored-manual" },
    },
    {
      name: "args",
      request: { command: "/bin/sh", args: ["-c", "/usr/bin/printf 'changed\\n'"], clientId: "restored-manual" },
    },
    {
      name: "clientId",
      request: { command: "/bin/sh", args: ["-c", "/usr/bin/printf 'persisted\\n'"], clientId: "other" },
    },
  ])("rejects a persisted restored launch with mismatched $name", async ({ request }) => {
    const snapshot: PersistedTerminalSessionSnapshot = {
      clientId: "restored-manual",
      title: "Restored manual",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      command: "/bin/sh",
      args: ["-c", "/usr/bin/printf 'persisted\\n'"],
      buffer: "saved transcript\n",
    };
    const nodePty = fakeNodePty(new FakePty());
    configureTerminalPersistence(storeWithRestoredSessions([snapshot]), { debounceMs: 0 });
    registerTerminalIpc({
      isStagedCommandAllowed: async () => false,
      loadNodePty: async () => nodePty as never,
      requireLaunchTickets: true,
    });

    await expect(
      invoke(terminalChannels.prepareLaunch, {
        ...request,
        cols: 80,
        cwd: "/repo",
        rows: 24,
        source: "manual",
      }),
    ).rejects.toThrow("Terminal command is not approved for launch.");
    expect(nodePty.spawn).not.toHaveBeenCalled();
  });

  it("rejects a restored-looking launch when main has no persisted snapshot", async () => {
    const nodePty = fakeNodePty(new FakePty());
    configureTerminalPersistence(storeWithRestoredSessions([]), { debounceMs: 0 });
    registerTerminalIpc({
      isStagedCommandAllowed: async () => false,
      loadNodePty: async () => nodePty as never,
      requireLaunchTickets: true,
    });

    await expect(
      invoke(terminalChannels.prepareLaunch, {
        clientId: "restored-manual",
        command: "/bin/sh",
        args: ["-c", "/usr/bin/printf 'persisted\\n'"],
        cols: 80,
        cwd: "/repo",
        rows: 24,
        source: "manual",
      }),
    ).rejects.toThrow("Terminal command is not approved for launch.");
    expect(nodePty.spawn).not.toHaveBeenCalled();
  });

  it("requires a one-time launch ticket for agent commands when ticket enforcement is enabled", async () => {
    const nodePty = fakeNodePty(new FakePty());
    registerTerminalIpc({
      loadNodePty: async () => nodePty as never,
      requireLaunchTickets: true,
    });

    await expect(
      invoke(terminalChannels.create, {
        agentKind: "codex",
        clientId: "codex-1",
        command: "codex",
        cols: 80,
        cwd: "/repo",
        rows: 24,
        source: "manual",
      }),
    ).rejects.toThrow("Terminal launch ticket is required.");

    expect(nodePty.spawn).not.toHaveBeenCalled();
  });

  it("consumes a launch ticket once and rejects mismatched cwd reuse", async () => {
    const nodePty = fakeNodePty(new FakePty());
    registerTerminalIpc({
      allowedCwdRoots: async () => ["/repo"],
      loadNodePty: async () => nodePty as never,
      requireLaunchTickets: true,
    });
    const request: TerminalCreateRequest = {
      agentKind: "codex",
      clientId: "codex-1",
      command: "codex",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "manual",
    };

    const prepared = await invoke<{ launchTicketId: string }>(terminalChannels.prepareLaunch, request);
    await invoke(terminalChannels.create, { ...request, launchTicketId: prepared.launchTicketId });
    await expect(
      invoke(terminalChannels.create, { ...request, launchTicketId: prepared.launchTicketId }),
    ).rejects.toThrow("Terminal launch ticket is invalid or expired.");

    const second = await invoke<{ launchTicketId: string }>(terminalChannels.prepareLaunch, request);
    await expect(
      invoke(terminalChannels.create, { ...request, cwd: "/repo/other", launchTicketId: second.launchTicketId }),
    ).rejects.toThrow("Terminal launch ticket does not match this request.");
  });

  it("accepts launch tickets for symlinked cwd and spawns with the canonical cwd", async () => {
    const fs = await import("node:fs/promises");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "alfred-terminal-ticket-cwd-"));
    const actual = path.join(root, "actual");
    const link = path.join(root, "link");
    await fs.mkdir(actual);
    await fs.symlink(actual, link, "dir");
    const canonicalLink = await fs.realpath(link);
    const nodePty = fakeNodePty(new FakePty());
    registerTerminalIpc({
      allowedCwdRoots: async () => [root],
      loadNodePty: async () => nodePty as never,
      requireLaunchTickets: true,
    });
    const request: TerminalCreateRequest = {
      agentKind: "codex",
      clientId: "codex-link",
      command: "codex",
      cols: 80,
      cwd: link,
      rows: 24,
      source: "manual",
    };

    try {
      const prepared = await invoke<{ launchTicketId: string }>(terminalChannels.prepareLaunch, request);
      const created = await invoke<{ cwd: string }>(terminalChannels.create, {
        ...request,
        launchTicketId: prepared.launchTicketId,
      });

      expect(created.cwd).toBe(canonicalLink);
      expect(nodePty.spawn).toHaveBeenCalledWith(
        "codex",
        [...CODEX_LAUNCH_ARGS],
        expect.objectContaining({ cwd: canonicalLink }),
      );
    } finally {
      await fs.rm(root, { force: true, recursive: true });
    }
  });

  it("allows custom Alfred commands only when the staged plan store approves them", async () => {
    const pty = new FakePty();
    const nodePty = fakeNodePty(pty);
    const isStagedCommandAllowed = vi.fn(async () => true);
    registerTerminalIpc({
      isStagedCommandAllowed,
      loadNodePty: async () => nodePty as never,
    });

    await invoke(terminalChannels.create, {
      command: "pnpm",
      args: ["test"],
      clientId: "alfred-1",
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "alfred",
    });

    expect(isStagedCommandAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ command: "pnpm", args: ["test"], clientId: "alfred-1" }),
    );
    expect(nodePty.spawn).toHaveBeenCalledWith("pnpm", ["test"], expect.objectContaining({ cwd: "/repo" }));
  });

  it("starts scratch terminal sessions without a bound workspace cwd", async () => {
    const pty = new FakePty();
    const nodePty = fakeNodePty(pty);
    vi.stubEnv("ALFRED_DESKTOP_WORKSPACE_CWD", "/tmp/alfred-scratch");
    registerTerminalIpc({ loadNodePty: async () => nodePty as never });
    const fs = await import("node:fs/promises");
    const expectedCwd = path.join(await fs.realpath("/tmp"), "alfred-scratch");

    const created = await invoke<{ cwd: string }>(terminalChannels.create, {
      command: "node",
      cols: 80,
      rows: 24,
    });

    expect(nodePty.spawn).toHaveBeenCalledWith(
      "node",
      [],
      expect.objectContaining({ cols: 80, cwd: expectedCwd, rows: 24 }),
    );
    expect(created.cwd).toBe(expectedCwd);
  });

  it("uses an app-owned scratch root instead of Desktop or Home when cwd is omitted", async () => {
    const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "alfred-terminal-scratch-"));
    const canonicalTemporaryDirectory = await fs.realpath(temporaryDirectory);
    const scratchRootPath = path.join(temporaryDirectory, "userData", "scratch");
    const expectedCanonicalCwd = path.join(canonicalTemporaryDirectory, "userData", "scratch", "alfred-A");
    const pty = new FakePty();
    const nodePty = fakeNodePty(pty);
    registerTerminalIpc({
      allowedCwdRoots: async () => [scratchRootPath],
      loadNodePty: async () => nodePty as never,
      scratchRootPath,
    });

    try {
      const created = await invoke<{ cwd: string }>(terminalChannels.create, {
        cols: 80,
        rows: 24,
        workspaceId: "A",
      });

      expect(created.cwd).toBe(expectedCanonicalCwd);
      expect(nodePty.spawn).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ cwd: expectedCanonicalCwd }),
      );
    } finally {
      await fs.rm(temporaryDirectory, { force: true, recursive: true });
    }
  });

  it("creates app-owned scratch cwd before spawning an agent", async () => {
    const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "alfred-terminal-scratch-"));
    const canonicalTemporaryDirectory = await fs.realpath(temporaryDirectory);
    const scratchRootPath = path.join(temporaryDirectory, "userData", "scratch");
    const expectedCanonicalCwd = path.join(canonicalTemporaryDirectory, "userData", "scratch", "alfred-W13");
    const pty = new FakePty();
    const nodePty = {
      spawn: vi.fn((_command: string, _args: string[], options: { cwd?: string }) => {
        expect(options.cwd).toBe(expectedCanonicalCwd);
        expect(existsSync(expectedCanonicalCwd)).toBe(true);
        return pty;
      }),
    };
    registerTerminalIpc({
      allowedCwdRoots: async () => [scratchRootPath],
      loadNodePty: async () => nodePty as never,
      scratchRootPath,
    });

    try {
      await invoke(terminalChannels.create, {
        agentKind: "codex",
        command: "codex",
        cols: 80,
        rows: 24,
        workspaceId: "W13",
      });

      expect(nodePty.spawn).toHaveBeenCalledWith(
        "codex",
        [...CODEX_LAUNCH_ARGS],
        expect.objectContaining({ cwd: expectedCanonicalCwd }),
      );
    } finally {
      await fs.rm(temporaryDirectory, { force: true, recursive: true });
    }
  });

  it("rejects Forget for a live session and keeps it running", async () => {
    registerTerminalIpc({
      loadNodePty: async () => fakeNodePty(new FakePty()) as never,
    });
    await invoke(terminalChannels.create, {
      clientId: "live",
      cols: 80,
      cwd: "/repo",
      rows: 24,
    });

    await expect(invoke(terminalChannels.forget, { clientId: "live" })).resolves.toEqual({
      ok: false,
      error: "Close the live session before forgetting it.",
    });
    expect((await invoke<TerminalListResult>(terminalChannels.list)).sessions).toHaveLength(1);
  });

  it("rejects Forget while a create holds the client lifecycle reservation", async () => {
    const loadPty = deferred<ReturnType<typeof fakeNodePty>>();
    const loadNodePty = vi.fn(async () => loadPty.promise as never);
    configureTerminalPersistence(storeWithRestoredSessions([{
      clientId: "racing-client",
      title: "Racing session",
      source: "alfred",
      agentKind: "codex",
      cwd: "/repo",
    }]), { debounceMs: 0 });
    registerTerminalIpc({ loadNodePty });

    const creating = invoke(terminalChannels.create, {
      clientId: "racing-client",
      cols: 80,
      cwd: "/repo",
      rows: 24,
    });
    await vi.waitFor(() => expect(loadNodePty).toHaveBeenCalledOnce());

    await expect(invoke(terminalChannels.forget, { clientId: "racing-client" })).resolves.toEqual({
      ok: false,
      error: "Session lifecycle operation is already in progress.",
    });

    loadPty.resolve(fakeNodePty(new FakePty()));
    await expect(creating).resolves.toEqual(expect.objectContaining({ clientId: "racing-client" }));
  });

  it("rejects Forget while a restored launch ticket reserves the client id", async () => {
    const snapshot: PersistedTerminalSessionSnapshot = {
      clientId: "prepared-client",
      title: "Prepared recovery",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/sh",
      command: "/bin/sh",
      args: ["-c", "/usr/bin/printf prepared\\n"],
    };
    const nodePty = fakeNodePty(new FakePty());
    configureTerminalPersistence(storeWithRestoredSessions([snapshot]), { debounceMs: 0 });
    registerTerminalIpc({
      isStagedCommandAllowed: async () => false,
      loadNodePty: async () => nodePty as never,
      requireLaunchTickets: true,
    });
    const request: TerminalCreateRequest = {
      clientId: snapshot.clientId,
      ...(snapshot.command === undefined ? {} : { command: snapshot.command }),
      ...(snapshot.args === undefined ? {} : { args: snapshot.args }),
      cols: 80,
      ...(snapshot.cwd === undefined ? {} : { cwd: snapshot.cwd }),
      rows: 24,
      source: "manual",
    };

    const prepared = await invoke<{ launchTicketId: string }>(terminalChannels.prepareLaunch, request);
    await expect(invoke(terminalChannels.forget, { clientId: snapshot.clientId })).resolves.toEqual({
      ok: false,
      error: "Session lifecycle operation is already in progress.",
    });

    await expect(invoke(terminalChannels.create, {
      ...request,
      launchTicketId: prepared.launchTicketId,
    })).resolves.toEqual(expect.objectContaining({ clientId: snapshot.clientId }));
  });

  it("forgets a saved session", async () => {
    configureTerminalPersistence(storeWithRestoredSessions([{
      clientId: "saved",
      title: "Saved session",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
    }]), { debounceMs: 0 });
    registerTerminalIpc();

    await expect(invoke(terminalChannels.forget, { clientId: "saved" })).resolves.toEqual({ ok: true });
    expect((await invoke<TerminalListResult>(terminalChannels.list)).restoredSessions).toEqual([]);
  });

  it("normalizes stale Alfred prompt flags before spawning agent sessions", async () => {
    const pty = new FakePty();
    const nodePty = fakeNodePty(pty);
    registerTerminalIpc({ loadNodePty: async () => nodePty as never });

    const created = await invoke<{ args: string[] }>(terminalChannels.create, {
      agentKind: "codex",
      clientId: "alfred-1",
      command: "codex",
      args: ["--prompt", "Review the backend"],
      cols: 80,
      cwd: "/repo",
      rows: 24,
      source: "alfred",
      title: "Codex review",
    });

    expect(nodePty.spawn).toHaveBeenCalledWith(
      "codex",
      [...CODEX_LAUNCH_ARGS, "Review the backend"],
      expect.objectContaining({ cwd: "/repo" }),
    );
    expect(created.args).toEqual(["Review the backend"]);
  });

  it("supports write, resize, kill, and session count", async () => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    const created = await invoke<{ id: string }>(terminalChannels.create, {
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
    });

    expect(getTerminalSessionCount()).toBe(1);
    emit(terminalChannels.write, { id: created.id, data: "echo ok\r" });
    emit(terminalChannels.resize, { id: created.id, cols: 100, rows: 32 });
    emit(terminalChannels.kill, { id: created.id });

    expect(pty.writes).toEqual(["echo ok\r"]);
    expect(pty.resized).toEqual([{ cols: 100, rows: 32 }]);
    expect(pty.killed).toBe(true);
    expect(getTerminalSessionCount()).toBe(0);
  });

  it("ignores a resize that lands after the PTY closed and before it reports exit", async () => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, {
      command: "node",
      cols: 80,
      cwd: "/repo",
      rows: 24,
    });
    const resize = () => emit(terminalChannels.resize, { id: created.id, cols: 100, rows: 32 });

    pty.resize = () => { throw new Error("ioctl(2) failed, EBADF"); };
    expect(resize).not.toThrow();

    pty.resize = () => { throw new Error("ioctl(2) failed, EINVAL"); };
    expect(resize).toThrow("EINVAL");
  });

  it("returns a fresh owned terminal snapshot for renderer reattach", async () => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    const created = await invoke<{ id: string }>(terminalChannels.create, {
      clientId: "manual-snapshot",
      cwd: "/repo",
      cols: 80,
      rows: 24,
      command: "zsh",
    });

    pty.onDataHandler?.("fresh output after unmount\n");

    const snapshot = await invoke<TerminalSnapshotResult>(terminalChannels.snapshot, { id: created.id });

    expect(snapshot?.id).toBe(created.id);
    expect(snapshot?.buffer).toBe("fresh output after unmount\n");
    expect(snapshot?.clientId).toBe("manual-snapshot");
  });

  it("does not return snapshots to a window that does not own the terminal", async () => {
    const ownerWindow = fakeWindow(1);
    const otherWindow = fakeWindow(999);
    liveWindows = [ownerWindow, otherWindow];
    const ownerSender = senderFor(ownerWindow);
    const otherSender = senderFor(otherWindow);
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    const created = await invoke<{ id: string }>(
      terminalChannels.create,
      {
        clientId: "manual-owned",
        cwd: "/repo",
        cols: 80,
        rows: 24,
        command: "zsh",
      },
      ownerSender,
    );

    const snapshot = await invoke<TerminalSnapshotResult>(terminalChannels.snapshot, { id: created.id }, otherSender);

    expect(snapshot).toBeNull();
  });

  it("rejects terminal operations from a different live window", async () => {
    const ownerWindow = fakeWindow(1);
    const otherWindow = fakeWindow(2);
    liveWindows = [ownerWindow, otherWindow];
    const ownerSender = senderFor(ownerWindow);
    const otherSender = senderFor(otherWindow);
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    const created = await invoke<{ id: string }>(
      terminalChannels.create,
      { command: "node", cols: 80, cwd: "/repo", rows: 24 },
      ownerSender,
    );
    const otherList = await invoke<{ sessions: Array<{ id: string }> }>(terminalChannels.list, undefined, otherSender);
    emit(terminalChannels.write, { id: created.id, data: "stolen\r" }, otherSender);
    emit(terminalChannels.resize, { id: created.id, cols: 120, rows: 40 }, otherSender);
    emit(terminalChannels.kill, { id: created.id }, otherSender);

    expect(otherList.sessions).toEqual([]);
    expect(pty.writes).toEqual([]);
    expect(pty.resized).toEqual([]);
    expect(pty.killed).toBe(false);
    expect(getTerminalSessionCount()).toBe(1);
  });

  it("ignores a write that carries no text", async () => {
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
    const created = await invoke<{ id: string }>(terminalChannels.create, { command: "node", cols: 80, cwd: "/repo", rows: 24 });

    emit(terminalChannels.write, { id: created.id, data: 42 });
    emit(terminalChannels.write, null);

    expect(pty.writes).toEqual([]);
  });

  it("does not let another window forget a live session by client id", async () => {
    const ownerWindow = fakeWindow(1);
    const otherWindow = fakeWindow(2);
    liveWindows = [ownerWindow, otherWindow];
    const ownerSender = senderFor(ownerWindow);
    const otherSender = senderFor(otherWindow);
    const pty = new FakePty();
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    await invoke(
      terminalChannels.create,
      {
        agentKind: "codex",
        clientId: "codex-1",
        command: "codex",
        cols: 80,
        cwd: "/repo",
        rows: 24,
        source: "alfred",
        title: "Codex review",
      },
      ownerSender,
    );
    pty.onDataHandler?.("snapshot exists\n");

    await expect(invoke(terminalChannels.forget, { clientId: "codex-1" }, otherSender))
      .resolves.toEqual({ ok: false, error: "Session not found." });

    expect(getTerminalSessionCount()).toBe(1);
  });

  it("reattaches sessions to a new window when the original owner is gone", async () => {
    const oldWindow = fakeWindow(1);
    const newWindow = fakeWindow(2);
    const oldSender = senderFor(oldWindow);
    const newSender = senderFor(newWindow);
    const pty = new FakePty();
    liveWindows = [oldWindow];
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });

    const created = await invoke<{ id: string }>(
      terminalChannels.create,
      { command: "node", cols: 80, cwd: "/repo", rows: 24 },
      oldSender,
    );
    liveWindows = [newWindow];
    const listed = await invoke<{ sessions: Array<{ id: string }> }>(terminalChannels.list, undefined, newSender);
    pty.process = "node";
    pty.onDataHandler?.("after reattach\n");
    emit(terminalChannels.write, { id: created.id, data: "ok\r" }, newSender);

    expect(listed.sessions).toEqual([expect.objectContaining({ id: created.id })]);
    expect(sentEvents).toContainEqual({
      channel: terminalChannels.data,
      payload: { id: created.id, data: "after reattach\n", activities: [], at: expect.any(Number), shellBusy: true },
      windowId: 2,
    });
    expect(pty.writes).toEqual(["ok\r"]);
  });

  it("rejects create requests without an owning window", async () => {
    registerTerminalIpc({ loadNodePty: async () => fakeNodePty(new FakePty()) as never });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);

    await expect(
      invoke(terminalChannels.create, { command: "node", cols: 80, rows: 24 }),
    ).rejects.toThrow("Terminal session requires an owning window.");
    expect(getTerminalSessionCount()).toBe(0);
  });

  describe("agent state signals", () => {
    type Listener = (
      sessionId: string,
      update: { activity?: SessionActivityInput; answer?: string; detail?: string; resumed?: true; state: "working" | "needs-you" | "your-turn" },
      transcriptPath?: string,
      conversationId?: string,
    ) => void;

    type ToolHandler = (sessionId: string, tool: string, args: unknown, signal: AbortSignal) => Promise<unknown>;

    function fakeBridge() {
      let listener: Listener | null = null;
      let toolHandler: ToolHandler | null = null;
      return {
        bridge: {
          close: async () => {},
          env: (sessionId: string) => ({ ALFRED_HOOK_SOCKET: "/tmp/alfred.sock", ALFRED_SESSION_ID: sessionId }),
          launchArgs: vi.fn((command: string | undefined, _session?: { id: string; worker: boolean }) =>
            command === "claude" ? ["--settings", "/tmp/hooks.json"] : command === "codex" ? ["-c", "tui.notifications=true"] : []),
          setListener: (next: Listener | null) => {
            listener = next;
          },
          setToolHandler: (next: ToolHandler | null) => {
            toolHandler = next;
          },
        },
        fire: (sessionId: string, update: Parameters<Listener>[1], transcriptPath?: string, conversationId?: string) =>
          listener?.(sessionId, update, transcriptPath, conversationId),
        callTool: (sessionId: string, tool: string, args: unknown, signal = new AbortController().signal) =>
          toolHandler!(sessionId, tool, args, signal),
      };
    }

    const lastDataEvent = () => sentEvents.filter((event) => event.channel === terminalChannels.data).at(-1)?.payload as
      | Record<string, unknown>
      | undefined;

    describe("the agent's name for the conversation", () => {
      const conversationId = "11111111-2222-4333-8444-555555555555";
      let home: string;
      let transcriptPath: string;

      beforeEach(async () => {
        home = await fs.mkdtemp(path.join(os.tmpdir(), "alfred-agent-titles-"));
        vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(home, "claude"));
        vi.stubEnv("CODEX_HOME", path.join(home, "codex"));
        const projectDir = path.join(home, "claude", "projects", "-repo-my-app");
        await fs.mkdir(projectDir, { recursive: true });
        transcriptPath = path.join(projectDir, `${conversationId}.jsonl`);
        await fs.writeFile(transcriptPath, `${JSON.stringify({ type: "ai-title", aiTitle: "Fix the retry loop" })}\n`);
      });

      afterEach(() => fs.rm(home, { recursive: true, force: true }));

      const startClaude = async (bridge: ReturnType<typeof fakeBridge>["bridge"]) => {
        registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => fakeNodePty(new FakePty()) as never });
        return invoke<{ id: string }>(terminalChannels.create, {
          agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo/my_app", rows: 24, title: "Fix it",
        });
      };
      const snapshotTitles = async () => (await invoke<{ sessions: Array<{ title: string }> }>(terminalChannels.list)).sessions.map((session) => session.title);

      it("takes it at the end of a turn and follows a later rename there", async () => {
        const { bridge, fire } = fakeBridge();
        const { id } = await startClaude(bridge);

        fire(id, { state: "working" }, transcriptPath, conversationId);
        expect(lastDataEvent()).not.toHaveProperty("agentTitle");

        fire(id, { state: "your-turn" }, transcriptPath, conversationId);
        await vi.waitFor(() => expect(lastDataEvent()).toMatchObject({ agentTitle: "Fix the retry loop" }));
        expect(await snapshotTitles()).toEqual(["Fix the retry loop"]);

        await fs.appendFile(transcriptPath, `${JSON.stringify({ type: "custom-title", customTitle: "Retry work" })}\n`);
        fire(id, { state: "your-turn" }, transcriptPath, conversationId);
        await vi.waitFor(() => expect(lastDataEvent()).toMatchObject({ agentTitle: "Retry work" }));
      });

      it("counts the conversation's edits and finds the worktree it works in at the end of a turn", async () => {
        const worktree = await fs.realpath(await fs.mkdtemp(path.join(home, "worktree-")));
        execFileSync("git", ["-C", worktree, "init", "-b", "fix"]);
        execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-C", worktree, "commit", "--allow-empty", "-m", "first"]);
        await fs.appendFile(transcriptPath, `${JSON.stringify({ cwd: worktree, gitBranch: "main", toolUseResult: { filePath: `${worktree}/a.ts`, structuredPatch: [{ lines: ["-old", "+new", "+newer"] }] } })}\n`);
        const { bridge, fire } = fakeBridge();
        const { id } = await startClaude(bridge);

        fire(id, { state: "working" }, transcriptPath, conversationId);
        expect(sentEvents.some((event) => (event.payload as Record<string, unknown>).changeStats)).toBe(false);

        fire(id, { state: "your-turn" }, transcriptPath, conversationId);
        await vi.waitFor(() => expect(sentEvents.map((event) => (event.payload as Record<string, unknown>).changeStats))
          .toContainEqual({ additions: 2, deletions: 1 }));
        await vi.waitFor(() => expect(lastDataEvent()).toMatchObject({ workTree: { root: worktree, branch: "fix" } }));
        expect(sentEvents.map((event) => (event.payload as Record<string, unknown>).changedFiles))
          .toContainEqual([{ path: `${worktree}/a.ts`, additions: 2, deletions: 1 }]);
        const { sessions } = await invoke<{ sessions: Array<{ changeStats?: unknown; workTree?: unknown }> }>(terminalChannels.list);
        expect(sessions[0]).toMatchObject({
          changeStats: { additions: 2, deletions: 1 },
          changedFiles: [{ path: `${worktree}/a.ts`, additions: 2, deletions: 1 }],
          workTree: { root: worktree, branch: "fix" },
        });
      });

      it("keeps a Preview note back once the agent works in another folder than when it was pointed at", async () => {
        const repo = await fs.realpath(await fs.mkdtemp(path.join(home, "repo-")));
        const worktree = path.join(repo, "fix");
        for (const folder of [repo, worktree]) {
          execFileSync("git", ["init", folder]);
          execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-C", folder, "commit", "--allow-empty", "-m", "first"]);
        }
        await fs.mkdir(path.join(repo, "app"));
        const { bridge, fire } = fakeBridge();
        const pty = new FakePty();
        registerTerminalIpc({ agentSignals: bridge, allowedCwdRoots: async () => [repo], loadNodePty: async () => fakeNodePty(pty) as never });
        const { id } = await invoke<{ id: string }>(terminalChannels.create, {
          agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: path.join(repo, "app"), rows: 24,
        });
        pty.onDataHandler?.("\x1b[?2004h");
        const sender = senderFor(liveWindows[0]!) as Electron.WebContents;
        const target = pointTargetFor(sender, id);
        const paste = () => pastePreviewNote(sender, id, target, "note");
        const editIn = async (folder: string) => {
          await fs.appendFile(transcriptPath, `${JSON.stringify({ cwd: folder, toolUseResult: { filePath: `${folder}/a.ts`, structuredPatch: [{ lines: ["+new"] }] } })}\n`);
          fire(id, { state: "your-turn" }, transcriptPath, conversationId);
          await vi.waitFor(() => expect(lastDataEvent()).toMatchObject({ workTree: { root: folder } }));
        };

        // Learning which repository the folder belongs to is no move.
        await editIn(repo);
        expect(paste()).toBe("pasted");
        await editIn(worktree);
        expect(paste()).toBe("moved");
        expect(pty.writes).toEqual(["\x1b[200~note\x1b[201~"]);
      });

      it("counts edits while the agent keeps working, as its transcript grows", async () => {
        const { bridge, fire } = fakeBridge();
        const { id } = await startClaude(bridge);
        fire(id, { state: "working" }, transcriptPath, conversationId);

        // Claude Code writes the edit after the hook that reported it; no hook follows until its next tool.
        await fs.appendFile(transcriptPath, `${JSON.stringify({ toolUseResult: { type: "create", filePath: "/repo/out/chart.html", content: "<p>", structuredPatch: [] } })}\n`);
        await vi.waitFor(() => expect(sentEvents.map((event) => (event.payload as Record<string, unknown>).changedFiles))
          .toContainEqual([{ path: "/repo/out/chart.html", additions: 1, deletions: 0, added: true }]));
      });

      it("reads a Codex conversation's latest name from its index", async () => {
        await fs.mkdir(path.join(home, "codex"), { recursive: true });
        await fs.writeFile(path.join(home, "codex", "session_index.jsonl"), [
          JSON.stringify({ id: conversationId, thread_name: "First name" }),
          JSON.stringify({ id: conversationId, thread_name: "\u001b[31mSecond\u001b[0m name" }),
        ].join("\n"));
        const { bridge, fire } = fakeBridge();
        registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => fakeNodePty(new FakePty()) as never });
        const { id } = await invoke<{ id: string }>(terminalChannels.create, {
          agentKind: "codex", clientId: "codex-1", cols: 80, command: "codex", cwd: "/repo", rows: 24,
        });

        fire(id, { state: "your-turn" }, undefined, conversationId);
        await vi.waitFor(() => expect(lastDataEvent()).toMatchObject({ agentTitle: "Second name" }));
      });

      it("keeps the name you gave, across a restart too", async () => {
        const { bridge, fire } = fakeBridge();
        const ptys = [new FakePty(), new FakePty(), new FakePty()];
        const unused = [...ptys];
        registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => fakeNodePty(unused.shift()!) as never });
        const launch = { agentKind: "claude", cols: 80, command: "claude", cwd: "/repo/my_app", rows: 24 };
        const { id } = await invoke<{ id: string }>(terminalChannels.create, { ...launch, clientId: "claude-1", title: "Fix it" });
        const other = await invoke<{ id: string }>(terminalChannels.create, { ...launch, clientId: "claude-2", title: "Other" });
        const finishTurn = async (sessionId: string) => {
          sentEvents.length = 0;
          fire(sessionId, { state: "your-turn" }, transcriptPath, conversationId);
          fire(other.id, { state: "your-turn" }, transcriptPath, conversationId);
          await vi.waitFor(() => expect(lastDataEvent()).toMatchObject({ id: other.id, agentTitle: "Fix the retry loop" }));
          await invoke(terminalChannels.rename, { clientId: "claude-2", title: "Other" });
        };

        await invoke(terminalChannels.rename, { clientId: "claude-1", title: "My name", byYou: true });
        await finishTurn(id);
        expect(await snapshotTitles()).toContain("My name");

        ptys[0]!.onExitHandler?.({ exitCode: 0 });
        const restarted = await invoke<{ id: string }>(terminalChannels.create, { ...launch, clientId: "claude-1", title: "My name" });
        await finishTurn(restarted.id);
        expect(await snapshotTitles()).toContain("My name");
      });

      it("a title that is not yours does not stop it", async () => {
        const { bridge, fire } = fakeBridge();
        const { id } = await startClaude(bridge);
        await invoke(terminalChannels.rename, { clientId: "claude-1", title: "From the first prompt" });

        fire(id, { state: "your-turn" }, transcriptPath, conversationId);
        await vi.waitFor(() => expect(lastDataEvent()).toMatchObject({ agentTitle: "Fix the retry loop" }));
      });

      it("names sessions asleep from an earlier launch, except one you named", async () => {
        const resumeTarget = { agentKind: "claude", sessionId: conversationId, source: "agent-hook" } as const;
        const asleep = { source: "manual", agentKind: "claude", command: "claude", cwd: "/repo/my_app", shell: "/bin/zsh", resumeTarget } as const;
        const state: DesktopStateSnapshot = {
          ...DEFAULT_DESKTOP_STATE,
          restoredTerminalSessions: [
            { ...asleep, clientId: "claude-1", title: "Old prompt" },
            { ...asleep, clientId: "claude-2", title: "My name", namedByYou: true },
            { ...asleep, clientId: "claude-3", title: "Gone", resumeTarget: { ...resumeTarget, sessionId: "99999999-2222-4333-8444-555555555555" } },
          ],
        };
        configureTerminalPersistence({
          ...persistedStateStoreMethods(() => state),
          getState: vi.fn(async () => state),
          setState: vi.fn(async () => state),
          updateState: vi.fn(async () => state),
        }, { debounceMs: 0 });
        registerTerminalIpc({ loadNodePty: async () => fakeNodePty(new FakePty()) as never });

        const { restoredSessions } = await invoke<{ restoredSessions: Array<{ title: string }> }>(terminalChannels.list);

        expect(restoredSessions.map((session) => session.title)).toEqual(["Fix the retry loop", "My name", "Gone"]);
      });
    });

    it("launches Claude with hooks and turns hook events into signals that input can clear", async () => {
      const { bridge, fire } = fakeBridge();
      const pty = new FakePty();
      const nodePty = fakeNodePty(pty);
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => nodePty as never });

      const created = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude",
        args: ["--resume"],
        clientId: "claude-1",
        cols: 80,
        command: "claude",
        cwd: "/repo",
        rows: 24,
      });

      expect(nodePty.spawn).toHaveBeenCalledWith(
        "claude",
        ["--settings", "/tmp/hooks.json", "--resume"],
        expect.objectContaining({
          env: expect.objectContaining({ ALFRED_HOOK_SOCKET: "/tmp/alfred.sock", ALFRED_SESSION_ID: created.id }),
        }),
      );

      fire(created.id, { state: "needs-you", detail: "Bash: ls" });
      expect(lastDataEvent()).toMatchObject({
        data: "",
        agentSignal: { state: "needs-you", source: "hook", detail: "Bash: ls" },
        activities: [expect.objectContaining({ kind: "approval", detail: "Bash: ls" })],
      });

      // Your answer also settles the prompt, so the quiet that follows does not read as a prompt left waiting.
      emit(terminalChannels.write, { id: created.id, data: "\r" });
      expect(lastDataEvent()).toMatchObject({
        data: "",
        agentSignal: null,
        activities: [expect.objectContaining({ kind: "lifecycle", title: "Prompt answered" })],
      });

      fire(created.id, { state: "your-turn" });
      emit(terminalChannels.write, { id: created.id, data: "h" });
      expect(lastDataEvent()).toMatchObject({ agentSignal: { state: "your-turn", source: "hook" } });

      // The answer a turn ended with takes the approval's place as the latest activity.
      fire(created.id, { state: "your-turn", detail: "Created hello world.txt on the desktop." });
      expect(lastDataEvent()).toMatchObject({
        agentSignal: { state: "your-turn", source: "hook", detail: "Created hello world.txt on the desktop." },
        activities: [expect.objectContaining({ kind: "output", detail: "Created hello world.txt on the desktop." })],
      });
    });

    it("marks a worker its orchestrator started in the event log", async () => {
      const { bridge, callTool } = fakeBridge();
      const marked: unknown[] = [];
      const agentEvents = {
        clear: async () => {}, close: async () => {}, env: () => ({}), launchArgs: () => [], programStatus: () => {},
        workerStarted: (session: { clientId?: string | undefined }, agent: string) => marked.push([session.clientId, agent]),
      };
      registerTerminalIpc({ agentEvents, agentSignals: bridge, loadNodePty: async () => ({ spawn: () => new FakePty() }) as never });
      const lead = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24,
      });
      const starting = callTool(lead.id, "start_worker", { agent: "claude", prompt: "Run the tests" });
      const request = sentEvents.find((event) => event.channel === terminalChannels.workerRequest)?.payload as TerminalWorkerRequest;
      emit(terminalChannels.workerReply, { requestId: request.requestId, clientId: "claude-2", title: "Claude" });
      await starting;
      await invoke(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-2", cols: 80, command: "claude", cwd: "/repo", parentClientId: "claude-1", rows: 24,
      });
      // A worker you add yourself is yours: its messages are yours.
      await invoke(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-3", cols: 80, command: "claude", cwd: "/repo", parentClientId: "claude-1", rows: 24,
      });

      expect(marked).toEqual([[expect.stringMatching(/^claude-2\./), "claude"]]);
    });

    it("ends a hooked Claude's Working when Claude reports it is back at its prompt, and trusts nothing else it reports", async () => {
      const { bridge, fire, callTool } = fakeBridge();
      const ptys: FakePty[] = [];
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => ({ spawn: () => ptys[ptys.push(new FakePty()) - 1] }) as never });
      const lead = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24,
      });
      const starting = callTool(lead.id, "start_worker", { agent: "claude", prompt: "Run the tests" });
      const request = sentEvents.find((event) => event.channel === terminalChannels.workerRequest)?.payload as TerminalWorkerRequest;
      emit(terminalChannels.workerReply, { requestId: request.requestId, clientId: "claude-2", title: "Claude" });
      await starting;
      const worker = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-2", cols: 80, command: "claude", cwd: "/repo", parentClientId: "claude-1", rows: 24,
      });
      const pty = ptys[1]!;
      const report = (fields: string) => pty.onDataHandler?.(`\x1b]7501;${fields}\x1b\\`);
      const signals = () => sentEvents.filter((event) => event.channel === terminalChannels.data)
        .map((event) => (event.payload as { agentSignal?: unknown }).agentSignal).filter((signal) => signal !== undefined);

      // Esc: no Stop hook follows, only the report.
      fire(worker.id, { state: "working" });
      report("state=working:app=claude-code");
      report("state=idle:app=claude-code");
      expect(lastDataEvent()).toMatchObject({ agentSignal: { state: "your-turn", source: "program-status" } });
      // The orchestrator still reads its worker's turns from hooks, but a restart cuts nothing short.
      await expect(callTool(lead.id, "read_worker", { worker_id: "claude-2" })).resolves.toMatchObject({ state: "working" });
      expect(restartBlockers()).toEqual([]);
      fire(worker.id, { state: "working" });
      expect(restartBlockers()).toEqual([expect.stringContaining("(working)")]);

      // At its prompt with a shell in the background, Claude still says working.
      fire(worker.id, { state: "your-turn", detail: "Started the dev server." });
      const before = signals().length;
      report(`state=working:app=claude-code:msg=${Buffer.from("1 shell still running").toString("base64")}`);
      report("state=done:app=claude-code");
      // A sub-task's end, an end while an approval waits, and a Codex or hookless Claude report change nothing either.
      fire(worker.id, { state: "working" });
      report("state=done:id=task-1:app=claude-code");
      fire(worker.id, { state: "needs-you", detail: "Bash: rm" });
      report("state=idle:app=claude-code");
      expect(signals().slice(before)).toEqual([
        expect.objectContaining({ state: "working", source: "hook" }),
        expect.objectContaining({ state: "needs-you", source: "hook" }),
      ]);

      // A rejected approval: your key clears Needs you, and only the report says the turn ended.
      emit(terminalChannels.write, { id: worker.id, data: "\x1b" });
      expect(lastDataEvent()).toMatchObject({ agentSignal: null });
      report("state=idle:app=claude-code");
      expect(lastDataEvent()).toMatchObject({ agentSignal: { state: "your-turn", source: "program-status" } });

      // After a Stop hook ends a turn, a report has nothing left to end, even once you typed.
      fire(worker.id, { state: "working" });
      fire(worker.id, { state: "your-turn" });
      const afterStop = signals().length;
      report("state=idle:app=claude-code");
      expect(signals()).toHaveLength(afterStop);
    });

    it("follows Gemini's turns, title and conversation through its status reports", async () => {
      const conversation = "affd4071-9160-4a90-9ab2-daf87e2fbe01";
      const pty = Object.assign(new FakePty(), { pid: 4242 });
      const inspectGeminiConversation = vi.fn(async () => conversation);
      registerTerminalIpc({ inspectGeminiConversation, loadNodePty: async () => ({ spawn: () => pty }) as never });
      const session = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "gemini", args: ["-i", "Fix it"], clientId: "gemini-1", cols: 80, command: "agy", cwd: "/repo", rows: 24,
      });
      const base64 = (text: string) => Buffer.from(text).toString("base64");
      const report = (fields: string) => pty.onDataHandler?.(`\x1b]7501;${fields}:app=antigravity\x1b\\`);
      const signals = () => sentEvents.filter((event) => event.channel === terminalChannels.data)
        .map((event) => (event.payload as { agentSignal?: { state: string; detail?: string } | null }).agentSignal)
        .filter((signal) => signal !== undefined)
        .map((signal) => signal && [signal.state, signal.detail]);

      // Reading the saved login is not a wait; a folder to trust is, and trusting it ends no turn.
      report(`state=blocked:kind=auth:msg=${base64("Sign in required")}`);
      report("state=idle");
      expect(signals()).toEqual([]);
      report(`state=blocked:kind=permission:msg=${base64("Trust this folder?")}`);
      report("state=idle");
      expect(signals()).toEqual([["needs-you", "Trust this folder?"], null]);

      const before = signals().length;
      report(`state=working:title=${base64("Fix the build")}`);
      report(`state=blocked:kind=question:msg=${base64("Which file?")}`);
      report("state=working");
      report(`state=done:msg=${base64("Fixed [a.ts](file:///repo/a.ts) and `b`.")}`);
      // Back at its prompt after the turn: the answer stays.
      report("state=idle");
      expect(signals().slice(before)).toEqual([
        ["working", undefined], ["needs-you", "Which file?"], ["working", undefined], ["your-turn", "Fixed a.ts and b."],
      ]);

      // Esc ends a turn with idle alone.
      report("state=working");
      report("state=idle");
      expect(signals().at(-1)).toEqual(["your-turn", undefined]);

      await vi.waitFor(() => expect(sentEvents.map((event) => event.payload)).toContainEqual(expect.objectContaining({
        resumeTarget: { agentKind: "gemini", sessionId: conversation, source: "agent-hook" },
      })));
      expect(inspectGeminiConversation).toHaveBeenCalledWith(4242);
      expect(sentEvents.map((event) => event.payload)).toContainEqual(expect.objectContaining({ id: session.id, agentTitle: "Fix the build" }));
    });

    it("starts Gemini in a worktree Alfred makes, and resumes it there", async () => {
      const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "alfred-gemini-launch-")));
      try {
        const project = path.join(folder, "project");
        const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args]);
        git("init", "-q", "-b", "main", project);
        git("-C", project, "commit", "-q", "--allow-empty", "-m", "first");
        const ptys: FakePty[] = [];
        const spawn = vi.fn(() => ptys[ptys.push(new FakePty()) - 1]!);
        registerTerminalIpc({ allowedCwdRoots: async () => [project], loadNodePty: async () => ({ spawn }) as never, workTreesPath: path.join(folder, "worktrees") });
        const launch = { agentKind: "gemini", clientId: "gemini-1", cols: 80, command: "agy", cwd: project, rows: 24, source: "manual" };
        const started = await invoke<{ cwd: string }>(terminalChannels.create, { ...launch, args: ["--worktree", "-i", "Fix it"] });
        const call = (index: number) => spawn.mock.calls[index] as unknown as [string, string[], { cwd: string }];

        expect(call(0).slice(0, 2)).toEqual(["agy", ["-i", "Fix it"]]);
        ptys[0]!.onDataHandler?.("\x1b[c\x1b[?2026$p\x1b]11;?\x07\x1b[1mready\x1b[m");
        expect(call(0)[2].cwd).toMatch(new RegExp(`^${path.join(folder, "worktrees", "project")}/gemini-`));
        expect(started.cwd).toBe(project);

        ptys[0]!.onExitHandler?.({ exitCode: 0 });
        await invoke(terminalChannels.create, { ...launch, args: ["--continue"] });
        // The old process's questions are gone from what the window draws again, or the terminal would answer them to the new one.
        const { sessions } = await invoke<{ sessions: Array<{ buffer: string }> }>(terminalChannels.list);
        expect(sessions[0]!.buffer).toBe("\x1b[1mready\x1b[m");
        // Resumed without a message, it waits for yours as soon as its prompt is drawn.
        ptys[1]!.onDataHandler?.("\x1b]7501;state=idle:app=antigravity\x1b\\");
        expect(lastDataEvent()).toMatchObject({ agentSignal: { state: "your-turn" } });
        expect(call(1)[1]).toEqual(["--continue"]);
        expect(call(1)[2].cwd).toBe(call(0)[2].cwd);
      } finally {
        await fs.rm(folder, { recursive: true, force: true });
      }
    });

    it("leaves Codex and a Claude without hooks to their own signals when they report through OSC 7501", async () => {
      const { bridge, fire } = fakeBridge();
      const ptys: FakePty[] = [];
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => ({ spawn: () => ptys[ptys.push(new FakePty()) - 1] }) as never });
      const codex = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "codex", clientId: "codex-1", cols: 80, command: "codex", cwd: "/repo", rows: 24,
      });
      // Claude whose hooks never reach Alfred, with a message you sent.
      const claude = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24,
      });
      emit(terminalChannels.write, { id: claude.id, data: "hi" });
      emit(terminalChannels.write, { id: claude.id, data: "\r" });
      fire(codex.id, { state: "working" });
      for (const pty of ptys) pty.onDataHandler?.("\x1b]7501;state=working\x1b\\\x1b]7501;state=idle\x1b\\");
      expect(sentEvents.filter((event) => event.channel === terminalChannels.data)
        .map((event) => (event.payload as { agentSignal?: unknown }).agentSignal).filter((signal) => signal !== undefined))
        .toEqual([expect.objectContaining({ state: "working", source: "hook" })]);
    });

    it("remembers the conversation an agent's hooks name, so Resume can reopen that one", async () => {
      const first = "6f1c2a4e-8b1d-4c3e-9f2a-0d5e7b8c9a10";
      const second = "7a2d3b5f-9c2e-4d4f-8a3b-1e6f8c9dab21";
      let state: DesktopStateSnapshot = { ...DEFAULT_DESKTOP_STATE, restoredTerminalSessions: [] };
      const store: PersistedDesktopStateStore = {
        ...persistedStateStoreMethods(() => state),
        getState: vi.fn(async () => state),
        setState: vi.fn(async (next) => { state = next; return state; }),
        updateState: vi.fn(async (updater) => { state = await updater(state); return state; }),
      };
      configureTerminalPersistence(store, { debounceMs: 0 });
      const { bridge, fire } = fakeBridge();
      const nodePty = { spawn: vi.fn(() => new FakePty()) };
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => nodePty as never });
      const claude = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24,
      });
      const shell = await invoke<{ id: string }>(terminalChannels.create, { clientId: "shell-1", cols: 80, cwd: "/repo", rows: 24 });

      fire(claude.id, { state: "your-turn" }, undefined, first);
      expect(lastDataEvent()).toMatchObject({ resumeTarget: { agentKind: "claude", sessionId: first, source: "agent-hook" } });
      await flushTerminalPersistence();
      expect(state.restoredTerminalSessions.find((session) => session.clientId === "claude-1")?.resumeTarget)
        .toEqual({ agentKind: "claude", sessionId: first, source: "agent-hook" });

      // /clear starts another conversation in the same terminal; the newest one is the one to resume.
      fire(claude.id, { state: "your-turn" }, undefined, second);
      await flushTerminalPersistence();
      expect(state.restoredTerminalSessions.find((session) => session.clientId === "claude-1")?.resumeTarget?.sessionId).toBe(second);

      // The same conversation again is not news.
      fire(claude.id, { state: "working" }, undefined, second);
      expect(lastDataEvent()).not.toHaveProperty("resumeTarget");

      // A shell is not an agent, whatever reaches its socket.
      fire(shell.id, { state: "your-turn" }, undefined, first);
      expect(lastDataEvent()).not.toHaveProperty("resumeTarget");
    });

    it("adds an orchestrator's worker through its window and answers its tools from the worker's hooks", async () => {
      const { bridge, fire, callTool } = fakeBridge();
      const leadPty = new FakePty();
      const workerPty = new FakePty();
      const nodePty = { spawn: vi.fn().mockReturnValueOnce(leadPty).mockReturnValueOnce(workerPty) };
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => nodePty as never });
      const lead = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24,
      });
      expect(bridge.launchArgs).toHaveBeenLastCalledWith("claude", { id: lead.id, worker: false });

      // The window adds the worker under its parent and answers; the worker's terminal starts after that.
      const starting = callTool(lead.id, "start_worker", { agent: "codex", prompt: "Run the typecheck" });
      const request = sentEvents.find((event) => event.channel === terminalChannels.workerRequest)?.payload as TerminalWorkerRequest;
      expect(request).toMatchObject({ parentClientId: "claude-1", agent: "codex", prompt: "Run the typecheck" });
      emit(terminalChannels.workerReply, { requestId: request.requestId, clientId: "codex-1", title: "Codex" });
      await expect(starting).resolves.toEqual({ worker_id: "codex-1", title: "Codex", state: "starting" });
      await expect(callTool(lead.id, "list_workers", {})).resolves.toEqual({
        workers: [{ worker_id: "codex-1", title: "Codex", agent: "codex", state: "starting" }],
      });

      const worker = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "codex", args: ["--", "Run the typecheck"], clientId: "codex-1", cols: 80, command: "codex", cwd: "/repo",
        parentClientId: "claude-1", rows: 24, title: "Codex",
      });
      expect(bridge.launchArgs).toHaveBeenLastCalledWith("codex", { id: worker.id, worker: true });
      await expect(callTool(worker.id, "list_workers", {})).rejects.toThrow(/cannot start or run workers/);

      // A Codex notification alone cannot tell its prompt from an approval menu, where Enter would answer.
      workerPty.onDataHandler?.("\x1b]9;Typecheck passed\x07");
      await expect(callTool(lead.id, "read_worker", { worker_id: "codex-1" })).resolves.toMatchObject({ state: "your turn" });
      await expect(callTool(lead.id, "send_to_worker", { worker_id: "codex-1", message: "Next" })).rejects.toThrow(/does not run Alfred's hooks/);
      expect(workerPty.writes).toEqual([]);

      fire(worker.id, { state: "working" });
      const waiting = callTool(lead.id, "wait_for_worker", { worker_id: "codex-1" });
      fire(worker.id, { state: "your-turn", detail: "Typecheck passed.", answer: "Typecheck passed.\nNo errors." });
      await expect(waiting).resolves.toMatchObject({ state: "your turn", last_answer: "Typecheck passed.\nNo errors." });

      // Pasted as typed text: an escape or a Ctrl+C inside the message cannot end the paste or press a key.
      await expect(callTool(lead.id, "send_to_worker", { worker_id: "codex-1", message: "Now lint\x1b[201~\x03 it\r\nthanks" }))
        .resolves.toEqual({ worker_id: "codex-1", sent: true, state: "working" });
      const labelled = '\x1b[200~Message from your orchestrator, Alfred session "Manual terminal" (not from the user):\n\nNow lint[201~ it\nthanks\x1b[201~';
      expect(workerPty.writes).toEqual([labelled]);
      await vi.waitFor(() => expect(workerPty.writes).toEqual([labelled, "\r"]));
      await expect(callTool(lead.id, "send_to_worker", { worker_id: "codex-1", message: "Again" })).rejects.toThrow(/is working/);

      workerPty.onExitHandler?.({ exitCode: 0 });
      await expect(callTool(lead.id, "list_workers", {})).resolves.toMatchObject({
        workers: [{ worker_id: "codex-1", state: "ended", last_answer: "Typecheck passed.\nNo errors." }],
      });
    });

    describe("a note pointed at in Preview", () => {
      const NOTE = "Move the date\n\nElement: div.card";
      const PASTED = `\x1b[200~${NOTE}\x1b[201~`;
      const sender = () => senderFor(liveWindows[0]!) as Electron.WebContents;

      async function startTarget(request: Partial<TerminalCreateRequest> = { agentKind: "claude", command: "claude" }) {
        const { bridge, fire } = fakeBridge();
        const pty = new FakePty();
        registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => fakeNodePty(pty) as never });
        const { id, shell } = await invoke<TerminalCreateResult>(terminalChannels.create, { clientId: "claude-1", cols: 80, cwd: "/repo", rows: 24, ...request });
        pty.onDataHandler?.("\x1b[?2004h");
        const target = pointTargetFor(sender(), id);
        return { fire, id, pty, shell, paste: (note = NOTE) => pastePreviewNote(sender(), id, target, note) };
      }

      it("keeps literal file context at the intended prompt and refuses unsafe input", async () => {
        const { id, fire, pty } = await startTarget();
        const paste = (text: string, folder = "/repo") => invoke(terminalChannels.pasteContext, { id, folder, agentKind: "claude", text });
        expect(await paste("draft", "/other-tree")).toBe("moved");
        expect(await invoke(terminalChannels.pasteContext, { id, folder: "/repo", agentKind: "codex", text: "draft" })).toBe("ended");
        expect(await paste("line 1\r\nline 2\x1b[201~\x03\x9b")).toBe("pasted");
        pty.onDataHandler?.("\x1b[?2004l");
        expect(await paste("line 1\nline 2")).toBe("unsafe");
        expect(await paste("note:two words")).toBe("pasted");
        fire(id, { state: "needs-you" });
        expect(await paste("yes")).toBe("waiting");
        expect(pty.writes).toEqual(["\x1b[200~line 1\nline 2[201~\x1b[201~", "note:two words"]);
        pty.onExitHandler?.({ exitCode: 1 });
        expect(await paste("later")).toBe("ended");
      });

      it("takes back a paste once, and only before anything is typed after it", async () => {
        const { id, fire, pty } = await startTarget();
        const paste = () => invoke(terminalChannels.pasteContext, { id, folder: "/repo", agentKind: "claude", text: "two\nlines" });
        const undo = () => emit(terminalChannels.undoPaste, { id });
        const undone = () => pty.writes.filter(data => data === "\x1f").length;
        undo();
        expect(undone()).toBe(0);
        await paste();
        undo();
        undo();
        expect(undone()).toBe(1);
        expect(restartBlockers()).toEqual(["Manual terminal (your draft)"]);
        emit(terminalChannels.write, { id, data: "\x1b[200~your own paste\x1b[201~" });
        undo();
        expect(undone()).toBe(2);
        await paste();
        emit(terminalChannels.write, { id, data: "x" });
        undo();
        await paste();
        fire(id, { state: "needs-you" });
        undo();
        expect(undone()).toBe(2);
      });

      it("is pasted and never submitted, beside a draft or not, and counts as a draft itself", async () => {
        vi.useFakeTimers();
        try {
          const { fire, id, pty, paste } = await startTarget();
          fire(id, { state: "your-turn" });
          expect(paste("Move\x1b[201~\x03 it\r\nthanks")).toBe("pasted");
          await vi.runAllTimersAsync();
          expect(pty.writes).toEqual(["\x1b[200~Move[201~ it\nthanks\x1b[201~"]);
          expect(restartBlockers()).toEqual(["Manual terminal (your draft)"]);

          emit(terminalChannels.write, { id, data: "half a sentence" });
          expect(paste()).toBe("pasted");
          await vi.runAllTimersAsync();
          expect(pty.writes.slice(1)).toEqual(["half a sentence", PASTED]);
        } finally {
          vi.useRealTimers();
        }
      });

      it("is not pasted once the process it was meant for ended, even with its session resumed", async () => {
        const { pty, paste } = await startTarget();
        pty.onExitHandler?.({ exitCode: 0 });
        expect(paste()).toBe("ended");
        await invoke(terminalChannels.create, { agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24 });
        pty.onDataHandler?.("\x1b[?2004h");
        expect(paste()).toBe("ended");
        expect(pty.writes).toEqual([]);
      });

      it("is not pasted into the shell its agent has quit to", async () => {
        const { id, pty, shell } = await startTarget({});
        emit(terminalChannels.write, { id, data: "claude\r" });
        pty.process = "2.1.285";
        pty.onDataHandler?.("claude ready");
        const target = pointTargetFor(sender(), id);
        expect(pastePreviewNote(sender(), id, target, NOTE)).toBe("pasted");
        pty.process = path.basename(shell);
        expect(pastePreviewNote(sender(), id, target, NOTE)).toBe("ended");
        // The same when it had quit before the pick.
        expect(pastePreviewNote(sender(), id, pointTargetFor(sender(), id), NOTE)).toBe("ended");
        expect(pty.writes).toEqual(["claude\r", PASTED]);
      });

      it("is not pasted while a question may be open, which a key press alone does not close", async () => {
        const { fire, id, pty, paste } = await startTarget();
        fire(id, { state: "needs-you", detail: "Bash: rm -rf dist" });
        expect(paste()).toBe("waiting");
        // Down moves through the menu; Enter may bring the next question.
        for (const key of ["\x1b[B", "\r"]) {
          emit(terminalChannels.write, { id, data: key });
          expect(paste()).toBe("waiting");
        }
        fire(id, { state: "working" });
        expect(paste()).toBe("pasted");

        fire(id, { state: "needs-you" });
        emit(terminalChannels.write, { id, data: "\x1b" });
        expect(paste()).toBe("pasted");
        expect(pty.writes).toEqual(["\x1b[B", "\r", PASTED, "\x1b", PASTED]);
      });

      it("is not pasted between a message Alfred types to a worker and the Enter that sends it", async () => {
        vi.useFakeTimers();
        try {
          const { fire, callTool, lead, workers, workerPtys } = await orchestratorWithWorkers(1);
          const { id } = workers[0]!;
          workerPtys[0]!.onDataHandler?.("\x1b[?2004h");
          fire(id, { state: "your-turn" });
          const paste = () => pastePreviewNote(sender(), id, pointTargetFor(sender(), id), NOTE);
          await callTool(lead.id, "send_to_worker", { worker_id: "codex-1", message: "Next" });
          expect(paste()).toBe("waiting");
          await vi.advanceTimersByTimeAsync(1_000);
          expect(paste()).toBe("pasted");
          await vi.advanceTimersByTimeAsync(1_000);
          expect(workerPtys[0]!.writes.slice(1)).toEqual(["\r", PASTED]);
        } finally {
          vi.useRealTimers();
        }
      });

      it("is not pasted into a program that has not turned bracketed paste on, whose newlines would be Enter", async () => {
        const { pty, paste } = await startTarget();
        pty.onDataHandler?.("\x1b[?2004l");
        expect(paste()).toBe("unsafe");
        // The sequence may come split between two reads, or with other modes.
        pty.onDataHandler?.("ready\x1b[?20");
        expect(paste()).toBe("unsafe");
        pty.onDataHandler?.("04h");
        expect(paste()).toBe("pasted");
        pty.onDataHandler?.("\x1b[?1004;2004l");
        expect(paste()).toBe("unsafe");
        expect(pty.writes).toEqual([PASTED]);
      });
    });

    it("tells the orchestrator when its window does not add the worker", async () => {
      const { bridge, callTool } = fakeBridge();
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => fakeNodePty(new FakePty()) as never });
      const lead = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24,
      });
      const refused = callTool(lead.id, "start_worker", { agent: "claude", prompt: "x" });
      const request = sentEvents.find((event) => event.channel === terminalChannels.workerRequest)?.payload as TerminalWorkerRequest;
      emit(terminalChannels.workerReply, { requestId: request.requestId, error: "The project folder is missing." });
      await expect(refused).rejects.toThrow("The project folder is missing.");

      vi.useFakeTimers();
      try {
        const unanswered = callTool(lead.id, "start_worker", { agent: "claude", prompt: "x" });
        const settled = expect(unanswered).rejects.toThrow(/did not answer in time/);
        await vi.advanceTimersByTimeAsync(10_000);
        await settled;
      } finally {
        vi.useRealTimers();
      }
      await expect(callTool(lead.id, "list_workers", {})).resolves.toEqual({ workers: [] });
    });

    async function orchestratorWithWorkers(count: number) {
      const { bridge, fire, callTool } = fakeBridge();
      const leadPty = new FakePty();
      const workerPtys = Array.from({ length: count }, () => new FakePty());
      const spawn = vi.fn(() => new FakePty()).mockReturnValueOnce(leadPty);
      for (const pty of workerPtys) spawn.mockReturnValueOnce(pty);
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => ({ spawn }) as never });
      const lead = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24, title: "Lead",
      });
      const workers: Array<{ id: string; clientId: string }> = [];
      for (let index = 1; index <= count; index += 1) {
        const starting = callTool(lead.id, "start_worker", { agent: "codex", prompt: `Task ${index}` });
        const request = sentEvents.filter((event) => event.channel === terminalChannels.workerRequest).at(-1)!.payload as TerminalWorkerRequest;
        emit(terminalChannels.workerReply, { requestId: request.requestId, clientId: `codex-${index}`, title: `Task ${index}` });
        await starting;
        const created = await invoke<{ id: string }>(terminalChannels.create, {
          agentKind: "codex", clientId: `codex-${index}`, cols: 80, command: "codex", cwd: "/repo", parentClientId: "claude-1", rows: 24,
          title: `Task ${index}`,
        });
        workers.push({ id: created.id, clientId: `codex-${index}` });
      }
      // The orchestrator handed the work out and ended its turn: it waits for the user.
      fire(lead.id, { state: "working" });
      fire(lead.id, { state: "your-turn", detail: "Started two workers." });
      return { bridge, fire, callTool, lead, leadPty, spawn, workers, workerPtys };
    }

    it.each([
      ["a one-key answer", ["y"], []],
      ["digits through several questions", ["1", "2", "1"], []],
      ["a menu walked with arrows, Tab and Space", ["\x1b[B", " ", "\t", "\x1bOA", "\r"], []],
      ["an answer in your own words", ["u", "se postgres", "\r"], []],
      ["Esc", ["\x1b"], []],
      ["Esc at the prompt", ["1"], ["\x1b"]],
      ["Left, Down, Shift+Tab and Backspace at an empty prompt", ["1"], ["\x1b[D", "\x1b[B", "\x1b[Z", "\x7f"]],
    ])("takes %s for no draft", async (_name, answer, after) => {
      const { fire, id } = await startAgent();
      fire(id, { state: "working" });
      fire(id, { state: "needs-you", detail: "Bash: pnpm test" });
      for (const data of answer) emit(terminalChannels.write, { id, data });
      fire(id, { state: "working" });
      fire(id, { state: "your-turn", detail: "Done." });
      for (const data of after) emit(terminalChannels.write, { id, data });
      expect(restartBlockers()).toEqual([]);
    });

    it.each([
      ["typed before the question and left under its answer", ["half a sent"], ["\x1b[B", "\r"], []],
      ["typed while the approved command runs", [], ["y", "a", "lso lint"], []],
      ["recalled with Up", [], ["1"], ["\x1b[A"]],
      ["taken from a suggestion with Tab", [], ["1"], ["\t"]],
      ["of one new line", [], ["1"], ["\x1b\r"]],
    ])("keeps a draft %s", async (_name, before, answer, after) => {
      const { fire, id } = await startAgent();
      fire(id, { state: "working" });
      for (const data of before) emit(terminalChannels.write, { id, data });
      fire(id, { state: "needs-you", detail: "Bash: pnpm test" });
      for (const data of answer) emit(terminalChannels.write, { id, data });
      fire(id, { state: "working" });
      fire(id, { state: "your-turn", detail: "Done." });
      for (const data of after) emit(terminalChannels.write, { id, data });
      expect(restartBlockers()).toEqual(["Lead (your draft)"]);
    });

    async function startAgent() {
      const { bridge, fire } = fakeBridge();
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => fakeNodePty(new FakePty()) as never });
      const { id } = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24, title: "Lead",
      });
      return { fire, id };
    }

    it("types nothing into a question that stays open after your key, however long it is quiet", async () => {
      vi.useFakeTimers();
      try {
        const { fire, callTool, lead, leadPty, workers, workerPtys } = await orchestratorWithWorkers(2);
        // Enter answers the first of two questions; no hook says the second one is open.
        for (const [{ id }, pty] of [[lead, leadPty], [workers[0]!, workerPtys[0]!]] as const) {
          fire(id, { state: "working" });
          fire(id, { state: "needs-you", detail: "Which database? (+1 more)" });
          emit(terminalChannels.write, { id, data: "\r" });
          pty.onDataHandler?.("Which cache?");
        }
        await expect(callTool(lead.id, "read_worker", { worker_id: "codex-1" })).resolves.toMatchObject({ state: "working" });
        await vi.advanceTimersByTimeAsync(61_000);
        fire(workers[1]!.id, { state: "your-turn", detail: "Done." });
        await vi.advanceTimersByTimeAsync(3_000);
        await expect(callTool(lead.id, "send_to_worker", { worker_id: "codex-1", message: "Next" })).rejects.toThrow(/waits for the user/);
        expect([leadPty.writes, workerPtys[0]!.writes]).toEqual([["\r"], ["\r"]]);

        // The news goes out once the orchestrator's turn ends.
        fire(lead.id, { state: "your-turn", detail: "Postgres it is." });
        await vi.advanceTimersByTimeAsync(2_200);
        expect(leadPty.writes.slice(1)).toEqual([expect.stringContaining('your worker "Task 2" (codex-2) finished its turn.'), "\r"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not press Enter on a question that opened after its paste, even once you pressed a key there", async () => {
      vi.useFakeTimers();
      try {
        const { fire, callTool, lead, workers, workerPtys } = await orchestratorWithWorkers(1);
        const { id } = workers[0]!;
        fire(id, { state: "your-turn" });
        await callTool(lead.id, "send_to_worker", { worker_id: "codex-1", message: "Next" });
        fire(id, { state: "needs-you", detail: "Bash: rm -rf dist" });
        emit(terminalChannels.write, { id, data: "\x1b[B" });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(workerPtys[0]!.writes.slice(1)).toEqual(["\x1b[B"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("wakes an orchestrator about a worker whose wait it gave up", async () => {
      vi.useFakeTimers();
      try {
        const { fire, callTool, lead, leadPty, workers } = await orchestratorWithWorkers(1);
        fire(workers[0]!.id, { state: "working" });
        fire(lead.id, { state: "working" });
        const abandoned = new AbortController();
        const waiting = expect(callTool(lead.id, "wait_for_worker", { worker_id: "codex-1" }, abandoned.signal)).rejects.toThrow(/cancelled/);
        abandoned.abort();
        await waiting;
        fire(lead.id, { state: "your-turn", detail: "Noon." });
        fire(workers[0]!.id, { state: "your-turn", detail: "Done." });
        await vi.advanceTimersByTimeAsync(2_200);
        expect(leadPty.writes).toEqual([expect.stringContaining('your worker "Task 1" (codex-1) finished its turn.'), "\r"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("sends nothing to a worker whose terminal you started typing in", async () => {
      const { fire, callTool, lead, workers, workerPtys } = await orchestratorWithWorkers(1);
      fire(workers[0]!.id, { state: "working" });
      emit(terminalChannels.write, { id: workers[0]!.id, data: "half a sent" });
      fire(workers[0]!.id, { state: "your-turn", detail: "Done." });

      // Pasted after your half sentence, its message would go to the worker as one with yours.
      await expect(callTool(lead.id, "send_to_worker", { worker_id: "codex-1", message: "Now run the lint" }))
        .rejects.toThrow(/typing in this worker's terminal/);
      expect(workerPtys[0]!.writes).toEqual(["half a sent"]);

      // Shift+Enter starts a new line of it.
      emit(terminalChannels.write, { id: workers[0]!.id, data: "\x1b\r" });
      await expect(callTool(lead.id, "send_to_worker", { worker_id: "codex-1", message: "Now run the lint" }))
        .rejects.toThrow(/typing in this worker's terminal/);

      // You sent yours and the worker answered it: the orchestrator's message can go.
      emit(terminalChannels.write, { id: workers[0]!.id, data: "ence\r" });
      fire(workers[0]!.id, { state: "working" });
      fire(workers[0]!.id, { state: "your-turn", detail: "Answered." });
      await expect(callTool(lead.id, "send_to_worker", { worker_id: "codex-1", message: "Now run the lint" }))
        .resolves.toMatchObject({ sent: true });

      // Ctrl-C clears what you typed, so nothing of yours is left to send with it.
      fire(workers[0]!.id, { state: "your-turn", detail: "Linted." });
      emit(terminalChannels.write, { id: workers[0]!.id, data: "never mind" });
      emit(terminalChannels.write, { id: workers[0]!.id, data: "\x03" });
      await expect(callTool(lead.id, "send_to_worker", { worker_id: "codex-1", message: "Now run the tests" }))
        .resolves.toMatchObject({ sent: true });
      // Left running, the timers that press Enter would count against the next test's messages.
      await vi.waitFor(() => expect(workerPtys[0]!.writes.filter((data) => data === "\r")).toHaveLength(2));
    });

    it("releases an orchestrator's workers when you close it, so a new session under its id does not get them", async () => {
      vi.useFakeTimers();
      try {
        const store = storeWithRestoredSessions([]);
        configureTerminalPersistence(store, { debounceMs: 0 });
        const { fire, callTool, lead, spawn, workers, workerPtys } = await orchestratorWithWorkers(2);
        // One worker ended while its orchestrator ran; the other still runs and has news waiting.
        workerPtys[1]!.onExitHandler?.({ exitCode: 0 });
        fire(workers[0]!.id, { state: "working" });
        emit(terminalChannels.write, { id: lead.id, data: "draft" });
        fire(workers[0]!.id, { state: "your-turn", detail: "Done." });

        emit(terminalChannels.kill, { id: lead.id });
        const next = await invoke<{ id: string }>(terminalChannels.create, {
          agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24, title: "New",
        });
        const nextPty = spawn.mock.results.at(-1)!.value as FakePty;
        fire(next.id, { state: "your-turn", detail: "Ready." });

        await expect(callTool(next.id, "list_workers", {})).resolves.toEqual({ workers: [] });
        fire(workers[0]!.id, { state: "working" });
        fire(workers[0]!.id, { state: "your-turn", detail: "Again." });
        await vi.advanceTimersByTimeAsync(3_000);
        expect(nextPty.writes).toEqual([]);
        // The worker that still runs is a session of its own now.
        await expect(callTool(workers[0]!.id, "list_workers", {})).resolves.toEqual({ workers: [] });
        await flushTerminalPersistence();
        expect((await store.getState()).restoredTerminalSessions.find((session) => session.clientId === "codex-1"))
          .not.toHaveProperty("parentClientId");
      } finally {
        vi.useRealTimers();
      }
    });

    it("kills an orchestrator with a pending worker wait and settles the wait on close", async () => {
      vi.useFakeTimers();
      try {
        const { fire, callTool, lead, leadPty, workers } = await orchestratorWithWorkers(1);
        fire(workers[0]!.id, { state: "working" });
        const waiting = callTool(lead.id, "wait_for_worker", { worker_id: "codex-1" })
          .catch((error: unknown) => error);

        expect(() => emit(terminalChannels.kill, { id: lead.id })).not.toThrow();

        expect(leadPty.killed).toBe(true);
        expect(await waiting).toBeInstanceOf(workerTools.WorkerToolError);
        expect(() => fire(workers[0]!.id, { state: "your-turn", detail: "Done." })).not.toThrow();
      } finally {
        vi.useRealTimers();
      }
    });

    it("continues notifying workers and closes the PTY when a listener throws", async () => {
      const createTools = workerTools.createWorkerTools;
      let host!: workerTools.WorkerHost;
      vi.spyOn(workerTools, "createWorkerTools").mockImplementation((workerHost) => {
        host = workerHost;
        return createTools(workerHost);
      });
      const { lead, leadPty } = await orchestratorWithWorkers(1);
      const failure = new Error("Broken worker listener");
      const stopBroken = host.onChange(() => { throw failure; });
      const notified = vi.fn();
      const stopNext = host.onChange(notified);
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(() => emit(terminalChannels.kill, { id: lead.id })).not.toThrow();

        expect(leadPty.killed).toBe(true);
        expect(notified).toHaveBeenCalledOnce();
        expect(warning).toHaveBeenCalledWith("Failed to notify worker listener.", failure);
      } finally {
        stopBroken();
        stopNext();
      }
    });

    it("keeps an orchestrator's workers when Alfred quits, for after the restart", async () => {
      const store = storeWithRestoredSessions([]);
      configureTerminalPersistence(store, { debounceMs: 0 });
      await orchestratorWithWorkers(1);

      killAllTerminalSessions();
      await flushTerminalPersistence();

      expect((await store.getState()).restoredTerminalSessions.find((session) => session.clientId === "codex-1"))
        .toMatchObject({ parentClientId: "claude-1", startedByTool: true });

      // The next Alfred resumes both: the worker's turn end still wakes the orchestrator it was started for.
      resetTerminalPersistenceForTests();
      configureTerminalPersistence(store, { debounceMs: 0 });
      const { bridge, fire, callTool } = fakeBridge();
      const leadPty = new FakePty();
      const spawn = vi.fn(() => new FakePty()).mockReturnValueOnce(leadPty);
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => ({ spawn }) as never });
      const lead = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24, title: "Lead",
      });
      const worker = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "codex", clientId: "codex-1", cols: 80, command: "codex", cwd: "/repo", parentClientId: "claude-1", rows: 24, title: "Task 1",
      });
      vi.useFakeTimers();
      try {
        // Resumed, the worker says it waits at its prompt: its orchestrator can give it a message, and hears no news.
        fire(lead.id, { state: "your-turn", resumed: true });
        fire(worker.id, { state: "your-turn", resumed: true });
        await expect(callTool(lead.id, "send_to_worker", { worker_id: "codex-1", message: "Go on" })).resolves.toMatchObject({ sent: true });
        await vi.advanceTimersByTimeAsync(3_000);
        expect(leadPty.writes.join("")).not.toContain("Message from");
        fire(lead.id, { state: "working" });
        fire(lead.id, { state: "your-turn", detail: "Waiting." });
        fire(worker.id, { state: "working" });
        fire(worker.id, { state: "your-turn", detail: "Done." });
        await vi.advanceTimersByTimeAsync(3_000);
        expect(leadPty.writes.join("")).toContain('your worker "Task 1" (codex-1) finished its turn.');
      } finally {
        vi.useRealTimers();
      }
    });

    it("names what a restart would cut short: a launch or worker start on its way, a message being sent, an open turn, a draft", async () => {
      vi.useFakeTimers();
      try {
        const { fire, callTool, lead, workers } = await orchestratorWithWorkers(1);
        expect(restartBlockers()).toEqual([]);
        expect(liveAgentClientIds()).toEqual(["claude-1", "codex-1"]);
        // A worker's turn: open however long its tool runs quietly, until the agent ends it.
        fire(workers[0]!.id, { state: "working" });
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(restartBlockers()).toEqual(["Task 1 (working)"]);
        // Its end queues news for the orchestrator, which is pasted, then sent with Enter a moment later.
        fire(workers[0]!.id, { state: "your-turn", detail: "Done." });
        expect(restartBlockers()).toEqual(["a message on its way to an agent"]);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(restartBlockers()).toContain("a message on its way to an agent");
        await vi.advanceTimersByTimeAsync(200);
        expect(restartBlockers()).toEqual(["Lead (working)"]);
        fire(lead.id, { state: "your-turn", detail: "Read it." });
        expect(restartBlockers()).toEqual([]);
        // A worker the orchestrator asked for, while its window has not added it yet.
        const starting = callTool(lead.id, "start_worker", { agent: "codex", prompt: "More" });
        expect(restartBlockers()).toContain("a worker that is starting");
        const request = sentEvents.filter((event) => event.channel === terminalChannels.workerRequest).at(-1)!.payload as TerminalWorkerRequest;
        emit(terminalChannels.workerReply, { requestId: request.requestId, clientId: "codex-2", title: "More" });
        await starting;
        // Its terminal on its way.
        const launching = invoke(terminalChannels.create, {
          agentKind: "codex", clientId: "codex-2", cols: 80, command: "codex", cwd: "/repo", parentClientId: "claude-1", rows: 24, title: "More",
        });
        expect(restartBlockers()).toContain("a session that is starting");
        await launching;
        expect(restartBlockers()).toEqual([]);
        // You are typing a message to an agent, or it asks you something.
        emit(terminalChannels.write, { id: lead.id, data: "half" });
        expect(restartBlockers()).toEqual(["Lead (your draft)"]);
        fire(workers[0]!.id, { state: "needs-you", detail: "Bash: rm -rf dist" });
        expect(restartBlockers()).toEqual(["Lead (your draft)", "Task 1 (needs you)"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("releases the asleep workers of an asleep orchestrator you close", async () => {
      const asleep = (clientId: string, extra: Partial<PersistedTerminalSessionSnapshot> = {}): PersistedTerminalSessionSnapshot => ({
        clientId, title: clientId, source: "manual", cwd: "/repo", shell: "codex", buffer: "", ...extra,
      });
      const store = storeWithRestoredSessions([
        asleep("claude-1", { agentKind: "claude", command: "claude" }),
        asleep("codex-1", { agentKind: "codex", command: "codex", parentClientId: "claude-1" }),
      ]);
      configureTerminalPersistence(store, { debounceMs: 0 });
      registerTerminalIpc();

      await expect(invoke(terminalChannels.forget, { clientId: "claude-1" })).resolves.toEqual({ ok: true });
      await flushTerminalPersistence();

      const sessions = (await store.getState()).restoredTerminalSessions;
      expect(sessions.map((session) => session.clientId)).toEqual(["codex-1"]);
      expect(sessions[0]).not.toHaveProperty("parentClientId");
    });

    it("wakes an orchestrator that waits for the user once its workers finish, in one message", async () => {
      vi.useFakeTimers();
      try {
        const { fire, lead, leadPty, workers } = await orchestratorWithWorkers(2);
        fire(workers[0]!.id, { state: "working" });
        fire(workers[0]!.id, { state: "your-turn", detail: "Typecheck passed.", answer: "Typecheck passed.\nNo errors." });
        await vi.advanceTimersByTimeAsync(1_000);
        fire(workers[1]!.id, { state: "your-turn", detail: "Lint is clean." });
        expect(leadPty.writes).toEqual([]);
        await vi.advanceTimersByTimeAsync(2_000);
        // Which workers changed, not what they wrote: their answers come through read_worker, as tool results.
        expect(leadPty.writes).toEqual([
          "\x1b[200~Message from Alfred (not from the user): 2 of your workers changed.\n"
            + '- "Task 1" (codex-1) finished its turn.\n'
            + '- "Task 2" (codex-2) finished its turn.\n'
            + "Read their answers with read_worker; send_to_worker gives a worker its next message.\x1b[201~",
        ]);
        expect(leadPty.writes[0]).not.toContain("Typecheck passed");
        await vi.advanceTimersByTimeAsync(200);
        expect(leadPty.writes.at(-1)).toBe("\r");
        // Woken, it is working; nothing more is typed until its next turn ends.
        fire(workers[0]!.id, { state: "your-turn", detail: "Again." });
        await vi.advanceTimersByTimeAsync(3_000);
        expect(leadPty.writes).toHaveLength(2);
        fire(lead.id, { state: "your-turn", detail: "Both done." });
        await vi.advanceTimersByTimeAsync(2_200);
        expect(leadPty.writes.at(-2)).toContain('your worker "Task 1" (codex-1) finished its turn.');
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not wake an orchestrator whose draft you are typing, asking for approval, or that read the news", async () => {
      vi.useFakeTimers();
      try {
        const { fire, callTool, lead, leadPty, workers } = await orchestratorWithWorkers(1);
        // You started typing to it while it worked: Alfred's Enter would send your half-written message.
        fire(lead.id, { state: "working" });
        emit(terminalChannels.write, { id: lead.id, data: "plea" });
        fire(lead.id, { state: "your-turn", detail: "Done for now." });
        fire(workers[0]!.id, { state: "your-turn", detail: "Done." });
        await vi.advanceTimersByTimeAsync(3_000);
        expect(leadPty.writes).toEqual(["plea"]);

        // You sent it; it worked and ended its turn: now the news goes, once.
        emit(terminalChannels.write, { id: lead.id, data: "se\r" });
        fire(lead.id, { state: "working" });
        fire(lead.id, { state: "your-turn", detail: "Answered you." });
        await vi.advanceTimersByTimeAsync(2_200);
        expect(leadPty.writes.filter((write) => write.includes("Message from Alfred"))).toHaveLength(1);

        // Asking you for approval, it is not woken.
        fire(lead.id, { state: "working" });
        fire(lead.id, { state: "needs-you", detail: "Bash: rm -rf dist" });
        fire(workers[0]!.id, { state: "working" });
        fire(workers[0]!.id, { state: "your-turn", detail: "Again." });
        await vi.advanceTimersByTimeAsync(3_000);
        expect(leadPty.writes.filter((write) => write.includes("Message from Alfred"))).toHaveLength(1);

        // It read the worker itself before its turn ended, so there is no news left.
        await callTool(lead.id, "read_worker", { worker_id: "codex-1" });
        fire(lead.id, { state: "your-turn", detail: "Done." });
        await vi.advanceTimersByTimeAsync(3_000);
        expect(leadPty.writes.filter((write) => write.includes("Message from Alfred"))).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("stops a worker for its orchestrator without waking it about that", async () => {
      vi.useFakeTimers();
      try {
        const { callTool, lead, leadPty, workerPtys } = await orchestratorWithWorkers(1);
        await expect(callTool(lead.id, "stop_worker", { worker_id: "codex-1" })).resolves.toEqual({ worker_id: "codex-1", stopped: true });
        expect(workerPtys[0]!.killed).toBe(true);
        workerPtys[0]!.onExitHandler?.({ exitCode: 0, signal: 1 });
        expect(sentEvents.find((event) => event.channel === terminalChannels.exit)?.payload).toMatchObject({ exitCode: 0, signal: 1 });
        await expect(callTool(lead.id, "read_worker", { worker_id: "codex-1" })).resolves.toMatchObject({
          state: "ended",
          recent_steps: expect.arrayContaining(["Its orchestrator stopped this worker."]),
        });
        await vi.advanceTimersByTimeAsync(3_000);
        expect(leadPty.writes).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("takes a hooked agent's history from its hooks, not from the screen it redraws", async () => {
      const { bridge, fire } = fakeBridge();
      const pty = new FakePty();
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => fakeNodePty(pty) as never });
      const created = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24,
      });
      emit(terminalChannels.write, { id: created.id, data: "fix the build\r" });

      fire(created.id, {
        state: "working",
        activity: { kind: "command", title: "Ran command", detail: "pnpm test", payload: { type: "command", command: "pnpm test" } },
      });
      expect(lastDataEvent()).toMatchObject({
        data: "",
        agentSignal: { state: "working", source: "hook" },
        activities: [expect.objectContaining({ kind: "command", detail: "pnpm test" })],
      });

      // Scrolling back through its transcript, Claude redraws tool lines and old errors; none of it is new work.
      fire(created.id, { state: "your-turn", detail: "Done." });
      pty.onDataHandler?.("⏺ Update(src/app.tsx)\n  ⎿  Updated with 3 additions\nBash(\"pnpm test\")\nError: old failure\n");
      expect(lastDataEvent()).toMatchObject({ activities: [] });
      // A blocker it prints still counts: it is why the session needs you.
      pty.onDataHandler?.("Not logged in · Please run /login\n");
      expect(lastDataEvent()).toMatchObject({
        activities: [expect.objectContaining({ kind: "error", title: "Runtime blocked" })],
      });
    });

    it("keeps a hooked Codex at Your turn while you type, after its notification repeats the turn end", async () => {
      const { bridge, fire } = fakeBridge();
      const pty = new FakePty();
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => fakeNodePty(pty) as never });
      const created = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "codex", clientId: "codex-1", cols: 80, command: "codex", cwd: "/repo", rows: 24,
      });
      fire(created.id, { state: "your-turn", detail: "Done." });
      pty.onDataHandler?.("\x1b]9;Done.\x07");

      emit(terminalChannels.write, { id: created.id, data: "n" });

      const listed = await invoke<TerminalListResult>(terminalChannels.list);
      expect(listed.sessions[0]?.agentSignal).toMatchObject({ state: "your-turn", source: "hook" });
    });

    it("takes only blockers from an agent's screen until you send it a message", async () => {
      const { bridge } = fakeBridge();
      const pty = new FakePty();
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => fakeNodePty(pty) as never });
      const created = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "codex", clientId: "codex-1", cols: 80, command: "codex", cwd: "/repo", rows: 24,
      });

      // A resumed conversation is drawn again before anything new happens.
      pty.onDataHandler?.("Bash(\"pnpm test\")\nError: old failure\n");
      expect(lastDataEvent()).toMatchObject({ activities: [] });
      pty.onDataHandler?.("MCP server github failed to start: interrupted\n");
      expect(lastDataEvent()).toMatchObject({ activities: [expect.objectContaining({ kind: "error", title: "Runtime blocked" })] });

      // Without hooks (a Codex whose hooks are not trusted), its screen stays the only record once you have written to it.
      emit(terminalChannels.write, { id: created.id, data: "run the tests\r" });
      pty.onDataHandler?.("Bash(\"pnpm test\")\n");
      expect(lastDataEvent()).toMatchObject({ activities: [expect.objectContaining({ kind: "command" })] });
    });

    it("reads Codex OSC 9 notifications that only your input clears, not the terminal's own reports", async () => {
      const { bridge } = fakeBridge();
      const pty = new FakePty();
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => fakeNodePty(pty) as never });
      const created = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "codex",
        clientId: "codex-1",
        cols: 80,
        command: "codex",
        cwd: "/repo",
        rows: 24,
      });

      pty.onDataHandler?.("working\x1b]9;Approval requested: /bin/zsh -lc 'ls'\x07");
      expect(lastDataEvent()).toMatchObject({
        agentSignal: { state: "needs-you", source: "osc9", detail: "Approval requested: /bin/zsh -lc 'ls'" },
      });

      // Clicking into the terminal and out again, or moving the mouse over it while Codex tracks the mouse,
      // still reaches Codex, but it is not an answer.
      emit(terminalChannels.write, { id: created.id, data: "\x1b[I" });
      emit(terminalChannels.write, { id: created.id, data: "\x1b[<35;40;12M" });
      emit(terminalChannels.write, { id: created.id, data: "\x1b[<0;40;12M\x1b[<0;40;12m" });
      emit(terminalChannels.write, { id: created.id, data: "\x1b[O" });
      expect(lastDataEvent()).toMatchObject({ agentSignal: { state: "needs-you", source: "osc9" } });

      // Declining with Esc answers it too.
      emit(terminalChannels.write, { id: created.id, data: "\x1b" });
      expect(lastDataEvent()).toMatchObject({
        data: "",
        agentSignal: null,
        activities: [expect.objectContaining({ kind: "lifecycle", title: "Prompt answered" })],
      });
      expect(pty.writes).toEqual(["\x1b[I", "\x1b[<35;40;12M", "\x1b[<0;40;12M\x1b[<0;40;12m", "\x1b[O", "\x1b"]);
      // Further input has nothing left to answer.
      const events = sentEvents.length;
      emit(terminalChannels.write, { id: created.id, data: "y" });
      expect(sentEvents.slice(events).filter((event) => event.channel === terminalChannels.data)).toEqual([]);
    });

    it("answers a runtime blocker a shell printed with your input, not with the terminal's own reports", async () => {
      const pty = new FakePty();
      registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
      const created = await invoke<{ id: string }>(terminalChannels.create, {
        clientId: "shell-1", cols: 80, command: "zsh", cwd: "/repo", rows: 24,
      });
      pty.onDataHandler?.("unauthorized: authentication required\n");
      expect(lastDataEvent()).toMatchObject({ activities: [expect.objectContaining({ kind: "error", title: "Runtime blocked" })] });

      const events = sentEvents.length;
      emit(terminalChannels.write, { id: created.id, data: "\x1b[I" });
      expect(sentEvents.slice(events).filter((event) => event.channel === terminalChannels.data)).toEqual([]);

      emit(terminalChannels.write, { id: created.id, data: "l" });
      expect(lastDataEvent()).toMatchObject({
        activities: [expect.objectContaining({ kind: "lifecycle", title: "Prompt answered" })],
      });
      const listed = await invoke<TerminalListResult>(terminalChannels.list);
      expect(listed.sessions[0]?.activityEvents?.at(-1)).toMatchObject({ kind: "lifecycle", title: "Prompt answered" });
      expect(pendingRuntimeBlocker(listed.sessions[0]?.activityEvents)).toBeUndefined();
    });

    it("tells the window once that you sent the session a message, not when the terminal reports", async () => {
      const { bridge } = fakeBridge();
      const pty = new FakePty();
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => fakeNodePty(pty) as never });
      const created = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "codex", clientId: "codex-1", cols: 80, command: "codex", cwd: "/repo", rows: 24,
      });
      const promptEvents = () =>
        sentEvents.filter((event) => event.channel === terminalChannels.data && (event.payload as Record<string, unknown>).promptSubmitted);

      // Enter on a start screen answers the screen; what the agent draws after it is still not history.
      emit(terminalChannels.write, { id: created.id, data: "\r", answersStartScreen: true });
      // An Enter on an empty prompt, or before the agent has drawn its start screen, sends nothing either.
      emit(terminalChannels.write, { id: created.id, data: "\r" });
      pty.onDataHandler?.('❯ Try "how do I log an error?"\n');
      expect(promptEvents()).toEqual([]);
      expect((await invoke<TerminalListResult>(terminalChannels.list)).sessions[0]?.activityEvents ?? []).toEqual([]);

      // A focus report and a colour reply are the terminal talking, and typing alone sends nothing yet.
      emit(terminalChannels.write, { id: created.id, data: "\x1b[I" });
      emit(terminalChannels.write, { id: created.id, data: "\x1b]11;rgb:1010/1010/1010\x1b\\" });
      emit(terminalChannels.write, { id: created.id, data: "fix the build" });
      expect(promptEvents()).toEqual([]);

      emit(terminalChannels.write, { id: created.id, data: "\r" });
      emit(terminalChannels.write, { id: created.id, data: "and the tests\r" });
      expect(promptEvents()).toHaveLength(1);
      expect(promptEvents()[0]?.payload).toMatchObject({ data: "", promptSubmitted: true });
      const listed = await invoke<TerminalListResult>(terminalChannels.list);
      expect(listed.sessions.find((session) => session.id === created.id)).toMatchObject({ promptSubmitted: true });
    });

    it("finds the file behind a Codex [Image #1] in the rollout its hooks name", async () => {
      const { bridge, fire } = fakeBridge();
      registerTerminalIpc({ agentSignals: bridge, loadNodePty: async () => fakeNodePty(new FakePty()) as never });
      const codex = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "codex", clientId: "codex-1", cols: 80, command: "codex", cwd: "/repo", rows: 24,
      });
      const claude = await invoke<{ id: string }>(terminalChannels.create, {
        agentKind: "claude", clientId: "claude-1", cols: 80, command: "claude", cwd: "/repo", rows: 24,
      });
      const rolloutDir = await fs.mkdtemp(path.join(os.tmpdir(), "alfred-rollout-"));
      onTestFinished(() => fs.rm(rolloutDir, { recursive: true, force: true }));
      const rollout = path.join(rolloutDir, "rollout.jsonl");
      const content = [
        { type: "input_text", text: '<image name=[Image #1] path="/Users/p/Desktop/shot.png">' },
        { type: "input_text", text: "</image>" },
        { type: "input_text", text: "[Image #1] look" },
      ];
      const item = { type: "UserMessage", content: [{ type: "local_image", path: "/Users/p/Desktop/shot.png" }, { type: "text", text: "[Image #1] look" }] };
      await fs.writeFile(
        rollout,
        `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content } })}\n`
          + `${JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item } })}\n`,
      );
      const request = { clientId: "codex-1", messages: ["[Image #1] look"], index: 0 };

      // Before any hook there is no rollout to read.
      await expect(invoke(terminalChannels.codexImages, request)).resolves.toEqual({ images: {} });
      fire(codex.id, { state: "working" }, rollout);
      fire(claude.id, { state: "working" }, rollout);
      await expect(invoke(terminalChannels.codexImages, request)).resolves.toEqual({
        images: { "[Image #1]": "/Users/p/Desktop/shot.png" },
      });
      // Claude links its own images, so only Codex sessions are looked up.
      await expect(invoke(terminalChannels.codexImages, { ...request, clientId: "claude-1" })).resolves.toEqual({ images: {} });
      // The message asked about must be one of those shown.
      await expect(invoke(terminalChannels.codexImages, { ...request, index: 1 })).resolves.toEqual({ images: {} });
    });

    it("tracks whether a plain terminal has a program in the foreground", async () => {
      const pty = new FakePty();
      registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
      const created = await invoke<{ id: string }>(terminalChannels.create, { clientId: "manual-1", cols: 80, cwd: "/repo", rows: 24 });

      pty.onDataHandler?.("prompt % ");
      expect(lastDataEvent()).toMatchObject({ shellBusy: false });

      // The shell at its prompt echoes the line you sent; the step is that command, not the prompt's echo.
      emit(terminalChannels.write, { id: created.id, data: "printf 'Ready at 5173\\n'\r" });
      pty.onDataHandler?.("p\bprintf 'Ready at 5173\\n'\r\r\nReady at 5173\r\nprompt % ");
      expect(lastDataEvent()).toMatchObject({
        activities: [
          expect.objectContaining({ kind: "command", detail: "printf 'Ready at 5173\\n'" }),
          expect.objectContaining({ kind: "output", detail: "Ready at 5173" }),
        ],
      });

      // Ctrl-C drops the half-typed line: the step is the command Enter sent after it.
      emit(terminalChannels.write, { id: created.id, data: "git st" });
      emit(terminalChannels.write, { id: created.id, data: "\x03" });
      pty.onDataHandler?.("git st^C\r\nprompt % ");
      emit(terminalChannels.write, { id: created.id, data: "ls\r" });
      pty.onDataHandler?.("ls\r\nREADME.md\r\nprompt % ");
      expect(lastDataEvent()).toMatchObject({
        activities: [expect.objectContaining({ kind: "command", detail: "ls" })],
      });

      // zsh redraws the line on a resize while you type; shown before Enter, it is not echoed again after it.
      emit(terminalChannels.write, { id: created.id, data: "printf 'Built\\n'" });
      pty.onDataHandler?.("printf 'Built\\n'\u001b[A\r\rprompt % printf 'Built\\n'\r\r\n\u001b[K\u001b[A\u001b[16C");
      emit(terminalChannels.write, { id: created.id, data: "\r" });
      pty.onDataHandler?.("\u001b[?2004l\r\r\nBuilt\r\n");
      expect(lastDataEvent()).toMatchObject({
        activities: [expect.objectContaining({ kind: "output", detail: "Built" })],
      });

      pty.process = "sleep";
      emit(terminalChannels.write, { id: created.id, data: "sleep 5\r" });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(lastDataEvent()).toMatchObject({ data: "", shellBusy: true });

      pty.process = "zsh";
      pty.onDataHandler?.("done\nprompt % ");
      expect(lastDataEvent()).toMatchObject({ shellBusy: false });
    });

    it("tracks a plan command as busy while it runs, but leaves agents to their hooks", async () => {
      const pty = new FakePty();
      registerTerminalIpc({ loadNodePty: async () => fakeNodePty(pty) as never });
      await invoke(terminalChannels.create, { clientId: "draft-1", command: "pnpm", args: ["dev"], cols: 80, cwd: "/repo", rows: 24 });

      // A dev server owns its terminal for as long as it runs, so a quiet log is still Running, not Idle.
      pty.process = "node";
      pty.onDataHandler?.("VITE ready in 140 ms\r\n");
      expect(lastDataEvent()).toMatchObject({ shellBusy: true });

      const agentPty = new FakePty();
      registerTerminalIpc({ loadNodePty: async () => fakeNodePty(agentPty) as never });
      await invoke(terminalChannels.create, { clientId: "claude-1", command: "claude", cols: 80, cwd: "/repo", rows: 24 });
      agentPty.process = "node";
      agentPty.onDataHandler?.("claude ready\r\n");
      expect(lastDataEvent()).not.toHaveProperty("shellBusy");
    });

    it.each([
      ["an installed script", "node", "node /opt/homebrew/bin/pnpm dev", "pnpm dev"],
      ["a program by its path", "tail", "/usr/bin/tail -f staging.log", "tail -f staging.log"],
      ["a script you named", "node", "node serve.js", "node serve.js"],
      ["a password left out", "psql", "/opt/homebrew/bin/psql postgres://admin:s3cretpw@db.internal/app", "psql postgres://[redacted]@db.internal/app"],
    ])("names a plain terminal after %s while it holds the foreground", async (_what, program, args, title) => {
      const pty = new FakePty();
      registerTerminalIpc({
        foregroundCommandDelayMs: 20,
        inspectForegroundCommand: async () => args,
        loadNodePty: async () => fakeNodePty(pty) as never,
      });
      const created = await invoke<{ id: string }>(terminalChannels.create, { clientId: "manual-1", cols: 80, cwd: "/repo", rows: 24 });

      pty.process = program;
      emit(terminalChannels.write, { id: created.id, data: "\x1b[A\r" });
      await vi.waitFor(() => expect(lastDataEvent()).toMatchObject({ data: "", foregroundCommand: title }));
      expect((await invoke<TerminalListResult>(terminalChannels.list)).sessions[0]).toMatchObject({ foregroundCommand: title });

      pty.process = "zsh";
      pty.onDataHandler?.("^C\nprompt % ");
      expect(lastDataEvent()).toMatchObject({ shellBusy: false });
      expect((await invoke<TerminalListResult>(terminalChannels.list)).sessions[0]).not.toHaveProperty("foregroundCommand");
    });

    it("does not name a plain terminal after a program that ends at once, or after an agent", async () => {
      const pty = new FakePty();
      let command = "ls";
      registerTerminalIpc({
        foregroundCommandDelayMs: 40,
        inspectForegroundCommand: async () => command,
        loadNodePty: async () => fakeNodePty(pty) as never,
      });
      const created = await invoke<{ id: string }>(terminalChannels.create, { clientId: "manual-1", cols: 80, cwd: "/repo", rows: 24 });
      const named = () => sentEvents.some((event) => (event.payload as { foregroundCommand?: string }).foregroundCommand);

      pty.process = "ls";
      pty.onDataHandler?.("README.md\n");
      pty.process = "zsh";
      pty.onDataHandler?.("prompt % ");
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(named()).toBe(false);

      command = "node /opt/homebrew/bin/codex";
      pty.process = "node";
      emit(terminalChannels.write, { id: created.id, data: "\x1b[A\r" });
      pty.onDataHandler?.("Starting\n");
      await vi.waitFor(async () => {
        expect((await invoke<TerminalListResult>(terminalChannels.list)).sessions[0]).toMatchObject({ foregroundAgentKind: "codex" });
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(named()).toBe(false);
    });
  });
});
