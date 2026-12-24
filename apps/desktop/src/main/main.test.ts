import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pathToFileURL } from "node:url";
import type { BrowserWindow as ElectronBrowserWindow } from "electron";

type AppEventHandler = (...args: unknown[]) => unknown;
type BeforeQuitHandler = (event: { preventDefault: () => void }) => void;

const mocks = vi.hoisted(() => {
  const appEventHandlers = new Map<string, AppEventHandler>();
  const app = {
    getAppPath: vi.fn(() => "/Users/sample/Desktop/Alfred/apps/desktop"),
    getPath: vi.fn(() => "/tmp/alfred-user-data"),
    on: vi.fn(),
    requestSingleInstanceLock: vi.fn(() => true),
    exit: vi.fn(),
    quit: vi.fn(),
    whenReady: vi.fn(() => new Promise<void>(() => {})),
  };
  app.on.mockImplementation((eventName: string, handler: AppEventHandler) => {
    appEventHandlers.set(eventName, handler);
    return app;
  });

  return {
    allowedWorkspaceRoots: vi.fn(async () => []),
    app,
    appEventHandlers,
    attachWindowStatePersistence: vi.fn(() => ({ flush: vi.fn(async () => {}) })),
    BrowserWindow: Object.assign(
      vi.fn(function MockBrowserWindow() {
        return {
          focus: vi.fn(),
          isMinimized: vi.fn(() => false),
          loadFile: vi.fn(async () => {}),
          loadURL: vi.fn(async () => {}),
          on: vi.fn(),
          once: vi.fn(),
          restore: vi.fn(),
          show: vi.fn(),
          webContents: {
            id: 1,
            mainFrame: {},
            on: vi.fn(),
            once: vi.fn(),
            openDevTools: vi.fn(),
            session: { setPermissionRequestHandler: vi.fn(), webRequest: { onBeforeRequest: vi.fn() } },
            setWebRTCIPHandlingPolicy: vi.fn(),
            setWindowOpenHandler: vi.fn(),
          },
        };
      }),
      { getAllWindows: vi.fn((): ElectronBrowserWindow[] => []) },
    ),
    configureLayoutPersistence: vi.fn(),
    configureStagedPlanPersistence: vi.fn(),
    configureTerminalPersistence: vi.fn(),
    createPersistedDesktopStateStore: vi.fn((_options: { userDataPath?: string; onWarning?: (message: string, error: unknown) => void }) => ({
      getState: vi.fn(async () => ({ windowState: null })),
    })),
    createWorkspaceStore: vi.fn(() => ({
      getWorkspaceState: vi.fn(async () => ({
        activeWorkspaceId: "A",
        workspaces: [{ id: "A", name: "Repo", rootPath: "/repo" }],
      })),
    })),
    didCancelTerminalQuit: vi.fn(() => false),
    dialog: { showMessageBoxSync: vi.fn(() => 0), showMessageBox: vi.fn(async () => ({ response: 0 })) },
    flushTerminalPersistence: vi.fn(async () => {}),
    getTerminalSessionCount: vi.fn(() => 0),
    isStagedSessionLaunchAllowed: vi.fn(() => true),
    killAllTerminalSessions: vi.fn(),
    loadDotenv: vi.fn(() => ({ parsed: {} })),
    registerAlfredIpc: vi.fn(),
    registerDesktopStateIpc: vi.fn(),
    registerLayoutIpc: vi.fn(),
    registerNoticesIpc: vi.fn(),
    registerSessionsIpc: vi.fn(),
    registerTerminalIpc: vi.fn(),
    registerWorkspaceIpc: vi.fn(),
    resolveDefaultWorkspaceRootPath: vi.fn(() => "/Users/sample/Desktop/Alfred"),
    restoreWindowPresentation: vi.fn(),
    shouldConfirmTerminalQuit: vi.fn(() => false),
    waitForTerminalExits: vi.fn(async () => {}),
    windowOptionsFromState: vi.fn(() => ({})),
  };
});

vi.mock("dotenv", () => ({
  config: mocks.loadDotenv,
}));

vi.mock("electron", () => ({
  app: mocks.app,
  BrowserWindow: mocks.BrowserWindow,
  dialog: mocks.dialog,
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  nativeTheme: {},
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
}));

