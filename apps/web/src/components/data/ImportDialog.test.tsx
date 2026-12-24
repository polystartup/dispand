// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import type { FieldSchema } from "@dispand/domain/data/fields";
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, configure, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const navigate = vi.fn();
vi.mock("@tanstack/react-router", async (actual) => ({ ...(await actual<object>()), useNavigate: () => navigate }));
const { fake } = await import("../../test/fake-api.ts");
const { ImportDialog, ImportTableButton } = await import("./ImportDialog.tsx");

configure({ asyncUtilTimeout: 20_000 });
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const fields: FieldSchema[] = [
  { id: "f_name", name: "Name", type: "text", choices: [] },
  { id: "f_due", name: "Due", type: "date", choices: [] },
  { id: "f_logo", name: "Logo", type: "attachment", choices: [] },
];
const preview = (rows: number, map: { fieldId: string | null; dates?: "day-first" | "month-first" }[], triggers: string[] = []) => ({
  header: ["Name", "Due", "Notes"],
  separator: "," as string | null,
  sheets: [] as string[],
  sheet: null as string | null,
  map,
  rows,
  unreadable: [{ column: 1, count: 2, firstRow: 3 }],
  emptyFormulas: [] as { column: number; count: number }[],
  triggers,
  added: 0,
});

function setup() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportDialog tableId="tbl_1" name="Clients" fields={fields} onClose={onClose} />
    </QueryClientProvider>,
  );
  return { onClose, user: userEvent.setup({ pointerEventsCheck: 0 }) };
}

