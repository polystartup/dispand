import { expect, test } from "vitest";
import { applyRunEvent, afterStream, canReopen, type RunSnapshot } from "./run-state.ts";

const at = new Date(0);
const snapshot: RunSnapshot = {
  run: {
    id: "run_1",
    source: "workflow" as const,
    workflowId: "wf_1",
    agentId: null,
    deletedAgentName: null,
    triggerId: null,
    version: 1,
    status: "running",
    trigger: { type: "manual" },
    error: null,
    createdAt: at,
    finishedAt: null,
  },
  steps: [],
  messages: [{ id: "m1", runId: "run_1", stepRunId: "s1", role: "assistant", text: "Hi", createdAt: at }],
  questions: [],
  queue: [],
};

test("a snapshot replaces the state, later events upsert their row by id", () => {
  let state = applyRunEvent(null, { type: "message", message: snapshot.messages[0]! });
  expect(state).toBeNull();
  state = applyRunEvent(state, { type: "snapshot", ...snapshot });
  expect(state).toEqual(snapshot);
  state = applyRunEvent(state, { type: "message", message: { ...snapshot.messages[0]!, text: "Hi there" } });
  state = applyRunEvent(state, { type: "message", message: { ...snapshot.messages[0]!, id: "m2", role: "user", text: "Yo" } });
  expect(state!.messages.map((m) => m.text)).toEqual(["Hi there", "Yo"]);
  state = applyRunEvent(state, { type: "run", run: { ...snapshot.run, status: "succeeded" } });
  expect(state!.run.status).toBe("succeeded");
});

test("the stream stops only once the run is over; otherwise it reconnects, backing off to 30 s", () => {
  const over = { ...snapshot, run: { ...snapshot.run, status: "succeeded" as const } };
  expect(afterStream(over, 0)).toEqual({ stop: true });
  expect(afterStream({ ...over, run: { ...over.run, status: "failed" } }, 0)).toEqual({ stop: true });
  // Failed, but a parallel step still works: its result is still to come.
  const working = {
    id: "s2",
    runId: "run_1",
    nodeId: "n2",
    iteration: 0,
    status: "running" as const,
    turnStatus: "unknown" as const,
    turnId: null,
    interruptible: false,
    outputs: null,
    error: null,
    startedAt: at,
    finishedAt: null,
    queuedAt: null,
    interactive: false,
    prompt: null,
  };
  expect(afterStream({ ...over, run: { ...over.run, status: "failed" }, steps: [working] }, 0)).toEqual({ stop: false, delayMs: 1000 });
  // Over, but a checkpoint's Approval asked in it still waits: its answer is still to come.
  const pending = { id: "q1", runId: "run_1", stepRunId: "s2", rootId: "root_1", status: "pending" } as unknown as RunSnapshot["questions"][number];
  expect(afterStream({ ...over, run: { ...over.run, contentRemovedAt: at }, questions: [pending] }, 0)).toEqual({ stop: false, delayMs: 1000 });
  expect(afterStream({ ...over, questions: [{ ...pending, status: "answered" }] }, 0)).toEqual({ stop: true });
  // An active run whose stream ended (error or a proxy's clean close) reconnects.
  expect(afterStream(snapshot, 0)).toEqual({ stop: false, delayMs: 1000 });
  expect(afterStream(null, 1)).toEqual({ stop: false, delayMs: 2000 });
  expect(afterStream(snapshot, 3)).toEqual({ stop: false, delayMs: 8000 });
  expect(afterStream(snapshot, 12)).toEqual({ stop: false, delayMs: 30_000 });
});

test("a successful Job chat keeps listening for its next turn, while closed conversations stop", () => {
  const chat: RunSnapshot = {
    ...snapshot,
    run: { ...snapshot.run, source: "agent", workflowId: null, agentId: "agent_1", status: "succeeded", continuationNodeId: "chat" },
    steps: [
      {
        id: "s1",
        runId: "run_1",
        nodeId: "chat",
        iteration: 0,
        status: "succeeded",
        turnStatus: "idle",
        turnId: null,
        interruptible: false,
        outputs: {},
        error: null,
        startedAt: at,
        finishedAt: at,
        queuedAt: null,
        interactive: true,
        prompt: "",
        resumable: true,
      },
    ],
  };
  expect(afterStream(chat, 0)).toEqual({ stop: false, delayMs: 1000 });
  expect(afterStream({ ...chat, run: { ...chat.run, status: "failed", continuationNodeId: undefined } }, 0)).toEqual({ stop: true });
  expect(afterStream({ ...chat, run: { ...chat.run, source: "workflow", workflowId: "wf_1", continuationNodeId: undefined } }, 0)).toEqual({ stop: true });
  expect(afterStream({ ...chat, steps: [{ ...chat.steps[0]!, resumable: undefined }] }, 0)).toEqual({ stop: false, delayMs: 1000 });
  // A run that failed after its chat finished (a follow-up step) has no chat to go on with.
  expect(afterStream({ ...chat, run: { ...chat.run, status: "failed" } }, 0)).toEqual({ stop: true });
});

