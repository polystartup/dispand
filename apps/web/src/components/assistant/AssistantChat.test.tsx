// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { ChatSessionsProvider, useChatSessions } from "../../lib/chat-sessions.tsx";
import { runAfterTarget } from "../../lib/chat-sessions-context.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RunSnapshot } from "../../lib/run-state.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake, idleStream: idle } = await import("../../test/fake-api.ts");
const { agentRow, attachment, chatDef, cliHarness, cloudHarness, runRow, triggerRow } = await import("../../test/fixtures.ts");
const navigate = vi.fn();
// The harness form reads the tab's workspace (`lib/workspace.tsx`), whose search middleware is made as it loads.
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: unknown }) => children,
  Navigate: ({ to, params, search }: { to: string; params?: { runId: string }; search?: Record<string, string> }) =>
    `to ${to.replace("$runId", params?.runId ?? "")}${search ? `?${new URLSearchParams(search).toString()}` : ""}`,
  retainSearchParams: () => () => ({}),
  useNavigate: () => navigate,
}));
const { AssistantChat } = await import("./AssistantChat.tsx");
const { createI18n } = await import("../../lib/i18n.ts");
const { I18nextProvider } = await import("react-i18next");
const { localTimezone } = await import("../../lib/timezone.ts");
const { WorkspaceScope } = await import("../../lib/workspace.tsx");
const { ORPCError } = await import("@orpc/client");

beforeEach(() => {
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_a", name: "Stem", harnessId: "h1" })]);
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "h1", name: "Cloud", model: "gpt" })]);
  fake.harnesses.models.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

/** The route's part: the open conversation lives in the URL's `run`, here a state. */
function Url({ initial, seen }: { initial?: string; seen: (run: string | undefined) => void }) {
  const [run, setRun] = useState(initial);
  const [target, setTarget] = useState<{ agent?: string; trigger?: string }>({});
  return (
    <AssistantChat
      {...target}
      onTarget={(agent, trigger) => {
        setTarget({ agent, trigger });
        setRun(runAfterTarget);
      }}
      run={run}
      onOpen={(next) => {
        seen(next);
        setRun(next);
      }}
    />
  );
}

/** The page as a person with `role` in the tab's workspace opens it (none: no workspace read yet). */
function mount(initial?: string, role?: "owner" | "member") {
  const opened: (string | undefined)[] = [];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (
    <QueryClientProvider client={queryClient}>
      <ChatSessionsProvider>
        <Url initial={initial} seen={(run) => opened.push(run)} />
      </ChatSessionsProvider>
    </QueryClientProvider>
  );
  render(
    role ? (
      <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role, permissions: permissionsAt(role) }]} w="w">
        {page}
      </WorkspaceScope>
    ) : (
      page
    ),
  );
  return { user: userEvent.setup(), opened, queryClient };
}

const at = new Date(0);
const chatGraph = chatDef("trigger_chat", "agent_a");
const job = (id: string, title: string | null, createdAt: Date) =>
  runRow({ id, agentId: "agent_a", triggerId: "trigger_chat", status: "running", createdAt, title });

/** A conversation as its run stream tells it: the owner's message, then the answer. */
function conversation(runId: string, said: string, answered: string): RunSnapshot {
  const message = (role: "user" | "assistant", text: string, n: number) => ({ id: `${runId}_${n}`, runId, stepRunId: `${runId}_s`, role, text, createdAt: at });
  return {
    run: {
      id: runId,
      source: "agent",
      workflowId: null,
      agentId: "agent_a",
      deletedAgentName: null,
      triggerId: "trigger_chat",
      version: 1,
      status: "running",
      trigger: { type: "manual" },
      error: null,
      createdAt: at,
      finishedAt: null,
    },
    steps: [
      {
        id: `${runId}_s`,
        runId,
        nodeId: "trigger_chat",
        iteration: 0,
        status: "running",
        turnStatus: "unknown",
        turnId: null,
        interruptible: false,
        outputs: null,
        error: null,
        startedAt: at,
        finishedAt: null,
        queuedAt: null,
        interactive: true,
        prompt: null,
      },
    ],
    messages: [message("user", said, 1), message("assistant", answered, 2)],
    questions: [],
    queue: [],
  };
}

/** Streams each run's conversation, then stays open until aborted. */
function streams(byRun: Record<string, RunSnapshot>) {
  return async ({ runId }: { runId: string }, { signal }: { signal?: AbortSignal } = {}) =>
    (async function* () {
      yield { type: "snapshot" as const, ...byRun[runId]! };
      await new Promise((resolve) => signal!.addEventListener("abort", resolve));
    })();
}

test("Stem's chat starts a Job of its chat trigger with the first message", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.start.mockResolvedValue({ runId: "run_1" });
  fake.jobs.def.mockResolvedValue(chatGraph);
  fake.runs.sendChat.mockResolvedValue({});
  fake.runs.stream.mockImplementation(idle);
  const { user, opened } = mount();
  await user.type(await screen.findByLabelText("Message"), "Which agents touch Matters?{Enter}");
  // The empty thread opens the day-one conversation.
  expect(screen.getByText("Describe your business or use case and how you'd like to automate it.")).toBeTruthy();
  await waitFor(() => expect(fake.runs.sendChat.mock.calls[0]![0]).toEqual({ runId: "run_1", text: "Which agents touch Matters?" }));
  expect(fake.jobs.start.mock.calls[0]![0]).toEqual({ triggerId: "trigger_chat", timezone: localTimezone() });
  // Only Stem's chat Jobs are followed.
  expect(fake.runs.list.mock.calls[0]![0]).toEqual({ triggerId: "trigger_chat", kind: "chat", mine: true });
  // The URL takes the conversation it started.
  expect(opened).toEqual(["run_1"]);
});

