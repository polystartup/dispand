// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake, idleStream } = await import("../../test/fake-api.ts");
const { orpc } = await import("../../lib/api.ts");
const { createQueryClient } = await import("../../lib/query-client.ts");
const { FieldMenu } = await import("./FieldMenu.tsx");
const { Grid } = await import("./Grid.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const status = {
  id: "f_status",
  name: "Status",
  type: "single-select" as const,
  choices: [
    { id: "c_new", label: "New" },
    { id: "c_done", label: "Done" },
  ],
};

/** The Edit choices dialog of `field`, open. */
async function openChoices(
  field: typeof status | { id: string; name: string; type: "text"; choices: [] } = status,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  const onChanged = vi.fn();
  const onMoveFailed = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <FieldMenu field={field} fields={[field, { ...status, id: "f_last" }]} tableId="t_1" onChanged={onChanged} onMoveFailed={onMoveFailed} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  screen.getByRole("button", { name: "Field menu: " + field.name }).focus();
  await user.keyboard("{Enter}");
  return { user, onChanged, onMoveFailed };
}

test("a move that fails says so", async () => {
  fake.fields.reorder.mockRejectedValue(new Error("offline"));
  const { user, onChanged, onMoveFailed } = await openChoices();
  await user.click(await screen.findByRole("menuitem", { name: "Move right" }));
  await vi.waitFor(() => expect(onMoveFailed).toHaveBeenCalledWith("Could not move “Status”: offline"));
  expect(onChanged).not.toHaveBeenCalled();
});

test("a renamed choice keeps its id, so the rows that hold it keep it", async () => {
  fake.fields.update.mockResolvedValue({} as never);
  const { user, onChanged } = await openChoices();
  await user.click(await screen.findByRole("menuitem", { name: "Edit choices" }));
  const first = await screen.findByLabelText("Choice 1");
  await user.clear(first);
  await user.type(first, "Open");
  await user.click(screen.getByRole("button", { name: "Save choices" }));
  expect(fake.fields.update.mock.calls[0]![0]).toEqual({
    id: "f_status",
    choices: [
      { id: "c_new", label: "Open" },
      { id: "c_done", label: "Done" },
    ],
    choicesBefore: ["c_new", "c_done"],
  });
  await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
});

test("a new choice gets an id of its own; a blank or repeated new one is left out", async () => {
  fake.fields.update.mockResolvedValue({} as never);
  const { user } = await openChoices();
  await user.click(await screen.findByRole("menuitem", { name: "Edit choices" }));
  await user.click(await screen.findByRole("button", { name: "Add a choice" }));
  await user.type(screen.getByLabelText("Choice 3"), "Blocked");
  await user.click(screen.getByRole("button", { name: "Add a choice" }));
  await user.type(screen.getByLabelText("Choice 4"), " done ");
  await user.click(screen.getByRole("button", { name: "Add a choice" }));
  await user.click(screen.getByRole("button", { name: "Save choices" }));
  const { choices } = fake.fields.update.mock.calls[0]![0] as { choices: { id: string; label: string }[] };
  expect(choices.map((c) => c.label)).toEqual(["New", "Done", "Blocked"]);
  expect(choices[2]!.id).toMatch(/^c_[0-9a-f]{12}$/);
});

test("a removed choice leaves the payload, and the dialog says its rows lose it", async () => {
  fake.fields.update.mockResolvedValue({} as never);
  const { user } = await openChoices();
  await user.click(await screen.findByRole("menuitem", { name: "Edit choices" }));
  await user.click(await screen.findByRole("button", { name: "Remove “Done”" }));
  expect((await screen.findByRole("status")).textContent).toBe("Saving removes “Done”. Rows that hold a removed choice lose that value.");
  await user.click(screen.getByRole("button", { name: "Save choices" }));
  expect(fake.fields.update.mock.calls[0]![0]).toEqual({ id: "f_status", choices: [{ id: "c_new", label: "New" }], choicesBefore: ["c_new", "c_done"] });
});

test("an existing choice can't be saved blank or under another's name: dropping it would clear its rows", async () => {
  const { user } = await openChoices();
  await user.click(await screen.findByRole("menuitem", { name: "Edit choices" }));
  const second = await screen.findByLabelText("Choice 2");
  await user.clear(second);
  await user.type(second, "new");
  expect((await screen.findByRole("alert")).textContent).toBe("Every choice needs a name, and no two can share one.");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save choices" }).disabled).toBe(true);
});

