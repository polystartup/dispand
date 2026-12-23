// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../lib/query-client.ts";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
type Question = import("../test/fake-api.ts").Outputs["questions"]["list"][number];
const { agentRow } = await import("../test/fixtures.ts");
const { search, navigate } = vi.hoisted(() => {
  const search: { actor?: string } = {};
  return { search, navigate: vi.fn() };
});
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: () => unknown }) => ({ options, useSearch: () => search, useNavigate: () => navigate }),
  useNavigate: () => navigate,
  Link: ({ children }: { children: unknown }) => <a href="/">{children as string}</a>,
  // `lib/workspace.tsx`'s search middleware is made as it loads.
  retainSearchParams: () => () => ({}),
}));
const { WorkspaceScope } = await import("../lib/workspace.tsx");
const { Route } = await import("./_app.inbox.tsx");

beforeEach(() => {
  fake.questions.setups.mockResolvedValue([]);
  fake.questions.stuck.mockResolvedValue({ signIns: [], runners: [], polls: [] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  delete search.actor;
});

const table: NonNullable<Question["update"]>["items"][number] = {
  id: "c1",
  kind: "table",
  elementId: "tbl_1",
  name: "Matters",
  field: "changes",
  status: "approval",
  mine: [],
  next: { definition: {}, changes: [{ key: "remove:Conclusions", kind: "remove", field: "Conclusions", ticked: false }] },
  merged: { keys: ["remove:Conclusions"], values: { "remove:Conclusions": { count: 1, shown: [["row_1", "Settled."]], digest: "d" } } },
  reviewed: "r_c1",
};
const approval = (status: Question["status"], items: NonNullable<Question["update"]>["items"]): Question => ({
  id: "q_1",
  runId: "run_1",
  stepRunId: null,
  placement: "notifications",
  createdAt: new Date("2026-11-16T09:00:00Z"),
  orphaned: false,
  workflow: null,
  agent: { id: "agent_stem", name: "Stem" },
  trigger: null,
  cause: null,
  trial: false,
  outcome: null,
  soFar: { tools: [], others: 0 },
  run: { id: "run_1" },
  step: { name: "Stem" },
  kind: "approval",
  status,
  payload: { kind: "permission", toolName: "plugin_update", input: { pluginId: "plugin_1" }, canAlwaysAllow: false },
  answer: status === "answered" ? { kind: "permission", decision: "allow" } : null,
  answeredAt: status === "answered" ? new Date("2026-11-16T09:05:00Z") : null,
  answeredBy: status === "answered" ? { type: "user", userId: "u" } : null,
  proposal: null,
  escalation: null,
  consultRunId: null,
  consults: [],
  about: null,
  proposalId: null,
  rootId: null,
  update: { plugin: { id: "plugin_1", name: "law-firm" }, items },
});

test("what an answer to a plugin update's last item couldn't make stays said once its Approval moves to Done", async () => {
  fake.questions.list.mockResolvedValueOnce([approval("pending", [table])]).mockResolvedValue([approval("answered", [])]);
  fake.plugins.resolveConflict.mockResolvedValue({ ok: true, stale: ["remove:Conclusions"] });
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  const item = await screen.findByRole("listitem", { name: "Matters: Changes" });
  await userEvent.click(within(item).getByRole("button", { name: "Accept Stem's" }));
  // Answered, the Approval is in Done now, a new card: the skipped change is still said there.
  const done = await screen.findByRole("region", { name: "Done" });
  expect(await within(done).findByText(/“Remove the field Conclusions” was skipped: the field changed since it was approved\./)).toBeTruthy();
});

test("an agent's inbox shows read-only, filtered by actor, and the actor stays in the address", async () => {
  search.actor = "agent_expert";
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_expert", name: "Expert" }), agentRow({ id: "agent_other", name: "Other" })]);
  fake.questions.list.mockResolvedValue([
    {
      ...approval("pending", []),
      id: "q_c",
      kind: "consult",
      agent: { id: "agent_asker", name: "Asker" },
      step: { name: "Asker" },
      update: null,
      consultRunId: "run_c",
      payload: { kind: "consult", agentId: "agent_expert", question: "Which plan?" },
    },
  ]);
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Which plan?")).toBeTruthy();
  expect(fake.questions.list.mock.calls[0]![0]).toEqual({ status: "all", agentId: "agent_expert" });
  expect(screen.queryByRole("button", { name: /answer|allow|deny/i })).toBeNull();
  const select = await screen.findByLabelText<HTMLSelectElement>("Inbox of");
  await screen.findByRole("option", { name: "Other" });
  expect(select.value).toBe("agent_expert");
  await userEvent.selectOptions(select, "agent_other");
  expect(navigate).toHaveBeenLastCalledWith({ search: { actor: "agent_other" } });
  await userEvent.selectOptions(select, "");
  expect(navigate).toHaveBeenLastCalledWith({ search: {} });
});

test("your runs that failed by themselves wait with what you are asked, until you acknowledge them; nothing else waits then", async () => {
  fake.questions.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([]);
  fake.runs.failures
    .mockResolvedValueOnce([
      {
        id: "run_f",
        count: 1,
        source: "agent",
        error: "Something broke.",
        createdAt: new Date("2026-11-16T09:00:00Z"),
        finishedAt: new Date("2026-11-16T09:01:00Z"),
        workflow: null,
        agent: { id: "agent_clerk", name: "Clerk" },
        canRerun: false,
      },
    ])
    .mockResolvedValue([]);
  fake.runs.acknowledge.mockResolvedValue({ acknowledged: true });
  fake.questions.notices.mockResolvedValue([]);
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  const failed = await screen.findByRole("region", { name: "Failed" });
  const item = within(failed).getByRole("article", { name: "Failure of Clerk" });
  expect(within(item).getByText("Something broke.")).toBeTruthy();
  expect(screen.queryByText("Nothing waits for you")).toBeNull();
  expect(document.querySelector("[data-illustration]")).toBeNull();
  await userEvent.click(within(item).getByRole("button", { name: "Acknowledge" }));
  expect(fake.runs.acknowledge.mock.calls[0]![0]).toEqual({ runId: "run_f", earlier: true });
  expect(await screen.findByText("Nothing waits for you")).toBeTruthy();
  expect(document.querySelector('[data-illustration="inbox"]')).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Failed" })).toBeNull();
});

test("repeated failures from one source are one item that says how many, and its Acknowledge sees to all it shows", async () => {
  fake.questions.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([]);
  fake.runs.failures.mockResolvedValue([
    {
      id: "run_latest",
      count: 3,
      source: "workflow",
      error: "The model refused its key.",
      createdAt: new Date("2026-11-16T09:00:00Z"),
      finishedAt: new Date("2026-11-16T09:01:00Z"),
      workflow: { id: "wf_nightly", name: "Nightly report" },
      agent: null,
      canRerun: false,
    },
  ]);
  fake.runs.acknowledge.mockResolvedValue({ acknowledged: true });
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  const item = await screen.findByRole("article", { name: "Failure of Nightly report" });
  expect(within(item).getByText(/^Failed 3 times, last on /)).toBeTruthy();
  expect(within(item).getByText("They leave the Inbox; the runs stay failed.")).toBeTruthy();
  await userEvent.click(within(item).getByRole("button", { name: "Acknowledge" }));
  expect(fake.runs.acknowledge.mock.calls[0]![0]).toEqual({ runId: "run_latest", earlier: true });
});

test("a Job's failure that can run again offers Run again in the Inbox, which opens the new Job", async () => {
  fake.questions.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([]);
  fake.questions.notices.mockResolvedValue([]);
  fake.runs.failures.mockResolvedValue([
    {
      id: "run_f",
      count: 1,
      source: "agent",
      error: "The mail tool timed out.",
      createdAt: new Date("2026-11-16T09:00:00Z"),
      finishedAt: new Date("2026-11-16T09:01:00Z"),
      workflow: null,
      agent: { id: "agent_clerk", name: "Clerk" },
      canRerun: true,
    },
  ]);
  fake.jobs.did.mockResolvedValue({
    kept: true,
    conversation: false,
    ranOn: "api",
    tables: [],
    actions: [],
    questions: { asked: 0, answered: 0 },
    approvals: { asked: 0, allowed: 0, denied: 0 },
    memoryWrites: 0,
    handed: 0,
    consults: 0,
    refused: 0,
    changed: false,
  });
  fake.jobs.rerun.mockResolvedValue({ runId: "run_g" });
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  const item = await screen.findByRole("article", { name: "Failure of Clerk" });
  const again = within(item).getByRole<HTMLButtonElement>("button", { name: "Run again" });
  await waitFor(() => expect(again.disabled).toBe(false));
  await userEvent.click(again);
  expect(fake.jobs.rerun.mock.calls[0]![0]).toEqual({ runId: "run_f" });
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/settings/workflows/runs/$runId", params: { runId: "run_g" } }));
});

test("Run again in the Inbox says why the server refused it, such as a poll's item tried again by itself", async () => {
  fake.questions.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([]);
  fake.questions.notices.mockResolvedValue([]);
  fake.runs.failures.mockResolvedValue([
    {
      id: "run_f",
      count: 1,
      source: "agent",
      error: "Rate limited.",
      createdAt: new Date("2026-11-16T09:00:00Z"),
      finishedAt: new Date("2026-11-16T09:01:00Z"),
      workflow: null,
      agent: { id: "agent_clerk", name: "Clerk" },
      canRerun: true,
    },
  ]);
  fake.jobs.did.mockResolvedValue({
    kept: true,
    conversation: false,
    ranOn: "api",
    tables: [],
    actions: [],
    questions: { asked: 0, answered: 0 },
    approvals: { asked: 0, allowed: 0, denied: 0 },
    memoryWrites: 0,
    handed: 0,
    consults: 0,
    refused: 0,
    changed: false,
  });
  fake.jobs.rerun.mockRejectedValue(new Error("Its item is tried again by itself: this Job can't also run again."));
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  const item = await screen.findByRole("article", { name: "Failure of Clerk" });
  const again = within(item).getByRole<HTMLButtonElement>("button", { name: "Run again" });
  await waitFor(() => expect(again.disabled).toBe(false));
  await userEvent.click(again);
  expect((await within(item).findByRole("alert")).textContent).toBe("Its item is tried again by itself: this Job can't also run again.");
  expect(navigate).not.toHaveBeenCalled();
});

test("when your failures can't be read, the Inbox says so instead of saying nothing waits", async () => {
  fake.questions.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([]);
  fake.runs.failures.mockRejectedValue(new Error("offline"));
  // Notices read fine: only the failures could not be.
  fake.questions.notices.mockResolvedValue([]);
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Could not load your failed runs.")).toBeTruthy();
  expect(screen.queryByText("Nothing waits for you")).toBeNull();
});

test("a notice waits with what you are asked, newest first, and moves to Done once acknowledged", async () => {
  type Notice = import("../test/fake-api.ts").Outputs["questions"]["notices"][number];
  const upgrade = (answered: boolean): Notice => ({
    id: "q_notice",
    kind: "notice",
    status: answered ? "answered" : "pending",
    notice: { kind: "notice", notice: "upgrade", budgetCents: 5000, jobLimitCents: 500 },
    answer: answered ? { kind: "notice", action: "acknowledged" } : null,
    createdAt: new Date("2026-11-17T09:00:00Z"),
    answeredAt: answered ? new Date("2026-11-17T10:00:00Z") : null,
    answeredBy: answered ? { you: true, name: "Ada" } : null,
  });
  fake.questions.list.mockResolvedValue([approval("pending", [table])]);
  fake.agents.list.mockResolvedValue([]);
  fake.runs.failures.mockResolvedValue([]);
  fake.questions.notices.mockResolvedValueOnce([upgrade(false)]).mockResolvedValue([upgrade(true)]);
  fake.questions.acknowledge.mockResolvedValue(undefined);
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  const waiting = await screen.findByRole("region", { name: "Waiting for you" });
  const notice = await within(waiting).findByRole("article", { name: "Notice: This workspace now has a monthly budget of $50" });
  // Asked later than the Approval: listed first.
  expect(within(waiting).getAllByRole("article")[0]).toBe(notice);
  await userEvent.click(within(notice).getByRole("button", { name: "Acknowledge" }));
  const done = await screen.findByRole("region", { name: "Done" });
  expect(await within(done).findByText(/^Acknowledged · by you · /)).toBeTruthy();
});

test("after an action on a notice, its result is a polite status and focus moves to the next waiting item's heading, then to Done", async () => {
  type Notice = import("../test/fake-api.ts").Outputs["questions"]["notices"][number];
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const item = (id: string, name: string, answered: boolean, at: string): Notice => ({
    id,
    kind: "notice",
    status: answered ? "answered" : "pending",
    notice: {
      kind: "notice",
      notice: "reached",
      scope: "agent",
      agentId: `agent_${id}`,
      name,
      period: "day",
      start: "2026-12-04T00:00:00.000Z",
      end: "2026-12-05T00:00:00.000Z",
      timeZone: zone,
      reachedAt: at,
      budgetCents: 1000,
      amounts: { limitCents: 1000, estimatedMicros: 10_000_000, subscriptionMicros: 0, reserveMicros: null },
    },
    answer: answered ? { kind: "notice", action: "topped-up", cents: 1000 } : null,
    createdAt: new Date(at),
    answeredAt: answered ? new Date("2026-12-04T15:00:00Z") : null,
    answeredBy: answered ? { you: true, name: "Ada" } : null,
  });
  const mail = (answered: boolean) => item("q_mail", "Mail triage", answered, "2026-12-04T14:00:00Z");
  const invoices = (answered: boolean) => item("q_invoices", "Invoice clerk", answered, "2026-12-04T13:00:00Z");
  fake.questions.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([]);
  fake.runs.failures.mockResolvedValue([]);
  fake.questions.notices
    .mockResolvedValueOnce([mail(false), invoices(false)])
    .mockResolvedValueOnce([invoices(false), mail(true)])
    .mockResolvedValue([invoices(true), mail(true)]);
  fake.spending.topUp.mockResolvedValue({ stillWaits: false });
  fake.questions.acknowledge.mockResolvedValue(undefined);
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  const first = await screen.findByRole("article", { name: "Notice: Mail triage reached its daily budget" });
  await userEvent.click(within(first).getByRole("button", { name: "Let it spend $3 more today" }));
  expect(await screen.findByRole("status")).toHaveProperty("textContent", "Let it spend $3 more today. Its work goes on.");
  const next = screen.getByRole("heading", { name: "Invoice clerk reached its daily budget" });
  expect(document.activeElement).toBe(next);

  // The last one waiting: focus goes to Done.
  await userEvent.click(
    within(screen.getByRole("article", { name: "Notice: Invoice clerk reached its daily budget" })).getByRole("button", { name: "Wait until midnight" }),
  );
  expect(await screen.findByText("Its work waits until midnight.")).toBeTruthy();
  const done = await screen.findByRole("heading", { name: "Done" });
  await vi.waitFor(() => expect(document.activeElement).toBe(done));
  expect(document.querySelector("[data-illustration]")).toBeNull();
});

test("a notice another manager answered first says by whom, in sight, as it moves to Done", async () => {
  type Notice = import("../test/fake-api.ts").Outputs["questions"]["notices"][number];
  const upgrade = (answered: boolean): Notice => ({
    id: "q_notice",
    kind: "notice",
    status: answered ? "answered" : "pending",
    notice: { kind: "notice", notice: "upgrade", budgetCents: 5000, jobLimitCents: 500 },
    answer: answered ? { kind: "notice", action: "acknowledged" } : null,
    createdAt: new Date("2026-11-17T09:00:00Z"),
    answeredAt: answered ? new Date("2026-11-17T10:00:00Z") : null,
    answeredBy: answered ? { you: false, name: "Ana" } : null,
  });
  fake.questions.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([]);
  fake.runs.failures.mockResolvedValue([]);
  fake.questions.notices.mockResolvedValueOnce([upgrade(false)]).mockResolvedValue([upgrade(true)]);
  fake.questions.acknowledge.mockRejectedValue(
    Object.assign(new Error("Already answered by Ana."), { code: "CONFLICT", data: { key: "questions.answer.answeredBy", values: { name: "Ana" } } }),
  );
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByRole("button", { name: "Acknowledge" }));
  const done = await screen.findByRole("region", { name: "Done" });
  expect(await within(done).findByText(/^Acknowledged · by Ana · /)).toBeTruthy();
  const said = screen.getByRole("status");
  expect(said.textContent).toBe("Already answered by Ana.");
  expect(said.className).not.toContain("sr-only");
});

type Entry = import("../test/fake-api.ts").Outputs["questions"]["setups"][number];
const step = (id: string, title: string, more = {}): Entry["setup"]["asked"][number] => ({
  id,
  title,
  note: null,
  instructions: [],
  required: true,
  state: "open",
  otherwise: null,
  changedAt: null,
  manager: null,
  ...more,
});
const setupOf = (runId: string, title: string, asked: Entry["setup"]["asked"]): Entry => ({
  runId,
  agent: { id: "agent_stem", name: "Stem" },
  at: new Date("2026-11-16T10:00:00Z"),
  setup: { made: true, title, steps: [], done: [], asked, waiting: 0, ready: false, startsAlone: false },
});
/** The Inbox with these setups waiting, and nothing else but `questions`. */
function inboxWith(setups: Entry[], questions: Question[] = []) {
  fake.agents.list.mockResolvedValue([]);
  fake.questions.list.mockResolvedValue(questions);
  fake.questions.notices.mockResolvedValue([]);
  fake.runs.failures.mockResolvedValue([]);
  fake.questions.setups.mockResolvedValue(setups);
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Acme", role: "owner" }]} w="w">
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  return userEvent.setup();
}

test("a setup with a step left is one item: its next step done in place, its whole list, and gone with the last one", async () => {
  const done = step("a1", "Add a sender", { state: "done" });
  const steps = [done, step("a2", "Turn on forwarding"), step("a3", "Verify the domain")];
  const user = inboxWith([setupOf("run_1", "Team inbox", steps), setupOf("run_2", "Newsletter", [step("b1", "Pick a date")])]);
  const item = within(await screen.findByRole("article", { name: "Setup: Team inbox" }));
  expect(item.getByText("1 of 3 done")).toBeTruthy();
  expect(item.getByText("Next: Turn on forwarding")).toBeTruthy();
  expect(item.getByRole("link", { name: "Open the conversation" })).toBeTruthy();
  expect(item.queryByRole("checkbox")).toBeNull();
  await user.click(item.getByRole("button", { name: "Show all steps" }));
  expect(item.getAllByRole("checkbox")).toHaveLength(3);

  // The last two: the entry stays for the first, and goes with the second, the keyboard on to the next item.
  fake.tools.tickSetupStep.mockImplementationOnce(async () => {
    fake.questions.setups.mockResolvedValue([
      setupOf("run_1", "Team inbox", [done, { ...steps[1]!, state: "done" }, steps[2]!]),
      setupOf("run_2", "Newsletter", [step("b1", "Pick a date")]),
    ]);
  });
  await user.click(item.getByRole("button", { name: "Mark as done" }));
  expect(await item.findByText("Next: Verify the domain")).toBeTruthy();
  expect(fake.tools.tickSetupStep).toHaveBeenLastCalledWith({ runId: "run_1", stepId: "a2", state: "done" }, expect.anything());
  fake.tools.tickSetupStep.mockImplementationOnce(async () => {
    fake.questions.setups.mockResolvedValue([setupOf("run_2", "Newsletter", [step("b1", "Pick a date")])]);
  });
  await user.click(item.getByRole("button", { name: "Mark as done" }));
  await waitFor(() => expect(screen.queryByRole("article", { name: "Setup: Team inbox" })).toBeNull());
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Newsletter" }));
  expect(screen.getByText("Nothing is left for you to do in this setup.")).toBeTruthy();
});

test("Not now takes a setup out of the Inbox, or says it couldn't", async () => {
  const user = inboxWith([setupOf("run_1", "Team inbox", [step("a1", "Turn on forwarding")])]);
  const item = within(await screen.findByRole("article", { name: "Setup: Team inbox" }));
  fake.tools.postponeSetup.mockRejectedValueOnce(new Error("offline"));
  await user.click(item.getByRole("button", { name: "Not now" }));
  expect((await item.findByRole("alert")).textContent).toBe("Could not take it out of the Inbox. Try again.");
  fake.tools.postponeSetup.mockImplementationOnce(async () => void fake.questions.setups.mockResolvedValue([]));
  await user.click(item.getByRole("button", { name: "Not now" }));
  expect(await screen.findByText("Nothing waits for you")).toBeTruthy();
  expect(screen.getByText("Taken out of the Inbox.")).toBeTruthy();
  expect(fake.tools.postponeSetup).toHaveBeenLastCalledWith({ runId: "run_1" }, expect.anything());
});

test("a tool whose sign-in stopped working is stuck, with what uses it, who signed it in and Sign in again", async () => {
  const signedInAt = new Date("2026-12-03T10:12:00Z");
  fake.questions.stuck.mockResolvedValue({
    signIns: [{ id: "tool_gmail", name: "Gmail", signedInAt, signedInBy: "Ada", agents: 2, triggers: 1 }],
    runners: [],
    polls: [],
  });
  const user = inboxWith([]);
  const section = within(await screen.findByRole("region", { name: "Stuck" }));
  const item = within(await section.findByRole("article", { name: "Gmail's sign-in stopped working." }));
  expect(item.getByText("2 agents and 1 trigger use it.")).toBeTruthy();
  expect(item.getByText(/^Signed in by Ada, /)).toBeTruthy();
  expect(screen.queryByText("Nothing waits for you")).toBeNull();
  fake.tools.authorize.mockRejectedValueOnce(new Error("offline"));
  await user.click(item.getByRole("button", { name: "Sign in again" }));
  expect(fake.tools.authorize).toHaveBeenLastCalledWith({ id: "tool_gmail" }, expect.anything());
  expect(await item.findByRole("alert")).toBeTruthy();
});

test("a runner that holds Jobs back is stuck, offline or refused for its version, with Open the runner", async () => {
  const since = new Date("2026-12-03T02:10:00Z");
  fake.questions.stuck.mockResolvedValue({
    signIns: [],
    runners: [
      { id: "rnr_1", name: "Office-mac", since, jobs: 3, refused: false },
      { id: "rnr_2", name: "Lab box", since, jobs: 1, refused: true },
      { id: "rnr_3", name: "Ana's laptop", since, jobs: 0, refused: false },
    ],
    polls: [],
  });
  inboxWith([]);
  const section = within(await screen.findByRole("region", { name: "Stuck" }));
  const office = within(await section.findByRole("article", { name: "3 Jobs wait for the runner Office-mac." }));
  expect(office.getByText(/^It has been offline since /)).toBeTruthy();
  expect(office.getByRole("link", { name: "Open the runner" })).toBeTruthy();
  const lab = within(await section.findByRole("article", { name: "1 Job waits for the runner Lab box." }));
  expect(lab.getByText(/, it can't connect until it is updated\.$/)).toBeTruthy();
  // Only others' private conversations wait there: how many isn't said.
  expect(await section.findByRole("article", { name: "Work waits for the runner Ana's laptop." })).toBeTruthy();
  expect(screen.queryByText("Nothing waits for you")).toBeNull();
});

test("a poll that keeps failing is stuck, with when it last tried and Open the trigger", async () => {
  const at = new Date("2026-12-23T09:30:00Z");
  fake.questions.stuck.mockResolvedValue({
    signIns: [],
    runners: [],
    polls: [
      { id: "trg_1", name: "New orders", agentId: "agent_1", failed: true, at },
      { id: "trg_2", name: "Returns", agentId: "agent_1", failed: false, at },
    ],
  });
  inboxWith([]);
  const section = within(await screen.findByRole("region", { name: "Stuck" }));
  const orders = within(await section.findByRole("article", { name: "The last 3 polls of New orders failed." }));
  expect(orders.getByText(/^Last tried on /)).toBeTruthy();
  expect(orders.getByRole("link", { name: "Open the trigger" })).toBeTruthy();
  expect(await section.findByRole("article", { name: "The last 3 polls of Returns didn't go through." })).toBeTruthy();
});

test("an agent's inbox shows none of the reader's setups", async () => {
  search.actor = "agent_expert";
  inboxWith([setupOf("run_1", "Team inbox", [step("a1", "Turn on forwarding")])]);
  expect(await screen.findByText("Nothing waits for this agent")).toBeTruthy();
  expect(fake.questions.setups).not.toHaveBeenCalled();
  expect(fake.questions.stuck).not.toHaveBeenCalled();
});

/** This browser allowed notifications and holds a subscription (or none); the server lists two devices. */
function pushBrowser(subscribed: boolean, permission: NotificationPermission = "granted") {
  const subscription = {
    endpoint: "https://push.example.com/laptop",
    toJSON: () => ({ endpoint: "https://push.example.com/laptop", keys: { p256dh: "p", auth: "a" } }),
    unsubscribe: vi.fn(async () => true),
  };
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { permission, requestPermission: vi.fn(async () => "granted") });
  // Turn on subscribes: from then on, this browser has a subscription.
  const pushManager = { getSubscription: async () => (subscribed ? subscription : null), subscribe: async () => ((subscribed = true), subscription) };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => ({ pushManager }), register: async () => ({ pushManager }), ready: Promise.resolve() },
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
    localStorage.clear();
  });
  fake.questions.list.mockResolvedValue([]);
  fake.push.list.mockResolvedValue({
    publicKey: "AAAA",
    devices: [
      { id: "push_phone", label: "Chrome on Android", language: "en", createdAt: new Date("2026-12-12T09:00:00Z") },
      { id: "push_laptop", label: "Firefox on Linux", language: "en", createdAt: new Date("2026-12-01T09:00:00Z") },
    ],
  });
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  return subscription;
}

