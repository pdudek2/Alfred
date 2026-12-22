import type { Page } from "@playwright/test";
import type { TerminalApi } from "../src/shared/terminal-ipc";
import { expect, test } from "./support/electron-app";
import { surfaceButton, openNewSession } from "./support/work-layout";

type DesktopTerminalWindow = Window & {
  alfredDesktop?: { terminal: TerminalApi };
};

test("keeps New session and global session actions continuous across surfaces", async ({ harness }) => {
  const { page } = harness;
  await expect(page.getByRole("article", { name: /(?<!\/)zsh(?! \d)(?! ·)/i })).toBeVisible();

  await openLaunchItem(page, "New session");
  const draft = page.getByRole("textbox", { name: "First prompt" });
  await draft.fill("preserve this project draft");
  await page.keyboard.press("Escape");
  await selectSurface(page, "History");
  await selectSurface(page, "Work");
  await openLaunchItem(page, "New session");
  await expect(page.getByRole("textbox", { name: "First prompt" }))
    .toHaveValue("preserve this project draft");
  await page.keyboard.press("Escape");

  await selectSurface(page, "History");
  await openLaunchItem(page, "New terminal");
  await expect(page.getByTestId("workbench-shell")).toHaveClass(/surface-work/);
  // The new shell opens on its own tab in the drawer.
  await expect(page.getByRole("article", { name: /(?<!\/)zsh 2(?! \d)(?! ·)/i })).toHaveClass(/in-drawer/);
  await expect(page.getByRole("tablist", { name: "Shells" }).locator('[data-session-id="manual-2"]')).toHaveAttribute("aria-selected", "true");

  await selectSurface(page, "History");
  await page.getByRole("button", { name: "Open command palette" }).click();
  await page.getByRole("textbox", { name: "Search commands" }).fill("rename current project");
  await page.getByRole("option", { name: /Rename current project/ }).click();
  await expect(page.getByTestId("workbench-shell")).toHaveClass(/surface-work/);
  await expect(page.getByRole("dialog", { name: "Rename project" })).toBeVisible();

});

test("reads final scrollback after a managed terminal exits", async ({ harness }) => {
  const { page } = harness;
  await expect(page.getByRole("article", { name: /(?<!\/)zsh(?! \d)(?! ·)/i })).toBeVisible();
  await expect.poll(() => page.evaluate(async () => {
    const terminal = (window as DesktopTerminalWindow).alfredDesktop?.terminal;
    return (await terminal?.list())?.sessions.length ?? 0;
  })).toBe(1);

  const runtimeId = await page.evaluate(async () => {
    const terminal = (window as DesktopTerminalWindow).alfredDesktop?.terminal;
    const session = (await terminal?.list())?.sessions[0];
    if (!terminal || !session) throw new Error("Fixture terminal is unavailable.");
    terminal.write({ id: session.id, data: "printf 'final scrollback proof\\n'; exit\n" });
    return session.id;
  });
  await expect.poll(() => page.evaluate(async (id) => {
    const terminal = (window as DesktopTerminalWindow).alfredDesktop?.terminal;
    return (await terminal?.list())?.sessions.some((session) => session.id === id) ?? false;
  }, runtimeId)).toBe(false);
  await expect.poll(() => page.evaluate(async (id) => {
    const terminal = (window as DesktopTerminalWindow).alfredDesktop?.terminal;
    return (await terminal?.snapshot({ id }))?.buffer ?? "";
  }, runtimeId)).toContain("final scrollback proof");

  await selectSurface(page, "History");
  const results = page.getByRole("listbox", { name: "Session results" });
  await results.getByRole("option").filter({ has: page.getByText("zsh", { exact: true }) }).click();
  await expect(page.getByRole("article", { name: /(?<!\/)zsh(?! \d)(?! ·)/i }))
    .toContainText("final scrollback proof");

});

async function openLaunchItem(page: Page, label: string): Promise<void> {
  await openNewSession(page);
  await page.getByRole("radio", { name: label === "New session" ? /^Claude/ : /^Terminal/ }).click();
  if (label !== "New session") await page.getByRole("button", { name: "Start" }).click();
}

async function selectSurface(page: Page, label: "Work" | "History"): Promise<void> {
  await surfaceButton(page, label).click();
}
