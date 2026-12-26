// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import type { FieldSchema } from "@dispand/domain/data/fields";
import type { RowQuery } from "@dispand/domain/data/query";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake, idleStream } = await import("../../test/fake-api.ts");
// The header's field menus have their own tests.
vi.mock("./FieldMenu.tsx", () => ({ FieldMenu: () => null }));
vi.mock("./NewFieldPopover.tsx", () => ({ NewFieldPopover: () => null, selectClass: "" }));
const { Grid } = await import("./Grid.tsx");

// The line of totals under the grid.

configure({ asyncUtilTimeout: 20_000 });

const name: FieldSchema = { id: "f_name", name: "Name", type: "text", choices: [] };
const amount: FieldSchema = { id: "f_amount", name: "Amount", type: "number", choices: [] };
const tax: FieldSchema = { id: "f_tax", name: "Tax", type: "number", choices: [] };
const row = { id: "row_1", tableId: "tbl_1", values: { f_name: "Acme", f_amount: 1200 }, createdAt: new Date(), updatedAt: new Date() };
const total = (value: string | null, decimals = 0) => ({ value, decimals, rows: 3 });
const error = (key: string, message: string) => Object.assign(new Error(message), { data: { key } });

beforeEach(() => {
  fake.rows.list.mockResolvedValue({ rows: [row], total: 1, attachments: {}, references: {} });
  fake.rows.stream.mockImplementation(idleStream);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  onlineManager.setOnline(true);
  vi.resetAllMocks();
});

