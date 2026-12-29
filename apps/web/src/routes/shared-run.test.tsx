// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ORPCError } from "@orpc/client";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../test/permissions.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ to, search, params, children }: { to: string; search?: Record<string, string>; params?: Record<string, string>; children: React.ReactNode }) => (
    <a href={to.replace(/\$(\w+)/g, (_, name: string) => params![name]!) + (search ? "?" + new URLSearchParams(search).toString() : "")}>{children}</a>
  ),
  createFileRoute: () => (options: unknown) => ({ options, useParams: () => ({ runId: "job" }) }),
  useNavigate: () => vi.fn(),
}));
const { failedRead } = await import("../test/failed-read.ts");
const { orpc } = await import("../lib/api.ts");
const { WorkspaceScope } = await import("../lib/workspace.tsx");
const { Route } = await import("./_app.settings.workflows.runs.$runId.tsx");
const { agentRow, toolRow, workflowView } = await import("../test/fixtures.ts");
type Outputs = import("../test/fake-api.ts").Outputs;
type Run = Outputs["runs"]["get"]["run"];
type Step = Outputs["runs"]["get"]["steps"][number];

afterEach(cleanup);

/** `runs.stream` gives a running Job, then stays open; once `finish` settles, the Job succeeds. */
function streamJob(
  finish?: Promise<void>,
  given: Partial<Run> = {},
  steps: Step[] = [],
  messages: Outputs["runs"]["get"]["messages"] = [],
  questions: Outputs["runs"]["get"]["questions"] = [],
) {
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
      yield { type: "snapshot", steps, messages, queue: [], questions, run };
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
  fake.runs.access.mockResolvedValue({
    workspaceId: "ws_theirs",
    managersOnly: false,
    canManage: false,
    canStop: false,
    canContinueWait: false,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: "Ana",
    acknowledged: null,
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
    conversation: null,
  });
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
  fake.runs.access.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "Not found" }));
  await act(() => client.invalidateQueries());
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Engineering build" })).toBeNull();
  expect(document.title).toBe("Dispand");
});

test("a run whose runner is offline says what it waits for, until that runner is back", async () => {
  const mine = { ...hers, canManage: true, canStop: true };
  fake.runs.access.mockResolvedValue({ ...mine, waitsForRunner: "Office machine" });
  fake.runs.conversations.mockResolvedValue([]);
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  fake.jobs.def.mockResolvedValue({ trigger: { type: "manual", field: { id: "f", key: "mail", type: "button", label: "New mail" } }, steps: [], edges: [] });
  streamJob();
  const Page = Route.options.component as () => React.JSX.Element;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Work waits for the runner Office machine.")).toBeTruthy();
  fake.runs.access.mockResolvedValue(mine);
  await act(() => client.invalidateQueries({ queryKey: orpc.runs.access.key() }));
  await waitFor(() => expect(screen.queryByText(/waits for the runner/)).toBeNull());
  expect(screen.getByRole("heading", { name: "New mail" })).toBeTruthy();
});

