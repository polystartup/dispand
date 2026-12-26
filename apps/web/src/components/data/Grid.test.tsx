// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import type { Cell, FieldSchema, FieldType } from "@dispand/domain/data/fields";
import type { RowQuery } from "@dispand/domain/data/query";
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, configure, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { REOPEN_MS } from "../../lib/table-watch.ts";
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake, idleStream } = await import("../../test/fake-api.ts");
type Outputs = import("../../test/fake-api.ts").Outputs;
// The header's field menus have their own tests.
vi.mock("./FieldMenu.tsx", () => ({ FieldMenu: () => null }));
vi.mock("./NewFieldPopover.tsx", () => ({ NewFieldPopover: () => null, selectClass: "" }));
// jsdom has no layout.
Element.prototype.scrollIntoView = () => {};
const { Grid } = await import("./Grid.tsx");

// A file's first render loads its components cold: on a busy machine (the suite runs files in
// parallel) its first wait takes over Testing Library's default 1 s. The config gives each test
// 30 s; this file's waits get most of it.
configure({ asyncUtilTimeout: 20_000 });

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const text = (id: string, name: string): FieldSchema => ({ id, name, type: "text", choices: [] });
const project: FieldSchema = { id: "f_project", name: "Project", type: "single-select", choices: [{ id: "c_dispand", label: "Dispand" }] };
/** Every field's cell: the first field's is its row's header, the others are grid cells. */
const cells = () => [...document.querySelectorAll("td[data-field]")];
const page = (rows: Outputs["rows"]["list"]["rows"]) => ({ rows, total: rows.length, attachments: {}, references: {} });
const saved = { id: "row_1", tableId: "tbl_1", values: { f_name: "Dispand", f_note: "Agents" }, createdAt: new Date(), updatedAt: new Date() };

function setup(
  fields: FieldSchema[],
  requiredParent?: FieldSchema,
  selectedField?: string,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  rows: Outputs["rows"]["list"]["rows"] = [],
) {
  fake.rows.list.mockResolvedValue(page(rows));
  // A stream that ended would count as dropped: the grid would re-read the list on each reconnect and undo cached changes.
  fake.rows.stream.mockImplementation(idleStream as never);
  render(
    <QueryClientProvider client={client}>
      <Grid
        tableId="tbl_1"
        name="Projects"
        personId="user_1"
        fields={fields}
        selectedField={selectedField}
        onSchemaChanged={() => {}}
        query={{ sort: [], filters: [] }}
        onQueryChange={() => {}}
        onOpenRow={() => {}}
        requiredParent={requiredParent}
      />
    </QueryClientProvider>,
  );
  // Radix dialogs set `pointer-events: none` on the page behind them.
  return userEvent.setup({ pointerEventsCheck: 0 });
}

test("focuses the matching column when a workspace search opens the table", async () => {
  setup([text("name", "Name"), text("postal", "Postal code")], undefined, "postal");
  expect(document.activeElement).toBe(await screen.findByRole("columnheader", { name: /Postal code/ }));
});

// A trigger on `created` gets the row as it is created: the grid never creates an empty one.
test("New row creates nothing until the form is saved, then creates the row with its values", async () => {
  const user = setup([text("f_name", "Name"), text("f_note", "Note")]);
  fake.rows.create.mockResolvedValue(saved);

  await user.click(await screen.findByRole("button", { name: "New row" }));
  const form = screen.getByRole("dialog");
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Dispand");
  await user.keyboard("{Tab}Agents");
  expect(fake.rows.create).not.toHaveBeenCalled();
  // The field being typed in is saved by the click that creates the row.
  fake.rows.list.mockResolvedValue(page([saved]));
  await user.click(screen.getByRole("button", { name: "Create row" }));

  expect(fake.rows.create).toHaveBeenCalledExactlyOnceWith({ tableId: "tbl_1", values: { f_name: "Dispand", f_note: "Agents" } });
  await waitFor(() => expect(form.isConnected).toBe(false));
  // The row comes from the list, once.
  await waitFor(() => expect(cells().map((c) => c.textContent)).toEqual(["Dispand", "Agents"]));
});

test("cancelling the form creates nothing", async () => {
  const user = setup([text("f_name", "Name")]);
  await user.click(await screen.findByRole("button", { name: "New row" }));
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Dispand");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();

  await user.click(screen.getByRole("button", { name: "New row" }));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(fake.rows.create).not.toHaveBeenCalled();
});