test("each device that gets notifications is listed, this browser marked; Remove takes another one off, Turn off this one", async () => {
  fake.push.refresh.mockResolvedValue({ id: "push_laptop" });
  const subscription = pushBrowser(true);
  const card = await screen.findByRole("region", { name: "Browser notifications" });
  expect(await within(card).findByText("Chrome on Android · since Dec 12, 2026")).toBeTruthy();
  expect(within(card).getByText("This browser")).toBeTruthy();
  await userEvent.click(within(card).getByRole("button", { name: "Remove Chrome on Android" }));
  expect(fake.push.remove).toHaveBeenCalledWith({ id: "push_phone" });
  await userEvent.click(within(card).getByRole("button", { name: "Turn off" }));
  expect(fake.push.unsubscribe).toHaveBeenCalledWith({ endpoint: "https://push.example.com/laptop" });
  expect(subscription.unsubscribe).toHaveBeenCalledOnce();
  expect(await within(card).findByRole("button", { name: "Turn on" })).toBeTruthy();
  // The open tab stops alerting by itself too (`NotificationsBell.tsx`).
  expect(localStorage.getItem("dispand-push-off")).toBe("1");
});

test("a browser removed from the list on another device drops its subscription and reads off, never adding itself back", async () => {
  fake.push.refresh.mockResolvedValue({ id: null });
  const subscription = pushBrowser(true);
  const card = await screen.findByRole("region", { name: "Browser notifications" });
  expect(await within(card).findByRole("button", { name: "Turn on" })).toBeTruthy();
  expect(subscription.unsubscribe).toHaveBeenCalledOnce();
  expect(fake.push.subscribe).not.toHaveBeenCalled();
  expect(localStorage.getItem("dispand-push-off")).toBe("1");
});

