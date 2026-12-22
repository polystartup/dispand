import { accountMenu, openWorkspacePage } from "./session.ts";
import { expect, test } from "@playwright/test";
import { hydrated } from "./hydrated.ts";

// Signing in is what these tests drive: they start signed out, whatever the project signed in as.
test.use({ storageState: { cookies: [], origins: [] } });

test("the shell has its pages, the theme survives a reload, and sign-in returns to the page that asked", async ({ page }) => {
  // The owner exists (the project's setup made them): a new visit asks to sign in.
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await hydrated(page);
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Sign in" }).click();

  // The first page is Stem's, which says what Stem is and asks for a model: there is no harness yet.
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  const sidebar = page.getByRole("navigation", { name: "Main" });
  await expect(sidebar.getByRole("link", { name: "New conversation", exact: true })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: /^Inbox/ })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: "View All" })).toHaveAttribute("href", "/work");
  await expect(page.getByText("One API key and we can start chatting.")).toBeVisible();

  const menu = await accountMenu(page);
  for (const name of ["Your work", "Agents", "Data", "Workflows", "Pages", "Audit", "Plugins", "Harnesses", "People", "Spending", "System", "Help"]) {
    await expect(menu.getByRole("menuitem", { name, exact: true })).toBeVisible();
  }
  await menu.getByRole("menuitem", { name: "Plugins", exact: true }).click();
  const tabs = page.getByRole("navigation", { name: "Tabs" });
  await expect(tabs.getByRole("link", { name: "Tools", exact: true })).toBeVisible();
  await tabs.getByRole("link", { name: "Skills", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/skills$/);
  await expect(page.getByText("No skill yet")).toBeVisible();

  await page.getByRole("button", { name: "Account menu" }).click();
  await expect(page.getByRole("menuitem", { name: "Plugins", exact: true })).toHaveAttribute("aria-current", "page");
  const theme = page.getByRole("menuitem", { name: /^Theme/ });
  await theme.click();
  await expect(theme).toHaveAttribute("aria-expanded", "true");
  const highlighted = await theme.evaluate((item) => getComputedStyle(item).color);
  await expect(theme.locator("svg").first()).toHaveCSS("color", highlighted);
  await expect(theme.locator("svg").last()).toHaveCSS("color", highlighted);
  await page.getByRole("menuitemradio", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await hydrated(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.getByRole("button", { name: "Account menu" }).click();
  const language = page.getByRole("menuitem", { name: /^Language/ });
  await language.focus();
  await expect(language.locator("svg").first()).toHaveCSS("color", await language.evaluate((item) => getComputedStyle(item).color));
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);

  // Sign-in comes back to the page that asked for it.
  await page.goto("/settings/agents");
  await expect(page).toHaveURL(/\/login\?redirect=%2Fsettings%2Fagents$/);
  await hydrated(page);
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/settings\/agents$/);
});

test("the shell turns into a sheet at 360px", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/login");
  await hydrated(page);
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  await expect(page.getByRole("navigation", { name: "Main" })).toHaveCount(0);
  await page.getByRole("button", { name: "Open menu" }).click();
  const sheet = page.getByRole("dialog", { name: "Menu" });
  await expect(sheet.getByRole("link", { name: "New conversation", exact: true })).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open menu" })).toBeFocused();
  await expect(page.getByRole("navigation", { name: "Main" })).toHaveCount(0);
  await page.getByRole("button", { name: "Open menu" }).click();
  await openWorkspacePage(page, "Agents");
  await expect(page).toHaveURL(/\/settings\/agents$/);
  await expect(sheet).toHaveCount(0);
});

test("the user menu works with the keyboard", async ({ page }) => {
  await page.goto("/login");
  await hydrated(page);
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  await hydrated(page);
  await page.getByRole("button", { name: "Account menu" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Account menu" })).toBeFocused();
});

test("a network failure on sign-in shows an error and re-enables the button", async ({ page }) => {
  await page.route("**/api/auth/sign-in/email", (route) => route.abort());
  await page.goto("/login");
  await hydrated(page);
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("correct horse battery");
  const button = page.getByRole("button", { name: "Sign in" });
  await button.click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(button).toBeEnabled();
});

test("growing the window closes the mobile sheet", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/login");
  await hydrated(page);
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  await hydrated(page);
  await page.getByRole("button", { name: "Open menu" }).click();
  await expect(page.getByRole("dialog", { name: "Menu" })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await openWorkspacePage(page, "Agents");
  await expect(page).toHaveURL(/\/settings\/agents$/);
});

test("a failed sign-out keeps the user in the app with an error, and works on retry", async ({ page }) => {
  await page.goto("/login");
  await hydrated(page);
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  await hydrated(page);

  let fail = true;
  await page.route("**/api/auth/sign-out", (route) => {
    if (!fail) return route.continue();
    fail = false;
    return route.fulfill({ status: 500, body: "{}" });
  });
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page).toHaveURL(/\/assistant\?run=new$/);

  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
});
