import { expect as baseExpect, test, type Page } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { openApp } from "./session.ts";
import { rpc } from "./fixtures.ts";

const expect = baseExpect.configure({ timeout: 15_000 });
test.describe.configure({ timeout: 120_000 });

// A 1×1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

async function shots(page: Page, name: string) {
  await page.screenshot({ path: test.info().outputPath(`${name}-light.png`), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: test.info().outputPath(`${name}-dark.png`), animations: "disabled" });
  await page.setViewportSize({ width: 360, height: 780 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  // The widgets move to their places on the phone's grid.
  await page.waitForTimeout(400);
  await page.screenshot({ path: test.info().outputPath(`${name}-phone-dark.png`), animations: "disabled", fullPage: true });
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: test.info().outputPath(`${name}-phone-light.png`), animations: "disabled", fullPage: true });
  await page.setViewportSize({ width: 1280, height: 1000 });
}

// Cleans up the table and workflow it makes.
test("grid and table widgets show a table's rows and follow every change live", async ({ page, context }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await openApp(page);

  // A table with a logo uploaded by hand, a page, and a workflow that adds a row.
  const table = await rpc<{ id: string; fields: { id: string }[] }>(page, "tables/create", { name: "Showcase" });
  const nameId = table.fields[0]!.id;
  const short = await rpc<{ id: string }>(page, "fields/create", { tableId: table.id, name: "Short description", type: "long-text" });
  await rpc(page, "fields/create", { tableId: table.id, name: "Logo", type: "attachment" });
  const first = await rpc<{ id: string }>(page, "rows/create", { tableId: table.id, values: { [nameId]: "Dispand", [short.id]: "Agents and workflows" } });
  await rpc(page, "rows/create", { tableId: table.id, values: { [nameId]: "Zeta" } });
  await page.goto(`/settings/data/${table.id}?row=${first.id}`);
  const detail = page.getByRole("dialog");
  await detail.getByLabel("Upload to Logo").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: PNG });
  await expect(detail.getByRole("img", { name: "logo.png" })).toBeVisible();

  const workflow = await rpc<{ id: string }>(page, "workflows/create", { name: "Add a showcase row" });
  await rpc(page, "workflows/update", {
    id: workflow.id,
    name: "Add a showcase row",
    def: {
      trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Add a row" } },
      steps: [
        {
          id: "n_add",
          key: "add",
          type: "data",
          name: "Add",
          action: "create-row",
          tableId: table.id,
          inputs: [{ fieldId: nameId, source: { type: "value", value: "Added by a workflow" } }],
        },
      ],
      edges: [{ from: "n_go", to: "n_add" }],
    },
  });
  const created = await rpc<{ id: string }>(page, "pages/create", { title: "Showcase page" });
  await page.goto(`/p/${created.id}`);

  // A Grid widget: the name and description, the logo as cover.
  await page.getByRole("button", { name: "Add widget" }).click();
  await page.getByRole("button", { name: "Grid", exact: true }).click();
  await page.getByRole("combobox", { name: "Table", exact: true }).selectOption({ label: "Showcase" });
  await page.getByRole("checkbox", { name: "Logo" }).uncheck();
  await page.getByRole("combobox", { name: "Cover" }).selectOption({ label: "Logo" });
  await page.getByRole("button", { name: "Add widget" }).click();
  const grid = page.getByRole("region", { name: "Showcase" }).first();
  await expect(grid.getByText("Dispand", { exact: true })).toBeVisible();
  await expect(grid.getByText("Agents and workflows")).toBeVisible();
  await expect(grid.getByRole("img", { name: "logo.png" })).toBeVisible();

  // A Table widget, sorted by name from its form, and the workflow's button.
  await page.getByRole("button", { name: "Add widget" }).click();
  await page.getByRole("button", { name: "Table", exact: true }).click();
  await page.getByRole("combobox", { name: "Table", exact: true }).selectOption({ label: "Showcase" });
  await page.getByRole("checkbox", { name: "Logo" }).uncheck();
  await page.getByRole("combobox", { name: "Sort by" }).selectOption({ label: "Name" });
  await page.getByRole("combobox", { name: "Direction" }).selectOption({ label: "Descending" });
  await page.getByRole("button", { name: "Add widget" }).click();
  await expect(page.getByRole("region", { name: "Showcase" })).toHaveCount(2);
  const list = page.getByRole("region", { name: "Showcase" }).nth(1);
  const names = () => list.getByRole("row").locator("td:first-child").allInnerTexts();
  await expect.poll(names).toEqual(["Zeta", "Dispand"]);
  // Header clicks sort for this viewer: ascending, descending, then the widget's own order.
  await list.getByRole("button", { name: "Name" }).click();
  await expect.poll(names).toEqual(["Dispand", "Zeta"]);
  await list.getByRole("button", { name: "Name" }).click();
  await expect.poll(names).toEqual(["Zeta", "Dispand"]);
  await page.getByRole("button", { name: "Add widget" }).click();
  await page.getByRole("button", { name: "Workflow: Add a showcase row" }).click();
  await expect(page.getByRole("region", { name: "Add a showcase row" })).toBeVisible();
  await shots(page, "table-widgets");

  // A name edited in Data in a second tab shows in both widgets, without a reload.
  const other = await context.newPage();
  await other.goto(`/settings/data/${table.id}`);
  const nameCell = other.locator(`td[data-field="Name"]`).first();
  await nameCell.click();
  await other.keyboard.press("Enter");
  await other.getByRole("textbox", { name: "Name", exact: true }).fill("Dispand 2");
  await other.keyboard.press("Enter");
  await expect(grid.getByText("Dispand 2", { exact: true })).toBeVisible();
  await expect(list.getByText("Dispand 2", { exact: true })).toBeVisible();
  await other.close();

  // The workflow's new row appears as a card and a table row.
  await page.getByRole("region", { name: "Add a showcase row" }).getByRole("button", { name: "Add a row" }).click();
  await expect(grid.getByText("Added by a workflow")).toBeVisible();
  await expect(list.getByText("Added by a workflow")).toBeVisible();

  // A table row opens its detail in Data.
  await list.getByRole("cell", { name: "Dispand 2" }).click();
  await expect(page).toHaveURL(new RegExp(`/settings/data/${table.id}\\?row=${first.id}`));
  await expect(page.getByRole("dialog").getByRole("heading", { name: "Dispand 2" })).toBeVisible();

  // Once no workflow uses the table, deleting it deletes its widgets.
  await rpc(page, "workflows/delete", { id: workflow.id });
  await rpc(page, "tables/delete", { id: table.id });
  await page.goto(`/p/${created.id}`);
  await expect(page.getByText("Nothing here yet")).toBeVisible();
  await rpc(page, "pages/delete", { id: created.id });
});

