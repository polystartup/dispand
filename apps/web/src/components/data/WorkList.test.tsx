// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import type { FieldSchema } from "@dispand/domain/data/fields";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { WorkList } = await import("./WorkList.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const title = { id: "field_title", name: "Title", type: "text" } as FieldSchema;
const row = (id: string, name: string) => ({ id, values: { field_title: name } });

test("the work list names its rows, in the order they are taken, and why they wait", async () => {
  fake.rows.list.mockResolvedValue({ rows: [row("r1", "Refund"), row("r2", "Invoice"), row("r3", "Login"), row("r4", "Old")], references: {} } as never);
  fake.triggers.workList.mockResolvedValue({
    on: true,
    decision: { outcome: "full", until: null, places: 1, working: 1, decidedAt: new Date() },
    taken: [{ rowId: "r1", takenAt: new Date() }],
    waiting: [
      { rowId: "r2", position: 1, waitingSince: new Date(Date.now() - 2 * 60 * 60_000) },
      { rowId: "r3", position: 2, waitingSince: new Date() },
    ],
    ended: [{ rowId: "r4", state: "failed", takenAt: new Date() }],
  } as never);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <WorkList triggerId="trigger_1" tableId="table_1" fields={[title]} />
    </QueryClientProvider>,
  );
  const list = await screen.findByRole("region", { name: "Work list" });
  const lines = await within(list).findAllByRole("listitem");
  await within(list).findByText("Refund");
  expect(lines.map((l) => l.textContent)).toEqual(["RefundBeing worked on", "1InvoiceNext", "2Login1 ahead", "OldIts last Job failedTake again"]);
  expect(within(list).getByText(/Waiting for a free place: the agent is using 1 of 1/)).toBeTruthy();
  // Its oldest row has waited two hours: the reason says so, whatever its place.
  expect(within(list).getByText(/The longest has waited 2/)).toBeTruthy();
  expect(fake.triggers.workList.mock.calls[0]![0]).toEqual({ id: "trigger_1" });
  // A failed row goes back on the list without a pretend edit.
  fake.triggers.takeAgain.mockResolvedValue({ ok: true });
  await userEvent.click(within(list).getByRole("button", { name: "Take again: Old" }));
  expect(fake.triggers.takeAgain.mock.calls[0]![0]).toEqual({ id: "trigger_1", rowId: "r4" });
});

test("a list held by the agent's budget says until when, its idle places, and how its rows ended", async () => {
  fake.rows.list.mockResolvedValue({ rows: [row("r2", "Invoice"), row("r4", "Old"), row("r5", "Stale")], references: {} } as never);
  fake.triggers.workList.mockResolvedValue({
    on: true,
    decision: { outcome: "budget", until: new Date("2027-01-01T00:00:00Z"), places: 2, working: 0, decidedAt: new Date() },
    taken: [],
    waiting: [{ rowId: "r2", position: 1, waitingSince: new Date() }],
    ended: [
      { rowId: "r4", state: "done", takenAt: new Date() },
      { rowId: "r5", state: "stopped", takenAt: new Date() },
    ],
  } as never);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <WorkList triggerId="trigger_1" tableId="table_1" fields={[title]} />
    </QueryClientProvider>,
  );
  const list = await screen.findByRole("region", { name: "Work list" });
  await within(list).findByText("Old");
  expect(within(list).getByText(/the agent's budget is reached until/)).toBeTruthy();
  expect(within(list).getByText(/Capacity idle: 2 free places/)).toBeTruthy();
  const lines = within(list).getAllByRole("listitem");
  expect(lines[1]!.textContent).toBe("OldDone");
  expect(lines[2]!.textContent).toMatch(/^StaleIts last Job was stopped/);
});

test("a budget with no end says so; a list with nothing waiting or taken says no row waits", async () => {
  fake.rows.list.mockResolvedValue({ rows: [row("r2", "Invoice")], references: {} } as never);
  const decision = { outcome: "budget", until: null, places: 1, working: 1, decidedAt: new Date() };
  fake.triggers.workList.mockResolvedValue({
    on: true,
    decision,
    taken: [],
    waiting: [{ rowId: "r2", position: 1, waitingSince: new Date() }],
    ended: [],
  } as never);
  const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client()}>
      <WorkList triggerId="trigger_1" tableId="table_1" fields={[title]} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/the agent's budget is reached\./)).toBeTruthy();
  expect(screen.getByText(/No free place/)).toBeTruthy();
  cleanup();
  fake.triggers.workList.mockResolvedValue({ on: true, decision: null, taken: [], waiting: [], ended: [] } as never);
  render(
    <QueryClientProvider client={client()}>
      <WorkList triggerId="trigger_2" tableId="table_1" fields={[title]} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("No row waits.")).toBeTruthy();
});

test("rows the agent wasn't given the table for say what to do; on tags, no one harness's count is shown", async () => {
  fake.rows.list.mockResolvedValue({ rows: [row("r2", "Invoice")], references: {} } as never);
  const waiting = [{ rowId: "r2", position: 1, waitingSince: new Date() }];
  const decision = (outcome: string, notGiven: boolean) => ({ outcome, until: null, places: 1, working: 1, decidedAt: new Date(), notGiven });
  const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fake.triggers.workList.mockResolvedValue({ on: true, rule: false, decision: decision("refused", true), taken: [], waiting, ended: [] } as never);
  render(
    <QueryClientProvider client={client()}>
      <WorkList triggerId="trigger_1" tableId="table_1" fields={[title]} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/the agent hasn't been given this table\. On the agent's page, under What its Jobs may do/)).toBeTruthy();
  cleanup();
  fake.triggers.workList.mockResolvedValue({ on: true, rule: true, decision: decision("full", false), taken: [], waiting, ended: [] } as never);
  render(
    <QueryClientProvider client={client()}>
      <WorkList triggerId="trigger_2" tableId="table_1" fields={[title]} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/Waiting for a free place on the harnesses its tags match/)).toBeTruthy();
  expect(screen.queryByText(/No free place|Capacity idle|1 of 1/)).toBeNull();
});

test("a trigger that is not Take next shows no work list", async () => {
  fake.rows.list.mockResolvedValue({ rows: [], references: {} } as never);
  fake.triggers.workList.mockResolvedValue({ on: false } as never);
  const { container } = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <WorkList triggerId="trigger_1" tableId="table_1" fields={[title]} />
    </QueryClientProvider>,
  );
  await vi.waitFor(() => expect(container.textContent).toBe(""));
  expect(fake.triggers.workList).toHaveBeenCalled();
});
