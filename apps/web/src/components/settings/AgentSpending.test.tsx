// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({ workspaces: [], current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role } }),
}));
const { AgentSpending } = await import("./AgentSpending.tsx");
type Read = import("../../test/fake-api.ts").Outputs["spending"]["agent"];

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  workspace.role = "manager";
});

const NONE = { jobs: 0, chats: 0, consults: 0, workflowRuns: 0, pollItems: 0, tableChanges: 0 };

const read = (over: Partial<Read> = {}): Read =>
  ({
    budget: {
      scope: "agent",
      agentId: "agent_1",
      cents: 1000,
      period: "day",
      spend: { estimatedMicros: 8_100_000, subscriptionMicros: 0 },
      limitMicros: 10_000_000,
      leftMicros: 1_900_000,
      reached: false,
      reachedAt: null,
      resetsAt: new Date(2026, 11, 5),
      waiting: null,
    },
    jobLimit: { cents: null, workspaceCents: 500 },
    others: [{ scope: "workspace", period: "month", limitMicros: 50_000_000, leftMicros: 40_000_000, reached: false, resetsAt: new Date(2027, 0, 1) }],
    ...over,
  }) as Read;

function mount() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AgentSpending agentId="agent_1" name="Mail triage" />
    </QueryClientProvider>,
  );
}

test("the Spending section: its budget and this period's spend, the inherited limit per Job and the other limits", async () => {
  fake.spending.agent.mockResolvedValue(read());
  mount();
  expect(await screen.findByRole("group", { name: "Spending" })).toBeTruthy();
  expect(screen.getByRole("radio", { name: "Per day" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("radio", { name: "Workspace default ($5)" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText("$8.10 of $10 today · resets at midnight")).toBeTruthy();
  expect(screen.getByText("Also limited by:")).toBeTruthy();
  expect(screen.getByText("This workspace's monthly budget: $40.00 left of $50")).toBeTruthy();
  expect(screen.queryByRole("status", { name: /reached/ })).toBeNull();
});

test("a manager sets its own limit per Job and a monthly budget, saved apart from the agent's fields", async () => {
  fake.spending.agent.mockResolvedValue(read());
  fake.spending.setBudget.mockResolvedValue(undefined as never);
  fake.spending.setJobLimit.mockResolvedValue(undefined as never);
  mount();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("radio", { name: "Per month" }));
  const [budget] = screen.getAllByRole("textbox");
  await user.clear(budget!);
  await user.type(budget!, "40");
  await user.click(screen.getByRole("radio", { name: "Its own" }));
  const limit = screen.getAllByRole("textbox")[1]!;
  await user.clear(limit);
  await user.type(limit, "2,50");
  await user.click(screen.getByRole("button", { name: "Apply spending limits" }));
  expect(fake.spending.setBudget).toHaveBeenCalledWith({ scope: "agent", agentId: "agent_1", budget: { period: "month", cents: 4000 } });
  expect(fake.spending.setJobLimit).toHaveBeenCalledWith({ scope: "agent", agentId: "agent_1", cents: 250 });
  expect(await screen.findByText("Saved.")).toBeTruthy();
});

test("a reached budget heads the section with when, and what it holds as counts", async () => {
  fake.spending.agent.mockResolvedValue(
    read({
      budget: {
        ...read().budget!,
        reached: true,
        reachedAt: new Date(2026, 11, 4, 14, 2),
        waiting: { ...NONE, jobs: 3, chats: 1, pollItems: 23 },
      },
    }),
  );
  mount();
  const callout = (await screen.findByText("Mail triage reached its daily budget at 2:02 PM")).closest('[role="status"]')!;
  expect(callout.textContent).toContain("Paused: 3 Jobs and 1 chat.");
  expect(callout.textContent).toContain("Waiting: 23 items.");
  // What it holds, on its own budget.
  fake.spending.waits.mockResolvedValue({ started: null, triggers: [], workflowRuns: null, consults: null, items: [], other: { jobs: 0, items: 0 } });
  await userEvent.click(screen.getByRole("button", { name: "See what waits" }));
  expect(await screen.findByRole("heading", { name: "Mail triage reached its daily budget at 2:02 PM" })).toBeTruthy();
  expect(fake.spending.waits.mock.calls[0]![0]).toEqual({ subject: { scope: "agent", agentId: "agent_1" } });
});

test("members read the values as text; a Stem shows Stem's budget for each person, and no limit per Job", async () => {
  workspace.role = "member";
  fake.spending.agent.mockResolvedValue(read({ budget: null, others: [] }));
  mount();
  expect(await screen.findByText("Managers change these.")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText("None")).toBeTruthy();
  expect(screen.getByText("Workspace default ($5)")).toBeTruthy();
  cleanup();
  workspace.role = "manager";
  fake.spending.agent.mockResolvedValue(read({ budget: { ...read().budget!, scope: "stem", cents: 500 } as never, jobLimit: null }));
  mount();
  expect(await screen.findByText("Stem's budget, for each person")).toBeTruthy();
  expect(screen.getByText("$5 a day")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByText("Limit per Job")).toBeNull();
});