test("an empty form or a value that doesn't fit creates nothing", async () => {
  const user = setup([text("f_name", "Name"), { id: "f_score", name: "Score", type: "number", choices: [] }]);
  await user.click(await screen.findByRole("button", { name: "New row" }));
  await user.click(screen.getByRole("button", { name: "Create row" }));
  expect(screen.getByRole("alert").textContent).toBe("Fill in at least one field.");

  await user.type(screen.getByRole("textbox", { name: "Name" }), "Dispand");
  await user.type(screen.getByRole("textbox", { name: "Score" }), "lots");
  await user.click(screen.getByRole("button", { name: "Create row" }));
  expect(screen.getAllByRole("alert").map((a) => a.textContent)).toContain("Fix the fields marked above first.");
  expect(fake.rows.create).not.toHaveBeenCalled();
});

test("a table with a required parent creates the row with the parent picked in its form", async () => {
  const user = setup([text("f_name", "Name"), project], project);
  fake.rows.create.mockResolvedValue(saved);
  await user.click(await screen.findByRole("button", { name: "New row" }));
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Launch");
  expect(screen.getByRole("button", { name: "Create row" })).toHaveProperty("disabled", true);
  await user.click(screen.getByRole("option", { name: "Dispand" }));
  await user.click(screen.getByRole("button", { name: "Create row" }));
  expect(fake.rows.create).toHaveBeenCalledExactlyOnceWith({ tableId: "tbl_1", values: { f_name: "Launch", f_project: "c_dispand" } });
});

test("a creation that fails keeps the form and says why", async () => {
  const user = setup([text("f_name", "Name")]);
  fake.rows.create.mockRejectedValue(new Error("no such table"));
  await user.click(await screen.findByRole("button", { name: "New row" }));
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Dispand");
  await user.click(screen.getByRole("button", { name: "Create row" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not add the row: no such table");
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveProperty("value", "Dispand");
});

test("the form stays open until the list holds the new row, and can't be closed while it is created", async () => {
  const user = setup([text("f_name", "Name")]);
  fake.rows.create.mockResolvedValue(saved);
  await user.click(await screen.findByRole("button", { name: "New row" }));
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Dispand");
  let answer: (value: Outputs["rows"]["list"]) => void = () => {};
  fake.rows.list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  await user.click(screen.getByRole("button", { name: "Create row" }));
  await waitFor(() => expect(fake.rows.list).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", true);
  await user.keyboard("{Escape}");
  expect(screen.getByRole("dialog")).toBeTruthy();

  answer(page([saved]));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(cells().map((c) => c.textContent)).toEqual(["Dispand"]);
});

test("a table of files only creates its row empty, to fill in its detail", async () => {
  const user = setup([{ id: "f_logo", name: "Logo", type: "attachment", choices: [] }]);
  fake.rows.create.mockResolvedValue({ ...saved, values: {} });
  await user.click(await screen.findByRole("button", { name: "New row" }));
  await user.click(screen.getByRole("button", { name: "Create row" }));
  expect(fake.rows.create).toHaveBeenCalledExactlyOnceWith({ tableId: "tbl_1", values: {} });
});

// A confirmed edit tints its cell once (`data-confirmed`, styles.css `cell-confirmed`).
describe("a confirmed edit", () => {
  const listed = { ...saved, values: { f_name: "Dispand", f_note: "Agents" } };
  const deferred = () => {
    let resolve!: (row: typeof saved) => void;
    const promise = new Promise<typeof saved>((r) => (resolve = r));
    return { promise, resolve };
  };
  const tinted = () => [...document.querySelectorAll("[data-confirmed]")].map((s) => s.closest("td")?.getAttribute("data-field"));
  const open = async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = setup([text("f_name", "Name"), text("f_note", "Note")], undefined, undefined, client, [listed]);
    await screen.findByText("Agents");
    return { user, client };
  };
  const edit = async (user: ReturnType<typeof setup>, value: string) => {
    await user.click(screen.getByRole("gridcell", { name: /Agents|Notes|Later|Again/ }));
    await user.keyboard(`${value}{Enter}`);
  };

  test("is tinted once the server confirms it, never on load", async () => {
    const { user } = await open();
    expect(tinted()).toEqual([]);
    fake.rows.update.mockResolvedValue({ ...listed, values: { ...listed.values, f_note: "Notes" } });
    await edit(user, "Notes");
    await waitFor(() => expect(tinted()).toEqual(["Note"]));
    // The row stays where it is and keeps the keyboard.
    expect(cells().map((c) => c.textContent)).toEqual(["Dispand", "Notes"]);
    expect(document.activeElement).toBe(screen.getByRole("grid"));
  });

  test("superseded by a later edit of the cell, only the later one is tinted", async () => {
    const { user } = await open();
    const first = deferred();
    const second = deferred();
    fake.rows.update.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await edit(user, "Notes");
    await edit(user, "Later");
    first.resolve({ ...listed, values: { ...listed.values, f_note: "Notes" } });
    await waitFor(() => expect(fake.rows.update).toHaveBeenCalledTimes(2));
    expect(tinted()).toEqual([]);
    second.resolve({ ...listed, values: { ...listed.values, f_note: "Later" } });
    await waitFor(() => expect(tinted()).toEqual(["Note"]));
  });

  test("a reread that began before the confirmation leaves it untinted, and one after clears the tint", async () => {
    const { user, client } = await open();
    const pending = deferred();
    fake.rows.update.mockReturnValueOnce(pending.promise);
    await edit(user, "Notes");
    await user.keyboard("{Escape}");
    fake.rows.list.mockResolvedValue(page([{ ...listed, values: { ...listed.values, f_note: "Notes" } }]));
    void client.invalidateQueries();
    pending.resolve({ ...listed, values: { ...listed.values, f_note: "Notes" } });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(tinted()).toEqual([]);

    fake.rows.update.mockResolvedValue({ ...listed, values: { ...listed.values, f_note: "Again" } });
    await edit(user, "Again");
    await waitFor(() => expect(tinted()).toEqual(["Note"]));
    await user.keyboard("{Escape}");
    await client.invalidateQueries();
    await waitFor(() => expect(tinted()).toEqual([]));
  });
});

test("with reduced motion a confirmed edit gets no tint: the value is the confirmation", async () => {
  const media = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: query.includes("reduce"), addEventListener: () => {}, removeEventListener: () => {} })) as never;
  try {
    const listed = { ...saved, values: { f_name: "Dispand", f_note: "Agents" } };
    const user = setup([text("f_name", "Name"), text("f_note", "Note")], undefined, undefined, undefined, [listed]);
    fake.rows.update.mockResolvedValue({ ...listed, values: { ...listed.values, f_note: "Notes" } });
    await user.click(await screen.findByRole("gridcell", { name: "Agents" }));
    await user.keyboard("Notes{Enter}");
    await waitFor(() => expect(fake.rows.update).toHaveBeenCalledOnce());
    await waitFor(() => expect(cells().map((c) => c.textContent)).toEqual(["Dispand", "Notes"]));
    expect(document.querySelector("[data-confirmed]")).toBeNull();
  } finally {
    window.matchMedia = media;
  }
});

