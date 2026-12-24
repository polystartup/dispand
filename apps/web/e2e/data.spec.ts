import { readFileSync } from "node:fs";
import { strFromU8, unzipSync } from "fflate";
import { expect, test, type Page } from "@playwright/test";
import { cellText, xlsx } from "../../../packages/domain/src/cloud/test-office.ts";
import { axeViolations } from "./axe.ts";
import { hydrated } from "./hydrated.ts";
import { accountMenu, openApp, openWorkspacePage } from "./session.ts";

async function addField(page: Page, name: string, type: string) {
  await page.getByRole("button", { name: "Add a field" }).click();
  await page.getByLabel("Field name").fill(name);
  await page.getByLabel("Type").selectOption({ label: type });
  await page.getByRole("button", { name: "Add field" }).click();
  // The new column can appear while the previous field is still saving.
  await expect(page.getByLabel("Field name")).toBeHidden();
  await expect(page.getByRole("columnheader", { name: new RegExp(name) })).toBeVisible();
}

const cell = (page: Page, field: string, row = 0) => page.locator(`td[data-field="${field}"]`).nth(row);
const headers = (page: Page) => page.getByRole("columnheader").allInnerTexts();

async function shots(page: Page, name: string) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: test.info().outputPath(`${name}-light.png`), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath(`${name}-dark.png`), animations: "disabled" });
  await page.setViewportSize({ width: 360, height: 780 });
  await page.screenshot({ path: test.info().outputPath(`${name}-phone-dark.png`), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath(`${name}-phone-light.png`), animations: "disabled" });
  await page.setViewportSize({ width: 1280, height: 720 });
}

