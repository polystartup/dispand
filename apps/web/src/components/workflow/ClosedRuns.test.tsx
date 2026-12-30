// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const can = vi.hoisted(() => ({ oversee: true }));
vi.mock("../../lib/can.ts", () => ({ useCan: (permission: string) => permission === "oversee" && can.oversee }));
const { ClosedRuns } = await import("./ClosedRuns.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  can.oversee = true;
});

const started = new Date("2026-06-15T12:00:00Z");
const closed = (id: string, more: object = {}) => ({
  id,
  status: "running",
  createdAt: started,
  spend: { estimatedMicros: 0, subscriptionMicros: 0 },
  paused: null,
  ...more,
});

function mount() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ClosedRuns />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("each Job one can't open shows only its status, its pause, what it cost and when it started", async () => {
  fake.runs.closed.mockResolvedValue([
    closed("run_1", { spend: { estimatedMicros: 190_000, subscriptionMicros: 0 } }),
    closed("run_2", { status: "waiting", paused: "checkpoint" }),
    closed("run_3", { paused: "step" }),
  ] as never);
  mount();
  const rows = await screen.findAllByRole("listitem");
  expect(rows).toHaveLength(3);
  for (const row of rows) expect(within(row).getByText("A Job you can't open")).toBeTruthy();
  expect(rows[0]!.textContent).toContain("Running");
  expect(rows[0]!.textContent).toMatch(/\$0\.19 · /);
  expect(rows[1]!.textContent).toContain("Paused at a checkpoint");
  expect(rows[1]!.textContent).not.toContain(" · ");
  expect(rows[2]!.textContent).toContain("Paused");
  expect(rows[2]!.textContent).not.toContain("Running");
  expect(rows[1]!.textContent).toContain("2026");
});

test("Stop asks first, then stops that Job, and says why a stop failed", async () => {
  fake.runs.closed.mockResolvedValue([closed("run_1")] as never);
  fake.runs.stop.mockRejectedValueOnce(new Error("This run is over")).mockResolvedValue(undefined);
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "Stop" }));
  expect(fake.runs.stop).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Stop this run" }));
  expect((await screen.findByRole("alert")).textContent).toBe("This run is over");
  expect(fake.runs.stop.mock.calls[0]![0]).toEqual({ runId: "run_1" });
});

test("nothing is shown when there is no such Job, nor read for one who doesn't oversee", async () => {
  fake.runs.closed.mockResolvedValue([]);
  mount();
  await vi.waitFor(() => expect(fake.runs.closed).toHaveBeenCalled());
  expect(screen.queryByRole("list")).toBeNull();
  cleanup();
  fake.runs.closed.mockClear();
  can.oversee = false;
  mount();
  expect(screen.queryByRole("list")).toBeNull();
  expect(fake.runs.closed).not.toHaveBeenCalled();
});
