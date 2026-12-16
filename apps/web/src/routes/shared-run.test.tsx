// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { ORPCError } from "@orpc/client";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ to, search, params, children }: { to: string; search?: Record<string, string>; params?: Record<string, string>; children: React.ReactNode }) => (
    <a href={to.replace(/\$(\w+)/g, (_, name: string) => params![name]!) + (search ? "?" + new URLSearchParams(search).toString() : "")}>{children}</a>
  ),
  createFileRoute: () => (options: unknown) => ({ options, useParams: () => ({ runId: "job" }) }),
}));
const { Route } = await import("./_app.settings.workflows.runs.$runId.tsx");
const { agentRow, workflowView } = await import("../test/fixtures.ts");
type Outputs = import("../test/fake-api.ts").Outputs;
type Run = Outputs["runs"]["get"]["run"];
type Step = Outputs["runs"]["get"]["steps"][number];

afterEach(cleanup);

/** `runs.stream` gives a running Job, then stays open; once `finish` settles, the Job succeeds. */
function streamJob(finish?: Promise<void>, given: Partial<Run> = {}, steps: Step[] = []) {
  fake.runs.stream.mockImplementation(async (_input, options) =>
    (async function* () {
      const signal = options!.signal!;
      const run: Run = {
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
        trigger: { type: "manual" as const },
        ...given,
      };
      yield { type: "snapshot", steps, messages: [], queue: [], questions: [], run };
      if (finish) {
        await finish;
        const over: typeof run = { ...run, status: "succeeded", finishedAt: new Date(1) };
        // Its final snapshot, read once the stream lets go.
        fake.runs.get.mockResolvedValue({ steps: [], messages: [], queue: [], questions: [], run: over });
        yield { type: "run", run: over };
      }
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    })(),
  );
}

