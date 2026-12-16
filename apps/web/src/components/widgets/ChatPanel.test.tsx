// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { useAui } from "@assistant-ui/react";
import { afterEach, expect, test, vi } from "vitest";
import type { RunSnapshot } from "../../lib/run-state.ts";
import "../../test/jsdom-shims.ts";

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { agentRow, attachment, chatDef, questionRow, workflowView } = await import("../../test/fixtures.ts");

const { ChatPanel } = await import("./ChatPanel.tsx");
// Loaded up front, or the first chat's wait would include transforming the whole chat stack.
await import("./ChatSessionHost.tsx");
const { ChatSessionsProvider } = await import("../../lib/chat-sessions.tsx");
// jsdom has no layout.
Element.prototype.scrollIntoView = () => {};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const at = new Date(0);
function snapshot(questions: RunSnapshot["questions"] = []): RunSnapshot {
  return {
    run: {
      id: "run_1",
      source: "workflow" as const,
      workflowId: "wf_1",
      agentId: null,
      deletedAgentName: null,
      triggerId: null,
      version: 1,
      status: questions.length ? "waiting" : "running",
      trigger: { type: "manual" },
      error: null,
      createdAt: at,
      finishedAt: null,
    },
    steps: [
      {
        id: "s_chat",
        runId: "run_1",
        nodeId: "n_chat",
        iteration: 0,
        status: questions.length ? "waiting" : "running",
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
    messages: [],
    questions,
    queue: [],
  };
}

const said: RunSnapshot["messages"][number] = {
  id: "msg_1",
  stepRunId: "s_chat",
  role: "assistant",
  text: "What shall I write?",
} as never;

/** A stream that sends the snapshot, then stays open until aborted. */
function streamOf(snap: RunSnapshot) {
  return async (_input: unknown, { signal }: { signal?: AbortSignal } = {}) =>
    (async function* () {
      yield { type: "snapshot" as const, ...snap };
      await new Promise((resolve) => signal!.addEventListener("abort", resolve));
    })();
}

function Harness({ initial }: { initial: string | null }) {
  const [runId, setRunId] = useState(initial);
  return <ChatPanel surfaceKey="test" workflowId="wf_1" runId={runId} onRunStarted={setRunId} onNewConversation={() => setRunId(null)} />;
}

function mount(initial: string | null) {
  fake.workflows.get.mockResolvedValue(workflowView());
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <Harness initial={initial} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test.each([
  { turnStatus: "unknown" as const, interruptible: true, turnId: "turn_1" },
  { turnStatus: "idle" as const, interruptible: true, turnId: "turn_1" },
  { turnStatus: "running" as const, interruptible: false, turnId: "turn_1" },
  { turnStatus: "running" as const, interruptible: true, turnId: null },
  { turnStatus: "running" as const, interruptible: true, turnId: "turn_1", status: "succeeded" },
])("Stop requires a known supported active turn: %j", async (turn) => {
  const snap = snapshot();
  Object.assign(snap.steps[0]!, turn);
  fake.runs.stream.mockImplementation(streamOf(snap));
  mount("run_1");
  await screen.findByLabelText("Message");
  expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();
});

test("Stop targets the current turn, keeps the draft, and can retry a failed request", async () => {
  const snap = snapshot();
  Object.assign(snap.steps[0]!, { turnStatus: "running", turnId: "turn_1", interruptible: true });
  fake.runs.stream.mockImplementation(streamOf(snap));
  let fail!: (error: Error) => void;
  fake.runs.interruptChat
    .mockImplementationOnce(
      () =>
        new Promise<never>((_resolve, reject) => {
          fail = reject;
        }),
    )
    .mockResolvedValue({ outcome: "requested" });
  const user = mount("run_1");
  const stop = await screen.findByRole<HTMLButtonElement>("button", { name: "Stop response" });
  const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
  await user.type(box, "Keep this draft");
  await user.click(stop);
  expect(stop.disabled).toBe(true);
  await user.click(stop);
  expect(fake.runs.interruptChat).toHaveBeenCalledTimes(1);
  expect(fake.runs.interruptChat).toHaveBeenCalledWith({ runId: "run_1", turnId: "turn_1" });
  await user.type(box, " while stopping");
  fail(new Error("Internal transport detail"));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not stop the response. Try again.");
  expect(box.value).toBe("Keep this draft while stopping");
  await user.click(stop);
  await waitFor(() => expect(fake.runs.interruptChat).toHaveBeenCalledTimes(2));
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
  expect(fake.questions.answer).not.toHaveBeenCalled();
  expect(box.value).toBe("Keep this draft while stopping");
});

test("a stale Stop refreshes the current turn instead of leaving a stale control", async () => {
  const snap = snapshot();
  Object.assign(snap.steps[0]!, { turnStatus: "running", turnId: "turn_1", interruptible: true });
  fake.runs.stream.mockImplementation(streamOf(snap));
  const idle = snapshot();
  Object.assign(idle.steps[0]!, { turnStatus: "idle" });
  fake.runs.get.mockResolvedValue(idle);
  fake.runs.interruptChat.mockResolvedValue({ outcome: "stale" });
  const user = mount("run_1");
  await user.click(await screen.findByRole("button", { name: "Stop response" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
  expect(fake.runs.get).toHaveBeenCalledWith({ runId: "run_1" }, expect.anything());
});

test("a refused Stop reports a localized retryable error", async () => {
  const snap = snapshot();
  Object.assign(snap.steps[0]!, { turnStatus: "running", turnId: "turn_1", interruptible: true });
  fake.runs.stream.mockImplementation(streamOf(snap));
  fake.runs.interruptChat.mockResolvedValue({ outcome: "failed" });
  const user = mount("run_1");
  await user.click(await screen.findByRole("button", { name: "Stop response" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not stop the response. Try again.");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Stop response" }).disabled).toBe(false);
});

test("Stop while an approval waits never answers or approves it", async () => {
  const snap = steerableSnapshot({ interruptsTools: true }, [{}]);
  snap.questions = [proposalQuestion()];
  Object.assign(snap.steps[0]!, { status: "waiting", turnStatus: "running", turnId: "turn_1", interruptible: true });
  fake.runs.stream.mockImplementation(streamOf(snap));
  let stopped!: () => void;
  fake.runs.interruptChat.mockImplementation(
    () =>
      new Promise((resolve) => {
        stopped = () => resolve({ outcome: "requested" });
      }),
  );
  const user = mount("run_1");
  await user.click(await screen.findByRole("button", { name: "Stop response" }));
  expect(fake.runs.interruptChat).toHaveBeenCalledWith({ runId: "run_1", turnId: "turn_1" });
  expect(fake.questions.answer).not.toHaveBeenCalled();
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
  const approve = screen.getByRole<HTMLButtonElement>("button", { name: "Approve" });
  expect(approve.disabled).toBe(true);
  await user.click(approve);
  expect(fake.questions.answer).not.toHaveBeenCalled();
  stopped();
  await waitFor(() => expect(approve.disabled).toBe(false));
  expect(screen.queryByRole("button", { name: "Interrupt and send" })).toBeNull();
  const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
  await user.type(box, "Pending follow-up{Enter}");
  expect(box.value.trim()).toBe("Pending follow-up");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
  expect(fake.questions.answer).not.toHaveBeenCalled();
});

test("Stop waits for a proposal answer already in flight", async () => {
  const snap = steerableSnapshot({ interruptsTools: false }, []);
  snap.questions = [proposalQuestion()];
  Object.assign(snap.steps[0]!, { status: "waiting", turnId: "turn_1", interruptible: true });
  fake.runs.stream.mockImplementation(streamOf(snap));
  let answer!: () => void;
  fake.questions.answer.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        answer = resolve;
      }),
  );
  const user = mount("run_1");
  await user.click(await screen.findByRole("button", { name: "Approve" }));
  const stop = screen.getByRole<HTMLButtonElement>("button", { name: "Stop response" });
  await waitFor(() => expect(stop.disabled).toBe(true));
  await user.click(stop);
  expect(fake.runs.interruptChat).not.toHaveBeenCalled();
  answer();
  await waitFor(() => expect(stop.disabled).toBe(false));
});

test("queued steering stays available for an ordinary question until a proposal also waits", async () => {
  const snap = steerableSnapshot({ interruptsTools: false }, [{}]);
  const ordinary = {
    ...proposalQuestion(),
    id: "q2",
    proposalId: null,
    proposal: null,
    payload: { kind: "permission" as const, toolName: "read", input: {}, canAlwaysAllow: false },
  };
  snap.questions = [ordinary];
  fake.runs.stream.mockImplementation(streamOf(snap));
  mount("run_1");
  await screen.findByRole("button", { name: "Send now" });
  cleanup();
  fake.runs.stream.mockImplementation(streamOf({ ...snap, questions: [ordinary, proposalQuestion()] }));
  mount("run_1");
  await screen.findByRole("button", { name: "Approve" });
  expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
});

test("Stop never cancels a local message submission", async () => {
  const snap = snapshot();
  Object.assign(snap.steps[0]!, { turnStatus: "running", turnId: "turn_1", interruptible: true });
  fake.runs.stream.mockImplementation(streamOf(snap));
  let finish!: () => void;
  fake.runs.sendChat.mockImplementation(
    () =>
      new Promise<{ queuedId?: string }>((resolve) => {
        finish = () => resolve({});
      }),
  );
  const user = mount("run_1");
  await screen.findByRole("button", { name: "Stop response" });
  await user.type(screen.getByLabelText("Message"), "Steer the response{Enter}");
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledTimes(1));
  const stop = screen.queryByRole<HTMLButtonElement>("button", { name: "Stop response" });
  if (stop) {
    expect(stop.disabled).toBe(true);
    await user.click(stop);
  }
  expect(fake.runs.interruptChat).not.toHaveBeenCalled();
  finish();
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Stop response" }).disabled).toBe(false));
});

test("while the chat's question waits, sending is off with a hint", async () => {
  fake.runs.stream.mockImplementation(
    streamOf(
      snapshot([
        {
          id: "q1",
          about: null,
          proposalId: null,
          proposal: null,
          rootId: null,

          runId: "run_1",
          stepRunId: "s_chat",
          placement: "chat",
          status: "pending",
          answer: null,
          createdAt: at,
          payload: { kind: "choice", questions: [{ question: "Who?", header: "Who", options: [{ label: "Me" }], multiSelect: false }] },
        },
      ]),
    ),
  );
  mount("run_1");
  expect(await screen.findByText("Answer the question above to continue.")).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(true);
});

test("an emptied chat still shows a question waiting in it, which the hint under its closed composer points to without promising it goes on", async () => {
  const snap = snapshot([
    {
      id: "q1",
      about: null,
      proposalId: null,
      proposal: null,
      rootId: null,
      runId: "run_1",
      stepRunId: "s_chat",
      placement: "chat",
      status: "pending",
      answer: null,
      createdAt: at,
      payload: { kind: "choice", questions: [{ question: "Who?", header: "Who", options: [{ label: "Me" }], multiSelect: false }] },
    },
  ]);
  snap.run = { ...snap.run, status: "succeeded", finishedAt: at, contentRemovedAt: at };
  Object.assign(snap.steps[0]!, { status: "succeeded", finishedAt: at });
  // An ended run's snapshot is read again once its stream ends.
  fake.runs.get.mockResolvedValue(snap);
  fake.runs.stream.mockImplementation(streamOf(snap));
  mount("run_1");
  expect(await screen.findByText(/^Retention removed this conversation's content/)).toBeTruthy();
  expect(screen.getByText("Who?")).toBeTruthy();
  expect(screen.getByText(/^Your answer above decides whether the work this conversation started goes on/)).toBeTruthy();
  expect(screen.queryByText("Answer the question above to continue.")).toBeNull();
});

test("a first message that fails after the run started is kept and goes to that run on retry", async () => {
  fake.runs.start.mockResolvedValue({ runId: "run_1" });
  fake.runs.sendChat.mockRejectedValueOnce(new Error("The runner is offline")).mockResolvedValueOnce({});
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  const user = mount(null);
  await user.type(screen.getByLabelText("Message"), "Hello");
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("Hello");

  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledTimes(2));
  expect(fake.runs.start).toHaveBeenCalledTimes(1);
  expect(fake.runs.sendChat.mock.calls.map((c) => c[0])).toEqual([
    { runId: "run_1", text: "Hello", changeSeen: null },
    { runId: "run_1", text: "Hello", changeSeen: null },
  ]);
  await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe(""));
});

test("a refused first start leaves one actionable error and the draft can be resent in place", async () => {
  const snap = snapshot();
  Object.assign(snap.run, { source: "agent", agentId: "agent_1", status: "failed", continuationNodeId: "n_chat" });
  Object.assign(snap.steps[0]!, { status: "failed", interactive: false, error: "Bypass refused" });
  fake.runs.start.mockResolvedValue({ runId: "run_1" });
  fake.runs.sendChat
    .mockRejectedValueOnce(Object.assign(new Error("Different localized wording"), { data: { key: "engine.chatOver" } }))
    .mockResolvedValueOnce({});
  fake.runs.stream.mockImplementation(streamOf(snap));
  const user = mount(null);
  const input = await screen.findByLabelText<HTMLTextAreaElement>("Message");
  await user.type(input, "Hello{Enter}");
  await screen.findByText(/Bypass refused.*send another message here/);
  expect(screen.queryByText("Different localized wording")).toBeNull();
  expect(input.value).toBe("Hello");
  await user.type(input, " again{Enter}");
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenLastCalledWith({ runId: "run_1", text: "Hello again", changeSeen: null, continueChat: true }));
  expect(fake.runs.start).toHaveBeenCalledTimes(1);
});

test("what is typed while a message is sending stays in the composer", async () => {
  let finish!: () => void;
  fake.runs.sendChat.mockImplementation(() => new Promise<{ queuedId?: string }>((resolve) => (finish = () => resolve({}))));
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  const user = mount("run_1");
  const box = await screen.findByLabelText<HTMLTextAreaElement>("Message");
  await user.type(box, "Hello");
  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledTimes(1));
  await user.type(box, " and more");
  finish();
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(box.value).toBe(" and more");
});

