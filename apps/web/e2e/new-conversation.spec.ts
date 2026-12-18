import { expect, test } from "@playwright/test";

// Without scripts the page is the server's alone, as it is for a person who clicks before it is hydrated.
test.use({ javaScriptEnabled: false });

test("New conversation works before the page is hydrated", async ({ page }) => {
  await page.goto("/settings/agents");
  await page.getByRole("link", { name: "New conversation" }).click();
  await expect(page).toHaveURL(/\/assistant\?run=new/);
});