test("a click elsewhere keeps the editor open on a value that doesn't fit, until it is fixed or cancelled", async () => {
  const amount: FieldSchema = { id: "f_amount", name: "Amount", type: "number", choices: [] };
  const done: FieldSchema = { id: "f_done", name: "Done", type: "checkbox", choices: [] };
  // The first field is its row's header, not a cell.
  const user = setup([text("f_name", "Name"), amount, done], undefined, undefined, undefined, [{ ...saved, values: { f_name: "Row", f_amount: 5 } }]);
  fake.rows.update.mockResolvedValue({ ...saved, values: { f_amount: 1234 } });
  const [cell, other] = await screen.findAllByRole("gridcell");
  await user.dblClick(cell!);
  const editor = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Amount" });
  await user.clear(editor());
  await user.keyboard("1,234");
  await user.dblClick(other!);
  await user.click(screen.getByRole("button", { name: "New row" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(editor().value).toBe("1,234");
  expect(screen.getByRole("alert").textContent).toContain("can be read two ways");
  // Back in the editor, to fix it; nothing was saved, the cell clicked included.
  expect(document.activeElement).toBe(editor());
  expect(fake.rows.update).not.toHaveBeenCalled();
  await user.clear(editor());
  await user.keyboard("1234");
  await user.click(other!);
  expect(fake.rows.update.mock.calls[0]![0]).toEqual({ id: "row_1", values: { f_amount: 1234 } });
  expect(screen.queryByRole("textbox", { name: "Amount" })).toBeNull();
});

test("a value that doesn't fit stays in the editor of the first column too", async () => {
  const amount: FieldSchema = { id: "f_amount", name: "Amount", type: "number", choices: [] };
  const user = setup([amount, text("f_name", "Name")], undefined, undefined, undefined, [{ ...saved, values: { f_amount: 5, f_name: "Row" } }]);
  await user.dblClick(await screen.findByRole("rowheader", { name: "5" }));
  const editor = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Amount" });
  await user.clear(editor());
  await user.keyboard("1,234");
  await user.click(await screen.findByRole("gridcell", { name: "Row" }));
  expect(editor().value).toBe("1,234");
  expect(fake.rows.update).not.toHaveBeenCalled();
});

// The rows, the sort and the fields can change under an open editor: what was typed never reaches another cell.
describe("a value that doesn't fit, still in its editor", () => {
  const amount: FieldSchema = { id: "f_amount", name: "Amount", type: "number", choices: [] };
  const count: FieldSchema = { id: "f_count", name: "Count", type: "number", choices: [] };
  const name = text("f_name", "Name");
  const row = (id: string, n: number) => ({ ...saved, id, values: { f_name: `Row ${n}`, f_amount: n, f_count: n * 10 } });
  const [nine, five] = [row("row_a", 9), row("row_b", 5)];
  const editor = () => screen.queryByRole<HTMLInputElement>("textbox", { name: "Amount" });
  const cells = () => screen.getAllByRole("gridcell").map((c) => c.getAttribute("data-field"));

  /** The grid with its query in state, as the page keeps it in the URL; 1,234 is typed in the cell of `at`, then left. */
  async function typed(at: string) {
    fake.rows.list.mockImplementation(async (input) => page(input.query?.sort?.length ? [five, nine] : [nine, five]));
    fake.rows.stream.mockImplementation(idleStream as never);
    fake.rows.update.mockResolvedValue(nine);
    let change!: (next: { sorted?: boolean; fields?: FieldSchema[] }) => void;
    function Page() {
      const [state, setState] = useState<{ fields: FieldSchema[]; query: RowQuery }>({ fields: [name, amount, count], query: { sort: [], filters: [] } });
      change = ({ sorted, fields }) =>
        setState((s) => ({ fields: fields ?? s.fields, query: sorted ? { sort: [{ fieldId: "f_amount", dir: "asc" }], filters: [] } : s.query }));
      const onQueryChange = (query: RowQuery) => setState((s) => ({ ...s, query }));
      return (
        <Grid
          tableId="tbl_1"
          personId="user_1"
          name="Projects"
          fields={state.fields}
          onSchemaChanged={() => {}}
          query={state.query}
          onQueryChange={onQueryChange}
          onOpenRow={() => {}}
        />
      );
    }
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>,
    );
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(await screen.findByRole("gridcell", { name: at }));
    await user.keyboard("1,234");
    return { user, change: (next: Parameters<typeof change>[0]) => act(() => change(next)) };
  }

  test.each(["Sort", "Filter"])("is gone back to when %s is clicked, which opens once it is cancelled", async (name) => {
    const { user } = await typed("9");
    await user.click(screen.getByRole("button", { name }));
    expect(screen.queryByRole("button", { name: `Add ${name.toLowerCase()}` })).toBeNull();
    expect(editor()?.value).toBe("1,234");
    expect(document.activeElement).toBe(editor());
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name }));
    expect(screen.getByRole("button", { name: `Add ${name.toLowerCase()}` })).toBeTruthy();
    expect(fake.rows.update).not.toHaveBeenCalled();
  });

  test("is dropped when the page's address changes the sort, and saved in no row", async () => {
    const { user, change } = await typed("9");
    change({ sorted: true });
    await waitFor(() => expect(screen.getAllByRole("gridcell").map((c) => c.textContent)).toEqual(["5", "50", "9", "90"]));
    await user.click(screen.getByRole("gridcell", { name: "90" }));
    expect(editor()).toBeNull();
    expect(fake.rows.update).not.toHaveBeenCalled();
  });

  test("follows its field when the field moves", async () => {
    const { user, change } = await typed("9");
    change({ fields: [name, count, amount] });
    expect(cells()).toEqual(["Count", "Amount", "Count", "Amount"]);
    expect(editor()?.value).toBe("1,234");
    await user.clear(editor()!);
    await user.keyboard("1234{Enter}");
    expect(fake.rows.update.mock.calls.map(([input]) => input)).toEqual([{ id: "row_a", values: { f_amount: 1234 } }]);
  });

  test("is dropped with its field", async () => {
    const { user, change } = await typed("9");
    change({ fields: [name, count] });
    expect(screen.queryByRole("textbox")).toBeNull();
    await user.click(screen.getByRole("gridcell", { name: "50" }));
    expect(fake.rows.update).not.toHaveBeenCalled();
  });

  test("follows its row when a row above is deleted", async () => {
    const { user } = await typed("5");
    fake.rows.delete.mockResolvedValue({ deleted: 1 } as never);
    await user.click(screen.getAllByRole("checkbox")[1]!);
    await user.click(screen.getByRole("button", { name: /Delete 1 row/ }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(cells()).toEqual(["Amount", "Count"]));
    expect(editor()?.value).toBe("1,234");
    await user.clear(editor()!);
    await user.keyboard("1234{Enter}");
    expect(fake.rows.update.mock.calls.map(([input]) => input)).toEqual([{ id: "row_b", values: { f_amount: 1234 } }]);
  });
});

