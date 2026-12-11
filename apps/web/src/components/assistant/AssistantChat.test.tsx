// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { ChatSessionsProvider } from "../../lib/chat-sessions.tsx";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RunSnapshot } from "../../lib/run-state.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake, idleStream: idle } = await import("../../test/fake-api.ts");
const { agentRow, attachment, chatDef, cliHarness, cloudHarness, runRow, triggerRow } = await import("../../test/fixtures.ts");
// The harness form reads the tab's workspace (`lib/workspace.tsx`), whose search middleware is made as it loads.
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: unknown }) => children, retainSearchParams: () => () => ({}) }));
const { AssistantChat } = await import("./AssistantChat.tsx");
const { createI18n } = await import("../../lib/i18n.ts");
const { I18nextProvider } = await import("react-i18next");
const { localTimezone } = await import("../agents/TriggerSheet.tsx");

beforeEach(() => {
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_a", name: "Assistant", builtIn: "assistant", harnessId: "h1" })]);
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
        setRun(undefined);
      }}
      run={run}
      onOpen={(next) => {
        seen(next);
        setRun(next);
      }}
    />
  );
}

function mount(initial?: string) {
  const opened: (string | undefined)[] = [];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ChatSessionsProvider>
        <Url initial={initial} seen={(run) => opened.push(run)} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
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

test("the Assistant's chat starts a Job of its chat trigger with the first message", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: null });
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
  // Only the Assistant's chat Jobs are followed.
  expect(fake.runs.list.mock.calls[0]![0]).toEqual({ triggerId: "trigger_chat", kind: "chat" });
  // The URL takes the conversation it started.
  expect(opened).toEqual(["run_1"]);
});

test("choosing an agent switches the conversation, defaults and start trigger together", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: null });
  fake.agents.list.mockResolvedValue([
    agentRow({ id: "agent_a", name: "Assistant", builtIn: "assistant", harnessId: "h1" }),
    agentRow({ id: "clerk", name: "Clerk", model: "clerk-model", harnessId: "h1" }),
  ]);
  fake.triggers.list.mockResolvedValue([
    triggerRow({ id: "off", enabled: false, config: { kind: "manual", placement: "chat" } }),
    triggerRow({ id: "button", config: { kind: "manual", placement: "button" } }),
    triggerRow({ id: "cases", name: "Cases", config: { kind: "manual", placement: "chat" } }),
    triggerRow({ id: "bills", name: "Bills", config: { kind: "manual", placement: "chat" } }),
  ]);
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

test("an agent without a chat trigger is talked to straight away, in the chat the server opens for it", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: null });
  fake.agents.list.mockResolvedValue([
    agentRow({ id: "agent_a", name: "Assistant", builtIn: "assistant", harnessId: "h1" }),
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
  expect(fake.agents.chat.mock.calls.map((c) => c[0])).toEqual([{ agentId: "writer" }]);
  await user.type(screen.getByLabelText("Message"), "Draft the spec{Enter}");
  await waitFor(() => expect(fake.jobs.start.mock.calls[0]?.[0]).toEqual({ triggerId: "made", timezone: localTimezone() }));
});

test("Stem's composer takes files: an image pasted before the first message goes with it", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: null });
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
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: null });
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

test("the conversations are listed newest first with their titles; opening one shows its messages, a new one starts empty", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: null });
  fake.runs.list.mockResolvedValue([job("run_new", "Which agents touch Matters?", new Date(2000)), job("run_old", "Set up my practice", new Date(1000))]);
  fake.jobs.def.mockResolvedValue(chatGraph);
  fake.runs.stream.mockImplementation(
    streams({
      run_new: conversation("run_new", "Which agents touch Matters?", "The Clerk does."),
      run_old: conversation("run_old", "Set up my practice", "Here is a plan."),
    }),
  );
  const { user, opened } = mount();
  await user.click(await screen.findByRole("button", { name: "Conversation history" }));
  const list = await screen.findByRole("navigation", { name: "Conversations" });
  const entries = within(list).getAllByRole("listitem");
  expect(entries.map((li) => within(li).getByText(/\?$|practice$/).textContent)).toEqual(["Which agents touch Matters?", "Set up my practice"]);
  // With nothing in the URL, the latest is open.
  expect(await screen.findByText("The Clerk does.")).toBeTruthy();
  expect(within(entries[0]!).getByRole("button").getAttribute("aria-current")).toBe("true");

  await user.click(within(entries[1]!).getByRole("button"));
  expect(await screen.findByText("Here is a plan.")).toBeTruthy();
  expect(screen.queryByText("The Clerk does.")).toBeNull();
  expect(opened).toEqual(["run_old"]);

  await user.click(screen.getByRole("button", { name: "New conversation" }));
  expect(await screen.findByText("Describe your business or use case and how you'd like to automate it.")).toBeTruthy();
  expect(screen.queryByText("Here is a plan.")).toBeNull();
  expect(opened).toEqual(["run_old", "new"]);
});

