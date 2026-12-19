// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";
import { orpc } from "../../lib/api.ts";
import { fake } from "../../test/fake-api.ts";
import { NO_WORK } from "../../test/fixtures.ts";
import { WhatWaitsHost } from "../spending/WhatWaits.tsx";
import { JobSpend, type JobSpending } from "./JobSpend.tsx";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

const read = (over: Partial<JobSpending> = {}): JobSpending => ({
  spend: { estimatedMicros: 190_000, subscriptionMicros: 0 },
  limitCents: 500,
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

const text = () => document.body.textContent;

test("the header's cost by kind against its limit per Job", () => {
  const { rerender } = render(<JobSpend spending={read()} manages />);
  expect(text()).toBe("Estimated cost: $0.19 of a $5 limit");
  rerender(<JobSpend spending={read({ spend: { estimatedMicros: 0, subscriptionMicros: 190_000 } })} manages />);
  expect(screen.getByText("Subscription use: $0.19 of a $5 limit")).toBeTruthy();
  // Subscription use is explained once on the page, here.
  expect(screen.getAllByText(/It isn't charged/)).toHaveLength(1);
  rerender(<JobSpend spending={read({ spend: { estimatedMicros: 100_000, subscriptionMicros: 90_000 } })} manages />);
  expect(screen.getByText("$0.19 of a $5 limit")).toBeTruthy();
  expect(screen.getByText("$0.10 estimated, $0.09 subscription use")).toBeTruthy();
  // A chat has no limit per Job.
  rerender(<JobSpend spending={read({ limitCents: null })} manages />);
  expect(text()).toBe("Estimated cost: $0.19");
});

test("the header names each model that answered once, after the cost, even when nothing was spent", () => {
  const models = [
    { stepRunId: "s0", model: "model-large" },
    { stepRunId: "s1", model: "model-large" },
    { stepRunId: "s1", model: "model-small" },
  ];
  const { rerender } = render(<JobSpend spending={read({ models })} manages />);
  expect(text()).toBe("Estimated cost: $0.19 of a $5 limitModels: model-large, model-small");
  rerender(<JobSpend spending={read({ models: models.slice(0, 1), limitCents: null, spend: { estimatedMicros: 0, subscriptionMicros: 0 } })} manages />);
  expect(text()).toBe("Model: model-large");
});

test("a step on a personal subscription is included in the reader's, or in its subscriber's", () => {
  const none = { spend: { estimatedMicros: 0, subscriptionMicros: 0 }, limitCents: null };
  const { rerender } = render(<JobSpend spending={read({ ...none, subscription: { yours: true } })} manages={false} />);
  expect(text()).toBe("Included in your subscription");
  rerender(<JobSpend spending={read({ ...none, subscription: { yours: false, name: "Ana" } })} manages />);
  expect(text()).toBe("Included in Ana's subscription");
});

test("a paused Job has one line per limit holding it, then when it goes on, for a manager or a member", () => {
  const holds = [
    { scope: "workspace", period: "month", name: null, cents: 5_000, resetsAt: new Date(2026, 11, 1), never: false, chosen: null, id: null, waiting: NO_WORK },
    {
      scope: "agent",
      period: "day",
      name: "Mail triage",
      cents: 1_000,
      resetsAt: new Date(2026, 10, 30),
      never: false,
      chosen: null,
      id: null,
      waiting: NO_WORK,
    },
  ] satisfies JobSpending["holds"];
  const { rerender } = render(<JobSpend spending={read({ holds })} manages />);
  expect(screen.getByText("Paused: this workspace reached its monthly budget ($50).")).toBeTruthy();
  expect(screen.getByText("Paused: Mail triage reached its daily budget ($10).")).toBeTruthy();
  // It goes on once the later of the two resets.
  expect(screen.getByText("This Job goes on from December 1, or as soon as a manager lets the budget spend more.")).toBeTruthy();
  rerender(<JobSpend spending={read({ holds: holds.slice(1) })} manages={false} />);
  expect(screen.getByText("This Job goes on at midnight, or sooner if a manager lets the budget spend more.")).toBeTruthy();
  rerender(<JobSpend spending={read({ holds: holds.slice(1), timeZone: zone === "Asia/Tokyo" ? "Europe/Paris" : "Asia/Tokyo" })} manages={false} />);
  expect(screen.getByText(/^This Job goes on at midnight \((Asia\/Tokyo|Europe\/Paris)\), or sooner/)).toBeTruthy();
  // A member reads what the person who answered the budget's item chose (`chosenOf`).
  const item = (period: "day" | "month", end: Date, answer: unknown = { kind: "notice", action: "waited" }) =>
    ({ name: "Ana", answer, period, end: end.toISOString(), timeZone: zone }) as never;
  const waited = [{ ...holds[1]!, chosen: item("day", holds[1]!.resetsAt) }];
  rerender(<JobSpend spending={read({ holds: waited })} manages={false} />);
  expect(screen.getByText("This Job goes on at midnight, or sooner if a manager lets the budget spend more. Ana chose to wait until midnight.")).toBeTruthy();
  rerender(<JobSpend spending={read({ holds: [{ ...holds[0]!, chosen: item("month", holds[0]!.resetsAt) }] })} manages={false} />);
  expect(
    screen.getByText("This Job goes on from December 1, or sooner if a manager lets the budget spend more. Ana chose to wait until December 1."),
  ).toBeTruthy();
  // In the item's own words, whatever they chose.
  rerender(
    <JobSpend
      spending={read({ holds: [{ ...holds[1]!, chosen: item("day", holds[1]!.resetsAt, { kind: "notice", action: "topped-up", cents: 1000 }) }] })}
      manages={false}
    />,
  );
  expect(screen.getByText("This Job goes on at midnight, or sooner if a manager lets the budget spend more. Ana let it spend $10 more.")).toBeTruthy();
  // A manager reads the manager's line, whoever answered.
  rerender(<JobSpend spending={read({ holds: waited })} manages />);
  expect(screen.getByText("This Job goes on at midnight, or as soon as a manager lets the budget spend more.")).toBeTruthy();
  rerender(<JobSpend spending={read({ holds: [{ scope: "jobLimit", cents: 500 }] })} manages />);
  expect(screen.getByText("Paused: this Job reached its $5 limit per Job.")).toBeTruthy();
  expect(screen.getByText("This Job goes on once a manager raises its limit per Job.")).toBeTruthy();
  // A call bigger than a whole budget: no reset is promised.
  rerender(<JobSpend spending={read({ holds: [holds[0]!, { ...holds[1]!, never: true }] })} manages />);
  expect(screen.getByText("Paused: this call needs more than Mail triage's whole daily budget; it goes on once that budget is raised")).toBeTruthy();
  expect(screen.queryByText(/^This Job goes on/)).toBeNull();
  // A budget not spent yet, with too little left for the next call: not "reached".
  rerender(<JobSpend spending={read({ holds: [{ ...holds[1]!, short: true }] })} manages />);
  expect(screen.getByText("Paused: Mail triage's daily budget ($10) has too little left for the next call.")).toBeTruthy();
  expect(screen.getByText("This Job goes on at midnight, or as soon as a manager lets the budget spend more.")).toBeTruthy();
  rerender(<JobSpend spending={read({ holds: [{ ...holds[0]!, short: true }] })} manages />);
  expect(screen.getByText("Paused: this workspace's monthly budget ($50) has too little left for the next call.")).toBeTruthy();
});

const NOTHING = { started: null, triggers: [], workflowRuns: null, consults: null, items: [], otherJobs: 0 };
const held = { never: false, chosen: null, waiting: NO_WORK } as const;
const twoBudgets = [
  { ...held, scope: "workspace", period: "month", name: null, cents: 5_000, resetsAt: new Date(2026, 11, 1), id: null },
  { ...held, scope: "agent", period: "day", name: "Mail triage", cents: 1_000, resetsAt: new Date(2026, 10, 30), id: "agt_mail" },
  { scope: "jobLimit", cents: 500 },
] satisfies JobSpending["holds"];
const holding = { ...NOTHING, triggers: [{ triggerId: "trg_mail", name: "New mail", deleted: false, count: 1, since: null, runIds: ["run_1"] }] };

/** The Job page's header as its route reads it: `spending.job`, read again when stale. */
function JobPage() {
  const job = useQuery(orpc.spending.job.queryOptions({ input: { runId: "run_1" } }));
  return job.data ? <JobSpend spending={job.data} manages /> : null;
}

const mount = (ui: React.ReactNode) => render(<QueryClientProvider client={createQueryClient()}>{ui}</QueryClientProvider>);

test('Job page › a paused Job\'s "See what waits" opens the sheet on the limits holding it', async () => {
  // Its pause mark is the agent's: the workspace's budget holds none of its work.
  fake.spending.waits.mockImplementation(async ({ subject }) => (subject.scope === "agent" ? holding : NOTHING));
  mount(<JobSpend spending={read({ holds: twoBudgets })} manages />);
  // It leads to what waits, not to raising a budget.
  await userEvent.click(screen.getByRole("button", { name: "See what waits" }));
  const sheet = screen.getByRole("dialog", { name: "What waits" });
  expect(await within(sheet).findByRole("heading", { name: "Jobs from New mail" })).toBeTruthy();
  expect(within(sheet).getByRole("heading", { name: "Paused: Mail triage reached its daily budget ($10)." })).toBeTruthy();
  // A budget holding nothing of it isn't shown as if it did.
  expect(within(sheet).queryByRole("heading", { name: "Paused: this workspace reached its monthly budget ($50)." })).toBeNull();
  expect(fake.spending.waits.mock.calls.map(([input]) => input)).toEqual([
    { subject: { scope: "workspace" } },
    { subject: { scope: "agent", agentId: "agt_mail" } },
  ]);
  cleanup();
  fake.spending.waits.mockResolvedValue(NOTHING);
  mount(<JobSpend spending={read({ holds: twoBudgets })} manages />);
  await userEvent.click(screen.getByRole("button", { name: "See what waits" }));
  expect(await screen.findAllByText("Nothing waits now.")).toHaveLength(1);
});

test("Job page › stopping the Job from its sheet takes its holds away, not the open sheet", async () => {
  fake.spending.job.mockResolvedValue(read({ holds: twoBudgets.slice(1) }));
  fake.spending.waits.mockResolvedValue(holding);
  // As the app's shell holds it, outside the page.
  mount(
    <WhatWaitsHost>
      <JobPage />
    </WhatWaitsHost>,
  );
  await userEvent.click(await screen.findByRole("button", { name: "See what waits" }));
  const sheet = screen.getByRole("dialog", { name: "What waits" });
  await userEvent.click(await within(sheet).findByRole("button", { name: "Stop these Jobs" }));
  // Stopped, the Job holds nothing: its page, read again, has no hold lines and no button.
  fake.spending.job.mockResolvedValue(read({ holds: [] }));
  fake.spending.waits.mockResolvedValue(NOTHING);
  fake.spending.stopJobs.mockResolvedValue({ jobs: 1 });
  await userEvent.click(screen.getByRole("button", { name: "Stop them" }));
  expect(await within(sheet).findByText("Stopped 1 Job.")).toBeTruthy();
  await vi.waitFor(() => expect(screen.queryByRole("button", { name: "See what waits" })).toBeNull());
  expect(screen.getByRole("dialog", { name: "What waits" })).toBe(sheet);
  expect(within(sheet).getByText("Stopped 1 Job.")).toBeTruthy();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "What waits" })).toBeNull();
});

test('Job page › a Job held only at its limit per Job has no "See what waits"', () => {
  render(<JobSpend spending={read({ holds: [{ scope: "jobLimit", cents: 500 }] })} manages />);
  expect(screen.queryByRole("button", { name: "See what waits" })).toBeNull();
});
