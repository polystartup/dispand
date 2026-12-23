// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import type { FieldSchema } from "@dispand/domain/data/fields";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { agentRow, triggerRow } = await import("../../test/fixtures.ts");
const { TableTriggers } = await import("./TableTriggers.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const status = { id: "field_status", name: "Status", type: "text" } as FieldSchema;
const change = (extra: object = {}) => ({
  kind: "primitive" as const,
  tableId: "table_1",
  operations: ["updated" as const],
  fields: ["field_status"],
  ...extra,
});

function mount({ primitive = true, onEvents = vi.fn() } = {}) {
  fake.agents.list.mockResolvedValue([
    agentRow({ id: "agent_1", name: "Clerk", bundles: ["data"], dataTables: ["table_1"] }),
    agentRow({ id: "agent_2", name: "Auditor", bundles: ["data"], dataTables: "all" }),
    agentRow({ id: "agent_3", name: "Writer", bundles: [], dataTables: [] }),
  ]);
  fake.tables.list.mockResolvedValue([]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TableTriggers tableId="table_1" fields={[status]} primitive={primitive} onEvents={onEvents} />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("each line says its agent, whether it is on, what it watches, why it starts nothing, and how its last Job ended", async () => {
  fake.triggers.list.mockResolvedValue([
    triggerRow({
      id: "trigger_1",
      name: "Approve",
      kind: "primitive",
      config: change(),
      lastEvents: [{ eventId: "event_1", at: new Date(2026, 11, 4, 9), status: "started", runId: "run_1", runStatus: "succeeded" }],
    }),
    triggerRow({ id: "trigger_2", agentId: "agent_2", name: "Audit", kind: "primitive", config: change(), enabled: false }),
    triggerRow({ id: "trigger_3", name: "Held", kind: "primitive", config: change(), waitingForBudget: true }),
  ]);
  mount();
  expect(fake.triggers.list.mock.calls[0]![0]).toEqual({ tableId: "table_1" });
  const approve = (await screen.findByRole("button", { name: "Approve" })).closest("li")!;
  expect(await within(approve).findByText(/Clerk/)).toBeTruthy();
  expect(within(approve).getByText("On")).toBeTruthy();
  expect(within(approve).getByText("A Job starts when a row is changed (a change to Status).")).toBeTruthy();
  expect(within(approve).getByText(/Last Job: /)).toBeTruthy();
  expect(within(approve).getByText(/succeeded/i)).toBeTruthy();
  expect(within(screen.getByRole("button", { name: "Audit" }).closest("li")!).getByText("Off")).toBeTruthy();
  expect(within(screen.getByRole("button", { name: "Held" }).closest("li")!).getByText("Waiting for a budget")).toBeTruthy();
});

test("a line opens its trigger's sheet", async () => {
  fake.triggers.list.mockResolvedValue([triggerRow({ id: "trigger_1", name: "Approve", kind: "primitive", config: change() })]);
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "Approve" }));
  expect(await screen.findByRole("heading", { name: "Edit trigger" })).toBeTruthy();
});

test("none yet: says what a trigger does here; New trigger asks for an agent that may read the table, then opens the form on this table", async () => {
  fake.triggers.list.mockResolvedValue([]);
  const user = mount();
  expect(await screen.findByText("No trigger on this table")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "New trigger" }));
  const agent = await screen.findByRole("combobox", { name: "Agent" });
  // The Writer may not read the table: not offered.
  expect(
    within(agent)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["Clerk", "Auditor"]);
  await user.selectOptions(agent, "agent_2");
  await user.click(screen.getByRole("button", { name: "Continue" }));
  expect(await screen.findByRole("radio", { name: "Table change", checked: true })).toBeTruthy();
});

test("a table whose changes aren't events says so and opens Events and parent, with no New trigger", async () => {
  fake.triggers.list.mockResolvedValue([]);
  const onEvents = vi.fn();
  const user = mount({ primitive: false, onEvents });
  expect(await screen.findByText(/aren't events yet/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "New trigger" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Events and parent" }));
  expect(onEvents).toHaveBeenCalled();
});
