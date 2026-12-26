import { appendFile, readdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test, type ElectronHarness } from "./support/electron-app";
import { fixtureAgentOutput, launchedAgent, sendHook } from "./support/fixture-agents";
import { startAgent } from "./support/work-layout";

const PAGE = (title: string, next: string) => `<!doctype html><title>${title}</title>
<body style="margin:0;font:16px sans-serif;background:#fff">
<div id="card" class="workout-card" style="margin:40px;width:200px;height:60px;background:#d97757;color:#fff">${title} card</div>
<a href="${next}">Go to ${next}</a>
<img src="/missing.png" alt="">
<script>console.warn("warn from " + location.pathname)</script>
</body>`;

async function startFixtureServer(): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    if (request.url === "/one" || request.url === "/two") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(PAGE(request.url.slice(1), request.url === "/one" ? "/two" : "/one"));
      return;
    }
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("missing");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function openPreviewBesideAgent(harness: ElectronHarness, url: string) {
  const { page, paths } = harness;
  const agent = await startAgent(page, "claude-1");
  await appendFile(await fixtureAgentOutput(paths.root, "claude"), `Ready at ${url}\n`);
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = page.locator(".page-column").getByLabel("Project preview");
  await expect(preview).toBeVisible();
  return { agent, preview, frame: page.frameLocator(`iframe[title="Preview of ${url}"]`) };
}

async function frameWidth(page: Page): Promise<number> {
  return page.locator('iframe[title^="Preview of"]').evaluate((node) => node.getBoundingClientRect().width);
}