test("a chat that failed says why", async () => {
  const failed = snapshot();
  failed.run = { ...failed.run, status: "failed", error: "claude is not signed in" };
  failed.steps = [{ ...failed.steps[0]!, status: "failed", error: "claude is not signed in" }];
  fake.runs.stream.mockImplementation(streamOf(failed));
  fake.runs.get.mockResolvedValue(failed);
  mount("run_1");
  expect((await screen.findByRole("alert")).textContent).toContain("The conversation stopped: claude is not signed in");
  expect(screen.queryByText("Say hello to start.")).toBeNull();
});

test("a new conversation can't start while a message is on its way", async () => {
  let finish!: () => void;
  fake.runs.sendChat.mockImplementation(() => new Promise<{ queuedId?: string }>((resolve) => (finish = () => resolve({}))));
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  const user = mount("run_1");
  await user.type(await screen.findByLabelText("Message"), "Hello");
  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledTimes(1));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "New conversation" }).disabled).toBe(true);
  finish();
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "New conversation" }).disabled).toBe(false));
});

test("Enter sends while the agent works; Shift+Enter adds a line, and a new conversation clears the draft", async () => {
  fake.runs.sendChat.mockResolvedValue({});
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  const user = mount("run_1");
  const box = await screen.findByLabelText<HTMLTextAreaElement>("Message");
  await user.type(box, "First{Shift>}{Enter}{/Shift}Second");
  expect(box.value).toBe("First\nSecond");
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledWith({ runId: "run_1", text: "First\nSecond", changeSeen: null }));
  await waitFor(() => expect(box.value).toBe(""));
  await user.type(box, "Unsent");
  await user.click(screen.getByRole("button", { name: "New conversation" }));
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("");
});

