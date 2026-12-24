import { expect, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { rpc, writer } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";

type Table = { id: string; fields: { id: string }[] };

test("a manager makes a table managers only: a member loses it, sees Hidden row, and an agent keeps it for managers", async ({ page, browser, baseURL }) => {
  // Salaries, and Payroll clients whose Payer links to a row of it.
  const salaries = await rpc<Table>(page, "tables/create", { name: "Salaries" });
  const secret = await rpc<{ id: string }>(page, "rows/create", { tableId: salaries.id, values: { [salaries.fields[0]!.id]: "Boss earns 9" } });
  const clients = await rpc<Table>(page, "tables/create", { name: "Payroll clients" });
  const payer = await rpc<{ id: string }>(page, "fields/create", { tableId: clients.id, name: "Payer", type: "reference", referencesTableId: salaries.id });
  await rpc(page, "rows/create", { tableId: clients.id, values: { [clients.fields[0]!.id]: "Acme", [payer.id]: secret.id } });
  const agent = await writer(page);

  // A member, who joins by invitation.
  const [scope] = await rpc<{ organizationId: string; workspaceId: string }[]>(page, "workspace/managed");
  const email = "member-of-salaries@example.test";
  const invited = await rpc<{ token: string }>(page, "workspace/invite", { ...scope, email, role: "member" });
  const ctx = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  try {
    const lea = await ctx.newPage();
    await lea.goto("/invitation#" + invited.token);
    await lea.getByRole("button", { name: "Create an account" }).click();
    await lea.getByLabel("Email").fill(email);
    await lea.getByRole("button", { name: "Review invitation" }).click();
    await lea.getByLabel("Name").fill("Lea");
    await lea.getByLabel("Password").fill("member-of-salaries-password");
    await lea.getByRole("button", { name: "Create account and accept" }).click();
    await expect(lea.getByText("Invitation accepted")).toBeVisible();

    // Sam turns it on: the confirmation names what uses it.
    await page.goto(`/settings/data/${salaries.id}`);
    await hydrated(page);
    const control = page.getByRole("switch", { name: "Managers only" });
    await expect(page.getByText("Only managers and the owner can open this table.")).toBeVisible();
    await control.click();
    const dialog = page.getByRole("dialog", { name: "Make “Salaries” managers only?" });
    await expect(dialog.getByText("These keep using it, and only managers can change them from now on:")).toBeVisible();
    await expect(dialog.getByRole("list").getByRole("link", { name: "Field Payer of Payroll clients" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Keep it open" })).toBeFocused();
    expect(await axeViolations(page, '[role="dialog"]')).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(control).toBeFocused();
    await expect(control).not.toBeChecked();

    // Lea has it open meanwhile, on one of its cells.
    await lea.goto(`/settings/data/${salaries.id}`);
    await hydrated(lea);
    await lea.getByRole("gridcell", { name: "Boss earns 9" }).click();

    await control.click();
    await dialog.getByRole("button", { name: "Make managers only" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Salaries is now managers only." })).toBeVisible();
    await expect(control).toBeChecked();
    await expect(control).toBeFocused();
    await expect(page.getByText("Managers only", { exact: true }).first()).toBeVisible();

    // It leaves her screen by itself, name, fields and rows.
    await expect(lea.getByText("This table doesn't exist or you can't open it.")).toBeVisible();
    await expect(lea.getByText("Boss earns 9")).toHaveCount(0);
    await expect(lea.getByRole("textbox", { name: "Table name" })).toHaveCount(0);

    // Lea finds nothing of it: not in Data, not in search, and its link says Hidden row.
    await lea.goto("/settings/data");
    await hydrated(lea);
    await expect(lea.getByRole("link", { name: /Payroll clients/ })).toBeVisible();
    await expect(lea.getByRole("link", { name: /Salaries/ })).toHaveCount(0);
    await lea.getByRole("button", { name: "Search workspace" }).click();
    await lea.getByRole("combobox").fill("Salaries");
    await expect(lea.getByText("No matches for “Salaries”.")).toBeVisible();
    await lea.keyboard.press("Escape");
    await lea.goto(`/settings/data/${clients.id}`);
    await hydrated(lea);
    await expect(lea.getByText("Hidden row")).toBeVisible();
    await expect(lea.getByText("Boss earns 9")).toHaveCount(0);
    await lea.goto(`/settings/data/${salaries.id}`);
    await expect(lea.getByText("This table doesn't exist or you can't open it.")).toBeVisible();
    await expect(lea.getByRole("link", { name: "Go to Data" })).toBeVisible();

    // Noor gives it to the agent by name; All tables leaves it out.
    await page.goto(`/settings/agents/${agent.id}`);
    await hydrated(page);
    await page.getByRole("checkbox", { name: /^Work on data/ }).check();
    await page.getByRole("radio", { name: "Only these tables" }).check();
    await expect(page.getByText("All tables leaves out tables only managers can open: add those by name.")).toBeVisible();
    const pick = page.getByRole("checkbox", { name: /Salaries/ });
    await expect(pick.locator("xpath=..")).toContainText("Managers only");
    await pick.check();
    await expect(page.getByText("This agent reads Salaries only while it works for a manager.")).toBeVisible();
    expect(await axeViolations(page, "fieldset")).toEqual([]);

    // Turning it off needs no confirmation.
    await page.goto(`/settings/data/${salaries.id}`);
    await hydrated(page);
    await control.click();
    await expect(page.getByRole("status").filter({ hasText: "Salaries is open to members again." })).toBeVisible();
    await expect(control).not.toBeChecked();
    await expect(control).toBeFocused();
    await lea.goto("/settings/data");
    await expect(lea.getByRole("link", { name: /Salaries/ })).toBeVisible();
  } finally {
    await ctx.close();
  }
});
