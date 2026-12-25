import { expect, type Page, test } from "@playwright/test";
import { startFakeModel, type FakeModel } from "@dispand/fakes/model";
import { axeViolations } from "./axe.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

let model: FakeModel | undefined;
test.afterAll(async () => {
  await model?.close();
});

/** The tab on a desktop and a phone, light and dark, for the pull request. */
async function shots(page: Page, name: string) {
  for (const [width, height, size] of [
    [1440, 900, "desktop"],
    [360, 780, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.screenshot({ path: test.info().outputPath(`${name}-${size}-${scheme}.png`), animations: "disabled", fullPage: true });
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 720 });
}

// Its own table and agent, deleted at the end: the main project's other specs share the workspace.
test("a table's Triggers tab lists every agent's triggers on it, and New trigger opens the form on this table", async ({ page }) => {
  model = await startFakeModel("table-triggers-model");
  await openApp(page);
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    type: "cloud",
    name: "Table triggers model",
    kind: "openai-compatible",
    baseUrl: model.baseUrl,
    model: "table-triggers-model",
    systemPrompt: "",
  });
  const table = await rpc<{ id: string }>(page, "tables/create", { name: "Orders to check" });
  const agent = await rpc<{ id: string }>(page, "agents/create", {
    name: "Order clerk",
    harnessId: harness.id,
    systemPrompt: "",
    bundles: ["data"],
    dataTables: [table.id],
  });
  try {
    await page.goto(`/settings/data/${table.id}`);
    await hydrated(page);
    await page.getByRole("tab", { name: "Triggers (0)" }).click();
    await expect(page).toHaveURL(/tab=triggers/);
    // Its changes aren't events yet: the tab says so and opens Events and parent.
    await expect(page.getByText("Changes to this table aren't events yet")).toBeVisible();
    await shots(page, "table-triggers-not-events");
    await page.getByRole("button", { name: "Events and parent" }).click();
    await page.getByLabel("Changes to its rows are events").check();
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("No trigger on this table")).toBeVisible();
    await shots(page, "table-triggers-empty");

    await page.getByRole("button", { name: "New trigger" }).click();
    // Stem, which reads every table, is offered too.
    await page.getByRole("combobox", { name: "Agent" }).selectOption({ label: "Order clerk" });
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("radio", { name: "Table change" })).toHaveAttribute("aria-checked", "true");
    await page.getByLabel("Name", { exact: true }).fill("Check new orders");
    await page.getByLabel("Instructions").fill("Check the order.");
    await page.getByRole("button", { name: "Create trigger" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();

    // A few more, of the same agent, so the list is long on a phone.
    for (const name of ["Flag big orders", "Thank the customer", "Archive refunds"])
      await rpc(page, "triggers/create", {
        agentId: agent.id,
        name,
        instructions: "Do it.",
        enabled: false,
        config: { kind: "primitive", tableId: table.id, operations: ["created", "deleted"] },
      });
    await page.reload();
    await hydrated(page);
    await expect(page.getByRole("tab", { name: "Triggers (4)" })).toHaveAttribute("aria-selected", "true");
    const line = page.getByRole("listitem").filter({ has: page.getByRole("button", { name: "Check new orders" }) });
    await expect(line).toContainText("Order clerk · On");
    await expect(line).toContainText("Starts a Job when a row of Orders to check is changed.");
    await expect(page.getByRole("listitem").filter({ hasText: "Archive refunds" })).toContainText("Off");
    expect(await axeViolations(page)).toEqual([]);
    await shots(page, "table-triggers-list");

    // Keyboard: the line's button opens its trigger.
    await page.getByRole("button", { name: "Check new orders" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Edit trigger" })).toBeVisible();
  } finally {
    await rpc(page, "agents/delete", { id: agent.id });
    await rpc(page, "tables/delete", { id: table.id });
  }
});