/** A chat whose turn runs, with messages queued behind it. */
function busySnapshot(queue: Partial<RunSnapshot["queue"][number]>[] = []): RunSnapshot {
  const snap = snapshot();
  Object.assign(snap.steps[0]!, { turnStatus: "running", turnId: "turn_1", interruptible: true });
  snap.queue = queue.map((q, i) => ({
    id: `msg_q${i}`,
    runId: "run_1",
    stepRunId: "s_chat",
    state: "pending",
    text: `Queued ${i}`,
    skillId: null,
    error: null,
    createdAt: at,
    ...q,
  }));
  return snap;
}

test("queued messages show above the composer and can be edited or removed while they wait", async () => {
  fake.runs.stream.mockImplementation(streamOf(busySnapshot([{}, { state: "failed", error: JSON.stringify({ key: "engine.chatOver" }) }])));
  fake.runs.editQueued.mockResolvedValue(undefined);
  fake.runs.removeQueued.mockResolvedValue(undefined);
  const user = mount("run_1");
  const list = await screen.findByRole("list", { name: "Queued messages" });
  expect(list.textContent).toContain("Queued 0");
  expect(list.textContent).toContain("Sends when the agent finishes its turn");
  expect(list.textContent).toContain("Not sent: The chat is over.");
  // A failed one can only be removed.
  expect(screen.getAllByRole("button", { name: "Edit queued message" })).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Edit queued message" }));
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Edit queued message" });
  await user.clear(editor);
  await user.type(editor, "Changed");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(fake.runs.editQueued).toHaveBeenCalledWith({ runId: "run_1", queuedId: "msg_q0", text: "Changed" }));
  await user.click(screen.getAllByRole("button", { name: "Remove queued message" })[1]!);
  await waitFor(() => expect(fake.runs.removeQueued).toHaveBeenCalledWith({ runId: "run_1", queuedId: "msg_q1" }));
});

