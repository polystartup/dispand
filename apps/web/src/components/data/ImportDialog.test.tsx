// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import type { FieldSchema } from "@dispand/domain/data/fields";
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
  separator: ",",
  map,
  rows,
  unreadable: [{ column: 1, count: 2, firstRow: 3 }],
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

  await user.upload(screen.getByLabelText(/^CSV file \(/), file);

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
  await user.upload(screen.getByLabelText(/^CSV file \(/), file);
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

test("a file the server refuses says why, and nothing can be imported", async () => {
  const { user } = setup();
  fake.rows.import.mockRejectedValue(new Error("An import takes at most 5000 rows: split the file."));
  await user.upload(screen.getByLabelText(/CSV file/), new File(["x"], "big.csv"));
  expect((await screen.findByRole("alert")).textContent).toBe("An import takes at most 5000 rows: split the file.");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /^Import/ }).disabled).toBe(true);
});

test("a CSV file as a new table: named after the file, sent with its name, the table opened", async () => {
  fake.rows.importNew.mockResolvedValue({ tableId: "tbl_new", added: 2 });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportTableButton />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Import CSV" }));
  const file = new File(["Name\nAcme\n"], "leads.csv", { type: "text/csv" });
  await user.upload(screen.getByLabelText(/^CSV file \(/), file);
  expect(screen.getByLabelText<HTMLInputElement>("Table name").value).toBe("leads");
  await user.click(screen.getByRole("button", { name: "Import as a new table" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/settings/data/$tableId", params: { tableId: "tbl_new" } }));
  expect(fake.rows.importNew.mock.calls[0]![0]).toEqual({ name: "leads", file });
});

test("a new table's name already taken says so; another name can be typed, and Cancel forgets it all", async () => {
  fake.rows.importNew.mockRejectedValue(Object.assign(new Error("A table is already called “leads”."), { code: "CONFLICT" }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportTableButton />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Import CSV" }));
  await user.upload(screen.getByLabelText(/^CSV file \(/), new File(["Name\nAcme\n"], "leads.csv", { type: "text/csv" }));
  await user.click(screen.getByRole("button", { name: "Import as a new table" }));
  expect((await screen.findByRole("alert")).textContent).toBe("A table is already called “leads”.");
  const name = screen.getByLabelText<HTMLInputElement>("Table name");
  await user.clear(name);
  await user.type(name, "Leads 2025");
  expect(name.value).toBe("Leads 2025");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("button", { name: "Import CSV" }));
  expect(screen.getByLabelText<HTMLInputElement>("Table name").value).toBe("");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a new table follows the file chosen, until a name is typed; Escape closes the dialog", async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportTableButton />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Import CSV" }));
  const input = screen.getByLabelText(/^CSV file \(/);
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