test("choosing an agent switches the conversation, defaults and start trigger together", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.agents.list.mockResolvedValue([
    agentRow({ id: "agent_a", name: "Stem", harnessId: "h1" }),
    agentRow({ id: "clerk", name: "Clerk", model: "clerk-model", harnessId: "h1" }),
  ]);
  const clerks = [
    triggerRow({ id: "off", enabled: false, config: { kind: "manual", placement: "chat" } }),
    triggerRow({ id: "button", config: { kind: "manual", placement: "button" } }),
    triggerRow({ id: "cases", name: "Cases", config: { kind: "manual", placement: "chat" } }),
    triggerRow({ id: "bills", name: "Bills", config: { kind: "manual", placement: "chat" } }),
  ];
  const stems = [triggerRow({ id: "trigger_chat", name: "Chat", config: { kind: "manual", placement: "chat" } })];
  fake.triggers.list.mockImplementation(async ({ agentId }) => (agentId === "clerk" ? clerks : stems));
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.start.mockResolvedValue({ runId: "clerk-run" });
  fake.jobs.def.mockResolvedValue(chatDef("bills", "clerk"));
  fake.runs.sendChat.mockResolvedValue({});
  fake.runs.stream.mockImplementation(async () => (async function* () {})());
  const { user } = mount();
  await user.type(await screen.findByLabelText("Message"), "Stem draft");
  await user.click(screen.getByRole("button", { name: /Stem settings/ }));
  await user.click(await screen.findByRole("button", { name: "Clerk" }));
  await user.selectOptions(await screen.findByLabelText("Chat trigger"), "bills");
  expect(
    within(screen.getByLabelText("Chat trigger"))
      .getAllByRole<HTMLOptionElement>("option")
      .map((option) => option.value),
  ).toEqual(["cases", "bills"]);
  expect(await screen.findByRole("region", { name: "Clerk" })).toBeTruthy();
  expect(await screen.findByRole("button", { name: /Clerk · clerk-model/ })).toBeTruthy();
  const input = screen.getByLabelText<HTMLTextAreaElement>("Message");
  expect(input.value).toBe("");
  await user.type(input, "Where is my bill?{Enter}");
  await waitFor(() => expect(fake.jobs.start.mock.calls[0]?.[0]).toEqual({ triggerId: "bills", timezone: localTimezone() }));
  await user.click(await screen.findByRole("button", { name: /Clerk settings/ }));
  await user.click(await screen.findByRole("button", { name: "Stem" }));
  await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("Stem draft"));
});

test("a new conversation stays new when its agent or chat trigger changes; the target's latest one stays closed", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_a", name: "Stem", harnessId: "h1" }), agentRow({ id: "clerk", name: "Clerk", harnessId: "h1" })]);
  const clerks = [
    triggerRow({ id: "cases", name: "Cases", config: { kind: "manual", placement: "chat" } }),
    triggerRow({ id: "bills", name: "Bills", config: { kind: "manual", placement: "chat" } }),
  ];
  const stems = [triggerRow({ id: "trigger_chat", name: "Chat", config: { kind: "manual", placement: "chat" } })];
  fake.triggers.list.mockImplementation(async ({ agentId }) => (agentId === "clerk" ? clerks : stems));
  // The Clerk's latest conversation, on each of its triggers.
  const clerkJob = (id: string, triggerId: string) => runRow({ id, agentId: "clerk", triggerId, status: "running", createdAt: new Date(3000), title: id });
  fake.runs.list.mockResolvedValue([clerkJob("cases_run", "cases"), clerkJob("bills_run", "bills")]);
  fake.jobs.def.mockImplementation(async () => chatDef("cases", "clerk"));
  fake.runs.stream.mockImplementation(
    streams({ cases_run: conversation("cases_run", "a", "Shared cases answer."), bills_run: conversation("bills_run", "b", "Shared bills answer.") }),
  );
  const { user, opened } = mount("new");
  await user.click(await screen.findByRole("button", { name: /Stem settings/ }));
  await user.click(await screen.findByRole("button", { name: "Clerk" }));
  expect(await screen.findByRole("region", { name: "Clerk" })).toBeTruthy();
  await user.selectOptions(await screen.findByLabelText("Chat trigger"), "bills");
  expect(await screen.findByRole("region", { name: "Clerk" })).toBeTruthy();
  expect(screen.queryByText("Shared cases answer.")).toBeNull();
  expect(screen.queryByText("Shared bills answer.")).toBeNull();
  expect(opened).not.toContain("cases_run");
  expect(opened).not.toContain("bills_run");
});

test("back on an agent from a new conversation, the next message starts a new one, not the chat this tab started earlier", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_a", name: "Stem", harnessId: "h1" }), agentRow({ id: "clerk", name: "Clerk", harnessId: "h1" })]);
  const cases = triggerRow({ id: "cases", name: "Cases", config: { kind: "manual", placement: "chat" } });
  fake.triggers.list.mockImplementation(async ({ agentId }) =>
    agentId === "clerk" ? [cases] : [triggerRow({ id: "trigger_chat", name: "Chat", config: { kind: "manual", placement: "chat" } })],
  );
  const started = runRow({ id: "clerk_run", agentId: "clerk", triggerId: "cases", status: "running", createdAt: new Date(3000), title: "First" });
  fake.runs.list.mockImplementation(async ({ triggerId }) => (triggerId === "cases" && fake.jobs.start.mock.calls.length ? [started] : []));
  fake.jobs.start.mockResolvedValueOnce({ runId: "clerk_run" }).mockResolvedValue({ runId: "clerk_run_2" });
  fake.jobs.def.mockImplementation(async () => chatDef("cases", "clerk"));
  fake.runs.sendChat.mockResolvedValue({});
  fake.runs.stream.mockImplementation(async () => (async function* () {})());
  const { user } = mount("new");
  const pick = async (name: string) => {
    await user.click(await screen.findByRole("button", { name: /settings/ }));
    await user.click(await screen.findByRole("button", { name }));
    expect(await screen.findByRole("region", { name })).toBeTruthy();
  };
  await pick("Clerk");
  await user.type(await screen.findByLabelText("Message"), "First{Enter}");
  await waitFor(() => expect(fake.jobs.start).toHaveBeenCalledTimes(1));
  await pick("Stem");
  await user.click(screen.getByRole("button", { name: "New conversation" }));
  await pick("Clerk");
  expect(await screen.findByText("Private")).toBeTruthy();
  await user.type(await screen.findByLabelText("Message"), "Second{Enter}");
  await waitFor(() => expect(fake.jobs.start).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(fake.runs.sendChat.mock.calls.map((c) => c[0].runId)).toEqual(["clerk_run", "clerk_run_2"]));
});

