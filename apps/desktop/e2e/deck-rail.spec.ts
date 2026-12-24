import { appendFile, readdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./support/electron-app";
import { setWindowSize } from "./support/app-state";
import { neutralScreenshotPointer } from "./support/privacy-safe-screenshot";
import { fixtureAgentOutput } from "./support/fixture-agents";
import { openNewSession, startAgent } from "./support/work-layout";

// Fixture item 1 is a blocked draft in Alpha (Needs you); Beta gets a Codex session kept busy;
// the five folderless projects fold into Sandboxes.
test.use({ fixtureOptions: { activeWorkspaceId: "A", blockedStagedItem: 1, stagedItems: 1, projectShell: true } });

test("the rail shows one state glyph per project and folds rootless projects into Sandboxes", async ({ harness }, testInfo) => {
  const { app, page, paths } = harness;
  const server: Server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>Rail Preview Fixture</title><main>Preview fixture ready</main>");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  let keepBusy: NodeJS.Timeout | undefined;

  try {
    await setWindowSize(app, page, 1440, 900);
    const rail = page.getByRole("navigation", { name: "Projects and Free Chats" });
    const alpha = rail.getByRole("button", { name: "Fixture Alpha project" });
    const beta = rail.getByRole("button", { name: "Fixture Beta project" });

    await beta.click();
    await startSession(page, /^Codex/);
    await expect(page.locator('[data-testid="terminal-tile"]:visible')).toContainText("codex fixture ready");
    // Until you send an agent its first message, it waits for you, whatever it prints.
    await page.locator('[data-testid="terminal-tile"]:visible').getByTestId("xterm-host").click();
    await page.keyboard.type("go");
    await page.keyboard.press("Enter");
    // The fixture agent prints once; keep its output flowing so Beta stays Working, not Your turn.
    const markers = (await readdir(paths.root)).filter((name) => name.startsWith("alfred-codex-fixture-"));
    expect(markers).toHaveLength(1);
    keepBusy = setInterval(() => void appendFile(path.join(paths.root, markers[0]!), "working\n"), 1_000);

    await alpha.click();
    // An agent gives Alpha its tree; a project with only shells has none, and its row keeps the glyph.
    await startAgent(page, "claude-1");

    // The open project's tree shows its states; the row keeps the summary for assistive tech only.
    await expect(alpha.locator(".project-row-state")).toHaveCount(0);
    await expect(alpha).toHaveAccessibleDescription("needs you");
    // Beta's chat is still running, so its tree stays open after the switch.
    const betaTree = rail.getByRole("list", { name: "Sessions in Fixture Beta" });
    await expect(betaTree.locator(".session-status-glyph.status-working")).toBeVisible();
    await page.mouse.move(neutralScreenshotPointer.x, neutralScreenshotPointer.y);
    await page.screenshot({ path: testInfo.outputPath("deck-rail-running-1440x900.png") });
    await rail.getByRole("button", { name: "Collapse Fixture Beta" }).click();
    await expect(betaTree).toHaveCount(0);
    await expect(beta.locator(".project-row-state")).toHaveClass(/status-working/);
    const sandboxes = rail.getByRole("button", { name: "Sandboxes, 5 projects" });
    await expect(sandboxes).toHaveAttribute("aria-expanded", "false");
    await expect(sandboxes).toHaveText("Sandboxes5");
    await expect(sandboxes.locator(".project-row-state")).toHaveCount(0);
    await expect(rail.getByRole("button", { name: "Fixture Gamma project" })).toHaveCount(0);
    await expect(rail.locator(".project-session[data-session-id^='manual-']")).toHaveCount(0);
    await expect(rail.locator(".project-navigator-scroll kbd")).toHaveCount(0);
    await expect(rail.getByRole("button", { name: "New session" }).locator("kbd")).toBeVisible();

    await page.mouse.move(neutralScreenshotPointer.x, neutralScreenshotPointer.y);
    await page.screenshot({ path: testInfo.outputPath("deck-rail-1440x900.png") });

    await sandboxes.click();
    const gamma = rail.getByRole("button", { name: "Fixture Gamma project" });
    await expect(gamma).toBeVisible();
    await expect(gamma).toHaveClass(/is-calm/);
    await page.mouse.move(neutralScreenshotPointer.x, neutralScreenshotPointer.y);
    await page.screenshot({ path: testInfo.outputPath("deck-rail-sandboxes-1440x900.png") });

    // The rail keeps its canvas width and full labels even with Preview open at the minimum window.
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    await appendFile(await fixtureAgentOutput(paths.root, "claude"), `Ready at ${url}\n`);
    await setWindowSize(app, page, 1120, 720);
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(page.getByLabel("Project preview")).toBeVisible();
    await expect(page.getByTestId("project-navigator")).toHaveCSS("width", "264px");
    await expect(alpha.locator(".project-row-label")).toBeVisible();
    await expect(alpha.locator(".project-row-state")).toHaveCount(0);
    await expect(beta.locator(".project-row-state")).toBeVisible();
    await page.mouse.move(neutralScreenshotPointer.x, neutralScreenshotPointer.y);
    await page.screenshot({ path: testInfo.outputPath("deck-rail-preview-1120x720.png") });

    harness.assertNoRuntimeErrors();
  } finally {
    if (keepBusy) clearInterval(keepBusy);
    // Close Preview and the terminals before the server, so nothing asks a closed port during cleanup.
    const previewToggle = page.getByRole("button", { name: "Preview", exact: true, pressed: true });
    if (await previewToggle.isVisible()) await previewToggle.click();
    await harness.closeActiveTerminals();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startSession(page: Page, kind: RegExp): Promise<void> {
  await openNewSession(page);
  const sheet = page.getByRole("form", { name: "New session", exact: true });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("radio", { name: kind }).click();
  await sheet.getByRole("button", { name: "Start", exact: true }).click();
  await expect(sheet).toHaveCount(0);
}