test("a Turn off the server didn't take leaves this browser on and says so", async () => {
  fake.push.refresh.mockResolvedValue({ id: "push_laptop" });
  fake.push.unsubscribe.mockRejectedValue(new Error("offline"));
  const subscription = pushBrowser(true);
  const card = await screen.findByRole("region", { name: "Browser notifications" });
  await userEvent.click(await within(card).findByRole("button", { name: "Turn off" }));
  expect((await within(card).findByRole("alert")).textContent).toBe("That didn't go through. Try again.");
  expect(subscription.unsubscribe).not.toHaveBeenCalled();
  expect(within(card).getByRole("button", { name: "Turn off" })).toBeTruthy();
});

test("Turn on in a browser turned off before: once the server takes it, it is on, offers Turn off, and the open tab stays quiet", async () => {
  localStorage.setItem("dispand-push-off", "1");
  fake.push.subscribe.mockResolvedValue({ id: "push_laptop" });
  pushBrowser(false, "default");
  const card = await screen.findByRole("region", { name: "Browser notifications" });
  await userEvent.click(await within(card).findByRole("button", { name: "Turn on" }));
  expect(await within(card).findByRole("button", { name: "Turn off" })).toBeTruthy();
  expect(fake.push.subscribe).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "https://push.example.com/laptop" }));
  expect(localStorage.getItem("dispand-push-off")).toBeNull();
  expect(within(card).queryByRole("alert")).toBeNull();
});

