// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Helper = import("../../test/fake-api.ts").Outputs["jobs"]["helpers"][number];
const { RunHelpers } = await import("./RunHelpers.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const helper = (id: string, extra: Partial<Helper> = {}): Helper => ({
  id,
  parentId: null,
  status: "completed",
  description: `Helper ${id}`,
  prompt: "",
  text: "",
  toolCalls: 0,
  durationMs: 0,
  model: null,
  costMicros: 0,
  startedAt: new Date(0),
  endedAt: new Date(0),
  ...extra,
});

function mount() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunHelpers runId="run_1" live={false} />
    </QueryClientProvider>,
  );
}

test("a Job's page lists its helpers with their state, time, model, calls and cost, and what each was asked and wrote", async () => {
  fake.jobs.helpers.mockResolvedValue([
    helper("h1", {
      status: "running",
      description: "Update the client",
      prompt: "Bump it to v4.",
      text: "Tests: 3 failed.",
      toolCalls: 14,
      durationMs: 130_000,
      model: "claude-haiku-4-5",
      costMicros: 90_000,
    }),
    helper("h2", { parentId: "h1", description: "Read the changelog", toolCalls: 1, costMicros: 10_000 }),
    helper("h3", { status: "stopped", description: "Review the diff" }),
  ]);
  mount();
  const section = await screen.findByRole("region", { name: "Helpers" });
  expect(within(section).getByRole("heading", { name: "Helpers (3)" })).toBeTruthy();
  expect(within(section).getByText(/Their cost, \$0\.10, is part of the Job's/)).toBeTruthy();
  expect(within(section).getByText("2 min 10 s · claude-haiku-4-5 · 14 tool calls · $0.09")).toBeTruthy();
  expect(within(section).getByText("Bump it to v4.")).toBeTruthy();
  expect(within(section).getByText("Tests: 3 failed.")).toBeTruthy();
  expect(within(section).getAllByText("Running")).toHaveLength(1);
  expect(within(section).getByText("Stopped")).toBeTruthy();
  // The helper another started comes after it, set in.
  const items = within(section).getAllByRole("listitem");
  expect(items.map((li) => li.querySelector("summary")?.textContent?.includes("Read the changelog"))).toEqual([false, true, false]);
  expect(items[1]!.style.marginInlineStart).toBe("1.5rem");
  expect(fake.jobs.helpers.mock.calls[0]![0]).toEqual({ runId: "run_1" });
  // Nothing here acts on a helper.
  expect(within(section).queryByRole("button")).toBeNull();
});

test("a Job with no helper shows nothing", async () => {
  fake.jobs.helpers.mockResolvedValue([]);
  mount();
  await vi.waitFor(() => expect(fake.jobs.helpers).toHaveBeenCalled());
  expect(screen.queryByRole("region", { name: "Helpers" })).toBeNull();
});
