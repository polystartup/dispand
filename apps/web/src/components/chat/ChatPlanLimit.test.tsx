// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ to, children, ...rest }: { to: string; children: ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));
const { ChatPlanLimit } = await import("./ChatPlanLimit.tsx");
const { ConversationPerson } = await import("./reader.ts");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

type Mine = Awaited<ReturnType<typeof fake.spending.mine>>;
const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
const plan = { harness: "claude-code" as const, window: "300", until };
const mine = {
  timeZone: "UTC",
  from: "2026-12-01",
  to: "2026-12-22",
  keptFrom: "2026-12-01",
  rows: [],
  keys: [],
  enrollments: [
    {
      enrollmentId: "e1",
      harness: "claude-code",
      provider: "anthropic",
      runnerId: "r1",
      runnerName: "Workstation",
      live: true,
      signInNeeded: false,
      caps: { "300": 80 },
      limits: {
        windows: [{ minutes: 300, usedPercent: 86, resetsAt: Date.parse(until), reportedAt: new Date().toISOString() }],
        reached: false,
        reportedAt: new Date().toISOString(),
      },
    },
  ],
} as Mine;

function mount(
  person?: string,
  p: typeof plan | null = plan,
  onContinued = vi.fn(),
  consultPlan?: typeof plan,
  { usage = mine, canContinue = true }: { usage?: Mine | null; canContinue?: boolean } = {},
) {
  if (usage) fake.spending.mine.mockResolvedValue(usage);
  else fake.spending.mine.mockRejectedValue(new Error("down"));
  fake.runs.access.mockResolvedValue({ ...(consultPlan ? { consultPlan } : {}) } as Awaited<ReturnType<typeof fake.runs.access>>);
  const tree = (held: typeof plan | null) => (
    <QueryClientProvider client={client}>
      <ConversationPerson.Provider value={person}>
        <ChatPlanLimit runId="run_1" plan={held ?? undefined} canContinue={canContinue} onContinued={onContinued} />
      </ConversationPerson.Provider>
    </QueryClientProvider>
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { rerender } = render(tree(p));
  return Object.assign(onContinued, { hold: (held: typeof plan | null) => rerender(tree(held)) });
}

test("a chat held at its person's limit says why, with two 44 px buttons; Continue anyway goes on and says until when", async () => {
  const user = userEvent.setup();
  fake.jobs.continuePastPlanLimit.mockResolvedValue(undefined);
  const onContinued = mount();
  const notice = await screen.findByRole("region", {
    name: "Your Claude subscription's 5-hour window is past the 80% you set for Dispand (86% used).",
  });
  expect(notice.getAttribute("aria-live")).toBe("polite");
  expect(notice.textContent).toMatch(/The reply waits until it resets at .+\./);
  const go = within(notice).getByRole("button", { name: "Continue anyway" });
  const change = within(notice).getByRole("link", { name: "Change the limit" });
  expect(change.getAttribute("href")).toBe("/usage");
  expect(go.className).toMatch(/min-h-11/);
  expect(change.className).toMatch(/min-h-11/);

  await user.click(go);
  expect(fake.jobs.continuePastPlanLimit.mock.calls[0]![0]).toEqual({ runId: "run_1" });
  expect(onContinued).toHaveBeenCalledOnce();
  const after = await screen.findByRole("status");
  expect(after.textContent).toMatch(/^This conversation uses your subscription until .+, past your limit\.$/);
  expect(screen.queryByRole("region")).toBeNull();
});

test("someone else who reads the chat gets no buttons and no figure", async () => {
  mount("Ada");
  const line = await screen.findByRole("status");
  expect(line.textContent).toMatch(/^Waiting: its owner's subscription limit\. It goes on by /);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
  expect(document.body.textContent).not.toMatch(/%/);
  expect(fake.spending.mine).not.toHaveBeenCalled();
});

test("a chat that isn't held shows nothing", () => {
  mount(undefined, null);
  expect(document.body.textContent).toBe("");
});

test("a consult held under the chat gives the same notice, with the window and reset of the consult; Continue anyway goes on the chat's run", async () => {
  const user = userEvent.setup();
  fake.jobs.continuePastPlanLimit.mockResolvedValue(undefined);
  const onContinued = mount(undefined, null, vi.fn(), plan);
  const notice = await screen.findByRole("region", {
    name: "Work in this chat waits: your Claude subscription's 5-hour window is past the 80% you set for Dispand.",
  });
  expect(notice.textContent).toMatch(/It goes on when the window resets at .+\./);
  expect(within(notice).getByRole("link", { name: "Change the limit" }).getAttribute("href")).toBe("/usage");
  await user.click(within(notice).getByRole("button", { name: "Continue anyway" }));
  expect(fake.jobs.continuePastPlanLimit.mock.calls[0]![0]).toEqual({ runId: "run_1" });
  expect(onContinued).toHaveBeenCalledOnce();
  expect((await screen.findByRole("status")).textContent).toMatch(/^This conversation uses your subscription until .+, past your limit\.$/);
});

test("someone else who reads the chat sees a held consult as a line, with no buttons and no figure", async () => {
  mount("Ada", null, vi.fn(), plan);
  const line = await screen.findByRole("status");
  expect(line.textContent).toMatch(/^Waiting: its owner's subscription limit\. It goes on by /);
  expect(screen.queryByRole("button")).toBeNull();
  expect(document.body.textContent).not.toMatch(/%/);
  expect(fake.spending.mine).not.toHaveBeenCalled();
});

const enrolled = (id: string, windows: Mine["enrollments"][number]["limits"]) =>
  ({ ...mine.enrollments[0], enrollmentId: id, caps: { "300": 80 }, limits: windows }) as Mine["enrollments"][number];
const reported = (used: number, resetsAt: number) => ({
  windows: [{ minutes: 300, usedPercent: used, resetsAt, reportedAt: new Date().toISOString() }],
  reached: false,
  reportedAt: new Date().toISOString(),
});

test("two sign-ins of one CLI: the figure is the one whose window resets when the hold ends, not the oldest's", async () => {
  mount(undefined, plan, vi.fn(), undefined, {
    usage: {
      ...mine,
      enrollments: [enrolled("e0", reported(12, Date.parse(until) + 86_400_000)), enrolled("e1", reported(91, Date.parse(until)))],
    },
  });
  expect(await screen.findByRole("region", { name: /\(91% used\)\.$/ })).toBeTruthy();
});

test("two sign-ins of one account share the reset: the figure is the one past its limit, not an older report under it", async () => {
  mount(undefined, plan, vi.fn(), undefined, {
    usage: { ...mine, enrollments: [enrolled("e0", reported(60, Date.parse(until))), enrolled("e1", reported(91, Date.parse(until)))] },
  });
  expect(await screen.findByRole("region", { name: /\(91% used\)\.$/ })).toBeTruthy();
});

test("Continue anyway on a chat and a consult held to a later reset says the later time, and the notice stays gone", async () => {
  const user = userEvent.setup();
  fake.jobs.continuePastPlanLimit.mockResolvedValue(undefined);
  const later = new Date(Date.parse(until) + 86_400_000).toISOString();
  mount(undefined, plan, vi.fn(), { ...plan, window: "10080", until: later });
  const notice = await screen.findByRole("region");
  await user.click(within(notice).getByRole("button", { name: "Continue anyway" }));
  const after = await screen.findByRole("status");
  const shown = new Intl.DateTimeFormat("en", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(later));
  expect(after.textContent).toBe(`This conversation uses your subscription until ${shown}, past your limit.`);
  expect(screen.queryByRole("region")).toBeNull();
});

test("the holding enrollment has no report of the window: the notice and its buttons still show, with no figure", async () => {
  mount(undefined, plan, vi.fn(), undefined, {
    usage: { ...mine, enrollments: [enrolled("e0", reported(12, Date.parse(until) + 86_400_000))] },
  });
  const notice = await screen.findByRole("region", { name: "Your Claude subscription's 5-hour window is past the limit you set for Dispand." });
  expect(within(notice).getByRole("button", { name: "Continue anyway" })).toBeTruthy();
  expect(within(notice).getByRole("link", { name: "Change the limit" })).toBeTruthy();
  expect(notice.textContent).not.toMatch(/%/);
});

test("Your usage failing to load: the notice and its buttons still show, with no figure", async () => {
  mount(undefined, plan, vi.fn(), undefined, { usage: null });
  const notice = await screen.findByRole("region", { name: "Your Claude subscription's 5-hour window is past the limit you set for Dispand." });
  expect(within(notice).getByRole("button", { name: "Continue anyway" })).toBeTruthy();
});

test("a consult held with the share unknown still shows the notice and its buttons", async () => {
  mount(undefined, null, vi.fn(), plan, { usage: { ...mine, enrollments: [] } });
  const notice = await screen.findByRole("region", {
    name: "Work in this chat waits: your Claude subscription's 5-hour window is past the limit you set for Dispand.",
  });
  expect(within(notice).getByRole("button", { name: "Continue anyway" })).toBeTruthy();
});

test("after one Continue anyway, a new hold past the reset shows the notice and the button again", async () => {
  const user = userEvent.setup();
  fake.jobs.continuePastPlanLimit.mockResolvedValue(undefined);
  const view = mount();
  await user.click(await screen.findByRole("button", { name: "Continue anyway" }));
  expect((await screen.findByRole("status")).textContent).toMatch(/^This conversation uses your subscription until/);
  const later = new Date(Date.parse(until) + 5 * 3_600_000).toISOString();
  view.hold({ ...plan, until: later });
  expect(await screen.findByRole("button", { name: "Continue anyway" })).toBeTruthy();
  expect(screen.queryByText(/^This conversation uses your subscription/)).toBeNull();
});

test("a chat that is not a Job started by hand (a workflow's chat) has no Continue anyway, but keeps Change the limit and the reason", async () => {
  mount(undefined, plan, vi.fn(), undefined, { canContinue: false });
  const notice = await screen.findByRole("region", { name: /past the 80% you set for Dispand \(86% used\)\.$/ });
  expect(within(notice).queryByRole("button")).toBeNull();
  expect(within(notice).getByRole("link", { name: "Change the limit" })).toBeTruthy();
});
