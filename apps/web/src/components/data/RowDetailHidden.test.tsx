// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import type { FieldSchema } from "@dispand/domain/data/fields";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { rowView } = await import("../../test/fixtures.ts");
const { RowDetail } = await import("./RowDetail.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const fields: FieldSchema[] = [
  { id: "f_payer", name: "Payer", type: "reference", choices: [], referencesTableId: "tbl_2" },
  { id: "f_note", name: "Note", type: "text", choices: [] },
];
const row = {
  ...rowView({ id: "row_1", tableId: "tbl_1", values: { f_payer: "row_secret", f_note: "Late" } }),
  fields: [],
  attachments: {},
  references: { row_secret: { label: "", tableId: "tbl_2", managersOnly: true as const, hidden: true as const } },
};

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RowDetail tableId="tbl_1" rowId="row_1" fields={fields} onClose={() => {}} />
    </QueryClientProvider>,
  );
  return client;
}

test("a link to a row of a table only managers open reads Hidden row, the panel's title too, with nothing to clear it", async () => {
  fake.rows.get.mockResolvedValue(row);
  mount();
  const payer = await screen.findByRole("region", { name: "Payer" });
  expect(within(payer).getByText("Hidden row")).toBeTruthy();
  expect(within(payer).queryByRole("button")).toBeNull();
  expect(screen.getByRole("heading", { name: "Hidden row" })).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Note" }).value).toBe("Late");
});

test("a row refused once it is open shows none of what it held", async () => {
  fake.rows.get.mockResolvedValue(row);
  const client = mount();
  expect(await screen.findByDisplayValue("Late")).toBeTruthy();
  fake.rows.get.mockRejectedValue(Object.assign(new Error("gone"), { code: "NOT_FOUND" }));
  await act(async () => {
    await client.refetchQueries();
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(screen.queryByDisplayValue("Late")).toBeNull();
  expect(screen.queryByRole("region", { name: "Payer" })).toBeNull();
});
