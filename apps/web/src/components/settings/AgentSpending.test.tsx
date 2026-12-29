// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createQueryClient } from "../../lib/query-client.ts";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
const { failedRead } = await import("../../test/failed-read.ts");
const { orpc } = await import("../../lib/api.ts");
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

function mount(client = createQueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(
    <QueryClientProvider client={client}>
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

test("a refused limit per Job stays said once the saved budget is read again", async () => {
  fake.spending.agent.mockResolvedValue(read());
  fake.spending.setBudget.mockResolvedValue(undefined as never);
  fake.spending.setJobLimit.mockRejectedValue(new Error("down"));
  mount();
  const user = userEvent.setup();
  const budget = (await screen.findAllByRole("textbox"))[0]!;
  await user.clear(budget);
  await user.type(budget, "20");
  await user.click(screen.getByRole("radio", { name: "Its own" }));
  // The budget is saved, the limit isn't: read again, the fields start from the saved budget.
  fake.spending.agent.mockResolvedValue(read({ budget: { ...read().budget!, cents: 2000, limitMicros: 20_000_000 } }));
  await user.click(screen.getByRole("button", { name: "Apply spending limits" }));
  expect(await screen.findByText("$8.10 of $20 today · resets at midnight")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toBe("Could not save its spending. Try again.");
  // Back at the saved limit, there is nothing to save: no press says it is, until the limit is set again.
  const apply = screen.getByRole<HTMLButtonElement>("button", { name: "Apply spending limits" });
  expect(apply.disabled).toBe(true);
  await user.type(screen.getAllByRole("textbox")[0]!, "{Enter}");
  expect(fake.spending.setBudget).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("radio", { name: "Its own" }));
  expect(apply.disabled).toBe(false);
  expect(screen.queryByText("Saved.")).toBeNull();
});

test("a limit per Job of $0 is kept while the budget changes, and can be set", async () => {
  fake.spending.agent.mockResolvedValue(read({ jobLimit: { cents: 0, workspaceCents: 500 } }));
  fake.spending.setBudget.mockResolvedValue(undefined as never);
  fake.spending.setJobLimit.mockResolvedValue(undefined as never);
  mount();
  const user = userEvent.setup();
  const [budget, limit] = await screen.findAllByRole("textbox");
  await user.clear(budget!);
  await user.type(budget!, "20");
  await user.click(screen.getByRole("button", { name: "Apply spending limits" }));
  expect(await screen.findByText("Saved.")).toBeTruthy();
  expect(fake.spending.setBudget).toHaveBeenCalledWith({ scope: "agent", agentId: "agent_1", budget: { period: "day", cents: 2000 } });
  expect(fake.spending.setJobLimit).not.toHaveBeenCalled();
  expect((limit as HTMLInputElement).value).toBe("0");
  cleanup();
  fake.spending.agent.mockResolvedValue(read());
  mount();
  await user.click(await screen.findByRole("radio", { name: "Its own" }));
  const own = screen.getAllByRole("textbox")[1]!;
  await user.clear(own);
  await user.type(own, "0");
  await user.click(screen.getByRole("button", { name: "Apply spending limits" }));
  expect(fake.spending.setJobLimit).toHaveBeenCalledWith({ scope: "agent", agentId: "agent_1", cents: 0 });
});

test("a reached budget heads the section with when, and what it holds as counts", async () => {
  fake.spending.agent.mockResolvedValue(
    read({
      budget: {
        ...read().budget!,
        spend: { estimatedMicros: 10_000_000, subscriptionMicros: 0 },
        leftMicros: 0,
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
  fake.spending.waits.mockResolvedValue({ started: null, triggers: [], workflowRuns: null, consults: null, items: [], otherJobs: 0 });
  await userEvent.click(screen.getByRole("button", { name: "See what waits" }));
  expect(await screen.findByRole("heading", { name: "Mail triage reached its daily budget at 2:02 PM" })).toBeTruthy();
  expect(fake.spending.waits.mock.calls[0]![0]).toEqual({ subject: { scope: "agent", agentId: "agent_1" } });
});

test("a budget held before it is spent says it has too little left for the next call, not that it is reached", async () => {
  // $8.10 of $10: the next call's worst case doesn't fit the $1.90 left.
  fake.spending.agent.mockResolvedValue(read({ budget: { ...read().budget!, reached: true, reachedAt: new Date(2026, 11, 4, 14, 2) } }));
  mount();
  expect(await screen.findByText("Mail triage's daily budget has too little left for the next call, since 2:02 PM")).toBeTruthy();
  expect(screen.queryByText(/reached its daily budget/)).toBeNull();
});

test("members read the values as text", async () => {
  workspace.role = "member";
  fake.spending.agent.mockResolvedValue(read({ budget: null, others: [] }));
  mount();
  expect(await screen.findByText("Managers change these.")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText("None")).toBeTruthy();
  expect(screen.getByText("Workspace default ($5)")).toBeTruthy();
  workspace.role = "manager";
});

test("a later read that fails keeps the section, with what is typed in it", async () => {
  fake.spending.agent.mockResolvedValue(read());
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  mount(client);
  await userEvent.setup().click(await screen.findByRole("radio", { name: "Per month" }));
  fake.spending.agent.mockRejectedValue(new Error("offline"));
  await failedRead(client, orpc.spending.agent.key());
  expect(screen.getByRole("radio", { name: "Per month" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a later read that is refused takes the section off the page", async () => {
  fake.spending.agent.mockResolvedValue(read());
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  mount(client);
  await screen.findByRole("radio", { name: "Per month" });
  fake.spending.agent.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "Not found" }));
  await failedRead(client, orpc.spending.agent.key());
  expect(screen.queryAllByRole("radio")).toHaveLength(0);
  expect(screen.getByRole("alert")).toBeTruthy();
});

test("a private agent's owner reads who set each of its limits", async () => {
  workspace.role = "member";
  fake.spending.agent.mockResolvedValue(read({ setBy: { budget: "Mia", jobLimit: null } }));
  mount();
  expect(await screen.findByText("Budget set by Mia.")).toBeTruthy();
  expect(screen.queryByText(/^Limit per Job set by/)).toBeNull();
});
