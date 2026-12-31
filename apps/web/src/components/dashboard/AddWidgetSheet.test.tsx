// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, configure, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a> }));
const { AddWidgetSheet } = await import("./AddWidgetSheet.tsx");
const { DataWidgetSettings } = await import("./DataWidgetSettings.tsx");
const { tableRow } = await import("../../test/fixtures.ts");
const { createI18n } = await import("../../lib/i18n.ts");

configure({ asyncUtilTimeout: 20_000 });

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("in French, the add-widget sheet offers workflows and tables, and says what to create first", async () => {
  fake.workflows.list.mockResolvedValue([{ id: "wf_1", name: "Relance", access: "workspace" as const, version: 1, updatedAt: new Date() }]);
  fake.tables.list.mockResolvedValue([]);
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AddWidgetSheet pageId="p" onClose={() => {}} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  expect(await screen.findByText("Ajouter un widget")).toBeTruthy();
  expect(await screen.findByText("Workflow : Relance")).toBeTruthy();
  expect(await screen.findByText(/Créez d’abord une table, dans/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Données" })).toBeTruthy();
  expect(screen.getByText("Grille")).toBeTruthy();
  expect(screen.getByText("Fermer")).toBeTruthy();
});

const field = (
  id: string,
  name: string,
  type: "text" | "number" | "date" | "checkbox" | "long-text" | "single-select",
  choices: { id: string; label: string }[] = [],
) => ({
  id,
  tableId: "tbl_1",
  name,
  type,
  choices,
  position: 0,
  referencesTableId: null,
});
const invoices = {
  id: "tbl_1",
  name: "Invoices",
  primitive: false,
  parent: null,
  managersOnly: false,
  fields: [field("f_name", "Client", "text"), field("f_amount", "Amount", "number"), field("f_tax", "Tax", "number")],
};
const notes = { ...invoices, id: "tbl_2", name: "Notes", fields: [field("f_text", "Text", "text")] };
const dated = {
  ...invoices,
  fields: [...invoices.fields, field("f_due", "Due", "date"), field("f_paid", "Paid", "checkbox"), field("f_notes", "Notes", "long-text")],
};

function show(ui: React.ReactNode) {
  fake.workflows.list.mockResolvedValue([]);
  fake.tables.list.mockResolvedValue([tableRow({ id: "tbl_1", name: "Invoices" }), tableRow({ id: "tbl_2", name: "Notes" })]);
  fake.tables.get.mockImplementation(async ({ id }) => (id === "tbl_1" ? invoices : notes));
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup({ pointerEventsCheck: 0 });
}
const combo = (name: string) => screen.findByRole<HTMLSelectElement>("combobox", { name });
const options = (select: HTMLSelectElement) => [...select.options].map((o) => o.text);

test("Number, under Data: a table, filters, a measure and its field make a widget named after them", async () => {
  const onClose = vi.fn();
  const user = show(<AddWidgetSheet pageId="p" onClose={onClose} />);
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Number" }).disabled).toBe(false));
  await user.click(screen.getByRole("button", { name: "Number" }));
  expect(screen.getByText("One figure worked out from the rows of a table.")).toBeTruthy();
  const add = screen.getByRole<HTMLButtonElement>("button", { name: "Add widget" });
  expect(add.disabled).toBe(true);
  expect(screen.queryByRole("combobox", { name: "Measure" })).toBeNull();
  await user.selectOptions(await combo("Table"), "Invoices");

  const measure = await combo("Measure");
  expect(options(measure)).toEqual(["Number of rows", "Sum", "Average", "Smallest", "Largest"]);
  // A count is ready as it is.
  expect(add.disabled).toBe(false);
  expect(screen.queryByRole("combobox", { name: "Field" })).toBeNull();
  await user.selectOptions(measure, "Sum");
  expect(add.disabled).toBe(true);
  const measured = await combo("Field");
  expect(options(measured)).toEqual(["Choose", "Amount", "Tax"]);
  await user.selectOptions(measured, "Amount");
  expect(add.disabled).toBe(false);
  // The field is kept while the measure is Number of rows.
  await user.selectOptions(measure, "Number of rows");
  expect(screen.queryByRole("combobox", { name: "Field" })).toBeNull();
  await user.selectOptions(measure, "Largest");
  expect((await combo("Field")).value).toBe("f_amount");

  // Two filters, one left without its value: only the complete one enters the widget.
  await user.click(screen.getByRole("button", { name: "Add filter" }));
  await user.type(screen.getByRole("textbox", { name: "Filter value" }), "Acme");
  await user.click(screen.getByRole("button", { name: "Add filter" }));
  fake.widgets.create.mockRejectedValueOnce(new Error("Not now."));
  await user.click(add);
  expect((await screen.findByRole("alert")).textContent).toBe("Not now.");
  fake.widgets.create.mockResolvedValue({} as never);
  await user.click(add);
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(fake.widgets.create.mock.calls[1]![0]).toEqual({
    pageId: "p",
    type: "number",
    tableId: "tbl_1",
    title: "Largest value of Amount",
    config: { filters: [{ fieldId: "f_name", op: "contains", value: "Acme" }], measure: { op: "max", fieldId: "f_amount" } },
  });
});

test("another table clears the choices, and one with no number field only counts", async () => {
  const user = show(<AddWidgetSheet pageId="p" onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Number" }).disabled).toBe(false));
  await user.click(screen.getByRole("button", { name: "Number" }));
  await user.selectOptions(await combo("Table"), "Invoices");
  await user.selectOptions(await combo("Measure"), "Sum");
  await user.selectOptions(await combo("Field"), "Amount");
  await user.click(screen.getByRole("button", { name: "Add filter" }));
  await user.type(screen.getByRole("textbox", { name: "Filter value" }), "Acme");
  await user.selectOptions(await combo("Table"), "Notes");
  await screen.findByText("This table has no number field.");
  const measure = await combo("Measure");
  expect(measure.value).toBe("count");
  expect([...measure.options].map((o) => o.disabled)).toEqual([false, true, true, true, true]);
  expect(screen.queryByRole("textbox", { name: "Filter value" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Add widget" }));
  await waitFor(() => expect(fake.widgets.create).toHaveBeenCalledOnce());
  expect(fake.widgets.create.mock.calls[0]![0]).toMatchObject({ tableId: "tbl_2", title: "Rows", config: { filters: [], measure: { op: "count" } } });
});

test("its settings open the same form with the table fixed, and name what was deleted", async () => {
  const at = { x: 0, y: 0, w: 4, h: 4 };
  const user = show(
    <DataWidgetSettings
      widget={{
        id: "w1",
        pageId: "p",
        type: "number",
        title: "Owed",
        tableId: "tbl_1",
        config: {
          filters: [
            { fieldId: "f_gone", op: "is", value: "x" },
            { fieldId: "f_name", op: "is", value: "Acme" },
          ],
          measure: { op: "sum", fieldId: "f_old" },
        },
        layout: { lg: at, md: at, sm: at },
      }}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Settings of Owed" }));
  expect(screen.getByText("The figure is worked out from the rows of the table that match these filters.")).toBeTruthy();
  const table = await combo("Table");
  expect([table.value, table.disabled]).toEqual(["tbl_1", true]);
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
  expect((await combo("Measure")).value).toBe("sum");
  expect(save.disabled).toBe(true);
  await user.selectOptions(await combo("Field"), "Tax");
  // The filter on a deleted field says so, and doesn't pass for one on another field.
  expect(await screen.findByText("A deleted field")).toBeTruthy();
  expect(screen.getAllByRole("combobox", { name: "Filter field" })).toHaveLength(1);
  await user.click(screen.getAllByRole("button", { name: "Remove filter" })[0]!);
  expect(screen.queryByText("A deleted field")).toBeNull();
  fake.widgets.update.mockResolvedValue({} as never);
  await user.click(save);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.widgets.update.mock.calls[0]![0]).toEqual({
    id: "w1",
    config: { filters: [{ fieldId: "f_name", op: "is", value: "Acme" }], measure: { op: "sum", fieldId: "f_tax" } },
  });
});

/** The reasons shown: beside a filter as it is written, then the form's once it refuses to save. */
const reasons = () => screen.queryAllByRole("alert").map((a) => a.textContent);

test("a filter that can't be read isn't dropped: nothing is saved, and the form says why", async () => {
  const user = show(<AddWidgetSheet pageId="p" onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Number" }).disabled).toBe(false));
  await user.click(screen.getByRole("button", { name: "Number" }));
  await user.selectOptions(await combo("Table"), "Invoices");
  await user.click(await screen.findByRole("button", { name: "Add filter" }));
  await user.selectOptions(await combo("Filter field"), "Amount");
  const value = screen.getByRole("textbox", { name: "Filter value" });
  await user.type(value, "1,000.50");
  const add = screen.getByRole("button", { name: "Add widget" });
  await user.click(add);
  const reason = "“Amount”: expected a number, got “1,000.50”.";
  expect(reasons()).toEqual([reason, reason]);
  expect(fake.widgets.create).not.toHaveBeenCalled();
  await user.clear(value);
  await user.type(value, "1000.50");
  expect(reasons()).toEqual([]);
  fake.widgets.create.mockResolvedValue({} as never);
  await user.click(add);
  await waitFor(() => expect(fake.widgets.create).toHaveBeenCalledOnce());
  expect(fake.widgets.create.mock.calls[0]![0]).toMatchObject({ config: { filters: [{ fieldId: "f_amount", op: "=", value: "1000.50" }] } });
});

test("a filter on a renamed choice or a deleted field keeps the settings from being saved, and says why", async () => {
  const at = { x: 0, y: 0, w: 4, h: 4 };
  const user = show(
    <DataWidgetSettings
      widget={{
        id: "w1",
        pageId: "p",
        type: "number",
        title: "Owed",
        tableId: "tbl_1",
        config: {
          filters: [
            { fieldId: "f_status", op: "is", value: "Open" },
            { fieldId: "f_gone", op: "is", value: "x" },
          ],
          measure: { op: "count" },
        },
        layout: { lg: at, md: at, sm: at },
      }}
    />,
  );
  const status = field("f_status", "Status", "single-select", [{ id: "c_1", label: "Unpaid" }]);
  fake.tables.get.mockResolvedValue({ ...invoices, fields: [...invoices.fields, status] });
  await user.click(screen.getByRole("button", { name: "Settings of Owed" }));
  await user.click(await screen.findByRole("button", { name: "Add filter" }));
  const save = screen.getByRole("button", { name: "Save" });
  await user.click(save);
  const reason = "“Status”: expected one of the field's choices, got “Open”.";
  expect(reasons()).toEqual([reason, reason]);
  await user.selectOptions(screen.getByRole("combobox", { name: "Filter value" }), "Unpaid");
  await user.click(save);
  expect(reasons()).toEqual(["A filter or sort uses a field that no longer exists."]);
  expect(fake.widgets.update).not.toHaveBeenCalled();
});

test("Chart, under Data after Number: a grouping, its step for a date, and a line only over time", async () => {
  const onClose = vi.fn();
  const user = show(<AddWidgetSheet pageId="p" onClose={onClose} />);
  fake.tables.get.mockResolvedValue(dated);
  const chart = screen.getByRole<HTMLButtonElement>("button", { name: "Chart" });
  expect(screen.getByRole("button", { name: "Number" }).nextElementSibling).toBe(chart);
  await waitFor(() => expect(chart.disabled).toBe(false));
  await user.click(chart);
  expect(screen.getByText("The rows of a table, grouped and drawn as bars or a line.")).toBeTruthy();
  await user.selectOptions(await combo("Table"), "Invoices");
  const groupBy = await combo("Group by");
  expect(options(groupBy)).toEqual(["Choose", "Due", "Paid", "Creation time"]);
  expect(screen.getByText("Group by a single select, a checkbox, a link to a row, a date or the creation time.")).toBeTruthy();
  const add = screen.getByRole<HTMLButtonElement>("button", { name: "Add widget" });
  expect(add.disabled).toBe(true);
  const radio = (name: string) => screen.getByRole<HTMLInputElement>("radio", { name });

  await user.selectOptions(groupBy, "Paid");
  expect(add.disabled).toBe(false);
  expect(screen.queryByRole("radio", { name: "Month" })).toBeNull();
  expect([radio("Bars").checked, radio("Line").disabled]).toEqual([true, true]);
  expect(screen.getByText("A line needs a date or creation time grouping.")).toBeTruthy();
  await user.selectOptions(groupBy, "Creation time");
  expect(radio("Day").checked).toBe(true);
  expect(screen.queryByText("A line needs a date or creation time grouping.")).toBeNull();
  await user.click(radio("Line"));
  // Off a date, a line turns into bars, for good.
  await user.selectOptions(groupBy, "Paid");
  expect(radio("Bars").checked).toBe(true);
  await user.selectOptions(groupBy, "Due");
  expect(radio("Bars").checked).toBe(true);
  await user.click(radio("Line"));
  await user.click(radio("Month"));
  await user.selectOptions(await combo("Measure"), "Sum");
  expect(add.disabled).toBe(true);
  await user.selectOptions(await combo("Field"), "Amount");
  fake.widgets.create.mockResolvedValue({} as never);
  await user.click(add);
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(fake.widgets.create.mock.calls[0]![0]).toEqual({
    ...{ pageId: "p", type: "chart", tableId: "tbl_1", title: "Amount by Due" },
    config: { filters: [], measure: { op: "sum", fieldId: "f_amount" }, groupBy: { fieldId: "f_due", step: "month" }, showAs: "line" },
  });
});

test("a chart that counts is named after its rows, and its settings ask again for a grouping that was deleted", async () => {
  const at = { x: 0, y: 0, w: 6, h: 7 };
  const user = show(<AddWidgetSheet pageId="p" onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Chart" }).disabled).toBe(false));
  await user.click(screen.getByRole("button", { name: "Chart" }));
  await user.selectOptions(await combo("Table"), "Invoices");
  await user.selectOptions(await combo("Group by"), "Creation time");
  fake.widgets.create.mockResolvedValue({} as never);
  await user.click(screen.getByRole("button", { name: "Add widget" }));
  await waitFor(() => expect(fake.widgets.create).toHaveBeenCalledOnce());
  expect(fake.widgets.create.mock.calls[0]![0]).toMatchObject({
    title: "Rows by Creation time",
    config: { groupBy: { createdAt: true, step: "day" }, showAs: "bars" },
  });
  cleanup();

  const config = { filters: [], measure: { op: "count" as const }, groupBy: { fieldId: "f_gone", step: "week" as const }, showAs: "line" as const };
  show(
    <DataWidgetSettings
      widget={{ ...{ id: "w1", pageId: "p", type: "chart", title: "Sales", tableId: "tbl_1" }, config, layout: { lg: at, md: at, sm: at } }}
    />,
  );
  fake.tables.get.mockResolvedValue(dated);
  await user.click(screen.getByRole("button", { name: "Settings of Sales" }));
  expect(screen.getByText("The chart groups the rows of the table that match these filters.")).toBeTruthy();
  const groupBy = await combo("Group by");
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
  expect([groupBy.value, save.disabled]).toEqual(["", true]);
  await user.selectOptions(groupBy, "Due");
  fake.widgets.update.mockResolvedValue({} as never);
  await user.click(save);
  await waitFor(() => expect(fake.widgets.update).toHaveBeenCalledOnce());
  expect(fake.widgets.update.mock.calls[0]![0]).toEqual({ id: "w1", config: { ...config, groupBy: { fieldId: "f_due", step: "week" } } });
});