test("an edit that loses to the dispatch keeps its words in the composer", async () => {
  fake.runs.stream.mockImplementation(streamOf(busySnapshot([{}])));
  fake.runs.editQueued.mockRejectedValue(Object.assign(new Error("Conflict"), { code: "CONFLICT" }));
  const user = mount("run_1");
  await user.click(await screen.findByRole("button", { name: "Edit queued message" }));
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Edit queued message" });
  await user.clear(editor);
  await user.type(editor, "Too late{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe("The message was sent before your edit. Your edit is back in the message box.");
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("Too late");
});

/** `busySnapshot` whose chat runs on a harness that steers as `steering` says. */
function steerableSnapshot(steering: { interruptsTools: boolean } | undefined, queue: Partial<RunSnapshot["queue"][number]>[]): RunSnapshot {
  const snap = busySnapshot(queue);
  if (steering) snap.steps[0]!.steering = steering;
  return snap;
}

test("an emptied chat lists none of its queued messages, and says retention removed why it stopped", async () => {
  const snap = busySnapshot([{ state: "failed", text: "" }]);
  snap.run = { ...snap.run, status: "failed", finishedAt: at, contentRemovedAt: at };
  Object.assign(snap.steps[0]!, { status: "failed", turnStatus: "idle", turnId: null, finishedAt: at });
  fake.runs.get.mockResolvedValue(snap);
  fake.runs.stream.mockImplementation(streamOf(snap));
  mount("run_1");
  expect(await screen.findByText("The conversation stopped. Retention removed its reason with its content.")).toBeTruthy();
  expect(screen.queryByRole("list", { name: "Queued messages" })).toBeNull();
  expect(screen.queryByText(/^Not sent/)).toBeNull();
});

test.each([
  [true, "Interrupt and send", "Stops the agent's running tool and sends this message into its turn"],
  [false, "Send now", "Sends this message into the agent's current turn"],
])("a pending message can be sent now into the running turn, labelled as its harness takes it (stops tools: %s)", async (interruptsTools, label, hint) => {
  fake.runs.stream.mockImplementation(streamOf(steerableSnapshot({ interruptsTools }, [{}, { state: "failed" }, { skillId: "skill_1" }])));
  fake.runs.steerQueued.mockResolvedValue(undefined);
  const user = mount("run_1");
  await screen.findByRole("list", { name: "Queued messages" });
  // Not for a failed message, nor one calling a skill: those wait for the turn's end.
  const buttons = screen.getAllByRole("button", { name: label });
  expect(buttons).toHaveLength(1);
  expect(buttons[0]!.title).toBe(hint);
  await user.click(buttons[0]!);
  await waitFor(() => expect(fake.runs.steerQueued).toHaveBeenCalledWith({ runId: "run_1", queuedId: "msg_q0" }));
});

test("send now isn't offered without a harness that steers or a turn running, and a late one says it", async () => {
  fake.runs.stream.mockImplementation(streamOf(steerableSnapshot(undefined, [{}])));
  mount("run_1");
  await screen.findByRole("list", { name: "Queued messages" });
  expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
  cleanup();
  const idle = steerableSnapshot({ interruptsTools: false }, [{}]);
  Object.assign(idle.steps[0]!, { turnStatus: "idle", turnId: null });
  fake.runs.stream.mockImplementation(streamOf(idle));
  mount("run_1");
  await screen.findByRole("list", { name: "Queued messages" });
  expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
  cleanup();
  fake.runs.stream.mockImplementation(streamOf(steerableSnapshot({ interruptsTools: false }, [{}])));
  fake.runs.steerQueued.mockRejectedValue(Object.assign(new Error("Conflict"), { code: "CONFLICT" }));
  const user = mount("run_1");
  await user.click(await screen.findByRole("button", { name: "Send now" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "This message didn't go now: it was already sent, or the agent's turn just ended. If it is still queued, it goes after the turn.",
  );
});

test("a message sent during a turn goes to the server's queue; a failed one gives its words back", async () => {
  fake.runs.stream.mockImplementation(streamOf(busySnapshot()));
  fake.runs.sendChat.mockResolvedValueOnce({ queuedId: "msg_new" }).mockRejectedValueOnce(new Error("Offline"));
  const user = mount("run_1");
  const box = await screen.findByLabelText<HTMLTextAreaElement>("Message");
  await user.type(box, "While you work{Enter}");
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledWith({ runId: "run_1", text: "While you work", changeSeen: null }));
  await waitFor(() => expect(box.value).toBe(""));
  await user.type(box, "Lost{Enter}");
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(box.value).toBe("Lost"));
  expect((await screen.findByRole("alert")).textContent).toBe("Offline");
});

const proposalPayload = {
  kind: "permission" as const,
  toolName: "request_approval",
  input: { message: "May I let Clerk answer questions?", proposal: "prop_1" },
  canAlwaysAllow: false,
};
/** The chat's Approval of a proposal, with the proposal as the run shows it (`proposal: null`: one the thread can't show). */
function proposalQuestion(shown = true): RunSnapshot["questions"][number] {
  return {
    id: "q1",
    about: null,
    proposalId: "prop_1",
    proposal: shown
      ? {
          id: "prop_1",
          status: "asked",
          plugin: null,
          outcome: null,
          difference: null,
          groups: null,
          consequences: [],
          items: [
            {
              tool: "agents_update",
              input: { id: "agt_1", name: "Clerk" },
              used: false,
              pending: false,
              failed: false,
              refs: ["id"],
              creates: null,
              createdId: null,
            },
          ],
          names: { agt_1: { kind: "agent", name: "Clerk" } },
        }
      : null,
    rootId: null,

    runId: "run_1",
    stepRunId: "s_chat",
    placement: "chat",
    status: "pending",
    answer: null,
    createdAt: at,
    payload: proposalPayload,
  };
}

test("a pending proposal offers approval outside the composer", async () => {
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  mount("run_1");
  await screen.findByLabelText("Message");
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  cleanup();
  fake.runs.stream.mockImplementation(streamOf(snapshot([proposalQuestion()])));
  fake.questions.answer.mockResolvedValue(undefined);
  const user = mount("run_1");
  const approve = await screen.findByRole("button", { name: "Approve" });
  expect(screen.getByLabelText("Message").closest("form")!.contains(approve)).toBe(false);
  await user.click(approve);
  await waitFor(() => expect(fake.questions.answer).toHaveBeenCalledTimes(1));
  expect(fake.questions.answer.mock.calls[0]![0]).toEqual({ questionId: "q1", answer: { kind: "permission", decision: "allow" } });
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
});

test.each([
  { who: "a member", waitsFor: "user_mia", hint: "Waiting for Mia to answer the question above." },
  { who: "someone no longer in the workspace", waitsFor: "user_gone", hint: "Waiting for an answer from someone else." },
  { who: "an agent", waitsFor: null, hint: "Waiting for an answer from someone else." },
])("a proposal sent to $who offers no Approve, and sending waits for them by name when the reader may know it", async ({ waitsFor, hint }) => {
  fake.agents.people.mockResolvedValue([{ id: "user_mia", name: "Mia", profile: false }]);
  fake.runs.stream.mockImplementation(streamOf(snapshot([{ ...proposalQuestion(false), waitsFor }])));
  mount("run_1");
  expect(await screen.findByText(hint)).toBeTruthy();
  expect(screen.queryByText("Answer the question above to continue.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(true);
});

test("a consult is waited for as someone else's answer, until its agent asks the reader", async () => {
  const consult = {
    ...proposalQuestion(false),
    id: "q_consult",
    proposalId: null,
    waitsFor: null,
    payload: { kind: "consult" as const, agentId: "agent_2", question: "Which plan?" },
  };
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_2", name: "Architect" })]);
  fake.questions.list.mockResolvedValue([]);
  fake.runs.stream.mockImplementation(streamOf(snapshot([consult])));
  mount("run_1");
  expect(await screen.findByText("Waiting for an answer from someone else.")).toBeTruthy();
  cleanup();
  fake.questions.list.mockResolvedValue([questionRow({ id: "q_theirs", consults: ["q_consult"] })]);
  mount("run_1");
  expect(await screen.findByText("Answer the question above to continue.")).toBeTruthy();
  expect(screen.getByText(/^Architect is waiting for an answer\./)).toBeTruthy();
  expect(screen.queryByText("Waiting for an answer from someone else.")).toBeNull();
});

test("a pending proposal holds the draft across Enter and approval shortcuts until the decision arrives", async () => {
  const question = proposalQuestion();
  let decide!: () => void;
  const answered = new Promise<void>((resolve) => {
    decide = resolve;
  });
  fake.runs.stream.mockImplementation(async (_input, { signal }: { signal?: AbortSignal } = {}) =>
    (async function* () {
      yield { type: "snapshot", ...snapshot([question]) };
      await answered;
      yield { type: "snapshot", ...snapshot([{ ...question, status: "answered", answer: { kind: "permission", decision: "allow" } }]) };
      await new Promise((resolve) => signal!.addEventListener("abort", resolve));
    })(),
  );
  fake.runs.sendChat.mockResolvedValue({});
  const user = mount("run_1");
  await screen.findByRole("button", { name: "Approve" });
  const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
  fake.files.hold.mockResolvedValue(attachment({ id: "file_notes" }));
  await user.click(screen.getByRole("button", { name: "Attach a file" }));
  await user.upload(document.body.querySelector<HTMLInputElement>("input[type=file]")!, new File(["notes"], "notes.txt"));
  await screen.findByText("notes.txt");
  await user.click(box);
  await user.keyboard("{Meta>}{Enter}{/Meta}");
  await user.type(box, "Which records will change?{Enter}");
  await user.keyboard("{Control>}{Enter}{/Control}");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
  expect(fake.questions.answer).not.toHaveBeenCalled();
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
  expect(box.value.trim()).toBe("Which records will change?");
  decide();
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
  await waitFor(() => expect(send.disabled).toBe(false));
  await user.click(send);
  await waitFor(() =>
    expect(fake.runs.sendChat).toHaveBeenCalledWith({ runId: "run_1", text: "Which records will change?", changeSeen: null, attachmentIds: ["file_notes"] }),
  );
  expect(fake.questions.answer).not.toHaveBeenCalled();
});

test("with two proposals waiting, the composer answers neither: each is answered on its card", async () => {
  fake.runs.stream.mockImplementation(streamOf(snapshot([proposalQuestion(), { ...proposalQuestion(), id: "q2", proposalId: "prop_2" }])));
  mount("run_1");
  expect(await screen.findByText(/You can draft a message here/)).toBeTruthy();
  expect(await screen.findAllByRole("button", { name: "Approve" })).toHaveLength(2);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
});

test.each(["succeeded", "failed"] as const)("a %s Job chat sends to the same conversation", async (status) => {
  const snap = snapshot();
  snap.run = { ...snap.run, source: "agent", workflowId: null, agentId: "agent_1", status, continuationNodeId: "n_chat", finishedAt: at };
  snap.steps = snap.steps.map((s) => ({ ...s, status, finishedAt: at, ...(status === "failed" ? { error: "Runner refused" } : { resumable: true as const }) }));
  fake.runs.stream.mockImplementation(streamOf(snap));
  fake.jobs.def.mockResolvedValue(chatDef());
  fake.runs.sendChat.mockResolvedValue({});
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <ChatPanel surfaceKey="test" runId="run_1" onRunStarted={() => {}} onNewConversation={() => {}} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  const input = await screen.findByLabelText("Message");
  await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
  await user.type(input, "One more thing.");
  await user.click(screen.getByRole("button", { name: /^Send$/ }));
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledWith({ runId: "run_1", text: "One more thing.", changeSeen: null, continueChat: true }));
  expect(fake.jobs.start).not.toHaveBeenCalled();
});

test("Stem slash picker selects without sending and passes a Dispand skill on submission", async () => {
  fake.assistantCommands.mockResolvedValue({
    entries: [{ name: "office:tidy", description: "Tidy tables", source: "dispand", skillId: "skill_tidy" }],
    nativeUnavailable: false,
    skillsOnly: false,
  });
  fake.workflows.get.mockResolvedValue(workflowView());
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  fake.runs.sendChat.mockResolvedValue({});
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <ChatPanel surfaceKey="test" assistantAgentId="assistant" workflowId="wf_1" runId="run_1" onRunStarted={() => {}} onNewConversation={() => {}} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  const box = screen.getByLabelText("Message");
  await user.type(box, "/ti");
  expect(await screen.findByRole("option", { name: /office:tidy/ })).toBeTruthy();
  await user.keyboard("{Enter}");
  expect((box as HTMLTextAreaElement).value).toBe("/office:tidy ");
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
  await user.type(box, "these rows{Enter}");
  await waitFor(() =>
    expect(fake.runs.sendChat).toHaveBeenCalledWith({ runId: "run_1", text: "/office:tidy these rows", changeSeen: null, skillId: "skill_tidy" }),
  );
});

test("Stem picker supports arrows, Tab, mouse, Escape and discovery fallback", async () => {
  fake.assistantCommands.mockResolvedValue({
    entries: [
      { name: "first", description: "First", source: "harness" },
      { name: "office:tidy", description: "Tidy tables", source: "dispand", skillId: "skill_tidy" },
    ],
    nativeUnavailable: true,
    skillsOnly: false,
  });
  fake.workflows.get.mockResolvedValue(workflowView());
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <ChatPanel surfaceKey="test" assistantAgentId="assistant" workflowId="wf_1" runId="run_1" onRunStarted={() => {}} onNewConversation={() => {}} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  const box = screen.getByLabelText("Message");
  await user.type(box, "/");
  expect(await screen.findByText(/Harness commands unavailable/)).toBeTruthy();
  await user.keyboard("{ArrowDown}{Tab}");
  expect((box as HTMLTextAreaElement).value).toBe("/office:tidy ");
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
  await user.clear(box);
  await user.type(box, "/");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("listbox")).toBeNull();
  await user.type(box, "ti");
  await user.click(await screen.findByRole("option", { name: /office:tidy/ }));
  expect((box as HTMLTextAreaElement).value).toBe("/office:tidy ");
  expect(document.activeElement).toBe(box);
});

test("files attached for one conversation don't go with another: opening a new one takes them off", async () => {
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  fake.files.hold.mockResolvedValue(attachment({ id: "att_1", name: "notes.txt", mime: "application/octet-stream", size: 2, image: false }));
  const user = mount("run_1");
  await user.click(await screen.findByRole("button", { name: "Attach a file" }));
  await user.upload(document.body.querySelector<HTMLInputElement>("input[type=file]")!, new File(["hi"], "notes.txt"));
  expect(await screen.findByText("notes.txt")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "New conversation" }));
  await waitFor(() => expect(screen.queryByText("notes.txt")).toBeNull());
  expect(screen.getByLabelText("Message")).toBeTruthy();
});

