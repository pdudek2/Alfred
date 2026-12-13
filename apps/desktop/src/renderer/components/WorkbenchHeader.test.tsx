import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionTile } from "../session-state";
import { WorkbenchHeader, type WorkbenchHeaderProps } from "./WorkbenchHeader";

const liveA: SessionTile = {
  id: "live-a",
  runtimeId: "runtime-a",
  title: "Claude implementation",
  workspaceId: "A",
  cwd: "/workspace",
  source: "manual",
  stage: "live",
  runtimeStatus: "live",
};

const liveB: SessionTile = {
  ...liveA,
  id: "live-b",
  runtimeId: "runtime-b",
  title: "Codex review",
};

const baseProps = {
  activeSurface: "work",
  previewAvailable: true,
  previewOpen: false,
  projectDetail: "…/project · main",
  projectLabel: "Alfred",
  selectedSession: liveA,
  shortcutModifier: "Cmd",
  onOpenCommandPalette: vi.fn(),
  onTogglePreview: vi.fn(),
  openFiles: null,
  filesOpen: false,
  onToggleFiles: vi.fn(),
  needsYouCount: 0,
  needsYouOpen: false,
  onToggleNeedsYou: vi.fn(),
} satisfies Omit<WorkbenchHeaderProps, "now">;

function renderHeader(overrides: Partial<WorkbenchHeaderProps> = {}) {
  return render(<WorkbenchHeader {...baseProps} now={Date.now()} {...overrides} />);
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("WorkbenchHeader", () => {
  it("names the project and the focused session in the breadcrumb", () => {
    renderHeader({ selectedSession: liveB });
    const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(breadcrumb).toHaveTextContent("AlfredCodex review");
    expect(within(breadcrumb).getByText("Alfred")).toHaveAttribute("title", "…/project · main");
    expect(breadcrumb.querySelector(".session-status-glyph")).toBeInTheDocument();
  });

  it("shows only the project when no session is focused", () => {
    renderHeader({ selectedSession: null, previewAvailable: false });
    expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent(/^Alfred$/);
    expect(screen.queryByRole("tablist", { name: "Session view" })).not.toBeInTheDocument();
  });

  it("names the open file the toggle shows or brings back, and how many more are open", () => {
    const onToggleFiles = vi.fn();
    const { rerender } = renderHeader({ openFiles: { active: { view: "code", path: "/p/src/CodeView.tsx", cwd: "/p" }, more: 2 }, filesOpen: true, onToggleFiles });
    const toggle = screen.getByRole("button", { name: "Hide open files, CodeView.tsx and 2 more" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(toggle).toHaveTextContent("TSCodeView.tsx+2");
    fireEvent.click(toggle);
    expect(onToggleFiles).toHaveBeenCalledOnce();
    rerender(<WorkbenchHeader {...baseProps} now={Date.now()} openFiles={{ active: { view: "code", path: "/p/a.css", cwd: "/p" }, more: 0 }} filesOpen={false} />);
    expect(screen.getByRole("button", { name: "Show open files, a.css" })).toHaveAttribute("aria-pressed", "false");
  });

  it("shows History outside the deck without leaking the selected session", () => {
    renderHeader({ activeSurface: "sessions", selectedSession: liveA });
    expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent(/^History$/);
    expect(screen.queryByText(liveA.title)).not.toBeInTheDocument();
    expect(screen.queryByRole("tablist", { name: "Session view" })).not.toBeInTheDocument();
  });

  it("follows History with the session open in its reader, glyph and all", () => {
    renderHeader({
      activeSurface: "sessions",
      selectedSession: liveA,
      historySelection: { title: "Oracle memory schema v2", status: { kind: "asleep", label: "asleep" } },
    });
    const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(breadcrumb).toHaveTextContent("HistoryOracle memory schema v2");
    expect(within(breadcrumb).getByLabelText("status asleep")).toBeInTheDocument();
    // The deck's focused session stays out of History's breadcrumb.
    expect(screen.queryByText(liveA.title)).not.toBeInTheDocument();
  });

  it("ignores a History selection while the deck is showing", () => {
    renderHeader({
      selectedSession: liveB,
      historySelection: { title: "Oracle memory schema v2", status: { kind: "asleep", label: "asleep" } },
    });
    expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("AlfredCodex review");
    expect(screen.queryByText("Oracle memory schema v2")).not.toBeInTheDocument();
  });

  it("toggles Preview from one pressed button, with no Terminal tab", async () => {
    const user = userEvent.setup();
    const { rerender } = renderHeader();
    const preview = screen.getByRole("button", { name: "Preview" });
    expect(preview).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("tab", { name: "Terminal" })).not.toBeInTheDocument();

    await user.click(preview);
    expect(baseProps.onTogglePreview).toHaveBeenCalledOnce();

    rerender(<WorkbenchHeader {...baseProps} now={Date.now()} previewOpen />);
    expect(screen.getByRole("button", { name: "Preview" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Preview" }));
    expect(baseProps.onTogglePreview).toHaveBeenCalledTimes(2);
  });

  it("offers Preview only once a local dev server is running", () => {
    renderHeader({ previewAvailable: false });
    expect(screen.queryByRole("button", { name: "Preview" })).not.toBeInTheDocument();
  });

  it("exposes search and leaves New session to the deck and Details to the side column", () => {
    renderHeader();
    expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open command palette" })).toHaveTextContent("⌘K");
  });

  it("hides the Needs you count at zero and toggles the popover from it", async () => {
    const user = userEvent.setup();
    const onToggleNeedsYou = vi.fn();
    const { rerender } = renderHeader({ needsYouCount: 0, onToggleNeedsYou });
    expect(screen.queryByRole("button", { name: /^Needs you/ })).not.toBeInTheDocument();

    rerender(<WorkbenchHeader {...baseProps} now={Date.now()} needsYouCount={1} onToggleNeedsYou={onToggleNeedsYou} />);
    const single = screen.getByRole("button", { name: "Needs you, 1 session" });
    expect(single).toHaveTextContent("1 needs you");
    expect(single).toHaveAttribute("aria-expanded", "false");

    rerender(<WorkbenchHeader {...baseProps} now={Date.now()} needsYouCount={3} needsYouOpen onToggleNeedsYou={onToggleNeedsYou} />);
    const trigger = screen.getByRole("button", { name: "Needs you, 3 sessions" });
    expect(trigger).toHaveTextContent("3 need you");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    await user.click(trigger);
    expect(onToggleNeedsYou).toHaveBeenCalledOnce();
  });
});
