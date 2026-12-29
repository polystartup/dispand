// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ORPCError } from "@orpc/client";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { NO_WORK } = await import("../../test/fixtures.ts");
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role, permissions: permissionsAt(workspace.role) },
  }),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ to, hash, children }: { to: string; hash?: string; children: ReactNode }) => <a href={hash ? `${to}#${hash}` : to}>{children}</a>,
}));
const { ChatSpending } = await import("./ChatSpending.tsx");
const { ConversationPerson } = await import("./reader.ts");
const { POLL_MS } = await import("../../lib/run-watch.ts");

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
  models: [],
  unpriced: false,
  priceNotSet: false,
  timeZone: zone,
  ...over,
});
const atBudget = [
  {
    scope: "agent" as const,
    period: "day" as const,
    name: "Mail triage",
    cents: 1_000,
    resetsAt: new Date(2026, 10, 30),
    never: false,
    chosen: null,
    id: "agent_mail",
    waiting: NO_WORK,
  },
];

function mount(paused: boolean, turn: string | null = "idle", person?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const at = (turn: string | null) => (
    <QueryClientProvider client={client}>
      <ConversationPerson.Provider value={person}>
        <ChatSpending runId="run_1" chatStepId="step_chat" paused={paused} messages={1} turn={turn} />
      </ConversationPerson.Provider>
    </QueryClientProvider>
  );
  const { rerender } = render(at(turn));
  return { turn: (next: string | null) => rerender(at(next)) };
}

test("a paused chat says why its reply waits and when it comes, as a polite status, to a manager and a member", async () => {
  fake.spending.job.mockResolvedValue(read({ paused: "step", holds: atBudget, held: [{ stepRunId: "step_chat", holds: atBudget, unpriced: false }] }));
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
  fake.spending.job.mockResolvedValue(read({ held: [{ stepRunId: "step_chat", holds: [{ ...atBudget[0]!, never: true }], unpriced: false }] }));
  mount(true);
  expect((await screen.findByRole("status")).textContent).toBe(
    "Paused: this call needs more than Mail triage's whole daily budget; it goes on once that budget is raisedYour message is kept.",
  );
});

