import { beforeEach, describe, expect, it, vi } from "vitest";
import { noticesChannels } from "../shared/notices-ipc.js";

type Listener = (event: unknown, value: unknown) => unknown;

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, (event: unknown, value: unknown) => unknown>();
  class MockNotification {
    static isSupported = () => true;
    static all: MockNotification[] = [];
    handlers = new Map<string, () => void>();
    close = vi.fn();
    show = vi.fn();
    constructor(readonly options: { title: string; body: string; silent: boolean }) { MockNotification.all.push(this); }
    on(name: string, handler: () => void) { this.handlers.set(name, handler); return this; }
    emit(name: string) { this.handlers.get(name)?.(); }
  }
  const window = { isMinimized: vi.fn(() => true), restore: vi.fn(), show: vi.fn() };
  return { listeners, MockNotification, window, app: { focus: vi.fn(), setBadgeCount: vi.fn() } };
});

vi.mock("electron", () => ({
  app: mocks.app,
  BrowserWindow: { fromWebContents: () => mocks.window },
  Notification: mocks.MockNotification,
}));
vi.mock("./trusted-ipc.js", () => {
  const register = (channel: string, listener: Listener) => { mocks.listeners.set(channel, listener); };
  return { trustedIpc: { handle: register, on: register } };
});

const { registerNoticesIpc } = await import("./notices-ipc.js");

const sender = { isDestroyed: () => false, send: vi.fn() };
const call = (channel: string, value: unknown) => mocks.listeners.get(channel)!({ sender }, value);
const notice = { sessionId: "s1", title: "Codex needs you", body: "Fix login", sound: false };

describe("session notices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.MockNotification.all = [];
    registerNoticesIpc();
  });

  it("reports whether macOS showed the notice", async () => {
    const shown = call(noticesChannels.show, notice);
    mocks.MockNotification.all[0]!.emit("show");
    await expect(shown).resolves.toBe(true);
    const refused = call(noticesChannels.show, notice);
    mocks.MockNotification.all[1]!.emit("failed");
    await expect(refused).resolves.toBe(false);
    await expect(call(noticesChannels.show, { title: "no session" })).resolves.toBe(false);
  });

  it("keeps one notice per session and takes it back on request", () => {
    void call(noticesChannels.show, notice);
    void call(noticesChannels.show, notice);
    const [first, second] = mocks.MockNotification.all;
    expect(first!.close).toHaveBeenCalledOnce();
    call(noticesChannels.dismiss, "s1");
    expect(second!.close).toHaveBeenCalledOnce();
  });

  it("brings the window forward and names the clicked session", () => {
    void call(noticesChannels.show, notice);
    mocks.MockNotification.all[0]!.emit("click");
    expect(mocks.window.restore).toHaveBeenCalled();
    expect(mocks.window.show).toHaveBeenCalled();
    expect(sender.send).toHaveBeenCalledWith(noticesChannels.open, "s1");
  });

  it("accepts only a whole number for the Dock", () => {
    for (const value of [2, -1, 1.5, "3"]) call(noticesChannels.setBadge, value);
    expect(mocks.app.setBadgeCount.mock.calls).toEqual([[2]]);
  });
});
