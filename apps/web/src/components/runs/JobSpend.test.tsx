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
  yourSubscription: false,
  paused: null,
  holds: [],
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

test("a step on the reader's own subscription is included in it", () => {
  render(<JobSpend spending={read({ spend: { estimatedMicros: 0, subscriptionMicros: 0 }, limitCents: null, yourSubscription: true })} manages={false} />);
  expect(text()).toBe("Included in your subscription");
});

test("a paused Job has one line per limit holding it, then when it goes on, for a manager or a member", () => {
  const holds: JobSpending["holds"] = [
    { scope: "workspace", period: "month", name: null, cents: 5_000, resetsAt: new Date(2026, 11, 1) },
    { scope: "agent", period: "day", name: "Mail triage", cents: 1_000, resetsAt: new Date(2026, 10, 30) },
  ];
  const { rerender } = render(<JobSpend spending={read({ holds })} manages />);
  expect(screen.getByText("Paused: this workspace reached its monthly budget ($50).")).toBeTruthy();
  expect(screen.getByText("Paused: Mail triage reached its daily budget ($10).")).toBeTruthy();
  // It goes on once the later of the two resets.
  expect(screen.getByText("This Job goes on on December 1, or as soon as a manager lets the budget spend more.")).toBeTruthy();
  rerender(<JobSpend spending={read({ holds: holds.slice(1) })} manages={false} />);
  expect(screen.getByText("This Job goes on at midnight, or sooner if a manager lets the budget spend more.")).toBeTruthy();
  rerender(<JobSpend spending={read({ holds: holds.slice(1), timeZone: zone === "Asia/Tokyo" ? "Europe/Paris" : "Asia/Tokyo" })} manages={false} />);
  expect(screen.getByText(/^This Job goes on at midnight \((Asia\/Tokyo|Europe\/Paris)\), or sooner/)).toBeTruthy();
  rerender(<JobSpend spending={read({ holds: [{ scope: "jobLimit", cents: 500 }] })} manages />);
  expect(screen.getByText("Paused: this Job reached its $5 limit per Job.")).toBeTruthy();
  expect(screen.getByText("This Job goes on once a manager raises its limit per Job.")).toBeTruthy();
});