function show({
  fields = [name, amount],
  query = { sort: [], filters: [] },
  personId = "user_1",
  language = "en",
  readOnly = false,
}: { fields?: FieldSchema[]; query?: RowQuery; personId?: string; language?: "en" | "fr"; readOnly?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const grid = (over: { fields?: FieldSchema[]; query?: RowQuery } = {}) => (
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={client}>
        <Grid
          tableId="tbl_1"
          personId={personId}
          name="Projects"
          readOnly={readOnly}
          fields={over.fields ?? fields}
          onSchemaChanged={() => {}}
          query={over.query ?? query}
          onQueryChange={() => {}}
          onOpenRow={() => {}}
        />
      </QueryClientProvider>
    </I18nextProvider>
  );
  const { rerender, unmount } = render(grid());
  return { user: userEvent.setup({ pointerEventsCheck: 0 }), client, unmount, again: (over: Parameters<typeof grid>[0]) => rerender(grid(over)) };
}
const cell = (label: string | RegExp) => screen.findByRole("button", { name: label });
const NONE = "Total of Amount: none. Choose.";
const choose = async (user: ReturnType<typeof show>["user"], option: string) => {
  await user.click(await cell(/^Total of Amount/));
  await user.click(await screen.findByRole("menuitemradio", { name: option }));
};

test("each number column offers a total, none by default, and asks the server nothing until one is chosen", async () => {
  const { user } = show();
  const button = await cell(NONE);
  expect(button.textContent).toBe("Total");
  expect(screen.getAllByRole("button", { name: /^Total of/ })).toHaveLength(1);
  await user.click(button);
  const options = await screen.findAllByRole("menuitemradio");
  expect(options.map((o) => [o.textContent, o.getAttribute("aria-checked")])).toEqual([
    ["None", "true"],
    ["Sum", "false"],
    ["Average", "false"],
    ["Smallest", "false"],
    ["Largest", "false"],
  ]);
  expect(fake.rows.summary).not.toHaveBeenCalled();
});

test("a table with no number field has no line", async () => {
  show({ fields: [name] });
  await screen.findByRole("rowheader", { name: "Acme" });
  expect(document.querySelector("tfoot")).toBeNull();
});

test("a Read-only person totals a column too, and the line has no cell under a missing New field", async () => {
  fake.rows.summary.mockResolvedValue(total("1200"));
  const { user } = show({ readOnly: true });
  await choose(user, "Sum");
  await cell("Total of Amount: Sum 1,200. Change.");
  const cells = (row: string) => document.querySelector(row)!.children.length;
  expect(cells("tfoot tr")).toBe(cells("thead tr"));
});

test("a total reached while an editor holds a value that doesn't fit leaves it there", async () => {
  const { user } = show();
  await user.dblClick(await screen.findByRole("gridcell", { name: "1200" }));
  const editor = screen.getByRole<HTMLInputElement>("textbox", { name: "Amount" });
  await user.clear(editor);
  await user.type(editor, "abc");
  await user.click(await cell(NONE));
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Amount" }).value).toBe("abc");
  expect(fake.rows.update).not.toHaveBeenCalled();
});

test("the sum comes from the server for the grid's filters, and follows them", async () => {
  fake.rows.summary.mockResolvedValue(total("12345678901234567890.55", 2));
  const { user, again } = show();
  await choose(user, "Sum");
  // Digits a JavaScript number would lose.
  expect((await cell("Total of Amount: Sum 12,345,678,901,234,567,890.55. Change.")).textContent).toBe("Sum 12,345,678,901,234,567,890.55");
  const measure = { op: "sum", fieldId: "f_amount" };
  expect(fake.rows.summary.mock.calls.map(([input]) => input)).toEqual([{ tableId: "tbl_1", query: { filters: [] }, measure }]);
  const filters = [{ fieldId: "f_name", op: "is" as const, value: "Brio" }];
  fake.rows.summary.mockResolvedValue(total("340.5", 1));
  again({ query: { sort: [], filters } });
  await cell("Total of Amount: Sum 340.5. Change.");
  expect(fake.rows.summary).toHaveBeenLastCalledWith({ tableId: "tbl_1", query: { filters }, measure }, expect.anything());
  // A sort changes no figure: it asks nothing.
  const asked = fake.rows.summary.mock.calls.length;
  again({ query: { sort: [{ fieldId: "f_name", dir: "asc" }], filters } });
  await waitFor(() => expect(fake.rows.list.mock.calls.at(-1)![0].query!.sort).toHaveLength(1));
  expect(fake.rows.summary).toHaveBeenCalledTimes(asked);
});

test("in French, and an average shows two more decimals than the values have", async () => {
  fake.rows.summary.mockResolvedValue(total("1540.1666666667", 1));
  const { user } = show({ language: "fr" });
  await user.click(await cell("Total de Amount : aucun. Choisir."));
  await user.click(await screen.findByRole("menuitemradio", { name: "Moyenne" }));
  expect((await cell(/^Total de Amount : Moyenne/)).textContent.replace(/\s/g, " ")).toBe("Moyenne 1 540,167");
});

test("the choice is kept for this person, table and field; a deleted field's is ignored", async () => {
  fake.rows.summary.mockResolvedValue(total("5"));
  const first = show({ fields: [name, amount, tax] });
  await choose(first.user, "Largest");
  await cell("Total of Amount: Largest 5. Change.");
  first.unmount();
  const second = show({ fields: [name, amount, tax] });
  await cell("Total of Amount: Largest 5. Change.");
  await cell("Total of Tax: none. Choose.");
  second.unmount();
  const other = show({ personId: "user_2" });
  await cell(NONE);
  other.unmount();
  fake.rows.summary.mockClear();
  show({ fields: [name, tax] });
  await cell("Total of Tax: none. Choose.");
  expect(fake.rows.summary).not.toHaveBeenCalled();
});

test("None takes the figure away, and unreadable storage chooses nothing", async () => {
  localStorage.setItem("dispand.totals.user_1.tbl_1", '{"f_amount":"median","f_tax":');
  fake.rows.summary.mockResolvedValue(total("5"));
  const { user } = show();
  await choose(user, "Sum");
  await cell("Total of Amount: Sum 5. Change.");
  await choose(user, "None");
  await cell(NONE);
});

test("loading says so, and a column with no number shows a dash", async () => {
  let answer!: (value: ReturnType<typeof total>) => void;
  fake.rows.summary.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  const { user } = show();
  await choose(user, "Sum");
  const loading = await cell("Total of Amount: loading");
  expect(loading.textContent).toBe("Sum …");
  expect(loading.getAttribute("aria-busy")).toBe("true");
  answer(total(null));
  expect((await cell("Total of Amount: Sum No value. Change.")).textContent).toBe("Sum —");
});

test("too slow shows the server's words, once for every column that fails", async () => {
  const words = "Too many rows to total here. Filter the table to total fewer rows.";
  localStorage.setItem("dispand.totals.user_1.tbl_1", JSON.stringify({ f_amount: "sum", f_tax: "sum" }));
  fake.rows.summary.mockRejectedValue(error("data.summary.tooSlow", words));
  show({ fields: [name, amount, tax] });
  const line = await screen.findByText(words);
  expect(screen.getAllByText(words)).toHaveLength(1);
  const button = await cell(/^Total of Amount/);
  expect(button.textContent).toBe("Sum —");
  expect(button.getAttribute("aria-describedby")).toBe(line.id);
});

test("a refresh that fails keeps the last figure and says so, without announcing it; a first failure says to try again", async () => {
  fake.rows.summary.mockResolvedValueOnce(total("5")).mockRejectedValue(new Error("down"));
  const { user, client } = show();
  await choose(user, "Sum");
  await cell("Total of Amount: Sum 5. Change.");
  await act(() => client.invalidateQueries());
  const line = await screen.findByText("Could not refresh. Showing the last figure.");
  expect(line.getAttribute("role")).toBeNull();
  await cell("Total of Amount: Sum 5. Change.");
  await choose(user, "Average");
  expect((await screen.findByText("Could not work out the figure. Try again.")).getAttribute("role")).toBe("status");
});

test("a refresh the server refuses keeps the last figure and says why, once, even after a column that failed without a reason", async () => {
  const words = "“Tax” doesn't hold numbers: only a number field can be totaled.";
  localStorage.setItem("dispand.totals.user_1.tbl_1", JSON.stringify({ f_amount: "sum", f_tax: "sum" }));
  fake.rows.summary.mockResolvedValue(total("5"));
  const { client } = show({ fields: [name, amount, tax] });
  await cell("Total of Amount: Sum 5. Change.");
  await cell("Total of Tax: Sum 5. Change.");
  fake.rows.summary.mockImplementation(({ measure }) =>
    Promise.reject(measure.op !== "count" && measure.fieldId === "f_tax" ? Object.assign(new Error(words), { code: "BAD_REQUEST" }) : new Error("down")),
  );
  await act(() => client.invalidateQueries());
  const line = await screen.findByText(words);
  expect(line.getAttribute("role")).toBeNull();
  expect(screen.queryByText("Could not refresh. Showing the last figure.")).toBeNull();
  expect((await cell("Total of Tax: Sum 5. Change.")).getAttribute("aria-describedby")).toBe(line.id);
});

test("a figure that failed is asked again when the tab is shown", async () => {
  fake.rows.summary.mockRejectedValueOnce(new Error("down")).mockResolvedValue(total("7"));
  const { user } = show();
  await choose(user, "Sum");
  await screen.findByText("Could not work out the figure. Try again.");
  act(() => void window.dispatchEvent(new Event("visibilitychange")));
  await cell("Total of Amount: Sum 7. Change.");
  // One that didn't fail isn't.
  act(() => void window.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(fake.rows.list.mock.calls.length).toBeGreaterThan(2));
  expect(fake.rows.summary).toHaveBeenCalledTimes(2);
});

test("offline, the last figure stays with a line that says it may be old", async () => {
  fake.rows.summary.mockResolvedValue(total("5"));
  const { user } = show();
  await choose(user, "Sum");
  await cell("Total of Amount: Sum 5. Change.");
  act(() => onlineManager.setOnline(false));
  await screen.findByText("You're offline. This figure may be out of date.");
  await cell("Total of Amount: Sum 5. Change.");
});

test("an own edit refreshes the figure at once, which stays on screen meanwhile", async () => {
  fake.rows.summary.mockResolvedValueOnce(total("1200"));
  const { user } = show();
  await choose(user, "Sum");
  await cell("Total of Amount: Sum 1,200. Change.");
  let answer!: (value: ReturnType<typeof total>) => void;
  fake.rows.summary.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  fake.rows.update.mockResolvedValue({ ...row, values: { ...row.values, f_amount: 5 } });
  await user.click(screen.getByRole("gridcell", { name: "1200" }));
  await user.keyboard("5{Enter}");
  await waitFor(() => expect(fake.rows.summary).toHaveBeenCalledTimes(2));
  expect((await cell("Total of Amount: Sum 1,200. Change.")).getAttribute("aria-busy")).toBeNull();
  answer(total("5"));
  await cell("Total of Amount: Sum 5. Change.");
});

test("the keyboard: Down from the last row reaches it, Enter opens it, Escape comes back, Up returns to the row", async () => {
  const { user } = show({ fields: [name, amount, tax] });
  await user.click(await screen.findByRole("gridcell", { name: "1200" }));
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("gridcell", { name: "1200" }));
  await user.keyboard("{ArrowDown}");
  const button = await cell(NONE);
  expect(document.activeElement).toBe(button);
  await user.keyboard("{Enter}");
  await screen.findByRole("menu");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(document.activeElement).toBe(button);
  await user.keyboard("{ArrowRight}");
  const next = await cell("Total of Tax: none. Choose.");
  expect(document.activeElement).toBe(next);
  // One Tab stop for the whole line: the total last reached.
  expect([button.tabIndex, next.tabIndex]).toEqual([-1, 0]);
  await user.keyboard("{ArrowLeft}{ArrowUp}");
  expect(document.activeElement).toBe(screen.getByRole("grid"));
  expect(screen.getByRole("gridcell", { name: "1200" }).getAttribute("aria-selected")).toBe("true");
});