test("a number widget totals the rows its filters keep, exactly, and follows them", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await openApp(page);
  const table = await rpc<{ id: string; fields: { id: string }[] }>(page, "tables/create", { name: "Receivables" });
  const nameId = table.fields[0]!.id;
  const amount = await rpc<{ id: string }>(page, "fields/create", { tableId: table.id, name: "Amount", type: "number" });
  const add = (name: string, value: number) => rpc(page, "rows/create", { tableId: table.id, values: { [nameId]: name, [amount.id]: value } });
  await add("Open 1", 1540.1);
  await add("Open 2", 0.2);
  await add("Paid 1", 99);
  const created = await rpc<{ id: string }>(page, "pages/create", { title: "Figures" });
  await page.goto(`/p/${created.id}`);

  // With the keyboard: the sheet, the table, a filter, the measure and its field.
  const open = page.getByRole("button", { name: "Add widget" });
  await open.click();
  const number = page.getByRole("button", { name: "Number", exact: true });
  await expect(number).toBeEnabled();
  await number.press("Enter");
  await page.getByRole("combobox", { name: "Table", exact: true }).selectOption({ label: "Receivables" });
  await page.getByRole("button", { name: "Add filter" }).press("Enter");
  await page.getByRole("textbox", { name: "Filter value" }).fill("Open");
  await page.getByRole("combobox", { name: "Measure" }).selectOption({ label: "Sum" });
  await page.getByRole("combobox", { name: "Field", exact: true }).selectOption({ label: "Amount" });
  expect(await axeViolations(page)).toEqual([]);
  await shots(page, "number-form");
  await page.getByRole("button", { name: "Add widget" }).press("Enter");
  const sum = page.getByRole("region", { name: "Sum of Amount" });
  await expect(sum.getByText("1,540.3", { exact: true })).toBeVisible();
  await expect(sum.getByText("of 2 rows")).toBeVisible();

  // Its other states beside it: no row kept, a figure too long for its box, a deleted field.
  const widget = (title: string, config: object) => rpc(page, "widgets/create", { pageId: created.id, type: "number", tableId: table.id, title, config });
  const measure = { op: "average", fieldId: amount.id };
  await widget("Nothing matches", { filters: [{ fieldId: nameId, op: "is", value: "Nobody" }], measure });
  await add("Long", 987654321098765.4);
  await widget("Long figure", { filters: [{ fieldId: nameId, op: "is", value: "Long" }], measure });
  const old = await rpc<{ id: string }>(page, "fields/create", { tableId: table.id, name: "Old", type: "number" });
  await widget("Deleted field", { filters: [], measure: { op: "sum", fieldId: old.id } });
  await rpc(page, "fields/delete", { id: old.id });
  await page.reload();
  await expect(page.getByText("No rows match these filters.")).toBeVisible();
  await expect(page.getByText("The field this widget totals was deleted.")).toBeVisible();
  const long = page.getByRole("region", { name: "Long figure" }).getByText("987,654,321,098,765.4");
  await expect(long).toBeVisible();
  expect(await axeViolations(page)).toEqual([]);
  await shots(page, "number-widgets");
  // On a phone too, a long figure stays in its box, on one line.
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => long.evaluate((el) => el.scrollWidth <= el.clientWidth && el.clientHeight < 60)).toBe(true);
  }
  await page.setViewportSize({ width: 1280, height: 1000 });

  // A row added elsewhere reaches the figure by itself.
  await add("Open 3", 10);
  await expect(sum.getByText("1,550.3", { exact: true })).toBeVisible({ timeout: 20_000 });

  // Edit mode: its settings, with the table fixed.
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Settings of Sum of Amount" }).press("Enter");
  await expect(page.getByRole("combobox", { name: "Table", exact: true })).toBeDisabled();
  await expect(page.getByRole("textbox", { name: "Filter value" })).toHaveValue("Open");
  await shots(page, "number-settings");
  await page.getByRole("combobox", { name: "Measure" }).selectOption({ label: "Number of rows" });
  await page.getByRole("button", { name: "Save" }).click();
  const count = page.getByRole("region", { name: "Sum of Amount" });
  await expect(count.getByText("3", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();

  // Open in Data shows the same rows, by the address.
  await count.getByRole("link", { name: "Open in Data" }).click();
  await expect(page.getByRole("button", { name: "Filter (1)" })).toBeVisible();
  await expect(page.getByText("3 of 5 rows", { exact: true })).toBeVisible();
  await rpc(page, "tables/delete", { id: table.id });
  await rpc(page, "pages/delete", { id: created.id });
});