describe("rows read again while a cell is edited", () => {
  const row = (id: string, name: string) => ({ ...saved, id, values: { f_name: name } });
  const [first, second, third] = [row("row_1", "Zinc"), row("row_2", "Copper"), row("row_3", "Iron")];
  const open = async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = setup([text("f_name", "Name")], undefined, undefined, client, [first, second, third]);
    await user.click(await screen.findByRole("rowheader", { name: "Copper" }));
    return { user, client };
  };
  const shown = () => cells().map((c) => c.getAttribute("aria-selected") + ":" + c.textContent);

  test("the edit stays on its row when a row above it goes", async () => {
    const { user, client } = await open();
    await user.keyboard("T");
    fake.rows.list.mockResolvedValue(page([second, third]));
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(cells()).toHaveLength(2));
    fake.rows.update.mockResolvedValue(row("row_2", "Tin"));
    await user.keyboard("in{Enter}");
    await waitFor(() => expect(fake.rows.update).toHaveBeenCalledExactlyOnceWith({ id: "row_2", values: { f_name: "Tin" } }));
  });

  test("the cell is left when its own row goes, so no other row takes its place", async () => {
    const { user, client } = await open();
    await user.keyboard("T");
    fake.rows.list.mockResolvedValue(page([first, third]));
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(shown()).toEqual(["false:Zinc", "false:Iron"]));
    expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
    // Back in the list, the row isn't edited again from the first character typed.
    fake.rows.list.mockResolvedValue(page([first, second, third]));
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(shown()).toEqual(["false:Zinc", "false:Copper", "false:Iron"]));
  });

  test("coming back to the window or online reads nothing while a cell is selected, and reads the rows once it is left", async () => {
    const { user } = await open();
    const back = async () => {
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    try {
      const reads = fake.rows.list.mock.calls.length;
      await back();
      expect(fake.rows.list).toHaveBeenCalledTimes(reads);
      await user.keyboard("{Escape}");
      await back();
      await waitFor(() => expect(fake.rows.list.mock.calls.length).toBeGreaterThan(reads));
    } finally {
      focusManager.setFocused(undefined);
    }
  });
});

