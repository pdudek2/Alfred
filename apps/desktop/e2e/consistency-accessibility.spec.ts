import { realpath } from "node:fs/promises";
import type { ElectronApplication, Locator, Page } from "@playwright/test";
import { expect, test } from "./support/electron-app";
import { requiredHandle, setWindowSize } from "./support/app-state";
import { openDetails, openNewTerminalSheet, settleTerminalTileAnimations, startAgent, surfaceButton, treeRow } from "./support/work-layout";
import { collectControlOverflowEvidence } from "./support/control-overflow-evidence";
import { privacySafeScreenshotStyle } from "./support/privacy-safe-screenshot";

test.use({
  fixtureOptions: {
    externalSessionFixture: "mixed",
    stagedItems: 1,
    restoredSessions: 1,
  },
});

test("keeps utility surfaces accessible without replacing xterm", async ({ harness }, testInfo) => {
  const { app, page, paths } = harness;
  await setWindowSize(app, page, 1440, 900);

  await openNewTerminalSheet(page);
  await expect(page.getByRole("form", { name: "New session", exact: true })).toBeVisible();
  await page.getByRole("form", { name: "New session", exact: true })
    .getByRole("button", { name: "Start", exact: true }).click();
  // The shell runs in the drawer; an agent holds the deck and the top bar's session details.
  const workScreen = page.locator('.terminal-tile[data-session-id="manual-1"] .xterm-screen');
  await expect(workScreen).toBeAttached();
  const screenBefore = await requiredHandle(workScreen, "initial Work xterm screen");
  await expectFixedCellTerminalFont(page.locator('.terminal-tile[data-session-id="manual-1"] .xterm-rows'), "13px");
  await startAgent(page, "codex-1");
  await expectSansFont(page.getByTestId("workbench-header").locator(".session-meta-kind"));

  const runtimeId = await page.evaluate(async () => {
    const terminalApi = window.alfredDesktop?.terminal;
    if (!terminalApi) throw new Error("Desktop terminal API is unavailable.");
    const runtime = (await terminalApi.list()).sessions.find((session) => session.clientId === "manual-1");
    if (!runtime) throw new Error("Manual terminal runtime is missing.");
    return runtime.id;
  });
  const terminalEvidence = "ZAŻÓŁĆ_GĘŚLĄ_JAŹŃ";
  const terminalEvidenceCommand = [
    "printf '%s\\n' '+------+----------------+\\n| ANSI | fixed cell     |\\n+------+----------------+'",
    "printf '%b\\n' '\\033[31mANSI czerwony\\033[0m'",
    "printf '%s\\n' '/Users/alfred/very/long/path/with-punctuation--[]{}()!@#$%^&+=/session-trust-work-polish.txt'",
    "printf '%s\\n' 'git diff -- apps/desktop/src/renderer/styles.css; pnpm test -- --runInBand?!'",
    `printf '%s\\n' '${terminalEvidence}'`,
  ].join("; ");
  await page.evaluate(({ id, data }) => {
    const terminalApi = window.alfredDesktop?.terminal;
    if (!terminalApi) throw new Error("Desktop terminal API is unavailable.");
    terminalApi.write({ id, data: `${data}\r` });
  }, { id: runtimeId, data: terminalEvidenceCommand });
  await expect.poll(() => workScreen.textContent()).toContain(terminalEvidence);
  await expectNativeTerminalInk(app, workScreen);
  await page.screenshot({
    path: testInfo.outputPath("sans-xterm-1440x900.png"),
  });
  await openNewTerminalSheet(page);
  await expect(page.getByRole("form", { name: "New session", exact: true })).toBeVisible();
  await page.getByRole("form", { name: "New session", exact: true })
    .getByRole("button", { name: "Start", exact: true }).click();
  // The new terminal claims focus once it starts; let that settle before driving menus.
  await expect(page.locator('[data-testid="drawer-terminal-tile"][data-session-id="manual-2"]')
    .getByRole("textbox", { name: "Terminal input" })).toBeFocused();

  const workspaceTrigger = page.getByRole("button", { name: "Project menu for Fixture Alpha" });
  await workspaceTrigger.click();
  const workspaceActions = page.getByRole("dialog", { name: "Project actions" });
  await expect(workspaceActions).toBeVisible();
  await expectMinimumHeight(workspaceActions.getByRole("button").first(), 40);
  await expectSansFont(workspaceActions.locator("button strong").first(), "13px");
  await page.keyboard.press("Escape");
  await expect(workspaceTrigger).toBeFocused();

  const launchTrigger = page.getByRole("button", { name: "New session", exact: true });
  await launchTrigger.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("radio", { name: /^Claude/ }).click();
  const prepareWork = page.getByRole("form", { name: "New session" });
  await expect(prepareWork).toBeVisible();
  await expectSansFont(prepareWork.getByRole("button").first(), "12px");
  await page.keyboard.press("Escape");
  await expect(launchTrigger).toBeFocused();

  const paletteTrigger = page.getByRole("button", { name: "Open command palette" });
  await paletteTrigger.click();
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  // The backdrop covers the top bar too, so a click beside the palette closes it instead of pressing a button there.
  const paletteBox = (await paletteTrigger.boundingBox())!;
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.className, {
    x: paletteBox.x + paletteBox.width / 2,
    y: paletteBox.y + paletteBox.height / 2,
  })).toBe("command-palette-backdrop");
  expect(await palette.locator(".command-palette-list").evaluate((node) => (
    getComputedStyle(node).scrollbarColor
  ))).not.toBe("auto");
  await expectMinimumHeight(palette.getByRole("option").first(), 36);
  await expectSansFont(palette.locator("[role='option'] span").first(), "13px");
  await expectSansFont(palette.locator("kbd").first());
  await palette.getByRole("textbox", { name: "Search commands" }).fill("no-such-command");
  await expect(palette.getByRole("status")).toHaveText("No matching command.");
  await page.keyboard.press("Escape");
  await expect(paletteTrigger).toBeFocused();

  await selectSurface(page, "Details");
  const context = page.getByRole("complementary", { name: "Tools" });
  await expect(context).toBeVisible();
  await expectSansFont(context);
  await page.screenshot({
    path: testInfo.outputPath("context-1440x900.png"),
    style: privacySafeScreenshotStyle,
  });
  expect(await context.evaluate((node) => getComputedStyle(node).boxShadow)).toBe("none");
  const contextTimeline = context.locator(".agent-timeline-panel");
  await expect(contextTimeline).toBeVisible();
  expect(await contextTimeline.evaluate((node) => {
    const style = getComputedStyle(node);
    return style.boxShadow === "none" && style.borderRadius === "0px";
  })).toBe(true);
  const contextScreen = await requiredHandle(workScreen, "Work xterm before closing Context");
  // ⌘I hides Details; with nothing else to return to, the keyboard goes back to the focused terminal.
  await page.keyboard.press("ControlOrMeta+i");
  await expect(page.getByTestId("context-drawer")).toHaveAttribute("aria-hidden", "true");
  await expect(page.locator('[data-testid="terminal-tile"]:visible').getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  const contextScreenAfterClose = await requiredHandle(workScreen, "Work xterm after closing Context");
  expect(await contextScreen.evaluate(
    (before, after) => before.isSameNode(after) && before.isConnected,
    contextScreenAfterClose,
  )).toBe(true);
  await expect(workScreen).toContainText(terminalEvidence);

  await selectSurface(page, "Settings");
  const privacy = page.getByRole("region", { name: "Settings" });
  await privacy.getByRole("button", { name: "Privacy" }).click();
  await expect(privacy).toBeVisible();
  await expectSansFont(privacy);
  // Settings uses the New sheet's 30 px buttons.
  await expectMinimumHeight(privacy.getByRole("button", { name: "Keep recent" }), 30);
  expect(await collectControlOverflowEvidence(page, {
    controlSelector: ".settings-content button:not(:disabled)",
    verticalScrollOwners: [{ id: "settings-content", label: "Settings content", selector: ".settings-content" }],
  })).toEqual([]);

  await selectSurface(page, "History");
  const sessions = page.getByRole("region", { name: "History" });
  // The transcripts carry a fixed, old date.
  await sessions.getByRole("combobox", { name: "Archive asleep sessions" }).selectOption("Never");
  await expectSansFont(sessions);
  await sessions
    .getByRole("listbox", { name: "Session results" })
    .getByRole("option", { name: /Mapped resumable session 01/i })
    .click();
  const runDetailsTrigger = page.getByRole("button", { name: "Run details" });
  // A quiet text control on the canvas: 24px of target, not the 32px of a framed button.
  await expectMinimumHeight(runDetailsTrigger, 24);
  await expectSansFont(sessions.locator("time").first());

  await page.screenshot({
    path: testInfo.outputPath("consistency-1440x900.png"),
    style: privacySafeScreenshotStyle,
  });

  await setWindowSize(app, page, 1120, 720);
  await sessions.getByRole("button", { name: "Filters" }).click();
  const sessionsScope = sessions.getByRole("group", { name: "Session scope controls" });
  const projectScope = sessionsScope.getByRole("combobox", { name: "Project scope" });
  await expect(projectScope).toBeVisible();
  await expect(sessionsScope.getByRole("status", { name: "Session count" })).toBeVisible();
  const geometry = await sessionsScope.evaluate((node) => {
    const rect = (selector: string) => node.querySelector(selector)!.getBoundingClientRect();
    return {
      heading: rect("h1"),
      search: rect("input"),
      filters: rect(".history-filters"),
      project: rect(".sessions-navigator__project select"),
      sources: rect("[role='tablist']"),
    };
  });
  const centerY = (rect: DOMRect) => rect.y + rect.height / 2;
  expect(Math.abs(centerY(geometry.heading) - centerY(geometry.search))).toBeLessThan(1);
  expect(Math.abs(centerY(geometry.search) - centerY(geometry.filters))).toBeLessThan(1);
  expect(geometry.filters.left).toBeGreaterThanOrEqual(geometry.search.right + 8);
  expect(geometry.project.top).toBeGreaterThan(geometry.search.bottom);
  expect(geometry.sources.left).toBeGreaterThan(geometry.project.right);
  expect(await projectScope.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await projectScope.focus();
  await expect(projectScope).toBeFocused();
  await expect(sessions.locator(".sessions-results")).toBeVisible();
  await expect(sessions.locator(".sessions-reader")).toBeVisible();
  expect(await collectControlOverflowEvidence(page, {
    controlSelector: ".sessions-navigator__scope select, .sessions-navigator__scope [role='status']",
    verticalScrollOwners: [],
  })).toEqual([]);
  await sessions.locator(".history-header").screenshot({
    path: testInfo.outputPath("sessions-controls-1120x720.png"),
  });
  await page.screenshot({
    path: testInfo.outputPath("sessions-1120x720.png"),
    style: privacySafeScreenshotStyle,
  });
  await runDetailsTrigger.click();
  const runDetails = page.getByRole("complementary", { name: "Run details" });
  await expect(runDetails).toBeVisible();
  await expectMinimumHeight(runDetails.getByRole("button", { name: "Close Run details" }), 24);
  await expect(page.locator(".sessions-reader__scroll")).toBeHidden();
  expect(await collectControlOverflowEvidence(page, {
    controlSelector: ".sessions-run-details button:not(:disabled)",
    verticalScrollOwners: [{
      id: "run-details",
      label: "Run details",
      selector: ".sessions-run-details",
    }],
  })).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath("consistency-1120x720.png"),
    style: privacySafeScreenshotStyle,
  });
  await runDetails.getByRole("button", { name: "Close Run details" }).click();
  await expect(runDetailsTrigger).toBeFocused();

  await selectSurface(page, "Work");
  // Off macOS the shortcut is Control J, which a focused terminal keeps as a newline.
  await page.getByRole("button", { name: "Open command palette" }).focus();
  await page.keyboard.press("ControlOrMeta+J");
  const needsYou = page.getByRole("dialog", { name: "Needs you" });
  await expect(needsYou).toContainText("Nothing needs you right now.");
  await expectSansFont(needsYou);
  await page.keyboard.press("Escape");
  await expect(needsYou).toBeHidden();
  // Swap the deck's focus from the rail's tree; the hidden agent keeps no inline grid placement.
  await startAgent(page, "codex-2");
  await treeRow(page, "codex-1").click();
  const hiddenAgent = page.locator('article[data-testid="terminal-tile"][data-session-id="codex-2"]');
  await expect(hiddenAgent).toHaveAttribute("aria-hidden", "true");
  expect(await hiddenAgent.evaluate((node) => (
    node instanceof HTMLElement ? node.style.gridRow : ""
  ))).toBe("");
  await treeRow(page, "codex-2").click();
  await expect(hiddenAgent).not.toHaveAttribute("aria-hidden", "true");
  await expect.poll(() => hiddenAgent.evaluate((node) => (
    node instanceof HTMLElement ? node.style.gridRow : ""
  ))).toBe("");
  // The first shell comes back on its drawer tab with the screen it drew.
  await page.getByRole("tab").and(page.locator('[data-session-id="manual-1"]')).click();
  const firstTerminal = page.locator('.terminal-tile[data-session-id="manual-1"]');
  const firstTerminalScreen = firstTerminal.locator(".xterm-screen");
  await expect(firstTerminal).toHaveClass(/in-drawer/);
  await expect(firstTerminalScreen).toBeVisible();
  await expect(firstTerminalScreen).toContainText(terminalEvidence);
  await firstTerminalScreen.locator(".xterm-helper-textarea").focus();
  await page.evaluate(() => new Promise<void>((resolve) => {
    let remainingFrames = 8;
    const nextFrame = () => {
      remainingFrames -= 1;
      if (remainingFrames === 0) resolve();
      else requestAnimationFrame(nextFrame);
    };
    requestAnimationFrame(nextFrame);
  }));
  await page.screenshot({
    path: testInfo.outputPath("sans-xterm-1120x720.png"),
  });
  await expectNativeTerminalInk(app, firstTerminalScreen);

  const screenAfter = await requiredHandle(firstTerminalScreen, "restored Work xterm screen");
  expect(await screenBefore.evaluate(
    (before, after) => before.isSameNode(after) && before.isConnected,
    screenAfter,
  )).toBe(true);

  await setLongSessionTitle(page, "codex-2");
  await setWindowSize(app, page, 1440, 900);
  await expectStableSessionChrome(page, "codex-2", paths.workspaceA, false);

  // At the minimum window the breadcrumb has to cut the title.
  await setWindowSize(app, page, 1120, 720);
  await expectStableSessionChrome(page, "codex-2", paths.workspaceA, true);

});