test("an agent without a chat trigger is talked to straight away, in the chat the server opens for it", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.agents.list.mockResolvedValue([
    agentRow({ id: "agent_a", name: "Stem", harnessId: "h1" }),
    agentRow({ id: "writer", name: "Spec Writer", harnessId: "h1" }),
  ]);
  const made = triggerRow({ id: "made", name: "Chat", config: { kind: "manual", placement: "chat" } });
  fake.triggers.list
    .mockResolvedValueOnce([triggerRow({ id: "off", enabled: false, config: { kind: "manual", placement: "chat" } })])
    .mockResolvedValue([made]);
  fake.agents.chat.mockResolvedValue({ triggerId: "made" });
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.start.mockResolvedValue({ runId: "writer-run" });
  fake.jobs.def.mockResolvedValue(chatDef("made", "writer"));
  fake.runs.sendChat.mockResolvedValue({});
  fake.runs.stream.mockImplementation(async () => (async function* () {})());
  const { user } = mount();
  await user.click(await screen.findByRole("button", { name: /Stem settings/ }));
  await user.click(await screen.findByRole("button", { name: "Spec Writer" }));
  expect(await screen.findByRole("region", { name: "Spec Writer" })).toBeTruthy();
  expect(await screen.findByText("Private")).toBeTruthy();
  expect(fake.agents.chat.mock.calls.map((c) => c[0])).toEqual([{ agentId: "writer" }]);
  await user.type(screen.getByLabelText("Message"), "Draft the spec{Enter}");
  await waitFor(() => expect(fake.jobs.start.mock.calls[0]?.[0]).toEqual({ triggerId: "made", timezone: localTimezone() }));
});

test("Stem without a chat gets one when its page opens, never the first run", async () => {
  fake.agents.assistant.mockResolvedValueOnce({ agentId: "agent_a", triggerId: null }).mockResolvedValue({ agentId: "agent_a", triggerId: "made" });
  fake.agents.chat.mockResolvedValue({ triggerId: "made" });
  fake.runs.list.mockResolvedValue([]);
  mount();
  expect(await screen.findByRole("region", { name: "Stem" })).toBeTruthy();
  expect(fake.agents.chat.mock.calls.map((c) => c[0])).toEqual([{ agentId: "agent_a" }]);
  expect(fake.runs.list.mock.calls[0]![0]).toEqual({ triggerId: "made", kind: "chat", mine: true });
  expect(fake.agents.ensureAssistant).not.toHaveBeenCalled();
});

test("Stem's chat that can't be made says so once, without asking again", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: null });
  fake.agents.chat.mockRejectedValue(new Error("network"));
  mount();
  expect(await screen.findByText("Could not load Stem.")).toBeTruthy();
  expect(fake.agents.chat).toHaveBeenCalledTimes(1);
});

test("an agent's chat that can't be made says so under the agent's name, its plugin's first", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.agents.list.mockResolvedValue([
    agentRow({ id: "agent_a", name: "Stem", harnessId: "h1" }),
    agentRow({ id: "writer", name: "Writer", harnessId: "h1", plugin: { id: "plugin_1", name: "specs" } }),
  ]);
  fake.triggers.list.mockResolvedValue([]);
  fake.agents.chat.mockRejectedValue(new Error("network"));
  fake.runs.list.mockResolvedValue([]);
  const { user } = mount();
  await user.click(await screen.findByRole("button", { name: /Stem settings/ }));
  await user.click(await screen.findByRole("button", { name: /Writer/ }));
  expect(await screen.findByText("Could not load specs/Writer.")).toBeTruthy();
  expect(fake.agents.chat).toHaveBeenCalledTimes(1);
});

/** What `runs.access` tells of the conversation `runId`. */
const access = (runId: string, conversation: { shared: boolean; mine: boolean }) => ({
  workspaceId: "w_1",
  managersOnly: false,
  canManage: conversation.mine,
  canStop: conversation.mine,
  canContinueWait: conversation.mine,
  takesContext: false,
  canAddContext: false,
  onSubscription: false,
  unreadContext: [],
  startedBy: conversation.mine ? null : "Ada",
  acknowledged: null,
  canAcknowledge: false,
  rerun: { of: null, by: null, can: false },
  conversation: { id: runId, workspaceId: "w_1", version: 1, person: "Ada", ...conversation },
});

/** The conversation `runId` as its list tells it: Ada's, with the Clerk. */
const listed = (id: string, over: object = {}) => ({
  id,
  scope: "workspace" as const,
  state: "working" as const,
  title: "Late supplier",
  agentName: "Clerk",
  agentId: "clerk",
  triggerId: "mail",
  activityAt: at,
  shared: true,
  startedBy: "Ada",
  canContinue: false,
  client: null,
  ...over,
});

