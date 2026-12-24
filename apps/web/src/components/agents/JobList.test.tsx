// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { runRow, triggerRow } = await import("../../test/fixtures.ts");
type Run = import("../../test/fake-api.ts").Outputs["runs"]["list"][number];
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: unknown }) => children }));
const { fireEvent } = await import("@testing-library/react");
const { JobList } = await import("./JobList.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const job = (id: string, triggerId: string | null, status: Run["status"], createdAt: string, title: string | null = null) =>
  runRow({
    id,
    triggerId,
    status,
    createdAt: new Date(createdAt),
    finishedAt: status === "succeeded" ? new Date(createdAt) : null,
    title,
  });

function mount(props: Partial<React.ComponentProps<typeof JobList>> = {}) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <JobList agentId="agent_1" {...props} />
    </QueryClientProvider>,
  );
}

test("JobList shows the agent's Jobs newest first with their trigger name, and who started one that isn't the reader's", async () => {
  // As `runs.list` gives them: newest first.
  fake.runs.list.mockResolvedValue([
    job("run_2", "trigger_1", "running", "2026-11-05T10:00:00Z"),
    { ...job("run_1", null, "succeeded", "2026-11-05T09:00:00Z"), startedBy: "Ana" },
  ]);
  fake.triggers.list.mockResolvedValue([triggerRow({ id: "trigger_1", name: "Morning mail" })]);
  mount();
  const rows = await screen.findAllByRole("listitem");
  expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("Morning mail"), expect.stringContaining("Deleted trigger")]);
  expect(rows[0]!.textContent).toContain("running");
  expect(rows.map((r) => r.textContent.includes("Ana · "))).toEqual([false, true]);
  expect(fake.runs.list.mock.calls[0]![0]).toEqual({ agentId: "agent_1" });
});

test("JobList names a chat Job by its first message", async () => {
  fake.runs.list.mockResolvedValue([job("run_1", "trigger_1", "running", "2026-11-05T10:00:00Z", "Which agents touch Matters?")]);
  fake.triggers.list.mockResolvedValue([triggerRow({ id: "trigger_1", name: "Chat" })]);
  mount();
  const [row] = await screen.findAllByRole("listitem");
  expect(row!.textContent).toContain("Chat");
  expect(row!.textContent).toContain("Which agents touch Matters?");
});

test("JobList says when the agent has no Job yet", async () => {
  fake.runs.list.mockResolvedValue([]);
  fake.triggers.list.mockResolvedValue([]);
  mount();
  expect(await screen.findByText("No Job yet")).toBeTruthy();
});

test("JobList shows an asker waiting on the agent it consulted, and a consulted Job's origin in place of its trigger", async () => {
  fake.runs.list.mockResolvedValue([
    { ...job("run_2", null, "running", "2026-11-05T10:00:00Z"), trigger: { type: "consult" }, consultedBy: "Asker" },
    { ...job("run_1", "trigger_1", "waiting", "2026-11-05T09:00:00Z"), waitingOn: "Architect" },
  ]);
  fake.triggers.list.mockResolvedValue([triggerRow({ id: "trigger_1", name: "Morning mail" })]);
  mount();
  const rows = await screen.findAllByRole("listitem");
  expect(rows[0]!.textContent).toContain("Consulted by Asker");
  expect(rows[0]!.textContent).not.toContain("Deleted trigger");
  expect(rows[0]!.textContent).not.toContain("Manual");
  expect(rows[1]!.textContent).toContain("Morning mail");
  expect(rows[1]!.textContent).toContain("waiting on Architect");
});

test("JobList shows each Job's spend, and paused, at a step or at a checkpoint", async () => {
  fake.runs.list.mockResolvedValue([
    runRow({ id: "run_3", status: "running", paused: "checkpoint" }),
    runRow({ id: "run_2", status: "running", paused: "step", spend: { estimatedMicros: 190_000, subscriptionMicros: 0 } }),
    runRow({ id: "run_1", status: "succeeded", finishedAt: new Date(), spend: { estimatedMicros: 0, subscriptionMicros: 20_000 } }),
  ]);
  fake.triggers.list.mockResolvedValue([]);
  mount();
  const rows = await screen.findAllByRole("listitem");
  expect(rows[0]!.textContent).toContain("Paused at a checkpoint");
  expect(rows[1]!.textContent).toContain("paused");
  expect(rows[1]!.textContent).toContain("Estimated cost: $0.19 · ");
  expect(rows[2]!.textContent).toContain("Subscription use: $0.02 · ");
  expect(rows[2]!.textContent).toContain("succeeded");
});

test("JobList passes the filters of the address to runs.list and says them, with a way to clear them", async () => {
  fake.runs.list.mockResolvedValue([job("run_1", "trigger_1", "failed", "2026-12-15T10:00:00Z")]);
  fake.triggers.list.mockResolvedValue([triggerRow({ id: "trigger_1", name: "Morning mail" })]);
  const onClear = vi.fn();
  mount({ filter: { status: "failed", jobsOnly: true, triggerId: "trigger_1", from: "2026-12-14T00:00:00.000Z", to: "2026-12-21T00:00:00.000Z" }, onClear });
  await screen.findAllByRole("listitem");
  expect(fake.runs.list.mock.calls[0]![0]).toEqual({
    agentId: "agent_1",
    status: "failed",
    jobsOnly: true,
    triggerId: "trigger_1",
    from: new Date("2026-12-14T00:00:00Z"),
    to: new Date("2026-12-21T00:00:00Z"),
  });
  expect(screen.getByText(/^Filtered: Failed · Morning mail · Dec 14\s.\s20/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(onClear).toHaveBeenCalledOnce();
});

test("JobList says no Job matches when a filter leaves none, and still offers to clear it", async () => {
  fake.runs.list.mockResolvedValue([]);
  fake.triggers.list.mockResolvedValue([]);
  mount({ filter: { status: "stopped" }, onClear: () => {} });
  expect(await screen.findByText("No Job matches")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Clear" })).toBeTruthy();
});

test("a week of 60 Jobs shows 50, then all of them after Load more, under the same filter", async () => {
  const week = Array.from({ length: 60 }, (_, i) => job(`run_${i}`, "trigger_1", "succeeded", "2026-12-15T10:00:00Z"));
  fake.runs.list.mockImplementation(async ({ cursor }: { cursor?: string }) =>
    cursor ? week.slice(50) : week.slice(0, 50).map((r, i) => (i === 49 ? { ...r, next: "cursor_2" } : r)),
  );
  fake.triggers.list.mockResolvedValue([triggerRow({ id: "trigger_1", name: "Morning mail" })]);
  mount({ filter: { status: "finished", jobsOnly: true } });
  expect(await screen.findAllByText("Morning mail")).toHaveLength(50);
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  await vi.waitFor(() => expect(screen.getAllByText("Morning mail")).toHaveLength(60));
  expect(fake.runs.list.mock.lastCall![0]).toEqual({ agentId: "agent_1", status: "finished", jobsOnly: true, cursor: "cursor_2" });
  expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
});