test("a colleague reads why a shared chat is paused, not that a message of theirs waits; a manager among them may still top up", async () => {
  fake.spending.job.mockResolvedValue(read({ held: [{ stepRunId: "step_chat", holds: atBudget, unpriced: false }] }));
  mount(true, "idle", "Ada");
  const status = await screen.findByRole("status");
  expect(status.textContent).toMatch(/Mail triage/);
  expect(status.textContent).not.toMatch(/Your message/);
  expect(screen.getByRole("button", { name: /^Let it spend/ })).toBeTruthy();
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

test("the estimate is read again once a reply's turn ends, after its call was recorded", async () => {
  fake.spending.job.mockResolvedValue(read({ spend: { estimatedMicros: 1_000_000, subscriptionMicros: 0 } }));
  const chat = mount(false, "running");
  expect(await screen.findByText(/\$1\.00/)).toBeTruthy();
  fake.spending.job.mockResolvedValue(read({ spend: { estimatedMicros: 2_500_000, subscriptionMicros: 0 } }));
  chat.turn("idle");
  expect(await screen.findByText(/\$2\.50/)).toBeTruthy();
});

test("a chat the reader can't read shows nothing", async () => {
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  mount(true);
  await vi.waitFor(() => expect(fake.spending.job).toHaveBeenCalled());
  expect(document.body.textContent).toBe("");
});

test("another step's hold isn't the chat's: its reply waits for another reason", async () => {
  fake.spending.job.mockResolvedValue(read({ paused: "step", holds: atBudget, held: [{ stepRunId: "step_other", holds: atBudget, unpriced: false }] }));
  mount(true);
  expect(await screen.findByText("This conversation: about $3.20")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
});

type Budget = Extract<Read["holds"][number], { period: string }>;
/** What a person answered the budget's item, as its reader (`chosenOf`) gives it. */
const chosen = (answer: unknown) => ({ name: "Ana", answer, period: "day", end: new Date(2026, 10, 30).toISOString(), timeZone: zone }) as never;
const held = (over: Partial<Budget> = {}, unpriced: Read["unpriced"] = false) => {
  const hold: Budget = {
    ...atBudget[0]!,
    id: "agent_mail",
    waiting: { jobs: 3, chats: 1, consults: 0, workflowRuns: 0, pollItems: 20, tableChanges: 3 },
    ...over,
  };
  return read({ paused: "step", holds: [hold], held: [{ stepRunId: "step_chat", holds: [hold], unpriced }] });
};

test("a manager tops up the budget holding the chat, promising only what it does, and the reply comes", async () => {
  fake.spending.job.mockResolvedValue(held());
  fake.spending.topUp.mockResolvedValue(undefined as never);
  mount(true);
  // A quarter of its $10, rounded up to a dollar.
  const field = await screen.findByLabelText("Top-up for today");
  expect((field as HTMLInputElement).value).toBe("3");
  fireEvent.change(field, { target: { value: "10" } });
  fake.spending.job.mockResolvedValue(read());
  // What else the budget holds may still wait at another limit: the button promises none of it.
  fireEvent.click(screen.getByRole("button", { name: "Let it spend $10 more today" }));
  // Bound to the budget as the form showed it.
  await vi.waitFor(() =>
    expect(fake.spending.topUp).toHaveBeenCalledWith({
      subject: { scope: "agent", agentId: "agent_mail" },
      cents: 1000,
      seen: { period: "day", cents: 1000, end: new Date(2026, 10, 30) },
    }),
  );
  // Read again: no longer paused, the notice goes.
  await vi.waitFor(() => expect(screen.queryByRole("status")).toBeNull());
});

test("the top-up stays off until the budgets are read again, so a second click can't add it twice; then it is the next budget's own", async () => {
  const agent = held().holds[0] as Budget;
  // Reset later, so topped up first.
  const all: Budget = { ...agent, scope: "workspace", id: null, name: null, cents: 1_000, resetsAt: new Date(2026, 11, 1), period: "month" };
  const both = (holds: Budget[]) => read({ paused: "step", holds, held: [{ stepRunId: "step_chat", holds, unpriced: false }] });
  fake.spending.job.mockResolvedValue(both([agent, all]));
  fake.spending.topUp.mockResolvedValue(undefined as never);
  mount(true);
  const first = await screen.findByRole<HTMLButtonElement>("button", { name: "Let it spend $3 more this month" });
  let answer!: (read: Read) => void;
  fake.spending.job.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  const reads = fake.spending.job.mock.calls.length;
  fireEvent.click(first);
  await vi.waitFor(() => expect(fake.spending.job.mock.calls.length).toBeGreaterThan(reads));
  expect(first.disabled).toBe(true);
  fireEvent.click(first);
  expect(fake.spending.topUp).toHaveBeenCalledTimes(1);
  // The agent's holds it still: a quarter of its $500.
  answer(both([{ ...agent, cents: 50_000 }]));
  const next = await screen.findByRole<HTMLButtonElement>("button", { name: "Let it spend $125 more today" });
  expect(screen.getByLabelText<HTMLInputElement>("Top-up for today").value).toBe("125");
  expect(next.disabled).toBe(false);
});

test("a top-up whose budgets can't be read again stays off, so a second click can't add it twice, until a read answers", async () => {
  fake.spending.job.mockResolvedValue(held());
  fake.spending.topUp.mockResolvedValue(undefined as never);
  mount(true);
  const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Let it spend $3 more today" });
  fake.spending.job.mockRejectedValue(new ORPCError("BAD_GATEWAY", { status: 502 }));
  const reads = fake.spending.job.mock.calls.length;
  fireEvent.click(button);
  await vi.waitFor(() => expect(fake.spending.job.mock.calls.length).toBeGreaterThan(reads));
  // The failed read has settled, and the page has heard of it.
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(fake.spending.topUp).toHaveBeenCalledTimes(1);
  // Held still, at another limit: the next poll says so, and the budget may be topped up again.
  fake.spending.job.mockResolvedValue(held());
  await vi.waitFor(() => expect(button.disabled).toBe(false), { timeout: POLL_MS + 1000 });
});

test("a top-up refused because the budget changed meanwhile says so, and reads the budget again", async () => {
  fake.spending.job.mockResolvedValue(held());
  fake.spending.topUp.mockRejectedValue(Object.assign(new Error("changed"), { code: "CONFLICT" }));
  mount(true);
  await screen.findByLabelText("Top-up for today");
  // Made monthly meanwhile: read again, the form tops up this month.
  fake.spending.job.mockResolvedValue(held({ period: "month", resetsAt: new Date(2026, 11, 1) }));
  fireEvent.click(screen.getByRole("button", { name: "Let it spend $3 more today" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "This budget changed since you saw it, so nothing was added. Check it as it is now before topping it up.",
  );
  expect(await screen.findByLabelText("Top-up for this month")).toBeTruthy();
});

test("a member reads that a manager can let it spend more, then what one chose, and gets no top-up", async () => {
  workspace.role = "member";
  fake.spending.job.mockResolvedValue(held());
  mount(true);
  expect((await screen.findByRole("status")).textContent).toContain("The reply comes at midnight, or sooner if a manager lets the budget spend more.");
  expect(screen.queryByRole("button")).toBeNull();
  cleanup();
  fake.spending.job.mockResolvedValue(held({ chosen: chosen({ kind: "notice", action: "waited" }) }));
  mount(true);
  expect((await screen.findByRole("status")).textContent).toContain("Ana chose to wait until midnight.");
  workspace.role = "manager";
});

test("a call on a model with no price says so: a manager gets the way to its price, a member is told to ask", async () => {
  fake.spending.job.mockResolvedValue(held({}, "cloud"));
  mount(true);
  const status = await screen.findByRole("status");
  expect(status.textContent).toContain("This model has no price set, so it counts at the highest listed rate.");
  expect(screen.getByRole("link", { name: "Set its price" }).getAttribute("href")).toBe("/settings/spending#spending-prices");
  cleanup();
  workspace.role = "member";
  mount(true);
  expect((await screen.findByRole("status")).textContent).toContain(
    "This model has no price set, so it counts at the highest listed rate. Ask a manager to set its price.",
  );
  expect(screen.queryByRole("link")).toBeNull();
  workspace.role = "manager";
});

test("a CLI's call on a model with no price says so, with no price to set: only the list prices a CLI's models", async () => {
  fake.spending.job.mockResolvedValue(held({}, "cli"));
  mount(true);
  expect((await screen.findByRole("status")).textContent).toContain("This model has no price set, so it counts at the highest listed rate.");
  expect(screen.queryByRole("link", { name: "Set its price" })).toBeNull();
  cleanup();
  workspace.role = "member";
  mount(true);
  expect((await screen.findByRole("status")).textContent).not.toContain("Ask a manager to set its price.");
  workspace.role = "manager";
});

test("the conversation's estimate says when part of it is on a model with no price, unless its pause already does", async () => {
  fake.spending.job.mockResolvedValue(read({ priceNotSet: true }));
  mount(false);
  expect(await screen.findByText("This conversation: about $3.20")).toBeTruthy();
  expect(screen.getByText("Price not set: estimated at the list's highest rates")).toBeTruthy();
  cleanup();
  fake.spending.job.mockResolvedValue({ ...held({}, "cli"), priceNotSet: true });
  mount(true);
  await screen.findByRole("status");
  expect(screen.queryByText("Price not set: estimated at the list's highest rates")).toBeNull();
});
