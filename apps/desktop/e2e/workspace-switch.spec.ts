import { randomUUID } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import type {
  TerminalApi,
  TerminalSnapshotResult,
} from "../src/shared/terminal-ipc";
import { expect, test } from "./support/electron-app";
import { listMainProcessTerminals, requiredHandle, setWindowSize } from "./support/app-state";
import { sendHook } from "./support/fixture-agents";
import { addManualTerminal, startAgent, surfaceButton } from "./support/work-layout";

type DesktopTerminalWindow = Window & {
  alfredDesktop?: { terminal: TerminalApi };
  alfredE2eTerminalDataWaits?: Map<
    string,
    {
      result: Promise<{ ok: true } | { ok: false; error: string }>;
      cleanup: () => void;
    }
  >;
};

test.use({ fixtureOptions: { activeWorkspaceId: "A" } });

test("visits a waiting agent without losing either shell's input, order or focus", async ({ harness }, info) => {
  const { page, paths } = harness;
  const hook = paths.root + "/visit-hook";
  await writeFile(paths.home + "/bin/claude", [
    "#!/bin/zsh -f",
    'print -rl -- "$ALFRED_HOOK_SOCKET" "$ALFRED_SESSION_ID" > "' + hook + '"',
    "stty -icanon -echo min 1",
    "print 'claude fixture ready'",
    "print 'Run pnpm test?'",
    "key=$(od -An -tx1 -N1 | tr -d ' ')",
    'print "Received byte $key"',
    "exec cat",
  ].join("\n"));
  const agent = await startAgent(page, "claude-1");
  const [socketPath, sessionId] = (await readFile(hook, "utf8")).trim().split("\n");
  const request = () => sendHook({ socketPath: socketPath!, sessionId: sessionId!, args: [] },
    "PermissionRequest", { tool_name: "Bash", tool_input: { command: "pnpm test" } });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const alpha = page.locator('article[data-session-id="manual-1"]');
  const beta = page.locator('article[data-session-id="manual-2"]');
  await button("Fixture Beta project").click();
  await addManualTerminal(page);
  await expect(beta).toHaveClass(/\bready\b/);
  await beta.locator(".xterm-screen").click();
  await page.keyboard.type("echo $((2100+");
  await button("Split terminal").click();
  await page.getByRole("menuitem", { name: /zsh.*Fixture Alpha/i }).click();
  const ids = async () => (await listMainProcessTerminals(page)).sessions.map(session => session.id).sort();
  const processes = await ids();
  expect(processes).toHaveLength(3);
  const checkPair = async () => {
    await expect(alpha.locator(".xterm-helper-textarea")).toBeFocused();
    await expect(beta).toBeVisible();
    expect((await beta.boundingBox())!.x).toBeLessThan((await alpha.boundingBox())!.x);
    expect(await ids()).toEqual(processes);
  };
  await checkPair();
  await page.keyboard.type("echo $((1200+");
  await expect(alpha).toContainText("1200+");
  await page.screenshot({ path: info.outputPath("before-visit.png") });
  const visit = async () => {
    await request();
    await expect(button("Needs you, 1 session")).toBeVisible();
    await page.keyboard.press("ControlOrMeta+j");
    const queue = page.getByRole("dialog", { name: "Needs you" });
    await expect(queue.getByRole("button", { name: /Open Claude/ })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(agent.locator(".xterm-helper-textarea")).toBeFocused();
    await expect(button("Back to workspace")).toBeVisible();
  };
  await visit();
  await page.screenshot({ path: info.outputPath("visit.png") });
  await page.keyboard.press("Escape");
  await expect(agent).toContainText("Received byte 1b");
  await expect(button("Needs you, 1 session")).toBeHidden();
  await expect(button("Back to workspace")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+j");
  await checkPair();
  await page.keyboard.type("3");
  await expect(alpha).toContainText("1200+3");
  await visit();
  await page.keyboard.type("yes");
  await expect(agent).toContainText("yes");
  await button("Back to workspace").click();
  await checkPair();
  await expect(button("Back to workspace")).toBeHidden();
  await page.screenshot({ path: info.outputPath("returned.png") });
  await page.keyboard.type("4))");
  await page.keyboard.press("Enter");
  await expect(alpha).toContainText("1234");
  await beta.locator(".xterm-screen").click();
  await page.keyboard.type("56))");
  await page.keyboard.press("Enter");
  await expect(beta).toContainText("2156");
});

test("two project terminals keep separate input, file targets and processes across a split", async ({ harness }, info) => {
  const { app, page, paths } = harness;
  await setWindowSize(app, page, 1520, 960);
  await writeFile(paths.workspaceA + "/shared.txt", "Alpha contents");
  await writeFile(paths.workspaceB + "/shared.txt", "Beta contents");
  await writeFile(paths.workspaceB + "/weekly.csv", "week,exercise\n48,Bench press\n49,Front squat\n");
  const alpha = page.locator('article[data-session-id="manual-1"]');
  const beta = page.locator('article[data-session-id="manual-2"]');
  const input = (tile: typeof alpha) => tile.locator(".xterm-helper-textarea");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const ids = async () => (await listMainProcessTerminals(page)).sessions.map(s => s.id).sort();
  await expect(alpha).toHaveClass(/\bready\b/);
  await alpha.locator(".xterm-screen").click();
  await page.keyboard.type("echo alpha-");
  await expect(alpha).toContainText("alpha-");
  await button("Fixture Beta project").click();
  await addManualTerminal(page);
  await expect(beta).toHaveClass(/\bready\b/);
  await beta.locator(".xterm-screen").click();
  await page.keyboard.type("echo beta-");
  await expect(beta).toContainText("beta-");
  const runtimes = await ids();
  expect(runtimes).toHaveLength(2);
  const screens = await Promise.all([alpha, beta].map(tile => requiredHandle(tile.locator(".xterm-screen"), "terminal")));
  await page.screenshot({ path: info.outputPath("single.png") });
  await expect(button("Split terminal")).toBeVisible();
  await button("Split terminal").click();
  await page.getByRole("menuitem", { name: /Fixture Alpha/ }).click();
  await expect(input(alpha)).toBeFocused();
  await expect(beta).toBeVisible();
  expect((await beta.boundingBox())!.x).toBeLessThan((await alpha.boundingBox())!.x);
  await page.screenshot({ path: info.outputPath("pair.png") });
  await page.keyboard.type("done");
  await page.keyboard.press("Enter");
  await expect(alpha).toContainText("alpha-done");
  await beta.locator(".xterm-screen").click();
  await expect(button("Fixture Beta project")).toHaveAttribute("aria-current", "location");
  await page.keyboard.type("ready");
  await page.keyboard.press("Enter");
  await expect(beta).toContainText("beta-ready");
  await expect(alpha).not.toContainText("beta-ready");
  const openFile = async (contents: string) => {
    await page.keyboard.press("ControlOrMeta+p");
    const filter = page.getByRole("combobox", { name: "Filter files" });
    await expect(filter).toBeFocused();
    await filter.fill("shared.txt");
    await page.getByRole("option", { name: /shared.txt/ }).click();
    await expect(page.getByTestId("code-view")).toContainText(contents);
  };
  await openFile("Beta contents");
  await button("Paste path").click();
  await expect(input(beta)).toBeFocused();
  await expect(beta).toContainText("workspace-b/shared.txt");
  await expect(alpha).not.toContainText("shared.txt");
  await page.keyboard.press("Control+u");
  await page.getByTestId("code-view").locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+a");
  await button("Paste selection").click();
  await expect(input(beta)).toBeFocused();
  await expect(beta).toContainText("Beta contents");
  await page.keyboard.press("Control+u");
  await button("Open file").click();
  const picker = page.getByRole("combobox", { name: "Filter files" });
  await expect(picker).toBeFocused();
  await picker.fill("weekly.csv");
  await page.getByRole("option", { name: /weekly.csv/ }).click();
  await page.getByText("Bench press", { exact: true }).click();
  await button("Paste row 1").click();
  await expect(input(beta)).toBeFocused();
  await expect(beta).toContainText("exercise:Bench press");
  await page.keyboard.type("-draft");
  await expect(beta).toContainText("press-draft");
  await page.keyboard.press("Control+u");
  await alpha.locator(".xterm-screen").click();
  await openFile("Alpha contents");
  await expect(page.getByRole("tab", { name: /weekly.csv/ })).toHaveCount(0);
  await beta.locator(".xterm-screen").click();
  await expect(button("Paste row 1")).toBeVisible();
  await page.getByRole("tab", { name: /shared.txt/ }).click();
  await expect(page.getByTestId("code-view")).toContainText("Beta contents");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("textbox", { name: "Search commands" }).fill("Swap with");
  await page.getByRole("option", { name: /Swap with Fixture Alpha/ }).click();
  expect((await beta.boundingBox())!.x).toBeGreaterThan((await alpha.boundingBox())!.x);
  await expect(input(beta)).toBeFocused();
  await surfaceButton(page, "History").click();
  await surfaceButton(page, "Work").click();
  await expect(alpha).toBeVisible();
  await expect(beta).toBeVisible();
  await page.getByRole("button", { name: /Remove Fixture Alpha .* from split/ }).click();
  await expect(input(beta)).toBeFocused();
  await expect(alpha).toBeHidden();
  expect(await ids()).toEqual(runtimes);
  for (const screen of screens) expect(await screen.evaluate(node => node.isConnected)).toBe(true);
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("textbox", { name: "Search commands" }).fill("Open beside");
  await page.getByRole("option", { name: /Open beside · Fixture Alpha/ }).click();
  await expect(input(alpha)).toBeFocused();
  const background = (await listMainProcessTerminals(page)).sessions.find(s => s.workspaceId === "B");
  if (!background) throw new Error("Missing background terminal");
  await writeMainProcessTerminal(page, background.id, "exit\r");
  await expect(button("Layout")).toHaveCount(0);
  await expect(input(alpha)).toBeFocused();
  await page.keyboard.type("echo survivor");
  await page.keyboard.press("Enter");
  await expect(alpha).toContainText("survivor");
  harness.assertNoRuntimeErrors();
  await harness.closeActiveTerminals();
});

test.describe("saved desktop before Ink", () => {
  test.use({ fixtureOptions: {
    activeWorkspaceId: "A", restoredSessions: 1, stagedItems: 1, missingWorkspaceId: "B",
    terminalScrollbackRetention: "off",
  } });

  test("keeps plans and asleep sessions separate from running targets with recording off", async ({ harness }, info) => {
    const { page } = harness;
    await expect(page.locator(".plan-line")).toBeVisible();
    await addManualTerminal(page);
    await expect(page.getByTestId("drawer-terminal-tile").first()).toHaveClass(/\bready\b/);
    const listed = await listMainProcessTerminals(page);
    expect(listed.restoredSessions).toMatchObject([{ clientId: "restored-1" }]);
    expect(listed.restoredSessions?.[0]?.buffer).toBeUndefined();
    await page.screenshot({ path: info.outputPath("saved-desktop.png") });
    await page.getByRole("button", { name: "Split terminal" }).click();
    const picker = page.getByRole("menu");
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("menuitem", { name: /Restored|Fixture item/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Fixture Beta project" }).click();
    await expect(page.getByRole("status", { name: "Unavailable project folder" })).toBeVisible();
    await harness.closeActiveTerminals();
  });
});

test("workspace switch keeps the same xterm node and streams background output", async ({
  harness,
}) => {
  const { marker, page, paths } = harness;
  const terminalInput = page.getByRole("textbox", { name: "Terminal input" });
  const terminalHost = page.getByTestId("drawer-xterm-host");
  const terminalTiles = page.getByTestId("drawer-terminal-tile");
  const firstMarkerCommand = encodedPrintCommand(marker);

  expect(firstMarkerCommand).not.toContain(marker);
  await expect(terminalInput).toBeVisible();
  await terminalInput.fill(firstMarkerCommand);
  await terminalInput.press("Enter");
  await expect(terminalHost).toContainText(marker);
  await expect(terminalTiles).toHaveCount(1);
  const beforeSwitchRuntimes = await listMainProcessTerminals(page);
  expect(beforeSwitchRuntimes.sessions).toHaveLength(1);
  const runtimeId = beforeSwitchRuntimes.sessions[0]?.id;
  if (runtimeId === undefined) throw new Error("Project A runtime is missing before switch.");
  const alphaTile = page.locator('article[data-session-id="manual-1"]');
  const alphaScreen = alphaTile.locator(".xterm-screen");
  await expect(alphaScreen).toBeAttached();
  const screenBefore = await alphaScreen.elementHandle();
  if (!screenBefore) throw new Error("Project A xterm screen is missing before switch.");

  const projectNavigator = page.getByRole("navigation", { name: "Projects and Free Chats" });
  const betaWorkspace = projectNavigator.getByRole("button", {
    name: "Fixture Beta project",
    exact: true,
  });
  const alphaWorkspace = projectNavigator.getByRole("button", {
    name: "Fixture Alpha project",
    exact: true,
  });
  await betaWorkspace.click();
  await expect(betaWorkspace).toHaveAttribute("aria-current", "location");
  await expect(page.getByRole("status", { name: "Empty project" })).toBeVisible();
  await expect(alphaWorkspace).not.toHaveAttribute("aria-current");
  await expect(alphaTile).toHaveAttribute("data-testid", "background-terminal-tile");
  expect(await screenBefore.evaluate((node) => node.isConnected)).toBe(true);

  const backgroundMarker = `ALFRED_E2E_BACKGROUND_${randomUUID()}`;
  const rendererDataWait = await installRendererTerminalDataWait(page, runtimeId, backgroundMarker);
  try {
    await Promise.all([
      rendererDataWait.received,
      (async () => {
        await writeMainProcessTerminal(page, runtimeId, `${encodedPrintCommand(backgroundMarker)}\r`);
        await expect
          .poll(async () => (await snapshotMainProcessTerminal(page, runtimeId)).buffer)
          .toContain(backgroundMarker);
      })(),
    ]);
  } finally {
    await rendererDataWait.cleanup();
  }

  await alphaWorkspace.click();
  await expect(alphaWorkspace).toHaveAttribute("aria-current", "location");
  await expect(terminalTiles).toHaveCount(1);
  await expect(terminalHost).toContainText(marker);
  const screenAfter = await alphaTile.locator(".xterm-screen").elementHandle();
  if (!screenAfter) throw new Error("Project A xterm screen is missing after return.");
  const sameNode = await screenBefore.evaluate(
    (before, after) => before.isSameNode(after) && before.isConnected,
    screenAfter,
  );
  expect(sameNode).toBe(true);
  await expect(alphaTile.locator(".xterm-screen")).toContainText(backgroundMarker);
  const afterReturnRuntimes = await listMainProcessTerminals(page);
  expect(afterReturnRuntimes.sessions).toHaveLength(1);
  expect(afterReturnRuntimes.sessions[0]?.id).toBe(runtimeId);
  const afterReturnSnapshot = await snapshotMainProcessTerminal(page, runtimeId);
  expect(afterReturnSnapshot.id).toBe(runtimeId);
  expect(afterReturnSnapshot.buffer).toContain(marker);
  const actualCwd = afterReturnRuntimes.sessions[0]?.cwd;
  if (!actualCwd) throw new Error("Project A runtime CWD is missing after return.");
  expect(await realpath(actualCwd)).toBe(await realpath(paths.workspaceA));

  const secondMarker = `ALFRED_E2E_AFTER_SWITCH_${randomUUID()}`;
  const secondMarkerCommand = encodedPrintCommand(secondMarker);
  expect(secondMarkerCommand).not.toContain(secondMarker);
  await expect(terminalInput).toBeVisible();
  await terminalInput.fill(secondMarkerCommand);
  await terminalInput.press("Enter");
  await expect(terminalHost).toContainText(marker);
  await expect(terminalHost).toContainText(secondMarker);
  await expect(terminalTiles).toHaveCount(1);
  const afterWriteRuntimes = await listMainProcessTerminals(page);
  expect(afterWriteRuntimes.sessions.map((session) => session.id)).toEqual([runtimeId]);
  const afterWriteSnapshot = await snapshotMainProcessTerminal(page, runtimeId);
  expect(afterWriteSnapshot.buffer).toContain(marker);
  expect(afterWriteSnapshot.buffer).toContain(secondMarker);

});

function encodedPrintCommand(value: string): string {
  const hex = Buffer.from(value, "utf8").toString("hex");
  return `printf '${hex}' | /usr/bin/xxd -r -p; printf '\\n'`;
}

async function writeMainProcessTerminal(page: Page, id: string, data: string): Promise<void> {
  await page.evaluate(({ runtimeId, input }) => {
    const terminalApi = (window as DesktopTerminalWindow).alfredDesktop?.terminal;
    if (!terminalApi) throw new Error("Desktop terminal API is unavailable.");
    terminalApi.write({ id: runtimeId, data: input });
  }, { runtimeId: id, input: data });
}

async function installRendererTerminalDataWait(
  page: Page,
  id: string,
  marker: string,
): Promise<{ received: Promise<void>; cleanup: () => Promise<void> }> {
  const waitId = randomUUID();
  await page.evaluate(({ runtimeId, expectedMarker, key }) => {
    const desktopWindow = window as DesktopTerminalWindow;
    const terminalApi = desktopWindow.alfredDesktop?.terminal;
    if (!terminalApi) throw new Error("Desktop terminal API is unavailable.");
    const waits = desktopWindow.alfredE2eTerminalDataWaits ?? new Map();
    desktopWindow.alfredE2eTerminalDataWaits = waits;
    if (waits.has(key)) throw new Error(`Renderer terminal data wait ${key} already exists.`);

    let accumulated = "";
    let settled = false;
    let unsubscribe = () => {};
    let resolveResult!: (result: { ok: true } | { ok: false; error: string }) => void;
    const result = new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
      resolveResult = resolve;
    });
    const finish = (waitResult: { ok: true } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      unsubscribe();
      resolveResult(waitResult);
    };
    const timeoutId = window.setTimeout(() => {
      finish({
        ok: false,
        error: `Timed out waiting for renderer terminal data ${expectedMarker}.`,
      });
    }, 15_000);
    unsubscribe = terminalApi.onData((event) => {
      if (event.id !== runtimeId) return;
      accumulated += event.data;
      if (accumulated.includes(expectedMarker)) finish({ ok: true });
    });
    waits.set(key, {
      result,
      cleanup: () => finish({ ok: false, error: `Renderer terminal data wait ${key} was cancelled.` }),
    });
  }, { runtimeId: id, expectedMarker: marker, key: waitId });

  const received = page.evaluate(async (key) => {
    const wait = (window as DesktopTerminalWindow).alfredE2eTerminalDataWaits?.get(key);
    if (!wait) throw new Error(`Renderer terminal data wait ${key} is missing.`);
    const result = await wait.result;
    if (!result.ok) throw new Error(result.error);
  }, waitId);

  return {
    received,
    cleanup: async () => {
      await page.evaluate((key) => {
        const waits = (window as DesktopTerminalWindow).alfredE2eTerminalDataWaits;
        const wait = waits?.get(key);
        wait?.cleanup();
        waits?.delete(key);
      }, waitId);
    },
  };
}

async function snapshotMainProcessTerminal(
  page: Page,
  id: string,
): Promise<NonNullable<TerminalSnapshotResult>> {
  const snapshot = await page.evaluate(async (runtimeId) => {
    const terminalApi = (window as DesktopTerminalWindow).alfredDesktop?.terminal;
    if (!terminalApi) throw new Error("Desktop terminal API is unavailable.");
    return terminalApi.snapshot({ id: runtimeId });
  }, id);
  if (snapshot === null) throw new Error(`Main-process terminal ${id} is missing.`);
  return snapshot;
}
