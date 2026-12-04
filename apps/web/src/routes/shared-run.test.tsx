// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: unknown) => ({ options, useParams: () => ({ runId: "job" }) }),
}));
const { Route } = await import("./_app.settings.workflows.runs.$runId.tsx");

afterEach(cleanup);

/** `runs.stream` gives a running Job, then stays open. */
function streamJob() {
  fake.runs.stream.mockImplementation(async (_input, options) =>
    (async function* () {
      const signal = options!.signal!;
      yield {
        type: "snapshot",
        steps: [],
        messages: [],
        queue: [],
        questions: [],
        run: {
          id: "job",
          source: "agent",
          workflowId: null,
          version: 1,
          agentId: "agent_1",
          deletedAgentName: null,
          triggerId: null,
          status: "running",
          error: null,
          createdAt: new Date(0),
          finishedAt: null,
          harness: null,
          trigger: { type: "manual" },
        },
      };
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    })(),
  );
}

test("a shared job opens read-only and a denied refetch clears the cached result", async () => {
  fake.runs.access.mockResolvedValue({ canManage: false, acknowledged: null, canAcknowledge: false });
  streamJob();
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  fake.jobs.def.mockResolvedValue({
    trigger: { type: "manual", field: { id: "f", key: "build", type: "button", label: "Engineering build" } },
    steps: [],
    edges: [],
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "Engineering build" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  expect(fake.agents.list).not.toHaveBeenCalled();
  // Its spend is read in the reader's workspace: a run of another one shows none, and no alert.
  expect(fake.spending.job).toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
  fake.runs.access.mockRejectedValue(new Error("Job unavailable"));
  await act(() => client.invalidateQueries());
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Engineering build" })).toBeNull();
});

test("a paused Job's page says so, with each limit holding it and its cost", async () => {
  fake.runs.access.mockResolvedValue({ canManage: false, acknowledged: null, canAcknowledge: false });
  streamJob();
  fake.jobs.def.mockResolvedValue({ trigger: { type: "manual", field: { id: "f", key: "mail", type: "button", label: "New mail" } }, steps: [], edges: [] });
  fake.spending.job.mockResolvedValue({
    spend: { estimatedMicros: 190_000, subscriptionMicros: 0 },
    limitCents: 500,
    steps: [],
    subscription: null,
    paused: "step",
    holds: [{ scope: "jobLimit", cents: 500 }],
    held: [],
    unpriced: false,
    timeZone: "UTC",
  });
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Paused: this Job reached its $5 limit per Job.")).toBeTruthy();
  expect(screen.getByText("Estimated cost: $0.19 of a $5 limit")).toBeTruthy();
  expect(screen.getByText("paused")).toBeTruthy();
});
