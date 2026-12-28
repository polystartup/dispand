import { expect, test } from "@playwright/test";
import { hydrated } from "./hydrated.ts";
import { openApp, openWorkspacePage } from "./session.ts";
import { rpc, stem } from "./fixtures.ts";

test("pages: new page from the settings, pinned, rename, a widget on it, unpin, delete", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await stem(page);
  await openApp(page);
  await rpc(page, "workflows/create", { name: "Show on a page" });
  const nav = page.getByRole("navigation", { name: "Main" });

  await openWorkspacePage(page, "Pages");
  await page.getByRole("button", { name: "New widget page" }).click();
  await page.getByLabel("New page title").fill("Projects");
  await page.getByLabel("New page title").press("Enter");
  await expect(page).toHaveURL(/\/p\/page_/);
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await expect(page.getByText("Nothing here yet")).toBeVisible();
  await expect(nav.getByRole("link", { name: "Projects" })).toHaveAttribute("aria-current", "page");

  // Renamed from its menu: the sidebar follows.
  await page.getByRole("button", { name: "Options for Projects" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByLabel("Page title").fill("Portfolio");
  await page.getByLabel("Page title").press("Enter");
  await expect(page.getByRole("heading", { name: "Portfolio" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Portfolio" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Projects" })).toHaveCount(0);

  // Live search opens it from elsewhere by keyboard.
  await page.goto("/help");
  await hydrated(page);
  await page.keyboard.press("Control+k");
  const search = page.getByRole("dialog", { name: "Search workspace" });
  const input = search.getByRole("combobox");
  await expect(input).toBeFocused();
  await input.fill("Portfolio");
  await expect(search.getByRole("group", { name: "Pages", exact: true }).getByRole("option", { name: "Portfolio", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await input.press("Enter");
  await expect(search).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Portfolio" })).toBeVisible();

  // A workflow widget there, kept on reload.
  await page.getByRole("button", { name: "Add widget" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Workflow: Show on a page" }).click();
  await expect(page.getByRole("region", { name: "Show on a page" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("region", { name: "Show on a page" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("pages-light.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: test.info().outputPath("pages-dark.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 360, height: 740 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.screenshot({ path: test.info().outputPath("pages-phone-light.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: test.info().outputPath("pages-phone-dark.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 900 });

  // Unpinned: out of the sidebar, still in the settings, where it is renamed and pinned again.
  const url = page.url();
  await page.getByRole("button", { name: "Options for Portfolio" }).click();
  await page.getByRole("menuitem", { name: "Unpin" }).click();
  await expect(nav.getByRole("link", { name: "Portfolio" })).toHaveCount(0);
  await openWorkspacePage(page, "Pages");
  const list = page.getByRole("main");
  await list.getByRole("button", { name: "Options for Portfolio" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await list.getByLabel("Page title").fill("Showcase");
  await list.getByLabel("Page title").press("Enter");
  await expect(list.getByRole("button", { name: "Options for Showcase" })).toBeFocused();
  await list.getByRole("button", { name: "Pin Showcase to your sidebar" }).click();
  await expect(nav.getByRole("link", { name: "Showcase" })).toBeVisible();
  await list.getByRole("link", { name: "Showcase" }).click();
  await expect(page).toHaveURL(url);
  // The URL changes before the page does: the router keeps the list, and its own "Options for Showcase", until the route's guard answers.
  await expect(page.getByRole("main").getByRole("heading", { level: 1, name: "Showcase", exact: true })).toBeVisible();

  // Deleted: back to the list, gone from the sidebar, its link a dead end.
  await page.getByRole("button", { name: "Options for Showcase" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await expect(page.getByRole("dialog")).toContainText("Delete “Showcase” and its widgets?");
  await page.getByRole("button", { name: "Delete page" }).click();
  await expect(page).toHaveURL(/\/settings\/pages$/);
  await expect(nav.getByRole("link", { name: "Showcase" })).toHaveCount(0);
  await page.goto(url);
  await expect(page.getByText("This page doesn't exist")).toBeVisible();
  await page.getByRole("link", { name: "See your pages" }).click();
  await expect(page).toHaveURL(/\/settings\/pages$/);
});

test("search: Ctrl+K opens it from the moment the page says it is hydrated", async ({ page }) => {
  // The key goes out the instant `data-hydrated` appears (`e2e/hydrated.ts`): every handler of the page must be attached by then.
  await page.addInitScript(() => {
    new MutationObserver((_, observer) => {
      if (!document.documentElement.hasAttribute("data-hydrated")) return;
      observer.disconnect();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-hydrated"] });
  });
  await page.goto("/help");
  await expect(page.getByRole("dialog", { name: "Search workspace" }).getByRole("combobox")).toBeFocused();
});

test("pages: the settings' list is the one clicked, however late the navigation to it answers", async ({ page }) => {
  // The page's own title menu has the same name as its row in the list, which the previous page shows until the navigation's server call answers.
  const title = `Late list ${Date.now()}`;
  const own = await rpc<{ id: string }>(page, "pages/create", { title });
  await page.goto(`/p/${own.id}`);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await page.route(/\/_serverFn\//, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await openWorkspacePage(page, "Pages");
  await page
    .getByRole("main")
    .getByRole("button", { name: `Options for ${title}` })
    .click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const field = page.getByRole("main").getByRole("listitem").getByLabel("Page title");
  await expect(field).toBeFocused();
  await field.press("Escape");
  await page.unrouteAll({ behavior: "wait" });
  await rpc(page, "pages/delete", { id: own.id });
});
