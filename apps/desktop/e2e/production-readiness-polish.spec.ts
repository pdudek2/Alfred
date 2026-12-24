import type { Locator, Page } from "@playwright/test";
import { appendFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "./support/electron-app";
import { requiredHandle, setWindowSize } from "./support/app-state";
import { launchReadyDrafts } from "./support/plan-line";
import { openDetails, openNewTerminalSheet, sessionTree, startAgent, surfaceButton, openNewSession } from "./support/work-layout";

test.use({
  fixtureOptions: {
    externalSessionFixture: "mixed",
    stagedItems: 1,
    waitingStagedItem: 1,
    restoredSessions: 1,
  },
});

test("keeps the production Work story trustworthy across every utility surface", async ({ harness }) => {
  const { app, page, paths } = harness;
  await setWindowSize(app, page, 1440, 900);

  // The draft waits on the plan line, off the deck, until it becomes connected live work.
  const planLine = page.locator(".plan-line");
  await expect(planLine).toBeVisible();
  await expect(page.getByTestId("terminal-tile")).toHaveCount(0);
  await captureAuditScreenshot(page, "work-staged-wide");
  await launchReadyDrafts(page, "Launch 1 ready draft");
  await expect(planLine).toHaveCount(0);
  // The fixture's draft is a shell, so it runs in the drawer under the empty deck.
  const screen = page.locator('.terminal-tile[data-session-id="fixture-item-1"] .xterm-screen');
  await expect(screen).toBeAttached();
  const screenBefore = await requiredHandle(screen, "launched fixture xterm");
  await expectFixedCellFont(page.locator(".xterm-rows").first());

  const tree = sessionTree(page);
  const shellTabs = page.getByRole("tablist", { name: "Shells" }).getByRole("tab");
  const initialShells = await shellTabs.count();
  for (let added = 1; added <= 4; added += 1) {
    await addTerminal(page);
    await expect(shellTabs).toHaveCount(initialShells + added);
    await expect(shellTabs.last()).toHaveAttribute("aria-selected", "true");
    await expect(page.locator('[data-testid="terminal-tile"]:not([aria-hidden="true"])')).toHaveCount(0);
    await expect(tree.locator(".session-tree-row")).toHaveCount(initialShells + added);
  }

  await createRuntimeBlockers(page, paths.root);
  // The deck always shows one terminal; each agent lands in focus and joins the rail's tree.
  await expect(page.locator('[data-testid="terminal-tile"]:not([aria-hidden="true"])')).toHaveCount(1);
  await expect(tree.locator(".session-tree-row")).toHaveCount(initialShells + 4 + 2);
  await expectSans(page.getByTestId("workbench-header").locator(".session-meta-kind"));
  const identityText = await page.locator(".project-session-title, .workbench-session-title").allTextContents();
  expect(identityText.join("\n")).not.toContain("\u001b");
  expect(identityText.join("\n")).not.toContain("hidden-title");
  const claudeBlocker = tree.locator(".session-tree-row").filter({ hasText: "Claude authentication" });
  await expect(claudeBlocker.locator(".status-needs-you")).toBeVisible();
  // The last blocker added holds focus, named in the breadcrumb; both blockers sit at the top of the tree.
  await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByText("Codex MCP startup", { exact: true })).toBeVisible();
  await captureAuditScreenshot(page, "work-live-blockers-wide");

  const needsYouTrigger = page.getByRole("button", { name: /^Needs you, / });
  await needsYouTrigger.click();
  const blockers = page.getByRole("dialog", { name: "Needs you" });
  await expect(blockers).toBeVisible();
  await expect(blockers.getByText("Not logged in", { exact: true })).toHaveCount(1);
  await expect(blockers.getByText("MCP server github failed to start: interrupted", { exact: true })).toHaveCount(1);
  await expectSans(blockers);
  await captureAuditScreenshot(page, "needs-you-blockers-wide");
  const codexDecision = blockers.getByText("MCP server github failed to start: interrupted", { exact: true })
    .locator("xpath=ancestor::li[1]");
  await codexDecision.getByRole("button", { name: /Open Codex MCP startup/ }).click();
  const codexTile = page.getByTestId("terminal-tile").filter({ hasText: "Codex MCP startup" });
  await expect(codexTile).toBeVisible();
  await expect(codexTile.getByRole("textbox", { name: "Terminal input" })).toBeFocused();

  await selectSurface(page, "Details");
  const context = page.getByRole("complementary", { name: "Tools" });
  await expect(context).toBeVisible();
  await expectSans(context);
  await captureAuditScreenshot(page, "context-wide");

  await page.getByRole("button", { name: /^Needs you, / }).click();
  const needsYou = page.getByRole("dialog", { name: "Needs you" });
  await expect(needsYou).toBeVisible();
  await expect(needsYou).toContainText("Codex MCP startup");
  await expectSans(needsYou);
  await expectWithinViewport(needsYou, "Needs you");
  await captureAuditScreenshot(page, "needs-you-wide");
  await page.keyboard.press("Escape");
  await expect(needsYou).toBeHidden();

  await page.getByRole("button", { name: /^Browse \d+ asleep sessions?$/ }).click();
  const sessions = page.getByRole("region", { name: "History" });
  // The transcripts carry a fixed, old date.
  await sessions.getByRole("combobox", { name: "Archive asleep sessions" }).selectOption("Never");
  await expect(sessions).toBeVisible();
  await expectNoDocumentOrBodyOverflow(page);
  // Browsing asleep sessions above left History scoped to this project and to what Alfred ran.
  await sessions.getByRole("combobox", { name: "Project scope" }).selectOption("all");
  await sessions.getByRole("tab", { name: "All" }).click();
  await expectSans(sessions.locator("time").first());
  await sessions.getByRole("listbox", { name: "Session results" })
    .getByRole("option", { name: /Mapped resumable session 01/i }).click();
  await captureAuditScreenshot(page, "sessions-wide");

  await page.getByRole("button", { name: "Open command palette" }).click();
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  await expectSans(palette.locator("kbd").first());
  expect(await palette.locator(".command-palette-list").evaluate((node) => getComputedStyle(node).scrollbarColor))
    .not.toBe("auto");
  await captureAuditScreenshot(page, "command-palette-wide");
  await page.keyboard.press("Escape");

  await openNewSession(page);
  await page.getByRole("radio", { name: /^Claude/ }).click();
  const prepare = page.getByRole("form", { name: "New session" });
  await expect(prepare).toBeVisible();
  await expectSans(prepare.getByRole("button").first());
  await captureAuditScreenshot(page, "new-session-wide");
  await page.keyboard.press("Escape");

  await selectSurface(page, "Settings");
  const privacy = page.getByRole("region", { name: "Settings" });
  await expect(privacy).toBeVisible();
  await expectSans(privacy);
  await captureAuditScreenshot(page, "settings-wide");

  await selectSurface(page, "Work");
  for (const [width, height] of [[1440, 900], [1120, 720]] as const) {
    await setWindowSize(app, page, width, height);
    await page.emulateMedia({ reducedMotion: "reduce" });
    // Focus the Codex session from the rail's tree unless it already holds focus.
    const codexCard = sessionTree(page).locator(".session-tree-row:not([aria-current])").filter({ hasText: "Codex MCP startup" });
    if (await codexCard.count()) await codexCard.click();
    await expect(codexTile).toBeVisible();
    const terminalInput = codexTile.getByRole("textbox", { name: "Terminal input" });
    await terminalInput.focus();
    await expect(terminalInput).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await captureAuditScreenshot(page, `work-deck-${width === 1440 ? "wide" : "narrow"}-reduced-motion`);
  }

  const screenAfter = await requiredHandle(screen, "post-transition fixture xterm");
  expect(await screenBefore.evaluate((before, after) => before.isSameNode(after) && before.isConnected, screenAfter))
    .toBe(true);
});

