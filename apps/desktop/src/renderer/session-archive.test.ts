import { describe, expect, it } from "vitest";
import { archivePlace, markSessions, parseArchiveMarks } from "./session-archive";

const DAY = 86_400_000;
const NOW = 100 * DAY;
const session = (quietDays: number, lifecycle: "live" | "recoverable" = "recoverable") =>
  ({ lineageKey: "codex:1", lifecycle, updatedAt: NOW - quietDays * DAY });

describe("archivePlace", () => {
  it("archives by age only past the chosen limit, and never a live session", () => {
    expect(archivePlace(session(13), {}, "After 14 days", NOW)).toBe("recent");
    expect(archivePlace(session(15), {}, "After 14 days", NOW)).toBe("archived");
    expect(archivePlace(session(15), {}, "After 30 days", NOW)).toBe("recent");
    expect(archivePlace(session(99), {}, "Never", NOW)).toBe("recent");
    expect(archivePlace({ ...session(0), updatedAt: 0 }, {}, "After 14 days", NOW)).toBe("recent");
    expect(archivePlace(session(99, "live"), {}, "After 14 days", NOW)).toBe("recent");
  });

  it("follows what the user chose until the conversation moves again", () => {
    for (const as of ["archived", "discarded"] as const) {
      const marks = markSessions({}, ["codex:1"], as, NOW - 2 * DAY);
      expect(archivePlace(session(3), marks, "Never", NOW)).toBe(as);
      expect(archivePlace(session(1), marks, "Never", NOW)).toBe("recent");
    }
  });

  it("gives a conversation taken out of the archive a fresh wait", () => {
    const marks = markSessions({}, ["codex:1"], "kept", NOW - DAY);
    expect(archivePlace(session(50), marks, "After 14 days", NOW)).toBe("recent");
    expect(archivePlace(session(50), marks, "After 14 days", NOW + 14 * DAY)).toBe("archived");
  });
});

it("drops malformed marks instead of hiding conversations", () => {
  expect(parseArchiveMarks(null)).toEqual({});
  expect(parseArchiveMarks("{oops")).toEqual({});
  expect(parseArchiveMarks("[1]")).toEqual({});
  expect(parseArchiveMarks('{"a":{"as":"archived","at":5},"b":{"as":"gone","at":5},"c":null,"d":{"as":"kept"}}'))
    .toEqual({ a: { as: "archived", at: 5 } });
});
