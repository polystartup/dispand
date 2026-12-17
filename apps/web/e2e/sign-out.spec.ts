import { expect, test } from "@playwright/test";
import { hydrated } from "./hydrated.ts";

// The owner signs in again in a context of its own, so signing out ends that session and not the project's.
test("signing out in one tab sends the person's other tabs to the sign-in page", async ({ browser }) => {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const first = await context.newPage();
    await first.goto("/login");
    await hydrated(first);
    await first.getByLabel("Email").fill("ada@example.com");
    await first.getByLabel("Password").fill("correct horse battery");
    await first.getByRole("button", { name: "Sign in" }).click();
    await expect(first).toHaveURL(/\/assistant\?run=new$/);
    await hydrated(first);
    const second = await context.newPage();
    await second.goto("/");
    await hydrated(second);
    await expect(second).toHaveURL(/\/assistant\?run=new$/);

    await first.getByRole("button", { name: "Account menu" }).click();
    await first.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(first).toHaveURL(/\/login/);
    await expect(second).toHaveURL(/\/login/);
  } finally {
    await context.close();
  }
});