test("only a single select has Edit choices", async () => {
  await openChoices({ id: "f_t", name: "Title", type: "text", choices: [] });
  await screen.findByRole("menuitem", { name: "Rename" });
  expect(screen.queryByRole("menuitem", { name: "Edit choices" })).toBeNull();
});

test("a removal that was cancelled is back when the dialog opens again", async () => {
  fake.fields.update.mockResolvedValue({} as never);
  const { user } = await openChoices();
  await user.click(await screen.findByRole("menuitem", { name: "Edit choices" }));
  await user.click(await screen.findByRole("button", { name: "Remove “Done”" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  screen.getByRole("button", { name: "Field menu: Status" }).focus();
  await user.keyboard("{Enter}");
  await user.click(await screen.findByRole("menuitem", { name: "Edit choices" }));
  expect((await screen.findByLabelText<HTMLInputElement>("Choice 2")).value).toBe("Done");
});

test("a choice a colleague adds while the dialog is open is never sent as seen: the save is refused and says why", async () => {
  fake.fields.update.mockRejectedValue(new ORPCError("CONFLICT", { message: "The choices changed meanwhile." }));
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  const tableKey = orpc.tables.get.queryKey({ input: { id: "t_1" } });
  client.setQueryData(tableKey, {} as never);
  const menu = (field: typeof status) => (
    <QueryClientProvider client={client}>
      <FieldMenu field={field} fields={[field]} tableId="t_1" onChanged={() => {}} onMoveFailed={() => {}} />
    </QueryClientProvider>
  );
  const { rerender } = render(menu(status));
  const user = userEvent.setup();
  screen.getByRole("button", { name: "Field menu: Status" }).focus();
  await user.keyboard("{Enter}");
  await user.click(await screen.findByRole("menuitem", { name: "Edit choices" }));
  await user.type(await screen.findByLabelText("Choice 1"), "er");
  rerender(menu({ ...status, choices: [...status.choices, { id: "c_late", label: "Late" }] }));
  expect(screen.queryByRole("status")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Save choices" }));
  expect(fake.fields.update.mock.calls[0]![0]).toMatchObject({ choicesBefore: ["c_new", "c_done"] });
  expect((await screen.findByRole("alert")).textContent).toContain("The choices changed meanwhile.");
  // Opened again, the dialog starts from the choices there are now.
  expect(client.getQueryState(tableKey)?.isInvalidated).toBe(true);
});

test("a save that fails for another reason doesn't read the table again: a failed read would replace the page and the dialog", async () => {
  fake.fields.update.mockRejectedValue(new ORPCError("BAD_GATEWAY", { message: "The server is restarting." }));
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  const tableKey = orpc.tables.get.queryKey({ input: { id: "t_1" } });
  client.setQueryData(tableKey, {} as never);
  const { user } = await openChoices(status, client);
  await user.click(await screen.findByRole("menuitem", { name: "Edit choices" }));
  await user.type(await screen.findByLabelText("Choice 1"), "er");
  await user.click(screen.getByRole("button", { name: "Save choices" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Something went wrong. Try again.");
  expect(client.getQueryState(tableKey)?.isInvalidated).toBe(false);
  expect(screen.getByLabelText<HTMLInputElement>("Choice 1").value).toBe("Newer");
});

test("one click on a column's menu while a cell is edited opens it", async () => {
  const row = { id: "row_1", tableId: "t_1", values: { f_name: "Acme" }, createdAt: new Date(), updatedAt: new Date() };
  fake.rows.list.mockResolvedValue({ rows: [row], total: 1, attachments: {}, references: {} });
  fake.rows.stream.mockImplementation(idleStream);
  fake.rows.update.mockResolvedValue({ ...row, values: { f_name: "Brio" } });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Grid
        tableId="t_1"
        personId="user_1"
        name="Projects"
        fields={[{ id: "f_name", name: "Name", type: "text", choices: [] }]}
        onSchemaChanged={() => {}}
        query={{ sort: [], filters: [] }}
        onQueryChange={() => {}}
        onOpenRow={() => {}}
      />
    </QueryClientProvider>,
  );
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  await user.dblClick(await screen.findByRole("rowheader", { name: "Acme" }));
  const editor = screen.getByRole("textbox", { name: "Name" });
  await user.clear(editor);
  await user.type(editor, "Brio");
  await user.click(screen.getByRole("button", { name: "Field menu: Name" }));
  expect(await screen.findByRole("menuitem", { name: "Rename" })).toBeTruthy();
  expect(fake.rows.update).toHaveBeenCalledExactlyOnceWith({ id: "row_1", values: { f_name: "Brio" } });
});
