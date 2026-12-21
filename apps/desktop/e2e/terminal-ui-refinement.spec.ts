import { appendFile } from "node:fs/promises";
import { expect, test } from "./support/electron-app";
import { fixtureAgentOutput } from "./support/fixture-agents";
import { openDetails, startAgent, treeRow, openNewSession } from "./support/work-layout";

test("each session names its kind in the top bar and the deck keeps one terminal beside Details", async ({ harness }, testInfo) => {
  const { app, page } = harness;
  await addSession(page, "New Codex session");
  await addSession(page, "New Claude session");

  const tiles = page.getByTestId("terminal-tile");
  await expect(tiles).toHaveCount(2);
  // The focused session names its kind in the top bar; the other waits in the rail's tree and keeps its kind while hidden.
  const kind = page.getByTestId("workbench-header").locator(".session-meta-kind");
  await expect(kind).toHaveText("Claude");
  await expect(page.locator(".terminal-tile.kind-codex")).toHaveCount(1);

  const manualTile = page.locator('.terminal-tile[data-session-id="manual-1"]');
  await expect(manualTile).toHaveClass(/in-drawer/);
  const manualInput = manualTile.getByRole("textbox", { name: "Terminal input" });
  // A session started from New session takes the keyboard once it connects; text typed before that lands in its terminal.
  await expect(page.locator(".terminal-tile.kind-claude").getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  await manualInput.fill("codex");
  await manualInput.press("Enter");
  await expect(treeRow(page, "manual-1").locator(".kind-codex")).toBeVisible();
  await expect(manualTile).toHaveClass(/in-drawer/);
  await expect(kind).toHaveText("Claude");
  await treeRow(page, "manual-1").click();
  await expect(kind).toHaveText("Codex");
  await expect(tiles).toHaveCount(3);
  await expect.poll(() => tiles.evaluateAll(
    (nodes) => nodes.every((node) => node.classList.contains("ready")),
  )).toBe(true);
  await expect(manualTile).toHaveClass(/selected/);

  for (const [width, height] of [[1120, 720], [1686, 980]] as const) {
    await app.evaluate(({ BrowserWindow }, bounds) => {
      BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, ...bounds });
    }, { width, height });
    await expect(page.locator('[data-testid="terminal-tile"]:visible')).toHaveCount(1);
    // Below 1200 px Details starts hidden and opens beside the terminal on request. The wide window keeps it open.
    const column = page.getByTestId("context-column");
    if (width < 1200) {
      await expect(column).toHaveClass(/\bclosed\b/);
      await openDetails(page);
    }
    await expect(column).toHaveClass(/\bopen\b/);
    const [focus] = await tileGeometry(page.locator('[data-testid="terminal-tile"]:visible'));
    const detailsBox = await page.getByTestId("context-column").boundingBox();
    expect(detailsBox).not.toBeNull();
    expect(detailsBox!.width).toBeGreaterThanOrEqual(259);
    expect(focus!.left + focus!.width).toBeLessThanOrEqual(detailsBox!.x);
    expect(focus!.width).toBeGreaterThan(detailsBox!.width);
    expect(focus!.scrollWidth).toBeLessThanOrEqual(focus!.clientWidth);
    await page.screenshot({ path: testInfo.outputPath(`terminal-identities-deck-${width}x${height}.png`) });
  }
});