test("a colleague opens a shared conversation on the chat page: everything in it, its person's name, and a closed message field that says why", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: null });
  fake.agents.list.mockResolvedValue([
    agentRow({ id: "agent_a", name: "Stem", harnessId: "h1" }),
    agentRow({ id: "clerk", name: "Clerk", model: "clerk-model", harnessId: "h1" }),
  ]);
  fake.runs.list.mockResolvedValue([job("run_mine", "Mine", at)]);
  fake.jobs.def.mockResolvedValue(chatGraph);
  // Whose it is comes after the rest: until then, no field to write in, and Stem is made no chat.
  let tell = () => {};
  const asked = new Promise<void>((resolve) => (tell = resolve));
  fake.runs.access.mockImplementation(async () => {
    await asked;
    return access("run_theirs", { shared: true, mine: false });
  });
  fake.runs.conversations.mockResolvedValue([listed("run_theirs")]);
  const theirs = conversation("run_theirs", "Write to the supplier", "Here is a reply.");
  theirs.messages.splice(1, 0, { ...theirs.messages[0]!, id: "run_theirs_more", text: "Today, please" });
  fake.runs.stream.mockImplementation(streams({ run_theirs: theirs }));
  const { user, queryClient } = mount("run_theirs");
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(fake.runs.conversations).toHaveBeenCalled();
  expect(screen.queryByLabelText("Message")).toBeNull();
  expect(navigate).not.toHaveBeenCalled();
  expect(fake.agents.chat).not.toHaveBeenCalled();
  tell();
  expect(await screen.findByText("Here is a reply.")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Late supplier" })).toBeTruthy();
  expect(document.title).toBe("Late supplier · Dispand");
  expect(screen.getByText("Shared by Ada").tagName).toBe("SPAN");
  // Once above a group of messages.
  expect(screen.getAllByText("Ada")).toHaveLength(1);
  const field = screen.getByLabelText<HTMLTextAreaElement>("Message");
  expect(field.disabled).toBe(true);
  expect(document.getElementById(field.getAttribute("aria-describedby")!)!.textContent).toBe("Only Ada can send messages in this conversation.");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Attach a file" }).disabled).toBe(true);
  expect(screen.getByText(/Clerk · clerk-model/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Clerk settings|Stop|Choose who can read/ })).toBeNull();
  // Nothing of it is the reader's to ask for, or to say they saw.
  expect(fake.runs.agentUpdated).not.toHaveBeenCalled();
  expect(fake.runs.moved).not.toHaveBeenCalled();
  // A new one is theirs, with the same agent.
  await user.click(screen.getByRole("button", { name: "New conversation" }));
  expect(navigate).toHaveBeenCalledWith({ to: "/assistant", search: { run: "new", agent: "clerk" } });

  // Ada stops sharing: all of it leaves the page, and what the page kept.
  fake.runs.access.mockRejectedValue(new ORPCError("NOT_FOUND"));
  fake.runs.conversations.mockResolvedValue([]);
  await queryClient.invalidateQueries();
  const gone = await screen.findByText(/^This conversation isn't available/);
  expect(document.activeElement).toBe(gone);
  expect(screen.getByRole("heading").textContent).toBe("Conversation");
  expect(document.title).toBe("Conversation · Dispand");
  for (const left of [/Late supplier/, /Here is a reply/, /Write to the supplier/, /Ada/, /Clerk/]) expect(document.body.textContent).not.toMatch(left);
  await waitFor(() =>
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .findAll()
          .map((query) => query.state.data ?? null),
      ),
    ).not.toMatch(/Late supplier|Here is a reply/),
  );
  await user.click(screen.getByRole("button", { name: "New conversation" }));
  expect(navigate).toHaveBeenLastCalledWith({ to: "/assistant", search: { run: "new" } });
  // Only read, it makes Stem no chat.
  expect(fake.agents.chat).not.toHaveBeenCalled();
});

test("a conversation never shared, deleted or never there reads the same", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([]);
  fake.runs.access.mockRejectedValue(new ORPCError("NOT_FOUND"));
  fake.runs.stream.mockRejectedValue(new ORPCError("NOT_FOUND"));
  fake.runs.conversations.mockResolvedValue([]);
  mount("run_none");
  expect(await screen.findByText(/^This conversation isn't available/)).toBeTruthy();
  expect(screen.queryByLabelText("Message")).toBeNull();
});

test("a link that names a conversation by its run alone finds its agent; a consulted agent's Job opens its own page; another workspace's opens there", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([]);
  fake.runs.stream.mockImplementation(idle);
  fake.runs.access.mockResolvedValue(access("run_mine", { shared: false, mine: true }));
  fake.runs.conversations.mockResolvedValue([listed("run_mine", { canContinue: true })]);
  mount("run_mine");
  expect(await screen.findByText("to /assistant?run=run_mine&trigger=mail&agent=clerk")).toBeTruthy();
  cleanup();

  fake.runs.access.mockResolvedValue(access("run_theirs", { shared: true, mine: false }));
  fake.runs.conversations.mockResolvedValue([]);
  mount("run_consulted");
  expect(await screen.findByText("to /settings/workflows/runs/run_consulted")).toBeTruthy();
  cleanup();

  mount("run_theirs", "member");
  expect(await screen.findByText("to /assistant?run=run_theirs&w=w_1")).toBeTruthy();
});

test("the reader's own conversation that can't go on opens to read, and says why", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.def.mockResolvedValue(chatGraph);
  fake.runs.access.mockResolvedValue(access("run_old", { shared: false, mine: true }));
  fake.runs.conversations.mockResolvedValue([listed("run_old", { agentId: null, agentName: "Clerk (Deleted)" })]);
  const old = conversation("run_old", "Sort the mail", "Sorted.");
  old.run = { ...old.run, agentId: null, deletedAgentName: "Clerk (Deleted)" };
  fake.runs.stream.mockImplementation(streams({ run_old: old }));
  mount("run_old");
  expect(await screen.findByText("Sorted.")).toBeTruthy();
  const field = screen.getByLabelText<HTMLTextAreaElement>("Message");
  expect(field.disabled).toBe(true);
  expect(document.getElementById(field.getAttribute("aria-describedby")!)!.textContent).toMatch(/Clerk/);
  // Theirs: no name above their messages, and still theirs to share.
  expect(screen.queryByText("Ada")).toBeNull();
  expect(screen.getByRole("button", { name: /Choose who can read this conversation/ })).toBeTruthy();
});

test("while it is shared, the message field says who reads what is sent; private, it says nothing", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([job("run_1", "Invoices", at)]);
  fake.jobs.def.mockResolvedValue(chatGraph);
  fake.runs.stream.mockImplementation(streams({ run_1: conversation("run_1", "Hi", "Hello") }));
  fake.runs.access.mockResolvedValue(access("run_1", { shared: false, mine: true }));
  const { queryClient } = mount("run_1");
  expect(await screen.findByRole("button", { name: "Private. Choose who can read this conversation" })).toBeTruthy();
  expect(screen.getByLabelText("Message").getAttribute("placeholder")).toBe("Message");
  fake.runs.access.mockResolvedValue(access("run_1", { shared: true, mine: true }));
  await queryClient.invalidateQueries();
  await waitFor(() => expect(screen.getByLabelText("Message").getAttribute("placeholder")).toBe("Message · everyone in the workspace can read it"));
  expect(screen.getByRole("button", { name: "Shared with the workspace. Choose who can read this conversation" })).toBeTruthy();
});

