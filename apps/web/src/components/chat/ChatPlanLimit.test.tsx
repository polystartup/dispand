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

function mount(person?: string, p: typeof plan | null = plan, onContinued = vi.fn(), consultPlan?: typeof plan) {
  fake.spending.mine.mockResolvedValue(mine);
  fake.runs.access.mockResolvedValue({ ...(consultPlan ? { consultPlan } : {}) } as Awaited<ReturnType<typeof fake.runs.access>>);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ConversationPerson.Provider value={person}>
        <ChatPlanLimit runId="run_1" plan={p ?? undefined} onContinued={onContinued} />
      </ConversationPerson.Provider>
    </QueryClientProvider>,
  );
  return onContinued;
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
