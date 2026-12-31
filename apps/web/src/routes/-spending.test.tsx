// @vitest-environment jsdom
import "../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../lib/query-client.ts";
import { permissionsAt } from "../test/permissions.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  retainSearchParams: () => () => ({}),
  useNavigate: () => vi.fn(),
  Link: ({ children, to, params, "aria-label": label }: { children: React.ReactNode; to: string; params?: { id: string }; "aria-label"?: string }) => (
    <a href={params ? to.replace("$id", params.id) : to} aria-label={label}>
      {children}
    </a>
  ),
}));
const { WorkspaceScope } = await import("../lib/workspace.tsx");
const { Route } = await import("./_app.settings.spending.tsx");
type Spending = Awaited<ReturnType<typeof fake.spending.workspace>>;
type Month = Awaited<ReturnType<typeof fake.spending.month>>;
type Budget = Month["budgets"][number];
type Prices = Awaited<ReturnType<typeof fake.spending.prices>>;
type AgentRead = Awaited<ReturnType<typeof fake.spending.agent>>;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

/** The reader's own time zone: a budget counted in it says no zone. */
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** A workspace nobody set limits on, in the reader's time zone, with nothing spent this month. */
const spendingOf = (over: Partial<Spending> = {}, month: Partial<Spending["month"]> = {}): Spending => ({
  timeZone: zone,
  timeZoneSet: true,
  budget: { cents: 5000, period: "month" },
  budgetSet: false,
  jobLimitCents: 500,
  ...over,
  month: {
    start: new Date("2026-12-01T10:00:00Z"),
    end: new Date("2027-01-01T10:00:00Z"),
    since: null,
    spentMicros: 0,
    estimatedMicros: 0,
    subscriptionMicros: 0,
    limitMicros: 50_000_000,
    leftMicros: 50_000_000,
    reached: false,
    ...month,
  },
});

const NONE = { estimatedMicros: 0, subscriptionMicros: 0 };
const dayEnd = new Date("2026-12-05T00:00:00Z");
// January 1 at midnight in the test host's time zone, in which the reset words name it.
const monthEnd = new Date(2027, 0, 1);

/** The workspace's budget row: $50 this month, nothing spent. */
const workspaceRow = {
  scope: "workspace",
  period: "month",
  spend: NONE,
  limitMicros: 50_000_000,
  reached: false,
  reachedAt: null,
  resetsAt: monthEnd,
} as const satisfies Budget;

/** An agent's budget row: $10 a day, nothing spent. */
const agentRow = (over: Partial<Extract<Budget, { scope: "agent" }>> = {}): Budget => ({
  scope: "agent",
  agentId: "agent_mail",
  name: "Mail triage",
  period: "day",
  spend: NONE,
  limitMicros: 10_000_000,
  leftMicros: 10_000_000,
  reached: false,
  reachedAt: null,
  resetsAt: dayEnd,
  ...over,
});

/** A trigger's budget row: $40 a day, nothing spent. */
const triggerRow = (over: Partial<Extract<Budget, { scope: "trigger" }>> = {}): Budget => ({
  scope: "trigger",
  triggerId: "trg_invoice",
  name: "New invoice",
  deleted: false,
  agentId: "agent_clerk",
  agentName: "Invoice clerk",
  period: "day",
  spend: NONE,
  limitMicros: 40_000_000,
  leftMicros: 40_000_000,
  reached: false,
  reachedAt: null,
  resetsAt: dayEnd,
  ...over,
});

/** This month's reads: nothing spent, the workspace's budget and its limit per Job. */
const monthOf = (over: Partial<Month> = {}): Month => ({
  byAgent: [],
  byModel: [],
  budgets: [workspaceRow],
  jobLimits: [{ scope: "workspace", cents: 500, paused: 0 }],
  ...over,
});

type Usage = Awaited<ReturnType<typeof fake.spending.usage>>;
type UsageRow = Usage["rows"][number];
/** A usage row: Anthropic on a key, 1M tokens in (400K cached) and 200K out, $2 counted. */
const usageRow = (over: Partial<UsageRow> = {}): UsageRow => ({
  day: "2026-12-21",
  harnessId: "h_anthropic",
  harnessName: "Anthropic",
  provider: "anthropic",
  model: "claude-x",
  credential: "key",
  calls: 10,
  inputTokens: 1_000_000,
  cachedTokens: 400_000,
  outputTokens: 200_000,
  costMicros: 2_000_000,
  valueMicros: 2_000_000,
  unpricedCalls: 0,
  estimatedCalls: 0,
  ...over,
});
const usageOf = (over: Partial<Usage> = {}): Usage => ({ timeZone: "UTC", from: "2026-12-01", to: "2026-12-22", keptFrom: "2026-12-01", rows: [], ...over });

const daysBetween = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86_400_000;

type Shares = Awaited<ReturnType<typeof fake.spending.shares>>;
/** A share of the subscriptions' value: 1M tokens in, 200K out, worth `dollars` at list price. */
const part = (dollars: number, share: number | null, over: Partial<Shares["total"]> = {}): Shares["total"] => ({
  calls: dollars > 0 ? 4 : 0,
  inputTokens: dollars > 0 ? 1_000_000 : 0,
  cachedTokens: 0,
  outputTokens: dollars > 0 ? 200_000 : 0,
  valueMicros: dollars * 1_000_000,
  share,
  unpricedCalls: 0,
  unvaluedCalls: 0,
  ...over,
});
const sharesOf = (over: Partial<Shares> = {}): Shares => ({
  timeZone: "UTC",
  from: "2026-12-01",
  to: "2026-12-22",
  keptFrom: "2026-12-01",
  total: part(0, null),
  named: true,
  people: [],
  others: null,
  former: null,
  shared: part(0, null),
  unknown: part(0, null),
  ...over,
});

/** The page, opened by a person with `role` in the workspace, with this month's reads and the prices. */
function open(spending: Spending, role: "owner" | "manager" | "member" = "owner", { month = monthOf(), prices = [] }: { month?: Month; prices?: Prices } = {}) {
  fake.spending.workspace.mockResolvedValue(spending);
  fake.spending.month.mockResolvedValue(month);
  fake.spending.prices.mockResolvedValue(prices);
  if (!fake.spending.usage.getMockImplementation()) fake.spending.usage.mockResolvedValue(usageOf());
  if (!fake.spending.shares.getMockImplementation()) fake.spending.shares.mockResolvedValue(sharesOf());
  if (!fake.spending.periodTotals.getMockImplementation()) fake.spending.periodTotals.mockRejectedValue(new Error("not read"));
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role, permissions: permissionsAt(role) }]} w="w">
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
}

// The time zone field suggests zones: a combobox.
const field = (name: string) => screen.getByRole<HTMLInputElement>(name === "Budget time zone" ? "combobox" : "textbox", { name });
const SETTINGS = "Job limits and workspace settings";

/** A table's rows below its header, each as its cells' text. */
async function tableRows(name: string) {
  const table = await screen.findByRole("table", { name });
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((row) => [...row.querySelectorAll("th, td")].map((c) => c.textContent));
}

/** The Agents and triggers list's rows, each as its text. */
async function agentLines() {
  const list = await screen.findByRole("list", { name: "Agents and triggers" });
  return within(list)
    .getAllByRole("listitem")
    .map((li) => li.textContent);
}