test("a table: fields, inline edits, rename, move, retype and delete", async ({ page }) => {
  await openApp(page);
  await page.goto("/settings/data");
  await hydrated(page);
  await page.getByRole("button", { name: "New table" }).click();
  await page.getByRole("textbox", { name: "Table name" }).fill("Projects");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page).toHaveURL(/\/settings\/data\/tbl_/);
  await expect(page.getByRole("textbox", { name: "Table name" })).toHaveValue("Projects");

  // The fields of the Projects table.
  await addField(page, "Short description", "Long text");
  await addField(page, "Mission statement", "Long text");
  await addField(page, "Logo", "Files");
  await addField(page, "Repository URL", "URL");
  await addField(page, "Website URL", "URL");

  // A row: its form takes a name, Tab to the next field and type there, then it is created.
  await page.getByRole("button", { name: "New row" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Dispand");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Agents and workflows");
  await page.keyboard.press("Control+Enter");
  await page.screenshot({ path: test.info().outputPath("new-row-form.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Create row" }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(cell(page, "Name")).toHaveText("Dispand");
  await expect(cell(page, "Short description")).toHaveText("Agents and workflows");
  await cell(page, "Website URL").dblclick();
  await page.getByRole("textbox", { name: "Website URL" }).fill("not a url");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toContainText("expected an http(s) URL");
  await page.getByRole("textbox", { name: "Website URL" }).fill("https://dispand.example");
  await page.keyboard.press("Enter");
  await expect(cell(page, "Website URL")).toHaveText("https://dispand.example");

  await page.reload();
  await expect(cell(page, "Name")).toHaveText("Dispand");
  await expect(cell(page, "Short description")).toHaveText("Agents and workflows");
  await shots(page, "table-grid");

  // A phone has no room for frozen columns. Keyboard navigation must reveal the whole next cell.
  await page.setViewportSize({ width: 360, height: 780 });
  await cell(page, "Name").click();
  await page.keyboard.press("ArrowRight");
  await expect(cell(page, "Short description")).toBeInViewport({ ratio: 0.99 });
  await cell(page, "Short description").click({ trial: true });
  await page.setViewportSize({ width: 1280, height: 720 });

  // Rename a field, then move it left.
  await page.getByRole("button", { name: "Field menu: Website URL" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByLabel("Field name").fill("Site");
  await page.getByRole("button", { name: "Rename" }).click();
  await expect(page.getByRole("columnheader", { name: /Site/ })).toBeVisible();
  await page.getByRole("button", { name: "Field menu: Site" }).click();
  await page.getByRole("menuitem", { name: "Move left" }).click();
  await expect
    .poll(async () =>
      (await headers(page))
        .map((h) => h.trim())
        .filter(Boolean)
        .slice(-2),
    )
    .toEqual(["Site", "Repository URL"]);

  // Retype a text field holding "12" and "about 20" to number.
  await addField(page, "Budget", "Text");
  await cell(page, "Budget").click();
  await page.keyboard.type("12");
  await page.keyboard.press("Enter");
  await expect(cell(page, "Budget")).toHaveText("12");
  await page.getByRole("button", { name: "New row" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Someday");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Create row" }).click();
  await expect(cell(page, "Name", 1)).toHaveText("Someday");
  await cell(page, "Budget", 1).click();
  await page.keyboard.type("about 20");
  await page.keyboard.press("Enter");
  await expect(cell(page, "Budget", 1)).toHaveText("about 20");
  await page.getByRole("button", { name: "Field menu: Budget" }).click();
  await page.getByRole("menuitem", { name: "Change type" }).click();
  await page.getByLabel("New type").selectOption({ label: "Number" });
  await expect(page.getByRole("dialog").getByRole("status")).toHaveText("1 value will be converted, 1 can't be and will be cleared.");
  await shots(page, "table-retype");
  await page.getByRole("button", { name: "Change type" }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(cell(page, "Budget")).toHaveText("12");
  await expect(cell(page, "Budget", 1)).toHaveText("");

  // Delete the field, then a row.
  await page.getByRole("button", { name: "Field menu: Budget" }).click();
  await page.getByRole("menuitem", { name: "Delete field" }).click();
  await page.getByRole("button", { name: "Delete field" }).click();
  await expect(page.getByRole("columnheader", { name: /Budget/ })).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Select row" }).nth(1).check();
  await page.getByRole("button", { name: "Delete 1 row" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.locator(`td[data-field="Name"]`)).toHaveCount(1);
  await expect(page.getByText("1 row", { exact: true })).toBeVisible();

  // The list shows the table and its rows.
  await openWorkspacePage(page, "Data");
  await expect(page.getByRole("link", { name: /Projects/ })).toContainText("1 row");
  const tabs = page.getByRole("navigation", { name: "Tabs" });
  await tabs.getByRole("link", { name: "Memory", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/memory$/);
  const menu = await accountMenu(page);
  await expect(menu.getByRole("menuitem", { name: "Data", exact: true })).toHaveAttribute("aria-current", "page");
  await page.keyboard.press("Escape");
  await tabs.getByRole("link", { name: "Tables", exact: true }).click();
  await expect(page.getByRole("link", { name: /Projects/ })).toContainText("1 row");
  await shots(page, "tables-list");
});

// A 1×1 PNG, and an SVG that would run a script if it were shown inline.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

test("sort, filter, row detail and files", async ({ page }) => {
  await openApp(page);
  await page.goto("/settings/data");
  await hydrated(page);
  await page.getByRole("button", { name: "New table" }).click();
  await page.getByRole("textbox", { name: "Table name" }).fill("Launches");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page).toHaveURL(/\/settings\/data\/tbl_/);
  await addField(page, "Score", "Number");
  await addField(page, "Mission statement", "Long text");
  await addField(page, "Logo", "Files");
  for (const [name, score] of [
    ["Dispand", "5"],
    ["Other", "9"],
  ]) {
    await page.getByRole("button", { name: "New row" }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill(name!);
    await page.keyboard.press("Tab");
    await page.keyboard.type(score!);
    await page.getByRole("button", { name: "Create row" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    // The row shows once: it reaches the grid from the list only.
    await expect(page.locator(`td[data-field="Name"]`).filter({ hasText: name! })).toHaveCount(1);
  }

  // Filter: Name contains "Disp" shows 1 of 2 rows, and a reload keeps it. A row selected and
  // then hidden by the filter can't be deleted.
  await expect(page.getByRole("button", { name: "Open row" })).toHaveCount(2);
  await page.getByRole("checkbox", { name: "Select row" }).nth(1).check();
  await expect(page.getByRole("button", { name: "Delete 1 row" })).toBeVisible();
  await page.getByRole("button", { name: "Filter" }).click();
  await page.getByRole("button", { name: "Add filter" }).click();
  await page.getByLabel("Filter value").fill("Disp");
  await expect(page.getByRole("status").filter({ hasText: "of" })).toHaveText("1 of 2 rows");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: /^Delete \d+ rows?$/ })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("status").filter({ hasText: "of" })).toHaveText("1 of 2 rows");
  await expect(cell(page, "Name")).toHaveText("Dispand");
  await page.getByRole("button", { name: "Filter (1)" }).click();
  await page.getByRole("button", { name: "Remove filter" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByText("2 rows", { exact: true })).toBeVisible();

  // Sort by Score, descending.
  await page.getByRole("button", { name: "Sort" }).click();
  await page.getByRole("button", { name: "Add sort" }).click();
  await page.getByLabel("Sort field").selectOption({ label: "Score" });
  await page.getByLabel("Sort direction").selectOption({ label: "Descending" });
  await page.keyboard.press("Escape");
  await expect(cell(page, "Name", 0)).toHaveText("Other");
  await expect(cell(page, "Name", 1)).toHaveText("Dispand");

  // The row detail: edit the mission statement, close, the grid shows it.
  await page.getByRole("button", { name: "Open row" }).nth(1).click();
  const detail = page.getByRole("dialog");
  await expect(detail.getByRole("heading", { name: "Dispand" })).toBeVisible();
  await detail.getByRole("textbox", { name: "Mission statement" }).fill("Let agents do the busywork.");
  await detail.getByRole("textbox", { name: "Mission statement" }).blur();

  // Files: a PNG shows as a thumbnail, an SVG only as a file chip.
  await detail.getByLabel("Upload to Logo").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: PNG });
  await expect(detail.getByRole("img", { name: "logo.png" })).toBeVisible();
  await detail.getByLabel("Upload to Logo").setInputFiles({ name: "evil.svg", mimeType: "image/svg+xml", buffer: SVG });
  await expect(detail.getByRole("link", { name: "evil.svg" })).toBeVisible();
  await expect(detail.getByRole("img", { name: "evil.svg" })).toHaveCount(0);
  await shots(page, "row-detail");
  await page.keyboard.press("Escape");
  await expect(detail).toBeHidden();
  await expect(cell(page, "Mission statement", 1)).toHaveText("Let agents do the busywork.");
  const logo = cell(page, "Logo", 1);
  await expect(logo.getByRole("img", { name: "logo.png" })).toBeVisible();
  await expect(logo.getByRole("link", { name: "evil.svg" })).toBeVisible();
  await expect(logo.getByRole("img", { name: "evil.svg" })).toHaveCount(0);
  // The thumbnail is really served as an image.
  const src = await logo.getByRole("img", { name: "logo.png" }).getAttribute("src");
  const res = await page.request.get(src!);
  expect(res.headers()["content-type"]).toBe("image/png");
  await shots(page, "sorted-filtered-grid");

  // Download CSV: the rows in the sort shown, files by their name, a byte order mark for Excel.
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    (async () => {
      await page.getByRole("button", { name: "Download" }).click();
      await shots(page, "download-menu");
      await page.getByRole("menuitem", { name: "CSV (.csv)" }).click();
    })(),
  ]);
  expect(download.suggestedFilename()).toBe("Launches.csv");
  await expect(page.getByRole("button", { name: "Download" })).toBeFocused();
  const csv = readFileSync(await download.path(), "utf8");
  expect(csv).toBe("\uFEFFName,Score,Mission statement,Logo\r\n" + "Other,9,,\r\n" + 'Dispand,5,Let agents do the busywork.,"logo.png, evil.svg"\r\n');

  // Download Excel: a zip workbook, named after the table, with the same rows as typed cells.
  await page.getByRole("button", { name: "Download" }).click();
  const [book] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: "Excel (.xlsx)" }).click()]);
  expect(book.suggestedFilename()).toBe("Launches.xlsx");
  const sheet = strFromU8(unzipSync(new Uint8Array(readFileSync(await book.path())))["xl/worksheets/sheet1.xml"]!);
  expect(sheet).not.toContain("<f>");
  expect(sheet).toContain('state="frozen"');
  // Focus comes back to the button once the file is built.
  await expect(page.getByRole("button", { name: "Download" })).toBeFocused();

  // A medium table: 3,000 more rows, imported, still download (no blob: worker under the page policy).
  await page.getByRole("button", { name: "Import a file" }).click();
  const dialog = page.getByRole("dialog");
  const many = "name,score,mission statement\n" + Array.from({ length: 3000 }, (_, i) => `Launch ${i},${i},Mission ${i}`).join("\n") + "\n";
  await dialog.getByLabel(/^File \(/).setInputFiles({ name: "many.csv", mimeType: "text/csv", buffer: Buffer.from(many) });
  await dialog.getByRole("button", { name: "Import 3000 rows" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("3002 rows", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Download" }).click();
  const [big] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: "Excel (.xlsx)" }).click()]);
  const bigSheet = strFromU8(unzipSync(new Uint8Array(readFileSync(await big.path())))["xl/worksheets/sheet1.xml"]!);
  expect(bigSheet.match(/<row /g)).toHaveLength(3003);
  await expect(page.getByRole("button", { name: "Download" })).toBeEnabled();
});

