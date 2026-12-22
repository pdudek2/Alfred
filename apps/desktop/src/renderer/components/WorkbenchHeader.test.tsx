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
  onTogglePreview: vi.fn(),
  openFiles: null,
  filesOpen: false,
  onToggleFiles: vi.fn(),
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

  it("leaves History its own heading and keeps the hidden sidebar reachable", () => {
    const { rerender } = renderHeader({ activeSurface: "sessions", selectedSession: liveA });
    expect(screen.queryByTestId("workbench-header")).toBeNull();
    rerender(<WorkbenchHeader {...baseProps} now={Date.now()} activeSurface="sessions" selectedSession={liveA} onShowSidebar={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Show sidebar" })).toBeVisible();
    expect(screen.queryByText(liveA.title)).not.toBeInTheDocument();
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

  it("keeps file access available when the sidebar is hidden", async () => {
    const onBrowseFiles = vi.fn();
    const onShowSidebar = vi.fn();
    renderHeader({ onBrowseFiles, onShowSidebar });
    await userEvent.click(screen.getByRole("button", { name: "Browse files" }));
    expect(onBrowseFiles).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
    expect(onShowSidebar).toHaveBeenCalledOnce();
  });
});