test("someone else's Job opens read-only, says whose it is, and a denied refetch clears the cached result", async () => {
<<<<<<< HEAD
  fake.runs.access.mockResolvedValue({
    workspaceId: "ws_theirs",
    canManage: false,
    startedBy: "Ana",
    acknowledged: null,
    canAcknowledge: false,
    conversation: null,
  });
||||||| merged common ancestors
  fake.runs.access.mockResolvedValue({ canManage: false, startedBy: "Ana", acknowledged: null, canAcknowledge: false });
||||||||| 8d52c2538
test("a shared job opens read-only and a denied refetch clears the cached result", async () => {
  fake.runs.access.mockResolvedValue({ canManage: false, acknowledged: null, canAcknowledge: false });
=========
test("a shared job opens read-only and a denied refetch clears the cached result", async () => {
  fake.runs.access.mockResolvedValue({ canManage: false, acknowledged: null, canAcknowledge: false, conversation: null });
>>>>>>>>> Temporary merge branch 2
=======
  fake.runs.access.mockResolvedValue({ canManage: false, startedBy: "Ana", acknowledged: null, canAcknowledge: false, conversation: null });
>>>>>>> fd5fdbe081c752ecc227f52e8d9b18c5522aa876
  streamJob();
  fake.jobs.consults.mockResolvedValue({
    asked: [
      {
        questionId: "q",
        agentId: "agent_2",
        createdAt: new Date(0),
        agent: "Scout",
        state: "answered",
        runId: null,
        question: "Which pier?",
        answer: "The north one.",
      },
    ],
    answering: null,
  });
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
  expect(screen.getByText("Read-only: this run belongs to Ana.")).toBeTruthy();
  // With what it asked another agent, and the answer.
  expect(await screen.findByText("The north one.")).toBeTruthy();
  // Its spend is read in the reader's workspace: a run of another one shows none, and no alert.
  expect(fake.spending.job).toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
  fake.runs.access.mockRejectedValue(new Error("Job unavailable"));
  await act(() => client.invalidateQueries());
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Engineering build" })).toBeNull();
});

test("a paused Job's page says so, with each limit holding it and its cost", async () => {
<<<<<<< HEAD
  fake.runs.access.mockResolvedValue({
    workspaceId: "ws_theirs",
    canManage: false,
    startedBy: "Ana",
    acknowledged: null,
    canAcknowledge: false,
    conversation: null,
  });
||||||| merged common ancestors
<<<<<<<<< Temporary merge branch 1
  fake.runs.access.mockResolvedValue({ canManage: false, startedBy: "Ana", acknowledged: null, canAcknowledge: false });
||||||||| 8d52c2538
  fake.runs.access.mockResolvedValue({ canManage: false, acknowledged: null, canAcknowledge: false });
=========
  fake.runs.access.mockResolvedValue({ canManage: false, acknowledged: null, canAcknowledge: false, conversation: null });
>>>>>>>>> Temporary merge branch 2
=======
  fake.runs.access.mockResolvedValue({ canManage: false, startedBy: "Ana", acknowledged: null, canAcknowledge: false, conversation: null });
>>>>>>> fd5fdbe081c752ecc227f52e8d9b18c5522aa876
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

test("a Job that finishes while its page is open reads its spend once more: the poll stops then, after its last calls", async () => {
<<<<<<< HEAD
  fake.runs.access.mockResolvedValue({
    workspaceId: "ws_theirs",
    canManage: false,
    startedBy: "Ana",
    acknowledged: null,
    canAcknowledge: false,
    conversation: null,
  });
||||||| merged common ancestors
<<<<<<<<< Temporary merge branch 1
  fake.runs.access.mockResolvedValue({ canManage: false, startedBy: "Ana", acknowledged: null, canAcknowledge: false });
||||||||| 8d52c2538
  fake.runs.access.mockResolvedValue({ canManage: false, acknowledged: null, canAcknowledge: false });
=========
  fake.runs.access.mockResolvedValue({ canManage: false, acknowledged: null, canAcknowledge: false, conversation: null });
>>>>>>>>> Temporary merge branch 2
=======
  fake.runs.access.mockResolvedValue({ canManage: false, startedBy: "Ana", acknowledged: null, canAcknowledge: false, conversation: null });
>>>>>>> fd5fdbe081c752ecc227f52e8d9b18c5522aa876
  let done!: () => void;
  streamJob(new Promise<void>((resolve) => (done = resolve)));
  fake.jobs.def.mockResolvedValue({ trigger: { type: "manual", field: { id: "f", key: "mail", type: "button", label: "New mail" } }, steps: [], edges: [] });
  const spent = (estimatedMicros: number) => ({
    spend: { estimatedMicros, subscriptionMicros: 0 },
    limitCents: null,
    steps: [],
    subscription: null,
    paused: null,
    holds: [],
    held: [],
    unpriced: false,
    timeZone: "UTC",
  });
  fake.spending.job.mockResolvedValue(spent(100_000));
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Estimated cost: $0.10")).toBeTruthy();
  // Its last call recorded, then it finishes: read once more, with no poll after.
  fake.spending.job.mockResolvedValue(spent(190_000));
  act(() => done());
  expect(await screen.findByText("Estimated cost: $0.19")).toBeTruthy();
});

/** A step of run "job" that waits at its starter's Stem's budget, as another reader gets it. */
const heldStep: Step = {
  id: "s",
  runId: "job",
  nodeId: "n_note",
  iteration: 0,
  status: "running",
  outputs: null,
  error: null,
  startedAt: new Date(0),
  finishedAt: null,
  queuedAt: null,
  interactive: false,
  turnStatus: "unknown",
  turnId: null,
  interruptible: false,
  prompt: null,
  paused: "budget",
  pausedBy: { scope: "another" },
};

test.each([
<<<<<<< HEAD
  ["its workflow's runs", false, "/settings/workflows/wf_1/runs?w=ws_theirs"],
  ["every run, once its workflow is archived", true, "/settings/workflows/runs?w=ws_theirs"],
])("a former member's workflow run goes back to %s, in its own workspace, with its steps and no control", async (_where, archived, href) => {
  fake.runs.access.mockResolvedValue({
    workspaceId: "ws_theirs",
    canManage: false,
    startedBy: null,
    acknowledged: null,
    canAcknowledge: false,
    conversation: null,
  });
||||||| merged common ancestors
  ["its workflow's runs", false, "/settings/workflows/wf_1/runs"],
  ["every run, once its workflow is archived", true, "/settings/workflows/runs"],
])("a former member's workflow run goes back to %s, with its steps and no control", async (_where, archived, href) => {
  fake.runs.access.mockResolvedValue({ canManage: false, startedBy: null, acknowledged: null, canAcknowledge: false });
=======
  ["its workflow's runs", false, "/settings/workflows/wf_1/runs"],
  ["every run, once its workflow is archived", true, "/settings/workflows/runs"],
])("a former member's workflow run goes back to %s, with its steps and no control", async (_where, archived, href) => {
  fake.runs.access.mockResolvedValue({ canManage: false, startedBy: null, acknowledged: null, canAcknowledge: false, conversation: null });
>>>>>>> fd5fdbe081c752ecc227f52e8d9b18c5522aa876
  streamJob(undefined, { source: "workflow", workflowId: "wf_1", agentId: null }, [heldStep]);
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Clerk" })]);
  fake.workflows.get.mockResolvedValue(
    workflowView({
      name: "Invoices",
      archived,
      def: {
        trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
        steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: "agent_stem", prompt: "" } as never],
        edges: [{ from: "n_go", to: "n_note" }],
      },
    }),
  );
  fake.runs.conversations.mockResolvedValue([]);
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "Invoices" })).toBeTruthy();
  await waitFor(() => expect(screen.getByRole("link", { name: "Runs" }).getAttribute("href")).toBe(href));
  expect(screen.getByText("Read-only: this run belongs to a former member.")).toBeTruthy();
  // Its step is on an agent the reader can't see (that person's Stem): named neutrally, as what holds it is.
  expect(screen.getByRole("heading", { name: /^Note\s*Agent$/ })).toBeTruthy();
  expect(screen.getByText("Paused: another limit is reached.")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

test.each([
  ["a workflow's run", { source: "workflow", workflowId: "wf_1", agentId: null }, "Runs", "/settings/workflows/runs?w=ws_theirs"],
  ["an agent's Job", {}, "Agent", "/settings/agents/agent_1?tab=jobs&w=ws_theirs"],
] as const)("%s of another workspace than the tab's goes back to where that one lists it", async (_what, given, name, href) => {
  fake.runs.access.mockResolvedValue({
    workspaceId: "ws_theirs",
    canManage: false,
    startedBy: "Ana",
    acknowledged: null,
    canAcknowledge: false,
    conversation: null,
  });
  streamJob(undefined, given);
  // What the tab's workspace reads of it: nothing.
  fake.agents.list.mockResolvedValue([]);
  fake.workflows.get.mockRejectedValue(new Error("Not found"));
  fake.runs.conversations.mockResolvedValue([]);
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  fake.jobs.def.mockResolvedValue({ trigger: { type: "manual", field: { id: "f", key: "mail", type: "button", label: "New mail" } }, steps: [], edges: [] });
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByRole("link", { name }).getAttribute("href")).toBe(href));
});

const chat = {
  id: "job",
  scope: "workspace" as const,
  state: "completed" as const,
  title: "Old chat",
  agentName: "Clerk",
  agentId: "clerk",
  triggerId: "mail",
  isStem: false,
  activityAt: new Date(0),
  shared: true,
  startedBy: "Ana",
};
<<<<<<< HEAD
const mine = { workspaceId: "ws_theirs", canManage: true, startedBy: null, acknowledged: null, canAcknowledge: false, conversation: null };
async function openChat(canContinue: boolean, access: Awaited<ReturnType<typeof fake.runs.access>> = mine) {
  fake.runs.access.mockResolvedValue(access);
||||||| merged common ancestors
async function openChat(canContinue: boolean) {
<<<<<<<<< Temporary merge branch 1
  fake.runs.access.mockResolvedValue({ canManage: true, startedBy: null, acknowledged: null, canAcknowledge: false });
||||||||| 8d52c2538
  fake.runs.access.mockResolvedValue({ canManage: false, acknowledged: null, canAcknowledge: false });
=========
  fake.runs.access.mockResolvedValue({ canManage: false, acknowledged: null, canAcknowledge: false, conversation: null });
>>>>>>>>> Temporary merge branch 2
=======
async function openChat(canContinue: boolean) {
  fake.runs.access.mockResolvedValue({ canManage: false, startedBy: "Ana", acknowledged: null, canAcknowledge: false, conversation: null });
>>>>>>> fd5fdbe081c752ecc227f52e8d9b18c5522aa876
  streamJob();
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  fake.jobs.def.mockResolvedValue({ trigger: { type: "manual", field: { id: "f", key: "mail", type: "button", label: "Old chat" } }, steps: [], edges: [] });
  fake.runs.conversations.mockResolvedValue([{ ...chat, canContinue }]);
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
}

test("a conversation the viewer may continue opens in the chat as the sidebar's link does", async () => {
  await openChat(true);
  expect((await screen.findByRole("link", { name: "Continue in the chat" })).getAttribute("href")).toBe("/assistant?run=job&trigger=mail&agent=clerk");
  expect(fake.runs.conversations).toHaveBeenCalledWith({ runId: "job" }, expect.anything());
});

test("a shared conversation's page says whose it is", async () => {
  const conversation = { id: "job", workspaceId: "w_1", shared: true, version: 1, mine: false, person: "Nadia Berger" };
<<<<<<< HEAD
  const access = { workspaceId: "w_1", canManage: false, startedBy: "Nadia Berger", acknowledged: null, canAcknowledge: false, conversation };
  await openChat(false, access);
  expect(await screen.findByText("Shared by Nadia Berger")).toBeTruthy();
||||||| merged common ancestors
  const access = { canManage: false, acknowledged: null, canAcknowledge: false, conversation };
>>>>>>>>> Temporary merge branch 2
  await openChat(false);
  fake.runs.access.mockResolvedValue(access);
  expect(await screen.findByText("Shared by Nadia Berger", undefined, { timeout: 5000 })).toBeTruthy();
=======
  const access = { canManage: false, startedBy: "Ana", acknowledged: null, canAcknowledge: false, conversation };
  await openChat(false);
  fake.runs.access.mockResolvedValue(access);
  expect(await screen.findByText("Shared by Nadia Berger", undefined, { timeout: 5000 })).toBeTruthy();
>>>>>>> fd5fdbe081c752ecc227f52e8d9b18c5522aa876
});

test("a conversation the viewer may only read opens in the chat too", async () => {
  await openChat(false);
  expect((await screen.findByRole("link", { name: "Open in the chat" })).getAttribute("href")).toBe("/assistant?run=job");
  expect(screen.queryByRole("link", { name: "Continue in the chat" })).toBeNull();
});

test("a colleague's link to a private chat opens no transcript: the run is not found", async () => {
  fake.runs.access.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "Not found" }));
  fake.runs.stream.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "Not found" }));
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  expect((await screen.findByRole("alert")).textContent).toBe("Could not load this run.");
  expect(screen.queryByRole("heading")).toBeNull();
});
