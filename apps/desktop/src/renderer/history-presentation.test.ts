import { describe, expect, it } from "vitest";
import type { SessionSummary } from "../shared/sessions-ipc";
import { historyRow, historyTimestamp } from "./history-presentation";

const now = new Date(2026, 11, 21, 0, 9).getTime();
const summary: SessionSummary = {
  source: "external-codex",
  kind: "codex",
  project: { id: "A", label: "Alfred" },
  locationLabel: "scratch",
  updatedAt: now,
  sessionKey: "external-codex:1",
  lineageKey: "codex:1",
  contentSessionKey: "codex:1",
  title: "Test",
  lifecycle: "read-only",
};

describe("History presentation", () => {
  it("uses the external source and falls back to the folder for unassigned sessions", () => {
    expect(historyRow(summary, undefined, now)).toMatchObject({ program: "Codex CLI", project: "Alfred" });
    const unassigned = { ...summary, project: { id: null, label: "Unassigned" } };
    expect(historyRow(unassigned, undefined, now).project).toBe("scratch");
  });

  it("keeps local midnight on the same day as the list", () => {
    expect(historyTimestamp(now)).toBe("Mon, Dec 21, 2026 · 00:09");
  });
});