vi.mock("./agent-signals.js", () => ({
  createAgentSignalBridge: vi.fn(async () => ({ bridge: "agent-signals", close: vi.fn(async () => {}) })),
}));
vi.mock("./agent-events.js", () => ({
  createAgentEventLog: vi.fn(async () => ({ log: "agent-events", clear: vi.fn(async () => {}), close: vi.fn(async () => {}) })),
}));
vi.mock("./alfred-orchestrator.js", () => ({
  registerAlfredIpc: mocks.registerAlfredIpc,
}));

vi.mock("./desktop-state-ipc.js", () => ({
  registerDesktopStateIpc: mocks.registerDesktopStateIpc,
}));

vi.mock("./default-workspace-root.js", () => ({
  resolveDefaultWorkspaceRootPath: mocks.resolveDefaultWorkspaceRootPath,
}));

vi.mock("./layout-ipc.js", () => ({
  registerLayoutIpc: mocks.registerLayoutIpc,
}));
vi.mock("./notices-ipc.js", () => ({
  registerNoticesIpc: mocks.registerNoticesIpc,
}));

vi.mock("./layout-store.js", () => ({
  configureLayoutPersistence: mocks.configureLayoutPersistence,
}));

vi.mock("./persisted-desktop-state.js", () => ({
  createPersistedDesktopStateStore: mocks.createPersistedDesktopStateStore,
}));

vi.mock("./quit-guard.js", () => ({
  QUIT_GUARD_CANCEL_BUTTON: 0,
  QUIT_GUARD_CONFIRM_BUTTON: 1,
  didCancelTerminalQuit: mocks.didCancelTerminalQuit,
  shouldConfirmTerminalQuit: mocks.shouldConfirmTerminalQuit,
}));

vi.mock("./sessions-ipc.js", () => ({
  registerSessionsIpc: mocks.registerSessionsIpc,
}));

vi.mock("./analytics-ipc.js", () => ({
  registerAnalyticsIpc: vi.fn(),
}));

vi.mock("./preview-ipc.js", () => ({
  registerPreviewIpc: vi.fn(),
  watchPreviewFrames: vi.fn(),
}));

vi.mock("./staged-plan-store.js", () => ({
  configureStagedPlanPersistence: mocks.configureStagedPlanPersistence,
  isStagedSessionLaunchAllowed: mocks.isStagedSessionLaunchAllowed,
}));

vi.mock("./terminal-manager.js", () => ({
  configureTerminalPersistence: mocks.configureTerminalPersistence,
  flushTerminalPersistence: mocks.flushTerminalPersistence,
  getTerminalSessionCount: mocks.getTerminalSessionCount,
  killAllTerminalSessions: mocks.killAllTerminalSessions,
  registerTerminalIpc: mocks.registerTerminalIpc,
  savesTerminalData: vi.fn(() => true),
  pastePreviewNote: vi.fn(),
  pointTargetFor: vi.fn(),
  liveAgentClientIds: vi.fn(() => []),
  restartBlockers: vi.fn(() => []),
  waitForTerminalExits: mocks.waitForTerminalExits,
}));

vi.mock("./window-state.js", () => ({
  attachWindowStatePersistence: mocks.attachWindowStatePersistence,
  restoreWindowPresentation: mocks.restoreWindowPresentation,
  windowOptionsFromState: mocks.windowOptionsFromState,
}));

vi.mock("./preview-deploy.js", () => ({
  PREVIEW_DEPLOY_ENV_KEYS: [],
  startPreviewDeploy: vi.fn(() => null),
}));

vi.mock("./workspace-ipc.js", () => ({
  allowedWorkspaceRoots: mocks.allowedWorkspaceRoots,
  registerWorkspaceIpc: mocks.registerWorkspaceIpc,
}));

vi.mock("./workspace-store.js", () => ({
  createWorkspaceStore: mocks.createWorkspaceStore,
}));

