// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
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

function mount(paused: "signin" | "worker" | "budget", person?: string) {
  fake.runners.subscriptions.mockResolvedValue([
    { id: "enr_1", runnerId: "runner_1", harness: "claude-code", mine: true, signInNeeded: true, createdAt: new Date() },
  ] as Awaited<ReturnType<typeof fake.runners.subscriptions>>);
  fake.runners.list.mockResolvedValue([runnerRow()]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ConversationPerson.Provider value={person}>
        <ChatPaused paused={paused} />
      </ConversationPerson.Provider>
    </QueryClientProvider>,
  );
}

test("a chat paused for a new sign-in tells its subscriber which subscription, on which runner, and links to the steps", async () => {
  mount("signin");
  expect(await screen.findByText(/^Your Claude subscription on Workstation needs a new sign-in\./)).toBeTruthy();
  const how = screen.getByRole("link", { name: "How to sign in again" });
  expect(how.getAttribute("href")).toBe("/settings/harnesses/runners?runner=runner_1");
});

test("someone else reading the chat sees only that it waits for a sign-in, and nothing of the subscription is fetched", async () => {
  mount("signin", "Ada");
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
