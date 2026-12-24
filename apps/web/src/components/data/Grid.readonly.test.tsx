// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import type { FieldSchema } from "@dispand/domain/data/fields";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, configure, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
Element.prototype.scrollIntoView = () => {};
const { Grid } = await import("./Grid.tsx");
configure({ asyncUtilTimeout: 20_000 });

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const fields: FieldSchema[] = [
  { id: "f_name", name: "Name", type: "text", choices: [] },
  { id: "f_note", name: "Note", type: "long-text", choices: [] },
];
const row = { id: "row_1", tableId: "tbl_1", values: { f_name: "Dispand", f_note: "First line\nSecond line" }, createdAt: new Date(), updatedAt: new Date() };

async function setup(language: "en" | "fr", rows = [row], onOpenRow = vi.fn()) {
  fake.rows.list.mockResolvedValue({ rows, total: rows.length, attachments: {}, references: {} });
  fake.rows.stream.mockResolvedValue((async function* () {})());
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Grid
          tableId="tbl_1"
          personId="user_1"
          fields={fields}
          onSchemaChanged={() => {}}
          query={{ sort: [], filters: [] }}
          onQueryChange={() => {}}
          onOpenRow={onOpenRow}
          readOnly
          name="Clients"
        />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return { user: userEvent.setup({ pointerEventsCheck: 0 }), onOpenRow };
}

test.each([
  { language: "en", newRow: /new row/i, region: "Clients" },
  { language: "fr", newRow: /nouvelle ligne/i, region: "Clients" },
] as const)("a $language read-only grid has no way to add, edit, delete or reshape", async ({ language, newRow, region }) => {
  const { user, onOpenRow } = await setup(language);
  // A row's first field is its header, the others grid cells.
  const cell = await screen.findByRole("rowheader", { name: /Dispand/ });
  expect(screen.getByRole("grid").getAttribute("aria-readonly")).toBe("true");
  for (const c of [...screen.getAllByRole("rowheader"), ...screen.getAllByRole("gridcell")]) expect(c.getAttribute("aria-readonly")).toBe("true");
  // The scrolling box is a labelled, focusable region: the cells it hides are reached by keyboard.
  const box = screen.getByRole("region", { name: region });
  expect(box.getAttribute("tabindex")).toBe("0");
  expect(within(box).getByRole("grid")).toBeTruthy();
  expect(screen.queryByRole("button", { name: newRow })).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  // Typing, Enter and Delete change nothing: Enter opens the row's read-only view.
  await user.click(cell);
  await user.keyboard("x{Delete}");
  expect(screen.queryByRole("textbox")).toBeNull();
  await user.keyboard("{Enter}");
  expect(onOpenRow).toHaveBeenCalledWith("row_1");
  expect(fake.rows.update).not.toHaveBeenCalled();
  expect(fake.rows.delete).not.toHaveBeenCalled();
});

test("a table with no rows says so", async () => {
  await setup("en", []);
  expect(await screen.findByText("This table has no rows.")).toBeTruthy();
});