test.describe("captures protective empty and missing project evidence", () => {
  test("keeps an empty workspace calm while another runtime remains connected", async ({ harness }) => {
    const { app, page } = harness;
    await setWindowSize(app, page, 1120, 720);
    const navigator = page.getByRole("navigation", { name: "Projects and Free Chats" });
    await navigator.getByRole("button", { name: "Fixture Beta project", exact: true }).click();
    await expect(page.getByRole("status", { name: "Empty project" })).toBeVisible();
    // Nothing runs here, so Details has nothing to describe and the empty deck takes its width (Fresh board).
    await expect(page.getByTestId("context-column")).toHaveClass(/\bclosed\b/);
    await captureAuditScreenshot(page, "empty-workspace-narrow");
    // An agent gives it something to describe; below 1200 px it still waits for ⌘I.
    await startAgent(page, "claude-1");
    await expect(page.getByTestId("context-column")).toHaveClass(/\bclosed\b/);
    await openDetails(page);
    await harness.closeActiveTerminals();
  });
});

test.describe("missing project fixture", () => {
  test.use({ fixtureOptions: { activeWorkspaceId: "A", missingWorkspaceId: "A" } });
  test("keeps a missing workspace non-launchable", async ({ harness }) => {
    const { app, page } = harness;
    await setWindowSize(app, page, 1120, 720);
    const unavailable = page.getByRole("status", { name: "Unavailable project folder" });
    await expect(unavailable).toBeVisible();
    await expect(unavailable.getByRole("button", { name: "New terminal" })).toHaveCount(0);
    await captureAuditScreenshot(page, "missing-workspace-narrow");
  });
});

