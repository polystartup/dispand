// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { keyboardConfirm } from "../../test/keyboard-confirm.ts";
import type { FieldSchema } from "@dispand/domain/data/fields";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, configure, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake, idleStream } = await import("../../test/fake-api.ts");
let changed = () => {};
vi.mock("../../lib/table-watch.ts", () => ({ useTableWatch: (_id: string, onChange: () => void) => void (changed = onChange) }));
const { RowDetail } = await import("./RowDetail.tsx");

// The first render loads its components cold: see `Grid.test.tsx`.
configure({ asyncUtilTimeout: 5_000 });

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const fields: FieldSchema[] = [
  { id: "f_name", name: "Name", type: "text", choices: [] },
  { id: "f_notes", name: "Notes", type: "long-text", choices: [] },
];
/** The row as the server holds it. */
let stored: { f_name: string; f_notes: string };
const row = () => ({ id: "row_1", tableId: "tbl_1", values: { ...stored }, createdAt: new Date(0), updatedAt: new Date(0) });
const read = () => ({ ...row(), attachments: {} });

beforeEach(() => {
  stored = { f_name: "Copper", f_notes: "v1" };
  fake.rows.stream.mockImplementation(idleStream as never);
  fake.rows.get.mockImplementation((async () => read()) as never);
  fake.rows.update.mockImplementation((async ({ values }: { values: object }) => {
    Object.assign(stored, values);
    return row();
  }) as never);
});

async function open() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RowDetail tableId="tbl_1" rowId="row_1" fields={fields} onClose={() => {}} />
    </QueryClientProvider>,
  );
  await screen.findByRole("textbox", { name: "Notes" });
  // The panel's first read, then the query's own.
  await waitFor(() => expect(fake.rows.get).toHaveBeenCalledTimes(2));
  return userEvent.setup({ pointerEventsCheck: 0 });
}
const box = (name: string) => screen.getByRole<HTMLInputElement>("textbox", { name });

test("a box left as it was shows newer text once the row is read again, so a word added keeps it", async () => {
  const user = await open();
  stored.f_notes = "v2 by the agent";
  await user.type(box("Name"), " wire");
  await user.tab();
  await waitFor(() => expect(box("Notes").value).toBe("v2 by the agent"));
  await user.type(box("Notes"), " ok");
  await user.click(box("Name"));
  await waitFor(() => expect(stored).toEqual({ f_name: "Copper wire", f_notes: "v2 by the agent ok" }));
});

test("a change made elsewhere reaches the open row, but not the box being typed in", async () => {
  const user = await open();
  await user.type(box("Name"), " wire");
  stored = { f_name: "Iron", f_notes: "v2 by the agent" };
  changed();
  await waitFor(() => expect(box("Notes").value).toBe("v2 by the agent"));
  expect(box("Name").value).toBe("Copper wire");
});

test("a read that began before a save never puts the older text back in its box", async () => {
  const user = await open();
  let answer: (value: ReturnType<typeof read>) => void = () => {};
  fake.rows.get.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)) as never);
  stored.f_notes = "v2 by the agent";
  const older = read();
  changed();
  await waitFor(() => expect(fake.rows.get).toHaveBeenCalledTimes(3));
  // The save waits too: nothing newer is read before the older answer lands.
  let save: () => void = () => {};
  fake.rows.update.mockReturnValueOnce(new Promise((resolve) => (save = () => resolve(((stored.f_notes = "v1 mine"), row())))) as never);
  await user.type(box("Notes"), " mine");
  await user.click(box("Name"));
  await waitFor(() => expect(fake.rows.update).toHaveBeenCalledOnce());
  answer(older);
  changed();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(box("Notes").value).toBe("v1 mine");
  save();
  await waitFor(() => expect(fake.rows.get.mock.calls.length).toBeGreaterThan(3));
  expect(box("Notes").value).toBe("v1 mine");
});

test("a refused save keeps the text typed, even once newer text is read, and leaving the box again saves it", async () => {
  const user = await open();
  let refuse: () => void = () => {};
  fake.rows.update.mockReturnValueOnce(new Promise((_, reject) => (refuse = () => reject(new Error("server restarting")))) as never);
  await user.type(box("Notes"), " and a long paragraph I wrote");
  await user.click(box("Name"));
  await waitFor(() => expect(fake.rows.update).toHaveBeenCalledOnce());
  stored.f_notes = "v2 by the agent";
  refuse();
  expect((await screen.findByRole("alert")).textContent).toContain("server restarting");
  await waitFor(() => expect(fake.rows.get).toHaveBeenCalledTimes(3));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(box("Notes").value).toBe("v1 and a long paragraph I wrote");
  // A change that comes after the refusal leaves it too.
  stored.f_notes = "v3 by the agent";
  changed();
  await waitFor(() => expect(fake.rows.get).toHaveBeenCalledTimes(4));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(box("Notes").value).toBe("v1 and a long paragraph I wrote");
  await user.click(box("Notes"));
  await user.click(box("Name"));
  await waitFor(() => expect(stored.f_notes).toBe("v1 and a long paragraph I wrote"));
});

test("a refused save brings the text typed back when newer text was read while it ran", async () => {
  const user = await open();
  let refuse: () => void = () => {};
  fake.rows.update.mockReturnValueOnce(new Promise((_, reject) => (refuse = () => reject(new Error("server restarting")))) as never);
  await user.type(box("Notes"), " mine");
  await user.click(box("Name"));
  await waitFor(() => expect(fake.rows.update).toHaveBeenCalledOnce());
  stored.f_notes = "v2 by the agent";
  // Back on the tab: the query reads the row by itself.
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await waitFor(() => expect(box("Notes").value).toBe("v2 by the agent"));
  focusManager.setFocused(undefined);
  refuse();
  await waitFor(() => expect(box("Notes").value).toBe("v1 mine"));
});

test("an earlier save refused after a later one was sent leaves the box as saved", async () => {
  const user = await open();
  let refuse: () => void = () => {};
  fake.rows.update.mockReturnValueOnce(new Promise((_, reject) => (refuse = () => reject(new Error("server restarting")))) as never);
  await user.type(box("Notes"), " one");
  await user.click(box("Name"));
  await user.type(box("Notes"), " two");
  await user.click(box("Name"));
  refuse();
  await waitFor(() => expect(stored.f_notes).toBe("v1 one two"));
  await waitFor(() => expect(fake.rows.get).toHaveBeenCalledTimes(3));
  stored.f_notes = "v2 by the agent";
  changed();
  await waitFor(() => expect(box("Notes").value).toBe("v2 by the agent"));
});

test("deleting a row asks from the keyboard too: the question gets the focus, and gives it back", async () => {
  await open();
  await keyboardConfirm("Delete row", "Cancel");
});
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