describe("deleting more rows than one call takes", () => {
  const many = Array.from({ length: 600 }, (_, i) => ({ ...saved, id: `row_${i}`, values: { f_name: `Row ${i}` } }));
  const ids = many.map((r) => r.id);
  const deleteAll = async () => {
    const user = setup([text("f_name", "Name")], undefined, undefined, undefined, many);
    await screen.findByText("Row 599");
    await user.click(screen.getByLabelText("Select all rows"));
    await user.click(screen.getByText("Delete 600 rows"));
    return { user, dialog: within(await screen.findByRole("dialog")) };
  };

  test("sends them in batches of 500", async () => {
    const { user, dialog } = await deleteAll();
    fake.rows.delete.mockResolvedValue(undefined);
    await user.click(dialog.getByText("Delete"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fake.rows.delete.mock.calls.map(([input]) => input)).toEqual([{ ids: ids.slice(0, 500) }, { ids: ids.slice(500) }]);
    await waitFor(() => expect(cells()).toEqual([]));
  });

  test("the dialog stays open while the rows are deleted, so a refusal is always seen", async () => {
    const { user, dialog } = await deleteAll();
    let refuse: () => void = () => {};
    fake.rows.delete.mockReturnValueOnce(new Promise((_, reject) => (refuse = () => reject(new Error("a row has children")))) as never);
    await user.click(dialog.getByText("Delete"));
    await waitFor(() => expect(fake.rows.delete).toHaveBeenCalledOnce());
    await user.click(dialog.getByText("Cancel"));
    await user.keyboard("{Escape}");
    await act(async () => refuse());
    expect((await screen.findByRole("alert", {}, { timeout: 2_000 })).textContent).toBe("Could not delete the rows: a row has children");
    await user.click(dialog.getByText("Cancel"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("a batch refused says why in the dialog, and the rows already deleted are gone", async () => {
    const { user, dialog } = await deleteAll();
    fake.rows.delete.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("a row has children"));
    await user.click(dialog.getByText("Delete"));
    expect((await dialog.findByRole("alert")).textContent).toBe("Could not delete the rows: a row has children");
    expect(dialog.getByText("Delete 100 rows?")).toBeTruthy();
    expect(cells()).toHaveLength(100);
    // Opened again, it starts without the last reason.
    await user.click(dialog.getByText("Cancel"));
    await user.click(await screen.findByText("Delete 100 rows"));
    expect(within(await screen.findByRole("dialog")).queryByRole("alert")).toBeNull();
  });
});

describe("from the keyboard and to a screen reader", () => {
  const row = (id: string, name: string | null, note: string) => ({ ...saved, id, values: { f_name: name, f_note: note } });
  const open = async (rows = [row("row_1", "Zinc", "Metal"), row("row_2", "Copper", "Wire"), row("row_3", null, "Blank")]) => {
    const user = setup([text("f_name", "Name"), text("f_note", "Note")], undefined, undefined, undefined, rows);
    if (rows.length > 0) await screen.findByText("Metal");
    const grid = screen.getByRole("grid");
    act(() => grid.focus());
    return { user, grid };
  };
  /** The cell the grid tells a screen reader it is on, checked against the outlined one. */
  const activeText = () => {
    const id = screen.getByRole("grid").getAttribute("aria-activedescendant");
    const active = id === null ? null : document.getElementById(id);
    expect(cells().filter((c) => c.getAttribute("aria-selected") === "true")).toEqual(active ? [active] : []);
    return active?.textContent;
  };

  test.each(["ArrowDown", "ArrowRight", "Home", "Enter", "F2"])("%s selects the first cell when none is, without editing it", async (key) => {
    const { user } = await open();
    expect(activeText()).toBeUndefined();
    await user.keyboard(`{${key}}`);
    expect(activeText()).toBe("Zinc");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  test.each(["Enter", "F2"])("the active cell follows the keys, and %s edits it", async (edit) => {
    const { user } = await open();
    await user.keyboard("{ArrowDown}{ArrowDown}{End}");
    expect(activeText()).toBe("Wire");
    await user.keyboard("{Home}");
    expect(activeText()).toBe("Copper");
    await user.keyboard("{Control>}{End}{/Control}");
    expect(activeText()).toBe("Blank");
    await user.keyboard("{PageUp}");
    expect(activeText()).toBe("Metal");
    await user.keyboard(`{${edit}}`);
    expect(screen.getByRole("textbox", { name: "Note" })).toHaveProperty("value", "Metal");
    await user.keyboard("{Escape}{Escape}");
    expect(activeText()).toBeUndefined();
  });

  test("Tab leaves the grid's cells alone until one is selected, and Alt+Left stays the browser's", async () => {
    const { user, grid } = await open();
    await user.keyboard("{Alt>}{ArrowLeft}{/Alt}");
    expect(activeText()).toBeUndefined();
    await user.tab();
    expect(activeText()).toBeUndefined();
    expect(document.activeElement).not.toBe(grid);
  });

  test("a grid without rows has no cell to select", async () => {
    const { user } = await open([]);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(activeText()).toBeUndefined();
  });

  test("each row is named by its first field, in its header and its controls", async () => {
    await open();
    expect(screen.getAllByRole("rowheader").map((c) => c.textContent)).toEqual(["Zinc", "Copper", ""]);
    const names = ["Zinc", "Copper", "Untitled"];
    expect(screen.getAllByRole("button", { name: /^Open row/ }).map((b) => b.getAttribute("aria-label"))).toEqual(names.map((n) => `Open row: ${n}`));
    expect(screen.getAllByRole("checkbox", { name: /^Select row/ }).map((b) => b.getAttribute("aria-label"))).toEqual(names.map((n) => `Select row: ${n}`));
  });

  test.each([
    ["checkbox", "Select row: Copper"],
    ["button", "Open row: Copper"],
  ])("the %s of a row keeps the focus when the rows are read again", async (role, name) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    setup([text("f_name", "Name"), text("f_note", "Note")], undefined, undefined, client, [row("row_1", "Zinc", "Metal"), row("row_2", "Copper", "Wire")]);
    const control = await screen.findByRole(role, { name });
    act(() => control.focus());
    fake.rows.list.mockResolvedValue(page([row("row_1", "Zinc", "Alloy"), row("row_2", "Copper", "Wire")]));
    await act(() => client.invalidateQueries());
    await screen.findByText("Alloy");
    expect(document.activeElement).toBe(control);
  });

  test("a row whose first field is a long text is named by its first line, as the grid shows it", async () => {
    const notes: FieldSchema = { id: "f_notes", name: "Notes", type: "long-text", choices: [] };
    setup([notes], undefined, undefined, undefined, [{ ...saved, values: { f_notes: "Call Ada\nShe asked for a quote.\nThen write to her." } }]);
    expect((await screen.findByRole("rowheader")).textContent).toBe("Call Ada");
    expect(screen.getByRole("button", { name: /^Open row/ }).getAttribute("aria-label")).toBe("Open row: Call Ada");
    expect(screen.getByRole("checkbox", { name: /^Select row/ }).getAttribute("aria-label")).toBe("Select row: Call Ada");
  });

  test("a row whose first field is a reference is named by the row it points to", async () => {
    const client: FieldSchema = { id: "f_client", name: "Client", type: "reference", choices: [], referencesTableId: "tbl_clients" };
    fake.rows.stream.mockResolvedValue((async function* () {})());
    fake.rows.list.mockResolvedValue({
      ...page([{ ...saved, values: { f_client: "row_ada" } }]),
      references: { row_ada: { label: "Ada", tableId: "tbl_clients" } },
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Grid
          tableId="tbl_1"
          personId="user_1"
          name="Projects"
          fields={[client]}
          onSchemaChanged={() => {}}
          query={{ sort: [], filters: [] }}
          onQueryChange={() => {}}
          onOpenRow={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("button", { name: "Open row: Ada" })).toBeTruthy();
  });

  // Keyed by type, so a new field type doesn't compile until it says how it names a row.
  const long = `Call Ada\n${"She asked for a quote. ".repeat(40)}`;
  const firsts: Record<FieldType, { value: Cell; shown: string; name: string }[]> = {
    text: [
      { value: "Zinc", shown: "Zinc", name: "Zinc" },
      { value: "   ", shown: "   ", name: "Untitled" },
    ],
    "long-text": [{ value: long, shown: "Call Ada", name: "Call Ada" }],
    number: [{ value: 0, shown: "0", name: "0" }],
    checkbox: [
      { value: true, shown: "", name: "Untitled" },
      { value: false, shown: "", name: "Untitled" },
    ],
    date: [{ value: "2026-03-01", shown: "2026-03-01", name: "2026-03-01" }],
    url: [{ value: "https://example.com/a", shown: "https://example.com/a", name: "https://example.com/a" }],
    attachment: [
      { value: ["att_quote", "att_gone"], shown: "quote.pdfFile", name: "quote.pdf, File" },
      { value: [], shown: "", name: "Untitled" },
    ],
    "single-select": [
      { value: "c_dispand", shown: "Dispand", name: "Dispand" },
      { value: "c_gone", shown: "", name: "Untitled" },
    ],
    reference: [
      { value: "row_long", shown: long, name: "Call Ada" },
      { value: "row_gone", shown: "row_gone", name: "row_gone" },
    ],
  };
  test.each(Object.entries(firsts).flatMap(([type, cases]) => cases.map((c) => ({ type: type as FieldType, ...c }))))(
    "a row whose first field is a $type holding $value is named as the grid shows it",
    async ({ type, value, shown, name }) => {
      const first: FieldSchema = { id: "f_first", name: "First", type, choices: type === "single-select" ? project.choices : [] };
      fake.rows.list.mockResolvedValueOnce({
        ...page([{ ...saved, values: { f_first: value } }]),
        attachments: { att_quote: { id: "att_quote", name: "quote.pdf", mime: "application/pdf", size: 1, image: false } },
        references: { row_long: { label: long, tableId: "tbl_clients" } },
      });
      setup([first]);
      expect((await screen.findByRole("rowheader")).textContent).toBe(shown);
      expect(screen.getByRole("button", { name: /^Open row/ }).getAttribute("aria-label")).toBe(`Open row: ${name}`);
      expect(screen.getByRole("checkbox", { name: /^Select row/ }).getAttribute("aria-label")).toBe(`Select row: ${name}`);
    },
  );
});

test("Download CSV reads every row the view shows, page by page, and saves them as a file named after the table", async () => {
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ ...saved, id: `row_${from + i}`, values: { f_name: `R${from + i}` } }));
  const user = setup([text("f_name", "Name")], undefined, undefined, undefined, rows(0, 2));
  fake.rows.list.mockReset();
  fake.rows.list
    .mockResolvedValueOnce({ rows: rows(0, 500), total: 501, attachments: {}, references: {} })
    .mockResolvedValueOnce({ rows: rows(500, 1), total: 501, attachments: {}, references: {} });
  const blobs: Blob[] = [];
  URL.createObjectURL = vi.fn((blob: Blob) => (blobs.push(blob), "blob:csv"));
  URL.revokeObjectURL = vi.fn();
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.download).toBe("Projects.csv");
  });

  await user.click(await screen.findByRole("button", { name: "Download" }));
  await user.click(await screen.findByRole("menuitem", { name: "CSV (.csv)" }));

  await waitFor(() => expect(click).toHaveBeenCalledOnce());
  expect(fake.rows.list).toHaveBeenNthCalledWith(2, { tableId: "tbl_1", query: { sort: [], filters: [] }, offset: 500, limit: 500 });
  // The byte order mark that tells Excel the file is UTF-8 (`text()` drops it when it decodes).
  expect([...new Uint8Array(await blobs[0]!.arrayBuffer()).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const lines = (await blobs[0]!.text()).split("\r\n");
  expect(lines[0]).toBe("Name");
  expect(lines).toHaveLength(503);
  expect(lines[501]).toBe("R500");
});

test("the Download menu is a menu button: Enter opens it, arrows move, Enter picks Excel, Escape returns focus", async () => {
  const user = setup([text("f_name", "Name")]);
  const button = await screen.findByRole("button", { name: "Download" });
  expect(button.getAttribute("aria-haspopup")).toBe("menu");
  button.focus();
  await user.keyboard("{Enter}");
  expect(await screen.findAllByRole("menuitem")).toHaveLength(2);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(document.activeElement).toBe(button);

  const blobs: Blob[] = [];
  URL.createObjectURL = vi.fn((blob: Blob) => (blobs.push(blob), "blob:x"));
  URL.revokeObjectURL = vi.fn();
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.download).toBe("Projects.xlsx");
  });
  await user.keyboard("{Enter}");
  await screen.findByRole("menu");
  await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
  await waitFor(() => expect(click).toHaveBeenCalledOnce());
  // An Excel file is a zip.
  expect([...new Uint8Array(await blobs[0]!.arrayBuffer()).slice(0, 2)]).toEqual([0x50, 0x4b]);
});