test("the conversation the URL names opens on load, and a draft stays with the conversation it was typed in", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: null });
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
  const { user } = mount("run_old");
  expect(await screen.findByText("Here is a plan.")).toBeTruthy();
  expect(screen.queryByText("The Clerk does.")).toBeNull();
  await user.type(screen.getByLabelText("Message"), "half a thought");
  await user.click(screen.getByRole("button", { name: "Conversation history" }));
  // A conversation with no message yet is still listed.
  expect(screen.getByText("No message yet")).toBeTruthy();

  await user.click(within(screen.getByRole("navigation", { name: "Conversations" })).getByText("Which agents touch Matters?"));
  expect(await screen.findByText("The Clerk does.")).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("");
});

test("the weekly review is off until the owner turns it on, in their time zone", async () => {
  const review = triggerRow({ id: "trigger_review", enabled: false, config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } });
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: "trigger_review" });
  fake.runs.list.mockResolvedValue([]);
  fake.triggers.get.mockResolvedValue(review);
  fake.triggers.update.mockImplementation(async ({ enabled }) => ((review.enabled = enabled ?? review.enabled), review));
  const { user } = mount();
  await user.click(await screen.findByRole("button", { name: "Stem options" }));
  const box = await screen.findByRole<HTMLInputElement>("checkbox", { name: /Weekly review/ });
  expect(box.checked).toBe(false);
  await user.click(box);
  await waitFor(() => expect(fake.triggers.update).toHaveBeenCalled());
  expect(fake.triggers.update.mock.calls[0]![0]).toEqual({
    id: "trigger_review",
    enabled: true,
    config: { kind: "schedule", cron: "0 9 * * 1", timezone: localTimezone() },
  });
  await waitFor(() => expect(box.checked).toBe(true));
  // Turning it off keeps its schedule as it is.
  await user.click(box);
  await waitFor(() => expect(fake.triggers.update.mock.calls[1]![0]).toEqual({ id: "trigger_review", enabled: false }));
});

test("without an Assistant, picking a harness makes it", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "harness_1", name: "Claude" })]);
  fake.agents.ensureAssistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: null });
  const { user } = mount();
  const start = await screen.findByRole("button", { name: "Start Stem" });
  expect((start as HTMLButtonElement).disabled).toBe(true);
  await user.selectOptions(screen.getByRole("combobox", { name: "Harness" }), "harness_1");
  await user.click(start);
  await waitFor(() => expect(fake.agents.ensureAssistant).toHaveBeenCalled());
  expect(fake.agents.ensureAssistant.mock.calls[0]![0]).toEqual({ harnessId: "harness_1" });
});

test("without an Assistant or a harness, it offers to add one, and the Assistant waits for the owner to start it", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([]);
  fake.runners.list.mockResolvedValue([]);
  const { user } = mount();
  expect(await screen.findByText("Choose where Stem runs")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Add a harness" }));
  // The harness sheet: a cloud provider and key, or a runner's CLI.
  const sheet = await screen.findByRole("dialog");
  expect(within(sheet).getByRole("button", { name: /^Cloud/ })).toBeTruthy();
  expect(within(sheet).getByRole("button", { name: /^CLI/ })).toBeTruthy();
  expect(fake.agents.ensureAssistant).not.toHaveBeenCalled();
});

test("full page expands and restores the chat without losing the draft", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: null });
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
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: null });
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
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: null });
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
  expect(screen.getByRole("button", { name: "Options de Stem" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /Réglages de Stem/ })).toBeTruthy();
});

test("without an Assistant, the harness choice is in French and names Stem", async () => {
  fake.agents.assistant.mockResolvedValue(null);
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "harness_1", name: "Claude" })]);
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ChatSessionsProvider>
          <AssistantChat run={undefined} onTarget={() => {}} onOpen={() => {}} />
        </ChatSessionsProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  );
  expect(await screen.findByRole("button", { name: "Démarrer Stem" })).toBeTruthy();
  expect(screen.getByRole("combobox", { name: "Harnais" })).toBeTruthy();
  expect(screen.getByText(/Choisissez le harnais sur lequel Stem tourne/)).toBeTruthy();
});

test("returning to the Assistant restores its selected conversation while explicit URLs still win", async () => {
  fake.harnesses.list.mockResolvedValue([]);
  fake.agents.assistant.mockResolvedValue({ agentId: "agent_a", triggerId: "trigger_chat", reviewTriggerId: null });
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
