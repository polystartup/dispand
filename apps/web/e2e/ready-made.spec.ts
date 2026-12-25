import { expect, test, type Page } from "@playwright/test";
import { stem } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

// The ready-made setups Stem offers: under its greeting where there is room, behind the composer's button where there
// isn't, and by a link. Each only fills the message box: nothing is sent.

const message = (page: Page) => page.getByRole("region", { name: "Stem" }).getByLabel("Message", { exact: true });
const words = (title: string, id: string) => `Set up the ready-made setup “${title}” (${id}).`;

test("a ready-made setup fills Stem's message box: a suggestion with room, the composer's menu without", async ({ page }) => {
  await openApp(page);
  await stem(page);
  const chat = page.getByRole("region", { name: "Stem" });
  const menu = chat.getByRole("button", { name: "Ready-made setups" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/assistant?run=new");
  await hydrated(page);
  await expect(menu).toBeHidden();
  await chat.getByRole("button", { name: "Chase unpaid invoices", exact: true }).click();
  await expect(message(page)).toHaveValue(words("Chase unpaid invoices", "invoice-chaser"));
  await message(page).fill("");
  // A small phone: no room under the greeting, whose privacy line stays in view; the setups are in the composer's row.
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(chat.getByRole("button", { name: "Chase unpaid invoices", exact: true })).toBeHidden();
  await expect(chat.getByText(/^Only you can read this conversation until/)).toBeInViewport({ ratio: 1 });
  await menu.click();
  await page.getByRole("menuitem", { name: "Triage my inbox" }).click();
  await expect(message(page)).toHaveValue(words("Triage my inbox", "inbox-triage"));
  await expect(chat.getByRole("button", { name: "Send" })).toBeEnabled();
});

test("a ready-made setup's link fills a new conversation once, through sign-in; an unknown one does nothing", async ({ page, browser }) => {
  await openApp(page);
  await stem(page);
  await page.goto("/assistant?starter=weekly-summary");
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  await expect(message(page)).toHaveValue(words("Weekly business summary", "weekly-summary"));
  await page.goto("/assistant?starter=nothing-like-it");
  await expect(page).toHaveURL(/\/assistant$/);
  await expect(message(page)).toHaveValue("");
  // Signed out, the link waits through sign-in.
  const signedOut = await browser.newContext({ baseURL: test.info().project.use.baseURL, storageState: { cookies: [], origins: [] } });
  const other = await signedOut.newPage();
  await other.goto("/assistant?starter=client-follow-up");
  await expect(other).toHaveURL(/\/login\?redirect=/);
  await hydrated(other);
  await other.getByLabel("Email").fill("ada@example.com");
  await other.getByLabel("Password").fill("correct horse battery");
  await other.getByRole("button", { name: "Sign in" }).click();
  await expect(other).toHaveURL(/\/assistant\?run=new$/);
  await expect(message(other)).toHaveValue(words("Client follow-ups", "client-follow-up"));
  await signedOut.close();
});