test("Stem's composer takes files: an image pasted before the first message goes with it", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.start.mockResolvedValue({ runId: "run_1" });
  fake.jobs.def.mockResolvedValue(chatGraph);
  fake.files.hold.mockResolvedValue(attachment({ id: "att_9", name: "screen.png", mime: "image/png", size: 3, image: true }));
  fake.runs.sendChat.mockResolvedValue({});
  fake.runs.stream.mockImplementation(idle);
  const { user } = mount();
  expect(await screen.findByRole("button", { name: "Attach a file" })).toBeTruthy();
  const input = await screen.findByLabelText("Message");
  // jsdom has no DataTransfer: the paste carries the clipboard's files as the browser gives them.
  fireEvent.paste(input, { clipboardData: { files: [new File(["png"], "screen.png", { type: "image/png" })], getData: () => "" } });
  expect(await screen.findByText("screen.png")).toBeTruthy();
  await user.type(input, "What's wrong here?{Enter}");
  await waitFor(() => expect(fake.runs.sendChat.mock.calls[0]![0]).toEqual({ runId: "run_1", text: "What's wrong here?", attachmentIds: ["att_9"] }));
});

test("applying a choice to an existing chat persists only on that run; a new conversation uses the agent defaults", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([job("run_saved", "Past conversation", at)]);
  fake.jobs.def.mockResolvedValue(chatGraph);
  fake.harnesses.models.mockResolvedValue([{ id: "precise", label: "Precise model" }]);
  const history = conversation("run_saved", "Continue", "Ready.");
  history.steps[0]!.turnStatus = "idle";
  history.steps[0]!.chatSelection = { harnessId: "h1", model: "previous", effort: "medium" };
  fake.runs.stream.mockImplementation(streams({ run_saved: history }));
  fake.runs.get.mockResolvedValue(history);
  fake.runs.setChatSelection.mockImplementation(async ({ chatSelection }) => {
    history.steps[0]!.chatSelection = chatSelection;
  });
  const { user } = mount("run_saved");
  await user.click(await screen.findByRole("button", { name: /Stem · previous/ }));
  await user.click(await screen.findByRole("button", { name: "Precise model" }));
  await waitFor(() =>
    expect(fake.runs.setChatSelection.mock.calls[0]?.[0]).toEqual({
      runId: "run_saved",
      chatSelection: { harnessId: "h1", model: "precise", effort: "medium" },
    }),
  );
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "New conversation" }));
  expect(await screen.findByRole("button", { name: /Stem · gpt/ })).toBeTruthy();
  expect(fake.agents.update).not.toHaveBeenCalled();
});

test("with nothing in the URL the latest conversation is open, and a new one starts empty", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([job("run_new", "Which agents touch Matters?", new Date(2000)), job("run_old", "Set up my practice", new Date(1000))]);
  fake.jobs.def.mockResolvedValue(chatGraph);
  fake.runs.stream.mockImplementation(
    streams({
      run_new: conversation("run_new", "Which agents touch Matters?", "The Clerk does."),
      run_old: conversation("run_old", "Set up my practice", "Here is a plan."),
    }),
  );
  const { user, opened } = mount();
  expect(await screen.findByText("The Clerk does.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "New conversation" }));
  expect(await screen.findByText("Describe your business or use case and how you'd like to automate it.")).toBeTruthy();
  expect(screen.queryByText("The Clerk does.")).toBeNull();
  expect(opened).toEqual(["new"]);
});

test("the conversation the URL names opens on load", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([
    job("run_new", "Which agents touch Matters?", new Date(2000)),
    job("run_old", "Set up my practice", new Date(1000)),
    job("run_none", null, new Date(500)),
  ]);
  fake.jobs.def.mockResolvedValue(chatGraph);
  fake.runs.stream.mockImplementation(
    streams({
      run_new: conversation("run_new", "a", "The Clerk does."),
      run_old: conversation("run_old", "b", "Here is a plan."),
      run_none: conversation("run_none", "c", "Hello."),
    }),
  );
  mount("run_old");
  expect(await screen.findByText("Here is a plan.")).toBeTruthy();
  expect(screen.queryByText("The Clerk does.")).toBeNull();
});

const made = { agentId: "agent_a", triggerId: "trigger_chat" };

test("first run: the page misses one key, and a pasted Anthropic key connects it with no harness to pick", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  // Someone's own Private key isn't one Stem runs on: still the first run.
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "harness_mine", access: "private", mine: true })]);
  fake.harnesses.detect.mockResolvedValue({ models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }], model: "claude-opus-5-5" });
  fake.harnesses.create.mockResolvedValue(cloudHarness({ id: "harness_new", name: "Anthropic (API)", kind: "anthropic" }));
  fake.agents.ensureAssistant.mockResolvedValue(made);
  const { user, queryClient } = mount(undefined, "owner");
  expect(await screen.findByText("One API key and we can start chatting.")).toBeTruthy();
  expect(document.querySelector('.stem-mark svg[data-stem="static"]')).toBeTruthy();
  expect(screen.getByText(/Your provider charges for usage\./)).toBeTruthy();
  await user.type(screen.getByLabelText("API key"), "sk-ant-api03-secret");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  // Saved with the values the form's next step starts from, which isn't shown; the budget is left as it is.
  await waitFor(() => expect(fake.agents.ensureAssistant).toHaveBeenCalled());
  expect(fake.harnesses.create.mock.calls[0]![0]).toEqual({
    type: "cloud",
    name: "Anthropic (API)",
    kind: "anthropic",
    apiKey: "sk-ant-api03-secret",
    model: "claude-opus-5-5",
    systemPrompt: "",
  });
  expect(fake.agents.ensureAssistant.mock.calls[0]![0]).toEqual({ harnessId: "harness_new" });
  expect(fake.spending.setBudget).not.toHaveBeenCalled();
  expect(screen.queryByRole("combobox", { name: "Harness" })).toBeNull();
  // When the chat opens, the mark comes to life and the first message is ready to be typed.
  fake.runs.list.mockResolvedValue([]);
  fake.agents.assistant.mockResolvedValue(made);
  await queryClient.invalidateQueries();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Message")));
  expect(document.querySelector(".stem-mark")!.getAttribute("data-state")).toBe("unfurl");
  expect(document.querySelector('.stem-mark svg[data-stem="idle"]')).toBeTruthy();
});

