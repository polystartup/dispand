import { expect, type Page } from "@playwright/test";
import { hydrated } from "./hydrated.ts";

/** Opens the app as the owner `auth.setup.ts` created (each project's `storageState`), on a new conversation. */
export async function openApp(page: Page) {
  await page.goto("/");
  await hydrated(page);
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
}

/** The popup contains the personal controls and the current workspace's destinations. */
export async function accountMenu(page: Page) {
  await hydrated(page);
  await page.getByRole("button", { name: "Account menu" }).click();
  return page.getByRole("menu");
}

type WorkspacePage = "People" | "Agents" | "Plugins" | "Skills" | "Data" | "Workflows" | "Pages";

/**
 * Opens a workspace page through the same account menu and resource tabs as the user, and returns once it shows (its
 * heading): the router keeps the previous page until the navigation's server call answers, and a click meanwhile lands
 * on that page (its own "Options for …" menu, say).
 */
export async function openWorkspacePage(page: Page, name: WorkspacePage) {
  const shown = (heading: string) => expect(page.getByRole("main").getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
  const menu = await accountMenu(page);
  await menu.getByRole("menuitem", { name: name === "Skills" ? "Plugins" : name, exact: true }).click();
  if (name === "Plugins" || name === "Skills") await shown("Discover");
  else await shown(name);
  if (name === "Skills") {
    await page.getByRole("navigation", { name: "Tabs" }).getByRole("link", { name, exact: true }).click();
    await shown(name);
  }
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
    await page.getByText("Organization and workspace", { exact: true }).click();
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
  await expect(page).toHaveURL(/\/assistant\?run=new$/, { timeout: 15_000 });
}