test("opening another conversation from outside takes the draft's files off too", async () => {
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  fake.files.hold.mockResolvedValue(attachment({ id: "att_1", name: "notes.txt", mime: "application/octet-stream", size: 2, image: false }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fake.workflows.get.mockResolvedValue(workflowView());
  const panel = (runId: string) => (
    <QueryClientProvider client={client}>
      <ChatSessionsProvider>
        <ChatPanel surfaceKey="test" workflowId="wf_1" runId={runId} onRunStarted={() => {}} />
      </ChatSessionsProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(panel("run_1"));
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Attach a file" }));
  await user.upload(document.body.querySelector<HTMLInputElement>("input[type=file]")!, new File(["hi"], "notes.txt"));
  expect(await screen.findByText("notes.txt")).toBeTruthy();
  rerender(panel("run_2"));
  await waitFor(() => expect(screen.queryByText("notes.txt")).toBeNull());
  expect(screen.getByLabelText("Message")).toBeTruthy();
});

function LibraryComposerActions() {
  const aui = useAui();
  return (
    <button type="button" onClick={() => aui.composer.setQuote({ text: "First line\nSecond line", messageId: "answer_1" })}>
      Select quote
    </button>
  );
}

function mountComposer(questions: RunSnapshot["questions"] = []) {
  fake.runs.stream.mockImplementation(streamOf(snapshot(questions)));
  fake.jobs.def.mockResolvedValue(chatDef());
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <ChatPanel surfaceKey="test" runId="run_1" onRunStarted={() => {}} assistantAgentId="assistant" composerTools={<LibraryComposerActions />} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("starter suggestions fill the controlled draft without sending and remain editable", async () => {
  const user = mountComposer();
  await user.click(await screen.findByRole("button", { name: "Set up an agent" }));
  const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
  expect(box.value).toBe("Help me set up an agent for a recurring task.");
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
  await user.type(box, " Every Monday.");
  fake.runs.sendChat.mockResolvedValue({});
  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() =>
    expect(fake.runs.sendChat).toHaveBeenCalledWith({ runId: "run_1", text: "Help me set up an agent for a recurring task. Every Monday.", changeSeen: null }),
  );
  await waitFor(() => expect(box.value).toBe(""));
});

test("a quote is previewed, survives a failed send, and is included once on successful retry", async () => {
  const user = mountComposer();
  await user.click(screen.getByRole("button", { name: "Select quote" }));
  expect(await screen.findByLabelText("Quoted text")).toBeTruthy();
  const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
  await user.type(box, "Explain this");
  fake.runs.sendChat.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({});
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByLabelText("Quoted text").textContent).toContain("First line");
  expect(box.value).toBe("Explain this");
  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledTimes(2));
  expect(fake.runs.sendChat.mock.calls.map(([input]) => input.text)).toEqual(Array(2).fill("Explain this\n\n> First line\n> Second line"));
  await waitFor(() => expect(screen.queryByLabelText("Quoted text")).toBeNull());
});

test("a quote can be dismissed without changing the draft", async () => {
  const user = mountComposer();
  await user.type(screen.getByLabelText("Message"), "Keep this");
  await user.click(screen.getByRole("button", { name: "Select quote" }));
  await user.click(await screen.findByRole("button", { name: "Remove quote" }));
  expect(screen.queryByLabelText("Quoted text")).toBeNull();
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("Keep this");
});

test("a waiting proposal leaves quotes in the ordinary draft and cannot be answered with one", async () => {
  const user = mountComposer([proposalQuestion()]);
  await screen.findByRole("button", { name: "Approve" });
  expect(screen.queryByRole("button", { name: "Set up an agent" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Select quote" }));
  expect(await screen.findByLabelText("Quoted text")).toBeTruthy();
  await user.type(screen.getByLabelText("Message"), "Explain this{Enter}");
  expect(fake.questions.answer).not.toHaveBeenCalled();
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Quoted text")).toBeTruthy();
});

test("a failed stock-composer send restores the message ahead of newer typing", async () => {
  let fail!: (error: Error) => void;
  fake.runs.sendChat.mockImplementation(
    () =>
      new Promise<never>((_resolve, reject) => {
        fail = reject;
      }),
  );
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  const user = mount("run_1");
  const box = await screen.findByLabelText<HTMLTextAreaElement>("Message");
  await user.type(box, "First message{Enter}");
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledTimes(1));
  await user.type(box, "New draft");
  fail(new Error("Offline"));
  await screen.findByRole("alert");
  await waitFor(() => expect(box.value).toBe("First message\nNew draft"));
});

test("stock attachment submission sends held ids and restores them after failure", async () => {
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  fake.files.hold.mockResolvedValue(attachment({ id: "att_1", name: "notes.txt", mime: "application/octet-stream", size: 2, image: false }));
  fake.runs.sendChat.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({});
  const user = mount("run_1");
  await user.click(await screen.findByRole("button", { name: "Attach a file" }));
  await user.upload(document.body.querySelector<HTMLInputElement>("input[type=file]")!, new File(["hi"], "notes.txt"));
  await screen.findByText("notes.txt");
  await user.type(screen.getByLabelText("Message"), "Read this{Enter}");
  await screen.findByRole("alert");
  await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("Read this"));
  expect(screen.getByRole("button", { name: "Remove this file" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledTimes(2));
  expect(fake.runs.sendChat.mock.calls.map(([input]) => input)).toEqual(
    Array(2).fill({ runId: "run_1", text: "Read this", changeSeen: null, attachmentIds: ["att_1"] }),
  );
});

test("a conversation created here gets a fresh draft when starting another", async () => {
  fake.runs.start.mockResolvedValue({ runId: "run_1" });
  fake.runs.sendChat.mockResolvedValue({});
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  const user = mount(null);
  await user.type(screen.getByLabelText("Message"), "Hello");
  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "New conversation" }).disabled).toBe(false));
  await user.type(screen.getByLabelText("Message"), "Private draft");
  await user.click(screen.getByRole("button", { name: "New conversation" }));
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("");
});

