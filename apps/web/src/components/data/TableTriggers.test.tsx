// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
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

const AGENTS = [
  agentRow({ id: "agent_1", name: "Clerk", bundles: ["data"], dataTables: ["table_1"] }),
  agentRow({ id: "agent_2", name: "Auditor", bundles: ["data"], dataTables: "all" }),
  agentRow({ id: "agent_3", name: "Writer", bundles: [], dataTables: [] }),
];

function mount({ primitive = true, onEvents = vi.fn(), agents = AGENTS } = {}) {
  fake.agents.list.mockResolvedValue(agents);
  fake.tables.list.mockResolvedValue([]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TableTriggers tableId="table_1" tableName="Tickets" fields={[status]} primitive={primitive} onEvents={onEvents} />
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
      lastEvents: [
        { eventId: "event_1", at: new Date(2026, 11, 4, 9), status: "started", runId: "run_1", runStatus: "succeeded", startedAt: new Date(2026, 11, 4, 11) },
      ],
    }),
    triggerRow({ id: "trigger_2", agentId: "agent_2", name: "Audit", kind: "primitive", config: change(), enabled: false }),
    triggerRow({ id: "trigger_3", name: "Held", kind: "primitive", config: change(), waitingForBudget: true }),
    { ...triggerRow({ id: "trigger_4", name: "Bob's", kind: "primitive", config: change(), enabled: false }), waitsFor: "Bob" },
  ]);
  mount();
  expect(fake.triggers.list.mock.calls[0]![0]).toEqual({ tableId: "table_1" });
  const approve = (await screen.findByRole("button", { name: "Approve" })).closest("li")!;
  expect(await within(approve).findByText(/Clerk/)).toBeTruthy();
  expect(within(approve).getByText("On")).toBeTruthy();
  expect(within(approve).getByText("Starts a Job when a row of Tickets is changed (a change to Status).")).toBeTruthy();
  // When the Job started, not when the change was recorded: it waited two hours.
  expect(within(approve).getByText(/Last Job: 12\/4\/26, 11:00/)).toBeTruthy();
  expect(within(approve).getByText(/succeeded/i)).toBeTruthy();
  expect(within(screen.getByRole("button", { name: "Audit" }).closest("li")!).getByText("Off")).toBeTruthy();
  expect(within(screen.getByRole("button", { name: "Held" }).closest("li")!).getByText("Waiting for a budget")).toBeTruthy();
  expect(within(screen.getByRole("button", { name: "Bob's" }).closest("li")!).getByText("Off until Bob accepts their invitation.")).toBeTruthy();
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

test("a broken condition says why the trigger starts nothing; with no Job to open, the line says what its last change did", async () => {
  fake.triggers.list.mockResolvedValue([
    triggerRow({
      id: "trigger_1",
      name: "Broken",
      kind: "primitive",
      config: change(),
      conditionProblem: JSON.stringify({ text: "Status was deleted." }),
      lastEvents: [{ eventId: "event_1", at: new Date(2026, 11, 4, 9), status: "skipped-same-agent" }],
    }),
    triggerRow({
      id: "trigger_2",
      name: "Refused",
      kind: "primitive",
      config: change(),
      lastEvents: [{ eventId: "event_2", at: new Date(2026, 11, 4, 9), status: "refused", message: JSON.stringify({ key: "spending.waitingAt.agent" }) }],
    }),
  ]);
  mount();
  const broken = (await screen.findByRole("button", { name: "Broken" })).closest("li")!;
  expect(within(broken).getByText(/A condition no longer fits the table/)).toBeTruthy();
  expect(within(broken).getByText(/Skipped: this agent's own Job made the change/)).toBeTruthy();
  const refused = screen.getByRole("button", { name: "Refused" }).closest("li")!;
  expect(within(refused).getByText(/Refused: Waiting: its agent reached its budget/)).toBeTruthy();
});

test("a change a budget holds or dropped says so, as the trigger's sheet does; one its agent may no longer read shows beside an older Job", async () => {
  const at = new Date(2026, 11, 4, 9);
  fake.triggers.list.mockResolvedValue([
    triggerRow({
      id: "trigger_1",
      name: "Held",
      kind: "primitive",
      config: change(),
      lastEvents: [{ eventId: "event_1", at, status: "deferred", message: JSON.stringify({ key: "spending.waitingAt.agent" }) }],
    }),
    triggerRow({
      id: "trigger_2",
      name: "Dropped",
      kind: "primitive",
      config: change(),
      lastEvents: [{ eventId: "event_2", at, status: "stopped", message: JSON.stringify({ key: "spending.stoppedAtBudget" }) }],
    }),
    triggerRow({
      id: "trigger_3",
      name: "Lost access",
      kind: "primitive",
      config: change(),
      lastEvents: [
        { eventId: "event_4", at, status: "out-of-scope" },
        { eventId: "event_3", at, status: "started", runId: "run_1", runStatus: "succeeded", startedAt: at },
      ],
    }),
  ]);
  mount();
  const line = async (name: string) => (await screen.findByRole("button", { name })).closest("li")!;
  expect(within(await line("Held")).getByText(/Waiting: its agent reached its budget/)).toBeTruthy();
  expect(within(await line("Dropped")).getByText(/Stopped: its work was stopped at a budget/)).toBeTruthy();
  const lost = await line("Lost access");
  expect(within(lost).getByText(/Last Job/)).toBeTruthy();
  expect(within(lost).getByText(/Skipped: the agent may not read this/)).toBeTruthy();
});

test("a list that can't be read says so", async () => {
  fake.triggers.list.mockRejectedValue(new Error("down"));
  mount();
  expect((await screen.findByRole("alert")).textContent).toBe("Could not load the triggers.");
});

test("Cancel closes the agent picker without opening a form", async () => {
  fake.triggers.list.mockResolvedValue([]);
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "New trigger" }));
  await user.click(await screen.findByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("combobox", { name: "Agent" })).toBeNull();
  expect(screen.queryByRole("radio", { name: "Table change" })).toBeNull();
});

test("with no agent that may read the table, the picker says how to give one", async () => {
  fake.triggers.list.mockResolvedValue([]);
  const user = mount({ agents: [AGENTS[2]!] });
  await user.click(await screen.findByRole("button", { name: "New trigger" }));
  expect(await screen.findByText(/No agent may read this table yet/)).toBeTruthy();
});