test("scrolls the focused terminal, not the deck column, under the wheel", async ({ harness }) => {
  const { app, page, paths } = harness;
  const terminalTile = await startAgent(page, "claude-1");
  // Whatever is appended to the fixture agent's file, it prints.
  await appendFile(await fixtureAgentOutput(paths.root, "claude"), `${Array.from({ length: 240 }, (_, index) => index + 1).join("\n")}\n`);

  const host = terminalTile.getByTestId("xterm-host");
  await expect(host).toContainText("240");
  const initialTerminalRowCount = await host.locator(".xterm-rows > div").count();
  expect(initialTerminalRowCount).toBeGreaterThan(0);
  for (let index = 1; index <= 5; index += 1) {
    await startAgent(page, `codex-${index}`);
  }
  await treeRow(page, "claude-1").click();
  await expect(terminalTile).not.toHaveAttribute("aria-hidden", "true");
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1120, height: 720 });
  });

  const screen = host.locator(".xterm-screen");
  const column = page.locator(".terminal-grid-column");
  const slider = host.locator(".scrollbar.vertical .slider");
  await column.evaluate((element) => { element.scrollTop = 0; });
  await expect.poll(() => column.evaluate((element) => element.scrollTop)).toBe(0);
  await expect.poll(async () => {
    const [screenBounds, columnBounds] = await Promise.all([screen.boundingBox(), column.boundingBox()]);
    if (!screenBounds || !columnBounds) return false;
    return screenBounds.y >= columnBounds.y && screenBounds.y < columnBounds.y + columnBounds.height;
  }).toBe(true);
  await expect.poll(() => host.locator(".xterm-rows > div").count()).toBeLessThan(initialTerminalRowCount);
  await screen.hover();

  const terminalPositionBeforeHistoryScroll = await slider.evaluate(
    (element) => Number.parseFloat((element as HTMLElement).style.top),
  );
  await page.mouse.wheel(0, -10_000);
  await expect.poll(() => column.evaluate((element) => element.scrollTop)).toBe(0);
  await expect.poll(() => slider.evaluate(
    (element) => Number.parseFloat((element as HTMLElement).style.top),
  )).not.toBe(terminalPositionBeforeHistoryScroll);
  const terminalHistoryPosition = await slider.evaluate(
    (element) => Number.parseFloat((element as HTMLElement).style.top),
  );

  let terminalBottomPosition = terminalHistoryPosition;
  await expect.poll(async () => {
    const positionBeforeWheel = await slider.evaluate(
      (element) => Number.parseFloat((element as HTMLElement).style.top),
    );
    await page.mouse.wheel(0, 120);
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    terminalBottomPosition = await slider.evaluate(
      (element) => Number.parseFloat((element as HTMLElement).style.top),
    );
    return terminalBottomPosition === positionBeforeWheel;
  }, { intervals: [16] }).toBe(true);
  expect(terminalBottomPosition).toBeGreaterThan(terminalHistoryPosition);
  await expect.poll(() => column.evaluate((element) => element.scrollTop)).toBe(0);

  await page.mouse.wheel(0, 120);
  await expect.poll(() => column.evaluate((element) => element.scrollTop)).toBe(0);
  expect(await slider.evaluate(
    (element) => Number.parseFloat((element as HTMLElement).style.top),
  )).toBe(terminalBottomPosition);

});

test("manual terminal adopts the Claude runtime identity", async ({ harness }, testInfo) => {
  const { page } = harness;
  const manualTile = page.locator('.terminal-tile[data-session-id="manual-1"]');
  const manualInput = manualTile.getByRole("textbox", { name: "Terminal input" });

  await manualInput.fill("claude");
  await manualInput.press("Enter");

  await expect(page.locator('.session-tree-row[data-session-id="manual-1"] .kind-claude')).toBeVisible();
  await expect(manualTile).toHaveClass(/in-drawer/);
  await page.screenshot({ path: testInfo.outputPath("manual-claude-runtime-identity.png") });
});

async function addSession(page: import("@playwright/test").Page, name: string): Promise<void> {
  await openNewSession(page);
  const sheet = page.getByRole("form", { name: "New session", exact: true });
  await expect(sheet).toBeVisible();
  const kind = name.includes("Codex") ? /^Codex/ : name.includes("Claude") ? /^Claude/ : /^Terminal/;
  const radio = sheet.getByRole("radio", { name: kind });
  await radio.click();
  await expect(radio).toBeChecked();
  await sheet.getByRole("button", { name: "Start", exact: true }).click();
}

async function tileGeometry(tiles: import("@playwright/test").Locator) {
  return tiles.evaluateAll((nodes) => nodes.map((node) => {
    const element = node as HTMLElement;
    const rect = element.getBoundingClientRect();
    return {
      clientWidth: element.clientWidth,
      height: Math.round(rect.height),
      left: Math.round(rect.left),
      scrollWidth: element.scrollWidth,
      top: Math.round(rect.top),
      width: Math.round(rect.width),
    };
  }));
}