test("quoting keeps a native slash command at the beginning of the submitted prompt", async () => {
  const user = mountComposer();
  await user.click(screen.getByRole("button", { name: "Select quote" }));
  await user.type(screen.getByLabelText("Message"), "/review");
  fake.runs.sendChat.mockResolvedValue({});
  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledWith({ runId: "run_1", text: "/review\n\n> First line\n> Second line", changeSeen: null }));
});

test("dropping a file uses the composer attachment adapter", async () => {
  fake.runs.sendChat.mockResolvedValue({});
  fake.files.hold.mockResolvedValue(attachment({ id: "att_drop" }));
  const user = mountComposer();
  const file = new File(["notes"], "dropped.txt", { type: "text/plain" });
  fireEvent.drop(screen.getByLabelText("Message").closest("form")!, { dataTransfer: { types: ["Files"], files: [file] } });
  await waitFor(() => expect(fake.files.hold).toHaveBeenCalledWith({ file }));
  await screen.findByText("dropped.txt");
  await user.type(screen.getByLabelText("Message"), "Read the file");
  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() =>
    expect(fake.runs.sendChat).toHaveBeenCalledWith({ runId: "run_1", text: "Read the file", changeSeen: null, attachmentIds: ["att_drop"] }),
  );
});

test("dropping files cannot attach to a proposal answer", async () => {
  mountComposer([proposalQuestion()]);
  await screen.findByRole("button", { name: "Approve" });
  fireEvent.drop(screen.getByLabelText("Message").closest("form")!, { dataTransfer: { types: ["Files"], files: [new File(["notes"], "dropped.txt")] } });
  expect(fake.files.hold).not.toHaveBeenCalled();
  expect(fake.questions.answer).not.toHaveBeenCalled();
});