test("after picking a format focus is back on the Download button, and a failed build re-enables it and says so", async () => {
  const user = setup([text("f_name", "Name")]);
  const button = await screen.findByRole("button", { name: "Download" });
  URL.createObjectURL = vi.fn(() => "blob:x");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  await user.click(button);
  await user.click(await screen.findByRole("menuitem", { name: "CSV (.csv)" }));
  await waitFor(() => expect(document.activeElement).toBe(button));

  fake.rows.list.mockRejectedValueOnce(new Error("boom"));
  await user.click(button);
  await user.click(await screen.findByRole("menuitem", { name: "Excel (.xlsx)" }));
  expect(await screen.findByText(/boom/)).toBeTruthy();
  expect((button as HTMLButtonElement).disabled).toBe(false);
  await waitFor(() => expect(document.activeElement).toBe(button));

  // Focus moved elsewhere while the file builds stays there.
  let finish = () => {};
  fake.rows.list.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve(page([])))));
  await user.click(button);
  await user.click(await screen.findByRole("menuitem", { name: "CSV (.csv)" }));
  const grid = screen.getByRole("grid");
  act(() => grid.focus());
  act(() => finish());
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  expect(document.activeElement).toBe(grid);
});

const payer: FieldSchema = { id: "f_payer", name: "Payer", type: "reference", choices: [], referencesTableId: "tbl_2" };
const hiddenLink = { id: "row_1", tableId: "tbl_1", values: { f_payer: "row_secret" }, createdAt: new Date(), updatedAt: new Date() };

