import { appendFile } from "node:fs/promises";
import { expect, test } from "./support/electron-app";
import { listMainProcessTerminals, requiredHandle, setWindowSize } from "./support/app-state";
import { neutralScreenshotPointer } from "./support/privacy-safe-screenshot";
import { fixtureAgentOutput, launchedAgent, paintedScreen, sendHook } from "./support/fixture-agents";
import { startAgent } from "./support/work-layout";

test.use({ fixtureOptions: { extraProjects: ["Oracle", "Atlas", "Relay", "Ledger", "Compass", "Index", "Scribe"] } });

test("keeps the active pane, both project trees and a long approval in sync", async ({ harness }, info) => {
  const { app, page, paths } = harness;
  await setWindowSize(app, page, 1450, 910);
  const rail = page.getByTestId("project-navigator");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const title = async (label: string) => {
    const header = page.getByTestId("workbench-header");
    await header.getByRole("button", { name: /^More actions for / }).click();
    await page.getByRole("menuitem", { name: "Rename session" }).click();
    const field = header.getByRole("textbox", { name: /^Rename / });
    await field.fill(label);
    await field.press("Enter");
    await expect(header.locator(".workbench-session-title")).toHaveText(label);
  };
  const rename = async (before: string, name: string) => {
    await button(before + " project").hover();
    await button("Project menu for " + before).click();
    await page.getByRole("button", { name: /Rename project/i }).click();
    const field = page.getByRole("textbox", { name: "Project name" });
    await field.fill(name);
    await field.press("Enter");
  };
  const pin = async (before: string, name: string) => {
    await rename(before, name);
    await button(name + " project").hover();
    await button("Pin " + name).click();
  };
  const capture = async (name: string) => {
    await page.mouse.move(neutralScreenshotPointer.x, neutralScreenshotPointer.y);
    await page.screenshot({ path: info.outputPath(name + ".png"), animations: "disabled" });
  };
  await button("Hide shells").click();
  const first = await startAgent(page, "claude-1");
  await pin("Fixture Alpha", "IronLog");
  await title("Volume chart");
  const claude = await launchedAgent(paths.root, "claude", () => true);
  await appendFile(await fixtureAgentOutput(paths.root, "claude"), paintedScreen([
    "› Keep weeks with no sessions on the chart.", "",
    "● Read src/chart.ts and data/weekly.csv", "",
    "  Week 48 has no entries. Keep its axis label", "  and report zero volume for the week.", "",
    "● Updated the weekly series in src/chart.ts", "", "  + return weeks.map(week => ({", "  +   week, kg: totals.get(week) ?? 0", "  + }))", "",
    "  The chart now includes all 52 weeks.", "", "›",
  ]));
  await expect(first).toContainText("all 52 weeks");
  await sendHook(claude, "Stop", { last_assistant_message: "The chart now includes all 52 weeks." });
  const row = (id: string) => rail.locator(`.session-tree-row[data-session-id="${id}"]`);
  await expect(row("claude-1").locator(".status-your-turn")).toBeAttached();
  await page.keyboard.press("ControlOrMeta+i");
  await expect(page.getByTestId("context-column")).toHaveClass(/closed/);
  await capture("single");
  await button("Fixture Beta project").click();
  const second = await startAgent(page, "codex-1");
  await pin("Fixture Beta", "Alfred");
  await title("Restore panes");
  await appendFile(await fixtureAgentOutput(paths.root, "codex"), paintedScreen([
    "› Restore the selected pane on return.", "",
    "● Read session-scope.ts", "  Read workspace-switch.spec.ts", "",
    "● The window keeps the order of both panes.", "  Focus follows the selected session.", "",
    "  Checked the following transitions", "    ✓ Switch projects", "    ✓ Swap panes", "    ✓ Return from History", "", "›",
  ]));
  await expect(second).toContainText("Swap panes");
  await page.keyboard.press("ControlOrMeta+i");
  await button("Split terminal").click();
  await page.getByRole("menuitem", { name: /Volume chart.*IronLog/ }).click();
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("textbox", { name: "Search commands" }).fill("Swap with");
  await page.getByRole("option", { name: /Swap with/ }).click();
  await row("codex-1").click();
  await expect(second.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(row("codex-1")).toHaveAttribute("aria-current", "true");
  await expect(row("claude-1")).not.toHaveAttribute("aria-current");
  await expect(rail.locator(".session-tree-row")).toHaveCount(3);
  await expect(row("manual-1")).toBeVisible();
  await capture("pair");
  await title("Restore the selected terminal and working directory across all open projects");
  await sendHook(claude, "PermissionRequest", { tool_name: "Bash", tool_input: {
    command: "pnpm --filter @alfred/desktop exec vitest run src/renderer/components/SessionTree.test.tsx src/renderer/session-scope.test.ts",
  } });
  await expect(row("claude-1")).toContainText("Run tests?");
  await row("claude-1").click();
  await expect(first.locator(".xterm-helper-textarea")).toBeFocused();
  await title("Weekly volume totals including empty weeks at the start and end of the year");
  await row("codex-1").click();
  await setWindowSize(app, page, 1120, 720);
  expect(await rail.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await capture("long-names");
  await button("Hide sidebar").click();
  await expect(rail).toBeHidden();
  const header = page.getByTestId("workbench-header");
  const waiting = header.getByRole("button", { name: "Needs you, 1 session" });
  const dialog = page.getByRole("dialog", { name: "Needs you" });
  const input = second.locator(".xterm-helper-textarea");
  await expect(waiting.locator(".navigator-count")).toHaveText("1");
  await capture("hidden-waiting");
  await expect(input).toBeFocused();
  await page.keyboard.press("ControlOrMeta+j");
  await expect(dialog.getByRole("button", { name: /Open Weekly volume/ })).toBeFocused();
  const menu = (await dialog.boundingBox())!;
  const trigger = (await waiting.boundingBox())!;
  const pane = (await page.locator(".terminal-tile.selected .terminal-pane-head").boundingBox())!;
  expect(menu.x).toBeCloseTo(trigger.x, 0);
  expect(menu.y).toBeGreaterThanOrEqual(pane.y + pane.height);
  await capture("hidden-j");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(input).toBeFocused();
  await waiting.click();
  await expect(dialog).toBeVisible();
  await sendHook(claude, "Stop", { last_assistant_message: "Done" });
  await expect(dialog.getByRole("status")).toBeVisible();
  await expect(waiting).toHaveCount(0);
  await page.keyboard.press("Escape");
  await second.locator(".xterm-screen").click();
  await page.keyboard.press("ControlOrMeta+j");
  await expect(dialog).toBeFocused();
  const bar = (await header.boundingBox())!;
  expect((await dialog.boundingBox())!.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  await capture("hidden-empty");
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  await button("Show sidebar").click();
  await sendHook(claude, "PermissionRequest", { tool_name: "Bash", tool_input: {
    command: "vitest run " + "src/renderer/components/SessionTree.test.tsx ".repeat(6) + "&& rm -rf dist",
  } });
  await expect(row("claude-1")).toContainText("Run command?");
  const project = "IronLog training history and weekly volume reports across all programs";
  await row("claude-1").click();
  await rename("IronLog", project);
  await row("codex-1").click();
  await button("History").click();
  const results = page.getByRole("listbox", { name: "Session results" });
  const volume = results.getByRole("option", { name: /Weekly volume totals/ });
  await expect(volume.getByText(project, { exact: true })).toBeVisible();
  await expect(volume.getByText("Needs you", { exact: true })).toBeVisible();
  await expect(results.getByRole("option", { name: /Restore the selected terminal/ })).toContainText("Your turn");
  await volume.click();
  for (const [width, height] of [[1120, 720], [1440, 900]] as const) {
    await setWindowSize(app, page, width, height);
    expect(await volume.evaluate(node => node.scrollWidth <= node.clientWidth
      && [...node.querySelectorAll("time, [data-state]")].every(el => el.getBoundingClientRect().right <= node.getBoundingClientRect().right)
    )).toBe(true);
    await capture(`history-long-${width}`);
  }
  await button("Back to workspace").click();
  await setWindowSize(app, page, 1120, 720);
  await button("Views").click();
  await page.getByRole("menuitemcheckbox", { name: "Pin Analytics" }).click();
  await button("Analytics").click();
  await expect(page.getByRole("region", { name: "Analytics" })).toBeVisible();
  await button("Settings").click();
  await button("Solid").click();
  await button("Back to workspace").click();
  await expect(second.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(rail).toHaveCSS("background-color", "rgb(19, 19, 21)");
  await capture("solid");
  await page.keyboard.press("ControlOrMeta+3");
  await expect(button("Oracle project")).toHaveAttribute("aria-current", "location");
  harness.assertNoRuntimeErrors();
  await harness.closeActiveTerminals();
});

test("keeps live terminals across text changes and remembers preferences on launch", async ({ harness }, info) => {
  let { page, app } = harness;
  await setWindowSize(app, page, 1440, 900);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const capture = (name: string) => page.screenshot({path: info.outputPath(name + ".png")});
  const agent = await startAgent(page, "claude-1");
  await button("Split terminal").click();
  await page.getByRole("menuitem", {name:/zsh/}).click();
  const panes = page.locator("article[data-pane]:visible");
  await expect(panes).toHaveCount(2);
  const runtimeIds = async () => (await listMainProcessTerminals(page)).sessions.map(session => session.id).sort();
  const ids = await runtimeIds();
  const screen = await requiredHandle(agent.locator(".xterm-screen"), "existing screen");
  await page.keyboard.type("echo unfinished");
  await expect(panes.filter({hasText:"unfinished"})).toHaveCount(1);
  await button("Views").click();
  await page.getByRole("menuitemcheckbox", {name:"Pin Analytics"}).click();
  await button("Settings").click();
  await button("Solid").click();
  await button("Compact").click();
  await page.getByRole("switch", {name:"Restore layout on launch"}).click();
  await capture("appearance");
  await button("Terminal").click();
  await button("Increase font size").click();
  await button("Wide").click();
  await button("Block").click();
  await page.getByRole("combobox", {name:"Default program"}).selectOption("claude");
  await capture("terminal");
  await button("Shortcuts").click();
  await button("Change shortcut for History").click();
  await page.keyboard.press("k");
  await expect(page.getByRole("alert")).toContainText("Search");
  await page.keyboard.press("y");
  await capture("shortcuts");
  await button("Privacy").click();
  await capture("privacy");
  await page.keyboard.press("Escape");
  await expect(agent.locator(".xterm-rows")).toHaveCSS("font-size","14px");
  await expect(panes.filter({hasText:"unfinished"})).toHaveCount(1);
  expect(await screen.evaluate(node => node.isConnected)).toBe(true);
  expect(await runtimeIds()).toEqual(ids);
  await capture("live-text");
  ({ page, app } = await harness.restart());
  await setWindowSize(app, page, 1440, 900);
  await expect(button("Analytics")).toBeVisible();
  await expect(page.locator(".desktop-frame")).toHaveAttribute("data-solid","true");
  await expect(page.locator("article[data-pane]:visible")).toHaveCount(0);
  expect(await runtimeIds()).toHaveLength(0);
  await page.keyboard.press("ControlOrMeta+y");
  await expect(page.getByRole("region", {name:"History"})).toBeVisible();
  await page.keyboard.press("ControlOrMeta+n");
  await expect(page.getByRole("radio", {name:/^Claude/})).toBeChecked();
  await button("Settings").click();
  await button("Terminal").click();
  await expect(page.getByRole("status").filter({hasText:"14 px"})).toBeVisible();
});