describe("main quit persistence", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.appEventHandlers.clear();
    mocks.didCancelTerminalQuit.mockReturnValue(false);
    mocks.getTerminalSessionCount.mockReturnValue(0);
    mocks.shouldConfirmTerminalQuit.mockReturnValue(false);
    mocks.flushTerminalPersistence.mockResolvedValue(undefined);
  });

  it("logs rejected quit persistence flushes before allowing a controlled quit", async () => {
    const flushFailure = new Error("disk full");
    const terminalFlush = deferredPromise<void>();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.flushTerminalPersistence.mockReturnValueOnce(terminalFlush.promise);

    try {
      await import("./main.js");
      const beforeQuit = mocks.appEventHandlers.get("before-quit") as BeforeQuitHandler | undefined;
      expect(beforeQuit).toBeDefined();

      const event = { preventDefault: vi.fn() };
      beforeQuit?.(event);

      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(mocks.killAllTerminalSessions).toHaveBeenCalledTimes(1);
      await flushMicrotasks();
      expect(mocks.flushTerminalPersistence).toHaveBeenCalledTimes(1);
      expect(consoleError).not.toHaveBeenCalled();
      expect(mocks.app.quit).not.toHaveBeenCalled();

      terminalFlush.reject(flushFailure);
      await flushMicrotasks();

      expect(consoleError).toHaveBeenCalledWith("Failed to flush desktop state before quit.", flushFailure);
      expect(mocks.app.quit).toHaveBeenCalledTimes(1);
      expect(mocks.app.quit.mock.invocationCallOrder[0]).toBeGreaterThan(consoleError.mock.invocationCallOrder[0]!);
    } finally {
      consoleError.mockRestore();
    }
  });

  describe("when the quit save hangs", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function startHangingQuit() {
      const terminalFlush = deferredPromise<void>();
      mocks.flushTerminalPersistence.mockReturnValueOnce(terminalFlush.promise);
      await import("./main.js");
      const beforeQuit = mocks.appEventHandlers.get("before-quit") as BeforeQuitHandler | undefined;
      beforeQuit?.({ preventDefault: vi.fn() });
      return { beforeQuit, terminalFlush };
    }

    it("asks after a delay and starts no second flush on repeated Quit", async () => {
      const { beforeQuit } = await startHangingQuit();
      const repeated = { preventDefault: vi.fn() };
      beforeQuit?.(repeated);

      expect(repeated.preventDefault).toHaveBeenCalledTimes(1);
      expect(mocks.flushTerminalPersistence).toHaveBeenCalledTimes(1);
      expect(mocks.dialog.showMessageBox).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(mocks.dialog.showMessageBox).toHaveBeenCalledTimes(1);
      expect(mocks.app.quit).not.toHaveBeenCalled();
    });

    it("keeps waiting, asks again, and quits when the save finishes", async () => {
      const { terminalFlush } = await startHangingQuit();

      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mocks.dialog.showMessageBox).toHaveBeenCalledTimes(2);
      expect(mocks.app.quit).not.toHaveBeenCalled();

      terminalFlush.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.app.quit).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mocks.dialog.showMessageBox).toHaveBeenCalledTimes(2);
    });

    it("quits anyway on request without cancelling or repeating the save", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      mocks.dialog.showMessageBox.mockResolvedValueOnce({ response: 1 });
      await startHangingQuit();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(mocks.app.quit).toHaveBeenCalledTimes(1);
      expect(mocks.flushTerminalPersistence).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("Quitting before the desktop state finished saving.");
      warn.mockRestore();
    });
  });

  it("waits for killed terminals to report exit, then saves, before letting Electron tear down Node", async () => {
    const terminalExits = deferredPromise<void>();
    mocks.waitForTerminalExits.mockReturnValueOnce(terminalExits.promise);

    await import("./main.js");
    const beforeQuit = mocks.appEventHandlers.get("before-quit") as BeforeQuitHandler | undefined;
    beforeQuit?.({ preventDefault: vi.fn() });
    await flushMicrotasks();

    expect(mocks.killAllTerminalSessions).toHaveBeenCalledTimes(1);
    expect(mocks.waitForTerminalExits).toHaveBeenCalledTimes(1);
    expect(mocks.waitForTerminalExits.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.killAllTerminalSessions.mock.invocationCallOrder[0]!,
    );
    // Each exit schedules a save of its session; a save before them would miss it, and the next one would be cut off.
    expect(mocks.flushTerminalPersistence).not.toHaveBeenCalled();
    expect(mocks.app.quit).not.toHaveBeenCalled();

    terminalExits.resolve();
    await flushMicrotasks();

    expect(mocks.flushTerminalPersistence).toHaveBeenCalledTimes(1);
    expect(mocks.app.quit).toHaveBeenCalledTimes(1);
  });

  it("logs startup rejection before closing the desktop app", async () => {
    const startupFailure = new Error("startup failed");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.app.whenReady.mockRejectedValueOnce(startupFailure);

    try {
      await import("./main.js");
      await flushMicrotasks();

      expect(consoleError).toHaveBeenCalledWith("Failed to start Alfred desktop.", startupFailure);
      expect(mocks.app.quit).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("contains rejected background window reopens", async () => {
    const reopenFailure = new Error("desktop state unavailable");
    const getState = vi.fn()
      .mockResolvedValueOnce({ windowState: null })
      .mockRejectedValueOnce(reopenFailure);
    mocks.createPersistedDesktopStateStore.mockReturnValueOnce({ getState });
    mocks.app.whenReady.mockResolvedValueOnce(undefined);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);

    try {
      await import("./main.js");
      await flushMicrotasks();
      const activate = mocks.appEventHandlers.get("activate");
      expect(activate).toBeDefined();

      activate?.();
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith("Failed to reopen Alfred desktop.", reopenFailure);
      expect(mocks.app.quit).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      consoleError.mockRestore();
    }
  });

  it("contains rejected window reopens after cancelling terminal quit", async () => {
    const reopenFailure = new Error("desktop state unavailable");
    const getState = vi.fn()
      .mockResolvedValueOnce({ windowState: null })
      .mockRejectedValueOnce(reopenFailure);
    mocks.createPersistedDesktopStateStore.mockReturnValueOnce({ getState });
    mocks.app.whenReady.mockResolvedValueOnce(undefined);
    mocks.shouldConfirmTerminalQuit.mockReturnValueOnce(true);
    mocks.didCancelTerminalQuit.mockReturnValueOnce(true);
    mocks.BrowserWindow.getAllWindows.mockReturnValueOnce([]);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);

    try {
      await import("./main.js");
      await flushMicrotasks();
      await new Promise((resolve) => setImmediate(resolve));
      const beforeQuit = mocks.appEventHandlers.get("before-quit") as BeforeQuitHandler | undefined;
      expect(beforeQuit).toBeDefined();

      const event = { preventDefault: vi.fn() };
      beforeQuit?.(event);
      await new Promise((resolve) => setImmediate(resolve));

      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith("Failed to reopen Alfred desktop.", reopenFailure);
      expect(mocks.app.quit).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      consoleError.mockRestore();
    }
  });

  it("routes persisted desktop state warnings to the main-process log", async () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.app.whenReady.mockResolvedValueOnce(undefined);

    try {
      await import("./main.js");
      await flushMicrotasks();

      expect(mocks.createPersistedDesktopStateStore).toHaveBeenCalledWith({
        userDataPath: "/tmp/alfred-user-data",
        onWarning: expect.any(Function),
      });
      const options = mocks.createPersistedDesktopStateStore.mock.calls[0]?.[0] as
        | { onWarning?: (message: string, error: unknown) => void }
        | undefined;
      const warning = new Error("invalid state");
      options?.onWarning?.("Desktop state warning.", warning);

      expect(consoleWarn).toHaveBeenCalledWith("Desktop state warning.", warning);
    } finally {
      consoleWarn.mockRestore();
      consoleError.mockRestore();
    }
  });

  it("keeps the Electron window hidden when the E2E harness requests it", async () => {
    vi.stubEnv("ALFRED_E2E_HIDDEN", "1");
    mocks.app.whenReady.mockResolvedValueOnce(undefined);

    try {
      await import("./main.js");
      await flushMicrotasks();

      const window = mocks.BrowserWindow.mock.results[0]?.value;
      const readyToShow = window?.once.mock.calls.find(([eventName]: [string]) =>
        eventName === "ready-to-show"
      )?.[1] as (() => void) | undefined;
      expect(readyToShow).toBeTypeOf("function");

      readyToShow?.();

      expect(mocks.restoreWindowPresentation).toHaveBeenCalledTimes(1);
      expect(window?.show).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("shows the Electron window outside the hidden E2E harness", async () => {
    mocks.app.whenReady.mockResolvedValueOnce(undefined);

    await import("./main.js");
    await flushMicrotasks();

    const window = mocks.BrowserWindow.mock.results[0]?.value;
    const readyToShow = window?.once.mock.calls.find(([eventName]: [string]) =>
      eventName === "ready-to-show"
    )?.[1] as (() => void) | undefined;
    expect(readyToShow).toBeTypeOf("function");

    readyToShow?.();

    expect(window?.show).toHaveBeenCalledTimes(1);
  });

  it("blocks foreign main-frame navigation and popup windows while allowing Preview subframes", async () => {
    mocks.app.whenReady.mockResolvedValueOnce(undefined);
    await import("./main.js");
    await flushMicrotasks();

    const window = mocks.BrowserWindow.mock.results[0]?.value;
    const navigation = window.webContents.on.mock.calls.find(([name]: [string]) =>
      name === "will-frame-navigate"
    )?.[1] as ((event: { url: string; isMainFrame: boolean; frame: unknown; preventDefault: () => void }) => void) | undefined;
    const redirect = window.webContents.on.mock.calls.find(([name]: [string]) =>
      name === "will-redirect"
    )?.[1] as typeof navigation;
    expect(navigation).toBeTypeOf("function");
    expect(redirect).toBeTypeOf("function");

    const foreign = { url: "http://127.0.0.1:9999/takeover", isMainFrame: true, frame: null, preventDefault: vi.fn() };
    navigation?.(foreign);
    redirect?.(foreign);
    expect(foreign.preventDefault).toHaveBeenCalledTimes(2);

    const preview = { ...foreign, isMainFrame: false, preventDefault: vi.fn() };
    navigation?.(preview);
    redirect?.(preview);
    expect(preview.preventDefault).not.toHaveBeenCalled();

    const ownPageUrl = pathToFileURL(window.loadFile.mock.calls[0]?.[0] as string);
    const loadQuery = window.loadFile.mock.calls[0]?.[1]?.query as Record<string, string> | undefined;
    for (const [key, value] of Object.entries(loadQuery ?? {})) ownPageUrl.searchParams.set(key, value);
    const ownPage = { ...foreign, url: ownPageUrl.toString(), preventDefault: vi.fn() };
    navigation?.(ownPage);
    expect(ownPage.preventDefault).not.toHaveBeenCalled();
    expect(window.webContents.setWindowOpenHandler.mock.calls[0]?.[0]()).toEqual({ action: "deny" });

    // A page an agent wrote sits in an opaque frame of the main frame and may not navigate itself anywhere.
    const page = { ...foreign, isMainFrame: false, frame: { origin: "null", parent: window.webContents.mainFrame }, preventDefault: vi.fn() };
    navigation?.(page);
    expect(page.preventDefault).toHaveBeenCalledTimes(1);
    const grant = vi.fn();
    window.webContents.session.setPermissionRequestHandler.mock.calls[0]?.[0](window.webContents, "notifications", grant, { isMainFrame: false });
    expect(grant).toHaveBeenCalledWith(false);
  });

  it("blocks Preview from loading Alfred's configured dev origin, including another path", async () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "http://127.0.0.1:4310/");
    mocks.app.whenReady.mockResolvedValueOnce(undefined);
    try {
      await import("./main.js");
      await flushMicrotasks();

      const window = mocks.BrowserWindow.mock.results[0]?.value;
      expect(window.loadURL).toHaveBeenCalledWith(expect.stringMatching(/^http:\/\/127\.0\.0\.1:4310\//));
      const request = window.webContents.session.webRequest.onBeforeRequest.mock.calls[0]?.[1] as
        ((details: { webContentsId?: number; resourceType: string; url: string }, callback: (result: { cancel: boolean }) => void) => void);
      const check = (url: string, resourceType = "subFrame", webContentsId: number | undefined = 1) => {
        const callback = vi.fn();
        request({ url, resourceType, webContentsId }, callback);
        return callback.mock.calls[0]?.[0];
      };
      expect(check("http://127.0.0.1:4310/other")).toEqual({ cancel: true });
      expect(check("http://127.0.0.1:4311/")).toEqual({ cancel: false });
      expect(check("http://127.0.0.1:4310/other", "mainFrame")).toEqual({ cancel: false });
      expect(check("http://127.0.0.1:4310/other", "subFrame", 2)).toEqual({ cancel: false });
      // A page's worker can fetch with no window and no frame Electron can name; it stays off this Mac all the same.
      expect(check("https://127.0.0.1:8443/worker", "xhr", undefined)).toEqual({ cancel: true });
      expect(check("https://cdn.jsdelivr.net/npm/x.js", "xhr", undefined)).toEqual({ cancel: false });
      expect(check("https://127.0.0.1:8443/worker", "xhr", 2)).toEqual({ cancel: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("wires the agent event log, state signals and the staged-command gate into terminal IPC", async () => {
    mocks.app.whenReady.mockResolvedValueOnce(undefined);

    await import("./main.js");
    await flushMicrotasks();

    expect(mocks.registerTerminalIpc).toHaveBeenCalledWith(expect.objectContaining({
      agentEvents: expect.objectContaining({ log: "agent-events" }),
      agentSignals: expect.objectContaining({ bridge: "agent-signals" }),
      isStagedCommandAllowed: mocks.isStagedSessionLaunchAllowed,
      requireLaunchTickets: true,
    }));
    expect(mocks.registerDesktopStateIpc).toHaveBeenCalledWith(expect.anything(), { clearAgentEvents: expect.any(Function) });
  });

  it("keeps only keys added by the repo .env out of terminal sessions", async () => {
    vi.stubEnv("ALFRED_TEST_LAUNCH_KEY", "user-value");
    mocks.loadDotenv.mockReturnValueOnce({
      parsed: { ALFRED_TEST_APP_KEY: "app-value", ALFRED_TEST_LAUNCH_KEY: "dotenv-value" },
    });
    mocks.app.whenReady.mockResolvedValueOnce(undefined);

    try {
      await import("./main.js");
      await flushMicrotasks();

      expect(mocks.registerTerminalIpc).toHaveBeenCalledWith(expect.objectContaining({
        appOnlyEnvKeys: new Set(["ALFRED_TEST_APP_KEY"]),
      }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("exits immediately when another Alfred instance owns the desktop profile", async () => {
    mocks.app.requestSingleInstanceLock.mockReturnValueOnce(false);

    await import("./main.js");

    expect(mocks.app.exit).toHaveBeenCalledWith(0);
    expect(mocks.registerAlfredIpc).not.toHaveBeenCalled();
    expect(mocks.registerLayoutIpc).not.toHaveBeenCalled();
    expect(mocks.app.whenReady).not.toHaveBeenCalled();
    expect(mocks.appEventHandlers.size).toBe(0);
    expect(mocks.appEventHandlers.has("second-instance")).toBe(false);
    expect(mocks.appEventHandlers.has("window-all-closed")).toBe(false);
    expect(mocks.appEventHandlers.has("before-quit")).toBe(false);
  });

  it("focuses the existing window on second instance", async () => {
    const existingWindow = {
      isMinimized: vi.fn(() => true),
      restore: vi.fn(),
      focus: vi.fn(),
    };
    mocks.BrowserWindow.getAllWindows.mockReturnValueOnce([
      existingWindow as unknown as ElectronBrowserWindow,
    ]);

    await import("./main.js");
    const handler = mocks.appEventHandlers.get("second-instance");
    expect(handler).toBeDefined();

    handler?.();

    expect(existingWindow.restore).toHaveBeenCalledTimes(1);
    expect(existingWindow.focus).toHaveBeenCalledTimes(1);
  });

  it("ignores second instance when no window exists yet", async () => {
    mocks.BrowserWindow.getAllWindows.mockReturnValueOnce([]);

    await import("./main.js");
    const handler = mocks.appEventHandlers.get("second-instance");
    expect(handler).toBeDefined();

    expect(() => handler?.()).not.toThrow();
    expect(mocks.BrowserWindow.getAllWindows).toHaveBeenCalledTimes(1);
  });

  it("enables transparent native material in production on macOS only", async () => {
    const main = await import("./main.js");

    expect(main.windowMaterialConfiguration("linux")).toEqual({
      enabled: false,
      windowOptions: { backgroundColor: "#050607" },
    });
    expect(main.windowMaterialConfiguration("darwin")).toEqual({
      enabled: true,
      windowOptions: {
        backgroundColor: "#00000000",
        transparent: true,
        vibrancy: "under-window",
        visualEffectState: "active",
      },
    });
  });
});

function deferredPromise<T>(): {
  promise: Promise<T>;
  reject: (reason: unknown) => void;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}