async function selectSurface(
  page: Page,
  surface: "Work" | "History" | "Details" | "Settings",
): Promise<void> {
  if (surface === "Details") {
    await openDetails(page);
    return;
  }
  await surfaceButton(page, surface).click();
}

async function setLongSessionTitle(page: Page, sessionId: string): Promise<void> {
  const header = page.getByTestId("workbench-header");
  await expect(page.locator(`[data-testid="terminal-tile"][data-session-id="${sessionId}"]`)).not.toHaveAttribute("aria-hidden", "true");
  // Capitals, so 80 characters (the rename limit) outgrow the breadcrumb at the minimum window.
  const title = "LONG SESSION TITLE KEEPS THE BREADCRUMB TRUNCATION HONEST BESIDE THE TOP BAR ACTIONS".slice(0, 80);
  await header.getByRole("button", { name: /^More actions for / }).click();
  await page.getByRole("menuitem", { name: "Rename session", exact: true }).click();
  const rename = header.getByRole("textbox", { name: /^Rename / });
  await rename.fill(title);
  await rename.press("Enter");
  await expect(page.locator(".workbench-session-title")).toHaveText(title);
}

async function expectMinimumHeight(locator: Locator, minimum: number): Promise<void> {
  await expect(locator).toBeVisible();
  expect((await locator.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(minimum);
}

async function expectSansFont(locator: Locator, size?: string): Promise<void> {
  await expect(locator).toBeVisible();
  const style = await locator.evaluate((node) => {
    const computed = getComputedStyle(node);
    return { family: computed.fontFamily, size: computed.fontSize };
  });
  if (size) expect(style.size).toBe(size);
  expect(style.family.toLowerCase()).toContain("sans-serif");
}

async function expectFixedCellTerminalFont(locator: Locator, size?: string): Promise<void> {
  await expect(locator).toBeVisible();
  const style = await locator.evaluate((node) => {
    const computed = getComputedStyle(node);
    return { family: computed.fontFamily, size: computed.fontSize };
  });
  if (size) expect(style.size).toBe(size);
  expect(style.family).toContain("Geist Mono");
  expect(style.family).toContain("ui-monospace");
  expect(style.family).toContain("SFMono-Regular");
  expect(style.family).toContain("Menlo");
}

async function expectStableSessionChrome(
  page: Page,
  sessionId: string,
  expectedCwd: string,
  titleTruncated: boolean,
): Promise<void> {
  const tile = page.locator(`[data-testid="terminal-tile"][data-session-id="${sessionId}"]:not([aria-hidden="true"])`);
  await expect(tile).toBeVisible();
  const meta = page.getByTestId("workbench-header").locator(".session-meta");
  await expect(meta).toBeVisible();
  // A long title is cut inside the breadcrumb; it never pushes the top bar wider.
  expect(await page.getByTestId("workbench-header").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  if (titleTruncated) {
    expect(await page.locator(".workbench-session-title").evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  }
  // The project name is never cut: the title, then the age and the agent give way first.
  expect(await page.locator(".workbench-breadcrumb-parent").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  // The project's folder is one hover away on the breadcrumb, not spelled out in the bar.
  await expect(page.locator(".workbench-breadcrumb-parent")).toHaveAttribute("title", /workspace-a/);
  const cwd = await page.evaluate(async (clientId) => {
    const sessions = await window.alfredDesktop?.terminal.list();
    return sessions?.sessions.find((session) => session.clientId === clientId)?.cwd;
  }, sessionId);
  if (!cwd) throw new Error("Terminal cwd is missing");
  expect(await realpath(cwd)).toBe(await realpath(expectedCwd));
  await settleTerminalTileAnimations(page);
  const before = await metaGeometry(meta);

  await tile.hover();
  expect(await metaGeometry(meta)).toEqual(before);

  await tile.focus();
  expect(await metaGeometry(meta)).toEqual(before);
  expect(await meta.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
}

async function metaGeometry(meta: Locator): Promise<Array<{ width: number; x: number }>> {
  return meta.locator("> *").evaluateAll((nodes) =>
    nodes.map((node) => {
      const element = node as HTMLElement;
      return { width: element.offsetWidth, x: element.offsetLeft };
    }),
  );
}

async function expectNativeTerminalInk(app: ElectronApplication, screen: Locator): Promise<void> {
  // A hidden window can hand back a blank frame before the compositor catches up, so wait for ink.
  await expect.poll(() => nativeTerminalInk(app, screen)).toBeGreaterThan(50);
}

async function nativeTerminalInk(app: ElectronApplication, screen: Locator): Promise<number> {
  const bounds = await screen.boundingBox();
  if (!bounds) throw new Error("Terminal screen has no native capture bounds.");
  const pixels = await app.evaluate(async ({ BrowserWindow }, rect) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (!window) throw new Error("Electron window is missing.");
    return (await window.capturePage(rect)).toBitmap().toString("base64");
  }, {
    height: Math.ceil(bounds.height),
    width: Math.ceil(bounds.width),
    x: Math.floor(bounds.x),
    y: Math.floor(bounds.y),
  });
  const bitmap = Buffer.from(pixels, "base64");
  let inkPixels = 0;
  for (let offset = 0; offset < bitmap.length; offset += 4) {
    if ((bitmap[offset] ?? 0) > 100 && (bitmap[offset + 1] ?? 0) > 100 && (bitmap[offset + 2] ?? 0) > 100) {
      inkPixels += 1;
    }
  }
  return inkPixels;
}

