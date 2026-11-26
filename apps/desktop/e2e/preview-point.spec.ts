import { appendFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import { expect, test, type ElectronHarness } from "./support/electron-app";
import { fixtureAgentOutput } from "./support/fixture-agents";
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

    harness.expectPreviewPageMessages(origin);
  } finally {
    await harness.closeActiveTerminals();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
