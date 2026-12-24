// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { rowView } = await import("../../test/fixtures.ts");
const { CellEditor } = await import("./CellEditor.tsx");
const { CellView } = await import("./CellView.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const field = { id: "f_client", name: "Client", type: "reference" as const, choices: [], referencesTableId: "tbl_clients" };

test("a reference is picked among the rows of its table, by their first field", async () => {
  fake.tables.get.mockResolvedValue({
    id: "tbl_clients",
    name: "Clients",
    primitive: false,
    parent: null,
    managersOnly: false,
    fields: [{ id: "f_name", name: "Name", type: "text", choices: [], position: 0, tableId: "tbl_clients", referencesTableId: null }],
  });
  fake.rows.list.mockResolvedValue({
    rows: [rowView({ id: "row_ada", values: { f_name: "Ada" } }), rowView({ id: "row_bob", values: { f_name: "Bob" } }), rowView({ id: "row_nameless" })],
    total: 3,
    attachments: {},
    references: {},
  });
  const onCommit = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CellEditor field={field} value="row_ada" onCommit={onCommit} onCancel={() => {}} />
    </QueryClientProvider>,
  );
  const options = await screen.findAllByRole("option");
  expect(options.map((o) => o.textContent)).toEqual(["Ada", "Bob", "Untitled row"]);
  expect(screen.getByRole("option", { name: "Ada" }).getAttribute("aria-selected")).toBe("true");
  await userEvent.setup().click(screen.getByRole("option", { name: "Bob" }));
  expect(onCommit).toHaveBeenCalledWith("row_bob");
  expect(fake.rows.list.mock.calls[0]![0]).toMatchObject({ tableId: "tbl_clients" });
});

test("a reference cell shows the label of the row it names", () => {
  render(<CellView field={field} value="row_ada" references={{ row_ada: { label: "Ada" } }} />);
  expect(screen.getByText("Ada")).toBeTruthy();
  cleanup();
  // A row whose label isn't known: its id, not nothing.
  render(<CellView field={field} value="row_gone" references={{}} />);
  expect(screen.getByText("row_gone")).toBeTruthy();
});

const linked = { id: "f_owner", name: "Owner", type: "reference" as const, choices: [], position: 0, tableId: "tbl_clients", referencesTableId: "tbl_x" };

test("a choice whose first field is itself a link reads as that row's label, or Hidden row, never as an id", async () => {
  fake.tables.get.mockResolvedValue({ id: "tbl_clients", name: "Clients", primitive: false, parent: null, managersOnly: false, fields: [linked] });
  fake.rows.list.mockResolvedValue({
    rows: [rowView({ id: "row_1", values: { f_owner: "row_a" } }), rowView({ id: "row_2", values: { f_owner: "row_b" } })],
    total: 2,
    attachments: {},
    references: { row_a: { label: "Acme", tableId: "tbl_x" }, row_b: { label: "", tableId: "tbl_y", managersOnly: true, hidden: true } },
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CellEditor field={field} value={null} onCommit={() => {}} onCancel={() => {}} />
    </QueryClientProvider>,
  );
  expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Acme", "Hidden row"]);
});

test("the choices of a link go once its table is refused", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fake.tables.get.mockResolvedValue({
    id: "tbl_clients",
    name: "Clients",
    primitive: false,
    parent: null,
    managersOnly: false,
    fields: [{ id: "f_name", name: "Name", type: "text", choices: [], position: 0, tableId: "tbl_clients", referencesTableId: null }],
  });
  fake.rows.list.mockResolvedValue({ rows: [rowView({ id: "row_ada", values: { f_name: "Ada" } })], total: 1, attachments: {}, references: {} });
  render(
    <QueryClientProvider client={client}>
      <CellEditor field={field} value={null} onCommit={() => {}} onCancel={() => {}} />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("option", { name: "Ada" })).toBeTruthy();
  const refused = Object.assign(new Error("gone"), { code: "NOT_FOUND" });
  fake.tables.get.mockRejectedValue(refused);
  fake.rows.list.mockRejectedValue(refused);
  await act(async () => {
    await client.refetchQueries();
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(screen.queryByRole("option")).toBeNull();
});
