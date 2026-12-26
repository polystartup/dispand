// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, configure, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { rowView } = await import("../../test/fixtures.ts");
const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>, useNavigate: () => navigate }));
const { TableWidget } = await import("./TableWidget.tsx");

// A file's first render loads its components cold: on a busy machine its first wait takes over
// Testing Library's default 1 s.
configure({ asyncUtilTimeout: 20_000 });

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const table = {
  id: "tbl_1",
  name: "Projects",
  primitive: false,
  managersOnly: false,
  parent: null,
  fields: [
    { id: "f_name", tableId: "tbl_1", name: "Name", type: "text" as const, choices: [], position: 0, referencesTableId: null },
    { id: "f_cover", tableId: "tbl_1", name: "Cover", type: "attachment" as const, choices: [], position: 1, referencesTableId: null },
  ],
};

test("a table shows a row per record, an image as its thumbnail, and opens a row on Enter", async () => {
  fake.tables.get.mockResolvedValue(table);
  const row = rowView({ tableId: "tbl_1", values: { f_name: "Dispand", f_cover: ["att_1"] } });
  fake.rows.list.mockResolvedValue({
    rows: [row],
    total: 1,
    attachments: { att_1: { id: "att_1", name: "cover.png", mime: "image/png", size: 10, image: true } },
    references: {},
  });
  fake.rows.stream.mockResolvedValue((async function* () {})());
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TableWidget
        widget={{ id: "w1", pageId: "p", type: "table", title: "Projects", tableId: "tbl_1", config: { fieldIds: ["f_name", "f_cover"] }, layout: {} } as never}
        editing={false}
      />
    </QueryClientProvider>,
  );
  const name = await screen.findByText("Dispand");
  expect(screen.getByRole("img", { name: "cover.png" }).getAttribute("src")).toBe("/files/att_1");
  fireEvent.keyDown(name.closest("tr")!, { key: "Enter" });
  expect(navigate).toHaveBeenCalledOnce();
});

test("a table shows the label of a linked row, not its id", async () => {
  fake.tables.get.mockResolvedValue({
    ...table,
    fields: [{ id: "f_client", tableId: "tbl_1", name: "Client", type: "reference" as const, choices: [], position: 0, referencesTableId: "tbl_2" }],
  });
  fake.rows.list.mockResolvedValue({
    rows: [rowView({ tableId: "tbl_1", values: { f_client: "row_9" } })],
    total: 1,
    attachments: {},
    references: { row_9: { tableId: "tbl_2", label: "Acme" } },
  });
  fake.rows.stream.mockResolvedValue((async function* () {})());
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TableWidget
        widget={{ id: "w1", pageId: "p", type: "table", title: "Projects", tableId: "tbl_1", config: { fieldIds: ["f_client"] }, layout: {} } as never}
        editing={false}
      />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Acme")).toBeTruthy();
  expect(screen.queryByText("row_9")).toBeNull();
});

test("a table says it is loading until its rows are read", async () => {
  fake.tables.get.mockResolvedValue(table);
  fake.rows.list.mockReturnValue(new Promise(() => {}));
  fake.rows.stream.mockResolvedValue((async function* () {})());
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TableWidget
        widget={{ id: "w1", pageId: "p", type: "table", title: "Projects", tableId: "tbl_1", config: { fieldIds: ["f_name"] }, layout: {} } as never}
        editing={false}
      />
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/Loading/)).toBeTruthy();
});

test("a table widget on a table only managers open says the page uses one, and shows no rows", async () => {
  fake.tables.get.mockRejectedValue(Object.assign(new Error("gone"), { code: "NOT_FOUND" }));
  fake.rows.list.mockResolvedValue({ rows: [], total: 0, attachments: {}, references: {} });
  fake.rows.stream.mockResolvedValue((async function* () {})());
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TableWidget
        widget={
          { id: "w1", pageId: "p", type: "table", title: "", tableId: "managers-only", managersOnly: true, config: { fieldIds: [] }, layout: {} } as never
        }
        editing={false}
      />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("This page uses a table only managers can open.")).toBeTruthy();
  expect(screen.queryByText("This table no longer exists.")).toBeNull();
});

const widgetOf = (tableId: string, fieldIds: string[]) =>
  ({ id: "w1", pageId: "p", type: "table", title: "Projects", tableId, config: { fieldIds }, layout: {} }) as never;

test("a table widget drops the rows it holds once its table is refused, and reads its page again", async () => {
  fake.tables.get.mockResolvedValue(table);
  fake.rows.list.mockResolvedValue({ rows: [rowView({ tableId: "tbl_1", values: { f_name: "Dispand" } })], total: 1, attachments: {}, references: {} });
  fake.rows.stream.mockResolvedValue((async function* () {})());
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      <TableWidget widget={widgetOf("tbl_1", ["f_name"])} editing={false} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Dispand")).toBeTruthy();
  fake.tables.get.mockRejectedValue(Object.assign(new Error("gone"), { code: "NOT_FOUND" }));
  await act(async () => {
    await client.refetchQueries({ queryKey: [["tables"]] });
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(screen.queryByText("Dispand")).toBeNull();
  expect(screen.getByText("This table no longer exists.")).toBeTruthy();
  // The page then names the widget's table, and its title, as this person may read them.
  expect(invalidate.mock.calls.map(([filters]) => (filters!.queryKey as string[][])[0]![0])).toContain("pages");
});

test("a link in a table widget shows its row's label, and Hidden row for one of a table only managers open", async () => {
  const link = { id: "f_payer", tableId: "tbl_1", name: "Payer", type: "reference" as const, choices: [], position: 2, referencesTableId: "tbl_2" };
  fake.tables.get.mockResolvedValue({ ...table, fields: [...table.fields, link] });
  fake.rows.list.mockResolvedValue({
    rows: [rowView({ id: "r1", tableId: "tbl_1", values: { f_payer: "row_a" } }), rowView({ id: "r2", tableId: "tbl_1", values: { f_payer: "row_b" } })],
    total: 2,
    attachments: {},
    references: { row_a: { label: "Acme", tableId: "tbl_2" }, row_b: { label: "", tableId: "tbl_3", managersOnly: true, hidden: true } },
  });
  fake.rows.stream.mockResolvedValue((async function* () {})());
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TableWidget widget={widgetOf("tbl_1", ["f_payer"])} editing={false} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Acme")).toBeTruthy();
  expect(screen.getByText("Hidden row")).toBeTruthy();
  expect(screen.queryByText(/row_/)).toBeNull();
});
