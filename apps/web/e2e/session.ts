import { expect, type Page } from "@playwright/test";
import { hydrated } from "./hydrated.ts";

/** Opens the app as the owner `auth.setup.ts` created (each project's `storageState`): Home, or Stem's page until Stem is started. */
export async function openApp(page: Page) {
  await page.goto("/");
  await hydrated(page);
  await expect(page).toHaveURL(/\/(assistant)?$/);
}

/**
 * Signs `who` in on an app of its own spec (`playwright.config.ts`): on its first launch, as the
 * owner who sets it up (Northwind, its workspace Engineering), since its server is fresh at each run.
 */
export async function signIn(page: Page, who: { name: string; email: string; password: string }) {
  await page.goto("/");
  await expect(page).toHaveURL(/\/(setup|login)$/);
  await hydrated(page);
  if (page.url().endsWith("/setup")) {
    await page.getByLabel("Name").fill(who.name);
    await page.getByLabel("Organization (optional)").fill("Northwind");
    await page.getByLabel("Workspace (optional)").fill("Engineering");
    await page.getByLabel("Setup code").fill("dev-setup-code-0123456789");
    await page.getByLabel("Email").fill(who.email);
    await page.getByLabel("Password").fill(who.password);
    await page.getByRole("button", { name: "Create account" }).click();
  } else {
    await page.getByLabel("Email").fill(who.email);
    await page.getByLabel("Password").fill(who.password);
    await page.getByRole("button", { name: "Sign in" }).click();
  }
  await expect(page).toHaveURL(/\/(assistant)?$/, { timeout: 15_000 });
}