test.each(["loading", "empty"])("Stem slash %s results allow Tab to leave the input", async (state) => {
  fake.assistantCommands.mockImplementation(() =>
    state === "loading" ? new Promise(() => {}) : Promise.resolve({ entries: [], nativeUnavailable: false, skillsOnly: false }),
  );
  fake.workflows.get.mockResolvedValue(workflowView());
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <ChatPanel surfaceKey="test" assistantAgentId="assistant" workflowId="wf_1" runId="run_1" onRunStarted={() => {}} onNewConversation={() => {}} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  const box = screen.getByLabelText("Message");
  expect(fake.assistantCommands).not.toHaveBeenCalled();
  await user.type(box, "/missing");
  expect(await screen.findByRole("listbox")).toBeTruthy();
  expect(await screen.findByText(state === "loading" ? "Loading commands and skills…" : "No matching commands or skills.")).toBeTruthy();
  await user.tab();
  expect(document.activeElement).not.toBe(box);
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
  expect(fake.questions.answer).not.toHaveBeenCalled();
});

test("Stem slash choice during approval never submits or approves, including IME Enter", async () => {
  fake.assistantCommands.mockResolvedValue({
    entries: [{ name: "tidy", description: "Tidy tables", source: "dispand", skillId: "skill_tidy" }],
    nativeUnavailable: false,
    skillsOnly: false,
  });
  fake.workflows.get.mockResolvedValue(workflowView());
  fake.runs.stream.mockImplementation(streamOf(snapshot([proposalQuestion()])));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <ChatPanel surfaceKey="test" assistantAgentId="assistant" workflowId="wf_1" runId="run_1" onRunStarted={() => {}} onNewConversation={() => {}} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  const box = await screen.findByLabelText<HTMLTextAreaElement>("Message");
  await user.type(box, "/ti");
  await screen.findByRole("option");
  fireEvent.keyDown(box, { key: "Enter", isComposing: true, keyCode: 229 });
  expect(box.value).toBe("/ti");
  expect(fake.questions.answer).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(box.value).toBe("/tidy ");
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
  expect(fake.questions.answer).not.toHaveBeenCalled();
});

test("Stem same-name commands retain their source identity and manual edits do not reuse a different skill", async () => {
  fake.assistantCommands.mockResolvedValue({
    entries: [
      { name: "tidy", description: "Native tidy", source: "harness" },
      { name: "tidy", description: "Dispand tidy", source: "dispand", skillId: "skill_tidy" },
    ],
    nativeUnavailable: false,
    skillsOnly: false,
  });
  fake.workflows.get.mockResolvedValue(workflowView());
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  fake.runs.sendChat.mockResolvedValue({});
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <ChatPanel surfaceKey="test" assistantAgentId="assistant" workflowId="wf_1" runId="run_1" onRunStarted={() => {}} onNewConversation={() => {}} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
  await user.type(box, "/ti");
  await user.click(await screen.findByRole("option", { name: /Dispand tidy/ }));
  expect(fake.runs.sendChat).not.toHaveBeenCalled();
  await user.type(box, "first{Enter}");
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenLastCalledWith({ runId: "run_1", text: "/tidy first", changeSeen: null, skillId: "skill_tidy" }));
  await waitFor(() => expect(box.value).toBe(""));
  await user.type(box, "/ti");
  await user.click(await screen.findByRole("option", { name: /Native tidy/ }));
  await user.type(box, "second{Enter}");
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenLastCalledWith({ runId: "run_1", text: "/tidy second", changeSeen: null }));
  await waitFor(() => expect(box.value).toBe(""));
  await user.type(box, "/ti");
  await user.click(await screen.findByRole("option", { name: /Dispand tidy/ }));
  await user.clear(box);
  await user.type(box, "Different prompt{Enter}");
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenLastCalledWith({ runId: "run_1", text: "Different prompt", changeSeen: null }));
});

const changedAgent = (mark: string, reaches: "new" | "tools" = "tools") => ({ agent: { id: "agent_quill", name: "Quill" }, reaches, mark });
const heldBack = () => Object.assign(new Error("Held."), { code: "CONFLICT", data: { key: "agent.changedUnseen" } });

