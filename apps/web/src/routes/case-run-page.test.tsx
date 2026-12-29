// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ children }: { children: React.ReactNode }) => <a href="#">{children}</a>,
  createFileRoute: () => (options: unknown) => ({ options, useParams: () => ({ runId: "job" }) }),
  useNavigate: () => vi.fn(),
}));
const { Route } = await import("./_app.settings.workflows.runs.$runId.tsx");
const { triggerRow } = await import("../test/fixtures.ts");
type Outputs = import("../test/fake-api.ts").Outputs;
type Run = Outputs["runs"]["get"]["run"];

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const poll = { triggerId: "trigger_1", itemId: "m1", toolId: "tool_1", action: "list", outputs: {} };

/** The page of a Job its person started and that ended, from the trigger `given` says. */
function mount(trigger: Run["trigger"]) {
  const run: Run = {
    id: "job",
    source: "agent",
    workflowId: null,
    version: 1,
    agentId: "agent_1",
    deletedAgentName: null,
    triggerId: "trigger_1",
    status: "succeeded",
    error: null,
    createdAt: new Date(0),
    finishedAt: new Date(1000),
    trigger,
  };
  fake.runs.access.mockResolvedValue({
    workspaceId: "w",
    managersOnly: false,
    canManage: true,
    canStop: false,
    canContinueWait: false,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: null,
    acknowledged: null,
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
    conversation: null,
  });
  // Read again when a stream is not open.
  fake.runs.get.mockResolvedValue({ steps: [], messages: [], queue: [], questions: [], run });
  fake.runs.stream.mockImplementation(async (_input, options) =>
    (async function* () {
      yield { type: "snapshot", steps: [], messages: [], queue: [], questions: [], run };
      await new Promise((resolve) => options!.signal!.addEventListener("abort", resolve, { once: true }));
    })(),
  );
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  fake.jobs.def.mockResolvedValue({ trigger: { type: "manual", field: { id: "f", key: "mail", type: "button", label: "New mail" } }, steps: [], edges: [] });
  fake.triggers.get.mockResolvedValue(triggerRow({ id: "trigger_1", enabled: false, updatedAt: new Date(0) }));
  fake.cases.forJob.mockResolvedValue({ caseId: null, keepable: true, removed: false, contentUntil: new Date("2027-02-03T12:00:00Z"), full: false });
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
}

test("a poll Job's page offers Keep as a case, and a trial's offers Turn it on and Try once more", async () => {
  mount({ type: "poll", ...poll, trial: true });
  expect(await screen.findByRole("button", { name: "Keep as a case" })).toBeTruthy();
  expect(await screen.findByRole("button", { name: "Turn it on" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Try once more" })).toBeTruthy();
});

test("a case run's page offers neither Turn it on nor Try once more, nor keeping itself as a case", async () => {
  mount({ type: "poll", ...poll, trial: true, case: "case_1" });
  expect(await screen.findByText("Trial")).toBeTruthy();
  await waitFor(() => expect(fake.runs.access).toHaveBeenCalled());
  expect(screen.queryByRole("button", { name: "Turn it on" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Try once more" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Keep as a case" })).toBeNull();
  expect(fake.triggers.get).not.toHaveBeenCalled();
  expect(fake.cases.forJob).not.toHaveBeenCalled();
});