test("one click on a total while a cell is edited saves the cell and opens the menu", async () => {
  const { user } = show();
  fake.rows.update.mockResolvedValue({ ...row, values: { ...row.values, f_amount: 5 } });
  await user.dblClick(await screen.findByRole("gridcell", { name: "1200" }));
  const editor = screen.getByRole("textbox", { name: "Amount" });
  await user.clear(editor);
  await user.type(editor, "5");
  await user.click(await cell(NONE));
  expect(await screen.findByRole("menuitemradio", { name: "Sum" })).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "Amount" })).toBeNull();
  expect(fake.rows.update).toHaveBeenCalledExactlyOnceWith({ id: "row_1", values: { f_amount: 5 } });
});

test("the line is counted after every row, those not loaded included", async () => {
  fake.rows.list.mockResolvedValue({ rows: [row], total: 5000, attachments: {}, references: {} });
  show();
  await screen.findByRole("rowheader", { name: "Acme" });
  expect(screen.getByRole("grid").getAttribute("aria-rowcount")).toBe("5002");
  expect(document.querySelector("tfoot tr")!.getAttribute("aria-rowindex")).toBe("5002");
});

test("on a phone the menu is a sheet from the bottom", async () => {
  const media = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: query.includes("639px"), addEventListener: () => {}, removeEventListener: () => {} })) as never;
  try {
    fake.rows.summary.mockResolvedValue(total("5"));
    show();
    fireEvent.click(await cell(NONE));
    const sheet = await screen.findByRole("dialog", { name: "Amount" });
    expect(
      within(sheet)
        .getAllByRole("radio")
        .map((r) => [r.textContent, r.getAttribute("aria-checked")])[0],
    ).toEqual(["None", "true"]);
    fireEvent.click(within(sheet).getByRole("radio", { name: "Sum" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await cell("Total of Amount: Sum 5. Change.");
  } finally {
    window.matchMedia = media;
  }
});
