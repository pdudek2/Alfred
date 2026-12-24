import { describe, expect, it } from "vitest";
import { sessionNotices, type NoticePreferences, type SeenSessions } from "./session-notices";
import type { SessionTile } from "./session-state";

const prefs: NoticePreferences = { noticeNeedsYou: true, noticeFinished: "After a minute", noticeFailed: true, noticeSound: false };

type Signal = NonNullable<SessionTile["agentSignal"]>["state"];

function agent(state: Signal, overrides: Partial<SessionTile> = {}): SessionTile {
  return {
    id: "s1", title: "Fix login", workspaceId: "A", cwd: "/repo", source: "manual", stage: "live", runtimeStatus: "live",
    agentKind: "codex", command: "codex", promptSubmitted: true, agentSignal: { state, at: 0, source: "hook" }, ...overrides,
  };
}

/** Feeds each step to the next and returns what the last one said. */
function follow(steps: [now: number, session: SessionTile | null][], options: { prefs?: Partial<NoticePreferences>; watched?: string[] } = {}) {
  let seen: SeenSessions = new Map();
  let last: ReturnType<typeof sessionNotices> | undefined;
  for (const [now, session] of steps) {
    last = sessionNotices({
      seen, now, sessions: session ? [session] : [], projectLabel: () => "Alfred",
      watchedIds: new Set(options.watched), prefs: { ...prefs, ...options.prefs },
    });
    seen = last.seen;
  }
  return last!;
}

describe("sessionNotices", () => {
  it("tells once that an agent needs you, and says nothing about sessions it sees for the first time", () => {
    const asks = agent("needs-you");
    expect(follow([[0, asks]]).notices).toEqual([]);
    expect(follow([[0, agent("working")], [1_000, asks]]).notices)
      .toEqual([{ sessionId: "s1", title: "Codex needs you", body: "Fix login, in Alfred", sound: false }]);
    expect(follow([[0, agent("working")], [1_000, asks], [2_000, asks]]).notices).toEqual([]);
    expect(follow([[0, agent("working")], [1_000, asks]], { prefs: { noticeSound: true } }).notices[0]?.sound).toBe(true);
    expect(follow([[0, agent("working")], [1_000, asks]], { prefs: { noticeNeedsYou: false } }).notices).toEqual([]);
  });

  it("stays quiet about the session on screen", () => {
    expect(follow([[0, agent("working")], [1_000, agent("needs-you")]], { watched: ["s1"] }).notices).toEqual([]);
  });

  it("tells about finished work by its length, counting the time across a question", () => {
    const short: [number, SessionTile][] = [[0, agent("working")], [59_000, agent("your-turn")]];
    const long: [number, SessionTile][] = [[0, agent("working")], [30_000, agent("needs-you")], [40_000, agent("working")], [125_000, agent("your-turn")]];
    expect(follow(short).notices).toEqual([]);
    expect(follow(short, { prefs: { noticeFinished: "Always" } }).notices).toMatchObject([{ title: "Codex finished", body: "Fix login, in Alfred" }]);
    expect(follow(long).notices).toMatchObject([{ title: "Codex finished", body: "Fix login, in Alfred, after 2 min" }]);
    expect(follow(long, { prefs: { noticeFinished: "Never" } }).notices).toEqual([]);
  });

  it("leaves a worker's finished turn to its orchestrator, but not its question", () => {
    const worker = { parentSessionId: "boss" };
    expect(follow([[0, agent("working", worker)], [90_000, agent("your-turn", worker)]]).notices).toEqual([]);
    expect(follow([[0, agent("working", worker)], [90_000, agent("needs-you", worker)]]).notices).toHaveLength(1);
  });

  it("tells when an agent stops with an error, and ignores shells", () => {
    const failed = { runtimeStatus: "error" as const };
    expect(follow([[0, agent("working")], [1_000, agent("working", failed)]]).notices).toMatchObject([{ title: "Codex stopped" }]);
    const shell = { agentKind: "shell" as const, command: "zsh" };
    expect(follow([[0, agent("working", shell)], [1_000, agent("working", { ...shell, ...failed })]]).notices).toEqual([]);
  });

  it("takes a notice back once it is answered, looked at or its session is gone", () => {
    const asked: [number, SessionTile][] = [[0, agent("working")], [1_000, agent("needs-you")]];
    expect(follow([...asked, [2_000, agent("needs-you")]]).settled).toEqual([]);
    expect(follow([...asked, [2_000, agent("working")]]).settled).toEqual(["s1"]);
    expect(follow([...asked, [2_000, null]]).settled).toEqual(["s1"]);
    const { seen } = follow(asked);
    expect(sessionNotices({
      seen, now: 2_000, sessions: [agent("needs-you")], projectLabel: () => undefined, watchedIds: new Set(["s1"]), prefs,
    }).settled).toEqual(["s1"]);
  });
});
