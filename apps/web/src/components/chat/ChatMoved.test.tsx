// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ to, params, children }: { to: string; params: { id: string }; children: ReactNode }) => <a href={to.replace("$id", params.id)}>{children}</a>,
}));
vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { ChatChanged, ChatMoved } = await import("./ChatMoved.tsx");
const { POLL_MS } = await import("../../lib/run-watch.ts");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test.each([
  [{ agent: "Writer", to: "runner", runner: "Studio", later: false }, "Writer now runs on Studio. From your next message, the whole conversation goes there."],
  [{ agent: "Writer", to: "runner", runner: "Studio", later: true }, "Writer now runs on Studio. After a pause in this conversation, all of it goes there."],
  [{ agent: "Writer", to: "address" }, "Writer's model is now at another address. From your next message, the whole conversation goes there."],
] as const)("a chat whose agent moved says where it goes, until a message went there (%#)", async (moved, words) => {
  fake.runs.moved.mockResolvedValueOnce(moved).mockResolvedValue(null);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const at = (messages: number) => (
    <QueryClientProvider client={client}>
      <ChatMoved runId="run_1" messages={messages} status="waiting" />
    </QueryClientProvider>
  );
  const { rerender } = render(at(1));
  expect((await screen.findByRole("status")).textContent).toBe(words);
  rerender(at(2));
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
});

test.each([
  ["a failed read", "INTERNAL_SERVER_ERROR", 2],
  ["a refused run", "NOT_FOUND", 1],
])("after %s (%s), it is asked %i time(s)", async (_, code, times) => {
  vi.useFakeTimers();
  try {
    fake.runs.moved.mockRejectedValueOnce(Object.assign(new Error(code), { code })).mockResolvedValue(null);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    render(
      <QueryClientProvider client={client}>
        <ChatMoved runId="run_1" messages={1} status="waiting" />
      </QueryClientProvider>,
    );
    await vi.advanceTimersByTimeAsync(POLL_MS + 500);
    expect(fake.runs.moved).toHaveBeenCalledTimes(times);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  ["new", true, "Quill's instructions, or what it can use, were changed since you last started a chat with it. It still has what you told it before."],
  ["tools", false, "Skills or tools that Quill uses in this conversation were changed since your last message. Its instructions here are the same."],
  ["instructions", false, "Quill's instructions, or what it can use, were changed since your last message."],
] as const)("an agent changed since its person last wrote (%s) is said, with a link to what it is now", (reaches, before, words) => {
  const change = { agent: { id: "agent_quill", name: "Quill" }, reaches, mark: "m" };
  const { rerender } = render(<ChatChanged change={change} held={false} before={before} />);
  const line = screen.getByText(words, { exact: false });
  // Plain text where the conversation starts; under its messages it is announced, without interrupting.
  expect(line.getAttribute("role")).toBe(before ? null : "status");
  expect(line.textContent).toBe(`${words} See its settings`);
  expect(screen.getByRole("link", { name: "See its settings" }).getAttribute("href")).toBe("/settings/agents/agent_quill");
  // The message they just sent waits: said at once.
  rerender(<ChatChanged change={change} held before={before} />);
  expect(screen.getByRole("alert").textContent).toBe(`${words} Your message isn't sent yet. Send it again to go on. See its settings`);
});
