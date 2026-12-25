// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ to, search, children, ...rest }: { to: string; search?: { runner: string }; children: ReactNode }) => (
    <a href={`${to}?runner=${search?.runner}`} {...rest}>
      {children}
    </a>
  ),
}));
const { ChatPaused } = await import("./ChatPaused.tsx");
const { ConversationPerson } = await import("./reader.ts");
const { runnerRow } = await import("../../test/fixtures.ts");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

type Step = NonNullable<Parameters<typeof ChatPaused>[0]["step"]>;
type Enrollment = Awaited<ReturnType<typeof fake.runners.subscriptions>>[number];
const own = (signInNeeded: boolean): Enrollment => ({
  id: "enr_2",
  runnerId: "runner_1",
  harness: "claude-code",
  mine: true,
  signInNeeded,
  createdAt: new Date(),
});

function mount(paused: Step["paused"], { person, enrollments = [] }: { person?: string; enrollments?: Enrollment[] } = {}) {
  fake.runners.subscriptions.mockResolvedValue(enrollments);
  fake.runners.list.mockResolvedValue([runnerRow()]);
  const step = { paused, personal: { runnerId: "runner_1", harness: "claude-code" } } as Step;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ConversationPerson.Provider value={person}>
        <ChatPaused runId="run_1" step={step} />
      </ConversationPerson.Provider>
    </QueryClientProvider>,
  );
}

test("a chat paused for a new sign-in tells its subscriber which subscription, on which runner, and links to the steps", async () => {
  mount("signin", { enrollments: [own(true)] });
  expect(await screen.findByText(/^Your Claude subscription on Workstation needs a new sign-in\./)).toBeTruthy();
  const how = screen.getByRole("link", { name: "How to sign in again" });
  expect(how.getAttribute("href")).toBe("/settings/harnesses/runners?runner=runner_1");
});

test("once its enrollment ended, its subscriber is asked to enroll again on that runner", async () => {
  mount("signin");
  expect(await screen.findByText(/^Your Claude subscription is no longer enrolled on Workstation\./)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Enroll my subscription" }).getAttribute("href")).toBe("/settings/harnesses/runners?runner=runner_1");
});

test("enrolled again after she stopped it, its subscriber continues it with a button, never by itself", async () => {
  const user = userEvent.setup();
  fake.jobs.continueOnSubscription.mockResolvedValue(undefined);
  mount("enrollment", { enrollments: [own(false)] });
  expect(await screen.findByText(/^Your Claude subscription is enrolled on Workstation again\./)).toBeTruthy();
  expect(fake.jobs.continueOnSubscription).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Continue" }));
  expect(fake.jobs.continueOnSubscription.mock.calls[0]![0]).toEqual({ runId: "run_1" });
});

test("someone else reading the chat sees only the Job's line, and nothing of the subscription is fetched", async () => {
  mount("signin", { person: "Ada", enrollments: [own(true)] });
  expect(screen.getByRole("status").textContent).toBe("Paused: its subscription needs a new sign-in on its runner");
  expect(fake.runners.subscriptions).not.toHaveBeenCalled();
});

test("every other pause says why in the chat, and those with a notice of their own are left to it", () => {
  mount("worker");
  expect(screen.getByRole("status").textContent).toMatch(/^Paused: /);
  cleanup();
  mount("budget");
  expect(screen.queryByRole("status")).toBeNull();
});
