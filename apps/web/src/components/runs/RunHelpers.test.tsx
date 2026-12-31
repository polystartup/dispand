// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Helper = import("../../test/fake-api.ts").Outputs["jobs"]["helpers"][number];
const { RunHelpers } = await import("./RunHelpers.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const helper = (id: string, extra: Partial<Helper> = {}): Helper => ({
  id,
  parentId: null,
  status: "completed",
  description: `Helper ${id}`,
  toolCalls: 0,
  durationMs: 0,
  model: null,
  costMicros: 0,
  startedAt: new Date(0),
  endedAt: new Date(0),
  ...extra,
});

function mount(live = false, stoppable = live) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunHelpers runId="run_1" live={live} stoppable={stoppable} />
    </QueryClientProvider>,
  );
}

test("a Job's page lists its helpers with their state, time, model, calls and cost, and reads what one was asked and wrote once it is opened", async () => {
  fake.jobs.helpers.mockResolvedValue([
    helper("h1", {
      status: "running",
      description: "Update the client",
      toolCalls: 14,
      durationMs: 130_000,
      model: "claude-haiku-4-5",
      costMicros: 90_000,
    }),
    helper("h2", { parentId: "h1", description: "Read the changelog", toolCalls: 1, costMicros: 10_000 }),
    helper("h3", { status: "stopped", description: "Review the diff" }),
  ]);
  mount();
  const section = await screen.findByRole("region", { name: "Helpers" });
  expect(within(section).getByRole("heading", { name: "Helpers (3)" })).toBeTruthy();
  expect(within(section).getByText(/Their cost, \$0\.10, is part of the Job's/)).toBeTruthy();
  expect(within(section).getByText("2 min 10 s · claude-haiku-4-5 · 14 tool calls · $0.09")).toBeTruthy();
  fake.jobs.helper.mockResolvedValue({ prompt: "Bump it to v4.", text: "Tests: 3 failed." });
  expect(fake.jobs.helper).not.toHaveBeenCalled();
  const first = within(section).getAllByRole("listitem")[0]!.querySelector("details")!;
  first.open = true;
  fireEvent(first, new Event("toggle"));
  expect(await within(section).findByText("Bump it to v4.")).toBeTruthy();
  expect(within(section).getByText("Tests: 3 failed.")).toBeTruthy();
  expect(fake.jobs.helper.mock.calls).toEqual([[{ runId: "run_1", helperId: "h1" }, expect.anything()]]);
  expect(within(section).getAllByText("Running")).toHaveLength(1);
  expect(within(section).getByText("Stopped")).toBeTruthy();
  // The helper another started comes after it, set in.
  const items = within(section).getAllByRole("listitem");
  expect(items.map((li) => li.querySelector("summary")?.textContent?.includes("Read the changelog"))).toEqual([false, true, false]);
  expect(items[1]!.style.marginInlineStart).toBe("1.5rem");
  expect(fake.jobs.helpers.mock.calls[0]![0]).toEqual({ runId: "run_1" });
  // The Job is over: nothing here acts on a helper.
  expect(within(section).queryByRole("button")).toBeNull();
});

test("a Job with no helper shows nothing", async () => {
  fake.jobs.helpers.mockResolvedValue([]);
  mount();
  await vi.waitFor(() => expect(fake.jobs.helpers).toHaveBeenCalled());
  expect(screen.queryByRole("region", { name: "Helpers" })).toBeNull();
});

test("a reader who may not stop the Job gets no Stop", async () => {
  fake.jobs.helpers.mockResolvedValue([helper("h1", { status: "running" })]);
  mount(true, false);
  const section = await screen.findByRole("region", { name: "Helpers" });
  expect(within(section).queryByRole("button")).toBeNull();
});

test("while the Job goes on, a running helper can be stopped alone, and asked again if it still runs; an ended one can't", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => void vi.useRealTimers());
  fake.jobs.helpers.mockResolvedValue([helper("h1", { status: "running" }), helper("h2")]);
  fake.runs.stopHelper.mockResolvedValue({ outcome: "requested" });
  mount(true);
  const section = await screen.findByRole("region", { name: "Helpers" });
  const [stop, ...others] = within(section).getAllByRole("button", { name: "Stop" });
  expect(others).toHaveLength(0);
  fireEvent.click(stop!);
  expect(await within(section).findByRole("button", { name: "Stopping…" })).toHaveProperty("disabled", true);
  expect(fake.runs.stopHelper.mock.calls[0]![0]).toEqual({ runId: "run_1", helperId: "h1" });
  // Still running a while later: its runner may not have stopped it, so it can be asked again.
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await within(section).findByRole("button", { name: "Stop" })).toHaveProperty("disabled", false);
});

test("a stop that can't reach the runner says so, and can be asked again a while later", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => void vi.useRealTimers());
  fake.jobs.helpers.mockResolvedValue([helper("h1", { status: "running" })]);
  fake.runs.stopHelper.mockResolvedValue({ outcome: "failed" });
  mount(true);
  fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Its runner couldn't be reached: try again in a few seconds.");
  expect(screen.getByRole("button", { name: "Stop" })).toHaveProperty("disabled", true);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await screen.findByRole("button", { name: "Stop" })).toHaveProperty("disabled", false);
});