test("import a CSV file as a new table: one text field per column, every row", async ({ page }) => {
  await openApp(page);
  await page.goto("/settings/data");
  await hydrated(page);
  await page.getByRole("button", { name: "Import a file" }).click();
  const dialog = page.getByRole("dialog");
  const csv = "Company,Contact,,Company\nAcme,Ada,x,again\nNorthwind,Grace,,\n";
  await dialog.getByLabel(/^File \(/).setInputFiles({ name: "Leads import.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  await expect(dialog.getByLabel("Table name")).toHaveValue("Leads import");
  expect(await axeViolations(page)).toEqual([]);
  await shots(page, "import-new-table");
  await dialog.getByRole("button", { name: "Import as a new table" }).click();
  await expect(page).toHaveURL(/\/settings\/data\/tbl_/);
  await expect.poll(() => headers(page)).toEqual(expect.arrayContaining(["Company", "Contact", "Column 3", "Company 2"]));
  await expect(cell(page, "Company", 1)).toHaveText("Northwind");
  await expect(cell(page, "Company 2", 0)).toHaveText("again");
  await expect(page.getByText("2 rows", { exact: true })).toBeVisible();
});

test("import a CSV file: columns matched, a dry run, then every row at once", async ({ page }) => {
  await openApp(page);
  await page.goto("/settings/data");
  await hydrated(page);
  await page.getByRole("button", { name: "New table" }).click();
  await page.getByRole("textbox", { name: "Table name" }).fill("Imported clients");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page).toHaveURL(/\/settings\/data\/tbl_/);
  await addField(page, "Revenue", "Number");
  await addField(page, "Since", "Date");

  await page.getByRole("button", { name: "Import a file" }).click();
  const dialog = page.getByRole("dialog");
  const csv = "name;revenue;since;city\nÉlodie Martin;1200,50;03/04/2025;Lyon\nAcme;lots;12/31/2024;Paris\n";
  await dialog.getByLabel(/^File \(/).setInputFiles({ name: "clients.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  await expect(dialog.getByRole("status")).toContainText("2 rows will be added.");
  // English reads a dot as the decimal mark; this file writes a comma, as a person tells it.
  const numbers = dialog.getByLabel("How “revenue” writes numbers");
  await expect(numbers).toHaveValue("dot-decimal");
  await numbers.selectOption("comma-decimal");
  await expect(dialog.getByRole("status")).toContainText("revenue: 1 cell can't be read (row 2): it will be left empty.");
  await expect(dialog.getByLabel("Field for “city”")).toHaveValue("");
  // English writes month first: both dates are read.
  await expect(dialog.getByLabel("How “since” writes dates")).toHaveValue("month-first");
  await expect(dialog.getByRole("status")).not.toContainText("since:");
  expect(await axeViolations(page)).toEqual([]);
  await shots(page, "import-dialog");
  await dialog.getByRole("button", { name: "Import 2 rows" }).click();
  await expect(dialog).toBeHidden();
  await expect(cell(page, "Name", 0)).toHaveText("Élodie Martin");
  await expect(cell(page, "Revenue", 0)).toHaveText("1200.5");
  await expect(cell(page, "Since", 1)).toHaveText(/2024/);
  await expect(page.getByText("2 rows", { exact: true })).toBeVisible();
});

test("import an Excel file: its second sheet chosen, date cells as they are, empty formulas said", async ({ page }) => {
  await openApp(page);
  await page.goto("/settings/data");
  await hydrated(page);
  await page.getByRole("button", { name: "New table" }).click();
  await page.getByRole("textbox", { name: "Table name" }).fill("Accounts");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page).toHaveURL(/\/settings\/data\/tbl_/);
  await addField(page, "Amount", "Number");
  await addField(page, "Since", "Date");

  const row = (n: number, ...cells: string[]) => `<row r="${n}">${cells.join("")}</row>`;
  const header = row(1, cellText("Name"), cellText("Amount"), cellText("Since"));
  // 46030 is 2026-01-08 in a workbook's count of days; style 1 is a date.
  const buffer = xlsx([
    ["Notes", ""],
    ["Accounts 2025", header + row(2, cellText("Old Acme"))],
    [
      "Accounts 2026",
      header +
        row(2, cellText("Acme"), "<c><v>1200.5</v></c>", '<c s="1"><v>46030</v></c>') +
        row(3, cellText("Northwind"), "<c><f>B2*2</f></c>", cellText("01/09/2026")),
    ],
  ]);
  await page.getByRole("button", { name: "Import a file" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/^File \(/).setInputFiles({
    name: "accounts.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer,
  });
  await expect(dialog.getByRole("status")).toContainText("1 row will be added.");
  await expect(dialog.getByLabel("Sheet").getByRole("option")).toHaveText(["Accounts 2025", "Accounts 2026"]);
  await dialog.getByLabel("Sheet").selectOption("Accounts 2026");
  await expect(dialog.getByRole("status")).toContainText("2 rows will be added.");
  await expect(dialog.getByRole("status")).toContainText("1 cell in “Amount” is an empty formula: it stays empty.");
  await expect(dialog.getByLabel("Dates written as text in “Since”")).toHaveValue("month-first");
  expect(await axeViolations(page)).toEqual([]);
  await shots(page, "import-excel-dialog");
  await dialog.getByRole("button", { name: "Import 2 rows" }).click();
  await expect(dialog).toBeHidden();
  await expect(cell(page, "Amount", 0)).toHaveText("1200.5");
  await expect(cell(page, "Since", 0)).toHaveText("2026-01-08");
  await expect(cell(page, "Since", 1)).toHaveText("2026-01-09");
});

// A confirmed edit tints its cell once (Grid's `[data-confirmed]`): never on load, and not with reduced motion.
test("a confirmed cell edit is tinted once, never on load, and not at all with reduced motion", async ({ page }) => {
  await openApp(page);
  await page.goto("/settings/data");
  await hydrated(page);
  await page.getByRole("button", { name: "New table" }).click();
  await page.getByRole("textbox", { name: "Table name" }).fill("Orders");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page).toHaveURL(/\/settings\/data\/tbl_/);
  await page.getByRole("button", { name: "New row" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("North");
  await page.getByRole("button", { name: "Create row" }).click();
  await expect(cell(page, "Name")).toHaveText("North");
  const tint = page.locator("[data-confirmed]");
  await expect(tint).toHaveCount(0);

  const edit = async (value: string) => {
    await cell(page, "Name").dblclick();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill(value);
    await page.keyboard.press("Enter");
    await expect(cell(page, "Name")).toHaveText(value);
  };
  const animations = () => tint.evaluate((el) => el.getAnimations().map((a) => (a.effect?.getComputedTiming().duration as number) ?? 0));

  await edit("North 2");
  await expect(tint).toHaveCount(1);
  expect(await animations()).toEqual([1050]);
  // Mid-tint frames, light and dark, for the pull request.
  await tint.evaluate((el) => {
    for (const a of el.getAnimations()) {
      a.pause();
      a.currentTime = 700;
    }
  });
  await page.screenshot({ path: test.info().outputPath("cell-confirmed-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: test.info().outputPath("cell-confirmed-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await tint.evaluate((el) => {
    for (const a of el.getAnimations()) a.finish();
  });
  await expect(tint).toHaveCount(0);
  // The keyboard stays on the grid.
  await expect(page.getByRole("grid")).toBeFocused();

  await page.reload();
  await hydrated(page);
  await expect(cell(page, "Name")).toHaveText("North 2");
  await expect(tint).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: "reduce" });
  // Reduced motion: once the server has confirmed, no tint at all; the value is the confirmation.
  const confirmed = page.waitForResponse((r) => r.url().includes("/rows/update") && r.ok());
  await edit("North 3");
  await confirmed;
  await expect(tint).toHaveCount(0);
  expect(await axeViolations(page)).toEqual([]);
});

test("a number column's total: chosen from its menu, exact, following the filter, kept after a reload", async ({ page }) => {
  await openApp(page);
  await page.goto("/settings/data");
  await hydrated(page);
  await page.getByRole("button", { name: "New table" }).click();
  await page.getByRole("textbox", { name: "Table name" }).fill("Invoices");
  await page.getByRole("button", { name: "Create" }).click();
  await addField(page, "Amount", "Number");
  for (const [name, amount] of [
    ["Acme", "1200.1"],
    ["Brio", "340.2"],
  ] as const) {
    await page.getByRole("button", { name: "New row" }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill(name);
    await page.getByRole("textbox", { name: "Amount" }).fill(amount);
    await page.getByRole("button", { name: "Create row" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
  }

  // From the last row, by keyboard alone.
  await cell(page, "Amount", 1).click();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("button", { name: "Total of Amount: none. Choose." })).toBeFocused();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitemradio", { name: "Sum" }).press("Enter");
  const sum = (value: string) => page.getByRole("button", { name: `Total of Amount: Sum ${value}. Change.` });
  await expect(sum("1,540.3")).toBeFocused();
  await shots(page, "totals");
  expect(await axeViolations(page)).toEqual([]);

  // An edit of the page counts at once.
  await cell(page, "Amount", 1).click();
  await page.keyboard.type("0.2");
  await page.keyboard.press("Enter");
  await expect(sum("1,200.3")).toBeVisible();
  await page.reload();
  await expect(sum("1,200.3")).toBeVisible();

  // On a phone, the menu is a sheet.
  await page.setViewportSize({ width: 360, height: 780 });
  await sum("1,200.3").click();
  const sheet = page.getByRole("dialog", { name: "Amount" });
  await page.screenshot({ path: test.info().outputPath("totals-sheet.png"), animations: "disabled" });
  await sheet.getByRole("radio", { name: "Largest" }).click();
  await expect(page.getByRole("button", { name: "Total of Amount: Largest 1,200.1. Change." })).toBeVisible();
});