test("one failed check keeps the run as it was: its page, its name in the tab, a Stop being confirmed and its stream; a first one that fails says so", async () => {
  fake.runs.access.mockResolvedValue({ ...hers, canManage: true, canStop: true });
  fake.runs.conversations.mockResolvedValue([]);
  fake.runs.stream.mockClear();
  streamJob();
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  fake.jobs.def.mockResolvedValue({ trigger: { type: "manual", field: { id: "f", key: "mail", type: "button", label: "New mail" } }, steps: [], edges: [] });
  const Page = Route.options.component as () => React.JSX.Element;
  const open = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Page />
      </QueryClientProvider>,
    );
    return client;
  };
  const client = open();
  fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
  const access = orpc.runs.access.queryKey({ input: { runId: "job" } });
  fake.runs.access.mockRejectedValue(new ORPCError("BAD_GATEWAY", { status: 502 }));
  await failedRead(client, access);
  expect(screen.getByRole("heading", { name: "New mail" })).toBeTruthy();
  expect(document.title).toBe("New mail · Run · Dispand");
  expect(screen.getByRole("button", { name: "Stop this run" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(fake.runs.stream).toHaveBeenCalledTimes(1);
  cleanup();
  open();
  expect((await screen.findByRole("alert")).textContent).toBe("Could not load this run.");
});

test.each([
  ["its own workspace's", "w", true],
  ["another workspace's", "w_other", false],
] as const)("a manager stops a colleague's Job from its page on a tab of %s: %s", async (_, w, shown) => {
  fake.runs.access.mockResolvedValue({
    workspaceId: "w",
    managersOnly: false,
    canManage: false,
    canStop: true,
    canContinueWait: true,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: "Ana",
    acknowledged: null,
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
    conversation: null,
  });
  streamJob();
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  fake.jobs.def.mockResolvedValue({ trigger: { type: "manual", field: { id: "f", key: "mail", type: "button", label: "New mail" } }, steps: [], edges: [] });
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <WorkspaceScope workspaces={[{ workspaceId: w, organizationId: "o", name: "Engineering", role: "manager", permissions: permissionsAt("manager") }]} w={w}>
        <Page />
      </WorkspaceScope>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Read-only: this run belongs to Ana.")).toBeTruthy();
  expect(!!screen.queryByRole("button", { name: "Stop" })).toBe(shown);
});

test.each([
  ["its own workspace", "w", true],
  ["another workspace", "w_other", false],
] as const)("an item is passed on, or taken over, from its Job's page on a tab of %s only: %s", async (_, w, shown) => {
  fake.runs.access.mockResolvedValue({ ...hers, workspaceId: "w", canManage: true, canStop: true });
  const item = {
    id: "q",
    runId: "job",
    stepRunId: "s",
    placement: "notifications",
    status: "pending",
    payload: { kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false },
    answer: null,
    createdAt: new Date(0),
    about: null,
    proposalId: null,
    publish: null,
    rootId: null,
    proposal: null,
  } as const;
  streamJob(undefined, {}, [heldStep], [], [item, { ...item, id: "q_2", waitsFor: "u_lea", waitingSince: new Date(0), takeOver: true }]);
  fake.agents.people.mockResolvedValue([]);
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  fake.jobs.def.mockResolvedValue({ trigger: { type: "manual", field: { id: "f", key: "mail", type: "button", label: "New mail" } }, steps: [], edges: [] });
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <WorkspaceScope workspaces={[{ workspaceId: w, organizationId: "o", name: "Engineering", role: "member", permissions: permissionsAt("member") }]} w={w}>
        <Page />
      </WorkspaceScope>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Questions (2)")).toBeTruthy();
  expect(screen.queryAllByText("More for this item")).toHaveLength(shown ? 2 : 0);
});

test("a paused Job's page says so, with each limit holding it and its cost", async () => {
  fake.runs.access.mockResolvedValue({
    workspaceId: "ws_theirs",
    managersOnly: false,
    canManage: false,
    canStop: false,
    canContinueWait: false,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: "Ana",
    acknowledged: null,
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
    conversation: null,
  });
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
    models: [],
    unpriced: false,
    priceNotSet: false,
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
  expect(screen.getByText("Paused")).toBeTruthy();
  expect(document.title).toBe("New mail · Run · Dispand");
});

test("a Job that finishes while its page is open reads its spend once more: the poll stops then, after its last calls", async () => {
  fake.runs.access.mockResolvedValue({
    workspaceId: "ws_theirs",
    managersOnly: false,
    canManage: false,
    canStop: false,
    canContinueWait: false,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: "Ana",
    acknowledged: null,
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
    conversation: null,
  });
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
    models: [],
    unpriced: false as const,
    priceNotSet: false,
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

/** A step of run "job" that waits at its agent's budget. */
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
  pausedBy: { scope: "agent", period: "day", name: "Writer" },
};

test.each([
  ["its workflow's runs", false, "/settings/workflows/wf_1/runs?w=ws_theirs"],
  ["every run, once its workflow is archived", true, "/settings/workflows/runs?w=ws_theirs"],
])("a former member's workflow run goes back to %s, in its own workspace, with its steps and no control", async (_where, archived, href) => {
  fake.runs.access.mockResolvedValue({
    workspaceId: "ws_theirs",
    managersOnly: false,
    canManage: false,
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
  streamJob(undefined, { source: "workflow", workflowId: "wf_1", agentId: null }, [heldStep]);
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Clerk" })]);
  fake.workflows.get.mockResolvedValue(
    workflowView({
      name: "Invoices",
      archived,
      def: {
        trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
        steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: "agent_theirs", prompt: "" } as never],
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
  // Its step is on an agent the tab's workspace doesn't have: named neutrally.
  expect(screen.getByRole("heading", { name: /^Note\s*Agent$/ })).toBeTruthy();
  expect(screen.getByText("Paused: Writer's daily budget is reached; it goes on at midnight")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

test.each([
  ["a workflow's run", { source: "workflow", workflowId: "wf_1", agentId: null }, "Runs", "/settings/workflows/runs?w=ws_theirs"],
  ["an agent's Job", {}, "Agent", "/settings/agents/agent_1?tab=jobs&w=ws_theirs"],
] as const)("%s of another workspace than the tab's goes back to where that one lists it", async (_what, given, name, href) => {
  fake.runs.access.mockResolvedValue({
    workspaceId: "ws_theirs",
    managersOnly: false,
    canManage: false,
    canStop: false,
    canContinueWait: false,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: "Ana",
    acknowledged: null,
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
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
  activityAt: new Date(0),
  shared: true,
  startedBy: "Ana",
  client: null,
};
const hers = {
  workspaceId: "ws_theirs",
  managersOnly: false,
  canManage: false,
  canStop: false,
  canContinueWait: false,
  takesContext: false,
  canAddContext: false,
  onSubscription: false,
  unreadContext: [],
  startedBy: "Ana",
  acknowledged: null,
  canAcknowledge: false,
  rerun: { of: null, by: null, can: false },
  conversation: null,
};
async function openChat(canContinue: boolean, access: Awaited<ReturnType<typeof fake.runs.access>> = hers) {
  fake.runs.access.mockResolvedValue(access);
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
  const access = {
    workspaceId: "w_1",
    managersOnly: false,
    canManage: false,
    canStop: false,
    canContinueWait: false,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: "Nadia Berger",
    acknowledged: null,
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
    conversation,
  };
  await openChat(false, access);
  expect(await screen.findByText("Shared by Nadia Berger")).toBeTruthy();
});

/** The setup card a proposal adds to run "job". */
const setupCard = {
  id: "c1",
  runId: "job",
  stepRunId: "s",
  role: "tool" as const,
  text: "setup",
  result: { kind: "setup", runId: "job" },
  createdAt: new Date(0),
} as never;

test.each([
  ["a colleague's", false],
  ["the reader's own", true],
])("the setup card on the page of %s conversation offers its steps to its person alone (%s)", async (_whose, mine) => {
  const conversation = { id: "job", workspaceId: "w", shared: true, version: 1, mine, person: "Nadia Berger" };
  fake.runs.access.mockResolvedValue({ ...hers, workspaceId: "w", canManage: mine, conversation });
  fake.runs.conversations.mockResolvedValue([]);
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  fake.jobs.def.mockResolvedValue({ trigger: { type: "manual", field: { id: "f", key: "chat", type: "button", label: "Chat" } }, steps: [], edges: [] });
  streamJob(undefined, {}, [{ ...heldStep, paused: undefined, pausedBy: undefined }], [setupCard]);
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: "Software factory",
    steps: [],
    done: [],
    asked: [
      { id: "a1", title: "Add the DNS record", note: null, instructions: [], otherwise: null, required: true, state: "open", changedAt: null, manager: null },
    ],
    waiting: 1,
    ready: false,
    startsAlone: false,
  });
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Add the DNS record")).toBeTruthy();
  expect(screen.queryAllByRole("checkbox")).toHaveLength(mine ? 1 : 0);
  expect(screen.queryAllByText("1 Question waits for your answer in this conversation.")).toHaveLength(mine ? 1 : 0);
});

test.each([
  ["a colleague's", false, "Ana", { id: "tool_gmail" }],
  ["a former member's", false, null, { id: "tool_gmail" }],
  ["the reader's own", true, null, { id: "tool_gmail", runId: "job" }],
])("a tool on the setup card of %s Job outside a conversation is signed in to from its page", async (_whose, canManage, startedBy, asked) => {
  fake.runs.access.mockResolvedValue({ ...hers, workspaceId: "w", canManage, startedBy });
  fake.runs.conversations.mockResolvedValue([]);
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  fake.jobs.def.mockResolvedValue({ trigger: { type: "manual", field: { id: "f", key: "mail", type: "button", label: "New mail" } }, steps: [], edges: [] });
  streamJob(undefined, {}, [{ ...heldStep, paused: undefined, pausedBy: undefined }], [setupCard]);
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: "Software factory",
    steps: [{ kind: "tool-sign-in", toolId: "tool_gmail", name: "Gmail" }],
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  // Of private accounts: its sign-in is the person's own, so nothing is asked first.
  fake.tools.get.mockResolvedValue(
    toolRow({ id: "tool_gmail", name: "Gmail", auth: "oauth", oauthStatus: "authorize", signInMode: "private", signIn: "needed" }),
  );
  fake.tools.catalog.mockResolvedValue([]);
  fake.tools.authorize.mockClear().mockResolvedValue({ url: "#signed-in" });
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <WorkspaceScope workspaces={[{ workspaceId: "w", organizationId: "o", name: "Engineering", role: "member", permissions: permissionsAt("member") }]} w="w">
        <Page />
      </WorkspaceScope>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Sign in to Gmail" }));
  await waitFor(() => expect(fake.tools.authorize).toHaveBeenCalledWith(asked, expect.anything()));
});

test("a Job that read a table only managers open says so under its title", async () => {
  await openChat(false, { ...hers, managersOnly: true });
  expect(await screen.findByText("Managers only: this Job read a table only managers can open.")).toBeTruthy();
});

test("a Job that read no such table says nothing of it", async () => {
  await openChat(false);
  await screen.findByRole("link", { name: "Open in the chat" });
  expect(screen.queryByText(/Managers only/)).toBeNull();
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

test.each([
  ["member", 0],
  ["manager", 1],
] as const)("a %s's own Job's page asks for its Audit %i times, and shows it only then", async (role, times) => {
  fake.audit.list.mockReset();
  if (role === "manager") fake.audit.list.mockResolvedValue({ rows: [], next: null });
  else fake.audit.list.mockRejectedValue(new ORPCError("FORBIDDEN"));
  fake.runs.access.mockResolvedValue({ ...hers, workspaceId: "w", canManage: true, canStop: true });
  fake.runs.conversations.mockResolvedValue([]);
  streamJob();
  fake.spending.job.mockRejectedValue(new Error("Not found"));
  fake.jobs.def.mockResolvedValue({ trigger: { type: "manual", field: { id: "f", key: "mail", type: "button", label: "New mail" } }, steps: [], edges: [] });
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <WorkspaceScope workspaces={[{ workspaceId: "w", organizationId: "o", name: "Engineering", role, permissions: permissionsAt(role) }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  expect(await screen.findByRole("heading", { name: "New mail" })).toBeTruthy();
  expect(fake.audit.list).toHaveBeenCalledTimes(times);
  expect(screen.queryAllByRole("region", { name: "Audit" })).toHaveLength(times);
  expect(screen.queryByRole("alert")).toBeNull();
});