test("a Turn on the server gives to another person's browser stays off and says so", async () => {
  localStorage.setItem("dispand-push-off", "1");
  fake.push.subscribe.mockResolvedValue({ id: null });
  pushBrowser(false, "default");
  const card = await screen.findByRole("region", { name: "Browser notifications" });
  await userEvent.click(await within(card).findByRole("button", { name: "Turn on" }));
  expect((await within(card).findByRole("alert")).textContent).toBe("Notifications could not be turned on in this browser. Try again.");
  expect(within(card).queryByRole("button", { name: "Turn off" })).toBeNull();
  expect(localStorage.getItem("dispand-push-off")).toBe("1");
});

test.each([true, false])(
  "Safari on an iPhone outside the Home Screen app says how to get notifications there, unless it needs HTTPS first (secure: %s)",
  async (secure) => {
    Object.defineProperty(navigator, "standalone", { configurable: true, value: false });
    onTestFinished(() => void delete (navigator as { standalone?: unknown }).standalone);
    vi.stubGlobal("isSecureContext", secure);
    onTestFinished(() => void vi.unstubAllGlobals());
    fake.questions.list.mockResolvedValue([]);
    fake.push.list.mockResolvedValue({ publicKey: "AAAA", devices: [] });
    const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
    render(
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(secure ? /^On iPhone or iPad: tap Share, then Add to Home Screen/ : /need HTTPS/)).toBeTruthy();
    expect(screen.queryByText(secure ? /need HTTPS/ : /^On iPhone or iPad: tap Share/)).toBeNull();
  },
);

test("the first time something waits and no device gets notifications, the Inbox asks at its top whether this one should", async () => {
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { permission: "default", requestPermission: async () => "granted" });
  const subscription = { toJSON: () => ({ endpoint: "https://push.example.com/phone", keys: { p256dh: "p", auth: "a" } }) };
  const pushManager = { getSubscription: async () => null, subscribe: async () => subscription };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => ({ pushManager }), register: async () => ({ pushManager }), ready: Promise.resolve() },
  });
  fake.push.subscribe.mockResolvedValue({ id: "push_phone" });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
    localStorage.clear();
  });
  fake.questions.list.mockResolvedValue([approval("pending", [table])]);
  fake.push.list.mockResolvedValue({ publicKey: "AAAA", devices: [] });
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  const prompt = await screen.findByRole("group", { name: "Notifications on this device" });
  await userEvent.click(within(prompt).getByRole("button", { name: "Turn on" }));
  // The section at the bottom follows: on, with Turn off.
  const card = screen.getByRole("region", { name: "Browser notifications" });
  expect(await within(card).findByRole("button", { name: "Turn off" })).toBeTruthy();
});
