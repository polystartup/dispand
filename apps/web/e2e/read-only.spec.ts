import { expect, test } from "@playwright/test";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { accountMenu } from "./session.ts";

// The main project shares the owner its setup created, whom the page is signed in as.
test("a Read-only person invited by the owner opens on Data, reads a table and has no way to change it", async ({ page, browser, baseURL }) => {
  const headers = { "x-csrf-token": "orpc" };
  const managed = await page.request.post("/api/rpc/workspace/managed", { headers, data: {} });
  const [scope] = (await managed.json()).json;
  const email = "reader@example.test";
  const created = await page.request.post("/api/rpc/tables/create", {
    headers,
    data: { json: { name: "Clients" } },
  });
  expect(created.ok()).toBe(true);
  const table = (await created.json()).json as { id: string; fields: { id: string }[] };
  await rpc(page, "rows/create", { tableId: table.id, values: { [table.fields[0]!.id]: "Northwind" } });
  const invited = await page.request.post("/api/rpc/workspace/invite", { headers, data: { json: { ...scope, email, role: "reader" } } });
  expect(invited.ok()).toBe(true);
  const token = (await invited.json()).json.token as string;

  const ctx = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  try {
    const reader = await ctx.newPage();
    await reader.goto("/invitation#" + token);
    await reader.getByRole("button", { name: "Create an account" }).click();
    await reader.getByLabel("Email").fill(email);
    await reader.getByRole("button", { name: "Review invitation" }).click();
    await expect(reader.getByText("You’re invited as Read-only: you can read Data and Pages.")).toBeVisible();
    await reader.getByLabel("Name").fill("Robin");
    await reader.getByLabel("Password").fill("read-only-person-password");
    await reader.getByRole("button", { name: "Create account and accept" }).click();
    await expect(reader.getByText("Invitation accepted")).toBeVisible();

    // Signed in, they land on Data, and the sidebar holds Data and Pages only.
    await reader.goto("/");
    await hydrated(reader);
    await expect(reader).toHaveURL(/\/settings\/data/);
    await expect(reader.getByRole("heading", { name: "Data" })).toBeVisible();
    await expect(reader.getByText("You have read-only access. Ask a manager if you need to change something.")).toBeVisible();
    const nav = reader.getByRole("navigation", { name: "Main" }).first();
    await expect(nav.getByRole("link")).toHaveText(["Data", "Pages"]);
    await expect(reader.getByRole("link", { name: /Inbox/ })).toHaveCount(0);
    await expect(reader.getByRole("button", { name: "New table" })).toHaveCount(0);

    await reader.getByRole("link", { name: /Clients/ }).click();
    await expect(reader.getByRole("heading", { name: "Clients" })).toBeVisible();
    await expect(reader.getByText("Read-only", { exact: true })).toBeVisible();
    await expect(reader.getByRole("button", { name: /New row/ })).toHaveCount(0);
    await expect(reader.getByRole("textbox", { name: "Table name" })).toHaveCount(0);
    await expect(reader.getByRole("button", { name: "Table menu" })).toHaveCount(0);

    await reader.getByRole("link", { name: "Pages" }).first().click();
    await expect(reader.getByText("A manager or member can create one.")).toBeVisible();
    await expect(reader.getByRole("button", { name: /Ask an agent|New page/ })).toHaveCount(0);

    // Anything else is a state with the way back, never a crash.
    await reader.goto("/settings/agents");
    await expect(reader.getByText("Read-only access opens Data and Pages only.")).toBeVisible();
    await reader.getByRole("link", { name: "Go to Data" }).click();
    await expect(reader).toHaveURL(/\/settings\/data/);

    // Your profile opens, with what applies to them: their password and two-factor sign-in, nothing to say they know or to hear about.
    await (await accountMenu(reader)).getByRole("menuitem", { name: "Your profile" }).click();
    await expect(reader).toHaveURL(/\/profile$/);
    await expect(reader.getByRole("region", { name: "Two-factor sign-in" })).toBeVisible();
    await expect(reader.getByRole("button", { name: "Change password" })).toBeVisible();
    await expect(reader.getByRole("textbox", { name: "Profile description" })).toHaveCount(0);
    await expect(reader.getByRole("heading", { name: "Notifications" })).toHaveCount(0);

    // The owner makes them a member from their row in People: the open page stays, says so on the next navigation, and Reload shows the new role.
    await page.goto("/settings/people");
    await hydrated(page);
    await page.getByRole("combobox", { name: "Role for Robin" }).selectOption("member");
    await page.getByRole("button", { name: "Change role for Robin" }).click();
    await expect(page.getByText("Robin is now Workspace member.")).toBeVisible();
    await reader.getByRole("link", { name: "Pages" }).first().click();
    await expect(reader.getByRole("status").filter({ hasText: /Your role in .+ changed\. Reload to see what you can do now\./ })).toBeVisible();
    await expect(reader.getByRole("link", { name: /Inbox/ })).toHaveCount(0);
    await reader.getByRole("button", { name: "Reload" }).click();
    await hydrated(reader);
    await expect(reader.getByRole("link", { name: /Inbox/ })).toBeVisible();

    // Made Read-only again with a row open: the refused edit says it was lost, and Reload works over the open panel.
    await reader.goto(`/settings/data/${table.id}`);
    await hydrated(reader);
    await reader.getByRole("button", { name: "Open row" }).click();
    const name = reader.getByRole("dialog").getByRole("textbox").first();
    await expect(name).toHaveValue("Northwind");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("combobox", { name: "Role for Robin" }).selectOption("reader");
    await page.getByRole("button", { name: "Change role for Robin" }).click();
    const confirm = page.getByRole("dialog", { name: "Make Robin Read-only?" });
    // On a phone, its buttons stay inside it.
    const edge = (await confirm.boundingBox())!;
    for (const button of await confirm.getByRole("button").all()) expect((await button.boundingBox())!.x).toBeGreaterThanOrEqual(edge.x);
    await confirm.getByRole("button", { name: "Make Read-only" }).click();
    await expect(page.getByText("Robin is now Read-only.")).toBeVisible();
    await name.fill("Southwind");
    await name.blur();
    const lost = reader.getByText(/Your role in .+ changed to Read-only\. Your last change was not saved\./);
    await expect(lost).toBeVisible();
    // A panel opened after the notice doesn't cover it either.
    await reader.keyboard.press("Escape");
    await reader.getByRole("button", { name: "Open row" }).click();
    await expect(name).toHaveValue("Northwind");
    // Hidden from the accessibility tree while the panel is open, as everything behind it.
    await reader.getByRole("button", { name: "Reload", includeHidden: true }).click();
    await hydrated(reader);
    await expect(lost).toBeHidden();
    await expect(reader.getByText("Read-only", { exact: true })).toBeVisible();
  } finally {
    await ctx.close();
  }
});
