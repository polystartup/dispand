// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { DataWidgetForm } = await import("./DataWidgetForm.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const table = {
  id: "tbl_1",
  name: "Projects",
  primitive: false,
  parent: null,
  managersOnly: false,
  fields: [
    { id: "f_name", tableId: "tbl_1", name: "Name", type: "text" as const, choices: [], position: 0, referencesTableId: null },
    { id: "f_files", tableId: "tbl_1", name: "Price", type: "attachment" as const, choices: [], position: 1, referencesTableId: null },
  ],
};

function submitWith(kind: "grid" | "table", config: { fieldIds: string[]; coverFieldId?: string; sort?: { fieldId: string; dir: "asc" | "desc" } }) {
  fake.tables.list.mockResolvedValue([
    { id: "tbl_1", name: "Projects", managersOnly: false, primitive: false, plugin: null, rowCount: 0, updatedAt: new Date() },
  ]);
  fake.tables.get.mockResolvedValue(table);
  const onSubmit = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DataWidgetForm kind={kind} initial={{ tableId: "tbl_1", config }} submitLabel="Save" pending={false} onSubmit={onSubmit} />
    </QueryClientProvider>,
  );
  return onSubmit;
}

test("a grid whose cover field was deleted saves without it", async () => {
  const onSubmit = submitWith("grid", { fieldIds: ["f_name"], coverFieldId: "f_deleted" });
  await screen.findAllByText("Name");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(onSubmit).toHaveBeenCalledWith({ tableId: "tbl_1", config: { fieldIds: ["f_name"] } });
});

test("a table whose sort field was deleted saves without it", async () => {
  const onSubmit = submitWith("table", { fieldIds: ["f_name"], sort: { fieldId: "f_deleted", dir: "desc" } });
  await screen.findAllByText("Name");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(onSubmit).toHaveBeenCalledWith({ tableId: "tbl_1", config: { fieldIds: ["f_name"] } });
});

test("a table whose sort field became a files field saves without it", async () => {
  const onSubmit = submitWith("table", { fieldIds: ["f_name"], sort: { fieldId: "f_files", dir: "asc" } });
  await screen.findAllByText("Name");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(onSubmit).toHaveBeenCalledWith({ tableId: "tbl_1", config: { fieldIds: ["f_name"] } });
});

test("a grid whose cover field is still a files field keeps it", async () => {
  const onSubmit = submitWith("grid", { fieldIds: ["f_name"], coverFieldId: "f_files" });
  await screen.findAllByText("Name");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(onSubmit).toHaveBeenCalledWith({ tableId: "tbl_1", config: { fieldIds: ["f_name"], coverFieldId: "f_files" } });
});

test("a table whose sort field is still sortable keeps it", async () => {
  const onSubmit = submitWith("table", { fieldIds: ["f_name"], sort: { fieldId: "f_name", dir: "desc" } });
  await screen.findAllByText("Name");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(onSubmit).toHaveBeenCalledWith({ tableId: "tbl_1", config: { fieldIds: ["f_name"], sort: { fieldId: "f_name", dir: "desc" } } });
});