test("a chart widget draws a table's rows by group, as bars, a line or a table, and follows them", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await openApp(page);
  const table = await rpc<{ id: string; fields: { id: string }[] }>(page, "tables/create", { name: "Sales" });
  const field = (name: string, type: string, more: object = {}) => rpc<{ id: string }>(page, "fields/create", { tableId: table.id, name, type, ...more });
  const amount = await field("Amount", "number");
  const due = await field("Due", "date");
  const choices = ["Draft", "Sent", "Waiting for the client's own approval", "Paid"].map((label, i) => ({ id: `c_${i}`, label }));
  const status = await field("Status", "single-select", { choices });
  const add = (value: number, month: number, choice?: number) =>
    rpc(page, "rows/create", {
      tableId: table.id,
      values: { [amount.id]: value, [due.id]: `2026-${String(month).padStart(2, "0")}-15`, ...(choice !== undefined && { [status.id]: `c_${choice}` }) },
    });
  for (const [i, value] of [900, 1250.5, 400, 2100, 3000, 1800, 2600, 4200].entries()) await add(value, i + 1 + (i > 4 ? 3 : 0), i % 4);
  await add(320, 2);
  const created = await rpc<{ id: string }>(page, "pages/create", { title: "Charts" });
  await page.goto(`/p/${created.id}`);

  await page.getByRole("button", { name: "Add widget" }).click();
  const chart = page.getByRole("button", { name: "Chart", exact: true });
  await expect(chart).toBeEnabled();
  await chart.press("Enter");
  await page.getByRole("combobox", { name: "Table", exact: true }).selectOption({ label: "Sales" });
  await page.getByRole("combobox", { name: "Measure" }).selectOption({ label: "Sum" });
  await page.getByRole("combobox", { name: "Field", exact: true }).selectOption({ label: "Amount" });
  await page.getByRole("combobox", { name: "Group by" }).selectOption({ label: "Status" });
  await expect(page.getByRole("radio", { name: "Line" })).toBeDisabled();
  expect(await axeViolations(page)).toEqual([]);
  await shots(page, "chart-form");
  await page.getByRole("button", { name: "Add widget" }).press("Enter");
  const bars = page.getByRole("region", { name: "Amount by Status" });
  const plot = bars.getByRole("slider", { name: /^Bar chart: Sum of Amount by Status\. 5 groups\. Largest: Paid, 6,300\./ });
  await expect(plot).toBeVisible();

  const widget = (title: string, config: object) => rpc(page, "widgets/create", { pageId: created.id, type: "chart", tableId: table.id, title, config });
  const sum = { filters: [], measure: { op: "sum", fieldId: amount.id } };
  await widget("By month", { ...sum, groupBy: { fieldId: due.id, step: "month" }, showAs: "line" });
  await widget("By day", { ...sum, groupBy: { fieldId: due.id, step: "day" }, showAs: "bars" });
  await page.reload();
  await expect(page.getByRole("slider")).toHaveCount(3);
  expect(await axeViolations(page)).toEqual([]);
  await shots(page, "chart-widgets");

  // With the keyboard: from bar to bar, then the same figures as a table.
  await plot.press("Home");
  await expect(bars.getByText("Draft: 3,900", { exact: true }).last()).toBeVisible();
  await shots(page, "chart-focus");
  await plot.press("ArrowRight");
  await expect(plot).toHaveAttribute("aria-valuetext", "Sent: 3,050.5");
  // On a phone the bars lie down.
  await page.setViewportSize({ width: 360, height: 780 });
  await expect(plot).toBeVisible();
  await expect.poll(() => bars.locator("[data-slot=chart-label]").evaluateAll((all) => new Set(all.map((el) => (el as HTMLElement).style.left)).size)).toBe(1);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await bars.getByRole("switch", { name: "Show as table" }).press("Space");
  await expect(bars.getByRole("row", { name: "(empty) 320" })).toBeVisible();
  expect(await axeViolations(page)).toEqual([]);
  await shots(page, "chart-table");
  await page.reload();
  await expect(bars.getByRole("table")).toBeVisible();

  // A row added elsewhere reaches it by itself.
  await add(1000, 12, 0);
  await expect(bars.getByRole("row", { name: "Draft 4,900" })).toBeVisible({ timeout: 20_000 });
  await rpc(page, "tables/delete", { id: table.id });
  await rpc(page, "pages/delete", { id: created.id });
});