test("a link to a row of a table only managers open can't be edited or cleared, by mouse or keyboard", async () => {
  fake.rows.list.mockResolvedValueOnce({
    ...page([hiddenLink]),
    references: { row_secret: { label: "", tableId: "tbl_2", managersOnly: true, hidden: true } },
  });
  const user = setup([payer], undefined, undefined, undefined, [hiddenLink]);
  const cell = (await screen.findByText("Hidden row")).closest("td")!;
  expect(cell.getAttribute("aria-readonly")).toBe("true");
  await user.click(cell);
  await user.click(cell);
  await user.dblClick(cell);
  expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  await user.keyboard("{Enter}");
  expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  await user.keyboard("{Backspace}{Delete}");
  expect(fake.rows.update).not.toHaveBeenCalled();
  expect(screen.getByText("Hidden row")).toBeTruthy();
});

test("a table refused while a cell is selected is read again at once", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // The tab's one stream, still open from the test before, closes once no table is watched.
  await new Promise((resolve) => setTimeout(resolve, REOPEN_MS * 2));
  let refuse!: (error: Error) => void;
  fake.rows.stream.mockResolvedValueOnce(
    (async function* () {
      await new Promise((_, reject) => (refuse = reject));
      yield* [];
    })() as never,
  );
  const user = setup([text("f_name", "Name")], undefined, undefined, client, [saved]);
  await user.click(await screen.findByText("Dispand"));
  await waitFor(() => expect(refuse).toBeTruthy());
  const invalidate = vi.spyOn(client, "invalidateQueries");
  refuse(Object.assign(new Error("gone"), { code: "NOT_FOUND" }));
  await waitFor(() => expect(invalidate.mock.calls.map(([filters]) => (filters!.queryKey as string[][])[0]!.join("."))).toContain("tables.get"));
});
