// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { ChatMoved } = await import("./ChatMoved.tsx");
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
