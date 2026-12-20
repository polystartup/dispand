// @vitest-environment jsdom
import "../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../lib/query-client.ts";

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
const { ThisMonth } = await import("../components/spending/ThisMonth.tsx");
const { Route } = await import("./_app.settings.spending.tsx");
type Spending = Awaited<ReturnType<typeof fake.spending.workspace>>;
type Month = Awaited<ReturnType<typeof fake.spending.month>>;
type Budget = Month["budgets"][number];
type Prices = Awaited<ReturnType<typeof fake.spending.prices>>;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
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

/** The page, opened by a person with `role` in the workspace, with this month's reads and the prices. */
function open(spending: Spending, role: "owner" | "manager" | "member" = "owner", { month = monthOf(), prices = [] }: { month?: Month; prices?: Prices } = {}) {
  fake.spending.workspace.mockResolvedValue(spending);
  fake.spending.month.mockResolvedValue(month);
  fake.spending.prices.mockResolvedValue(prices);
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role }]} w="w">
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
}

// The time zone field suggests zones: a combobox.
const field = (name: string) => screen.getByRole<HTMLInputElement>(name === "Budget time zone" ? "combobox" : "textbox", { name });

test("a manager changes the workspace's settings in one save", async () => {
  const user = userEvent.setup();
  open(spendingOf(), "manager");
  await screen.findByRole("heading", { name: "This workspace" });
  const typed = async (name: string, value: string) => {
    await user.clear(field(name));
    await user.type(field(name), value);
  };
  await typed("Monthly budget for this workspace", "180");
  await typed("Limit per Job", "12.50");
  await typed("Budget time zone", "America/Denver");
  // Read again once saved, with the new values: the form starts again from them, and still says it saved.
  fake.spending.workspace.mockResolvedValue(spendingOf({ budget: { cents: 18_000, period: "month" }, budgetSet: true, timeZone: "America/Denver" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved.");
  await vi.waitFor(() => expect(fake.spending.workspace).toHaveBeenCalledTimes(2));
  expect(screen.getByText("Saved.")).toBeTruthy();
  expect(fake.spending.setBudget.mock.calls.map((c) => c[0])).toEqual([{ scope: "workspace", cents: 18_000 }]);
  expect(fake.spending.setJobLimit.mock.calls[0]![0]).toEqual({ scope: "workspace", cents: 1250 });
  expect(fake.spending.setTimeZone.mock.calls[0]![0]).toEqual({ timeZone: "America/Denver" });
});

test("a manager removes the monthly budget, and nothing unchanged is sent", async () => {
  const user = userEvent.setup();
  open(spendingOf(), "owner");
  const save = await screen.findByRole<HTMLButtonElement>("button", { name: "Save" });
  expect(save.disabled).toBe(true);
  await user.click(within(screen.getByRole("radiogroup", { name: "Monthly budget for this workspace" })).getByRole("radio", { name: "None" }));
  expect(field("Monthly budget for this workspace").disabled).toBe(true);
  await user.click(save);
  await screen.findByText("Saved.");
  expect(fake.spending.setBudget.mock.calls.map((c) => c[0])).toEqual([{ scope: "workspace", cents: null }]);
  expect(fake.spending.setJobLimit).not.toHaveBeenCalled();
  expect(fake.spending.setTimeZone).not.toHaveBeenCalled();
});

test("an amount that isn't one is refused before saving", async () => {
  const user = userEvent.setup();
  open(spendingOf(), "owner");
  await user.clear(await screen.findByRole("textbox", { name: "Limit per Job" }));
  await user.type(field("Limit per Job"), "5.555");
  expect(screen.getByRole("alert").textContent).toBe("An amount in dollars, up to $1,000,000");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
});

test("a member reads the settings as text, with who changes them", async () => {
  open(spendingOf({ budget: null, budgetSet: true, timeZoneSet: false }, { limitMicros: null, leftMicros: null }), "member");
  expect(await screen.findByText("Managers change these.")).toBeTruthy();
  expect(screen.queryAllByRole("textbox")).toEqual([]);
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  // Not asked for the time zone either: it is a manager's.
  expect(screen.queryByRole("heading", { name: "Which time zone do budgets count in?" })).toBeNull();
  const values = screen.getAllByRole("definition").map((d) => d.textContent);
  expect(values).toEqual(["None", "$5", zone]);
  expect(screen.getByText(/^No monthly budget for this workspace\./)).toBeTruthy();
});

test("lowering the budget below this month's spend says so before saving", async () => {
  const user = userEvent.setup();
  open(spendingOf({}, { spentMicros: 12_000_000, estimatedMicros: 12_000_000, leftMicros: 38_000_000 }), "owner");
  await user.clear(await screen.findByRole("textbox", { name: "Monthly budget for this workspace" }));
  await user.type(field("Monthly budget for this workspace"), "60");
  expect(screen.queryByText(/^This workspace has spent/)).toBeNull();
  await user.clear(field("Monthly budget for this workspace"));
  await user.type(field("Monthly budget for this workspace"), "10");
  expect(screen.getByText("This workspace has spent $12.00 this month. At $10, its work pauses until January 1.")).toBeTruthy();
  expect(fake.spending.setBudget).not.toHaveBeenCalled();
});

test("the time zone is asked of a manager until one is saved, with the browser's filled in", async () => {
  const user = userEvent.setup();
  open(spendingOf({ timeZone: "UTC", timeZoneSet: false }), "manager");
  const ask = (await screen.findByRole("heading", { name: "Which time zone do budgets count in?" })).closest("section")!;
  expect(within(ask).getByRole<HTMLInputElement>("combobox", { name: "Budget time zone" }).value).toBe(zone);
  await user.click(within(ask).getByRole("button", { name: "Save" }));
  expect(fake.spending.setTimeZone.mock.calls[0]![0]).toEqual({ timeZone: zone });
  cleanup();
  open(spendingOf({ timeZone: "Europe/Paris", timeZoneSet: true }), "manager");
  await screen.findByRole("heading", { name: "This workspace" });
  expect(screen.queryByRole("heading", { name: "Which time zone do budgets count in?" })).toBeNull();
});

test("this month reads Estimated, Subscription use or the sum over its split, with the subscription-use line once when some shows", () => {
  const subscriptionLine = /^Subscription use is what calls/;
  const month = (m: Partial<Spending["month"]>) => render(<ThisMonth spending={spendingOf({}, m)} />);

  month({ spentMicros: 9_840_000, estimatedMicros: 9_840_000, limitMicros: 10_000_000, leftMicros: 160_000 });
  expect(screen.getByText("Estimated: $9.84 of $10")).toBeTruthy();
  expect(screen.getByText("$0.16 left · resets on January 1")).toBeTruthy();
  expect(screen.queryByText(subscriptionLine)).toBeNull();
  expect(screen.getByText("Estimated from each model's price. Your provider's bill may differ.")).toBeTruthy();
  cleanup();

  month({ spentMicros: 13_000_000, subscriptionMicros: 13_000_000, limitMicros: 20_000_000, leftMicros: 7_000_000 });
  expect(screen.getByText("Subscription use: $13.00 of $20")).toBeTruthy();
  expect(screen.getAllByText(subscriptionLine)).toHaveLength(1);
  cleanup();

  month({ spentMicros: 152_660_000, estimatedMicros: 139_660_000, subscriptionMicros: 13_000_000, limitMicros: 180_000_000, leftMicros: 27_340_000 });
  expect(screen.getByText("$152.66 of $180")).toBeTruthy();
  expect(screen.getByText("$139.66 estimated, $13.00 subscription use")).toBeTruthy();
  expect(screen.getAllByText(subscriptionLine)).toHaveLength(1);
  cleanup();

  month({
    spentMicros: 10_000_000,
    estimatedMicros: 10_000_000,
    limitMicros: 10_000_000,
    leftMicros: 0,
    reached: true,
    since: new Date("2026-12-29T10:00:00Z"),
  });
  expect(screen.getByText("Reached · its work pauses until January 1")).toBeTruthy();
  expect(screen.getByText("Since December 29")).toBeTruthy();
  cleanup();

  month({});
  expect(screen.getByText("Nothing spent yet this month.")).toBeTruthy();
});

test("a save sends every change before the first answers, and a refusal stays said once the rest is read again", async () => {
  const user = userEvent.setup();
  open(spendingOf(), "owner");
  await user.clear(await screen.findByRole("textbox", { name: "Monthly budget for this workspace" }));
  await user.type(field("Monthly budget for this workspace"), "180");
  await user.clear(field("Limit per Job"));
  await user.type(field("Limit per Job"), "10");
  let answer!: () => void;
  fake.spending.setBudget.mockImplementation(() => new Promise<undefined>((resolve) => (answer = () => resolve(undefined))));
  fake.spending.setJobLimit.mockRejectedValue(new Error("Only a manager can change this."));
  // The budget is saved, the limit isn't: read again, the form starts from the saved budget.
  fake.spending.workspace.mockResolvedValue(spendingOf({ budget: { cents: 18_000, period: "month" }, budgetSet: true }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  // Both went before the budget's answer: they name the workspace the tab was in when saved.
  expect(fake.spending.setBudget).toHaveBeenCalledTimes(1);
  expect(fake.spending.setJobLimit).toHaveBeenCalledTimes(1);
  // The refusal came first, but the form reads them again only once the budget is answered too.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(fake.spending.workspace).toHaveBeenCalledTimes(1);
  answer();
  await vi.waitFor(() => expect(fake.spending.workspace).toHaveBeenCalledTimes(2));
  expect((await screen.findByRole("alert")).textContent).toBe("Only a manager can change this.");
  expect(screen.queryByText("Saved.")).toBeNull();
});

test("a budget lowered to exactly this month's spend warns too: its work pauses at once", async () => {
  const user = userEvent.setup();
  open(spendingOf({}, { spentMicros: 12_000_000, estimatedMicros: 12_000_000, leftMicros: 38_000_000 }), "owner");
  await user.clear(await screen.findByRole("textbox", { name: "Monthly budget for this workspace" }));
  await user.type(field("Monthly budget for this workspace"), "12");
  expect(screen.getByText(/^This workspace has spent \$12\.00 this month\. At \$12,/)).toBeTruthy();
});

test("the checkpoint, moved here from Harnesses, changes in the same save within its bounds, and members read it", async () => {
  const user = userEvent.setup();
  fake.workspace.checkpoint.mockResolvedValue({ checkpoint: 100 });
  open(spendingOf(), "owner");
  const jobs = await screen.findByRole<HTMLInputElement>("spinbutton", { name: "Checkpoint" });
  expect(jobs.value).toBe("100");
  expect(screen.getByText(/^After this many Jobs from one cause/)).toBeTruthy();
  await user.clear(jobs);
  await user.type(jobs, "0");
  expect(screen.getByRole("alert").textContent).toBe("A whole number from 1 to 100,000");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
  await user.clear(jobs);
  await user.type(jobs, "250");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved.");
  expect(fake.workspace.setCheckpoint.mock.calls[0]![0]).toEqual({ checkpoint: 250 });
  expect(fake.spending.setBudget).not.toHaveBeenCalled();
  cleanup();

  open(spendingOf(), "member");
  await screen.findByText("Managers change these.");
  expect(await screen.findByText("Ask every 100 Jobs")).toBeTruthy();
  expect(screen.queryByRole("spinbutton")).toBeNull();
});

/** A table's rows below its header, each as its cells' text. */
async function tableRows(name: string) {
  const table = await screen.findByRole("table", { name });
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((row) => [...row.querySelectorAll("th, td")].map((c) => c.textContent));
}

/** "2:02 PM", as the page writes a time. */
const time = (at: Date) => new Intl.DateTimeFormat("en", { timeStyle: "short" }).format(at);

test("Spending tables › each budget's state in words, and a removed workspace budget has none", async () => {
  const reachedAt = new Date("2026-12-04T14:02:00Z");
  open(spendingOf(), "owner", {
    month: monthOf({
      budgets: [
        { ...workspaceRow, spend: { estimatedMicros: 12_000_000, subscriptionMicros: 0 } },
        agentRow({ spend: { estimatedMicros: 10_000_000, subscriptionMicros: 0 }, leftMicros: 0, reached: true, reachedAt }),
        agentRow({ agentId: "agent_clerk", name: "Invoice clerk", period: "month", reached: true, resetsAt: monthEnd }),
        triggerRow(),
        triggerRow({ triggerId: "trg_gone", name: "Old mail", deleted: true, agentId: null, agentName: null }),
      ],
    }),
  });
  expect(await tableRows("Budgets")).toEqual([
    ["This workspace", "Month", "$12.00", "$50", "Under its limit", "Edit"],
    ["Mail triage", "Day", "$10.00", "$10", `Reached at ${time(reachedAt)} · pauses until midnightSee what waits`, "Edit"],
    ["Invoice clerk", "Month", "$0.00", "$10", "Reached · pauses until January 1See what waits", "Edit"],
    ["New invoice, a trigger of Invoice clerk", "Day", "$0.00", "$40", "Under its limit", "Edit"],
    ["Old mail (Deleted)", "Day", "$0.00", "$40", "Under its limit", ""],
  ]);
  // A reached row offers what waits, named for its subject.
  expect(screen.getByRole("button", { name: "See what waits at Mail triage's budget" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "See what waits at Invoice clerk's budget" })).toBeTruthy();
  expect(screen.getAllByRole("button", { name: /^See what waits/ })).toHaveLength(2);
  cleanup();

  open(spendingOf({ budget: null, budgetSet: true }, { limitMicros: null, leftMicros: null }), "owner", {
    month: monthOf({ budgets: [{ ...workspaceRow, limitMicros: null }] }),
  });
  expect(await tableRows("Budgets")).toEqual([["This workspace", "Month", "$0.00", "None", "", "Edit"]]);
});

test("Spending tables › a Spend cell holding subscription use gives the split under its amount", async () => {
  open(spendingOf(), "owner", {
    month: monthOf({
      byAgent: [
        {
          agentId: "agent_weekly",
          name: "Weekly report",
          deleted: false,
          spend: { estimatedMicros: 6_310_000, subscriptionMicros: 13_000_000 },
          triggers: [],
          other: { estimatedMicros: 6_310_000, subscriptionMicros: 13_000_000 },
        },
      ],
    }),
  });
  expect(await tableRows("By agent")).toEqual([["Weekly report", "$19.31$6.31 estimated, $13.00 subscription use"]]);
});

test("Spending tables › each agent opens to its triggers and the rest of its work; a deleted one keeps its name", async () => {
  const user = userEvent.setup();
  const spend = (dollars: number) => ({ estimatedMicros: dollars * 1_000_000, subscriptionMicros: 0 });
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
      ],
    }),
  });
  expect(await tableRows("By agent")).toEqual([
    ["Mail triage", "$5.00"],
    ["Archivist (Deleted)", "$2.00"],
    ["Steps with no agent", "$1.00"],
  ]);
  await user.click(screen.getByRole("button", { name: "Mail triage" }));
  expect(screen.getByRole("button", { name: "Mail triage" }).getAttribute("aria-expanded")).toBe("true");
  expect((await tableRows("By agent")).slice(1, 4)).toEqual([
    ["New mail", "$3.00"],
    ["Old mail (Deleted)", "$1.00"],
    ["Chats, consults and other work", "$1.00"],
  ]);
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

test('Spending tables › an unpriced model reads "Price not set: estimated at …" in the breakdown and in Prices', async () => {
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
  open(spendingOf(), "owner", {
    month: monthOf({
      byModel: [
        model({}),
        // A CLI harness's model the list doesn't price: no prices to tell.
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
  expect(await tableRows("By harness and model")).toEqual([
    ["Anthropic · claude-x-previewPrice not set: estimated at $4 / $20", "1.1M (900K) / 40K", "$2.42"],
    [
      "Codex on studio · gpt-xPrice not set: estimated at the list's highest ratesSubscription use",
      "1.1M (900K) / 40K",
      "$13.00$0.00 estimated, $13.00 subscription use",
    ],
    ["Anthropic · claude-xEstimated from size", "1.1M (900K) / 40K", "$2.42"],
  ]);
  expect(await tableRows("Prices on Anthropic")).toEqual([
    ["claude-x-previewPrice not set: estimated at $4 / $20", "—", "—", "—", "—", "Set"],
    ["claude-x", "$2", "$10", "$0.20", "$2.50", "Edit"],
  ]);
  expect(await tableRows("Prices on Local")).toEqual([["local-model", "This endpoint doesn’t charge", "Edit"]]);
});

test("Spending tables › edit buttons are named for their subject", async () => {
  open(spendingOf(), "owner", { month: monthOf({ budgets: [workspaceRow, agentRow(), triggerRow()] }), prices: pricesOf() });
  const link = async (name: string) => (await screen.findByRole("link", { name })).getAttribute("href");
  expect(await link("Edit this workspace's budget")).toBe("#spending-budget");
  expect(await link("Edit Mail triage's budget")).toBe("/settings/agents/agent_mail");
  expect(await link("Edit New invoice's budget")).toBe("/settings/agents/agent_clerk");
  expect(screen.getByRole("button", { name: "Set the prices of claude-x-preview on Anthropic" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Edit the prices of claude-x on Anthropic" })).toBeTruthy();
});

test("Spending tables › members read prices and limits as text", async () => {
  open(spendingOf(), "member", {
    month: monthOf({
      budgets: [workspaceRow, agentRow()],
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
    prices: pricesOf(),
  });
  expect((await tableRows("Budgets"))[1]).toEqual(["Mail triage", "Day", "$0.00", "$10", "Under its limit"]);
  expect(await tableRows("Limits per Job")).toEqual([
    ["Workspace default", "$5", "3"],
    ["Weekly report", "$20", "0"],
    ["New invoice, a trigger of Invoice clerk", "$3", "1"],
    ["Old mail (Deleted)", "$1", "2"],
  ]);
  expect(await tableRows("Prices on Anthropic")).toEqual([
    ["claude-x-previewPrice not set: estimated at $4 / $20", "—", "—", "—", "—"],
    ["claude-x", "$2", "$10", "$0.20", "$2.50"],
  ]);
  expect(screen.queryAllByRole("link", { name: /^Edit / })).toEqual([]);
  expect(screen.queryAllByRole("button", { name: /prices of/ })).toEqual([]);
});

test("Spending tables › the month's bar is hidden from screen readers", async () => {
  const { container } = render(<ThisMonth spending={spendingOf({}, { spentMicros: 12_000_000, estimatedMicros: 12_000_000, leftMicros: 38_000_000 })} />);
  const bar = container.querySelector("[data-slot='spending-bar']");
  expect(bar?.getAttribute("aria-hidden")).toBe("true");
  expect((bar?.firstElementChild as HTMLElement | null | undefined)?.style.width).toBe("24%");
  expect(screen.queryByRole("progressbar")).toBeNull();
});

// The bar eases from the previous total (the same node, its width changed); with reduced motion it jumps.
test("Spending tables › a new total moves the month's bar from the previous one, and the amounts change at once", () => {
  const read = (spent: number) => <ThisMonth spending={spendingOf({}, { spentMicros: spent, estimatedMicros: spent, leftMicros: 50_000_000 - spent })} />;
  const { container, rerender } = render(read(12_000_000));
  const fill = container.querySelector<HTMLElement>("[data-slot='spending-fill']")!;
  expect(fill.style.width).toBe("24%");
  expect(fill.className).toContain("transition-[width]");
  expect(fill.className).toContain("duration-[335ms]");
  expect(fill.className).toContain("motion-reduce:transition-none");
  rerender(read(28_000_000));
  expect(container.querySelector("[data-slot='spending-fill']")).toBe(fill);
  expect(fill.style.width).toBe("56%");
  expect(screen.getByText("$22.00 left · resets on January 1")).toBeTruthy();
});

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
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "owner" }]} w="w">
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  expect((await screen.findByRole("alert")).textContent).toBe("Couldn't load all of this page. Reload it to try again.");
  expect(screen.getByRole("heading", { name: "This workspace" })).toBeTruthy();
});

test("Plan limits › each runner's CLI plan, the harnesses on it, each window's use and reset; none without a report", async () => {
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
  expect(await tableRows("Codex on Workstation")).toEqual([["Weekly", "92%", "in 3 hours"]]);
});

test("Plan limits › no section when no runner reported a plan", async () => {
  const { runnerRow } = await import("../test/fixtures.ts");
  fake.runners.list.mockResolvedValue([runnerRow()]);
  open(spendingOf());
  await screen.findByRole("heading", { name: "This workspace" });
  await vi.waitFor(() => expect(fake.runners.list).toHaveBeenCalled());
  expect(screen.queryByRole("heading", { name: "Plan limits" })).toBeNull();
});
