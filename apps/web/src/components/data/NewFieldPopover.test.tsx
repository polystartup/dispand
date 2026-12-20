// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { choicesFromLines, NewFieldPopover } = await import("./NewFieldPopover.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("Add field waits for a name, and for a table when the field points at one, then says it saved", async () => {
  fake.fields.create.mockResolvedValue({} as never);
  fake.tables.list.mockResolvedValue([{ id: "t_2", name: "Clients", plugin: null }] as never);
  const onCreated = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <NewFieldPopover tableId="t_1" onCreated={onCreated} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Add a field" }));
  const add = screen.getByRole("button", { name: "Add field" });
  expect(add.hasAttribute("disabled")).toBe(true);
  await user.type(screen.getByLabelText("Field name"), "Owner");
  await user.selectOptions(screen.getByLabelText("Type"), "reference");
  expect(add.hasAttribute("disabled")).toBe(true);
  await user.selectOptions(await screen.findByLabelText("Rows of"), "t_2");
  await user.click(add);
  expect(fake.fields.create.mock.calls[0]![0]).toMatchObject({ tableId: "t_1", name: "Owner", type: "reference", referencesTableId: "t_2" });
  expect(onCreated).toHaveBeenCalled();
});

test("each line is a choice with an id of its own, over plain HTTP too, where the browser has no randomUUID", () => {
  vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
    throw new TypeError("crypto.randomUUID is not a function");
  });
  const choices = choicesFromLines("New\n\n Done \nNew");
  expect(choices.map((c) => c.label)).toEqual(["New", "Done"]);
  for (const { id } of choices) expect(id).toMatch(/^c_[0-9a-f]{12}$/);
  expect(choices[0]!.id).not.toBe(choices[1]!.id);
});