test("a failed run's chat goes on only while no other step of it failed after it started", () => {
  const step = {
    runId: "run_1",
    iteration: 0,
    turnStatus: "idle",
    turnId: null,
    interruptible: false,
    outputs: null,
    finishedAt: at,
    queuedAt: null,
    prompt: "",
  } as const;
  const failed: RunSnapshot = {
    ...snapshot,
    run: { ...snapshot.run, status: "failed", continuationNodeId: "chat" },
    steps: [
      { ...step, id: "s1", nodeId: "chat", status: "failed", error: "The CLI crashed", startedAt: at, interactive: true },
      // Never started: it waits for the chat again.
      { ...step, id: "s2", nodeId: "next", status: "failed", error: "Stopped", startedAt: null, interactive: false },
    ],
  };
  expect(canReopen(failed)).toBe(true);
  // A branch beside it that failed after it started never waits again: the run could never finish.
  const beside = { ...step, id: "s3", nodeId: "beside", status: "failed" as const, error: "The CLI crashed", startedAt: at, interactive: false };
  expect(canReopen({ ...failed, steps: [...failed.steps, beside] })).toBe(false);
  expect(afterStream({ ...failed, steps: [...failed.steps, beside] }, 0)).toEqual({ stop: true });
});

test("a queued message stays while pending or failed, and leaves once dispatched or removed", () => {
  const queued = { id: "msg_q", runId: "run_1", stepRunId: "s1", state: "pending" as const, text: "Later", skillId: null, error: null, createdAt: at };
  let state = applyRunEvent(snapshot, { type: "queued", queued });
  state = applyRunEvent(state, { type: "queued", queued: { ...queued, text: "Edited" } });
  expect(state!.queue.map((q) => q.text)).toEqual(["Edited"]);
  expect(applyRunEvent(state, { type: "queued", queued: { ...queued, state: "failed", error: "{}" } })!.queue.map((q) => q.state)).toEqual(["failed"]);
  expect(applyRunEvent(state, { type: "queued", queued: { ...queued, state: "dispatched", text: "" } })!.queue).toEqual([]);
  expect(applyRunEvent(state, { type: "queued", queued: { ...queued, state: "removed", text: "" } })!.queue).toEqual([]);
});

test("an answer awaiting its subscriber stays hers across events, until it is given or its step is over", () => {
  const q = {
    id: "q1",
    runId: "run_1",
    stepRunId: "s1",
    status: "answered" as const,
    consent: "awaiting" as const,
    yoursToConsent: true,
  } as unknown as RunSnapshot["questions"][number];
  let state = applyRunEvent(null, { type: "snapshot", ...snapshot, questions: [q] });
  // An event is the row without the flag: it keeps what a read said, while it still awaits.
  const event: Record<string, unknown> = { ...q };
  delete event.yoursToConsent;
  state = applyRunEvent(state, { type: "question", question: event as never });
  expect(state!.questions[0]!.yoursToConsent).toBe(true);
  // Given: nothing is left to consent to.
  expect(applyRunEvent(state, { type: "question", question: { ...event, consent: "given" } as never })!.questions[0]!.yoursToConsent).toBeUndefined();
  // Recovery: no longer hers to continue.
  expect(applyRunEvent(state, { type: "question", question: { ...event, recovery: true } as never })!.questions[0]!.yoursToConsent).toBeUndefined();
  // Its step over.
  const step = {
    id: "s1",
    runId: "run_1",
    nodeId: "n1",
    iteration: 0,
    status: "failed" as const,
    turnStatus: "unknown" as const,
    turnId: null,
    interruptible: false,
    outputs: null,
    error: null,
    startedAt: at,
    finishedAt: at,
    queuedAt: null,
    interactive: false,
    prompt: null,
  };
  expect(applyRunEvent(state, { type: "step", step })!.questions[0]!.yoursToConsent).toBeUndefined();
  // Another person's question never gains it.
  const other = applyRunEvent(applyRunEvent(null, { type: "snapshot", ...snapshot, questions: [event as never] }), {
    type: "question",
    question: event as never,
  });
  expect(other!.questions[0]).not.toHaveProperty("yoursToConsent");
});

test("the line of calls whose outcome is unknown is replaced whole as it changes, and goes once all are settled", () => {
  const call = { id: "eff_1", tool: "Mail", action: "send_message", at };
  let state = applyRunEvent(snapshot, { type: "effects", uncertain: [call] });
  expect(state!.uncertain).toEqual([call]);
  state = applyRunEvent(state, { type: "effects", uncertain: [{ ...call, asked: true }] });
  expect(state!.uncertain).toEqual([{ ...call, asked: true }]);
  state = applyRunEvent(state, { type: "effects", uncertain: [] });
  expect(state).toEqual(snapshot);
});

test("a finished Job is still listened to while a person is asked about one of its calls, and no longer once it is settled", () => {
  const done = { ...snapshot, run: { ...snapshot.run, status: "succeeded" as const } };
  const call = { id: "eff_1", tool: "Mail", action: "send_message", at };
  expect(afterStream(done, 0)).toEqual({ stop: true });
  const asked = applyRunEvent(done, { type: "effects", uncertain: [{ ...call, asked: true }] });
  expect(afterStream(asked, 0)).toEqual({ stop: false, delayMs: 1000 });
  // Unknown, but nobody asked: nothing will change it here.
  expect(afterStream(applyRunEvent(done, { type: "effects", uncertain: [call] }), 0)).toEqual({ stop: true });
  expect(afterStream(applyRunEvent(asked, { type: "effects", uncertain: [] }), 0)).toEqual({ stop: true });
});
