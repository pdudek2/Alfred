import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "./support/electron-app";

test.use({fixtureOptions: { restoredSessions: 2 }});

test("Analytics reads the agent event log: cost per model, your replies and what agents ran", async ({ harness }, info) => {
  const { page, paths } = harness;
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const started = yesterday.setHours(12, 0, 0, 0);
  const at = (minutes: number) => new Date(started + minutes * 60_000).toISOString();
  const line = (minutes: number, event: string, attributes: Record<string, unknown>, session = "fixture.1") =>
    ({ agent: "claude", at: at(minutes), attributes, event, session });
  const request = (minutes: number, extra: Record<string, unknown> = {}) => line(minutes, "api_request", {
    model: "claude-opus-5-5", query_source: "repl_main_thread", input_tokens: 1000, cache_creation_tokens: 2000,
    cache_read_tokens: 40_000, output_tokens: 500, cost_usd: 1.25, duration_ms: 4000, ttft_ms: 800, ...extra,
  });
  const lines = [
    line(0, "user_prompt", { prompt_length: "12" }),
    request(1),
    line(2, "tool_result", { tool_name: "Bash", success: true, tool_parameters: JSON.stringify({ full_command: "git status" }) }),
    line(3, "hook_execution_start", { hook_event: "Stop" }),
    line(5, "user_prompt", { prompt_length: "8" }),
    request(6, { model: "claude-fable-5-2", cost_usd: 0.5 }),
    line(7, "hook_execution_start", { hook_event: "Stop" }),
    line(8, "user_prompt", {}, "unknown"),
    line(9, "user_prompt", {}, "fixture.2"),
    ...Array.from({ length: 189 }, (_, index) => request(-1440 * (index + 30), { cost_usd: (index % 8) * 0.25 })),
    ...[1, 2, 3, 4, 5, 9, 10, 12, 14, 17, 18, 19, 20, 25, 27].flatMap(offset => [
      request(-1440 * offset, { cost_usd: offset % 3 * 0.25, cache_read_tokens: 3000 * (offset % 7 + 1) }),
      request(-1440 * offset + 1, { model: "claude-fable-5-2", cost_usd: 0.25, cache_read_tokens: 5000 * (offset % 4 + 1) }),
    ]),
  ];
  // Day files are named by UTC date.
  const byDay = new Map<string, string[]>();
  for (const item of lines) byDay.set(item.at.slice(0, 10), [...(byDay.get(item.at.slice(0, 10)) ?? []), JSON.stringify(item)]);
  await mkdir(path.join(paths.userData, "agent-events"), { recursive: true });
  for (const [day, dayLines] of byDay) await writeFile(path.join(paths.userData, "agent-events", `${day}.jsonl`), dayLines.join("\n") + "\n");

  // Gemini answers with its limits, Claude without a plan, and Codex fails.
  const cli = (name: string, body: string) => writeFile(path.join(paths.home, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const buckets = [
    { id: "gemini-weekly", remaining_fraction: 0.04, reset_time: new Date(Date.now() + 50 * 3_600_000 + 30_000).toISOString() },
    { id: "gemini-5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
  ];
  await Promise.all([
    cli("agy", `echo '${JSON.stringify({ command: { data: { groups: [{ buckets }] } } })}'`),
    cli("claude", `echo '{"result":"You are using an API key."}'`),
    cli("codex", "exit 1"),
  ]);

  await page.getByRole("button", { name: "History", exact: true }).click();
  const search = page.getByRole("searchbox", {name: "Search sessions"});
  await search.fill("fixture 2");
  await page.getByRole("button", { name: "Views" }).click();
  await page.getByRole("menuitem", { name: "Analytics", exact: true }).click();
  const analytics = page.getByRole("region", { name: "Analytics" });
  await expect(analytics.getByRole("heading", { name: "Analytics", level: 1 })).toBeFocused();
  const limits = analytics.getByRole("region", { name: "Plan limits" });
  await expect(limits.getByRole("meter", { name: "Gemini, Week, left" })).toHaveAttribute("aria-valuenow", "4");
  await expect(limits.getByText("Resets in 2 d 2 h")).toBeVisible();
  await expect(limits.getByRole("region", { name: "Claude plan" })).toContainText("No plan limits reported.");
  await expect(limits.getByRole("region", { name: "Codex plan" })).toContainText("Codex did not report its limits.");
  harness.expectMainError("Codex ended without its limits.");
  const spend = analytics.getByRole("region", { name: "Spend" });
  await expect(spend.getByText("$4.50", { exact: true })).toBeVisible();
  await expect(spend.getByText("Opus 5.5")).toBeVisible();
  await expect(spend.getByText("Fable 5.2")).toBeVisible();
  await expect(spend.getByRole("group", { name: "Select a day" }).locator("small")).toHaveCount(7);
  await page.screenshot({path: info.outputPath("overview.png")});
  await spend.getByRole("button", {name:/1\.75/}).click();
  await expect(spend).toContainText("2 conversations available");
  await expect(spend).toContainText("1 unlinked event");
  await analytics.getByRole("button", {name:"Workflow"}).click();
  await expect(analytics.getByRole("region", { name: "Waiting on you" }).getByText("2 min 0 s").first()).toBeVisible();
  await expect(analytics.getByRole("list", { name: "Programs in shell calls" }).getByText("git", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Hide sidebar" }).click();
  await analytics.getByRole("button", { name: "Show sidebar" }).click();
  await expect(analytics.getByRole("button", { name: "Workflow" })).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({path: info.outputPath("workflow.png")});
  await analytics.getByRole("button", {name:"Usage"}).click();
  await analytics.getByRole("group", { name: "Measure" }).getByRole("button", { name: "Tokens" }).click();
  await expect(spend.getByRole("button", {name:/87.0K/})).toBeVisible();

  await analytics.getByRole("button", { name: "All", exact: true }).click();
  const days = spend.getByRole("group", { name: "Select a day" });
  await expect(days.getByRole("button").nth(200)).toBeAttached();
  const visibleDates = await days.evaluate(strip => {
    const bounds = strip.getBoundingClientRect();
    return [...strip.querySelectorAll("small")].filter(date => {
      const { left, right } = date.getBoundingClientRect();
      return left >= bounds.left && right <= bounds.right;
    }).length;
  });
  await page.screenshot({ path: info.outputPath("analytics-all.png") });
  expect(visibleDates).toBeGreaterThanOrEqual(5);

  await analytics.getByRole("button", { name: "30 days" }).click();
  const project = analytics.getByRole("combobox", {name:"Analytics project"});
  await project.selectOption("A");
  await expect(analytics).toContainText("1 event excluded");
  const selected = analytics.getByRole("button", {name:/^\d{4}-.*87.0K/});
  await selected.click();
  await expect(analytics).toContainText("1 unlinked event excluded");
  await page.screenshot({path:info.outputPath("usage.png")});
  const open = analytics.getByRole("button", {name:"View in History"});
  // Electron can lose its native drag region if the header sits inside the scroller.
  const content = analytics.locator(".analytics-content");
  await expect(analytics.locator("header")).toHaveCSS("-webkit-app-region", "drag");
  await expect(content.getByRole("heading", { level: 1 })).toHaveCount(0);
  await content.evaluate(node => { node.scrollTop = 90; });
  const position = await content.evaluate(node => node.scrollTop);
  expect(position).toBeGreaterThan(0);
  await open.click();
  const history = page.getByRole("region", {name:"History"});
  await expect(history.getByRole("option")).toHaveCount(1);
  await history.getByRole("option", {name:/Restored fixture 1/}).click();
  await expect(history.getByRole("button", {name:"Resume", exact:true})).toBeVisible();
  await page.screenshot({path:info.outputPath("day-history.png")});
  await page.keyboard.press("Escape");
  await expect(selected).toHaveAttribute("aria-pressed","true");
  await expect(project).toHaveValue("A");
  await expect(analytics.getByRole("button", { name:"30 days" })).toHaveAttribute("aria-pressed","true");
  await expect(content).toHaveJSProperty("scrollTop",position);
  await open.click();
  await expect(history.getByRole("button", { name: "All History" })).toBeVisible();
  await page.getByRole("button",{name:"History",exact:true}).click();
  await expect(search).toHaveValue("fixture 2");
  await page.keyboard.press("Escape");
  await expect(analytics).toHaveCount(0);

  await page.getByRole("button", { name: "Views" }).click();
  await page.getByRole("menuitem", { name: "Analytics", exact: true }).click();
  await expect(analytics.getByRole("heading", { level: 1 })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(analytics.getByRole("button", { name: "Close Analytics" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(analytics).toHaveCount(0);
});