test("a message held back over a change its page hadn't shown stays in the field, under the line; sent again, it goes with what is shown", async () => {
  fake.runs.stream.mockImplementation(streamOf({ ...snapshot(), messages: [said] }));
  fake.runs.changed.mockResolvedValue(null);
  fake.runs.sendChat
    .mockImplementationOnce(async () => {
      // Changed just before she pressed Send.
      fake.runs.changed.mockResolvedValue(changedAgent("first"));
      throw heldBack();
    })
    .mockResolvedValueOnce({});
  const user = mount("run_1");
  const box = await screen.findByLabelText<HTMLTextAreaElement>("Message");
  await waitFor(() => expect(box.disabled).toBe(false));
  await user.type(box, "Our margins are thin.{Enter}");
  const line = await screen.findByRole("alert");
  expect(line.textContent).toContain("Skills or tools that Quill uses in this conversation were changed since your last message.");
  expect(line.textContent).toContain("Your message isn't sent yet.");
  await waitFor(() => expect(box.value).toBe("Our margins are thin."));
  expect(document.activeElement).toBe(box);
  fake.runs.changed.mockResolvedValue(null);
  await user.type(box, "{Enter}");
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledTimes(2));
  expect(fake.runs.sendChat.mock.calls.map(([input]) => input.changeSeen)).toEqual([null, "first"]);
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

test("a message held back while an earlier read of the changes is still on its way reads them anew", async () => {
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  fake.runs.changed.mockReturnValue(new Promise(() => {}));
  fake.runs.sendChat.mockImplementationOnce(async () => {
    fake.runs.changed.mockResolvedValue(changedAgent("first"));
    throw heldBack();
  });
  const user = mount("run_1");
  const box = await screen.findByLabelText<HTMLTextAreaElement>("Message");
  await waitFor(() => expect(box.disabled).toBe(false));
  await user.type(box, "Our margins are thin.{Enter}");
  expect((await screen.findByRole("alert")).textContent).toContain("Your message isn't sent yet.");
});

test("a first message held back while an earlier read of the changes is still on its way reads them anew", async () => {
  fake.agents.changed.mockReturnValue(new Promise(() => {}));
  fake.jobs.start.mockImplementationOnce(async () => {
    fake.agents.changed.mockResolvedValue(changedAgent("first", "new"));
    throw heldBack();
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <ChatPanel surfaceKey="test" runId={null} triggerId="trigger_1" pickerAgentId="agent_quill" onRunStarted={() => {}} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  await userEvent.setup().type(await screen.findByLabelText("Message"), "Our margins are thin.{Enter}");
  expect((await screen.findByRole("alert")).textContent).toContain("Your message isn't sent yet.");
});

test("a message held back over a change since undone says why, and nothing more", async () => {
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  fake.runs.changed.mockResolvedValue(null);
  fake.runs.sendChat.mockRejectedValueOnce(heldBack());
  const user = mount("run_1");
  const box = await screen.findByLabelText<HTMLTextAreaElement>("Message");
  await waitFor(() => expect(box.disabled).toBe(false));
  await user.type(box, "Our margins are thin.{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe("Held.");
});

test("a new conversation says before its first message that the agent was changed, and starts with the mark it shows", async () => {
  fake.agents.changed.mockResolvedValue(changedAgent("first", "new"));
  fake.runs.changed.mockResolvedValue(null);
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  fake.runs.sendChat.mockResolvedValue({});
  fake.jobs.start.mockResolvedValue({ runId: "run_1" });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <ChatPanel surfaceKey="test" runId={null} triggerId="trigger_1" pickerAgentId="agent_quill" onRunStarted={() => {}} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  expect((await screen.findByText(/It still has what you told it before/)).getAttribute("role")).toBeNull();
  expect(fake.agents.changed).toHaveBeenCalledWith({ agentId: "agent_quill", triggerId: "trigger_1" }, expect.anything());
  await user.type(screen.getByLabelText("Message"), "Our margins are thin.{Enter}");
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledTimes(1));
  // From the same chat as it asked about: from another, the server would hold it back over a change the page can't show.
  expect(fake.jobs.start).toHaveBeenCalledWith(expect.objectContaining({ triggerId: "trigger_1", changeSeen: "first" }));
  // Both check it: a change may land between the two.
  expect(fake.runs.sendChat.mock.calls[0]![0].changeSeen).toBe("first");
});

test("a first message held back over a change made once its conversation started stays in the field, and goes to that conversation", async () => {
  fake.agents.changed.mockResolvedValue(null);
  fake.runs.changed.mockResolvedValue(changedAgent("second", "new"));
  fake.runs.stream.mockImplementation(streamOf(snapshot()));
  fake.jobs.def.mockResolvedValue(chatDef());
  fake.jobs.start.mockResolvedValue({ runId: "run_1" });
  // What reaches this conversation may say nothing to a new one, such as a skill picked for it alone.
  fake.runs.sendChat.mockRejectedValueOnce(heldBack()).mockResolvedValueOnce({});
  function Started() {
    const [runId, setRunId] = useState<string | null>(null);
    return <ChatPanel surfaceKey="test" runId={runId} triggerId="trigger_1" pickerAgentId="agent_quill" onRunStarted={setRunId} />;
  }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <Started />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Message"), "Our margins are thin.{Enter}");
  expect((await screen.findByRole("alert")).textContent).toContain("Your message isn't sent yet.");
  const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
  await waitFor(() => expect(box.value).toBe("Our margins are thin."));
  await user.type(box, "{Enter}");
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalledTimes(2));
  expect(fake.runs.sendChat.mock.calls.map(([input]) => [input.runId, input.changeSeen])).toEqual([
    ["run_1", null],
    ["run_1", "second"],
  ]);
  expect(fake.jobs.start).toHaveBeenCalledTimes(1);
});

test("another harness picked for the chat asks again at once where it goes and what changed there", async () => {
  const on = (harnessId: string) => {
    const snap = { ...snapshot(), messages: [said] };
    snap.steps[0]!.chatSelection = { harnessId, model: null, effort: null };
    return { type: "snapshot" as const, ...snap };
  };
  let pick!: () => void;
  const picked = new Promise<void>((resolve) => (pick = resolve));
  fake.runs.stream.mockImplementation(async (_input, { signal }: { signal?: AbortSignal } = {}) =>
    (async function* () {
      yield on("first");
      await picked;
      yield on("second");
      await new Promise((resolve) => signal!.addEventListener("abort", resolve, { once: true }));
    })(),
  );
  fake.runs.changed.mockResolvedValue(null);
  fake.runs.moved.mockResolvedValue({ agent: "Quill", to: "address" });
  mount("run_1");
  expect(await screen.findByText(/^Quill's model is now at another address/)).toBeTruthy();
  fake.runs.changed.mockResolvedValue(changedAgent("there"));
  fake.runs.moved.mockResolvedValue(null);
  pick();
  // Well before the next poll.
  expect(await screen.findByText(/^Skills or tools that Quill uses in this conversation were changed/)).toBeTruthy();
  await waitFor(() => expect(screen.queryByText(/^Quill's model is now at another address/)).toBeNull());
});

test("another harness picked for the chat takes the lines of the one before away at once, before the new ones are read", async () => {
  const on = (harnessId: string) => {
    const snap = { ...snapshot(), messages: [said] };
    snap.steps[0]!.chatSelection = { harnessId, model: null, effort: null };
    return { type: "snapshot" as const, ...snap };
  };
  let pick!: () => void;
  const picked = new Promise<void>((resolve) => (pick = resolve));
  fake.runs.stream.mockImplementation(async (_input, { signal }: { signal?: AbortSignal } = {}) =>
    (async function* () {
      yield on("first");
      await picked;
      yield on("second");
      await new Promise((resolve) => signal!.addEventListener("abort", resolve, { once: true }));
    })(),
  );
  fake.runs.changed.mockResolvedValue(changedAgent("here"));
  fake.runs.moved.mockResolvedValue({ agent: "Quill", to: "address" });
  mount("run_1");
  expect(await screen.findByText(/^Quill's model is now at another address/)).toBeTruthy();
  expect(await screen.findByText(/^Skills or tools that Quill uses in this conversation were changed/)).toBeTruthy();
  fake.runs.changed.mockReturnValue(new Promise(() => {}));
  fake.runs.moved.mockReturnValue(new Promise(() => {}));
  pick();
  await waitFor(() => expect(screen.queryByText(/^Quill's model is now at another address/)).toBeNull());
  expect(screen.queryByText(/^Skills or tools that Quill uses in this conversation were changed/)).toBeNull();
});

test("a workflow's chat not started yet says nothing of its agent: it reads no conversation the person had with it", async () => {
  fake.agents.changed.mockClear().mockResolvedValue(changedAgent("first", "new"));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <ChatPanel surfaceKey="test" workflowId="wf_1" runId={null} pickerAgentId="agent_quill" onRunStarted={() => {}} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  await screen.findByLabelText("Message");
  expect(fake.agents.changed).not.toHaveBeenCalled();
});