test("a file is checked first, its columns matched, then imported with Jobs left off", async () => {
  const { user, onClose } = setup();
  const guessed = [{ fieldId: "f_name" }, { fieldId: "f_due", dates: "day-first" as const }, { fieldId: null }];
  fake.rows.import.mockResolvedValue(preview(3, guessed, ["Welcome"]));
  const file = new File(["Name,Due,Notes\n"], "clients.csv", { type: "text/csv" });

  await user.upload(screen.getByLabelText(/^File \(/), file);

  expect(await screen.findByText("3 rows will be added.")).toBeTruthy();
  expect(fake.rows.import).toHaveBeenCalledWith({ tableId: "tbl_1", file, map: undefined, dryRun: true }, expect.anything());
  // Counted again with dates month first, as English writes them.
  const english = [{ fieldId: "f_name" }, { fieldId: "f_due", dates: "month-first" }, { fieldId: null }];
  await waitFor(() => expect(fake.rows.import).toHaveBeenLastCalledWith({ tableId: "tbl_1", file, map: english, dryRun: true }, expect.anything()));
  expect(screen.getByText("Due: 2 cells can't be read (first on row 3): they will be left empty.")).toBeTruthy();
  // Dates follow the language (English: month first); a files field is never offered.
  expect(screen.getByLabelText<HTMLSelectElement>("How “Due” writes dates").value).toBe("month-first");
  expect(screen.queryByRole("option", { name: "Logo" })).toBeNull();
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Don't start Jobs for these rows" }).checked).toBe(true);

  // Leaving out a column checks again with the new map.
  await user.selectOptions(screen.getByLabelText("Field for “Due”"), "");
  const map = [{ fieldId: "f_name" }, { fieldId: null }, { fieldId: null }];
  await waitFor(() => expect(fake.rows.import).toHaveBeenLastCalledWith({ tableId: "tbl_1", file, map, dryRun: true }, expect.anything()));

  fake.rows.import.mockResolvedValue({ ...preview(3, map), added: 3 });
  await user.click(screen.getByRole("button", { name: "Import 3 rows" }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(fake.rows.import).toHaveBeenLastCalledWith({ tableId: "tbl_1", file, map, dryRun: false, startJobs: false }, expect.anything());
});

test("a number column says how it writes numbers, and the columns stay while a check runs or fails", async () => {
  const onClose = vi.fn();
  const withPrice: FieldSchema[] = [...fields, { id: "f_price", name: "Price", type: "number", choices: [] }];
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportDialog tableId="tbl_1" name="Clients" fields={withPrice} onClose={onClose} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const guessed = [{ fieldId: "f_name" }, { fieldId: null }, { fieldId: "f_price" }];
  fake.rows.import.mockResolvedValue({ ...preview(2, guessed), header: ["Name", "Due", "Price"] });
  const file = new File(["Name,Due,Price\n"], "clients.csv", { type: "text/csv" });
  await user.upload(screen.getByLabelText(/^File \(/), file);
  // Counted again with numbers as English writes them: "1,200" is twelve hundred.
  const english = [{ fieldId: "f_name" }, { fieldId: null }, { fieldId: "f_price", numbers: "dot-decimal" }];
  await waitFor(() => expect(fake.rows.import).toHaveBeenLastCalledWith({ tableId: "tbl_1", file, map: english, dryRun: true }, expect.anything()));
  expect(screen.getByLabelText<HTMLSelectElement>("How “Price” writes numbers").value).toBe("dot-decimal");

  fake.rows.import.mockRejectedValue(new Error("Offline."));
  await user.selectOptions(screen.getByLabelText("How “Price” writes numbers"), "comma-decimal");
  expect((await screen.findByRole("alert")).textContent).toBe("Offline.");
  expect(screen.getByLabelText<HTMLSelectElement>("How “Price” writes numbers").value).toBe("comma-decimal");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /^Import/ }).disabled).toBe(true);
});

test("a workbook's sheets are offered once two hold a value: another one is read again, then imported", async () => {
  const { user, onClose } = setup();
  const map = [{ fieldId: "f_name" }, { fieldId: "f_due", dates: "month-first" as const }, { fieldId: null }];
  const book = { ...preview(3, map), separator: null, sheets: ["Clients 2026", "Clients 2025"], sheet: "Clients 2026" };
  fake.rows.import.mockResolvedValue(book);
  const file = new File(["PK"], "clients.xlsx");
  expect(screen.getByLabelText<HTMLInputElement>(/^File \(/).accept).toBe(
    ".csv,.tsv,.txt,.xlsx,text/csv,text/tab-separated-values,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  await user.upload(screen.getByLabelText(/^File \(/), file);

  const select = await screen.findByLabelText<HTMLSelectElement>("Sheet");
  expect([...select.options].map((o) => o.text)).toEqual(["Clients 2026", "Clients 2025"]);
  expect(select.value).toBe("Clients 2026");
  // Its date cells are dates already: the order is only for the ones written as text.
  expect(screen.getByLabelText("Dates written as text in “Due”")).toBeTruthy();
  expect(screen.queryByText(/are empty formulas/)).toBeNull();

  let answer!: (read: typeof book) => void;
  fake.rows.import.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  await user.selectOptions(select, "Clients 2025");
  await waitFor(() =>
    expect(fake.rows.import).toHaveBeenLastCalledWith({ tableId: "tbl_1", file, sheet: "Clients 2025", map: undefined, dryRun: true }, expect.anything()),
  );
  // The select stays, and keeps the focus, while the sheet is read.
  expect(screen.getByRole("status").textContent).toBe("Reading the file…");
  expect(document.activeElement).toBe(screen.getByLabelText("Sheet"));
  answer({ ...book, sheet: "Clients 2025", rows: 2, emptyFormulas: [{ column: 1, count: 12 }] });
  expect(await screen.findByText("12 cells in “Due” are empty formulas: they stay empty.")).toBeTruthy();

  fake.rows.import.mockResolvedValue({ ...book, added: 2 });
  await user.click(screen.getByRole("button", { name: "Import 2 rows" }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(fake.rows.import).toHaveBeenLastCalledWith({ tableId: "tbl_1", file, sheet: "Clients 2025", map, dryRun: false, startJobs: false }, expect.anything());
});

test("a workbook with one sheet that holds a value offers no Sheet", async () => {
  const { user } = setup();
  fake.rows.import.mockResolvedValue({
    ...preview(3, [{ fieldId: "f_name" }, { fieldId: null }, { fieldId: null }]),
    separator: null,
    sheets: ["A"],
    sheet: "A",
  });
  await user.upload(screen.getByLabelText(/^File \(/), new File(["PK"], "clients.xlsx"));
  expect(await screen.findByText("3 rows will be added.")).toBeTruthy();
  expect(screen.queryByLabelText("Sheet")).toBeNull();
});

test("a file the server refuses says why, and nothing can be imported", async () => {
  const { user } = setup();
  fake.rows.import.mockRejectedValue(new Error("An import takes at most 5000 rows: split the file."));
  await user.upload(screen.getByLabelText(/^File \(/), new File(["x"], "big.csv"));
  expect((await screen.findByRole("alert")).textContent).toBe("An import takes at most 5000 rows: split the file.");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /^Import/ }).disabled).toBe(true);
});

/** The refusal of a workbook's first sheet, with the names of the sheets that hold a value. */
const refusedSheet = () =>
  new ORPCError("BAD_REQUEST", {
    message: "The sheet “Cover” has no rows under its header.",
    data: { key: "data.import.emptySheet", values: { sheet: "Cover", sheets: ["Cover", "Data"] } },
  });

test("a first sheet the server refuses still offers the others: the one chosen is previewed", async () => {
  const { user } = setup();
  fake.rows.import.mockRejectedValueOnce(refusedSheet());
  await user.upload(screen.getByLabelText(/^File \(/), new File(["PK"], "report.xlsx"));
  expect((await screen.findByRole("alert")).textContent).toBe("The sheet “Cover” has no rows under its header.");
  const select = screen.getByLabelText<HTMLSelectElement>("Sheet");
  expect(select.value).toBe("Cover");
  const map = [{ fieldId: "f_name" }, { fieldId: null }, { fieldId: null }];
  fake.rows.import.mockResolvedValue({ ...preview(3, map), separator: null, sheets: ["Cover", "Data"], sheet: "Data" });
  await user.selectOptions(select, "Data");
  expect(await screen.findByText("3 rows will be added.")).toBeTruthy();
  expect(fake.rows.import.mock.lastCall![0]).toMatchObject({ sheet: "Data", dryRun: true });
  expect(screen.queryByRole("alert")).toBeNull();
});

const readCsv = { tableId: null, added: 0, header: ["Name", ""], sheets: [], sheet: null, emptyFormulas: [] };

test("a workbook as a new table: its sheets are read first, and the one chosen is sent", async () => {
  const sheets = ["2026", "2025"];
  fake.rows.importNew.mockImplementation(async ({ sheet = "2026", dryRun }) => ({ ...readCsv, tableId: dryRun ? null : "tbl_new", sheets, sheet }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportTableButton />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Import a file" }));
  const file = new File(["PK"], "leads.xlsx");
  await user.upload(screen.getByLabelText(/^File \(/), file);
  const select = await screen.findByLabelText("Sheet");
  expect(fake.rows.importNew.mock.calls[0]![0]).toEqual({ name: "leads.xlsx", file, dryRun: true });
  // A sheet that can't be read says so, and another can be chosen.
  fake.rows.importNew.mockRejectedValueOnce(new Error("The file has no rows under its header."));
  await user.selectOptions(select, "2025");
  expect((await screen.findByRole("alert")).textContent).toBe("The file has no rows under its header.");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Import as a new table" }).disabled).toBe(true);
  await user.selectOptions(screen.getByLabelText("Sheet"), "2026");
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  await user.selectOptions(screen.getByLabelText("Sheet"), "2025");
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Import as a new table" }).disabled).toBe(false));
  await user.click(screen.getByRole("button", { name: "Import as a new table" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/settings/data/$tableId", params: { tableId: "tbl_new" } }));
  expect(fake.rows.importNew.mock.lastCall![0]).toEqual({ name: "leads", file, sheet: "2025" });
});

test("a new table from a workbook whose first sheet is refused: another sheet can be chosen", async () => {
  fake.rows.importNew.mockRejectedValueOnce(refusedSheet()).mockResolvedValue({ ...readCsv, sheets: ["Cover", "Data"], sheet: "Data" });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportTableButton />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Import a file" }));
  await user.upload(screen.getByLabelText(/^File \(/), new File(["PK"], "report.xlsx"));
  expect(await screen.findByRole("alert")).toBeTruthy();
  await user.selectOptions(screen.getByLabelText("Sheet"), "Data");
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Import as a new table" }).disabled).toBe(false));
  expect(fake.rows.importNew.mock.lastCall![0]).toMatchObject({ sheet: "Data", dryRun: true });
});

test("a new table from a workbook says how many of its formulas had no saved value, by column", async () => {
  const emptyFormulas = [
    { column: 0, count: 12 },
    { column: 1, count: 1 },
  ];
  fake.rows.importNew.mockResolvedValue({ ...readCsv, sheets: ["A"], sheet: "A", emptyFormulas });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportTableButton />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Import a file" }));
  await user.upload(screen.getByLabelText(/^File \(/), new File(["PK"], "report.xlsx"));
  expect(await screen.findByText("12 cells in “Name” are empty formulas: they stay empty.")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain("1 cell in “2” is an empty formula: it stays empty.");
});

test("a CSV file as a new table: named after the file, sent with its name, the table opened", async () => {
  fake.rows.importNew.mockResolvedValueOnce(readCsv).mockResolvedValue({ ...readCsv, tableId: "tbl_new", added: 2 });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportTableButton />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Import a file" }));
  const file = new File(["Name\nAcme\n"], "leads.csv", { type: "text/csv" });
  await user.upload(screen.getByLabelText(/^File \(/), file);
  expect(screen.getByLabelText<HTMLInputElement>("Table name").value).toBe("leads");
  await user.click(screen.getByRole("button", { name: "Import as a new table" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/settings/data/$tableId", params: { tableId: "tbl_new" } }));
  expect(fake.rows.importNew.mock.lastCall![0]).toEqual({ name: "leads", file });
});

test("a new table's name already taken says so; another name can be typed, and Cancel forgets it all", async () => {
  fake.rows.importNew.mockResolvedValueOnce(readCsv).mockRejectedValue(Object.assign(new Error("A table is already called “leads”."), { code: "CONFLICT" }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportTableButton />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Import a file" }));
  await user.upload(screen.getByLabelText(/^File \(/), new File(["Name\nAcme\n"], "leads.csv", { type: "text/csv" }));
  await user.click(screen.getByRole("button", { name: "Import as a new table" }));
  expect((await screen.findByRole("alert")).textContent).toBe("A table is already called “leads”.");
  const name = screen.getByLabelText<HTMLInputElement>("Table name");
  await user.clear(name);
  await user.type(name, "Leads 2025");
  expect(name.value).toBe("Leads 2025");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("button", { name: "Import a file" }));
  expect(screen.getByLabelText<HTMLInputElement>("Table name").value).toBe("");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a new table follows the file chosen, until a name is typed; Escape closes the dialog", async () => {
  fake.rows.importNew.mockResolvedValue(readCsv);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportTableButton />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Import a file" }));
  const input = screen.getByLabelText(/^File \(/);
  const name = screen.getByLabelText<HTMLInputElement>("Table name");
  await user.upload(input, new File(["A\n"], "leads.csv"));
  await user.upload(input, new File(["A\n"], "clients.tsv"));
  expect(name.value).toBe("clients");
  await user.type(name, " 2025");
  await user.upload(input, new File(["A\n"], "other.csv"));
  expect(name.value).toBe("clients 2025");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