test("Preview's toolbar goes back and forward inside the frame, loads a typed address and shows a phone width", async ({ harness }) => {
  const { page } = harness;
  const { server, origin } = await startFixtureServer();
  try {
    const { preview, frame } = await openPreviewBesideAgent(harness, `${origin}/one`);
    const address = preview.getByRole("combobox", { name: "Address" });
    const back = preview.getByRole("button", { name: "Back" });
    const forward = preview.getByRole("button", { name: "Forward" });
    await expect(frame.getByText("one card")).toBeVisible();
    await expect(address).toHaveValue(`${origin.slice(7)}/one`);
    await expect(preview.locator(".workspace-preview-source")).toHaveText("from Claude");
    await expect(back).toBeDisabled();

    // The page's console sits folded under it, counting its warnings and the failed request for the missing image.
    const pageConsole = preview.getByRole("region", { name: "Page console" });
    await expect(pageConsole.locator(".workspace-preview-console-count")).toHaveText("1 error · 1 warning");
    await expect(pageConsole.getByRole("tabpanel")).toHaveCount(0);
    await pageConsole.getByRole("tab", { name: "Console" }).click();
    await expect(pageConsole.getByRole("tabpanel")).toContainText("warn from /one");
    await pageConsole.getByRole("tab", { name: "Network" }).click();
    await expect(pageConsole.getByRole("tabpanel")).toHaveText(new RegExp(`404 GET ${origin}/missing\\.png$`));
    await pageConsole.getByRole("button", { name: "Hide page console" }).click();
    await expect(pageConsole.getByRole("tabpanel")).toHaveCount(0);

    await frame.getByRole("link", { name: "Go to /two" }).click();
    await expect(frame.getByText("two card")).toBeVisible();
    await expect(address).toHaveValue(`${origin.slice(7)}/two`);
    await expect(back).toBeEnabled();
    await expect(forward).toBeDisabled();

    // Back and Forward walk the frame's own history; Alfred's window stays where it is.
    const entry = page.url();
    await back.click();
    await expect(frame.getByText("one card")).toBeVisible();
    await expect(address).toHaveValue(`${origin.slice(7)}/one`);
    await expect(forward).toBeEnabled();
    await forward.click();
    await expect(frame.getByText("two card")).toBeVisible();
    expect(page.url()).toBe(entry);

    // A typed address loads in the frame, so Back returns to the page before it; anything but a local one is refused.
    await address.fill("example.com");
    await address.press("Enter");
    await expect(address).toHaveAttribute("aria-invalid", "true");
    await expect(frame.getByText("two card")).toBeVisible();
    await address.fill(`${origin.slice(7)}/one`);
    await address.press("Enter");
    await expect(frame.getByText("one card")).toBeVisible();
    await expect(address).toHaveValue(`${origin.slice(7)}/one`);
    await back.click();
    await expect(frame.getByText("two card")).toBeVisible();

    const desktopWidth = await frameWidth(page);
    await preview.getByRole("button", { name: "Phone" }).click();
    await expect(preview.getByRole("button", { name: "Phone" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator('iframe[title^="Preview of"]')).toHaveCSS("width", "390px");
    expect(desktopWidth).toBeGreaterThan(390);
    await preview.getByRole("button", { name: "Desktop" }).click();
    await expect(page.locator('iframe[title^="Preview of"]')).toHaveCSS("width", `${desktopWidth}px`);

    // Every page visited has logged by now; Reload clears the console and keeps the page you are on.
    await expect(pageConsole.locator(".workspace-preview-console-count")).not.toHaveText("1 error · 1 warning");
    await preview.getByRole("button", { name: "Reload" }).click();
    await expect(frame.getByText("two card")).toBeVisible();
    await expect(pageConsole.locator(".workspace-preview-console-count")).toHaveText("1 error · 1 warning");
    await pageConsole.getByRole("tab", { name: "Console" }).click();
    await expect(pageConsole.getByRole("listitem").filter({ hasText: "warn from" })).toHaveText([/warn from \/two$/]);

    harness.expectPreviewPageMessages(origin);
  } finally {
    await harness.closeActiveTerminals();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Point keeps the note and picked element across projects and pastes to the original agent", async ({ harness }, info) => {
  const { app, page, paths } = harness;
  const { server, origin } = await startFixtureServer();
  try {
    await page.getByRole("button", { name: "Fixture Beta project" }).click();
    const other = await startAgent(page, "codex-1");
    await page.getByRole("button", { name: "Fixture Alpha project" }).click();
    const { agent, preview, frame } = await openPreviewBesideAgent(harness, `${origin}/one`);
    await page.getByRole("button", { name: "Split terminal" }).click();
    await page.getByRole("menuitem", { name: /Codex.*Fixture Beta/ }).click();
    await agent.locator(".xterm-screen").click();
    const point = preview.getByRole("button", { name: "Point" });
    await expect(frame.getByText("one card")).toBeVisible();

    // The picker outlines what the pointer is over; Escape in the page stops it.
    await point.click();
    await expect(point).toHaveAttribute("aria-pressed", "true");
    await frame.locator("#card").hover();
    await expect(frame.getByText("div.workout-card · 200 × 60")).toBeVisible();
    await frame.locator("#card").press("Escape");
    await expect(point).toHaveAttribute("aria-pressed", "false");
    await expect(frame.getByText("div.workout-card · 200 × 60")).toHaveCount(0);

    // The click that picks is the page's no more: a picked link does not navigate.
    await point.click();
    await frame.getByRole("link", { name: "Go to /two" }).click();
    const note = preview.getByRole("form", { name: /^Note to / });
    await expect(note).toBeVisible();
    await note.getByRole("button", { name: "Cancel" }).click();
    await expect(note).toHaveCount(0);
    await expect(frame.getByText("one card")).toBeVisible();

    const header = page.getByTestId("workbench-header");
    await header.getByRole("button", { name: /^More actions for / }).click();
    await page.getByRole("menuitem", { name: "Rename session" }).click();
    const title = header.getByRole("textbox", { name: /^Rename / });
    await title.fill("Card spacing");
    await title.press("Enter");
    await expect(header.locator(".workbench-session-title")).toHaveText("Card spacing");
    await point.click();
    await frame.locator("#card").click();
    // Everything the page puts into the message is on the card before Paste.
    await expect(note.getByLabel("Added to the note")).toContainText('Element: div#card.workout-card "one card"');
    await expect(note.getByLabel("Added to the note")).toContainText(`Page: "${origin}/one"`);
    await expect(note.getByLabel("Added to the note")).toContainText(/Screenshot: \S+\/point-captures\/\d+\.png$/);
    await note.getByRole("textbox", { name: "Note for the agent" }).fill("The date should sit on the right.");
    const xterm = agent.getByTestId("xterm-host");
    const lines = await note.getByLabel("Added to the note").textContent();
    await other.locator(".xterm-screen").click();
    await expect(preview).toBeHidden();
    await agent.locator(".xterm-screen").click();
    await expect(note.getByRole("textbox")).toHaveValue("The date should sit on the right.");
    await expect(note).toHaveAccessibleName("Note to Card spacing");
    await expect(note.getByLabel("Added to the note")).toHaveText(lines!);
    await expect(agent.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
    await page.screenshot({ path: info.outputPath("point-return.png") });
    const paste = note.getByRole("button", { name: "Paste ↵" });
    // Until the program takes a bracketed paste, each line of the note would be an Enter.
    await note.getByRole("textbox", { name: "Note for the agent" }).press("Enter");
    await expect(note.getByRole("alert")).toContainText("would take each pasted line as Enter");
    await appendFile(await fixtureAgentOutput(paths.root, "claude"), "\u001b[?2004hTakes a paste now\n");
    await expect(xterm).toContainText("Takes a paste now");

    // A paste could answer the question the agent asks. Copy still works; the real clipboard is left alone.
    const claude = await launchedAgent(paths.root, "claude", () => true);
    const needsYou = page.getByRole("button", { name: "Needs you, 1 session" });
    await sendHook(claude, "PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm -rf dist" } });
    await expect(needsYou).toBeVisible();
    await paste.click();
    await expect(note.getByRole("alert")).toContainText("may be asking you something");
    await app.evaluate(({ clipboard }) => {
      clipboard.writeText = async (text) => {
        (globalThis as { copiedNote?: string }).copiedNote = text;
      };
    });
    await note.getByRole("button", { name: "Copy" }).click();
    await expect(note.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await app.evaluate(() => (globalThis as { copiedNote?: string }).copiedNote))
      .toBe(`The date should sit on the right.\n\n${await note.getByLabel("Added to the note").textContent()}`);
    await expect(xterm).not.toContainText("The date should sit on the right.");

    await sendHook(claude, "PostToolUse", { tool_name: "Bash", tool_input: { command: "rm -rf dist" } });
    await expect(needsYou).toHaveCount(0);
    await paste.click();
    await expect(note).toHaveCount(0);

    // The note waits at the prompt for the user's Enter, and the terminal has the keyboard.
    await expect(xterm).toContainText("The date should sit on the right.");
    await expect(xterm).toContainText('Element: div#card.workout-card "one card"');
    await expect(xterm).toContainText(`Page: "${origin}/one"`);
    await expect(xterm).toContainText("Screenshot:");
    await expect(other).not.toContainText("The date should sit on the right.");
    await expect(agent.getByRole("textbox", { name: "Terminal input" })).toBeFocused();

    const captures = path.join(paths.userData, "point-captures");
    // One capture for the link picked and cancelled, then the card's.
    const files = (await readdir(captures)).sort((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10));
    expect(files).toEqual([expect.stringMatching(/^\d+\.png$/), expect.stringMatching(/^\d+\.png$/)]);
    const readPixel = (file: string, where: "middle" | "corner") => app.evaluate(({ nativeImage }, [file, where]) => {
      const image = nativeImage.createFromPath(file);
      const { width, height } = image.getSize();
      const bitmap = image.toBitmap();
      const at = where === "middle" ? (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4 : 0;
      return { width, height, bgr: [bitmap[at]!, bitmap[at + 1]!, bitmap[at + 2]!] };
    }, [path.join(captures, file), where] as const);
    const near = (bgr: number[], expected: number[]) => bgr.every((channel, index) => Math.abs(channel - expected[index]!) <= 2);
    // The element's own colour, from the middle of the screenshot; colour management may move a channel by a step.
    const card = await readPixel(files[1]!, "middle");
    expect(card.width / card.height).toBeCloseTo(200 / 60, 1);
    expect(near(card.bgr, [0x57, 0x77, 0xd9])).toBe(true);
    // The link sits on white: the picker's outline is gone before the screenshot is taken.
    const link = await readPixel(files[0]!, "corner");
    expect(near(link.bgr, [0x57, 0x77, 0xd9])).toBe(false);

    harness.expectPreviewPageMessages(origin);
  } finally {
    await harness.closeActiveTerminals();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
