import { appendFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator } from "@playwright/test";
import { expect, test } from "./support/electron-app";
import { setWindowSize } from "./support/app-state";
import { addManualTerminal, openNewSession, treeRow } from "./support/work-layout";

const wordCenter = (tile: Locator, word: string) => tile.locator(".xterm-rows > div").filter({ hasText: word }).last().evaluate((row, text) => {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const start = node.textContent!.indexOf(text);
    if (start < 0) continue;
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + text.length);
    const box = range.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }
  throw new Error(`No "${text}" in the row`);
}, word);

test("carries selected text, a path and a table row to another terminal and takes the paste back", async ({ harness }, info) => {
  const { app, page, paths } = harness;
  await setWindowSize(app, page, 1520, 960);
  await writeFile(paths.workspaceB + "/weekly.csv", "week,exercise\n48,Bench press\n49,Front squat\n");
  const alpha = page.locator('article[data-session-id="manual-1"]');
  const beta = page.locator('article[data-session-id="manual-2"]');
  const input = (tile: Locator) => tile.locator(".xterm-helper-textarea");
  const button = (name: string) => page.getByRole("button", { name, exact: true });

  await expect(alpha).toHaveClass(/\bready\b/);
  await button("Fixture Beta project").click();
  await addManualTerminal(page);
  await expect(beta).toHaveClass(/\bready\b/);
  await button("Split terminal").click();
  await page.getByRole("menuitem", { name: /Fixture Alpha/ }).click();
  await expect(input(alpha)).toBeFocused();
  // Text printed before the split moves to other rows once the terminal takes its new width.
  await expect.poll(() => alpha.evaluate((tile) =>
    tile.querySelector(".xterm-screen")!.getBoundingClientRect().right <= tile.getBoundingClientRect().right)).toBe(true);
  await page.keyboard.type("echo car''rots");
  await page.keyboard.press("Enter");
  await expect(alpha).toContainText("carrots");

  const selected = alpha.locator(".xterm-selection > div");
  const line = await wordCenter(alpha, "carrots");
  await page.mouse.dblclick(line.x, line.y);
  const wordWidth = (await selected.first().boundingBox())!.width;
  await page.mouse.click(line.x, line.y, { clickCount: 3 });
  await expect.poll(async () => (await selected.first().boundingBox())?.width ?? 0).toBeGreaterThan(wordWidth * 2);
  await page.mouse.click(line.x + 200, line.y + 200);

  const word = await wordCenter(alpha, "carrots");
  await page.mouse.dblclick(word.x, word.y);
  await page.mouse.move(word.x, word.y);
  await page.mouse.down();
  const target = (await beta.boundingBox())!;
  await page.mouse.move(target.x + 60, target.y + 120, { steps: 6 });
  await expect(beta).toHaveAttribute("data-receive", /^Paste into /);
  await page.screenshot({ path: info.outputPath("carrying.png") });
  await page.mouse.up();
  await expect(beta).toContainText(/\[Fixture Alpha[^\]]*\] carrots/);
  await expect(beta).not.toHaveAttribute("data-receive");
  await expect(input(beta)).toBeFocused();
  await expect(selected).toHaveCount(0);

  await page.keyboard.press("Meta+z");
  await expect(beta).not.toContainText("carrots");
  await page.keyboard.type("echo mine");
  await page.keyboard.press("Meta+z");
  await page.keyboard.press("Enter");
  await expect(beta.locator(".xterm-rows > div").filter({ hasText: /^mine/ })).toHaveCount(1);

  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("combobox", { name: "Filter files" }).fill("weekly.csv");
  await page.getByRole("option", { name: /weekly.csv/ }).click();
  await page.getByText("Bench press", { exact: true }).click();
  await button("Paste path").dragTo(treeRow(page, "manual-2"));
  await expect(beta).toContainText("workspace-b/weekly.csv");
  await page.keyboard.press("Control+u");
  await button("Paste row 1").dragTo(alpha.locator(".xterm-screen"));
  await expect(input(alpha)).toBeFocused();
  await expect(alpha).toContainText("[Fixture Beta");
  await expect(alpha).toContainText("exercise:Bench press");
  // The panel that opened has narrowed the terminal.
  await expect(selected).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("carried.png") });
  await page.keyboard.press("Control+u");
  await beta.locator(".xterm-screen").click();
  await button("New session").click();
  await page.getByRole("radio", { name: /^Codex/ }).click();
  const prompt = page.getByRole("form", { name: "New session", exact: true }).getByRole("textbox");
  await button("Paste row 1").dragTo(prompt);
  await expect(prompt).toHaveValue(/exercise:Bench press/);
  harness.assertNoRuntimeErrors();
  await harness.closeActiveTerminals();
});

test("carries text selected with Option out of an agent that tracks the mouse", async ({ harness }) => {
  const { page, paths } = harness;
  await openNewSession(page);
  await page.getByRole("radio", { name: /^Codex/ }).click();
  await page.getByRole("button", { name: "Start" }).click();
  const agent = page.locator('article[data-session-id="codex-1"]');
  const shell = page.locator('article[data-session-id="manual-1"]');
  await expect(agent).toContainText("codex fixture ready");
  const marker = path.join(paths.root, (await readdir(paths.root)).find((name) => name.startsWith("alfred-codex-fixture-"))!);
  await appendFile(marker, "\x1b[?1049h\x1b[H\x1b[2J\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006hfound carrots here\r\n\r\n\r\nprompt");
  await expect(agent).toContainText("prompt");
  // The fixture's PTY echoes what the terminal sends it.
  const sent = () => page.evaluate(async () =>
    (await window.alfredDesktop!.terminal.list()).sessions.find((session) => session.clientId === "codex-1")?.buffer ?? "");

  const word = await wordCenter(agent, "carrots");
  await page.mouse.move(word.x, word.y);
  await expect.poll(sent).toContain("[<35;");
  await page.keyboard.down("Alt");
  await page.mouse.click(word.x, word.y);
  await page.mouse.dblclick(word.x, word.y);
  await page.keyboard.up("Alt");
  const selected = agent.locator(".xterm-selection > div");
  await expect(selected).not.toHaveCount(0);
  await page.mouse.move(word.x + 60, word.y + 90, { steps: 4 });
  await page.mouse.move(word.x, word.y, { steps: 4 });
  await expect(selected).not.toHaveCount(0);

  await page.mouse.down();
  const target = (await shell.boundingBox())!;
  await page.mouse.move(target.x + 60, target.y + 40, { steps: 6 });
  await expect(shell).toHaveAttribute("data-receive", /^Paste into /);
  await page.mouse.up();
  await expect(shell).toContainText("carrots");
  await expect(selected).toHaveCount(0);
  // Arrow keys would have moved the agent's cursor or gone through its earlier prompts.
  expect(await sent()).not.toMatch(/\^\[(\[|O)[ABCD]/);
});
