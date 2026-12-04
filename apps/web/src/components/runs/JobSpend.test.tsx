// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { JobSpend, type JobSpending } from "./JobSpend.tsx";

afterEach(cleanup);

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

const read = (over: Partial<JobSpending> = {}): JobSpending => ({
  spend: { estimatedMicros: 190_000, subscriptionMicros: 0 },
  limitCents: 500,
  steps: [],
  subscription: null,
  paused: null,
  holds: [],
  held: [],
  unpriced: false,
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

test("a step on a personal subscription is included in the reader's, or in its subscriber's", () => {
  const none = { spend: { estimatedMicros: 0, subscriptionMicros: 0 }, limitCents: null };
  const { rerender } = render(<JobSpend spending={read({ ...none, subscription: { yours: true } })} manages={false} />);
  expect(text()).toBe("Included in your subscription");
  rerender(<JobSpend spending={read({ ...none, subscription: { yours: false, name: "Ana" } })} manages />);
  expect(text()).toBe("Included in Ana's subscription");
});

test("a paused Job has one line per limit holding it, then when it goes on, for a manager or a member", () => {
  const holds = [
    { scope: "workspace", period: "month", name: null, cents: 5_000, resetsAt: new Date(2026, 11, 1), never: false, told: null, id: null, waiting: null },
    { scope: "agent", period: "day", name: "Mail triage", cents: 1_000, resetsAt: new Date(2026, 10, 30), never: false, told: null, id: null, waiting: null },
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
  // A member reads whom the budget's item went to, then that they chose to wait.
  // As the budget item's reader gives it (`toldOf`): whom it went to, what they chose, its period.
  const item = (period: "day" | "month", end: Date, answer: unknown = null) =>
    ({ name: "Ana", answer, period, end: end.toISOString(), timeZone: zone }) as never;
  const told = (waited: boolean) => [{ ...holds[1]!, told: item("day", holds[1]!.resetsAt, waited ? { kind: "notice", action: "waited" } : null) }];
  rerender(<JobSpend spending={read({ holds: told(false) })} manages={false} />);
  expect(screen.getByText("This Job goes on at midnight, or sooner if Ana lets the budget spend more. Ana has been told.")).toBeTruthy();
  rerender(<JobSpend spending={read({ holds: told(true) })} manages={false} />);
  expect(screen.getByText("This Job goes on at midnight, or sooner if Ana lets the budget spend more. Ana chose to wait until midnight.")).toBeTruthy();
  rerender(
    <JobSpend spending={read({ holds: [{ ...holds[0]!, told: item("month", holds[0]!.resetsAt, { kind: "notice", action: "waited" }) }] })} manages={false} />,
  );
  expect(screen.getByText("This Job goes on from December 1, or sooner if Ana lets the budget spend more. Ana chose to wait until December 1.")).toBeTruthy();
  // In the item's own words, whatever they chose.
  rerender(
    <JobSpend
      spending={read({ holds: [{ ...holds[1]!, told: item("day", holds[1]!.resetsAt, { kind: "notice", action: "topped-up", cents: 1000 }) }] })}
      manages={false}
    />,
  );
  expect(screen.getByText("This Job goes on at midnight, or sooner if Ana lets the budget spend more. Ana let it spend $10 more.")).toBeTruthy();
  // A manager reads the manager's line whoever was told.
  rerender(<JobSpend spending={read({ holds: told(false) })} manages />);
  expect(screen.getByText("This Job goes on at midnight, or as soon as a manager lets the budget spend more.")).toBeTruthy();
  rerender(<JobSpend spending={read({ holds: [{ scope: "jobLimit", cents: 500 }] })} manages />);
  expect(screen.getByText("Paused: this Job reached its $5 limit per Job.")).toBeTruthy();
  expect(screen.getByText("This Job goes on once a manager raises its limit per Job.")).toBeTruthy();
  // A call bigger than a whole budget: no reset is promised.
  rerender(<JobSpend spending={read({ holds: [holds[0]!, { ...holds[1]!, never: true }] })} manages />);
  expect(screen.getByText("Paused: this call needs more than Mail triage's whole daily budget; it goes on once that budget is raised")).toBeTruthy();
  expect(screen.queryByText(/^This Job goes on/)).toBeNull();
});
