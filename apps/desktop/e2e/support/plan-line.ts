import { expect, type Locator, type Page } from "@playwright/test";

// Drafts live in the plan line's list, which starts closed.
export async function openPlan(page: Page): Promise<Locator> {
  const trigger = page.locator(".plan-line__disclose");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.click();
  const drafts = page.getByRole("list", { name: /^Drafts in / });
  await expect(drafts).toBeVisible();
  return drafts;
}

// From a closed list, Launch first shows the drafts; the second press starts them.
export async function launchReadyDrafts(page: Page, name: string): Promise<void> {
  const launch = page.locator(".plan-line").getByRole("button", { name });
  await launch.click();
  await expect(page.getByRole("list", { name: /^Drafts in / })).toBeVisible();
  await launch.click();
}
