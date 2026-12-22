import { useState } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { PanelTab } from "../page-panel-state";
import { PagePanel, type PagePanelProps } from "./PagePanel";

vi.mock("./code-editor", () => ({
  createCodeEditor: (host: HTMLElement, _path: string, text: string) => {
    host.textContent = text;
    return { setText: (next: string) => { host.textContent = next; }, setChanges: () => {}, showLine: () => {}, destroy: () => {} };
  },
}));

const csv: PanelTab = { view: "code", path: "/p/data/weekly.csv", cwd: "/p" };
const code: PanelTab = { view: "code", path: "/p/src/weekly.ts", cwd: "/p" };
const files: Record<string, string> = {};
const onPastePath = vi.fn();
const onPasteText = vi.fn();

function panel(props: Partial<PagePanelProps> = {}) {
  return <Panel {...props} />;
}

function Panel(props: Partial<PagePanelProps>) {
  const [table, setTable] = useState(csv);
  return (
    <PagePanel
      agentLabel="Claude Code"
      folder="/p"
      now={0}
      tabs={[csv, code]}
      active={props.active ?? table}
      changedFiles={undefined}
      onSelect={setTable}
      onMove={() => {}}
      onCloseTab={() => {}}
      onFocusTerminal={() => {}}
      onPastePath={onPastePath}
      onPasteText={onPasteText}
      {...props}
    />
  );
}

beforeEach(() => {
  onPastePath.mockReset();
  onPasteText.mockReset();
  files[csv.path] = "week,sessions,note\n47,3,\"Bench, squat\"\n48,0,\n";
  files[code.path] = "export {};";
  vi.stubGlobal("alfredDesktop", {
    workspace: { fileMenu: async () => "copy", readTextFile: ({ path }: { path: string }) => Promise.resolve({ ok: true, text: files[path]!, modifiedAt: 0 }) },
  });
});

it("shows a CSV tab as a table and pastes the clicked row or the path", async () => {
  const user = userEvent.setup();
  render(panel());

  const grid = await screen.findByRole("grid", { name: "weekly.csv" });
  expect(within(grid).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["#", "week", "sessions", "note"]);
  expect(screen.queryByRole("button", { name: /Paste row/ })).toBeNull();

  await user.pointer({ target: screen.getByRole("tab", { name: "weekly.ts" }), keys: "[MouseRight]" });
  expect(await navigator.clipboard.readText()).toBe(code.path);
  expect(screen.getByRole("tab", { selected: true })).toHaveAccessibleName("weekly.csv");
  await user.click(within(grid).getByText("48"));
  expect(within(grid).getByRole("row", { selected: true })).toHaveAttribute("aria-rowindex", "3");
  await user.click(screen.getByRole("button", { name: "Paste row 2" }));
  await user.click(screen.getByRole("button", { name: "Paste path" }));
  await user.click(within(grid).getByText("47"));
  await user.click(screen.getByRole("button", { name: "Paste row 1" }));
  expect(onPasteText.mock.calls).toEqual([["data/weekly.csv:row2,week:48,sessions:0,note:"], ['data/weekly.csv:row1,week:47,sessions:3,note:"Bench, squat"']]);
  expect(onPastePath.mock.calls).toEqual([["/p/data/weekly.csv"]]);

  await user.click(screen.getByRole("button", { name: "Clear row selection" }));
  expect(screen.queryByRole("button", { name: /Paste row/ })).toBeNull();
  expect(grid).toHaveFocus();
});

it("selects a row from the keyboard", async () => {
  const user = userEvent.setup();
  render(panel());
  const grid = await screen.findByRole("grid");
  act(() => grid.focus());

  await user.keyboard("{ArrowDown}{ArrowDown}{ArrowUp}");
  expect(screen.queryByRole("row", { selected: true })).toBeNull();
  await user.keyboard("{Enter}");
  expect(screen.getByRole("button", { name: "Paste row 1" })).toBeVisible();
  await user.keyboard("{End} ");
  expect(screen.getByRole("button", { name: "Paste row 2" })).toBeVisible();
  expect(onPastePath).not.toHaveBeenCalled();
});

it("reads the file again after the agent's edit, and keeps the row and the Raw choice across tabs", async () => {
  const user = userEvent.setup();
  const { rerender } = render(panel());
  await user.click(await screen.findByText("48"));

  files[csv.path] = "week,sessions,note\n47,3,\n48,4,fixed\n";
  const changedFiles = [{ path: csv.path, additions: 2, deletions: 2 }];
  rerender(panel({ changedFiles }));
  expect(await screen.findByText("fixed")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Paste row 2" }));
  expect(onPasteText).toHaveBeenLastCalledWith("data/weekly.csv:row2,week:48,sessions:4,note:fixed");

  rerender(panel({ changedFiles, active: code }));
  expect(await screen.findByText("export {};")).toBeVisible();
  expect(screen.queryByRole("group", { name: "Show as" })).toBeNull();
  rerender(panel({ changedFiles }));
  expect(await screen.findByRole("row", { selected: true })).toHaveTextContent("48");

  await user.click(screen.getByRole("button", { name: "Raw" }));
  rerender(panel({ changedFiles, active: code }));
  rerender(panel({ changedFiles }));
  expect(screen.getByRole("button", { name: "Raw" })).toHaveAttribute("aria-pressed", "true");
  expect(await screen.findByText(/48,4,fixed/)).toBeVisible();
});

it("falls back to Raw with the reason for a malformed file, until the file is fixed", async () => {
  files[csv.path] = 'week,note\n48,"open\n';
  const { rerender } = render(panel());
  expect(await screen.findByText("Shown as raw text. The quote opened on line 2 is never closed.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Table" })).toBeDisabled();
  expect(await screen.findByText(/48,"open/)).toBeVisible();

  files[csv.path] = 'week,note\n48,"open"\n';
  rerender(panel({ changedFiles: [{ path: csv.path, additions: 1, deletions: 1 }] }));
  expect(await screen.findByRole("grid")).toBeVisible();
});

it("renders only the rows near the view of a large file", async () => {
  files[csv.path] = `n\n${Array.from({ length: 50_000 }, (_, index) => `v${index + 1}`).join("\n")}`;
  const { container } = render(panel());
  const grid = await screen.findByRole("grid");
  expect(grid).toHaveAttribute("aria-rowcount", "50001");
  expect(screen.getByText("50,000 rows")).toBeVisible();

  const scroller = container.querySelector(".csv-view-scroll")!;
  scroller.scrollTop = 40_000 * 38;
  fireEvent.scroll(scroller);
  expect(screen.getByText("v40001")).toBeVisible();
  expect(screen.queryByText("v1")).toBeNull();
  expect(within(grid).getAllByRole("row").length).toBeLessThan(200);
});
