import { expect, test } from "./support/electron-app";
import { listMainProcessTerminals, setWindowSize } from "./support/app-state";
import { startAgent, treeRow } from "./support/work-layout";

test("opens, visits, renames and closes sessions from their sidebar rows", async ({ harness }, info) => {
  const { app, page } = harness;
  const shot = (name: string) => page.screenshot({ path: info.outputPath(name + ".png"), animations: "disabled" });
  // The native menu is a system window, so the test records its labels and clicks the wanted one.
  const pick = (label: string) => app.evaluate(({ Menu }, wanted) => {
    Menu.prototype.popup = function popup(this: Electron.Menu) {
      (globalThis as { menuLabels?: string[] }).menuLabels = this.items.map(item => item.label);
      this.items.find(item => item.label === wanted)!.click();
    };
  }, label);
  const labels = () => app.evaluate(() => (globalThis as { menuLabels?: string[] }).menuLabels);
  const choose = async (id: string, label: string) => {
    await pick(label);
    await treeRow(page, id).click({ button: "right" });
  };
  const panes = page.locator("article[data-pane]:visible");
  const tile = (id: string) => page.locator(`article[data-session-id="${id}"]`);
  const input = (id: string) => tile(id).locator(".xterm-helper-textarea");
  const rail = page.getByTestId("project-navigator");

  await setWindowSize(app, page, 1440, 900);
  await startAgent(page, "claude-1");
  await startAgent(page, "codex-1");
  await startAgent(page, "codex-2");
  const before = (await listMainProcessTerminals(page)).sessions.map(session => session.id).sort();
  await expect(input("codex-2")).toBeFocused();

  await treeRow(page, "claude-1").click({ modifiers: ["Shift"] });
  await expect(panes).toHaveCount(2);
  await expect(input("claude-1")).toBeFocused();

  await treeRow(page, "codex-1").click({ modifiers: ["Alt"] });
  await expect(input("codex-1")).toBeFocused();
  await expect(tile("claude-1")).toBeHidden();
  await shot("visit");
  await page.getByRole("button", { name: /^Back to workspace/ }).click();
  await expect(panes).toHaveCount(2);
  await expect(input("claude-1")).toBeFocused();

  await choose("codex-1", "Visit");
  await expect(input("codex-1")).toBeFocused();
  expect(await labels()).toEqual(["New worker…", "Copy path", "", "Visit", "Open beside", "", "Rename session", "Close session"]);
  await page.getByRole("button", { name: /^Back to workspace/ }).click();

  await choose("codex-2", "Pin pane");
  await expect(page.getByRole("button", { name: /^Unpin / })).toBeVisible();
  expect(await labels()).toEqual(["New worker…", "Copy path", "", "Show only this session", "Remove pane", "Pin pane", "", "Rename session", "Close session"]);
  await choose("claude-1", "Remove pane");
  await expect(tile("claude-1")).toBeHidden();
  await choose("claude-1", "Open below");
  const [top, bottom] = await Promise.all([tile("codex-2").boundingBox(), tile("claude-1").boundingBox()]);
  expect(bottom!.y).toBeGreaterThanOrEqual(top!.y + top!.height);

  await choose("codex-1", "Rename session");
  const name = rail.getByRole("textbox", { name: /^Rename / });
  await expect(name).toBeFocused();
  await name.fill("Weekly tests");
  await shot("rename-session");
  await name.press("Enter");
  await expect(treeRow(page, "codex-1")).toContainText("Weekly tests");
  await expect(input("claude-1")).toBeFocused();
  expect((await listMainProcessTerminals(page)).sessions.map(session => session.id).sort()).toEqual(before);

  const project = (label: string) => rail.getByRole("button", { name: label + " project", exact: true });
  await pick("Rename project");
  await project("Fixture Beta").click({ button: "right" });
  const field = rail.getByRole("textbox", { name: "Project name" });
  await field.fill("Not saved");
  await field.press("Escape");
  await expect(project("Fixture Beta")).toBeVisible();
  await expect(input("claude-1")).toBeFocused();
  await project("Fixture Beta").click({ button: "right" });
  await field.fill("Beta");
  await shot("rename-project");
  await field.press("Enter");
  await expect(project("Beta")).toBeVisible();
  await expect(project("Fixture Alpha")).toHaveAttribute("aria-current", "location");
  await pick("Pin project");
  await project("Beta").click({ button: "right" });
  await expect(rail.getByRole("list", { name: "Pinned projects" })).toContainText("Beta");
  await pick("New session");
  await project("Beta").click({ button: "right" });
  await expect(page.getByRole("form", { name: "New session", exact: true })).toContainText("Beta");
  await page.keyboard.press("Escape");

  await choose("codex-1", "Close session");
  await expect(treeRow(page, "codex-1")).toHaveCount(0);
  await expect.poll(async () => (await listMainProcessTerminals(page)).sessions.length).toBe(before.length - 1);
  harness.assertNoRuntimeErrors();
  await harness.closeActiveTerminals();
});