async function addTerminal(page: Page): Promise<void> {
  await openNewTerminalSheet(page);
  const sheet = page.getByRole("form", { name: "New session", exact: true });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "Start", exact: true }).click();
}

async function createRuntimeBlockers(page: Page, fixtureRoot: string): Promise<void> {
  await createFixtureAgentSession(page, "New Claude session", "\u001b]0;hidden-title\u0007Claude authentication");
  await appendFixtureAgentOutput(fixtureRoot, "claude", "Not logged in\n");
  await createFixtureAgentSession(page, "New Codex session", "\u001b[31mCodex MCP startup\u001b[0m");
  await appendFixtureAgentOutput(fixtureRoot, "codex", "MCP server github failed to start: interrupted\n");
  await expect.poll(() => page.locator("body").innerText()).toContain("Not logged in");
  await expect.poll(() => page.locator("body").innerText()).toContain("MCP server github failed to start: interrupted");
}

async function createFixtureAgentSession(page: Page, menuItem: string, titleInput: string): Promise<void> {
  await openNewSession(page);
  await page.getByRole("radio", { name: menuItem.includes("Codex") ? /^Codex/ : /^Claude/ }).click();
  await page.getByRole("button", { name: "Start" }).click();
  const input = page.getByRole("textbox", { name: "Terminal input" }).last();
  await expect(input).toBeVisible();
  await input.fill(titleInput);
  await input.press("Enter");
}

async function appendFixtureAgentOutput(root: string, agent: "claude" | "codex", message: string): Promise<void> {
  await expect.poll(async () => (await readdir(root)).find((entry) => entry.startsWith(`alfred-${agent}-fixture-`)))
    .toBeTruthy();
  const marker = (await readdir(root)).find((entry) => entry.startsWith(`alfred-${agent}-fixture-`));
  if (!marker) throw new Error(`${agent} fixture marker did not appear.`);
  await appendFile(join(root, marker), message, "utf8");
}

async function selectSurface(page: Page, surface: "Work" | "History" | "Details" | "Settings"): Promise<void> {
  if (surface === "Details") await openDetails(page);
  else await surfaceButton(page, surface).click();
}

async function expectSans(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  expect((await locator.evaluate((node) => getComputedStyle(node).fontFamily)).toLowerCase()).toContain("sans-serif");
}

async function expectFixedCellFont(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  const family = await locator.evaluate((node) => getComputedStyle(node).fontFamily);
  expect(family).toContain("ui-monospace");
  expect(family).toContain("SFMono-Regular");
  expect(family).toContain("Menlo");
}

async function captureAuditScreenshot(page: Page, name: string): Promise<void> {
  const directory = process.env.ALFRED_PRODUCTION_AUDIT_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, `${name}.png`) });
}

async function expectWithinViewport(locator: Locator, label: string): Promise<void> {
  await expect(locator).toBeVisible();
  const bounds = await locator.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return { bottom: rect.bottom, left: rect.left, right: rect.right, top: rect.top, viewport: innerWidth };
  });
  expect(bounds.left, `${label} starts outside the viewport`).toBeGreaterThanOrEqual(0);
  expect(bounds.right, `${label} exceeds the viewport`).toBeLessThanOrEqual(bounds.viewport);
}

async function expectNoDocumentOrBodyOverflow(page: Page): Promise<void> {
  const widths = await page.evaluate(() => ({
    body: { clientWidth: document.body.clientWidth, scrollWidth: document.body.scrollWidth },
    document: { clientWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth },
  }));
  expect(widths.document.scrollWidth, "document has horizontal overflow").toBeLessThanOrEqual(widths.document.clientWidth);
  expect(widths.body.scrollWidth, "body has horizontal overflow").toBeLessThanOrEqual(widths.body.clientWidth);
}
