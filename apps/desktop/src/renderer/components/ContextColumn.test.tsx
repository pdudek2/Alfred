import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionTile } from "../session-state";
import { ContextColumn, type ContextColumnProps } from "./ContextColumn";

const sessionA: SessionTile = {
  id: "session-a",
  title: "Codex · session A",
  workspaceId: "workspace-a",
  cwd: "/workspace/a",
  source: "manual",
  stage: "live",
  runtimeId: "runtime-a",
};

const sessionB: SessionTile = {
  ...sessionA,
  id: "session-b",
  title: "Claude · session B",
  runtimeId: "runtime-b",
};

const baseProps = {
  onClose: () => {},
  contextOpen: true,
  focusRequestKey: 0,
  filterFocusKey: 0,
  shortcutModifier: "Cmd" as const,
  tab: "details" as const,
  onSelectTab: () => {},
  session: null,
  timelineProps: { session: sessionA },
};

type ContextOverrides = Partial<ContextColumnProps> & {
  dismissalSuspended?: boolean;
  tile?: SessionTile;
};

function contextWith(overrides: ContextOverrides = {}) {
  const { tile: session, ...props } = overrides;
  const contextProps = {
    ...baseProps,
    ...props,
    timelineProps: {
      ...baseProps.timelineProps,
      ...props.timelineProps,
      session: session ?? props.timelineProps?.session ?? sessionA,
    },
  } as ContextColumnProps;
  return <ContextColumn {...contextProps} />;
}

function renderContext(overrides: ContextOverrides = {}) {
  return render(contextWith(overrides));
}

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

describe("Details tab", () => {
  it("shows Location for the focused session", () => {
    renderContext({ tile: { ...sessionA, agentKind: "codex" } });
    const location = screen.getByRole("region", { name: "Location" });
    expect(location.querySelector("dl")).toBeNull();
    expect(location).toHaveTextContent("/workspace/a");
    expect(within(location).getByTitle("/workspace/a")).toHaveTextContent("/workspace/a");
  });

  it("leaves Escape to whatever has focus, as a column rather than a drawer", () => {
    const confirmation = document.createElement("button");
    document.body.append(confirmation);
    renderContext({ contextOpen: true });
    confirmation.focus();
    expect(fireEvent.keyDown(confirmation, { key: "Escape" })).toBe(true);
    screen.getByRole("tab", { name: "Details" }).focus();
    expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(true);
  });

  it("exposes one Tools column whose tabs are Files, Changes and Details", () => {
    renderContext({ contextOpen: true });

    const column = screen.getByRole("complementary", { name: "Tools" });
    expect(column).toHaveAttribute("data-testid", "context-column");
    expect(within(column).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Files", "Changes", "Details"]);
    expect(within(column).getByRole("tab", { name: "Details" })).toHaveAttribute("aria-selected", "true");
    expect(column).toHaveTextContent("⌘I");
    expect(within(column).queryByRole("button", { name: "Close Details panel" })).toBeNull();
    expect(column.querySelectorAll(".context-drawer")).toHaveLength(1);
    expect(column.querySelector(".side-dock-stack")).toBeNull();
  });

  it("focuses its selected tab when the column opens", async () => {
    const { rerender } = renderContext({ contextOpen: false });

    rerender(contextWith({ contextOpen: true, focusRequestKey: 1 }));

    await waitFor(() => expect(screen.getByRole("tab", { name: "Details" })).toHaveFocus());
  });

  it("leaves focus where it is when Details closes from outside", async () => {
    const workspaceTrigger = document.createElement("button");
    document.body.append(workspaceTrigger);
    const { rerender } = renderContext({ contextOpen: true, focusRequestKey: 1 });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Details" })).toHaveFocus());

    workspaceTrigger.focus();
    rerender(contextWith({ contextOpen: false }));

    await waitFor(() => expect(workspaceTrigger).toHaveFocus());
  });

  it("keeps focus with a higher panel when Details opens under it", async () => {
    const palette = document.createElement("input");
    document.body.append(palette);
    palette.focus();
    const { rerender } = renderContext({ contextOpen: false });
    rerender(contextWith({ contextOpen: true, dismissalSuspended: true, focusRequestKey: 1 }));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(palette).toHaveFocus();
  });

  it("rebinds the visible timeline to the selected session without a second status rail", () => {
    const { rerender } = renderContext({ tile: sessionA, contextOpen: true });
    expect(screen.getByLabelText("Agent activity")).toHaveTextContent(sessionA.title);

    rerender(contextWith({ tile: sessionB, contextOpen: true }));

    expect(screen.getByLabelText("Agent activity")).toHaveTextContent(sessionB.title);
    expect(screen.getByTestId("context-column").children).toHaveLength(1);
  });

  it("lists the agent's changed files once with their totals, and opens one", () => {
    const opened: string[] = [];
    let selected = "";
    renderContext({
      tab: "changes",
      onSelectTab: (tab) => { selected = tab; },
      session: {
        folder: "/workspace/a",
        activePath: null,
        changedFiles: [
          { path: "/workspace/a/src/app.ts", additions: 3, deletions: 1 },
          { path: "/workspace/a/src/new.ts", additions: 4, deletions: 0, added: true },
        ],
        onOpen: (path) => opened.push(path),
        onPastePath: () => {},
        onPathChange: () => {},
      },
    });
    expect(screen.getByRole("tab", { name: "Changes 2" })).toHaveAttribute("aria-selected", "true");
    const list = screen.getByRole("region", { name: "Changed files" });
    expect(list).toHaveTextContent("This session+7−1");
    expect(within(list).getAllByRole("button").map((row) => row.textContent)).toEqual(["TSapp.tssrc+3−1M", "TSnew.tssrc+4A"]);
    fireEvent.click(within(list).getByRole("button", { name: /new\.ts/ }));
    expect(opened).toEqual(["/workspace/a/src/new.ts"]);
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    expect(selected).toBe("files");
  });
});