/** "2:02 PM", as the page writes a time. */
const time = (at: Date) => new Intl.DateTimeFormat("en", { timeStyle: "short" }).format(at);
const spend = (dollars: number) => ({ estimatedMicros: dollars * 1_000_000, subscriptionMicros: 0 });

/** `spending.agent`'s read of an agent with a $10 daily budget, of which `spent` dollars are spent. */
const agentRead = (spent: number, over: Partial<NonNullable<AgentRead["budget"]>> = {}, others: AgentRead["others"] = []): AgentRead => ({
  budget: {
    period: "day",
    cents: 1000,
    spend: spend(spent),
    limitMicros: 10_000_000,
    leftMicros: Math.max(0, 10_000_000 - spent * 1_000_000),
    reached: spent >= 10,
    reachedAt: null,
    resetsAt: dayEnd,
    waiting: null,
    ...over,
  },
  jobLimit: { cents: null, workspaceCents: 500 },
  others,
});

test("Job limits and settings › a manager changes the limit per Job and the time zone in one save", async () => {
  const user = userEvent.setup();
  open(spendingOf(), "manager");
  await screen.findByRole("heading", { name: SETTINGS });
  const typed = async (name: string, value: string) => {
    await user.clear(field(name));
    await user.type(field(name), value);
  };
  await typed("Limit per Job", "12.50");
  await typed("Budget time zone", "America/Denver");
  fake.spending.workspace.mockResolvedValue(spendingOf({ jobLimitCents: 1250, timeZone: "America/Denver" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved.");
  expect(fake.spending.setJobLimit.mock.calls[0]![0]).toEqual({ scope: "workspace", cents: 1250 });
  expect(fake.spending.setTimeZone.mock.calls[0]![0]).toEqual({ timeZone: "America/Denver" });
  // The budget is the summary's own editor's, never this form's.
  expect(fake.spending.setBudget).not.toHaveBeenCalled();
});

test("Job limits and settings › an amount that isn't one is refused before saving", async () => {
  const user = userEvent.setup();
  open(spendingOf(), "owner");
  await user.clear(await screen.findByRole("textbox", { name: "Limit per Job" }));
  await user.type(field("Limit per Job"), "5.555");
  expect(screen.getByRole("alert").textContent).toBe("An amount in dollars, up to $1,000,000");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
});

test("Job limits and settings › a member reads them as text, with the Jobs paused at each limit", async () => {
  open(spendingOf({ budget: null, budgetSet: true, timeZoneSet: false }, { limitMicros: null, leftMicros: null }), "member", {
    month: monthOf({
      jobLimits: [
        { scope: "workspace", cents: 500, paused: 3 },
        { scope: "agent", agentId: "agent_weekly", name: "Weekly report", cents: 2000, paused: 0 },
        {
          scope: "trigger",
          triggerId: "trg_invoice",
          name: "New invoice",
          deleted: false,
          agentId: "agent_clerk",
          agentName: "Invoice clerk",
          cents: 300,
          paused: 1,
        },
        { scope: "trigger", triggerId: "trg_gone", name: "Old mail", deleted: true, agentId: "agent_mail", agentName: "Mail triage", cents: 100, paused: 2 },
      ],
    }),
  });
  expect(await screen.findByText("Managers change these.")).toBeTruthy();
  expect(screen.getByText(`$5 per Job · ${zone}`)).toBeTruthy();
  expect(screen.queryAllByRole("textbox")).toEqual([]);
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  expect(screen.queryByRole("button", { name: /budget/i })).toBeNull();
  // Not asked for the time zone either: it is a manager's.
  expect(screen.queryByRole("heading", { name: "Which time zone do budgets count in?" })).toBeNull();
  expect(screen.getAllByRole("definition").map((d) => d.textContent)).toEqual(["$5", zone]);
  expect(await tableRows("Limits per Job")).toEqual([
    ["Workspace default", "$5", "3"],
    ["Weekly report", "$20", "0"],
    ["New invoice, a trigger of Invoice clerk", "$3", "1"],
    ["Old mail (Deleted)", "$1", "2"],
  ]);
});

test("Job limits and settings › the time zone is asked of a manager until one is saved, with the browser's filled in", async () => {
  const user = userEvent.setup();
  open(spendingOf({ timeZone: "UTC", timeZoneSet: false }), "manager");
  const ask = (await screen.findByRole("heading", { name: "Which time zone do budgets count in?" })).closest("section")!;
  expect(within(ask).getByRole<HTMLInputElement>("combobox", { name: "Budget time zone" }).value).toBe(zone);
  await user.click(within(ask).getByRole("button", { name: "Save" }));
  expect(fake.spending.setTimeZone.mock.calls[0]![0]).toEqual({ timeZone: zone });
  cleanup();
  open(spendingOf({ timeZone: "Europe/Paris", timeZoneSet: true }), "manager");
  await screen.findByRole("heading", { name: SETTINGS });
  expect(screen.queryByRole("heading", { name: "Which time zone do budgets count in?" })).toBeNull();
});

test("Job limits and settings › a save sends every change before the first answers, and a refusal stays said once the rest is read again", async () => {
  const user = userEvent.setup();
  open(spendingOf(), "owner");
  await user.clear(await screen.findByRole("textbox", { name: "Limit per Job" }));
  await user.type(field("Limit per Job"), "10");
  // Another zone than the one read, whatever the machine's.
  const other = zone === "UTC" ? "Europe/Paris" : "UTC";
  await user.clear(field("Budget time zone"));
  await user.type(field("Budget time zone"), other);
  let answer!: () => void;
  fake.spending.setTimeZone.mockImplementation(() => new Promise<undefined>((resolve) => (answer = () => resolve(undefined))));
  fake.spending.setJobLimit.mockRejectedValue(new Error("Only a manager can change this."));
  fake.spending.workspace.mockResolvedValue(spendingOf({ timeZone: other }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  // Both go out while the first is still unanswered.
  await vi.waitFor(() => {
    expect(fake.spending.setTimeZone).toHaveBeenCalledTimes(1);
    expect(fake.spending.setJobLimit).toHaveBeenCalledTimes(1);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(fake.spending.workspace).toHaveBeenCalledTimes(1);
  answer();
  await vi.waitFor(() => expect(fake.spending.workspace).toHaveBeenCalledTimes(2));
  expect((await screen.findByRole("alert")).textContent).toBe("Only a manager can change this.");
  expect(screen.queryByText("Saved.")).toBeNull();
});

test("Job limits and settings › the checkpoint changes in the same save within its bounds, and members read it", async () => {
  const user = userEvent.setup();
  fake.workspace.checkpoint.mockResolvedValue({ checkpoint: 100 });
  open(spendingOf(), "owner");
  const jobs = await screen.findByRole<HTMLInputElement>("spinbutton", { name: "Checkpoint" });
  expect(jobs.value).toBe("100");
  await user.clear(jobs);
  await user.type(jobs, "0");
  expect(screen.getByRole("alert").textContent).toBe("A whole number from 1 to 100,000");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
  await user.clear(jobs);
  await user.type(jobs, "250");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved.");
  expect(fake.workspace.setCheckpoint.mock.calls[0]![0]).toEqual({ checkpoint: 250 });
  cleanup();

  open(spendingOf(), "member");
  await screen.findByText("Managers change these.");
  expect(await screen.findByText("Ask every 100 Jobs")).toBeTruthy();
  expect(screen.queryByRole("spinbutton")).toBeNull();
});

/** The Workspace budget section. */
const summary = async () => (await screen.findByRole("heading", { name: "Workspace budget" })).closest("section")!;

test("Workspace budget › percent used and dollars left, the two kinds labelled apart, and no budget, $0 and reached each in their words", async () => {
  open(spendingOf({}, { spentMicros: 34_000_000, estimatedMicros: 26_000_000, subscriptionMicros: 8_000_000, leftMicros: 16_000_000 }), "member");
  let s = await summary();
  expect(within(s).getByText("68% used")).toBeTruthy();
  expect(within(s).getByText("$34.00 of $50.00")).toBeTruthy();
  expect(within(s).getByText("$16.00 left · resets on January 1")).toBeTruthy();
  const kinds = within(s)
    .getAllByRole("term")
    .map((d) => d.textContent);
  expect(kinds).toEqual(["Estimated API cost", "Included in subscriptions, at list price"]);
  expect(within(s).getByText("$26.00")).toBeTruthy();
  expect(within(s).getByText("$8.00")).toBeTruthy();
  // Personal plans are said to be out of it.
  expect(within(s).getByText(/Personal plans aren't counted here\./)).toBeTruthy();
  // A member reads it: no editor.
  expect(within(s).queryByRole("button", { name: /budget|Top up/ })).toBeNull();
  cleanup();

  open(spendingOf({ budget: null, budgetSet: true }, { limitMicros: null, leftMicros: null }));
  s = await summary();
  expect(within(s).getByText("No monthly budget")).toBeTruthy();
  expect(within(s).queryByText(/% used/)).toBeNull();
  expect(within(s).getByRole("button", { name: "Set budget" })).toBeTruthy();
  expect(within(s).queryByRole("button", { name: "Top up this month" })).toBeNull();
  cleanup();

  open(spendingOf({ budget: { cents: 0, period: "month" }, budgetSet: true }, { limitMicros: 0, leftMicros: 0, reached: true }));
  s = await summary();
  expect(within(s).getByText("$0 budget")).toBeTruthy();
  expect(within(s).queryByText(/% used/)).toBeNull();
  cleanup();

  open(spendingOf({}, { spentMicros: 50_000_000, estimatedMicros: 50_000_000, leftMicros: 0, reached: true, since: new Date("2026-12-29T10:00:00Z") }));
  s = await summary();
  expect(within(s).getByText("Reached · its work pauses until January 1")).toBeTruthy();
  expect(within(s).getByText(/Since December 29/)).toBeTruthy();
  cleanup();

  open(spendingOf());
  s = await summary();
  expect(within(s).getByText("Nothing spent yet this month.")).toBeTruthy();
  expect(within(s).getByText("0% used")).toBeTruthy();
});

test("Workspace budget › its bar is hidden from screen readers and moves from the previous total", async () => {
  open(spendingOf({}, { spentMicros: 12_000_000, estimatedMicros: 12_000_000, leftMicros: 38_000_000 }));
  const s = await summary();
  const bar = s.querySelector("[data-slot='spending-bar']")!;
  expect(bar.getAttribute("aria-hidden")).toBe("true");
  const fill = s.querySelector<HTMLElement>("[data-slot='spending-fill']")!;
  expect(fill.style.width).toBe("24%");
  expect(fill.className).toContain("transition-[width]");
  expect(fill.className).toContain("motion-reduce:transition-none");
  expect(screen.queryByRole("progressbar")).toBeNull();
});

test("Workspace budget › its tokens open to each harness and model, with cached input and output, unpriced and plan rows said", async () => {
  const user = userEvent.setup();
  const model = (over: Partial<Month["byModel"][number]>): Month["byModel"][number] => ({
    harnessId: "h_anthropic",
    harnessName: "Anthropic",
    model: "claude-x-preview",
    planLogin: false,
    notSet: true,
    sizeEstimated: false,
    inputTokens: 1_100_000,
    cachedTokens: 900_000,
    outputTokens: 40_000,
    spend: { estimatedMicros: 2_420_000, subscriptionMicros: 0 },
    ...over,
  });
  open(spendingOf({}, { spentMicros: 17_840_000, estimatedMicros: 4_840_000, subscriptionMicros: 13_000_000 }), "owner", {
    month: monthOf({
      byModel: [
        model({}),
        model({
          harnessId: "h_cli",
          harnessName: "Codex on studio",
          model: "gpt-x",
          planLogin: true,
          spend: { estimatedMicros: 0, subscriptionMicros: 13_000_000 },
        }),
        model({ model: "claude-x", notSet: false, sizeEstimated: true }),
      ],
    }),
    prices: pricesOf(),
  });
  const toggle = await screen.findByRole("button", { name: /^3\.4M tokens\s*·\s*3\.3M in \(2\.7M cached\) · 120K out$/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await user.click(toggle);
  expect(await tableRows("By harness and model")).toEqual([
    ["Anthropic · claude-x-previewPrice not set: estimated at $4 / $20", "1.1M (900K) / 40K", "$2.42"],
    [
      "Codex on studio · gpt-xPrice not set: estimated at the list's highest ratesSubscription use",
      "1.1M (900K) / 40K",
      "$13.00$0.00 estimated, $13.00 subscription use",
    ],
    ["Anthropic · claude-xEstimated from size", "1.1M (900K) / 40K", "$2.42"],
  ]);
  expect(screen.getByText("1 without a price")).toBeTruthy();
  expect(await tableRows("Prices on Anthropic")).toEqual([
    ["claude-x-previewPrice not set: estimated at $4 / $20", "—", "—", "—", "—", "Set"],
    ["claude-x", "$2", "$10", "$0.20", "$2.50", "Edit"],
  ]);
  expect(await tableRows("Prices on Local")).toEqual([["local-model", "This endpoint doesn’t charge", "Edit"]]);
});

test("Budget editor › a recurring change previews what is left and when it resets, then says whether anything still holds the work", async () => {
  const user = userEvent.setup();
  const spent = spendingOf({}, { spentMicros: 34_000_000, estimatedMicros: 34_000_000, leftMicros: 16_000_000 });
  open(spent, "owner");
  await user.click(within(await summary()).getByRole("button", { name: "Edit recurring budget" }));
  const amount = await screen.findByRole<HTMLInputElement>("textbox", { name: "Amount per month" });
  expect(amount.value).toBe("50");
  await user.clear(amount);
  await user.type(amount, "60");
  expect(screen.getByText("$34.00 spent this month: $26.00 would be left of $60.00 until it resets on January 1.")).toBeTruthy();
  expect(screen.getByText("Each month: $60.")).toBeTruthy();
  await user.clear(amount);
  await user.type(amount, "34");
  expect(screen.getByText("$34.00 already spent this month: at $34.00, its work would pause until it resets on January 1.")).toBeTruthy();
  await user.clear(amount);
  await user.type(amount, "0");
  expect(screen.getByText("$0 pauses its work at once, until someone raises it.")).toBeTruthy();
  // Removing it isn't setting it to $0, and says so.
  await user.click(screen.getByRole("radio", { name: "No budget" }));
  expect(screen.getByText(/^No monthly budget: only agent and trigger budgets/)).toBeTruthy();
  await user.click(screen.getByRole("radio", { name: "Per month" }));
  await user.clear(screen.getByRole("textbox", { name: "Amount per month" }));
  await user.type(screen.getByRole("textbox", { name: "Amount per month" }), "45,5");
  fake.spending.workspace.mockResolvedValue(spendingOf({ budget: { cents: 4550, period: "month" } }, { limitMicros: 45_500_000 }));
  await user.click(screen.getByRole("button", { name: "Save budget" }));
  expect(await screen.findByText("Saved.")).toBeTruthy();
  expect(fake.spending.setBudget.mock.calls.map((c) => c[0])).toEqual([{ scope: "workspace", cents: 4550 }]);
  // Escape closes it and gives the focus back to its opener.
  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Edit recurring budget"));
});

test("Budget editor › $0 with this period's top-up still left says what is left, not that work pauses at once; removing a trigger's budget names its agent's", async () => {
  const user = userEvent.setup();
  // $10 a day topped up by $5, $2 spent.
  fake.spending.agent.mockResolvedValue(agentRead(2, { limitMicros: 15_000_000, leftMicros: 13_000_000 }));
  open(spendingOf(), "owner", { month: monthOf({ budgets: [workspaceRow, agentRow({ spend: spend(2) })] }) });
  await user.click(await screen.findByRole("button", { name: "Edit Mail triage's budget" }));
  const amount = await screen.findByRole<HTMLInputElement>("textbox", { name: "Amount per day" });
  await user.clear(amount);
  await user.type(amount, "0");
  expect(screen.getByText("$2.00 spent today: $3.00 would be left of $5.00 until it resets at midnight.")).toBeTruthy();
  expect(screen.queryByText("$0 pauses its work at once, until someone raises it.")).toBeNull();
  await user.click(screen.getByRole("radio", { name: "No budget" }));
  expect(screen.getByText(/^No budget: its triggers' budgets, the workspace budget/)).toBeTruthy();
});

test("Budget editor › a period change previews from the server's total for that period, or says what counts without one", async () => {
  const user = userEvent.setup();
  fake.spending.agent.mockResolvedValue(agentRead(3));
  fake.spending.periodTotals.mockResolvedValue({
    day: { period: "day", start: new Date("2026-12-04T00:00:00Z"), end: dayEnd, settledMicros: 3_000_000 },
    month: { period: "month", start: new Date("2026-12-01T00:00:00Z"), end: monthEnd, settledMicros: 8_000_000 },
  });
  open(spendingOf(), "owner", { month: monthOf({ budgets: [workspaceRow, agentRow({ spend: spend(3) })] }) });
  await user.click(await screen.findByRole("button", { name: "Edit Mail triage's budget" }));
  await user.click(await screen.findByRole("radio", { name: "Per month" }));
  // The month's own total, $8, never the day's $3 times anything.
  expect(await screen.findByText("$8.00 spent this month: $2.00 would be left of $10.00 until it resets on January 1.")).toBeTruthy();
  expect(fake.spending.periodTotals.mock.calls[0]![0]).toEqual({ scope: "agent", agentId: "agent_mail" });
  // Another limit still holds its work once saved: said.
  fake.spending.agent.mockResolvedValue(
    agentRead(3, { period: "month", cents: 1000, resetsAt: monthEnd }, [
      { scope: "workspace", period: "month", limitMicros: 50_000_000, leftMicros: 0, reached: true, resetsAt: monthEnd },
    ] as AgentRead["others"]),
  );
  await user.click(screen.getByRole("button", { name: "Save budget" }));
  expect(await screen.findByText("Saved, but a limit still holds some of its work. See what waits.")).toBeTruthy();
  expect(fake.spending.setBudget.mock.calls[0]![0]).toEqual({ scope: "agent", agentId: "agent_mail", budget: { period: "month", cents: 1000 } });
  cleanup();

  // Without the total, it says what counts and gives no number.
  fake.spending.periodTotals.mockReset();
  fake.spending.periodTotals.mockRejectedValue(new Error("down"));
  fake.spending.agent.mockResolvedValue(agentRead(3));
  open(spendingOf(), "owner", { month: monthOf({ budgets: [workspaceRow, agentRow({ spend: spend(3) })] }) });
  await user.click(await screen.findByRole("button", { name: "Edit Mail triage's budget" }));
  await user.click(await screen.findByRole("radio", { name: "Per month" }));
  expect(await screen.findByText("What it already spent this month counts toward it. It resets on January 1.")).toBeTruthy();
  expect(screen.queryByText(/would be left/)).toBeNull();
});

/** The Usage section. */
const usage = async () => (await screen.findByRole("heading", { name: "Usage" })).closest("section")!;

test("Usage › tokens or what budgets counted, personal subscriptions left out, by model with cached input and output", async () => {
  const user = userEvent.setup();
  fake.spending.usage.mockResolvedValue(
    usageOf({
      rows: [
        usageRow(),
        usageRow({
          day: "2026-12-20",
          harnessId: "h_cli",
          harnessName: "Codex on studio",
          provider: "openai",
          model: "gpt-x",
          credential: "shared",
          costMicros: 1_000_000,
          unpricedCalls: 2,
        }),
        // A person's own subscription: never in the workspace's usage.
        usageRow({ credential: "personal", costMicros: 0, inputTokens: 9_000_000 }),
        usageRow({ credential: "unknown", costMicros: 0, inputTokens: 9_000_000 }),
      ],
    }),
  );
  open(spendingOf({ timeZone: "UTC" }), "member");
  const u = await usage();
  expect(await within(u).findByText("2.4M tokens processed")).toBeTruthy();
  expect(within(u).getByText(/Personal subscriptions and Private model keys aren't included\./)).toBeTruthy();
  expect(await tableRows("Token breakdown")).toEqual([
    ["Anthropic · claude-xEstimated API cost", "1M (400K) / 200K", "50%", "$2.00"],
    ["Codex on studio · gpt-xShared plan · at list price, not charged2 calls without a price, at the highest rates", "1M (400K) / 200K", "50%", "$1.00"],
  ]);
  await user.click(within(u).getByRole("radio", { name: "Costs" }));
  expect(within(u).getByText("$3.00 counted toward budgets")).toBeTruthy();
  expect(within(u).getByText(/These dates don't change the budgets above\./)).toBeTruthy();
  expect((await tableRows("Cost breakdown")).map((r) => r[2])).toEqual(["66.7%", "33.3%"]);
  // The workspace budget above stays this month's.
  expect(within(await summary()).getByText("Nothing spent yet this month.")).toBeTruthy();
});

test("Usage › only personal subscriptions' use in these dates: it counted nothing and says where that use is, never that nothing was used", async () => {
  fake.spending.usage.mockResolvedValue(usageOf({ rows: [usageRow({ credential: "personal", costMicros: 0, inputTokens: 1_000_000 })] }));
  open(spendingOf({ timeZone: "UTC" }), "member");
  const u = await usage();
  expect(
    await within(u).findByText("Nothing counted toward budgets in these dates. Personal subscriptions and Private model keys aren't included."),
  ).toBeTruthy();
  expect(within(u).queryByText("No use in these dates.")).toBeNull();
});

test("Usage › days no longer kept say so, never 0, in the rows and the chart's readout", async () => {
  const user = userEvent.setup();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-22T14:30:00Z"));
  try {
    fake.spending.usage.mockResolvedValue(
      usageOf({ from: "2026-12-16", to: "2026-12-22", keptFrom: "2026-12-21", rows: [usageRow(), usageRow({ day: "2026-12-22" })] }),
    );
    open(spendingOf({ timeZone: "UTC" }));
    const u = await usage();
    await within(u).findByText("2.4M tokens processed");
    expect(fake.spending.usage.mock.calls[0]![0]).toEqual({ from: "2026-12-01", to: "2026-12-22" });
    expect(within(u).getByText("Days before Dec 21 are no longer kept.")).toBeTruthy();
    await user.click(within(u).getByRole("radio", { name: "Day" }));
    const days = await tableRows("Token breakdown");
    expect(days.slice(0, 3)).toEqual([
      ["Tue, Dec 22", "1.2M", "$2.00"],
      ["Mon, Dec 21", "1.2M", "$2.00"],
      ["Sun, Dec 20", "Not kept"],
    ]);
    const readout = u.querySelector("[data-slot='chart-readout']")!;
    expect(readout.textContent).toBe("Dec 22Anthropic 1.2MTotal 1.2M");
    const slider = within(u).getByRole("slider", { name: "Day" });
    // jsdom moves no range input on arrow keys: the browser test presses them.
    fireEvent.change(slider, { target: { value: "4" } });
    expect(readout.textContent).toBe("Dec 20Not kept");
  } finally {
    vi.useRealTimers();
  }
});

test("Usage › the provider and date filters read again and change the rows only", async () => {
  const user = userEvent.setup();
  fake.spending.usage.mockResolvedValue(
    usageOf({
      rows: [
        usageRow(),
        usageRow({ provider: "openai", harnessId: "h_o", harnessName: "OpenAI", model: "gpt-x" }),
        // A deleted harness's calls: their provider is unknown, and can be picked.
        usageRow({ provider: null, harnessId: "h_gone", harnessName: "Deleted harness", model: "m" }),
      ],
    }),
  );
  open(spendingOf({ timeZone: "UTC" }));
  const u = await usage();
  expect(await within(u).findByText("3.6M tokens processed")).toBeTruthy();
  await user.click(within(u).getByRole("combobox", { name: "Provider" }));
  expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["All providers", "Anthropic", "OpenAI", "Unknown provider"]);
  await user.click(await screen.findByRole("option", { name: "OpenAI" }));
  expect(await within(u).findByText("1.2M tokens processed")).toBeTruthy();
  expect((await tableRows("Token breakdown")).map((r) => r[0])).toEqual(["OpenAI · gpt-xEstimated API cost"]);
  await user.click(within(u).getByRole("combobox", { name: "Dates" }));
  await user.click(await screen.findByRole("option", { name: "Last 90 days" }));
  await vi.waitFor(() => expect(fake.spending.usage).toHaveBeenCalledTimes(2));
  const { from, to } = fake.spending.usage.mock.calls[1]![0];
  expect((Date.parse(to) - Date.parse(from)) / 86_400_000).toBe(89);
});

test("Usage › a failed read is said, and the rest of the page stays", async () => {
  fake.spending.usage.mockRejectedValue(new Error("down"));
  open(spendingOf());
  expect((await within(await usage()).findByRole("alert")).textContent).toBe("Couldn't load the usage. Reload to try again.");
  expect(await summary()).toBeTruthy();
});

test("Pause alert › a reached budget comes first, named, with what waits, a top-up and its recurring budget apart", async () => {
  const user = userEvent.setup();
  const reachedAt = new Date("2026-12-04T13:00:00Z");
  const reached = triggerRow({ spend: spend(3), limitMicros: 3_000_000, leftMicros: 0, reached: true, reachedAt });
  fake.spending.trigger.mockResolvedValue({ ...agentRead(3, { cents: 300, limitMicros: 3_000_000, leftMicros: 0, reached: true }), jobLimit: null });
  open(spendingOf({}, { spentMicros: 34_000_000, estimatedMicros: 34_000_000, leftMicros: 16_000_000 }), "manager", {
    month: monthOf({ budgets: [workspaceRow, reached] }),
  });
  const alert = await screen.findByRole("region", { name: "New invoice, a trigger of Invoice clerk: work paused" });
  // Before the workspace budget.
  expect(alert.compareDocumentPosition(await summary()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(alert).getByText("New invoice, a trigger of Invoice clerk holds work")).toBeTruthy();
  expect(within(alert).getByText(`$3.00 of $3.00 today · Reached at ${time(reachedAt)} · pauses until midnight`)).toBeTruthy();
  expect(within(alert).getByRole("button", { name: "See what waits at New invoice's budget" })).toBeTruthy();

  await user.click(within(alert).getByRole("button", { name: "Top up this period" }));
  const amount = await within(alert).findByRole<HTMLInputElement>("textbox", { name: "Add for today" });
  expect(amount.value).toBe("1");
  await user.clear(amount);
  await user.type(amount, "2");
  expect(within(alert).getByText("Today's limit becomes $5.00, with $2.00 left, until it resets at midnight.")).toBeTruthy();
  expect(within(alert).getByText("Then it's back to the recurring $3 a day.")).toBeTruthy();
  fake.spending.topUp.mockResolvedValue({ stillWaits: true });
  await user.click(within(alert).getByRole("button", { name: "Top up" }));
  expect(await within(alert).findByText("Saved, but a limit still holds some of its work. See what waits.")).toBeTruthy();
  // The budget read again holds the top-up: no preview adds it a second time.
  expect(within(alert).queryByText(/limit becomes/)).toBeNull();
  expect(fake.spending.topUp.mock.calls[0]![0]).toEqual({
    subject: { scope: "trigger", triggerId: "trg_invoice" },
    cents: 200,
    seen: { period: "day", cents: 300, end: dayEnd },
  });
  expect(fake.spending.setBudget).not.toHaveBeenCalled();
  // Saved once: it can't add the same amount again until a field changes.
  expect(within(alert).getByRole<HTMLButtonElement>("button", { name: "Top up" }).disabled).toBe(true);

  // The recurring budget is its own action, with its own editor, which starts from the recurring amount, not the top-up's.
  await user.click(within(alert).getByRole("button", { name: "Edit recurring budget" }));
  expect((await within(alert).findByRole<HTMLInputElement>("textbox", { name: "Amount per day" })).value).toBe("3");
  expect(within(alert).queryByRole("textbox", { name: "Add for today" })).toBeNull();
});

test("Pause alert › a top-up refused because the budget changed meanwhile says so", async () => {
  const user = userEvent.setup();
  fake.spending.agent.mockResolvedValue(agentRead(10));
  open(spendingOf(), "owner", { month: monthOf({ budgets: [workspaceRow, agentRow({ spend: spend(10), leftMicros: 0, reached: true })] }) });
  const alert = await screen.findByRole("region", { name: "Mail triage: work paused" });
  await user.click(within(alert).getByRole("button", { name: "Top up this period" }));
  fake.spending.topUp.mockRejectedValue(Object.assign(new Error("changed"), { code: "CONFLICT" }));
  await user.click(await within(alert).findByRole("button", { name: "Top up" }));
  expect((await within(alert).findByRole("alert")).textContent).toBe("This budget changed meanwhile. Check it and try again.");
});

test("Pause alert › a member sees what waits only; a deleted trigger's budget has no editor; none without a reached budget", async () => {
  const gone = triggerRow({
    triggerId: "trg_gone",
    name: "Old mail",
    deleted: true,
    agentId: null,
    agentName: null,
    spend: spend(40),
    leftMicros: 0,
    reached: true,
  });
  open(spendingOf(), "member", { month: monthOf({ budgets: [workspaceRow, agentRow({ spend: spend(10), leftMicros: 0, reached: true }), gone] }) });
  const alert = await screen.findByRole("region", { name: "Mail triage: work paused" });
  expect(
    within(alert)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["See what waits"]);
  cleanup();

  open(spendingOf(), "owner", { month: monthOf({ budgets: [workspaceRow, gone] }) });
  const deleted = await screen.findByRole("region", { name: "Old mail (Deleted): work paused" });
  expect(
    within(deleted)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["See what waits"]);
  cleanup();

  open(spendingOf(), "owner", { month: monthOf({ budgets: [workspaceRow, agentRow()] }) });
  await summary();
  expect(screen.queryByRole("region", { name: /work paused/ })).toBeNull();
});

test("Agents and triggers › each agent's month beside its budget, opening to its triggers and other work; deleted ones keep their names", async () => {
  const user = userEvent.setup();
  open(spendingOf(), "owner", {
    month: monthOf({
      byAgent: [
        {
          agentId: "agent_mail",
          name: "Mail triage",
          deleted: false,
          spend: spend(5),
          triggers: [
            { triggerId: "trg_mail", name: "New mail", deleted: false, spend: spend(3) },
            { triggerId: "trg_gone", name: "Old mail", deleted: true, spend: spend(1) },
          ],
          other: spend(1),
        },
        { agentId: "agent_gone", name: "Archivist", deleted: true, spend: spend(2), triggers: [], other: spend(2) },
        { agentId: null, name: "", deleted: true, spend: spend(1), triggers: [], other: spend(1) },
        {
          agentId: "agent_weekly",
          name: "Weekly report",
          deleted: false,
          spend: { estimatedMicros: 6_310_000, subscriptionMicros: 13_000_000 },
          triggers: [],
          other: { estimatedMicros: 0, subscriptionMicros: 0 },
        },
      ],
      budgets: [workspaceRow, agentRow({ spend: spend(5) }), agentRow({ agentId: "agent_clerk", name: "Invoice clerk", period: "month", resetsAt: monthEnd })],
    }),
  });
  expect(await agentLines()).toEqual([
    "Mail triageThis month: $5.00$5.00 of $10.00 today50%Under budget · resets midnightEdit",
    "Archivist (Deleted)This month: $2.00No budget",
    "Steps with no agentThis month: $1.00No budget",
    "Weekly reportThis month: $19.31$6.31 estimated, $13.00 subscription useNo budgetSet budget",
    // A budget with nothing spent yet this month still shows.
    "Invoice clerkThis month: $0.00$0.00 of $10.00 this month0%Under budget · resets January 1Edit",
  ]);
  await user.click(screen.getByRole("button", { name: "Mail triage" }));
  expect((await agentLines()).slice(1, 4)).toEqual([
    "New mailThis month: $3.00No budgetSet budget",
    "Old mail (Deleted)This month: $1.00No budget",
    "Chats, consults and other workThis month: $1.00The agent's budget applies",
  ]);
  expect(screen.getByRole("button", { name: "Edit Mail triage's budget" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Set budget for New mail" })).toBeTruthy();
});

test("Agents and triggers › a reached trigger opens its agent, says its state and offers what waits; members get no editor", async () => {
  const reachedAt = new Date("2026-12-04T14:02:00Z");
  open(spendingOf(), "member", {
    month: monthOf({
      byAgent: [
        {
          agentId: "agent_clerk",
          name: "Invoice clerk",
          deleted: false,
          spend: spend(3),
          triggers: [{ triggerId: "trg_invoice", name: "New invoice", deleted: false, spend: spend(3) }],
          other: spend(0),
        },
      ],
      budgets: [workspaceRow, triggerRow({ spend: spend(3), limitMicros: 3_000_000, leftMicros: 0, reached: true, reachedAt })],
    }),
  });
  const lines = await agentLines();
  expect(lines[1]).toBe(`New invoiceThis month: $3.00$3.00 of $3.00 today100%Reached at ${time(reachedAt)} · pauses until midnightSee what waits`);
  expect(screen.queryByRole("button", { name: /^(Edit|Set) .*budget/ })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Set a budget on another agent" })).toBeNull();
});

test("Agents and triggers › a manager sets a budget on an agent not listed, from the picker", async () => {
  const { agentRow: agentOf } = await import("../test/fixtures.ts");
  fake.agents.list.mockResolvedValue([agentOf({ id: "agent_new", name: "Researcher" })]);
  fake.spending.agent.mockResolvedValue({ ...agentRead(0), budget: null });
  open(spendingOf(), "owner", {
    month: monthOf({ byAgent: [{ agentId: "agent_mail", name: "Mail triage", deleted: false, spend: spend(1), triggers: [], other: spend(1) }] }),
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("combobox", { name: "Set a budget on another agent" }));
  await user.click(await screen.findByRole("option", { name: "Researcher" }));
  await user.click(screen.getByRole("button", { name: "Set budget" }));
  await screen.findByRole("textbox", { name: "Amount per day" });
  // Once saved, the agent is listed above; its editor stays, with what it said.
  fake.spending.month.mockResolvedValue(monthOf({ budgets: [workspaceRow, agentRow({ agentId: "agent_new", name: "Researcher" })] }));
  await user.click(screen.getByRole("button", { name: "Save budget" }));
  expect(await screen.findByText("Saved.")).toBeTruthy();
  await vi.waitFor(() => expect(fake.spending.month.mock.calls.length).toBeGreaterThan(1));
  expect(screen.getByText("Saved.")).toBeTruthy();
  // Closed, it leaves the picker: it is listed above now.
  await user.click(screen.getByRole("button", { name: "Close" }));
  await vi.waitFor(() => expect(screen.queryByRole("combobox", { name: "Set a budget on another agent" })).toBeNull());
  cleanup();

  // No agent spent or has a budget yet: a manager still sets the first one.
  open(spendingOf(), "owner", { month: monthOf() });
  expect(await screen.findByRole("combobox", { name: "Set a budget on another agent" })).toBeTruthy();
  expect(screen.queryByRole("list", { name: "Agents and triggers" })).toBeNull();
});

/** Harness "Anthropic" with an unpriced model and a priced one, and an OpenAI-compatible endpoint with its own prices. */
const pricesOf = (): Prices => [
  {
    id: "h_anthropic",
    name: "Anthropic",
    kind: "anthropic",
    models: [
      {
        model: "claude-x-preview",
        rates: { input: 4_000_000, output: 20_000_000, cacheRead: 400_000, cacheWrite: 5_000_000 },
        set: false,
        free: false,
        notSet: true,
      },
      { model: "claude-x", rates: { input: 2_000_000, output: 10_000_000, cacheRead: 200_000, cacheWrite: 2_500_000 }, set: false, free: false, notSet: false },
    ],
  },
  {
    id: "h_local",
    name: "Local",
    kind: "openai-compatible",
    models: [{ model: "local-model", rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, set: true, free: true, notSet: false }],
  },
];

test("Spending tables › a manager sets a model's own prices, says an endpoint doesn't charge, or takes the list price back", async () => {
  const user = userEvent.setup();
  open(spendingOf(), "owner", { prices: pricesOf() });
  await user.click(await screen.findByRole("button", { name: "Set the prices of claude-x-preview on Anthropic" }));
  const dialog = await screen.findByRole("dialog", { name: "Prices of claude-x-preview, per million tokens" });
  // Not on an Anthropic harness: only an OpenAI-compatible endpoint may not charge. Nor is there a price of its own to reset.
  expect(within(dialog).queryByRole("radio", { name: "This endpoint doesn’t charge" })).toBeNull();
  expect(within(dialog).queryByRole("radio", { name: "Reset to list price" })).toBeNull();
  await user.click(within(dialog).getByRole("radio", { name: "Its own prices" }));
  for (const [name, value] of [
    ["Input", "3"],
    ["Output", "15"],
    ["Cache read", "0.30"],
    ["Cache write", "3,75"],
  ] as const)
    await user.type(within(dialog).getByRole("textbox", { name }), value);
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  // Closed, and back to the button that opened it, which Radix does a tick later.
  await vi.waitFor(() => {
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Set the prices of claude-x-preview on Anthropic" }));
  });
  expect(fake.spending.setPrice.mock.calls[0]![0]).toEqual({
    harnessId: "h_anthropic",
    model: "claude-x-preview",
    price: { input: 3_000_000, output: 15_000_000, cacheRead: 300_000, cacheWrite: 3_750_000 },
  });

  // The local endpoint doesn't charge, which it may take back for the list price.
  await user.click(screen.getByRole("button", { name: "Edit the prices of local-model on Local" }));
  const local = await screen.findByRole("dialog", { name: "Prices of local-model, per million tokens" });
  expect(within(local).getByRole<HTMLButtonElement>("radio", { name: "This endpoint doesn’t charge" }).getAttribute("aria-checked")).toBe("true");
  await user.click(within(local).getByRole("radio", { name: "Reset to list price" }));
  await user.click(within(local).getByRole("button", { name: "Save" }));
  await vi.waitFor(() => expect(fake.spending.setPrice).toHaveBeenCalledTimes(2));
  expect(fake.spending.setPrice.mock.calls[1]![0]).toEqual({ harnessId: "h_local", model: "local-model", price: null });
});

test("Spending tables › a failed read of the month or the prices is said, and the rest of the page stays", async () => {
  fake.spending.workspace.mockResolvedValue(spendingOf());
  fake.spending.month.mockRejectedValue(new Error("down"));
  fake.spending.prices.mockResolvedValue([]);
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "owner", permissions: permissionsAt("owner") }]} w="w">
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  expect((await screen.findByRole("alert")).textContent).toBe("Couldn't load all of this page. Reload it to try again.");
  expect(screen.getByRole("heading", { name: SETTINGS })).toBeTruthy();
});

test("Shared plan limits › each runner's CLI plan, the harnesses on it, each window's use and reset; none without a report", async () => {
  const { runnerRow, cliHarness } = await import("../test/fixtures.ts");
  const now = Date.now();
  fake.runners.list.mockResolvedValue([
    {
      ...runnerRow({ name: "Workstation" }),
      planLimits: {
        codex: {
          windows: [{ minutes: 10080, usedPercent: 92, resetsAt: now + 3 * 3_600_000 + 60_000 }],
          reached: true,
          reportedAt: new Date(now - 5 * 60_000).toISOString(),
        },
      },
    },
  ]);
  fake.harnesses.list.mockResolvedValue([{ ...cliHarness({ name: "Codex builder", runnerId: "runner_1" }), kind: "codex" } as never]);
  open(spendingOf(), "member");
  expect(await screen.findByRole("heading", { name: "Codex on Workstation" })).toBeTruthy();
  expect(screen.getByText("Used by Codex builder · updated 5 minutes ago")).toBeTruthy();
  expect(screen.getByText("Limit reached: the CLI refuses work on this plan until a window resets.")).toBeTruthy();
  expect((await tableRows("Codex on Workstation"))[0]).toEqual(["Weekly", "92%", "in 3 hours"]);
});

/** Workstation's Codex login: its 5-hour window 86% used with a limit of 80%, its week 40% used with none. */
async function sharedLogin(role: "manager" | "member") {
  const { runnerRow } = await import("../test/fixtures.ts");
  const now = Date.now();
  const runner = (caps: Record<string, number>) => ({
    ...runnerRow({ name: "Workstation" }),
    planLimits: {
      codex: {
        windows: [
          { minutes: 300, usedPercent: 86, resetsAt: now + 82 * 60_000 },
          { minutes: 10_080, usedPercent: 40, resetsAt: now + 3 * 86_400_000 },
        ],
        reached: false,
        reportedAt: new Date(now).toISOString(),
      },
    },
    planCaps: { codex: caps },
  });
  fake.runners.list.mockResolvedValue([runner({ "300": 80 })]);
  open(spendingOf(), role);
  return { table: await screen.findByRole("table", { name: "Codex on Workstation" }), runner };
}

test("Shared plan limits › a manager sets where each window stops, keeping focus, and hears that it is saved", async () => {
  const user = userEvent.setup();
  const { table, runner } = await sharedLogin("manager");
  const five = within(table).getByRole<HTMLSelectElement>("combobox", { name: "Dispand stops at, 5-hour" });
  const week = within(table).getByRole<HTMLSelectElement>("combobox", { name: "Dispand stops at, Weekly" });
  expect([five.value, week.value]).toEqual(["80", ""]);
  expect([...week.options].map((o) => o.textContent)).toEqual(["Off", "50% used", "60% used", "70% used", "80% used", "90% used"]);
  // The table says what is used, so its bar does too, with the limit at its share.
  expect(within(table).getByRole("img", { name: "Dispand stops at 80% used" }).style.left).toBe("80%");
  expect(within(table).getAllByText(/^Past this limit: work nobody waits for is held until/)).toHaveLength(1);
  expect(screen.getByText("Work nobody waits for stops at this share. Chats go on.")).toBeTruthy();
  fake.runners.setPlanLimit.mockResolvedValue(undefined);
  fake.runners.list.mockResolvedValue([runner({ "300": 80, "10080": 70 })]);
  await user.selectOptions(week, "70");
  expect(fake.runners.setPlanLimit.mock.calls[0]![0]).toEqual({ runnerId: "runner_1", harness: "codex", window: "10080", percent: 70 });
  expect((await screen.findByText("Limit saved.")).getAttribute("role")).toBe("status");
  expect([week.value, document.activeElement]).toEqual(["70", week]);
  await user.selectOptions(week, "");
  expect(fake.runners.setPlanLimit.mock.calls[1]![0]).toMatchObject({ window: "10080", percent: null });
  expect(await screen.findByText("Limit removed.")).toBeTruthy();
});

test("Shared plan limits › a member reads each window's limit and changes none", async () => {
  const { table } = await sharedLogin("member");
  expect(within(table).queryByRole("combobox")).toBeNull();
  expect(within(table).getByText("Dispand stops at: 80% used")).toBeTruthy();
  expect(within(table).getByText("Dispand stops at: Off")).toBeTruthy();
  expect(within(table).getByRole("img", { name: "Dispand stops at 80% used" })).toBeTruthy();
  expect(within(table).getAllByText(/^Past the limit: work nobody waits for is held until/)).toHaveLength(1);
  expect(screen.getByText("Work nobody waits for stops at this share. Chats go on.")).toBeTruthy();
});

test("Shared plan limits › none when no runner reported a plan", async () => {
  const { runnerRow } = await import("../test/fixtures.ts");
  fake.runners.list.mockResolvedValue([runnerRow()]);
  open(spendingOf());
  await screen.findByRole("heading", { name: SETTINGS });
  await vi.waitFor(() => expect(fake.runners.list).toHaveBeenCalled());
  expect(screen.queryByRole("heading", { name: "Shared plan limits" })).toBeNull();
});

test("Subscription usage › the total, each person expanding to their subscriptions, then others, former people, shared and unattributed use", async () => {
  const user = userEvent.setup();
  fake.spending.shares.mockResolvedValue(
    sharesOf({
      total: part(57, 1, { inputTokens: 5_000_000, unpricedCalls: 1 }),
      people: [
        {
          ...part(24, 24 / 57),
          userId: "user_ada",
          name: "Ada",
          me: true,
          enrollments: [
            { ...part(16, 16 / 57), enrollmentId: "e1", harness: "claude-code", runnerName: "Workstation", live: true },
            { ...part(8, 8 / 57), enrollmentId: "e2", harness: "claude-code", runnerName: "Laptop", live: false },
          ],
        },
        { ...part(17, 17 / 57), userId: "user_noah", name: "Noah", me: false, enrollments: [] },
      ],
      former: part(0, null, { calls: 3, inputTokens: 1000, unpricedCalls: 2, unvaluedCalls: 1 }),
      shared: part(8, 8 / 57),
      unknown: part(8, 8 / 57),
    }),
  );
  open(spendingOf({ timeZone: "UTC" }));
  expect(await screen.findByText("5.2M tokens · $57.00 at list price · This month")).toBeTruthy();
  expect(fake.spending.shares.mock.calls[0]![0]).toEqual({ from: expect.stringMatching(/-01$/), to: expect.any(String) });
  expect(await tableRows("Subscription usage by person")).toEqual([
    ["All subscriptions1 call without a price, at the highest rates", "100%", "5.2M", "$57.00"],
    ["Ada (you)", "42.1%", "1.2M", "$24.00"],
    ["Noah", "29.8%", "1.2M", "$17.00"],
    ["People no longer here2 calls without a price, at the highest rates1 call recorded without a value", "No priced use", "1K", "$0.00"],
    ["Runners' shared plansA runner's own login: nobody's personal use", "14%", "1.2M", "$8.00"],
    ["Not attributedPersonal use whose person wasn't recorded", "14%", "1.2M", "$8.00"],
  ]);
  await user.click(screen.getByRole("button", { name: "Ada (you)" }));
  expect(screen.getByRole("button", { name: "Ada (you)" }).getAttribute("aria-expanded")).toBe("true");
  expect((await tableRows("Subscription usage by person")).slice(1, 4).map((r) => r.slice(0, 2))).toEqual([
    ["Ada (you)", "42.1%"],
    ["Claude Code on Workstation", "28.1%"],
    ["Claude Code on LaptopNo longer signed in", "14%"],
  ]);
});

test("Subscription usage › a member reads their own row and everyone else's as one; no use says so, never 0%", async () => {
  fake.spending.shares.mockResolvedValue(
    sharesOf({
      named: false,
      total: part(20, 1),
      people: [{ ...part(5, 0.25), userId: "user_me", name: "Mia", me: true, enrollments: [] }],
      others: part(15, 0.75),
    }),
  );
  open(spendingOf({ timeZone: "UTC" }), "member");
  expect((await tableRows("Subscription usage by person")).map((r) => r[0])).toEqual([
    "All subscriptions",
    "Mia (you)",
    "Other people",
    "Runners' shared plansA runner's own login: nobody's personal use",
  ]);
  cleanup();
  fake.spending.shares.mockResolvedValue(sharesOf());
  open(spendingOf({ timeZone: "UTC" }));
  expect(await screen.findByText("No work on Claude or ChatGPT subscriptions this month.")).toBeTruthy();
});

test("Subscription usage › starts on this month, reads again for another range and keeps the old figures until then", async () => {
  // Mid-month, so "This month" and "Last 30 days" ask for different ranges (on the 30th they match).
  vi.useFakeTimers({ now: new Date("2026-12-15T12:00:00Z"), toFake: ["Date"] });
  const user = userEvent.setup();
  fake.spending.shares.mockResolvedValueOnce(sharesOf({ total: part(10, 1) }));
  open(spendingOf({ timeZone: "UTC" }));
  expect(await screen.findByText("1.2M tokens · $10.00 at list price · This month")).toBeTruthy();
  expect(fake.spending.shares.mock.calls[0]![0]).toEqual({ from: expect.stringMatching(/-01$/), to: expect.any(String) });
  let release: (s: Shares) => void = () => {};
  fake.spending.shares.mockReturnValueOnce(new Promise<Shares>((r) => (release = r)));
  await user.click(screen.getByRole("combobox", { name: "Subscription usage dates" }));
  await user.click(await screen.findByRole("option", { name: "Last 30 days" }));
  await vi.waitFor(() => expect(fake.spending.shares).toHaveBeenCalledTimes(2));
  const asked = fake.spending.shares.mock.calls[1]![0];
  expect(daysBetween(asked.from, asked.to)).toBe(29);
  expect(screen.getByText("1.2M tokens · $10.00 at list price · This month")).toBeTruthy();
  expect(screen.getByRole("combobox", { name: "Subscription usage dates" }).textContent).toBe("Last 30 days");
  release(sharesOf({ total: part(20, 1) }));
  expect(await screen.findByText("1.2M tokens · $20.00 at list price · Last 30 days")).toBeTruthy();
});

test("Subscription usage › an empty range names its dates", async () => {
  const user = userEvent.setup();
  open(spendingOf({ timeZone: "UTC" }));
  expect(await screen.findByText("No work on Claude or ChatGPT subscriptions this month.")).toBeTruthy();
  await user.click(screen.getByRole("combobox", { name: "Subscription usage dates" }));
  await user.click(await screen.findByRole("option", { name: "Last 7 days" }));
  expect(await screen.findByText("No work on Claude or ChatGPT subscriptions in the last 7 days.")).toBeTruthy();
});

test("Subscription usage › says when the days asked for are no longer kept", async () => {
  fake.spending.shares.mockResolvedValue(sharesOf({ from: "2026-12-01", keptFrom: "2026-12-10", total: part(10, 1) }));
  open(spendingOf({ timeZone: "UTC" }));
  expect(await screen.findByText("Days before Dec 10 are no longer kept.")).toBeTruthy();
});

test("a manager may hold every automation from here while none is on hold; a member may not", async () => {
  const going = { held: false, readying: false, exportedAt: null, late: 0, automationsHeldAt: null, automationsHeldBy: null, waiting: null };
  fake.workspace.held.mockResolvedValue(going);
  open(spendingOf(), "manager");
  await userEvent.click(await screen.findByRole("button", { name: "Hold all automations" }));
  expect(screen.getByRole("dialog", { name: "Hold every automation of Engineering?" })).toBeTruthy();
  cleanup();
  open(spendingOf(), "member");
  await screen.findByRole("heading", { name: SETTINGS });
  expect(screen.queryByRole("button", { name: "Hold all automations" })).toBeNull();
  cleanup();
  fake.workspace.held.mockResolvedValue({
    ...going,
    automationsHeldAt: new Date(),
    waiting: { count: 0, more: false, atLeast: false, oldest: null, stoppedPolls: [] },
  });
  open(spendingOf(), "manager");
  await screen.findByRole("heading", { name: SETTINGS });
  expect(screen.queryByRole("button", { name: "Hold all automations" })).toBeNull();
});
