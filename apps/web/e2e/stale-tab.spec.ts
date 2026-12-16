import { expect, test } from "@playwright/test";
import { hydrated } from "./hydrated.ts";
import { openApp, openWorkspacePage } from "./session.ts";

declare global {
  interface Window {
    __tab?: true;
  }
}

test("a tab behind the server's build reloads once at its next navigation, then offers a reload", async ({ page }) => {
  // The server answers one procedure as if a newer build had been deployed since the page loaded.
  await page.route("**/api/rpc/skills/list", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), "dispand-build": "newer-build" } });
  });
  await openApp(page);
  const nav = page.getByRole("navigation", { name: "Main" });
  const visitSkillsThenStem = async () => {
    await page.evaluate(() => (window.__tab = true));
    const listed = page.waitForResponse("**/api/rpc/skills/list");
    await openWorkspacePage(page, "Skills");
    await listed;
    await nav.getByRole("button", { name: "New conversation", exact: true }).click();
  };

  // The first navigation after it learned of the newer build reloads the page.
  const reloaded = page.waitForEvent("domcontentloaded");
  await visitSkillsThenStem();
  await reloaded;
  await hydrated(page);
  expect(await page.evaluate(() => window.__tab)).toBeUndefined();

  // The server still says "newer-build": the tab reloaded for it already, so it stays and offers a reload.
  await visitSkillsThenStem();
  await expect(page.getByRole("status").filter({ hasText: "A new version is available." })).toBeVisible();
  expect(await page.evaluate(() => window.__tab)).toBe(true);
  await expect(page.getByRole("status").getByRole("button", { name: "Reload" })).toBeVisible();
});