test("first run: the OpenAI-compatible address leads to Connect without a key", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([]);
  fake.harnesses.detect.mockResolvedValue({ models: [{ id: "local", label: "Local" }], model: "local" });
  fake.harnesses.create.mockResolvedValue(cloudHarness({ id: "harness_new" }));
  fake.agents.ensureAssistant.mockResolvedValue(made);
  const { user } = mount(undefined, "owner");
  await user.click(await screen.findByLabelText("Provider"));
  await user.click(await screen.findByRole("option", { name: "OpenAI-compatible" }));
  expect(screen.getByText("Enter your server’s base URL. Add a key if it requires one.")).toBeTruthy();
  expect(screen.queryByText("One API key and we can start chatting.")).toBeNull();
  expect(screen.getByLabelText<HTMLInputElement>("API key (optional)").value).toBe("");
  const connect = screen.getByRole<HTMLButtonElement>("button", { name: "Connect" });
  expect(connect.disabled).toBe(true);
  const baseUrl = "https://llm.example.com/v1";
  await user.type(screen.getByLabelText("Base URL"), baseUrl);
  await user.tab();
  expect(document.activeElement).toBe(connect);
  await user.keyboard("{Enter}");
  await waitFor(() => expect(fake.agents.ensureAssistant).toHaveBeenCalled());
  expect(fake.harnesses.detect.mock.calls[0]![0]).toEqual({ kind: "openai-compatible", baseUrl });
  expect(fake.harnesses.create.mock.calls[0]![0]).not.toHaveProperty("apiKey");
});

test("first run: the chat taking the page over leaves the focus where the person put it", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "harness_a" })]);
  fake.agents.ensureAssistant.mockResolvedValue(made);
  const { queryClient } = mount(undefined, "owner");
  await waitFor(() => expect(fake.agents.ensureAssistant).toHaveBeenCalled());
  // A menu the person opened while Stem started.
  const menu = document.body.appendChild(document.createElement("button"));
  menu.focus();
  fake.runs.list.mockResolvedValue([]);
  fake.agents.assistant.mockResolvedValue(made);
  await queryClient.invalidateQueries();
  expect(await screen.findByLabelText("Message")).toBeTruthy();
  expect(document.activeElement).toBe(menu);
  menu.remove();
});

test("first run: a refused key stays in its field with the provider's words, and nothing is saved", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([]);
  fake.harnesses.detect.mockRejectedValue(
    new ORPCError("BAD_REQUEST", { message: "The provider refused the key.", data: { key: "harness.models.keyRefused" } }),
  );
  const { user } = mount(undefined, "owner");
  await user.type(await screen.findByLabelText("API key"), "sk-ant-api03-typo");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Anthropic refused this key. Check that you copied all of it, or create a new one.");
  expect(screen.getByLabelText<HTMLInputElement>("API key").value).toBe("sk-ant-api03-typo");
  expect(fake.harnesses.create).not.toHaveBeenCalled();
});

test("first run: each refusal reads in the page's words, and a save the server refuses says why", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([]);
  const refused = (key: string) => new ORPCError("BAD_REQUEST", { message: "Refused.", data: { key, values: { host: "api.anthropic.com" } } });
  fake.harnesses.detect
    .mockRejectedValueOnce(refused("harness.models.keyNoAccess"))
    .mockRejectedValueOnce(refused("harness.models.unreachable"))
    .mockRejectedValueOnce(new Error("down"))
    .mockResolvedValue({ models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }], model: "claude-opus-5-5" });
  fake.harnesses.create.mockRejectedValue(new ORPCError("BAD_REQUEST", { message: "This name is taken." }));
  const { user } = mount(undefined, "owner");
  await user.type(await screen.findByLabelText("API key"), "sk-ant-api03-secret");
  const connectSays = async (text: string) => {
    await user.click(await screen.findByRole("button", { name: "Connect" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(text));
  };
  await connectSays("The key works, but Anthropic refuses its calls. Check the account's billing or the key's permissions.");
  await connectSays("Could not reach Anthropic. Try again in a moment.");
  // Any other failure: the key step's own words.
  await connectSays("We couldn’t reach the provider.");
  await connectSays("This name is taken.");
  expect(fake.agents.ensureAssistant).not.toHaveBeenCalled();
});

test.each([
  ["Anthropic", "sk-ant-api03-secret", "api.anthropic.com"],
  ["OpenAI", "sk-proj-secret", "api.openai.com"],
])("first run: %s answering with an error says to try again, not what its server said", async (provider, apiKey, host) => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([]);
  const { user } = mount(undefined, "owner");
  await user.type(await screen.findByLabelText("API key"), apiKey);
  if (provider === "OpenAI") {
    await user.click(await screen.findByRole("combobox", { name: "Provider" }));
    await user.click(await screen.findByRole("option", { name: "OpenAI" }));
  }
  for (const [key, message] of [
    ["answered", `${host} answered 529 instead of its list of models.`],
    ["notFound", `${host} answered 404: check the path of the base URL, often /v1.`],
    ["notList", `${host} didn't answer with a list of models: check the path of the base URL, often /v1.`],
  ] as const) {
    fake.harnesses.detect.mockRejectedValueOnce(
      new ORPCError("BAD_REQUEST", { message, data: { key: `harness.models.${key}`, values: { host, status: 529 } } }),
    );
    await user.click(await screen.findByRole("button", { name: "Connect" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(`Could not reach ${provider}. Try again in a moment.`));
  }
});

test("first run: a model server's own answer is shown as it is", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([]);
  const message = "llm.test answered 529 instead of its list of models.";
  fake.harnesses.detect.mockRejectedValue(
    new ORPCError("BAD_REQUEST", { message, data: { key: "harness.models.answered", values: { host: "llm.test", status: 529 } } }),
  );
  const { user } = mount(undefined, "owner");
  await user.click(await screen.findByRole("combobox", { name: "Provider" }));
  await user.click(await screen.findByRole("option", { name: "OpenAI-compatible" }));
  await user.type(screen.getByLabelText("Base URL"), "https://llm.test/v1");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect((await screen.findByRole("alert")).textContent).toBe(message);
});

