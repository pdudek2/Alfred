import { realpath } from "node:fs/promises";
import { expect, test } from "./support/electron-app";
import { listMainProcessTerminals, setWindowSize } from "./support/app-state";
import { surfaceButton } from "./support/work-layout";

test.use({ fixtureOptions: { restoredSessions: 6, unsafeRecoveryItem: 1 } });

test("History recovery safety requires review, supports Escape disarm, and starts only on confirm", async ({
  harness,
}, info) => {
  const { page, paths } = harness;
  await surfaceButton(page, "History").click();
  const history = page.getByRole("region", { name: "History" });
  await history.getByRole("button", { name: "Filters" }).click();
  await history.getByRole("tab", { name: "From Alfred" }).click();
  await expect(
    history.getByRole("listbox", { name: "Session results" }).getByRole("option")
      .filter({ has: page.getByText("Asleep", { exact: true }) }),
  ).toHaveCount(6);
  await history.getByRole("option", { name: /Restored fixture 1\b/ }).click();

  const unsafeAction = history.getByRole("button", { name: "Review resume" });
  const beforeReview = await listMainProcessTerminals(page);
  expect(beforeReview.sessions.some((session) => session.clientId === "restored-1")).toBe(false);
  expect(beforeReview.restoredSessions?.find((session) => session.clientId === "restored-1")?.buffer)
    .not.toContain("unsafe recovery confirmed");
  await unsafeAction.click();

  const confirm = history.getByRole("button", { name: "Confirm resume" });
  const review = history.getByRole("region", { name: "Resume review" });
  await expect(confirm).toBeVisible();
  await expect(review.getByText("shell command replay needs review", { exact: true })).toBeVisible();
  await expect(review.getByText(paths.workspaceA, { exact: true })).toBeVisible();
  await expect(
    review.getByText(
      "/bin/sh -c /usr/bin/printf 'unsafe recovery confirmed\\n'",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await expect(review).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath("history-confirm.png") });
  const armedSnapshot = await listMainProcessTerminals(page);
  expect(armedSnapshot.sessions.some((session) => session.clientId === "restored-1")).toBe(false);
  expect(armedSnapshot.restoredSessions?.find((session) => session.clientId === "restored-1")?.buffer)
    .not.toContain("unsafe recovery confirmed");

  await page.keyboard.press("Escape");
  await expect(history).toBeVisible();
  await expect(confirm).toHaveCount(0);
  await expect(history.getByRole("button", { name: "Review resume" })).toBeVisible();
  await expect(review).toHaveCount(0);

  await history.getByRole("button", { name: "Review resume" }).click();
  await expect(confirm).toBeVisible();
  await confirm.click();
  await expect(page.getByTestId("desk-runtime-surface")).toBeVisible();
  const canonicalWorkspaceA = await realpath(paths.workspaceA);
  await expect.poll(async () => {
    const listed = await listMainProcessTerminals(page);
    const session = [...listed.sessions, ...(listed.restoredSessions ?? [])].find(
      (candidate) => candidate.clientId === "restored-1",
    );
    const sentinelCount = session?.buffer?.match(/unsafe recovery confirmed/g)?.length ?? 0;
    return session ? { command: session.command, cwd: session.cwd, sentinelCount } : null;
  }).toEqual({ command: "/bin/sh", cwd: canonicalWorkspaceA, sentinelCount: 1 });

});


test("archives selected sessions out of Recent and keeps them there after a reload", async ({ harness }, info) => {
  const { app, page } = harness;
  await setWindowSize(app, page, 1440, 900);
  await surfaceButton(page, "History").click();
  const history = page.getByRole("region", { name: "History" });
  const rows = history.getByRole("listbox", { name: "Session results" }).getByRole("option");
  await expect(rows.first()).toBeVisible();
  const total = await rows.count();
  await history.getByRole("option", { name: /Restored fixture 1\b/ }).hover();
  await history.getByRole("checkbox", { name: /Restored fixture 1\b/ }).click();
  await expect(history.getByRole("main", { name: "Selected sessions" })).toContainText("1 session selected");
  await page.screenshot({ path: info.outputPath("archive-selected-1440x900.png") });
  await history.getByRole("button", { name: "Archive", exact: true }).click();
  await expect(rows).toHaveCount(total - 1);
  await expect(history.getByRole("button", { name: /^Undo/ })).toBeVisible();
  await page.screenshot({ path: info.outputPath("archive-undo-1440x900.png") });

  await page.reload();
  await surfaceButton(page, "History").click();
  await history.getByRole("button", { name: /^Archived/ }).click();
  await expect(history.getByRole("option", { name: /Restored fixture 1\b/ })).toBeVisible();
});
