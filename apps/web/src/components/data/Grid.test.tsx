// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import type { FieldSchema } from "@dispand/domain/data/fields";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, configure, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Outputs = import("../../test/fake-api.ts").Outputs;
// The header's field menus have their own tests.
vi.mock("./FieldMenu.tsx", () => ({ FieldMenu: () => null }));
vi.mock("./NewFieldPopover.tsx", () => ({ NewFieldPopover: () => null }));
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
  fake.rows.stream.mockResolvedValue((async function* () {})());
  render(
    <QueryClientProvider client={client}>
      <Grid
        tableId="tbl_1"
        name="Projects"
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
  await waitFor(() => expect(screen.getAllByRole("gridcell").map((c) => c.textContent)).toEqual(["Dispand", "Agents"]));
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
  expect(screen.getAllByRole("gridcell").map((c) => c.textContent)).toEqual(["Dispand"]);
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
  const tinted = () => [...document.querySelectorAll("[data-confirmed]")].map((s) => s.closest("[role=gridcell]")?.getAttribute("data-field"));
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
    expect(screen.getAllByRole("gridcell").map((c) => c.textContent)).toEqual(["Dispand", "Notes"]);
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
    await waitFor(() => expect(screen.getAllByRole("gridcell").map((c) => c.textContent)).toEqual(["Dispand", "Notes"]));
    expect(document.querySelector("[data-confirmed]")).toBeNull();
  } finally {
    window.matchMedia = media;
  }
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

  await user.click(await screen.findByRole("button", { name: "Download CSV" }));

  await waitFor(() => expect(click).toHaveBeenCalledOnce());
  expect(fake.rows.list).toHaveBeenNthCalledWith(2, { tableId: "tbl_1", query: { sort: [], filters: [] }, offset: 500, limit: 500 });
  // The byte order mark that tells Excel the file is UTF-8 (`text()` drops it when it decodes).
  expect([...new Uint8Array(await blobs[0]!.arrayBuffer()).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const lines = (await blobs[0]!.text()).split("\r\n");
  expect(lines[0]).toBe("Name");
  expect(lines).toHaveLength(503);
  expect(lines[501]).toBe("R500");
});
