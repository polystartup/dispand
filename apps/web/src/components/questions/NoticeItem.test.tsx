// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Notice = import("../../test/fake-api.ts").Outputs["questions"]["notices"][number];
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: unknown }) => <a href="/settings/spending">{children as never}</a> }));
const { NoticeItem } = await import("./NoticeItem.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const reader = Intl.DateTimeFormat().resolvedOptions().timeZone;

const notice = (payload: Notice["notice"], answered = false): Notice => ({
  id: "q_notice",
  kind: "notice",
  status: answered ? "answered" : "pending",
  notice: payload,
  answer: answered ? { kind: "notice", action: "acknowledged" } : null,
  createdAt: new Date("2026-11-20T09:00:00Z"),
  answeredAt: answered ? new Date("2026-11-21T09:00:00Z") : null,
  answeredBy: answered ? { type: "user", userId: "u" } : null,
});

const show = (n: Notice) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NoticeItem notice={n} />
    </QueryClientProvider>,
  );

test("the upgrade notice names the budget and the limit per Job, links to them and is acknowledged", async () => {
  fake.questions.acknowledge.mockResolvedValue(undefined);
  show(notice({ kind: "notice", notice: "upgrade", budgetCents: 5000, jobLimitCents: 500 }));
  const item = screen.getByRole("article", { name: "Notice: This workspace now has a monthly budget of $50" });
  expect(
    within(item).getByText("Its agents may now spend up to $50 a month, and $5 for each Job. When a limit is reached, the work pauses; none is lost."),
  ).toBeTruthy();
  expect(within(item).getByRole("link", { name: "Change the budget" })).toBeTruthy();
  await userEvent.click(within(item).getByRole("button", { name: "Acknowledge" }));
  expect(fake.questions.acknowledge).toHaveBeenCalledWith({ questionId: "q_notice" }, expect.anything());
});

test("the 80% notice tells the month's amount by kind, once the subscription-use line, and when its work would pause", () => {
  show(
    notice({
      kind: "notice",
      notice: "warned",
      start: "2026-11-15T00:00:00.000Z",
      end: "2026-12-01T12:00:00.000Z",
      timeZone: reader,
      limitCents: 1000,
      estimatedMicros: 6_500_000,
      subscriptionMicros: 2_000_000,
    }),
  );
  const item = screen.getByRole("article", { name: "Notice: This workspace has used 80% of its November budget" });
  expect(within(item).getByText("$8.50 so far. At $10, all its metered work pauses until December 1.")).toBeTruthy();
  expect(within(item).getByText("$6.50 estimated, $2.00 subscription use")).toBeTruthy();
  expect(within(item).getAllByText(/^Subscription use is what calls/)).toHaveLength(1);
  expect(within(item).getByRole("link", { name: "Open Spending" })).toBeTruthy();
});

test("an acknowledged notice says by whom and when, with nothing left to do", () => {
  show(notice({ kind: "notice", notice: "upgrade", budgetCents: 5000, jobLimitCents: 500 }, true));
  const item = screen.getByRole("article");
  expect(within(item).getByText(/^Acknowledged by you · /)).toBeTruthy();
  expect(within(item).queryByRole("button")).toBeNull();
  expect(within(item).queryByRole("link")).toBeNull();
});
