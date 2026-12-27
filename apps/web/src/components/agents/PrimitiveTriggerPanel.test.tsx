// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { PrimitiveTriggerPanel, StartsWhen } = await import("./PrimitiveTriggerPanel.tsx");

afterEach(cleanup);

test("a trigger on a table only managers open shows it as such, with no table read behind it", async () => {
  fake.tables.list.mockResolvedValue([]);
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PrimitiveTriggerPanel config={{ tableId: "managers-only", operations: ["created"] }} rateCap={5} events={[]} onChange={() => {}} onRateCap={() => {}} />
    </QueryClientProvider>,
  );
  const select = await screen.findByRole<HTMLSelectElement>("combobox");
  expect(select.selectedOptions[0]?.textContent).toBe("A table only managers can open");
  expect(fake.tables.get).not.toHaveBeenCalled();
});

test("a trigger's table refused since its fields were read shows them no more", async () => {
  fake.tables.list.mockResolvedValue([]);
  fake.tables.get.mockResolvedValue({ id: "t", name: "Salaries", fields: [{ id: "f", name: "Pay", type: "text" }] } as never);
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <PrimitiveTriggerPanel
        config={{ tableId: "t", operations: ["updated"], fields: ["f"] }}
        rateCap={5}
        events={[]}
        onChange={() => {}}
        onRateCap={() => {}}
      />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("checkbox", { name: "Pay" })).toBeTruthy();
  fake.tables.get.mockRejectedValue(Object.assign(new Error("gone"), { code: "NOT_FOUND" }));
  await act(async () => {
    await client.refetchQueries();
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(screen.queryByRole("checkbox", { name: "Pay" })).toBeNull();
});

test("Take next lists created and changed rows, and its priority is a number or a choice field", async () => {
  fake.tables.list.mockResolvedValue([]);
  fake.tables.get.mockResolvedValue({
    id: "t",
    name: "Tickets",
    fields: [
      { id: "f_name", name: "Name", type: "text" },
      { id: "f_score", name: "Score", type: "number" },
      { id: "f_level", name: "Level", type: "single-select", options: [] },
    ],
  } as never);
  fake.triggers.listCount.mockResolvedValue({ rows: 12 });
  const onChange = vi.fn();
  const { rerender } = render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PrimitiveTriggerPanel config={{ tableId: "t", operations: ["updated"] }} rateCap={5} events={[]} onChange={onChange} onRateCap={() => {}} />
    </QueryClientProvider>,
  );
  (await screen.findByRole("radio", { name: /Take next/ })).click();
  expect(onChange).toHaveBeenLastCalledWith({ tableId: "t", operations: ["created", "updated"], take: {} });
  rerender(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PrimitiveTriggerPanel
        config={{ tableId: "t", operations: ["created", "updated"], take: {} }}
        rateCap={5}
        events={[]}
        onChange={onChange}
        onRateCap={() => {}}
      />
    </QueryClientProvider>,
  );
  const priority = await screen.findByRole<HTMLSelectElement>("combobox", { name: /Priority/ });
  // Said before saving: how many rows will be on the list.
  expect(await screen.findByText("12 matching rows will be on the list once saved.")).toBeTruthy();
  expect([...priority.options].map((o) => o.textContent)).toEqual(["None: oldest first", "Score", "Level"]);
  expect(screen.queryByRole("checkbox", { name: /Row created/i })).toBeNull();
});

test("a Take next trigger's sentence says how its rows go: by its priority column, or the longest waiting first", () => {
  const score = { id: "f_score", name: "Score", type: "number" } as never;
  const { rerender } = render(
    <StartsWhen config={{ tableId: "t", operations: ["created", "updated"], take: { priorityFieldId: "f_score" } }} table="Tickets" fields={[score]} />,
  );
  expect(screen.getByText("Takes the next row of Tickets, highest Score first, whenever the agent has room.")).toBeTruthy();
  rerender(<StartsWhen config={{ tableId: "t", operations: ["created", "updated"], take: {} }} table="Tickets" fields={[score]} />);
  expect(screen.getByText("Takes the next row of Tickets, the longest waiting first, whenever the agent has room.")).toBeTruthy();
});

test("a priority column no longer usable stays chosen and can be cleared; another is chosen; back to each change, Take next goes", async () => {
  fake.tables.list.mockResolvedValue([]);
  fake.tables.get.mockResolvedValue({ id: "t", name: "Tickets", fields: [{ id: "f_score", name: "Score", type: "number" }] } as never);
  const onChange = vi.fn();
  const config = { tableId: "t", operations: ["created", "updated"] as ("created" | "updated")[], take: { priorityFieldId: "f_gone" } };
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PrimitiveTriggerPanel config={config} rateCap={5} events={[]} onChange={onChange} onRateCap={() => {}} />
    </QueryClientProvider>,
  );
  const priority = await screen.findByRole<HTMLSelectElement>("combobox", { name: /Priority/ });
  await screen.findByRole("option", { name: "Score" });
  expect([...priority.options].map((o) => o.textContent)).toEqual(["None: oldest first", "A column that can no longer be a priority", "Score"]);
  for (const [value, take] of [
    ["f_score", { priorityFieldId: "f_score" }],
    ["", {}],
  ] as const) {
    priority.value = value;
    act(() => void priority.dispatchEvent(new Event("change", { bubbles: true })));
    expect(onChange).toHaveBeenLastCalledWith({ ...config, take });
  }
  (await screen.findByRole("radio", { name: /Each change/ })).click();
  expect(onChange).toHaveBeenLastCalledWith({ tableId: "t", operations: ["created", "updated"] });
});
