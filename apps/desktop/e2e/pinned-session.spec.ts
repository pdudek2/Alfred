import type { ElementHandle, Locator, Page } from "@playwright/test";
import type { TerminalListResult } from "../src/shared/terminal-ipc";
import { expect, test } from "./support/electron-app";
import { startAgent, treeRow } from "./support/work-layout";

type DesktopTerminalWindow = Window & {
  alfredDesktop?: { terminal: { list(): Promise<TerminalListResult> } };
};

test("pins below the focus, rotates the pair and unpins without removing or remounting either terminal", async ({ harness }) => {
  const { page } = harness;
  const pinTile = await startAgent(page, "claude-1");
  const focusTile = await startAgent(page, "claude-2");
  await expect(focusTile).not.toHaveAttribute("aria-hidden", "true");
  await expect(pinTile).toHaveAttribute("aria-hidden", "true");
  const focusHost = await handle(focusTile.getByTestId("xterm-host"));
  const pinHost = await handle(pinTile.getByTestId("xterm-host"));
  const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
  await expect(breadcrumb).toContainText("Claude");

  // The palette pins under the focus; the row offers Open beside only while its session is out of view.
  const pinRow = treeRow(page, "claude-1");
  const pinEntry = pinRow.locator("xpath=..");
  await pinRow.hover();
  await expect(pinEntry.getByRole("button", { name: /^Open .* beside$/ })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("textbox", { name: "Search commands" }).fill("under the focus");
  await page.getByRole("option", { name: /^Pin Claude under/ }).click();

  await expect(pinTile).not.toHaveAttribute("aria-hidden", "true");
  await expect(pinTile).toHaveAttribute("aria-label", /^Pinned: /);
  await expect(pinEntry.getByRole("button", { name: /^Open .* beside$/ })).toHaveCount(0);
  await expect(pinTile.locator(".pane-pin")).toHaveAttribute("aria-pressed", "true");
  const [focusBox, pinBox] = [await focusTile.boundingBox(), await pinTile.boundingBox()];
  expect(focusBox && pinBox && focusBox.y + focusBox.height < pinBox.y).toBe(true);
  expect(focusBox!.height / pinBox!.height).toBeGreaterThan(1.4);
  expect(focusBox!.height / pinBox!.height).toBeLessThan(1.6);
  await expectSameNode(focusHost, focusTile.getByTestId("xterm-host"));
  await expectSameNode(pinHost, pinTile.getByTestId("xterm-host"));

  await pinTile.getByTestId("xterm-host").click();
  await page.keyboard.type("echo pinned-input");
  await page.keyboard.press("Enter");
  await expect.poll(() => terminalBuffer(page, "claude-1")).toContain("pinned-input");
  await expect(breadcrumb).toContainText("Claude");

  // Beside the focus, half and half (v5 Split), and back under it, without remounting either terminal.
  await expect(pinRow).toHaveAttribute("aria-current", "true");
  const arrange = async (shape: string) => {
    await page.getByRole("button", { name: "Layout", exact: true }).click();
    await page.getByRole("menuitemradio", { name: shape }).click();
  };
  await arrange("Side by side");
  await expect(page.getByTestId("terminal-grid")).not.toHaveAttribute("data-stacked");
  const [leftBox, rightBox] = [await focusTile.boundingBox(), await pinTile.boundingBox()];
  expect(leftBox!.x + leftBox!.width).toBeLessThan(rightBox!.x);
  expect(Math.abs(leftBox!.width - rightBox!.width)).toBeLessThan(4);
  await expectSameNode(focusHost, focusTile.getByTestId("xterm-host"));
  await expectSameNode(pinHost, pinTile.getByTestId("xterm-host"));
  await arrange("Stacked");
  await expect(page.getByTestId("terminal-grid")).toHaveAttribute("data-stacked", "true");
  await pinTile.getByRole("button", { name: /^Unpin / }).click();
  await expect(pinTile).toBeVisible();
  await expect(pinTile.locator(".pane-pin")).toHaveAttribute("aria-pressed", "false");
  await pinTile.locator(".pane-remove").click();
  await expect(pinTile).toHaveAttribute("aria-hidden", "true");
  await expect(focusTile.locator(".xterm-helper-textarea")).toBeFocused();
  await expectSameNode(focusHost, focusTile.getByTestId("xterm-host"));
  await expectSameNode(pinHost, pinTile.getByTestId("xterm-host"));
});

async function handle(locator: Locator): Promise<ElementHandle<HTMLElement>> {
  const element = await locator.elementHandle();
  if (!element) throw new Error("Expected the xterm host to be attached.");
  return element as ElementHandle<HTMLElement>;
}

async function expectSameNode(before: ElementHandle<HTMLElement>, current: Locator): Promise<void> {
  const after = await handle(current);
  expect(await before.evaluate((node, next) => node.isSameNode(next) && node.isConnected, after)).toBe(true);
}

async function terminalBuffer(page: Page, clientId: string): Promise<string> {
  const result = await page.evaluate(() => (window as DesktopTerminalWindow).alfredDesktop!.terminal.list());
  return result.sessions.find((session) => session.clientId === clientId)?.buffer ?? "";
}