test("first run: a model server that can't be reached is named by its address, with no advice to wait", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([]);
  fake.harnesses.detect.mockRejectedValue(
    new ORPCError("BAD_REQUEST", {
      message: "Couldn't reach localhost:11434.",
      data: { key: "harness.models.unreachable", values: { host: "localhost:11434" } },
    }),
  );
  const { user } = mount(undefined, "owner");
  await user.click(await screen.findByRole("combobox", { name: "Provider" }));
  await user.click(await screen.findByRole("option", { name: "OpenAI-compatible" }));
  await user.type(screen.getByLabelText("Base URL"), "http://localhost:11434/v1");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Couldn't reach localhost:11434.");
});

test("first run: the models that fail to load can be asked for again, and the runner link opens the CLI harness sheet", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockRejectedValueOnce(new Error("down")).mockResolvedValue([]);
  fake.runners.list.mockResolvedValue([]);
  const { user } = mount(undefined, "owner");
  expect(await screen.findByText("Could not load this workspace's models.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await user.click(await screen.findByRole("button", { name: "Use Claude Code or Codex instead" }));
  const sheet = await screen.findByRole("dialog");
  expect(within(sheet).getByRole("heading", { name: "New CLI harness" })).toBeTruthy();
  // The page's own key field is gone while the sheet is open: one field per id.
  expect(screen.queryAllByLabelText("API key")).toHaveLength(0);
});

test("first run: a key checked while the tab moved to another workspace isn't saved there", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([]);
  const { setWorkspace } = await import("../../lib/api.ts");
  fake.harnesses.detect.mockImplementation(async () => {
    setWorkspace({ organizationId: "o", workspaceId: "elsewhere" });
    return { models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }], model: "claude-opus-5-5" };
  });
  const { user } = mount(undefined, "owner");
  await user.type(await screen.findByLabelText("API key"), "sk-ant-api03-secret");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(fake.harnesses.detect).toHaveBeenCalled());
  await screen.findByRole("button", { name: "Connect" });
  expect(fake.harnesses.create).not.toHaveBeenCalled();
});

test("first run: a key no default model is found for shows the Model field before Connect saves", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([]);
  fake.harnesses.detect.mockResolvedValue({ models: [{ id: "gpt-x", label: "GPT X" }], model: null });
  fake.harnesses.create.mockResolvedValue(cloudHarness({ id: "harness_new" }));
  fake.agents.ensureAssistant.mockResolvedValue(made);
  const { user } = mount(undefined, "owner");
  await user.type(await screen.findByLabelText("API key"), "sk-ant-api03-secret");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  const picker = await screen.findByRole("button", { name: /^Default model/ });
  picker.focus();
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Connect" }));
  await user.click(picker);
  await user.click(screen.getByRole("button", { name: "GPT X" }));
  await user.keyboard("{Escape}");
  expect(fake.harnesses.create).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(fake.agents.ensureAssistant).toHaveBeenCalledWith({ harnessId: "harness_new" }, expect.anything()));
  expect(fake.harnesses.create.mock.calls[0]![0]).toMatchObject({ model: "gpt-x" });
});

test("a person arriving once a harness exists gets Stem on the workspace's default, with no choice; a failed start offers to try again", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "harness_1", name: "Claude" })]);
  fake.agents.ensureAssistant.mockRejectedValueOnce(new Error("down")).mockResolvedValue(made);
  const { user } = mount(undefined, "member");
  expect(await screen.findByText("Your model is connected, but Stem didn't start.")).toBeTruthy();
  expect(fake.agents.ensureAssistant.mock.calls[0]![0]).toEqual({});
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(fake.agents.ensureAssistant).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("combobox", { name: "Harness" })).toBeNull();
  expect(screen.queryByLabelText("API key")).toBeNull();
});

test("first run: a member without a harness is told a manager connects it, with no form", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([]);
  mount(undefined, "member");
  expect(await screen.findByText("A workspace manager connects the AI model Stem uses.")).toBeTruthy();
  expect(screen.getByText(/^Ask a workspace manager to add one in Harnesses\./)).toBeTruthy();
  expect(screen.queryByLabelText("API key")).toBeNull();
  expect(fake.agents.ensureAssistant).not.toHaveBeenCalled();
});

test("full page expands and restores the chat without losing the draft", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([]);
  const { user } = mount();
  await user.type(await screen.findByLabelText("Message"), "Keep this draft");
  await user.click(screen.getByRole("button", { name: "Full page" }));
  expect(screen.getByRole("button", { name: "Exit full page" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("Keep this draft");
  await user.keyboard("{Escape}");
  expect(screen.getByRole("button", { name: "Full page" }).getAttribute("aria-pressed")).toBe("false");
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("Keep this draft");
});

test("the model picker passes search, harness and reasoning choices to just the first message's conversation", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([]);
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "h1", name: "Cloud" }), cliHarness({ id: "h2", name: "Workstation" })]);
  fake.harnesses.models.mockResolvedValue([
    { id: "fast", label: "Fast model", efforts: ["medium", "high"] },
    { id: "deep", label: "Deep model" },
  ]);
  fake.jobs.start.mockResolvedValue({ runId: "picked" });
  fake.jobs.def.mockResolvedValue(chatGraph);
  fake.runs.stream.mockImplementation(idle);
  fake.runs.sendChat.mockResolvedValue({});
  const { user } = mount();
  const box = await screen.findByLabelText("Message");
  await user.type(box, "Keep my draft");
  await user.click(screen.getByRole("button", { name: /Stem settings/ }));
  await user.click(await screen.findByRole("button", { name: /Workstation/ }));
  await user.click(screen.getByRole("button", { name: "Models" }));
  await user.type(screen.getByRole("textbox", { name: "Search models" }), "fast");
  await user.click(await screen.findByRole("button", { name: "Fast model" }));
  expect(screen.queryByRole("button", { name: "Deep model" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "High" }));
  await user.keyboard("{Escape}");
  if (screen.queryByRole("dialog")) await user.keyboard("{Escape}");
  expect((box as HTMLTextAreaElement).value).toBe("Keep my draft");
  await user.type(box, "{Enter}");
  await waitFor(() =>
    expect(fake.jobs.start.mock.calls[0]?.[0]).toMatchObject({ triggerId: "trigger_chat", chatSelection: { harnessId: "h2", model: "fast", effort: "high" } }),
  );
  expect(fake.agents.update).not.toHaveBeenCalled();
});

