import { expect, test } from "@playwright/test";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

test("a person makes an access token, sees it once, then revokes it", async ({ page }) => {
  await openApp(page);
  // The account menu offers Connected apps only once something is connected.
  await page.goto("/settings/connected-apps");
  await hydrated(page);
  await expect(page.getByText("No access tokens. Make one to let a script read this workspace.")).toBeVisible();

  await page.getByRole("button", { name: "New token" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Monthly report");
  await dialog.getByRole("checkbox", { name: "Jobs: status and results" }).check();
  await dialog.getByRole("button", { name: "Make token" }).click();
  const token = await dialog.getByLabel("Your token").inputValue();
  expect(token).toMatch(/^dpt_[A-Za-z0-9_-]{43}$/);
  await expect(dialog.getByText("Copy your token now. You won't see it again.")).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();

  const row = page.getByRole("listitem").filter({ hasText: "Monthly report" });
  await expect(row).toContainText(`${token.slice(0, 8)}…`);
  await expect(row).toContainText("never used");
  expect(await page.content()).not.toContain(token);

  await page.getByRole("button", { name: `Revoke Monthly report (${token.slice(0, 8)})` }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Revoke token" }).click();
  await expect(page.getByText("No access tokens. Make one to let a script read this workspace.")).toBeVisible();
  // The row and its button are gone: focus is on the section heading, not lost on the page.
  await expect(page.getByRole("heading", { name: "Access tokens" })).toBeFocused();
});
