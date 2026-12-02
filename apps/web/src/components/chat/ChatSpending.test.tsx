// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({ workspaces: [], current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role } }),
}));
const { ChatSpending } = await import("./ChatSpending.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
type Read = import("../../test/fake-api.ts").Outputs["spending"]["job"];
const read = (over: Partial<Read> = {}): Read => ({
  spend: { estimatedMicros: 3_200_000, subscriptionMicros: 0 },
  limitCents: null,
  steps: [],
  subscription: null,
  paused: null,
  holds: [],
  held: [],
  timeZone: zone,
  ...over,
});
const atBudget = [{ scope: "agent" as const, period: "day" as const, name: "Mail triage", cents: 1_000, resetsAt: new Date(2026, 10, 30), never: false }];

function mount(paused: boolean) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSpending runId="run_1" chatStepId="step_chat" paused={paused} messages={1} />
    </QueryClientProvider>,
  );
}

test("a paused chat says why its reply waits and when it comes, as a polite status, to a manager and a member", async () => {
  fake.spending.job.mockResolvedValue(read({ paused: "step", holds: atBudget, held: [{ stepRunId: "step_chat", holds: atBudget }] }));
  mount(true);
  const status = await screen.findByRole("status");
  expect(status.textContent).toBe(
    "Paused: Mail triage reached its daily budget ($10).Your message is kept. The reply comes at midnight, or as soon as a manager lets the budget spend more.",
  );
  expect(fake.spending.job.mock.calls[0]![0]).toEqual({ runId: "run_1" });
  cleanup();
  workspace.role = "member";
  mount(true);
  expect((await screen.findByRole("status")).textContent).toContain("The reply comes at midnight, or sooner if a manager lets the budget spend more.");
  workspace.role = "manager";
});

test("a call bigger than the whole budget promises no reset", async () => {
  fake.spending.job.mockResolvedValue(read({ held: [{ stepRunId: "step_chat", holds: [{ ...atBudget[0]!, never: true }] }] }));
  mount(true);
  expect((await screen.findByRole("status")).textContent).toBe(
    "Paused: this call needs more than Mail triage's whole daily budget; it goes on once that budget is raisedYour message is kept.",
  );
});

test("the conversation's estimate, by kind, with no notice while it isn't paused", async () => {
  fake.spending.job.mockResolvedValue(read());
  mount(false);
  expect(await screen.findByText("This conversation: about $3.20")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
  cleanup();
  fake.spending.job.mockResolvedValue(read({ spend: { estimatedMicros: 0, subscriptionMicros: 3_200_000 } }));
  mount(false);
  expect(await screen.findByText("This conversation: $3.20 of subscription use")).toBeTruthy();
  expect(screen.getByText(/It isn't charged/)).toBeTruthy();
  cleanup();
  fake.spending.job.mockResolvedValue(read({ spend: { estimatedMicros: 2_000_000, subscriptionMicros: 1_200_000 } }));
  mount(false);
  expect(await screen.findByText("This conversation: about $3.20 ($2.00 estimated, $1.20 subscription use)")).toBeTruthy();
});

test("a chat the reader can't read shows nothing", async () => {
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  mount(true);
  await vi.waitFor(() => expect(fake.spending.job).toHaveBeenCalled());
  expect(document.body.textContent).toBe("");
});

test("another step's hold isn't the chat's: its reply waits for another reason", async () => {
  fake.spending.job.mockResolvedValue(read({ paused: "step", holds: atBudget, held: [{ stepRunId: "step_other", holds: atBudget }] }));
  mount(true);
  expect(await screen.findByText("This conversation: about $3.20")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
});
