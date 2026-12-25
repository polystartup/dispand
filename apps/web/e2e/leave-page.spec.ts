import { expect, test } from "@playwright/test";
import { hydrated } from "./hydrated.ts";
import { openApp, openWorkspacePage } from "./session.ts";

// Firefox and WebKit stop a page's loads as soon as a navigation away starts, while that page still runs: the
// route module it was loading fails like a missing one, and reloading the page for it would cancel the navigation.
test("leaving a page while a route's module loads goes where it was asked, without reloading the page left", async ({ page }) => {
  await openApp(page);
  // The Skills page's module never arrives, so the navigation below cuts it short.
  const held = page.waitForRequest(/_app\.settings\.skills\.tsx\?tsr-split/);
  await page.route(/_app\.settings\.skills\.tsx\?tsr-split/, () => {});
  await openWorkspacePage(page, "Plugins");
  // Not `openWorkspacePage(page, "Skills")`: it would wait for the page this test keeps from showing.
  await page.getByRole("navigation", { name: "Tabs" }).getByRole("link", { name: "Skills", exact: true }).click();
  await held;

  await page.goto("/help");
  await hydrated(page);
  await expect(page).toHaveURL(/\/help$/);
  // The router marks the page it reloads for a module (`lazyRouteComponent`), in storage the next page shares.
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("tanstack_router_reload:")))).toEqual([]);
});
