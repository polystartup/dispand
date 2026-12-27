// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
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
    decision: { outcome: "full", until: null, places: 1, working: 1, decidedAt: new Date("2026-12-27T10:00:00Z") },
    taken: [{ rowId: "r1", takenAt: new Date() }],
    waiting: [
      { rowId: "r2", position: 1, waitingSince: new Date() },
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
  expect(lines.map((l) => l.textContent)).toEqual([
    "RefundBeing worked on",
    "1InvoiceNext",
    "2Login1 ahead",
    "OldIts last Job failed. Change the row to try again.",
  ]);
  expect(within(list).getByText(/Waiting for a free place: the agent is using 1 of 1/)).toBeTruthy();
  expect(fake.triggers.workList.mock.calls[0]![0]).toEqual({ id: "trigger_1" });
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
