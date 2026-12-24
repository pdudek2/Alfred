import { appendFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ElementHandle, Locator } from "@playwright/test";
import { expect, test } from "./support/electron-app";
import { fixtureAgentOutput } from "./support/fixture-agents";
import { startAgent } from "./support/work-layout";

test("Preview opens beside the focused terminal, in Details' column, and keeps xterm while loaded and offline", async ({ harness }, testInfo) => {
  const { app, page, paths } = harness;
  let server: Server | null = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>Alfred Preview Fixture</title><main>Preview fixture ready</main>");
  });
  await new Promise<void>((resolve, reject) => {
    server?.once("error", reject);
    server?.listen(0, "127.0.0.1", resolve);
  });

  try {
    if (!server) throw new Error("Preview server did not start.");
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}/`;
    // An agent holds the deck's focus and prints where its server is ready.
    const agent = await startAgent(page, "claude-1");
    const xterm = agent.getByTestId("xterm-host");
    const xtermHandle = await xterm.elementHandle();
    if (!xtermHandle) throw new Error("Expected the agent's xterm host.");
    const input = agent.getByRole("textbox", { name: "Terminal input" });
    await appendFile(await fixtureAgentOutput(paths.root, "claude"), `Ready at ${url}\n`);

    const toggle = page.getByRole("button", { name: "Preview", exact: true });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByLabel("Project preview")).toHaveCount(0);
    const details = page.getByRole("complementary", { name: "Tools" });
    await expect(details).toBeVisible();

    await toggle.click();
    const preview = page.getByLabel("Project preview");
    const frame = page.getByTitle(`Preview of ${url}`);
    await expect(preview).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(page.frameLocator(`iframe[title="Preview of ${url}"]`).getByText("Preview fixture ready")).toBeVisible();
    await expectSameNode(xtermHandle, xterm);

    // Preview takes Details' column, right of the terminal, which stays in reach.
    await expect(page.locator(".page-column").getByLabel("Project preview")).toBeVisible();
    await expect(details).toBeHidden();
    const [terminalBox, previewBox] = [await xterm.boundingBox(), await preview.boundingBox()];
    expect(terminalBox && previewBox && terminalBox.x + terminalBox.width <= previewBox.x).toBe(true);
    await expect(xterm).not.toHaveAttribute("inert");
    await expect(page.getByTestId("workbench-header").locator(".session-meta")).toBeVisible();
    await expect(page.getByRole("tab", { name: "Terminal" })).toHaveCount(0);

    // ⌘I lays Tools over Preview and takes it off again; the page stays loaded under it.
    const frameHandle = await frame.elementHandle();
    if (!frameHandle) throw new Error("Expected the Preview frame.");
    await page.keyboard.press("ControlOrMeta+i");
    await expect(details).toBeVisible();
    await expect(preview).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.press("ControlOrMeta+i");
    await expect(preview).toBeVisible();
    await expect(details).toBeHidden();
    await expectSameNode(frameHandle, frame);

    await writeFile(paths.workspaceA + "/notes.md", "Bench press\nFront squat\n");
    await writeFile(paths.workspaceA + "/weekly.csv", "week,exercise,sets,reps\n47,Front squat,3,8\n48,Bench press,4,6\n49,Deadlift,3,5\n");
    await page.keyboard.press("ControlOrMeta+p");
    const filter = page.getByRole("combobox", { name: "Filter files" });
    await expect(filter).toBeFocused();
    await filter.fill("weekly");
    await page.screenshot({ path: testInfo.outputPath("picker.png") });
    await page.getByRole("option", { name: /weekly.csv/ }).click();
    await page.getByText("Bench press", { exact: true }).click();
    const compare = page.getByRole("button", { name: "Compare with Preview" });
    const back = page.getByRole("button", { name: "Back to terminal" });
    await page.screenshot({ path: testInfo.outputPath("table.png") });
    await page.getByRole("button", { name: "Open file", exact: true }).click();
    await filter.fill("notes.md");
    await page.getByRole("option", { name: /notes.md/ }).click();
    await page.getByTestId("code-view").locator(".cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.getByRole("button", { name: "Paste selection" }).click();
    const warning = page.getByRole("alert", { name: "Shell action failed" });
    await expect(warning.getByRole("button", { name: "Copy" })).toBeVisible();
    await expect(agent).not.toContainText("Front squat");
    await page.screenshot({ path: testInfo.outputPath("copy.png") });
    await warning.getByRole("button", { name: "Dismiss action error" }).click();
    await page.getByTitle("Close notes.md").click();
    await compare.click();
    const fileTab = page.getByRole("tab", { name: "weekly.csv", selected: true });
    await expect(fileTab).toBeFocused();
    await expect(preview).toBeVisible();
    const grid = page.getByRole("grid", { name: "weekly.csv" });
    const left = (await preview.boundingBox())!;
    expect(left.x + left.width).toBeLessThanOrEqual((await grid.boundingBox())!.x);
    await page.screenshot({ path: testInfo.outputPath("comparison.png") });
    await back.click();
    await expect(input).toBeFocused();
    await compare.click();
    await page.keyboard.press("ControlOrMeta+w");
    await expect(back).toBeHidden();
    await expect(input).toBeFocused();
    await expect(preview).toBeHidden();
    await expect(grid).toBeVisible();
    await toggle.click();
    await compare.click();
    await expect(grid).toBeVisible();
    await page.keyboard.press("ControlOrMeta+n");
    const composer = page.getByRole("form", { name: "New session", exact: true });
    await expect(composer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(composer).toBeHidden();
    await expect(back).toBeVisible();
    await expect(fileTab).toBeFocused();
    await expect(grid.getByRole("row", { selected: true })).toContainText("Bench press");
    await back.click();
    await expect(preview).toBeVisible();
    await expect(grid).toBeHidden();
    await expectSameNode(frameHandle, frame);
    await compare.click();
    await page.getByRole("button", { name: "Paste row 2" }).click();
    await expect(back).toBeHidden();
    await expect(input).toBeFocused();
    await expect(agent).toContainText("exercise:Bench press");
    await expectSameNode(xtermHandle, xterm);
    await compare.click();
    await page.keyboard.press("ControlOrMeta+n");
    await composer.getByRole("radio", { name: /^Terminal/ }).click();
    await composer.getByRole("button", { name: "Start" }).click();
    await expect(composer).toBeHidden();
    await expect(back).toBeHidden();
    await expect(preview).toBeVisible();
    await page.getByRole("button", { name: "Show open files, weekly.csv" }).click();
    await page.getByTitle("Close weekly.csv").click();

    await toggle.click();
    await expect(preview).toHaveCount(0);
    await expect(details).toBeVisible();
    await expectSameNode(xtermHandle, xterm);

    await toggle.click();
    await expect(frame).toBeVisible();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1120, height: 720 });
    });
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => {
      const bounds = BrowserWindow.getAllWindows()[0]?.getBounds();
      return bounds ? { width: bounds.width, height: bounds.height } : null;
    })).toEqual({ width: 1120, height: 720 });
    await expect(page.getByTestId("project-navigator")).toHaveCSS("width", "264px");
    expect(await page.locator(".terminal-grid-column").evaluate((node) => node.getBoundingClientRect().width))
      .toBeGreaterThanOrEqual(420);
    expect((await preview.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(300);
    await expectSameNode(xtermHandle, xterm);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
      .toBeLessThanOrEqual(0);

    await new Promise<void>((resolve, reject) => server?.close((error) => error ? reject(error) : resolve()));
    server = null;
    const refusedRequest = page.waitForEvent("requestfailed", (request) =>
      request.url() === url && request.failure()?.errorText === "net::ERR_CONNECTION_REFUSED",
    );
    await preview.getByRole("button", { name: "Reload" }).click();
    await refusedRequest;
    await expect(page.getByText("Preview is offline")).toBeVisible({ timeout: 5_000 });
    await expect(frame).toHaveCount(0);
    await expectSameNode(xtermHandle, xterm);
    harness.expectConnectionRefused(url);
    await expect(preview).toBeVisible();

    const screenshotPath = testInfo.outputPath("preview-offline-1120x720.png");
    await page.screenshot({ path: screenshotPath });
    await testInfo.attach("preview-offline-1120x720.png", {
      path: screenshotPath,
      contentType: "image/png",
    });

    // Escape hands the keyboard back to the terminal.
    await preview.getByRole("button", { name: "Reload" }).focus();
    await page.keyboard.press("Escape");
    await expect(preview).toHaveCount(0);
    await expect(input).toBeFocused();
    await expectSameNode(xtermHandle, xterm);

    await page.getByRole("button", { name: "Fixture Beta project" }).click();
    const codex = await startAgent(page, "codex-1");
    await page.getByRole("button", { name: "Split terminal" }).click();
    await page.getByRole("menuitem", { name: /Claude.*Fixture Alpha/i }).click();
    await expect(input).toBeFocused();
    await expect(toggle).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("agents.png") });
    await codex.locator(".xterm-screen").click();
    await expect(toggle).toHaveCount(0);
    await agent.locator(".xterm-screen").click();
    await expect(toggle).toBeVisible();
    await expectSameNode(xtermHandle, xterm);

    harness.assertNoRuntimeErrors();
  } finally {
    if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
    await harness.closeActiveTerminals();
  }
});

async function expectSameNode(before: ElementHandle<HTMLElement | SVGElement>, current: Locator): Promise<void> {
  const after = await current.elementHandle();
  if (!after) throw new Error("Expected the current xterm host.");
  expect(await before.evaluate((node, next) => node.isSameNode(next) && node.isConnected, after)).toBe(true);
}
