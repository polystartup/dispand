import { expect, test } from "@playwright/test";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";

// The main project shares the owner its setup created, whom the page is signed in as.
test("a Custom page opens to the people its list names, at the level it gives", async ({ page, browser, baseURL }) => {
  const [scope] = await rpc<{ organizationId: string; workspaceId: string }[]>(page, "workspace/managed");
  const email = "mia@example.test";
  const { token } = await rpc<{ token: string }>(page, "workspace/invite", { ...scope, email, role: "member" });
  const { id } = await rpc<{ id: string }>(page, "pages/create", { title: "Desk" });

  const ctx = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  try {
    const mia = await ctx.newPage();
    await mia.goto("/invitation#" + token);
    await mia.getByRole("button", { name: "Create an account" }).click();
    await mia.getByLabel("Email").fill(email);
    await mia.getByRole("button", { name: "Review invitation" }).click();
    await mia.getByLabel("Name").fill("Mia");
    await mia.getByLabel("Password").fill("custom-page-person-password");
    await mia.getByRole("button", { name: "Create account and accept" }).click();
    await expect(mia.getByText("Invitation accepted")).toBeVisible();

    // The owner lets Mia view it, and the Managers team (who follows the role) too.
    await page.goto(`/p/${id}`);
    await hydrated(page);
    await page.getByRole("button", { name: "Change" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("radio", { name: /Custom/ }).check();
    const add = dialog.getByRole("combobox", { name: "Add a person or a team" });
    await add.fill("Mia");
    await dialog.getByRole("option", { name: /Mia/ }).click();
    await add.fill("Managers");
    await dialog.getByRole("option", { name: "Managers" }).click();
    await dialog.getByRole("combobox", { name: "Access for Mia" }).click();
    await page.getByRole("option", { name: "Can view" }).click();
    await dialog.getByRole("button", { name: "Save access" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("Who has access: Custom")).toBeVisible();

    // Reopened, the list is as saved.
    await page.getByRole("button", { name: "Change" }).click();
    await expect(dialog.getByRole("combobox", { name: "Access for Mia" })).toHaveText("Can view");
    await expect(dialog.getByText("Managers", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    // Mia opens it, and can't change it.
    await mia.goto(`/p/${id}`);
    await hydrated(mia);
    await expect(mia.getByRole("heading", { name: "Desk" })).toBeVisible();
    await expect(mia.getByText("Who has access: Custom")).toBeVisible();
    await expect(mia.getByRole("button", { name: "Add widget" })).toHaveCount(0);
    await mia.getByRole("button", { name: "Options for Desk" }).click();
    await expect(mia.getByRole("menuitem")).toHaveText([/Pin to sidebar|Unpin/]);
  } finally {
    await ctx.close();
  }
});
