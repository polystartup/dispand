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
}));
const { WorkspaceScope } = await import("../lib/workspace.tsx");
const { ThisMonth } = await import("../components/spending/ThisMonth.tsx");
const { Route } = await import("./_app.settings.spending.tsx");
type Spending = Awaited<ReturnType<typeof fake.spending.workspace>>;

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
  stem: { cents: 500, period: "day" },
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

/** The page, opened by a person with `role` in the workspace. */
function open(spending: Spending, role: "owner" | "manager" | "member" = "owner") {
  fake.spending.workspace.mockResolvedValue(spending);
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

test("a manager changes the workspace's four settings in one save", async () => {
  const user = userEvent.setup();
  open(spendingOf(), "manager");
  await screen.findByRole("heading", { name: "This workspace" });
  const typed = async (name: string, value: string) => {
    await user.clear(field(name));
    await user.type(field(name), value);
  };
  await typed("Monthly budget for this workspace", "180");
  await typed("Limit per Job", "12.50");
  await user.click(within(screen.getByRole("radiogroup", { name: "Stem's budget, for each person" })).getByRole("radio", { name: "Per month" }));
  await typed("Stem's budget, for each person", "20");
  await typed("Budget time zone", "America/Denver");
  // Read again once saved, with the new values: the form starts again from them, and still says it saved.
  fake.spending.workspace.mockResolvedValue(spendingOf({ budget: { cents: 18_000, period: "month" }, budgetSet: true, timeZone: "America/Denver" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved.");
  await vi.waitFor(() => expect(fake.spending.workspace).toHaveBeenCalledTimes(2));
  expect(screen.getByText("Saved.")).toBeTruthy();
  expect(fake.spending.setBudget.mock.calls.map((c) => c[0])).toEqual([
    { scope: "workspace", cents: 18_000 },
    { scope: "stem", period: "month", cents: 2000 },
  ]);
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
  expect(values).toEqual(["None", "$5", "$5 a day", zone]);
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
