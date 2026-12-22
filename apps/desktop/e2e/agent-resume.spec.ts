import { readFile } from "node:fs/promises";
import { resolveDesktopStateFilePath } from "../src/main/persisted-desktop-state";
import { expect, test } from "./support/electron-app";
import { listMainProcessTerminals, setWindowSize } from "./support/app-state";
import { launchedAgent, sendHook } from "./support/fixture-agents";
import { openNewTerminalSheet, startAgent, treeRow } from "./support/work-layout";

const conversation = "6f1c2a4e-8b1d-4c3e-9f2a-0d5e7b8c9a10";

for (const retention of ["redactedTail", "off"] as const) test.describe(retention, () => {
  test.use({ fixtureOptions: { terminalScrollbackRetention: retention } });
  test("resumes the Claude conversation its hooks named, after a restart", async ({ harness }, info) => {
    let { app, page } = harness;
    const { paths } = harness;
    await setWindowSize(app, page, 1440, 900);

    await openNewTerminalSheet(page);
    const sheet = page.getByRole("form", { name: "New session", exact: true });
    await sheet.getByRole("radio", { name: /^Claude/ }).click();
    await sheet.getByRole("button", { name: "Start", exact: true }).click();
    const tile = page.locator('[data-testid="terminal-tile"]:visible');
    await expect(tile).toContainText("claude fixture ready");
    const clientId = (await tile.getAttribute("data-session-id"))!;

    const launched = await launchedAgent(paths.root, "claude", (args) => !args.includes("--resume"));
    await sendHook(launched, "Stop", {
      session_id: conversation,
      transcript_path: `/Users/sample/.claude/projects/-repo/${conversation}.jsonl`,
      last_assistant_message: "Done.",
    });

    const stateFile = resolveDesktopStateFilePath({ userDataPath: paths.userData });
    await expect.poll(async () => {
      const saved = JSON.parse(await readFile(stateFile, "utf8")) as {
        restoredTerminalSessions?: { clientId: string; resumeTarget?: unknown }[];
      };
      return saved.restoredTerminalSessions?.find((session) => session.clientId === clientId)?.resumeTarget;
    }).toEqual({ agentKind: "claude", sessionId: conversation, source: "agent-hook" });

    if (retention === "off") {
      const other = await startAgent(page, "codex-1");
      await treeRow(page, clientId).dragTo(other, { targetPosition: { x: 24, y: 58 } });
      await expect(page.locator("article[data-pane]:visible")).toHaveCount(2);
      await page.getByRole("tab", {name:"Details"}).click();
    }

    // Asleep after a restart, the session offers its own conversation rather than the project's latest.
    ({ app, page } = await harness.restart());
    await setWindowSize(app, page, 1440, 900);
    if (retention === "off") {
      const known = page.locator(`article[data-session-id="${clientId}"]`);
      const unknown = page.locator('article[data-session-id="codex-1"]');
      await expect(unknown).toContainText("This session is asleep");
      await expect(unknown.getByRole("button", { name: /Resume/ })).toHaveCount(0);
      await expect(known).toContainText("This session is asleep");
      expect((await listMainProcessTerminals(page)).sessions).toHaveLength(0);
      expect(await readFile(stateFile, "utf8")).not.toContain("fixture ready");
      await expect(page.getByRole("tab", {name:"Details"})).toHaveAttribute("aria-selected","true");
      await page.screenshot({ path: info.outputPath("asleep.png") });
      await known.getByRole("button", { name: "Resume Claude" }).click();
    } else {
      const asleep = page.getByRole("region", { name: "Asleep sessions" }).locator(`li[data-session-id="${clientId}"]`);
      await expect(asleep.getByRole("button")).toHaveText("Resume");
      await asleep.getByRole("button").click();
    }

    const resumed = await launchedAgent(paths.root, "claude", (args) => args.includes("--resume"));
    expect(resumed.args.slice(-2)).toEqual(["--resume", conversation]);
  });
});

test("resumes an ended Claude in the conversation its hooks named, without sending its first prompt again", async ({ harness }) => {
  const { app, page, paths } = harness;
  await setWindowSize(app, page, 1440, 900);

  await openNewTerminalSheet(page);
  const sheet = page.getByRole("form", { name: "New session", exact: true });
  await sheet.getByRole("radio", { name: /^Claude/ }).click();
  await sheet.locator("textarea").fill("fix the login bug");
  await sheet.getByRole("button", { name: "Start", exact: true }).click();
  const tile = page.locator('[data-testid="terminal-tile"]:visible');
  await expect(tile).toContainText("> fix the login bug");

  const launched = await launchedAgent(paths.root, "claude", (args) => args.includes("fix the login bug"));
  await sendHook(launched, "Stop", { session_id: conversation, last_assistant_message: "Done." });
  const stateFile = resolveDesktopStateFilePath({ userDataPath: paths.userData });
  await expect.poll(async () => (await readFile(stateFile, "utf8")).includes(conversation)).toBe(true);

  await tile.getByRole("textbox", { name: "Terminal input" }).press("Control+C");
  await tile.getByTitle("Resume this session").click();

  const resumed = await launchedAgent(paths.root, "claude", (args) => args.includes("--resume"));
  expect(resumed.args.slice(-2)).toEqual(["--resume", conversation]);
  expect(resumed.args).not.toContain("fix the login bug");
});
