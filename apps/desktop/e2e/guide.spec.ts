import { expect, test } from "./support/electron-app";
import { setWindowSize } from "./support/app-state";

test("shows where a command lives and opens the guide", async ({ harness }, info) => {
  const { app, page } = harness;
  await setWindowSize(app, page, 1440, 900);
  const tile = page.locator('article[data-session-id="manual-1"]');
  const input = tile.locator(".xterm-helper-textarea");
  const search = page.getByRole("textbox", { name: "Search commands" });
  const cue = page.locator("#control-cue");
  const rail = page.getByTestId("project-navigator");
  const find = async (query: string) => {
    await page.keyboard.press("ControlOrMeta+k");
    await search.fill(query);
  };
  await expect(tile).toHaveClass(/\bready\b/);
  await tile.locator(".xterm-screen").click();

  await find("split");
  await page.screenshot({ path: info.outputPath("palette.png") });
  await page.keyboard.press("Alt+Enter");
  await expect(cue).toContainText("Bring a running session beside this one");
  await expect(page.getByRole("button", { name: "Split terminal" })).toBeFocused();
  await page.screenshot({ path: info.outputPath("split.png") });
  await page.keyboard.press("Escape");
  await expect(cue).toBeHidden();
  await expect(input).toBeFocused();

  await find("zsh");
  await page.keyboard.press("Alt+Enter");
  await expect(cue).toContainText("⌥ click visits it");
  await expect(page.locator(".session-peek")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("session.png") });
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();

  await rail.getByRole("button", { name: "Hide sidebar" }).click();
  await find("settings");
  await page.getByRole("button", { name: /^Show me/ }).click();
  await expect(rail.getByRole("button", { name: "Settings" })).toBeFocused();
  await expect(cue).toBeVisible();
  await page.screenshot({ path: info.outputPath("settings.png") });
  await page.keyboard.press("Escape");
  await expect(rail).toBeHidden();
  await page.getByRole("button", { name: "Show sidebar" }).click();

  await find("guide");
  await page.keyboard.press("Enter");
  const guide = page.getByRole("dialog", { name: "Guide and shortcuts" });
  await expect(guide).toContainText("Undo the last paste");
  await page.screenshot({ path: info.outputPath("guide.png") });
  await expect(guide.getByRole("region", { name: "Guide" })).toBeFocused();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(search).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(guide).toBeHidden();
  await expect(input).toBeFocused();

  await find("split terminal");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu", { name: /beside this one/ })).toBeVisible();
  await page.keyboard.press("Escape");
  harness.assertNoRuntimeErrors();
  await harness.closeActiveTerminals();
});