test("the chat names the built-in agent Stem, in French too", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([]);
  fake.harnesses.list.mockResolvedValue([]);
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ChatSessionsProvider>
          <AssistantChat run={undefined} onTarget={() => {}} onOpen={() => {}} />
        </ChatSessionsProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  );
  expect(await screen.findByRole("region", { name: "Stem" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /Réglages de Stem/ })).toBeTruthy();
});

test("first run is in French and names Stem", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([]);
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "owner", permissions: permissionsAt("owner") }]} w="w">
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <ChatSessionsProvider>
            <AssistantChat run={undefined} onTarget={() => {}} onOpen={() => {}} />
          </ChatSessionsProvider>
        </QueryClientProvider>
      </WorkspaceScope>
    </I18nextProvider>,
  );
  expect(await screen.findByText("Une clé d’API et nous pouvons commencer à discuter.")).toBeTruthy();
  expect(await screen.findByRole("button", { name: "Connecter" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Utiliser plutôt Claude Code ou Codex" })).toBeTruthy();
});

test("returning to Stem restores its selected conversation while explicit URLs still win", async () => {
  fake.harnesses.list.mockResolvedValue([]);
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([job("run_new", "Newer chat", new Date(2000)), job("run_old", "Older chat", new Date(1000))]);
  fake.jobs.def.mockResolvedValue(chatGraph);
  fake.runs.stream.mockImplementation(streams({ run_new: conversation("run_new", "new", "New reply"), run_old: conversation("run_old", "old", "Old reply") }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (shown: boolean, run?: string) => (
    <QueryClientProvider client={client}>
      <ChatSessionsProvider>{shown && <AssistantChat run={run} onOpen={() => {}} />}</ChatSessionsProvider>
    </QueryClientProvider>
  );
  const rendered = render(view(true, "run_old"));
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Message"), "Older draft");
  expect(await screen.findByText("Old reply")).toBeTruthy();
  rendered.rerender(view(false));
  rendered.rerender(view(true));
  expect(await screen.findByText("Old reply")).toBeTruthy();
  await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("Older draft"));
  rendered.rerender(view(true, "run_new"));
  expect(await screen.findByText("New reply")).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("");
  rendered.rerender(view(true, "new"));
  await user.type(await screen.findByLabelText("Message"), "Unsent new draft");
  rendered.rerender(view(false));
  rendered.rerender(view(true));
  await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("Unsent new draft"));
  expect(screen.queryByText("New reply")).toBeNull();
  await user.click(screen.getByRole("button", { name: "New conversation" }));
  await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe(""));
});

test("a new conversation with Stem, which opens its first chat, leaves what is typed in another of its chats", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.triggers.list.mockResolvedValue([
    triggerRow({ id: "trigger_chat", name: "Chat", config: { kind: "manual", placement: "chat" } }),
    triggerRow({ id: "mail", name: "Mail", config: { kind: "manual", placement: "chat" } }),
  ]);
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.def.mockResolvedValue(chatGraph);
  function Sidebar() {
    const sessions = useChatSessions();
    return <button onClick={() => sessions.newAssistantConversation()}>New with Stem</button>;
  }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <Sidebar />
        <AssistantChat agent="agent_a" trigger="mail" run="new" onOpen={() => {}} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Message"), "About the mail");
  await user.click(screen.getByRole("button", { name: "New with Stem" }));
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("About the mail");
});

test("a conversation asked for from a page starts with its words, sent by their person only, once", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.def.mockResolvedValue(chatGraph);
  function Pages() {
    const sessions = useChatSessions();
    const [asked, setAsked] = useState(false);
    if (asked) return <AssistantChat run="new" onOpen={() => {}} />;
    return (
      <button
        onClick={() => {
          sessions.newAssistantConversation(undefined, "Build a page that ");
          setAsked(true);
        }}
      >
        Ask
      </button>
    );
  }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <Pages />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Ask" }));
  const field = await screen.findByLabelText<HTMLTextAreaElement>("Message");
  await waitFor(() => expect(field.value).toBe("Build a page that "));
  expect(fake.jobs.start).not.toHaveBeenCalled();
  await user.clear(field);
  await user.click(screen.getByRole("button", { name: "New conversation" }));
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("");
});

test("an Approve pressed as the new conversation's URL takes its run keeps its card and its click", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat" });
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.start.mockResolvedValue({ runId: "run_1" });
  fake.jobs.def.mockResolvedValue(chatGraph);
  fake.runs.sendChat.mockResolvedValue({});
  fake.questions.answer.mockResolvedValue(undefined);
  const asked = conversation("run_1", "Make me a page.", "Here is the page.");
  asked.questions = [
    {
      id: "q_1",
      runId: "run_1",
      stepRunId: "run_1_s",
      placement: "chat",
      status: "pending",
      createdAt: at,
      about: null,
      proposalId: "prop_1",
      proposal: { id: "prop_1", status: "asked", items: [], names: {} },
      payload: { kind: "permission", toolName: "request_approval", input: { message: "Shall I?", proposal: "prop_1" }, canAlwaysAllow: false },
      answer: null,
    } as unknown as RunSnapshot["questions"][number],
  ];
  fake.runs.stream.mockImplementation(streams({ run_1: asked }));
  // The URL takes the run only when the test says so: between the press and the release.
  let open: () => void = () => {};
  function Held() {
    const [run, setRun] = useState<string | undefined>("new");
    return <AssistantChat run={run} onTarget={() => {}} onOpen={(next) => (open = () => setRun(next))} />;
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ChatSessionsProvider>
        <Held />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Message"), "Make me a page.{Enter}");
  const pressed = await screen.findByRole("button", { name: "Approve" });
  await user.pointer({ keys: "[MouseLeft>]", target: pressed });
  act(() => open());
  await screen.findByText("Shall I?");
  const now = screen.getByRole("button", { name: "Approve" });
  await user.pointer({ keys: "[/MouseLeft]", target: now });
  await waitFor(() => expect(fake.questions.answer).toHaveBeenCalled());
  expect(pressed).toBe(now);
});
