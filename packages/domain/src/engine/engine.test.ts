import { givePermissions } from "../agents/test-support.ts";
import { remember } from "../agents/remember.ts";
import { toolPermissionTarget } from "../agents/tool-ask.ts";
import { runnerServerName } from "./tooling.ts";
import { call } from "@orpc/server";
import {
  attachmentPath,
  type HarnessEvent,
  MODEL_KEY_REFUSED,
  parseServerMessage,
  type ServerToRunner,
  SESSION_ALREADY_RUNNING,
  SESSION_NOT_RUNNING,
  TEXT,
} from "@dispand/runner-protocol";
import { and, eq, isNotNull, or } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  attachments,
  audit,
  agents as agentsTable,
  agentConsults,
  chatQueue,
  harnesses as harnessesTable,
  messages,
  questions,
  runners,
  runs,
  stepRuns,
  toolEffects,
  tools,
  workspaces,
  organizations,
  organizationMembers,
  user,
  workflows,
} from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { approvePairing, requestPairing } from "../runners/pairing.ts";
import { addRunner, collectAccepted, runnerWithClis, asCli, launchedStep, ownerContext, inDataBlock, recordingHub } from "../runners/test-support.ts";
import type { ArgValue } from "../tools/arguments.ts";
import { reopenCalls, type ToolExecutor } from "../tools/executor.ts";
import { toolMark } from "../tools/store.ts";
import type { AgentStep, ToolStep, WorkflowDef } from "../workflows/model.ts";
import type { RunnerHub } from "../runners/hub.ts";
import { CloudRunner, noTools } from "../cloud/runner.ts";
import { CliHarnessAdapter } from "./cli-harness.ts";
import type { PlaceGate } from "./places.ts";
import { RoutingAdapter } from "./routing-adapter.ts";
import { exposedName } from "../platform/exposed.ts";
import { jobTokenOf, jobOfToken } from "../platform/token.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { packageForRunner } from "../skills/runner-access.ts";
import { Engine } from "./engine.ts";
import type { Db } from "../db/client.ts";
import type { QuestionRow, StepRow } from "./views.ts";
import { ASK_AGAIN, REPLIED, RESUME_PROMPT, resumePrompt, UNASKED } from "./answers.ts";
import { STATE_UNREADABLE, STOPPED, TOOL_DECLINED, TOOL_DONE, TOOL_HAPPENED, TOOL_NOBODY, TOOL_RESTARTED } from "./errors.ts";
import { CHANGED, OPTIONS } from "../tools/effect-settling.ts";
import type { PendingAction } from "../db/jsonb.ts";
import { CLOUD_SOURCE, type CliHarness, type Harness, type StartParams } from "./harness.ts";
import { FakeAdapter as Fake, agentStep } from "./test-support.ts";
import { stored, storedText } from "../messages/index.ts";
import { messageText } from "./message-parts.ts";
import type { RecordToolResult } from "../messages/record-result.ts";
import { messageView, runBound, runView } from "./views.ts";

/** Steers and interrupts, as a CLI harness does. */
class FakeAdapter extends Fake {
  constructor() {
    super(["steer", "interrupt"]);
  }
}

test("Codex admits queued followups only after turn end and harness capacity", async () => {
  const { context, adapter, engine, emit, workflow, harness, agent, runnerId } = await setup(chatThenStep);
  await context.db.update(harnessesTable).set({ kind: "codex", permissionMode: "default", maxWorking: 1 }).where(eq(harnessesTable.id, harness.id));
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Ask what to build.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const chat = async () => (await context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId)))[0]!;
  const queuedAudit = () =>
    context.db
      .select()
      .from(audit)
      .where(and(eq(audit.jobId, runId), eq(audit.action, "job.queued")));
  const session = adapter.starts[0]!.start.sessionId;
  await engine.sendChat(runId, "First followup");
  await engine.sendChat(runId, "Second followup");
  await engine.idle();
  expect(adapter.sent).toEqual([]);
  await emit(session, { type: "turn-start", turnId: "initial", interruptible: true });
  await emit(session, { type: "question", questionId: "approval", payload: { kind: "confirm-outputs", values: {} } });
  const otherRun = await engine.startRun(workflow.id);
  expect((await runOf(engine, otherRun)).steps.n_chat!.working).toBe(true);
  vi.spyOn(adapter, "interrupt").mockImplementation(async () => {
    await emit(session, { type: "turn-end", turnId: "initial" });
    return "requested";
  });
  await engine.interruptChat(runId, "initial");
  expect(adapter.sent).toEqual([]);
  expect(await chat()).toMatchObject({ working: false, queueClass: "person", pendingAction: { kind: "deliver" } });
  const queuedAt = (await chat()).queuedAt;
  expect(await queuedAudit()).toHaveLength(1);
  await engine.reconcile(
    runnerId,
    adapter.starts.map(({ start }) => start.sessionId),
  );
  expect((await chat()).queuedAt).toEqual(queuedAt);
  expect(await queuedAudit()).toHaveLength(1);
  await engine.stopRun(otherRun);
  await vi.waitFor(() => expect(adapter.sent).toEqual([[session, "First followup"]]));
  await engine.sendChat(runId, "Third followup");
  await engine.idle();
  expect(adapter.sent).toHaveLength(1);
  await emit(session, { type: "turn-start", turnId: "next", interruptible: true });
  await emit(session, { type: "turn-end", turnId: "next" });
  await vi.waitFor(() =>
    expect(adapter.sent).toEqual([
      [session, "First followup"],
      [session, "Second followup"],
    ]),
  );
});

test("Codex retries only its admitted input after an engine restart", async () => {
  const { context, adapter, engine, emit, workflow, harness, runnerId } = await setup(chatThenStep);
  await context.db.update(harnessesTable).set({ kind: "codex", permissionMode: "default", maxWorking: 1 }).where(eq(harnessesTable.id, harness.id));
  const runId = await engine.startRun(workflow.id);
  const session = adapter.starts[0]!.start.sessionId;
  await emit(session, { type: "turn-start", turnId: "initial", interruptible: true });
  await emit(session, { type: "turn-end", turnId: "initial" });
  adapter.online = false;
  await engine.sendChat(runId, "Retry me");
  await vi.waitFor(() => expect(adapter.sent).toEqual([[session, "Retry me"]]));
  await engine.sendChat(runId, "Later");
  const restarted = new Engine(context.db, adapter);
  onTestFinished(() => restarted.stop());
  adapter.online = true;
  await restarted.reconcile(runnerId, [session]);
  await vi.waitFor(async () => {
    const rows = await context.db.select().from(messages).where(eq(messages.runId, runId)).orderBy(messages.position);
    expect(rows[0]!.deliveredAt).not.toBeNull();
    expect(rows[1]!.deliveredAt).toBeNull();
  });
  await restarted.reconcile(runnerId, [session]);
  await restarted.idle();
  expect(adapter.sent).toEqual([
    [session, "Retry me"],
    [session, "Retry me"],
  ]);
  await restarted.onHarnessEvent(session, { type: "turn-start", turnId: "retry", interruptible: true }, { runnerId, seq: 100 });
  await restarted.onHarnessEvent(session, { type: "turn-end", turnId: "retry" }, { runnerId, seq: 101 });
  await vi.waitFor(() => expect(adapter.sent.at(-1)).toEqual([session, "Later"]));
  expect(adapter.sent).toHaveLength(3);
});

test("cloud continuation queue entry has person priority and one audit event", async () => {
  const { context, adapter, engine, workflow, harness, agent } = await setup(chatThenStep);
  await context.db.update(harnessesTable).set({ maxWorking: 1 }).where(eq(harnessesTable.id, harness.id));
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Help.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const session = adapter.starts[0]!.start.sessionId;
  await context.db.update(stepRuns).set({ runnerId: CLOUD_SOURCE }).where(eq(stepRuns.sessionId, session));
  const queuedAudit = () =>
    context.db
      .select()
      .from(audit)
      .where(and(eq(audit.jobId, runId), eq(audit.action, "job.queued")));
  expect(await engine.claimCloudTurn(session)).toBe(true);
  expect(await queuedAudit()).toHaveLength(0);
  await engine.onHarnessEvent(session, { type: "turn-start", turnId: "first", interruptible: true }, { runnerId: CLOUD_SOURCE, seq: 1 });
  await engine.onHarnessEvent(session, { type: "turn-end", turnId: "first" }, { runnerId: CLOUD_SOURCE, seq: 2 });
  await engine.startRun(workflow.id);
  expect(await engine.claimCloudTurn(session)).toBe(false);
  expect(await Promise.all([engine.claimCloudTurn(session), engine.claimCloudTurn(session)])).toEqual([false, false]);
  const step = await agentStep(context.db, runId);
  expect(step).toMatchObject({ queueClass: "person", working: false, pendingAction: { kind: "deliver" } });
  expect(await queuedAudit()).toHaveLength(1);
});

test("Codex admits a resumed question's answer before queued chat messages", async () => {
  const { context, adapter, engine, emit, workflow, harness, runnerId } = await setup(chatThenStep);
  await context.db.update(harnessesTable).set({ kind: "codex", permissionMode: "default", maxWorking: 1 }).where(eq(harnessesTable.id, harness.id));
  const runId = await engine.startRun(workflow.id);
  const session = adapter.starts[0]!.start.sessionId;
  await emit(session, { type: "cli-session", cliSessionId: "cli_saved" });
  await emit(session, { type: "turn-start", turnId: "initial", interruptible: true });
  await emit(session, { type: "question", questionId: "approval", payload: { kind: "confirm-outputs", values: {} } });
  await engine.reconcile(runnerId, []);
  const [question] = await context.db.select().from(questions).where(eq(questions.runId, runId));
  await engine.answer(question!.id, { kind: "confirm-outputs", confirmed: false });
  await engine.sendChat(runId, "Next input");
  await engine.idle();
  expect(adapter.sent).toEqual([]);
  await emit(session, { type: "turn-start", turnId: "resumed", interruptible: true });
  await emit(session, { type: "turn-end", turnId: "resumed" });
  await vi.waitFor(() => expect(adapter.sent).toEqual([[session, "The owner did not confirm your values."]]));
  await emit(session, { type: "turn-start", turnId: "answer", interruptible: true });
  await emit(session, { type: "turn-end", turnId: "answer" });
  await vi.waitFor(() => expect(adapter.sent.at(-1)).toEqual([session, "Next input"]));
});

test("a Codex resume's start sent again whose rebuilt prompt no longer holds its admitted input owes it again, and its turn won't mark it delivered", async () => {
  const { context, adapter, engine, workflow, harness, runnerId } = await setup(chatThenStep);
  await context.db.update(harnessesTable).set({ kind: "codex", permissionMode: "default" }).where(eq(harnessesTable.id, harness.id));
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  const [step] = await context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
  // The admitted input fills the resume's prompt exactly, as it was first built.
  const text = "x".repeat(TEXT - resumePrompt(null, [], [], []).prompt.length - 2 - "The owner wrote: ".length);
  await context.db.insert(messages).values({ id: "msg_admitted", runId, stepRunId: step!.id, role: "user", text, carriedIn: 2 });
  // A resume's start numbered 2, carrying it, cut before the runner took it.
  await context.db
    .update(stepRuns)
    .set({ cliSessionId: "cli_codex", startInput: 2, inputsNumbered: 2, inputsReceived: 1, startDeliveredAt: null, codexInputId: "msg_admitted" })
    .where(eq(stepRuns.id, step!.id));
  // Built again, it tells of a question still waiting for the owner: the input no longer fits.
  await context.db.insert(questions).values({
    id: "q_waiting",
    runId,
    stepRunId: step!.id,
    sessionId,
    runnerQuestionId: "rq_waiting",
    placement: "chat",
    kind: "question",
    status: "pending",
    orphaned: true,
    payload: { kind: "choice", questions: [{ question: "Which?", header: "Pick", options: [{ label: "A" }], multiSelect: false }] },
  });
  await engine.reconcile(runnerId, []);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  const again = adapter.starts[1]!.start;
  expect(again.resumeCliSessionId).toBe("cli_codex");
  expect(again.prompt).not.toContain(text);
  const [after] = await context.db.select().from(stepRuns).where(eq(stepRuns.id, step!.id));
  expect(after!.codexInputId).toBeNull();
  const [owed] = await context.db.select().from(messages).where(eq(messages.id, "msg_admitted"));
  expect(owed).toMatchObject({ deliveredAt: null, input: null, carriedIn: null });
});

test("Codex lost-session resume preserves attachment order and does not repeat a completed input", async () => {
  const { context, adapter, engine, emit, workflow, harness, runnerId } = await setup(chatThenStep);
  await context.db.update(harnessesTable).set({ kind: "codex", permissionMode: "default", maxWorking: 1 }).where(eq(harnessesTable.id, harness.id));
  const send = vi.spyOn(adapter, "send");
  const runId = await engine.startRun(workflow.id);
  const session = adapter.starts[0]!.start.sessionId;
  await emit(session, { type: "cli-session", cliSessionId: "cli_saved" });
  await emit(session, { type: "turn-start", turnId: "initial", interruptible: true });
  await emit(session, { type: "turn-end", turnId: "initial" });
  await engine.sendChat(runId, "Completed input");
  await vi.waitFor(() => expect(adapter.sent).toHaveLength(1));
  await emit(session, { type: "turn-start", turnId: "completed", interruptible: true });
  await engine.sendChat(runId, "File input");
  const files = [{ id: "att_saved", name: "notes.txt" }];
  // Sent during the turn, it is queued, and goes with its files at the turn's end.
  await context.db
    .update(chatQueue)
    .set({ files })
    .where(and(eq(chatQueue.runId, runId), eq(chatQueue.text, "File input")));
  await engine.sendChat(runId, "After file");
  // The completed input is acknowledged, while queued inputs survive a lost session.
  await emit(session, { type: "turn-end", turnId: "completed" });
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(session, "File input", files, expect.objectContaining({ table: "messages" })));
  await engine.reconcile(runnerId, []);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  // The resume's start carries the input the lost session never took, its file with it (protocol 44): neither the
  // completed input nor the one after it.
  const resume = adapter.starts[1]!.start;
  expect(resume.prompt).toContain("File input");
  expect(resume.files).toEqual([{ attachmentId: "att_saved", path: attachmentPath("att_saved", "notes.txt") }]);
  expect(resume.prompt).not.toContain("Completed input");
  expect(resume.prompt).not.toContain("After file");
  await engine.idle();
  expect(adapter.sent).toEqual([
    [session, "Completed input"],
    [session, "File input"],
  ]);
  // Its turn over, the next input goes, once; the file's input never goes again.
  await emit(session, { type: "turn-start", turnId: "resumed", interruptible: true });
  await emit(session, { type: "turn-end", turnId: "resumed" });
  await engine.idle();
  expect(adapter.sent).toEqual([
    [session, "Completed input"],
    [session, "File input"],
    [session, "After file"],
  ]);
});

test("a cloud chat's resume carries no file in its start: its message with files follows the start, files included", async () => {
  const { context, adapter, engine, trigger, harness } = await jobSetup("chat");
  const send = vi.spyOn(adapter, "send");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  // Its start's own pass done: the message below is owed only to the session found lost.
  await engine.idle();
  const { sessionId } = adapter.starts[0]!.start;
  // Its session runs in the cloud, and owes a message with a file when it is lost.
  const [step] = await context.db
    .update(stepRuns)
    .set({ runnerId: CLOUD_SOURCE, harness: { id: harness.id, type: "cloud", kind: "openai-compatible" } })
    .where(eq(stepRuns.sessionId, sessionId))
    .returning();
  const files = [{ id: "att_cloud", name: "notes.txt" }];
  await context.db.insert(messages).values({ id: "msg_file", ownerId: context.ownerId, runId, stepRunId: step!.id, role: "user", text: "Look", files });
  await engine.reconcile(CLOUD_SOURCE, []);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  const resume = adapter.starts[1]!.start;
  expect(resume).not.toHaveProperty("files");
  expect(resume.prompt).not.toContain("Look");
  await engine.idle();
  expect(send.mock.calls.map(([id, text, sent]) => [id, text, sent])).toEqual([[sessionId, "Look", files]]);
});

/** Records each Tool step call; answers with `answer`, or, without one, only when the engine stops (a call under way). */
class FakeTools implements ToolExecutor {
  calls: { step: ToolStep; values: Map<string, ArgValue> }[] = [];
  /** Where a fake records its calls (`losingOnce`). */
  db?: Db;
  /** The signal each call got: aborted when its call is cut. */
  signals: AbortSignal[] = [];
  constructor(private readonly answer?: (values: Map<string, ArgValue>) => Awaited<ReturnType<ToolExecutor["run"]>>) {}
  run(_run: unknown, step: ToolStep, values: Map<string, ArgValue>, signal: AbortSignal, _stepRunId?: string): ReturnType<ToolExecutor["run"]> {
    this.calls.push({ step, values });
    this.signals.push(signal);
    if (this.answer) return Promise.resolve(this.answer(values));
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ ok: false, error: "cancelled" })));
  }
}

async function setup(def: (agentId: string) => WorkflowDef, toolSteps?: ToolExecutor) {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(
    await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "acceptEdits", model: "opus" }, { context }),
  );
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
  // `create_repository(name)`, for Tool steps (`toolId: "tool_gh"`).
  await context.db.insert(tools).values({
    id: "tool_gh",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "GitHub",
    kind: "http",
    url: "https://mcp.example.com/",
    transport: "streamable-http",
    actions: [{ name: "create_repository", description: "", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } }],
  });
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def: def(agent.id) }, { context });
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter, undefined, undefined, toolSteps);
  onTestFinished(() => engine.stop());
  let seq = 0;
  /** Delivers an event as the runner would, numbered like the hub does. */
  const emit = (sessionId: string, event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  return { context, runnerId, harness, agent, workflow, adapter, engine, emit };
}

test("a workflow's conversation override applies only to its chat node", async () => {
  const s = await setup(chatThenStep);
  const input = { harnessId: s.harness.id, model: "sonnet", effort: "low" } as const;
  const { runId } = await call(router.runs.start, { workflowId: s.workflow.id, chatSelection: input }, { context: { ...s.context, engine: s.engine } });
  expect(s.adapter.starts[0]?.harness).toMatchObject({ id: s.harness.id, model: "sonnet", effort: "low" });
  const rows = await s.context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
  expect(rows.find((x) => x.nodeId === "n_chat")?.chatSelection).toEqual(input);
  expect(rows.find((x) => x.nodeId === "n_plan")?.chatSelection).toBeNull();
});

const chatThenStep = (agentId: string): WorkflowDef => ({
  trigger: {
    type: "manual",
    field: { id: "n_chat", key: "brief", type: "chat", label: "Brief", agentId, prompt: "Ask what to build." },
  },
  steps: [{ id: "n_plan", key: "plan", type: "agent", name: "Plan", agentId, prompt: "Plan {{brief.idea}} for {{brief.audience}}." }],
  edges: [{ from: "n_chat", to: "n_plan" }],
});

const buttonThenStep = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
  steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId, prompt: "Write a note." }],
  edges: [{ from: "n_go", to: "n_note" }],
});

/** The runner says, as its `hello` does, that it took each start `sent` holds (protocol 43): what makes a start delivered. */
const tookStarts = (engine: Engine, runnerId: string, sent: ServerToRunner[]) =>
  engine.reconcile(
    runnerId,
    sent.flatMap((m) => (m.type === "session.start" ? [{ id: m.start.sessionId, received: m.n }] : [])),
  );

/** A workflow run's session (no Job's), started on the setup's fake harness: a CLI start numbers its step's inputs. */
async function workflowSession(s: Awaited<ReturnType<typeof setup>>) {
  await s.engine.startRun(s.workflow.id);
  return s.adapter.starts.at(-1)!.start.sessionId;
}

async function runOf(engine: Engine, runId: string) {
  const [run] = await engine.db.select().from(runs).where(eq(runs.id, runId));
  const steps = await engine.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
  return { run: run!, steps: Object.fromEntries(steps.map((s) => [s.nodeId, s])) };
}

/** A chat whose first turn is under way, on a Claude Code runner. */
async function busyChat() {
  const env = await setup(chatThenStep);
  const runId = await env.engine.startRun(env.workflow.id);
  const sessionId = env.adapter.starts[0]!.start.sessionId;
  await env.emit(sessionId, { type: "turn-start", turnId: "first", interruptible: true });
  const queue = () => env.engine.db.select().from(chatQueue).where(eq(chatQueue.runId, runId)).orderBy(chatQueue.position);
  const userMessages = async () =>
    (
      await env.engine.db
        .select()
        .from(messages)
        .where(and(eq(messages.runId, runId), eq(messages.role, "user")))
        .orderBy(messages.position)
    ).map((m) => m.text);
  return { ...env, runId, sessionId, queue, userMessages };
}

test("a message sent during a turn is queued, then sent one per turn, under its own id", async () => {
  const { context, adapter, engine, emit, runId, sessionId, runnerId, queue, userMessages } = await busyChat();
  const first = await engine.sendChat(runId, "First queued");
  const second = await engine.sendChat(runId, "Second queued");
  expect(first.queuedId).toBeDefined();
  expect(adapter.sent).toEqual([]);
  expect(await userMessages()).toEqual([]);
  expect((await call(router.runs.get, { runId }, { context })).queue.map((q) => [q.id, q.state, q.text])).toEqual([
    [first.queuedId, "pending", "First queued"],
    [second.queuedId, "pending", "Second queued"],
  ]);
  await emit(sessionId, { type: "turn-end", turnId: "first" });
  await vi.waitFor(() => expect(adapter.sent).toEqual([[sessionId, "First queued"]]));
  const [message] = await engine.db.select().from(messages).where(eq(messages.text, "First queued"));
  expect(message!.id).toBe(first.queuedId);
  expect((await queue()).map((q) => q.state)).toEqual(["dispatched", "pending"]);
  // A replayed turn-end, and a send while the next item still waits, deliver nothing twice.
  await engine.onHarnessEvent(sessionId, { type: "turn-end", turnId: "first" }, { runnerId, seq: 1 });
  await engine.sendChat(runId, "Third queued");
  expect(await userMessages()).toEqual(["First queued"]);
  await emit(sessionId, { type: "turn-start", turnId: "second", interruptible: true });
  await emit(sessionId, { type: "turn-end", turnId: "second" });
  await vi.waitFor(() => expect(adapter.sent.map(([, text]) => text)).toEqual(["First queued", "Second queued"]));
  await emit(sessionId, { type: "turn-start", turnId: "third", interruptible: true });
  await emit(sessionId, { type: "turn-end", turnId: "third" });
  await vi.waitFor(() => expect(adapter.sent.map(([, text]) => text)).toEqual(["First queued", "Second queued", "Third queued"]));
  expect(await userMessages()).toEqual(["First queued", "Second queued", "Third queued"]);
  expect((await call(router.runs.get, { runId }, { context })).queue).toEqual([]);
});

test("an edit or a removal and the dispatch of a queued message have one winner", async () => {
  const { context, adapter, engine, emit, runId, sessionId, userMessages } = await busyChat();
  const { queuedId: kept } = await engine.sendChat(runId, "Draft");
  const { queuedId: dropped } = await engine.sendChat(runId, "Never mind");
  await call(router.runs.editQueued, { runId, queuedId: kept!, text: "Edited" }, { context });
  await call(router.runs.removeQueued, { runId, queuedId: dropped! }, { context });
  await emit(sessionId, { type: "turn-end", turnId: "first" });
  await vi.waitFor(() => expect(adapter.sent).toEqual([[sessionId, "Edited"]]));
  // Once dispatched, it is the conversation's: neither changes it.
  await expect(call(router.runs.editQueued, { runId, queuedId: kept!, text: "Too late" }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(call(router.runs.removeQueued, { runId, queuedId: kept! }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(call(router.runs.editQueued, { runId, queuedId: dropped!, text: "Back" }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await userMessages()).toEqual(["Edited"]);
  // Racing the turn's end: the edit lands before the dispatch (sent edited) or loses to it (refused, sent as it was).
  await emit(sessionId, { type: "turn-start", turnId: "second", interruptible: true });
  const { queuedId: raced } = await engine.sendChat(runId, "Original");
  const [edit] = await Promise.allSettled([
    call(router.runs.editQueued, { runId, queuedId: raced!, text: "Raced edit" }, { context }),
    emit(sessionId, { type: "turn-end", turnId: "second" }),
  ]);
  await vi.waitFor(() => expect(adapter.sent).toHaveLength(2));
  expect(adapter.sent[1]![1]).toBe(edit.status === "fulfilled" ? "Raced edit" : "Original");
  expect(await userMessages()).toEqual(["Edited", adapter.sent[1]![1]]);
});

test.each(["claude-code", "codex"] as const)("send now steers a pending queued message into the running %s turn over the runner protocol", async (kind) => {
  const { context, harness, workflow, runnerId } = await setup(chatThenStep);
  if (kind === "codex") await context.db.update(harnessesTable).set({ kind, permissionMode: "default" }).where(eq(harnessesTable.id, harness.id));
  const sent: ServerToRunner[] = [];
  const engine = new Engine(context.db, new CliHarnessAdapter(context.db, recordingHub(sent)));
  onTestFinished(() => engine.stop());
  let seq = 0;
  const emit = (event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const sessionId = (sent[0] as Extract<ServerToRunner, { type: "session.start" }>).start.sessionId;
  // The runner takes each input as it comes, and says so before anything it causes (protocol 43).
  await emit({ type: "received", n: 1 });
  await emit({ type: "turn-start", turnId: "first", interruptible: true });
  const { queuedId: later } = await engine.sendChat(runId, "Later");
  const { queuedId: now } = await engine.sendChat(runId, "Also this");
  await engine.steerQueued(runId, now!);
  const sends = () => sent.filter((m) => m.type === "session.send");
  await vi.waitFor(() => expect(sends()).toEqual([{ type: "session.send", sessionId, n: 2, text: "Also this", steer: { turnId: "first", requestId: now } }]));
  const item = async (id: string) => (await context.db.select().from(chatQueue).where(eq(chatQueue.id, id)))[0]!;
  expect((await item(now!)).state).toBe("steering");
  await emit({ type: "received", n: 2 });
  await emit({ type: "steer-result", turnId: "first", requestId: now!, outcome: "steered" });
  expect(await item(now!)).toMatchObject({ state: "dispatched", ackedAt: expect.any(Date) });
  // The one waiting before it goes at the turn's end, as any message.
  expect((await item(later!)).state).toBe("pending");
  await emit({ type: "turn-end", turnId: "first" });
  await vi.waitFor(() =>
    expect(sends().map((m) => [m.text, m.steer])).toEqual([
      ["Also this", { turnId: "first", requestId: now }],
      ["Later", undefined],
    ]),
  );
  // Claude Code takes it by cutting the running tools; Codex beside them.
  const chat = (await call(router.runs.get, { runId }, { context })).steps.find((s) => s.interactive)!;
  expect(chat.steering).toEqual({ interruptsTools: kind === "claude-code" });
});

test.each(["claude-code", "codex"] as const)("a message answers every approval %s waits on, and joins the turn they held", async (kind) => {
  const { context, harness, workflow, runnerId } = await setup(chatThenStep);
  if (kind === "codex") await context.db.update(harnessesTable).set({ kind, permissionMode: "default" }).where(eq(harnessesTable.id, harness.id));
  const sent: ServerToRunner[] = [];
  const engine = new Engine(context.db, new CliHarnessAdapter(context.db, recordingHub(sent)));
  onTestFinished(() => engine.stop());
  let seq = 0;
  const emit = (event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const sessionId = (sent[0] as Extract<ServerToRunner, { type: "session.start" }>).start.sessionId;
  await emit({ type: "received", n: 1 });
  await emit({ type: "turn-start", turnId: "first", interruptible: true });
  const earlier = await engine.sendChat(runId, "Written before they asked");
  const ask = (questionId: string, message: string) =>
    emit({ type: "question", questionId, payload: { kind: "permission", toolName: "request_approval", input: { message }, canAlwaysAllow: false } });
  await ask("r1", "Add a clerk?");
  await ask("r2", "Add a typist?");
  await ask("r3", "Add a cook?");
  const asked = () => context.db.select().from(questions).where(eq(questions.runId, runId)).orderBy(questions.createdAt, questions.id);
  const byRunner = async (id: string) => (await asked()).find((q) => q.runnerQuestionId === id)!;
  // One answered from the Inbox just before stays as it was answered.
  const person = { type: "user" as const, userId: context.ownerId };
  await engine.answer((await byRunner("r3")).id, { kind: "permission", decision: "allow" }, person);
  await engine.replyChat(runId, { text: "x".repeat(9000), attachmentIds: [], continueChat: false, answers: (await asked()).map((q) => q.id) });
  const inputs = () => sent.flatMap((m) => (m.type === "session.answer" ? [m.answer as unknown] : m.type === "session.send" ? [m.text.slice(0, 5)] : []));
  const denied = { kind: "permission", decision: "deny", message: REPLIED };
  const allowed = { kind: "permission", decision: "allow" };
  // Claude Code's turn is cut by a message joining it, so its answers go first; Codex has the message before it goes on.
  await vi.waitFor(() => expect(inputs()).toEqual(kind === "codex" ? ["xxxxx", allowed, denied, denied] : [allowed, denied, denied, "xxxxx"]));
  expect((await byRunner("r1")).answeredBy).toEqual({ ...person, replied: true });
  expect((await byRunner("r3")).answeredBy).toEqual(person);
  const steer = sent.find((m) => m.type === "session.send");
  expect(steer).toMatchObject({ steer: { turnId: "first" } });
  // What was written before they asked answers nothing: it still waits for the turn's end.
  const [waiting] = await context.db.select().from(chatQueue).where(eq(chatQueue.id, earlier.queuedId!));
  expect(waiting!.state).toBe("pending");
});

test("a message that names no approval, or while a question waits too, approves and cuts nothing", async () => {
  const { context, engine, emit, runId, sessionId, queue, adapter } = await busyChat();
  const ask = (questionId: string, payload: Extract<Parameters<typeof emit>[1], { type: "question" }>["payload"]) =>
    emit(sessionId, { type: "question", questionId, payload });
  await ask("r1", { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false });
  await ask("r2", { kind: "choice", questions: [{ question: "Which?", header: "Which", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }] });
  const status = async (): Promise<Record<string, typeof questions.$inferSelect>> =>
    Object.fromEntries((await context.db.select().from(questions).where(eq(questions.runId, runId))).map((q) => [q.runnerQuestionId, q]));
  await engine.sendChat(runId, "Written before the card showed");
  expect(Object.values(await status()).map((q) => q.status)).toEqual(["pending", "pending"]);
  const all = Object.values(await status()).map((q) => q.id);
  await engine.replyChat(runId, { text: "Not that folder", attachmentIds: [], continueChat: false, answers: all });
  expect(await status()).toMatchObject({ r1: { status: "answered", answer: { decision: "deny" } }, r2: { status: "pending" } });
  // The question still holds the turn: the message waits, and none is lost.
  expect(adapter.steers).toEqual([]);
  expect((await queue()).map((q) => [q.state, q.text])).toEqual([
    ["pending", "Written before the card showed"],
    ["pending", "Not that folder"],
  ]);
});

test.each([
  ["steered", "before"],
  ["steered", "after"],
  ["queued", "before"],
] as const)("a steer whose result is %s %s the turn's end is delivered once, and the next item waits for it", async (outcome, order) => {
  const { adapter, engine, emit, runId, sessionId, userMessages } = await busyChat();
  await engine.sendChat(runId, "Next");
  const { queuedId: now } = await engine.sendChat(runId, "Now");
  await engine.steerQueued(runId, now!);
  await vi.waitFor(() => expect(adapter.steers).toEqual([[sessionId, "first", now, "Now"]]));
  await emit(sessionId, { type: "steer-result", turnId: "first", requestId: now!, outcome });
  if (outcome === "steered") {
    if (order === "after") await emit(sessionId, { type: "steer-result", turnId: "first", requestId: now!, outcome });
    await emit(sessionId, { type: "turn-end", turnId: "first" });
  } else {
    // The harness holds it as its next message and reports no end of the turn it missed: the
    // next item waits for the end of the turn it starts.
    await emit(sessionId, { type: "turn-start", turnId: "second", interruptible: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(adapter.sent).toEqual([]);
    await emit(sessionId, { type: "turn-end", turnId: "second" });
  }
  await vi.waitFor(() => expect(adapter.sent).toEqual([[sessionId, "Next"]]));
  expect(adapter.steers).toHaveLength(1);
  expect(await userMessages()).toEqual(["Now", "Next"]);
});

test("a steer whose result arrives after the turn's end still lets the next item go", async () => {
  const { adapter, engine, emit, runId, sessionId } = await busyChat();
  await engine.sendChat(runId, "Next");
  const { queuedId: now } = await engine.sendChat(runId, "Now");
  await engine.steerQueued(runId, now!);
  await emit(sessionId, { type: "turn-end", turnId: "first" });
  // Not known yet whether it joined that turn: the next item waits.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(adapter.sent).toEqual([]);
  await emit(sessionId, { type: "steer-result", turnId: "first", requestId: now!, outcome: "steered" });
  await vi.waitFor(() => expect(adapter.sent).toEqual([[sessionId, "Next"]]));
});

test("a steer claimed before a restart that never reached the runner goes again as that steer while its turn runs, and the queue moves on", async () => {
  const { adapter, engine, emit, runId, sessionId, runnerId } = await busyChat();
  await engine.sendChat(runId, "Next");
  const { queuedId: now } = await engine.sendChat(runId, "Now");
  // What the written start asks for has gone: only the steer's own pass runs before the restart is forged.
  await engine.idle();
  adapter.online = false;
  await engine.steerQueued(runId, now!);
  await vi.waitFor(() => expect(adapter.steers).toHaveLength(1));
  // As a restart between the claim and the write leaves it: claimed, never written.
  await engine.db.update(chatQueue).set({ state: "steering" }).where(eq(chatQueue.id, now!));
  adapter.online = true;
  // The live session is reconciled: what it never got is sent again, as the steer it was, into the turn still running.
  await engine.reconcile(runnerId, [sessionId]);
  await vi.waitFor(() =>
    expect(adapter.steers).toEqual([
      [sessionId, "first", now, "Now"],
      [sessionId, "first", now, "Now"],
    ]),
  );
  expect(adapter.sent).toEqual([]);
  await emit(sessionId, { type: "steer-result", turnId: "first", requestId: now!, outcome: "steered" });
  await emit(sessionId, { type: "turn-end", turnId: "first" });
  await vi.waitFor(() => expect(adapter.sent).toEqual([[sessionId, "Next"]]));
  expect(adapter.steers).toHaveLength(2);
});

test("a Codex steer its lost session never settled is sent again, as any message, once", async () => {
  const { context, adapter, engine, emit, harness, workflow, runnerId } = await setup(chatThenStep);
  await context.db.update(harnessesTable).set({ kind: "codex", permissionMode: "default" }).where(eq(harnessesTable.id, harness.id));
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  await emit(sessionId, { type: "cli-session", cliSessionId: "cli_saved" });
  await emit(sessionId, { type: "turn-start", turnId: "first", interruptible: true });
  const { queuedId: now } = await engine.sendChat(runId, "Now");
  await engine.steerQueued(runId, now!);
  await vi.waitFor(async () => expect((await engine.db.select().from(messages).where(eq(messages.id, now!)))[0]!.deliveredAt).not.toBeNull());
  await engine.reconcile(runnerId, []);
  const [item] = await engine.db.select().from(chatQueue).where(eq(chatQueue.id, now!));
  expect(item).toMatchObject({ state: "dispatched", ackedAt: null });
  // The resume carries what Codex may never have taken, and nothing sends it again after.
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  expect(adapter.starts[1]!.start.prompt).toContain("The owner wrote: Now");
  await emit(sessionId, { type: "turn-start", turnId: "resumed", interruptible: true });
  await emit(sessionId, { type: "turn-end", turnId: "resumed" });
  expect((await engine.db.select().from(chatQueue).where(eq(chatQueue.id, now!)))[0]!.ackedAt).not.toBeNull();
  expect(adapter.sent).toEqual([]);
  expect(adapter.steers).toHaveLength(1);
});

test.each([1, 2, 3])("send now, an edit, a removal and the turn's end have one winner (round %i)", async () => {
  const { context, adapter, engine, emit, runId, sessionId } = await busyChat();
  const { queuedId } = await engine.sendChat(runId, "Original");
  const [steer, edit, remove] = await Promise.allSettled([
    engine.steerQueued(runId, queuedId!),
    call(router.runs.editQueued, { runId, queuedId: queuedId!, text: "Edited" }, { context }),
    call(router.runs.removeQueued, { runId, queuedId: queuedId! }, { context }),
    emit(sessionId, { type: "turn-end", turnId: "first" }),
  ]);
  const deliveries = () => adapter.steers.length + adapter.sent.length;
  const written = async () => engine.db.select().from(messages).where(eq(messages.id, queuedId!));
  if (remove.status === "fulfilled") {
    expect(steer.status).toBe("rejected");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(deliveries()).toBe(0);
    expect(await written()).toEqual([]);
  } else {
    await vi.waitFor(() => expect(deliveries()).toBe(1));
    expect(adapter.steers).toHaveLength(steer.status === "fulfilled" ? 1 : 0);
    const [message] = await written();
    expect(message!.text).toBe(edit.status === "fulfilled" ? "Edited" : "Original");
  }
});

test("send now is refused, leaving the item queued, when no turn runs or the message calls a skill", async () => {
  const { context, adapter, engine, emit, runId, sessionId, queue } = await busyChat();
  const { queuedId: skill } = await engine.sendChat(runId, "/review it");
  const { queuedId: plain } = await engine.sendChat(runId, "Plain");
  await engine.db.update(chatQueue).set({ skillId: "skill_x" }).where(eq(chatQueue.id, skill!));
  // A skill may replace the session: it waits for the turn's end.
  await expect(call(router.runs.steerQueued, { runId, queuedId: skill! }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  await call(router.runs.removeQueued, { runId, queuedId: skill! }, { context });
  // The turn just ended, before its event was applied: nothing to steer into.
  await engine.db.update(stepRuns).set({ turnStatus: "idle" }).where(eq(stepRuns.sessionId, sessionId));
  await expect(call(router.runs.steerQueued, { runId, queuedId: plain! }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await queue()).map((q) => q.state)).toEqual(["removed", "pending"]);
  await emit(sessionId, { type: "turn-end", turnId: "first" });
  await vi.waitFor(() => expect(adapter.sent).toEqual([[sessionId, "Plain"]]));
  expect(adapter.steers).toEqual([]);
  // Sent, it can't be sent now again.
  await expect(engine.steerQueued(runId, plain!)).rejects.toMatchObject({ code: "NOT_PENDING" });
});

test("a queued message takes its files for the Job, and gives them back when removed", async () => {
  const { context, engine, runId } = await busyChat();
  await engine.db.insert(attachments).values({
    id: "att_q",
    workspaceId: context.workspaceId,
    ownerId: context.ownerId,
    name: "notes.txt",
    mime: "application/octet-stream",
    size: 3,
    image: false,
  });
  const { queuedId } = await engine.sendChat(runId, "With a file", undefined, ["att_q"]);
  const file = async () => (await engine.db.select().from(attachments).where(eq(attachments.id, "att_q")))[0]!;
  expect((await file()).jobId).toBe(runId);
  await call(router.runs.removeQueued, { runId, queuedId: queuedId! }, { context });
  expect((await file()).jobId).toBeNull();
});

test("queued messages of a stopped chat fail, saying why; a failed one can be removed", async () => {
  const { context, engine, runId } = await busyChat();
  const { queuedId } = await engine.sendChat(runId, "Later");
  await engine.stopRun(runId);
  const [item] = (await call(router.runs.get, { runId }, { context })).queue;
  expect(item).toMatchObject({ id: queuedId, state: "failed" });
  expect(storedText(item!.error!)).toMatchObject({ key: "engine.chatOver" });
  await call(router.runs.removeQueued, { runId, queuedId: queuedId! }, { context });
  expect((await call(router.runs.get, { runId }, { context })).queue).toEqual([]);
});

test("a queued message survives a restart and goes once its chat is idle", async () => {
  const { context, adapter, engine, runId, sessionId } = await busyChat();
  const { queuedId } = await engine.sendChat(runId, "After restart");
  // The turn ended before the process stopped, which then couldn't send it.
  await engine.db.update(stepRuns).set({ turnStatus: "idle", turnId: null, working: false }).where(eq(stepRuns.sessionId, sessionId));
  await engine.stop();
  const after = new FakeAdapter();
  const recovered = new Engine(context.db, after);
  onTestFinished(() => recovered.stop());
  await recovered.recover();
  await vi.waitFor(() => expect(after.sent).toEqual([[sessionId, "After restart"]]));
  expect((await engine.db.select().from(chatQueue).where(eq(chatQueue.id, queuedId!)))[0]!.state).toBe("dispatched");
  expect(adapter.sent).toEqual([]);
});

test("a cloud chat queues during its turn and sends at the turn's end", async () => {
  const { adapter, engine, runId, sessionId, queue } = await busyChat();
  await engine.db.update(stepRuns).set({ runnerId: CLOUD_SOURCE }).where(eq(stepRuns.sessionId, sessionId));
  await engine.sendChat(runId, "Cloud followup");
  await engine.idle();
  expect(adapter.sent).toEqual([]);
  await engine.onHarnessEvent(sessionId, { type: "turn-end", turnId: "first" }, { runnerId: CLOUD_SOURCE, seq: 100 });
  await vi.waitFor(() => expect(adapter.sent).toEqual([[sessionId, "Cloud followup"]]));
  expect((await queue()).map((q) => q.state)).toEqual(["dispatched"]);
});

test("chat turn activity follows ordered execution events, not slot allocation or message submission", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  const chat = async () => (await runOf(engine, runId)).steps.n_chat!;
  expect(await chat()).toMatchObject({ working: true, turnStatus: "unknown" });
  await emit(sessionId, { type: "turn-start", turnId: "turn_test", interruptible: true });
  expect((await chat()).turnStatus).toBe("running");
  const runningSeq = (await chat()).eventSeq;
  await engine.onHarnessEvent(sessionId, { type: "turn-end", turnId: "turn_test" }, { runnerId, seq: runningSeq });
  expect((await chat()).turnStatus).toBe("running");
  await emit(sessionId, { type: "turn-end", turnId: "turn_test" });
  expect((await chat()).turnStatus).toBe("idle");
  adapter.online = false;
  await engine.sendChat(runId, "Another request");
  expect((await chat()).turnStatus).toBe("idle");
  await emit(sessionId, { type: "turn-start", turnId: "turn_test", interruptible: true });
  expect((await chat()).turnStatus).toBe("running");
  await engine.stopRun(runId);
  expect(await chat()).toMatchObject({ status: "failed", turnStatus: "idle" });
  await emit(sessionId, { type: "turn-start", turnId: "turn_test", interruptible: true });
  expect((await chat()).turnStatus).toBe("idle");
});

test("chat turn activity remains separate from questions and becomes unknown after session loss", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, sessionId);
  await emit(sessionId, { type: "turn-start", turnId: "turn_test", interruptible: true });
  await emit(sessionId, { type: "question", questionId: "rq_turn", payload: { kind: "confirm-outputs", values: {} } });
  expect((await runOf(engine, runId)).steps.n_chat).toMatchObject({ status: "waiting", working: false, turnStatus: "running" });
  await emit(sessionId, { type: "turn-end", turnId: "turn_test" });
  expect((await runOf(engine, runId)).steps.n_chat).toMatchObject({ status: "waiting", turnStatus: "idle" });
  await emit(sessionId, { type: "turn-start", turnId: "turn_test", interruptible: true });
  await engine.reconcile(runnerId, []);
  expect((await runOf(engine, runId)).steps.n_chat!.turnStatus).toBe("unknown");
  await emit(sessionId, { type: "turn-start", turnId: "turn_test", interruptible: true });
  expect((await runOf(engine, runId)).steps.n_chat!.turnStatus).toBe("running");
  await emit(sessionId, { type: "outputs-accepted", values: { idea: "test", audience: "teams" } });
  expect((await runOf(engine, runId)).steps.n_chat).toMatchObject({ status: "succeeded", turnStatus: "idle" });
});

test("a session's result where outputs are expected fails its step: only their acceptance completes it", async () => {
  const { adapter, engine, emit, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, sessionId);
  await emit(sessionId, { type: "result", text: "Done." });
  expect((await runOf(engine, runId)).steps.n_chat).toMatchObject({ status: "failed", error: stored("engine.fail.noOutputs") });
});

test("interrupt targets only the active supported turn and expires questions only after acknowledgment", async () => {
  const { adapter, engine, emit, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  const state = async () => (await runOf(engine, runId)).steps.n_chat!;
  expect(await engine.interruptChat(runId, "old")).toEqual({ outcome: "stale" });
  await emit(sessionId, { type: "turn-start", turnId: "one", interruptible: false });
  expect(await engine.interruptChat(runId, "one")).toEqual({ outcome: "stale" });
  await emit(sessionId, { type: "turn-start", turnId: "two", interruptible: true });
  await emit(sessionId, { type: "question", questionId: "rq_interrupt", payload: { kind: "confirm-outputs", values: {} } });
  adapter.online = false;
  expect(await engine.interruptChat(runId, "two")).toEqual({ outcome: "failed" });
  expect((await engine.db.select().from(questions))[0]!.status).toBe("pending");
  adapter.online = true;
  expect(await engine.interruptChat(runId, "two")).toEqual({ outcome: "requested" });
  expect((await engine.db.select().from(questions))[0]).toMatchObject({ status: "expired", answer: null });
  expect(await state()).toMatchObject({ status: "running", turnStatus: "running", interruptible: false, sessionId });
  expect(adapter.stops).toEqual([]);
  expect(adapter.answers).toEqual([]);
  await emit(sessionId, { type: "turn-end", turnId: "one" });
  expect((await state()).turnStatus).toBe("running");
  await emit(sessionId, { type: "turn-end", turnId: "two" });
  expect(await state()).toMatchObject({ status: "running", turnStatus: "idle", working: false, sessionId });
  await emit(sessionId, { type: "turn-start", turnId: "three", interruptible: true });
  expect(await engine.interruptChat(runId, "two")).toEqual({ outcome: "stale" });
  expect(adapter.interrupts).toEqual([
    [sessionId, "two"],
    [sessionId, "two"],
  ]);
});

test("a late interrupt acknowledgment cannot withdraw a newer turn's question", async () => {
  const { adapter, engine, emit, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  await emit(sessionId, { type: "turn-start", turnId: "old", interruptible: true });
  await emit(sessionId, { type: "question", questionId: "rq_old", payload: { kind: "confirm-outputs", values: {} } });
  let acknowledge!: (outcome: "requested") => void;
  const held = new Promise<"requested">((resolve) => {
    acknowledge = resolve;
  });
  const interrupt = vi.spyOn(adapter, "interrupt").mockImplementation(() => held);
  const requested = engine.interruptChat(runId, "old");
  await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
  // Queued native/cloud input starts its next turn without an idle event for the old one.
  await emit(sessionId, { type: "turn-start", turnId: "new", interruptible: true });
  await emit(sessionId, { type: "question", questionId: "rq_new", payload: { kind: "confirm-outputs", values: {} } });
  acknowledge("requested");
  expect(await requested).toEqual({ outcome: "requested" });
  expect((await engine.db.select().from(questions).where(eq(questions.runnerQuestionId, "rq_old")))[0]!.status).toBe("expired");
  expect((await engine.db.select().from(questions).where(eq(questions.runnerQuestionId, "rq_new")))[0]!.status).toBe("pending");
  expect((await runOf(engine, runId)).steps.n_chat).toMatchObject({ turnId: "new", interruptible: true, turnStatus: "running" });
});

test.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])("interrupted slot respects newer accepted input (new input: %s, end before acknowledgment: %s)", async (newInput, endFirst) => {
  const { adapter, engine, emit, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  await engine.sendChat(runId, "First input");
  // A runner starts the turn its input opens once it has that input: on a slower database the send lands later.
  await vi.waitFor(() => expect(adapter.sent.map(([, text]) => text)).toEqual(["First input"]));
  await emit(sessionId, { type: "turn-start", turnId: "first", interruptible: true });
  let acknowledge!: (outcome: "requested") => void;
  const held = new Promise<"requested">((resolve) => {
    acknowledge = resolve;
  });
  const interrupt = vi.spyOn(adapter, "interrupt").mockImplementation(() => held);
  const requested = engine.interruptChat(runId, "first");
  await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
  if (newInput) await engine.sendChat(runId, "New input");
  if (endFirst) await emit(sessionId, { type: "turn-end", turnId: "first" });
  acknowledge("requested");
  await requested;
  if (!endFirst) await emit(sessionId, { type: "turn-end", turnId: "first" });
  expect((await runOf(engine, runId)).steps.n_chat).toMatchObject({ turnStatus: "idle", working: newInput });
  expect((await engine.db.select().from(messages).where(eq(messages.role, "user")).orderBy(messages.position)).map((m) => m.text)).toEqual(
    newInput ? ["First input", "New input"] : ["First input"],
  );
  if (newInput) {
    // The new input reaches the harness, then the turn it opens runs, as a runner's receipt orders them.
    await engine.idle();
    expect(adapter.sent.map(([, text]) => text)).toEqual(["First input", "New input"]);
    await emit(sessionId, { type: "turn-start", turnId: "second", interruptible: true });
    await emit(sessionId, { type: "text", delta: "New answer" });
    await emit(sessionId, { type: "turn-end", turnId: "second" });
    expect((await runOf(engine, runId)).steps.n_chat).toMatchObject({ turnStatus: "idle", working: false, interruptAfterPosition: null });
  }
});

test("repeated interrupt cleanup preserves a cloud continuation queued after its turn ended", async () => {
  const { context, adapter, engine, workflow, harness } = await setup(chatThenStep);
  await context.db.update(harnessesTable).set({ maxWorking: 1 }).where(eq(harnessesTable.id, harness.id));
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  await context.db.update(stepRuns).set({ runnerId: CLOUD_SOURCE }).where(eq(stepRuns.sessionId, sessionId));
  let seq = 0;
  const cloudEvent = (event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId: CLOUD_SOURCE, seq: ++seq });
  await cloudEvent({ type: "turn-start", turnId: "first", interruptible: true });
  await engine.sendChat(runId, "Queued before Stop");
  await cloudEvent({ type: "question", questionId: "approval", payload: { kind: "confirm-outputs", values: {} } });
  const otherRun = await engine.startRun(workflow.id);
  expect((await runOf(engine, otherRun)).steps.n_chat!.working).toBe(true);
  let queuedAt: Date | null = null;
  vi.spyOn(adapter, "interrupt").mockImplementation(async () => {
    await cloudEvent({ type: "turn-end", turnId: "first" });
    expect(await engine.claimCloudTurn(sessionId)).toBe(false);
    queuedAt = (await runOf(engine, runId)).steps.n_chat!.queuedAt;
    expect(queuedAt).not.toBeNull();
    return "requested";
  });
  expect(await engine.interruptChat(runId, "first")).toEqual({ outcome: "requested" });
  expect((await runOf(engine, runId)).steps.n_chat).toMatchObject({ queuedAt, pendingAction: { kind: "deliver" }, working: false, turnStatus: "idle" });
  // A replayed acknowledgment must leave the same queue position intact too.
  await cloudEvent({ type: "interrupt-result", requestId: "replay", turnId: "first", outcome: "requested" });
  expect((await runOf(engine, runId)).steps.n_chat).toMatchObject({ queuedAt, pendingAction: { kind: "deliver" }, working: false });
  await engine.stopRun(otherRun);
  await vi.waitFor(async () => expect((await runOf(engine, runId)).steps.n_chat).toMatchObject({ working: true, queuedAt: null }));
});

test("a replayed interrupt acknowledgment withdraws only its matching turn", async () => {
  const { adapter, engine, emit, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  await emit(sessionId, { type: "turn-start", turnId: "current", interruptible: true });
  await emit(sessionId, { type: "question", questionId: "rq_replay", payload: { kind: "confirm-outputs", values: {} } });
  await emit(sessionId, { type: "interrupt-result", requestId: "int_old", turnId: "previous", outcome: "requested" });
  expect((await engine.db.select().from(questions))[0]!.status).toBe("pending");
  await emit(sessionId, { type: "interrupt-result", requestId: "int_current", turnId: "current", outcome: "requested" });
  expect((await engine.db.select().from(questions))[0]).toMatchObject({ status: "expired", answer: null });
  expect((await runOf(engine, runId)).steps.n_chat).toMatchObject({ status: "running", turnStatus: "running", interruptible: false });
});

test("a persisted interruption boundary settles a replayed turn-end without the lost acknowledgment", async () => {
  const { adapter, engine, emit, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  await engine.sendChat(runId, "Input");
  // The turn is this message's: the harness has it before it starts.
  await engine.idle();
  expect(adapter.sent).toHaveLength(1);
  await emit(sessionId, { type: "turn-start", turnId: "current", interruptible: true });
  await emit(sessionId, { type: "question", questionId: "rq_interrupted", payload: { kind: "confirm-outputs", values: {} } });
  adapter.interruptOutcome = "failed";
  expect(await engine.interruptChat(runId, "current")).toEqual({ outcome: "failed" });
  // The harness did stop; its persisted end arrives after the request timed out or the server restarted.
  await emit(sessionId, { type: "turn-end", turnId: "current" });
  expect((await engine.db.select().from(questions))[0]).toMatchObject({ status: "expired", answer: null });
  expect((await runOf(engine, runId)).steps.n_chat).toMatchObject({ working: false, turnStatus: "idle", status: "running" });
});

test.each(["requested", "stale", "failed"] as const)("native interruption awaits its correlated acknowledgment (%s)", async (outcome) => {
  const { context, adapter: fake, engine, workflow, runnerId } = await setup(chatThenStep);
  await engine.startRun(workflow.id);
  const sessionId = fake.starts[0]!.start.sessionId;
  const send = vi.fn<(runnerId: string, message: ServerToRunner) => Promise<boolean>>().mockResolvedValue(true);
  const adapter = new CliHarnessAdapter(context.db, { send } as unknown as RunnerHub);
  const pending = adapter.interrupt(sessionId, "turn_native");
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  const request = send.mock.calls[0]![1] as unknown as { requestId: string };
  expect(settled).toBe(false);
  adapter.acknowledge("different_runner", sessionId, { type: "interrupt-result", requestId: request.requestId, turnId: "turn_native", outcome });
  await Promise.resolve();
  expect(settled).toBe(false);
  adapter.acknowledge(runnerId, sessionId, { type: "interrupt-result", requestId: request.requestId, turnId: "turn_native", outcome });
  expect(await pending).toBe(outcome);
});

test("CLI sessions inherit harness effort and give agent model and effort overrides precedence", async () => {
  const { context, adapter, engine, agent, workflow, harness } = await setup(buttonThenStep);
  await call(router.harnesses.update, { ...harness, effort: "low" }, { context });
  await engine.startRun(workflow.id);
  expect(adapter.starts[0]!.harness).toMatchObject({ model: "opus", effort: "low" });
  await call(router.agents.update, { ...agent, model: "claude-sonnet-4-5", effort: "high" }, { context });
  await engine.startRun(workflow.id);
  expect(adapter.starts[1]!.harness).toMatchObject({ model: "claude-sonnet-4-5", effort: "high" });
});

test("chat run waits for outputs then starts the step with rendered prompt", async () => {
  const { adapter, engine, emit, harness, agent, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);

  expect(adapter.starts).toHaveLength(1);
  const chat = adapter.starts[0]!;
  expect(chat.harness).toEqual({ id: harness.id, runnerId: harness.runnerId, kind: "claude-code", permissionMode: "acceptEdits", model: "opus" });
  expect(chat.start).toEqual({
    sessionId: expect.stringMatching(/^ses_/),
    runKey: expect.stringMatching(new RegExp(`^${runId}-step_`)),
    systemPrompt: agent.systemPrompt,
    prompt: "Ask what to build.",
    expectedOutputs: [
      { name: "idea", type: "string" },
      { name: "audience", type: "string" },
    ],
    interactive: true,
  });

  const chatSession = chat.start.sessionId;
  await emit(chatSession, { type: "cli-session", cliSessionId: "cli_1" });
  await emit(chatSession, { type: "text", delta: "What " });
  await emit(chatSession, { type: "text", delta: "shall we build?" });
  await emit(chatSession, { type: "turn-end" });
  await engine.sendChat(runId, "A chat app for teams");
  await engine.idle();
  expect(adapter.sent).toEqual([[chatSession, "A chat app for teams"]]);
  expect(adapter.starts).toHaveLength(1);

  await emit(chatSession, { type: "outputs-accepted", values: { idea: "a chat app", audience: "teams" } });
  expect(adapter.starts).toHaveLength(2);
  // Each session gets its own folder: the runner refuses to start one in an existing folder.
  expect(adapter.starts[1]!.start.runKey).toMatch(new RegExp(`^${runId}-step_`));
  expect(adapter.starts[1]!.start.runKey).not.toBe(chat.start.runKey);
  expect(adapter.starts[1]!.start).toMatchObject({
    prompt: "Plan a chat app for teams.",
    expectedOutputs: [],
    interactive: false,
  });
  const { steps } = await runOf(engine, runId);
  expect(steps.n_chat).toMatchObject({ status: "succeeded", outputs: { idea: "a chat app", audience: "teams" }, cliSessionId: "cli_1" });
  expect(steps.n_plan).toMatchObject({ status: "running" });

  const transcript = await engine.db.select().from(messages).where(eq(messages.runId, runId)).orderBy(messages.position);
  expect(transcript.map((m) => [m.role, m.text])).toEqual([
    ["assistant", "What shall we build?"],
    ["user", "A chat app for teams"],
  ]);
});

test("step result is stored", async () => {
  const { adapter, engine, emit, workflow } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  // A button trigger completes at once.
  expect(adapter.starts).toHaveLength(1);
  const { sessionId } = adapter.starts[0]!.start;
  expect(adapter.starts[0]!.start.interactive).toBe(false);

  await emit(sessionId, { type: "result", text: "Done: the note." });
  // Delivered twice (at-least-once): handled once.
  await engine.onHarnessEvent(
    sessionId,
    { type: "result", text: "Done: the note." },
    { runnerId: (adapter.starts[0]!.harness as CliHarness).runnerId, seq: 1 },
  );
  const { run, steps } = await runOf(engine, runId);
  expect(steps.n_note).toMatchObject({ status: "succeeded", outputs: { result: "Done: the note." } });
  expect(steps.n_go).toMatchObject({ status: "succeeded" });
  expect(run.status).toBe("succeeded");
});

test("a step without expected outputs takes the agent's last message as its result, even after submit_outputs", async () => {
  const { adapter, engine, emit, workflow } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  expect(adapter.starts[0]!.start.expectedOutputs).toEqual([]);
  // A runner's Claude Code or Codex offers submit_outputs with no fields: called, it hands back nothing.
  await emit(sessionId, { type: "outputs-accepted", values: {} });
  expect((await runOf(engine, runId)).steps.n_note).toMatchObject({ status: "running" });
  await emit(sessionId, { type: "result", text: "Done: the note." });
  const { run, steps } = await runOf(engine, runId);
  expect(steps.n_note).toMatchObject({ status: "succeeded", outputs: { result: "Done: the note." } });
  expect(run.status).toBe("succeeded");
});

test("a model key its provider refused fails the step naming the runner and the command that sets it", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup(buttonThenStep);
  await engine.db.update(runners).set({ name: "build-01" }).where(eq(runners.id, runnerId));
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "error", message: MODEL_KEY_REFUSED.anthropic });
  const { steps } = await runOf(engine, runId);
  expect(steps.n_note!.status).toBe("failed");
  expect(storedText(steps.n_note!.error!)).toEqual({ key: "engine.fail.modelKeyRefused", values: { runner: "build-01", provider: "anthropic" } });
});

test("events from another runner or a replayed seq are ignored", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  await engine.onHarnessEvent(sessionId, { type: "error", message: "spoofed" }, { runnerId: "runner_other", seq: 99 });
  await emit(sessionId, { type: "text", delta: "a" });
  await engine.onHarnessEvent(sessionId, { type: "text", delta: "a" }, { runnerId, seq: 1 });
  const { run } = await runOf(engine, runId);
  expect(run.status).toBe("running");
  const transcript = await engine.db.select().from(messages).where(eq(messages.runId, runId));
  expect(transcript.map((m) => m.text)).toEqual(["a"]);
});

test("cloud record snapshots update their started tool once and survive transcript reload", async () => {
  const { adapter, engine, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  await engine.db.update(stepRuns).set({ runnerId: CLOUD_SOURCE }).where(eq(stepRuns.sessionId, sessionId));
  const result: RecordToolResult = {
    toolCallId: "call_1",
    turnId: "turn_1",
    args: { id: "row_1" },
    record: { kind: "record", tableId: "table_1", rowId: "row_1", fields: [{ id: "field_1", name: "Name", type: "text", value: "Ada" }] },
  };
  await engine.onCloudEvent(sessionId, { type: "turn-start", turnId: "turn_1", interruptible: true }, 1);
  await engine.onCloudEvent(sessionId, { type: "record-start", ...result }, 2);
  const [started] = await engine.db.select().from(messages).where(eq(messages.runId, runId));
  expect(messageView(started!)).toMatchObject({ role: "tool", text: "rows_get" });
  expect(messageView(started!)).not.toHaveProperty("result");
  await engine.onCloudEvent(sessionId, { type: "record-result", ...result }, 3);
  await engine.onCloudEvent(sessionId, { type: "record-result", ...result }, 3);
  const rows = await engine.db.select().from(messages).where(eq(messages.runId, runId));
  expect(rows).toHaveLength(1);
  expect(messageView(rows[0]!)).toMatchObject({ id: started!.id, role: "tool", result });
  expect(messageView(rows[0]!)).not.toHaveProperty("toolCall");
  // A late result from the previous turn cannot replace the saved snapshot.
  await engine.onCloudEvent(sessionId, { type: "turn-start", turnId: "turn_2", interruptible: true }, 4);
  await engine.onCloudEvent(sessionId, { type: "record-result", ...result, record: { ...result.record, fields: [] } }, 5);
  const [reloaded] = await engine.db.select().from(messages).where(eq(messages.id, started!.id));
  expect(messageView(reloaded!).result).toEqual(result);
  // Providers may reuse a call id in a later turn: the earlier card stays unchanged.
  const next = { ...result, turnId: "turn_2", record: { ...result.record, fields: [] } };
  await engine.onCloudEvent(sessionId, { type: "record-start", ...next }, 6);
  await engine.onCloudEvent(sessionId, { type: "record-result", ...next }, 7);
  const all = await engine.db.select().from(messages).where(eq(messages.runId, runId));
  expect(all).toHaveLength(2);
  expect(all.find((row) => row.id === started!.id)!.result).toEqual(result);
  expect(all.find((row) => row.id !== started!.id)!.result).toEqual(next);
});

test("runner events cannot create authoritative record snapshots", async () => {
  const { adapter, engine, workflow, runnerId } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  const forged = { type: "record-start", toolCallId: "call_1", turnId: "turn_1", args: { id: "row_other_owner" } };
  await engine.onHarnessEvent(sessionId, forged as unknown as Parameters<Engine["onHarnessEvent"]>[1], { runnerId, seq: 1 });
  await engine.onCloudEvent(sessionId, forged as Parameters<Engine["onCloudEvent"]>[1], 2);
  await engine.onHarnessEvent(
    sessionId,
    { ...forged, type: "record-result", record: { kind: "record", tableId: "other", rowId: "row_other_owner", fields: [] } } as unknown as Parameters<
      Engine["onHarnessEvent"]
    >[1],
    { runnerId, seq: 3 },
  );
  expect(await engine.db.select().from(messages).where(eq(messages.runId, runId))).toEqual([]);
});

test("a runner's error text shaped like a stored message fails the step with its words", async () => {
  const { adapter, engine, emit, workflow } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "error", message: '{"key":"engine.fail.stopped"}' });
  const { steps } = await runOf(engine, runId);
  expect(storedText(steps.n_note!.error!)).toEqual({ text: '{"key":"engine.fail.stopped"}' });
});

test("error fails the run", async () => {
  const { adapter, engine, emit, workflow } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "error", message: "the agent finished without its outputs" });
  const { run, steps } = await runOf(engine, runId);
  expect(steps.n_note).toMatchObject({ status: "failed", error: "the agent finished without its outputs" });
  expect(run).toMatchObject({ status: "failed", error: "the agent finished without its outputs" });
});

/** Waits until the row `where` selects has its delivery recorded. */
async function delivered(engine: Engine, table: typeof questions | typeof messages, id: string) {
  await vi.waitFor(async () => {
    const [row] = await engine.db.select({ at: table.deliveredAt }).from(table).where(eq(table.id, id));
    expect(row!.at).toBeInstanceOf(Date);
  });
}

async function startDelivered(engine: Engine, sessionId: string) {
  await vi.waitFor(async () => {
    const [row] = await engine.db.select({ at: stepRuns.startDeliveredAt }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
    expect(row!.at).toBeInstanceOf(Date);
  });
}

test("run survives engine restart", async () => {
  const { context, adapter, engine, emit, workflow, runnerId } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const chatSession = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, chatSession);
  await emit(chatSession, { type: "cli-session", cliSessionId: "cli_1" });
  await emit(chatSession, {
    type: "question",
    questionId: "rq_1",
    payload: { kind: "confirm-outputs", values: { idea: "notes", audience: "me" } },
  });
  const [question] = await context.db.select().from(questions).where(eq(questions.runId, runId));
  expect(question).toMatchObject({ status: "pending", placement: "chat", runnerQuestionId: "rq_1" });
  expect((await runOf(engine, runId)).run.status).toBe("waiting");

  // The app restarts: a new engine on the same database.
  const adapter2 = new FakeAdapter();
  const engine2 = new Engine(context.db, adapter2);
  onTestFinished(() => engine2.stop());
  await engine2.recover();
  // The runner comes back still running the chat: nothing to resume.
  await engine2.reconcile(runnerId, [chatSession]);
  await engine2.idle();
  expect(adapter2.starts).toEqual([]);

  await engine2.answer(question!.id, { kind: "confirm-outputs", confirmed: true });
  await engine2.idle();
  expect(adapter2.answers).toEqual([[chatSession, "rq_1", { kind: "confirm-outputs", confirmed: true }]]);
  await delivered(engine2, questions, question!.id);
  await engine2.onHarnessEvent(chatSession, { type: "outputs-accepted", values: { idea: "notes", audience: "me" } }, { runnerId, seq: 101 });
  const step = adapter2.starts[0]!.start;
  expect(step.prompt).toBe("Plan notes for me.");
  await engine2.onHarnessEvent(step.sessionId, { type: "result", text: "Planned." }, { runnerId, seq: 102 });
  expect((await runOf(engine2, runId)).run.status).toBe("succeeded");
});

test("an answer that didn't reach the runner goes to the live session once it is back", async () => {
  const { context, adapter, engine, emit, workflow, runnerId } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const chatSession = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, chatSession);
  // What the written start asks for has gone: only the answer's own sends are counted below.
  await engine.idle();
  await emit(chatSession, { type: "question", questionId: "rq_1", payload: { kind: "confirm-outputs", values: {} } });
  const [question] = await context.db.select().from(questions).where(eq(questions.runId, runId));
  adapter.online = false;
  await engine.answer(question!.id, { kind: "confirm-outputs", confirmed: true });
  await vi.waitFor(() => expect(adapter.answers).toHaveLength(1));

  adapter.online = true;
  await engine.reconcile(runnerId, [chatSession]);
  await vi.waitFor(() => expect(adapter.answers).toHaveLength(2));
  await delivered(engine, questions, question!.id);
  // Delivered: the next reconcile has nothing to resend.
  await engine.reconcile(runnerId, [chatSession]);
  await engine.idle();
  expect(adapter.answers).toHaveLength(2);
});

/** A chat whose first turn has started, in its CLI session `cli_chat`. */
async function chatting() {
  const chat = await setup(chatThenStep);
  const { context, adapter, engine, emit, agent } = chat;
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Chat.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const { sessionId } = adapter.starts[0]!.start;
  await startDelivered(engine, sessionId);
  await emit(sessionId, { type: "cli-session", cliSessionId: "cli_chat" });
  await emit(sessionId, { type: "turn-start", turnId: "first", interruptible: true });
  return { ...chat, runId, sessionId };
}

test("a runner restart leaves an idle chat asleep until its next message", async () => {
  const { adapter, engine, emit, runnerId, runId, sessionId } = await chatting();
  await emit(sessionId, { type: "text", delta: "Hello" });
  await emit(sessionId, { type: "turn-end", turnId: "first" });
  const chat = async () => (await engine.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId)))[0]!;
  const { idleSince } = await chat();
  expect(idleSince).toBeInstanceOf(Date);
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(adapter.starts).toHaveLength(1);
  expect(await chat()).toMatchObject({ turnStatus: "idle", idleSince });

  await engine.sendChat(runId, "A followup");
  await vi.waitFor(() => expect(adapter.sent).toEqual([[sessionId, "A followup"]]));
  // The fake records the send before the engine commits its delivery.
  const [followup] = await engine.db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.runId, runId), eq(messages.text, "A followup")));
  await delivered(engine, messages, followup!.id);
  await emit(sessionId, SESSION_NOT_RUNNING);
  // The resume is decided in the session's write turn, after the event is handled.
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  expect(adapter.starts[1]!.start).toMatchObject({ resumeCliSessionId: "cli_chat", prompt: expect.stringContaining("A followup") });
});

test("a chat message whose session is lost before it is marked delivered is carried by the resume", async () => {
  const { adapter, engine, emit, runId, sessionId } = await chatting();
  await emit(sessionId, { type: "turn-end", turnId: "first" });
  // The write settles only once the loss is handled, so its delivery mark comes after the loss cleared the session's.
  let release!: () => void;
  const written = new Promise<void>((resolve) => (release = resolve));
  const send = adapter.send.bind(adapter);
  vi.spyOn(adapter, "send").mockImplementationOnce(async (...args) => {
    const sent = await send(...args);
    await written;
    return sent;
  });

  await engine.sendChat(runId, "A followup");
  try {
    await vi.waitFor(() => expect(adapter.sent).toHaveLength(1));
    await emit(sessionId, SESSION_NOT_RUNNING);
  } finally {
    release();
  }
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  expect(adapter.starts[1]!.start).toMatchObject({ resumeCliSessionId: "cli_chat", prompt: expect.stringContaining("A followup") });
});

test("a session that finished while the runner was away is not resumed", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  await startDelivered(engine, sessionId);
  await emit(sessionId, { type: "cli-session", cliSessionId: "cli_1" });
  // Back online: the hub hands the backlog (the session's result) first, then reconciles.
  await emit(sessionId, { type: "result", text: "Done." });
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(adapter.starts).toHaveLength(1);
  expect((await runOf(engine, runId)).run.status).toBe("succeeded");
  // Late events of a closed step change nothing.
  await emit(sessionId, { type: "text", delta: "late" });
  await emit(sessionId, { type: "question", questionId: "rq_late", payload: { kind: "confirm-outputs", values: {} } });
  expect(await engine.db.select().from(messages).where(eq(messages.runId, runId))).toEqual([]);
  expect(await engine.db.select().from(questions).where(eq(questions.runId, runId))).toEqual([]);
});

test("runner restart while the app runs: steps resume, and a pending question's later answer reaches them", async () => {
  const { context, adapter, engine, emit, workflow, runnerId } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  await startDelivered(engine, sessionId);
  await emit(sessionId, { type: "cli-session", cliSessionId: "cli_1" });

  // The runner restarted and lost the session: it resumes from its CLI session.
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(adapter.starts).toHaveLength(2);
  expect(adapter.starts[1]!.start).toMatchObject({ sessionId, resumeCliSessionId: "cli_1", interactive: false, prompt: RESUME_PROMPT });

  // It asks a question, and the runner restarts again before the owner answers.
  await emit(sessionId, {
    type: "question",
    questionId: "rq_1",
    payload: { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false },
  });
  await startDelivered(engine, sessionId);
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(adapter.starts).toHaveLength(3);
  const resumed = adapter.starts[2]!.start.prompt;
  expect(resumed).toContain(`${UNASKED}\n<data-`);
  expect(resumed).toContain(`>\npermission to use Bash\n</data-`);
  expect(resumed).toContain(ASK_AGAIN);
  const [question] = await context.db.select().from(questions).where(eq(questions.runId, runId));
  expect(question).toMatchObject({ status: "pending", orphaned: true });

  // The answer reaches the resumed session as a message.
  await engine.answer(question!.id, { kind: "permission", decision: "allow" });
  await engine.idle();
  expect(adapter.sent).toEqual([[sessionId, "The owner allowed Bash."]]);
  expect(adapter.answers).toEqual([]);
  await delivered(engine, questions, question!.id);
  await emit(sessionId, { type: "result", text: "Listed." });
  expect((await runOf(engine, runId)).run.status).toBe("succeeded");
});

test("a lost session's resume carries the answers and chat messages it missed, then marks them delivered", async () => {
  const { context, adapter, engine, emit, workflow, runnerId } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const chatSession = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, chatSession);
  await emit(chatSession, { type: "cli-session", cliSessionId: "cli_1" });
  await emit(chatSession, {
    type: "question",
    questionId: "rq_1",
    payload: { kind: "choice", questions: [{ question: "Who for?", header: "Audience", options: [{ label: "Teams" }], multiSelect: false }] },
  });
  const [question] = await context.db.select().from(questions).where(eq(questions.runId, runId));
  adapter.online = false;
  await engine.answer(question!.id, { kind: "choice", answers: { "Who for?": "Teams" } });
  await engine.sendChat(runId, "Make it small.");
  const [chat] = await context.db.select().from(messages).where(eq(messages.runId, runId));

  // A restart of the app too: a new engine, and the runner has lost the chat.
  const later = new FakeAdapter();
  const engine2 = new Engine(context.db, later);
  onTestFinished(() => engine2.stop());
  await engine2.recover();
  await engine2.reconcile(runnerId, []);
  expect(later.answers).toEqual([]);
  expect(later.sent).toEqual([]);
  expect(later.starts).toHaveLength(1);
  expect(later.starts[0]!.start).toMatchObject({ sessionId: chatSession, resumeCliSessionId: "cli_1", interactive: true });
  expect(later.starts[0]!.start.prompt).toBe(`${RESUME_PROMPT}\n\nThe owner answered: “Who for?”: Teams.\n\nThe owner wrote: Make it small.`);
  await delivered(engine2, questions, question!.id);
  await delivered(engine2, messages, chat!.id);
});

test("a start not written yet is sent once when the runner is back, never twice", async () => {
  const { adapter, engine, workflow, runnerId } = await setup(buttonThenStep);
  adapter.online = false;
  await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  await vi.waitFor(async () => expect(await engine.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId))).toHaveLength(1));

  // Back: the start was never written, so it goes now, as it was.
  adapter.online = true;
  let release!: () => void;
  adapter.hold = new Promise((resolve) => (release = resolve));
  // Its decision settles once the start is written: held, it is not awaited yet.
  const first = engine.reconcile(runnerId, []);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  expect(adapter.starts[1]!.start).toEqual(adapter.starts[0]!.start);
  // The runner reconnects while that write is under way, and runs it: the reconcile decides after the
  // write, in the session's write turn, then finds it live, and doesn't send it again.
  const again = engine.reconcile(runnerId, [sessionId]);
  release();
  await first;
  await again;
  await engine.idle();
  expect(adapter.starts).toHaveLength(2);
});

const diamond = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
  steps: [
    { id: "n_a", key: "a", type: "agent", name: "A", agentId, prompt: "Do A." },
    { id: "n_b", key: "b", type: "agent", name: "B", agentId, prompt: "Do B." },
    { id: "n_c", key: "c", type: "agent", name: "C", agentId, prompt: "Join {{a.x}} and {{b.y}}." },
  ],
  edges: [
    { from: "n_go", to: "n_a" },
    { from: "n_go", to: "n_b" },
    { from: "n_a", to: "n_c" },
    { from: "n_b", to: "n_c" },
  ],
});

test("parallel branches start together and a join waits for both", async () => {
  const { adapter, engine, emit, workflow } = await setup(diamond);
  const runId = await engine.startRun(workflow.id);
  expect(adapter.starts.map((s) => s.start.prompt).sort()).toEqual(["Do A.", "Do B."]);
  const session = (prompt: string) => adapter.starts.find((s) => s.start.prompt === prompt)!.start.sessionId;
  expect((await runOf(engine, runId)).steps.n_c).toMatchObject({ status: "pending" });

  await emit(session("Do A."), { type: "outputs-accepted", values: { x: "left" } });
  expect(adapter.starts).toHaveLength(2);
  expect((await runOf(engine, runId)).steps.n_c).toMatchObject({ status: "pending" });

  await emit(session("Do B."), { type: "outputs-accepted", values: { y: "right" } });
  expect(adapter.starts).toHaveLength(3);
  expect(adapter.starts[2]!.start.prompt).toBe("Join left and right.");
  expect((await runOf(engine, runId)).steps.n_c).toMatchObject({ status: "running" });
});

const buttonThenTwo = (agentId: string): WorkflowDef => {
  const def = buttonThenStep(agentId);
  def.steps.push({ id: "n_more", key: "more", type: "agent", name: "More", agentId, prompt: "More." });
  def.edges.push({ from: "n_note", to: "n_more" });
  return def;
};

/** A step whose session asked a question, then was lost by the runner and resumed: its question is orphaned. */
async function orphanedQuestion(def: (agentId: string) => WorkflowDef) {
  const ctx = await setup(def);
  const runId = await ctx.engine.startRun(ctx.workflow.id);
  const { sessionId } = ctx.adapter.starts[0]!.start;
  await startDelivered(ctx.engine, sessionId);
  await ctx.emit(sessionId, { type: "cli-session", cliSessionId: "cli_1" });
  await ctx.emit(sessionId, { type: "question", questionId: "rq_1", payload: { kind: "confirm-outputs", values: {} } });
  await ctx.engine.reconcile(ctx.runnerId, []);
  const [question] = await ctx.context.db.select().from(questions).where(eq(questions.runId, runId));
  expect(question).toMatchObject({ status: "pending", orphaned: true });
  return { ...ctx, runId, sessionId, question: question! };
}

test("a step that completes expires its orphaned questions: the run isn't left waiting", async () => {
  const { engine, emit, runId, sessionId, question, adapter } = await orphanedQuestion(buttonThenTwo);
  expect((await runOf(engine, runId)).run.status).toBe("waiting");
  await emit(sessionId, { type: "result", text: "Noted." });
  const [q] = await engine.db.select().from(questions).where(eq(questions.id, question.id));
  expect(q!.status).toBe("expired");
  const { run, steps } = await runOf(engine, runId);
  expect(run.status).toBe("running");
  expect(steps.n_more!.status).toBe("running");
  // Nothing is sent to the finished session.
  await expect(engine.answer(question.id, { kind: "confirm-outputs", confirmed: true })).rejects.toMatchObject({ code: "NOT_PENDING" });
  expect(adapter.sent).toEqual([]);
});

test("a resumed session's new question replaces the orphaned ones", async () => {
  const { engine, emit, runId, sessionId, question } = await orphanedQuestion(buttonThenStep);
  await emit(sessionId, { type: "question", questionId: "rq_2", payload: { kind: "confirm-outputs", values: {} } });
  const rows = await engine.db.select().from(questions).where(eq(questions.runId, runId));
  expect(rows.map((q) => [q.runnerQuestionId, q.status]).sort()).toEqual([
    ["rq_1", "expired"],
    ["rq_2", "pending"],
  ]);
  expect(rows.find((q) => q.id === question.id)!.status).toBe("expired");
  expect((await runOf(engine, runId)).run.status).toBe("waiting");
});

test("a resumed session's new question leaves an orphaned consult pending: the consulted agent's answer still comes", async () => {
  const { context, engine, emit, sessionId, question } = await orphanedQuestion(buttonThenStep);
  await context.db
    .update(questions)
    .set({ kind: "consult", payload: { kind: "consult", agentId: "a", question: "Go ahead?" } })
    .where(eq(questions.id, question.id));
  await emit(sessionId, { type: "question", questionId: "rq_2", payload: { kind: "confirm-outputs", values: {} } });
  const [row] = await engine.db.select().from(questions).where(eq(questions.id, question.id));
  expect(row!.status).toBe("pending");
});

test("an answer racing a reconcile reaches the resumed session, never the lost one", async () => {
  const { context, adapter, engine, emit, workflow, runnerId } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  await startDelivered(engine, sessionId);
  await emit(sessionId, { type: "cli-session", cliSessionId: "cli_1" });
  await emit(sessionId, {
    type: "question",
    questionId: "rq_1",
    payload: { kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false },
  });
  const [question] = await context.db.select().from(questions).where(eq(questions.runId, runId));

  // The runner is back without the session; the owner answers while the reconcile runs.
  const reconciled = engine.reconcile(runnerId, []);
  await engine.answer(question!.id, { kind: "permission", decision: "allow" });
  await reconciled;
  await delivered(engine, questions, question!.id);
  // Not as a `session.answer` to the session the runner no longer has...
  expect(adapter.answers).toEqual([]);
  // ...but in the resume prompt, or as a message once the resumed session runs.
  expect(adapter.starts).toHaveLength(2);
  const reached = adapter.starts[1]!.start.prompt.includes("The owner allowed Bash.") || adapter.sent.some(([, t]) => t === "The owner allowed Bash.");
  expect(reached).toBe(true);
});

test("the runner saying a session isn't running resumes it instead of failing the step", async () => {
  const { adapter, engine, emit, workflow } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  await startDelivered(engine, sessionId);
  await emit(sessionId, { type: "cli-session", cliSessionId: "cli_1" });
  await emit(sessionId, SESSION_NOT_RUNNING);
  await engine.idle();
  expect(adapter.starts).toHaveLength(2);
  expect(adapter.starts[1]!.start).toMatchObject({ sessionId, resumeCliSessionId: "cli_1" });
  const { run, steps } = await runOf(engine, runId);
  expect(run.status).toBe("running");
  expect(steps.n_note!.status).toBe("running");
});

test("a start resent to a session the runner already runs doesn't fail the step", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup(buttonThenStep);
  adapter.online = false;
  const runId = await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  // The first start did arrive after all (its write was reported lost): the resend is refused.
  adapter.online = true;
  await engine.reconcile(runnerId, []);
  await emit(sessionId, SESSION_ALREADY_RUNNING);
  const { run, steps } = await runOf(engine, runId);
  expect(run.status).toBe("running");
  expect(steps.n_note).toMatchObject({ status: "running", startDeliveredAt: expect.any(Date) });
});

test("a prompt too long once filled in fails its step, and is never sent or resent", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup((agentId) => {
    const def = chatThenStep(agentId);
    (def.steps[0] as AgentStep).prompt = "Plan {{brief.idea}} and again {{brief.idea}} for {{brief.audience}}.";
    return def;
  });
  const runId = await engine.startRun(workflow.id);
  const chatSession = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, chatSession);
  await emit(chatSession, { type: "outputs-accepted", values: { idea: "x".repeat(150_000), audience: "me" } });
  await vi.waitFor(async () => expect((await runOf(engine, runId)).run.status).toBe("failed"));
  expect(adapter.starts).toHaveLength(1);
  const { run, steps } = await runOf(engine, runId);
  expect(steps.n_plan).toMatchObject({ status: "failed", error: stored("engine.fail.promptTooLong", { length: 300024, max: 200000 }) });
  expect(run.error).toBe(steps.n_plan!.error);
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(adapter.starts).toHaveLength(1);
});

test("chat sent before the start reached the runner follows the start when the runner is back", async () => {
  const { adapter, engine, workflow, runnerId } = await setup(chatThenStep);
  adapter.online = false;
  const runId = await engine.startRun(workflow.id);
  await engine.sendChat(runId, "Hello");
  await engine.idle();
  const chatSession = adapter.starts[0]!.start.sessionId;
  // Nothing is tried before the start is written.
  expect(adapter.sent).toEqual([]);
  adapter.online = true;
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(adapter.starts).toHaveLength(2);
  expect(adapter.starts[1]!.start).toEqual(adapter.starts[0]!.start);
  await vi.waitFor(() => expect(adapter.sent).toEqual([[chatSession, "Hello"]]));
  expect(adapter.log.slice(-2)).toEqual([`start:${chatSession}`, `send:${chatSession}`]);
  const [m] = await engine.db.select().from(messages).where(eq(messages.runId, runId));
  await delivered(engine, messages, m!.id);
});

test("a replayed event retries the advance that failed after it was applied", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup(buttonThenTwo);
  const runId = await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  // The result commits, then advancing fails (say the database dropped the connection).
  const advance = vi.spyOn(engine as unknown as { advance: (id: string) => Promise<void> }, "advance").mockRejectedValueOnce(new Error("down"));
  await expect(emit(sessionId, { type: "result", text: "Noted." })).rejects.toThrow("down");
  expect(adapter.starts).toHaveLength(1);
  advance.mockRestore();
  // The hub didn't ack it: the runner resends the same event, and the run goes on.
  await engine.onHarnessEvent(sessionId, { type: "result", text: "Noted." }, { runnerId, seq: 1 });
  expect(adapter.starts).toHaveLength(2);
  expect((await runOf(engine, runId)).steps.n_more!.status).toBe("running");
});

test("a session stopped for too much waiting text fails its step with the runner's error", async () => {
  const { adapter, engine, emit, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const chatSession = adapter.starts[0]!.start.sessionId;
  const message = "too much text waiting for the agent: the session was stopped";
  await emit(chatSession, { type: "error", message });
  const { steps } = await runOf(engine, runId);
  expect(steps.n_chat).toMatchObject({ status: "failed", error: message });
});

test("a lost chat resumes with what fits the prompt limit; the rest follows as messages", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const chatSession = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, chatSession);
  await emit(chatSession, { type: "cli-session", cliSessionId: "cli_1" });
  adapter.online = false;
  await engine.sendChat(runId, "a".repeat(100_000));
  await engine.sendChat(runId, "b".repeat(100_000));
  await engine.idle();
  adapter.online = true;
  adapter.sent = [];
  await engine.reconcile(runnerId, []);
  await engine.idle();
  const resumed = adapter.starts.at(-1)!.start;
  expect(resumed.resumeCliSessionId).toBe("cli_1");
  expect(resumed.prompt.length).toBeLessThanOrEqual(TEXT);
  expect(resumed.prompt).toContain("a".repeat(100_000));
  expect(resumed.prompt).not.toContain("b".repeat(1000));
  await vi.waitFor(() => expect(adapter.sent).toEqual([[chatSession, "b".repeat(100_000)]]));
  for (const m of await engine.db.select().from(messages).where(eq(messages.runId, runId))) await delivered(engine, messages, m.id);
  expect((await runOf(engine, runId)).run.status).toBe("running");
});

test("a message the runner rejected for a missing session is carried by the resume", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const chatSession = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, chatSession);
  await emit(chatSession, { type: "cli-session", cliSessionId: "cli_1" });
  await emit(chatSession, { type: "turn-end" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  // Written to the socket, so marked delivered; but the runner had lost the session.
  await engine.sendChat(runId, "Make it short");
  const [m] = await engine.db
    .select()
    .from(messages)
    .where(and(eq(messages.runId, runId), eq(messages.role, "user")));
  await delivered(engine, messages, m!.id);
  await emit(chatSession, SESSION_NOT_RUNNING);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  const resumed = adapter.starts.at(-1)!.start;
  expect(resumed.resumeCliSessionId).toBe("cli_1");
  expect(resumed.prompt).toContain("The owner wrote: Make it short");
  void runnerId;
});

test("a session lost before its CLI session id came starts again in a fresh folder", async () => {
  const { adapter, engine, workflow, runnerId } = await setup(buttonThenStep);
  await engine.startRun(workflow.id);
  const first = adapter.starts[0]!.start;
  await startDelivered(engine, first.sessionId);
  await engine.reconcile(runnerId, []);
  await engine.idle();
  const again = adapter.starts[1]!.start;
  expect(again.resumeCliSessionId).toBeUndefined();
  expect(again.runKey).not.toBe(first.runKey);
  expect(again.runKey.startsWith(first.runKey)).toBe(true);
  const [row] = await engine.db.select().from(stepRuns).where(eq(stepRuns.sessionId, first.sessionId));
  expect(row!.start!.runKey).toBe(again.runKey);
});

test("a revoked runner fails the steps on it, and no new step starts on it", async () => {
  const { context, adapter, engine, workflow, runnerId } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  await engine.runnerRevoked(runnerId);
  expect((await runOf(engine, runId)).run).toMatchObject({ status: "failed", error: stored("engine.fail.runnerRevoked") });
  await context.db.update(runners).set({ revokedAt: new Date() }).where(eq(runners.id, runnerId));
  const second = await engine.startRun(workflow.id);
  expect(adapter.starts).toHaveLength(1);
  expect((await runOf(engine, second)).run.status).toBe("failed");
});

test("signed-out runner fails the step with the sign-in message", async () => {
  const { context, adapter, engine, workflow, runnerId, harness } = await setup(buttonThenStep);
  await call(router.harnesses.update, { ...harness, kind: "codex", permissionMode: "default" }, { context });
  const reported = (clis: (typeof runners.$inferSelect)["clis"]) =>
    context.db.update(runners).set({ clis, lastSeenAt: new Date() }).where(eq(runners.id, runnerId));

  await reported({ claude: "2.1.0" });
  const missing = await engine.startRun(workflow.id);
  expect((await runOf(engine, missing)).run).toMatchObject({ status: "failed", error: stored("engine.fail.codexMissing", { runner: "Workstation" }) });

  await reported({ codex: { version: "0.166.0", signedIn: false } });
  const signedOut = await engine.startRun(workflow.id);
  expect((await runOf(engine, signedOut)).run).toMatchObject({
    status: "failed",
    error: stored("engine.fail.codexSignIn", { runner: "Workstation" }),
  });
  expect(adapter.starts).toHaveLength(0);

  // Not signed in, but its workers use the runner's own OpenAI key: offered, and receives the step.
  await reported({ codex: { version: "0.166.0", signedIn: false }, modelKeys: ["openai"] });
  await engine.startRun(workflow.id);
  expect(adapter.starts).toHaveLength(1);

  await reported({ codex: { version: "0.166.0", signedIn: true } });
  await engine.startRun(workflow.id);
  expect(adapter.starts[1]!.harness).toEqual({ id: harness.id, runnerId, kind: "codex", permissionMode: "default", model: "opus" });
});

test("a Codex step on a runner that never reported starts: the runner decides", async () => {
  const { context, adapter, engine, workflow, harness, runnerId } = await setup(buttonThenStep);
  await call(router.harnesses.update, { ...harness, kind: "codex", permissionMode: "bypassPermissions" }, { context });
  await context.db.update(runners).set({ lastSeenAt: null, clis: {} }).where(eq(runners.id, runnerId));
  await engine.startRun(workflow.id);
  expect(adapter.starts[0]!.harness).toMatchObject({ kind: "codex", permissionMode: "bypassPermissions" });
});

test("a Codex start reaches the runner as a Codex session", async () => {
  const sent: ServerToRunner[] = [];
  const hub = recordingHub(sent);
  const s = await setup(buttonThenStep);
  const adapter = new CliHarnessAdapter(s.context.db, hub);
  const start: StartParams = { sessionId: await workflowSession(s), runKey: "run-1", systemPrompt: "", prompt: "Hi", expectedOutputs: [], interactive: false };
  await adapter.start({ id: "h", runnerId: "r", kind: "codex", permissionMode: "default" }, start);
  expect(parseServerMessage(JSON.stringify(sent[0]))).toMatchObject({ type: "session.start", start: { harness: "codex", permissionMode: "default" } });
});

test("an answer too long to go as words is refused", async () => {
  const { context, adapter, engine, emit, workflow } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "question", questionId: "rq_1", payload: { kind: "confirm-outputs", values: {} } });
  const [q] = await context.db.select().from(questions).where(eq(questions.runId, runId));
  await expect(engine.answer(q!.id, { kind: "confirm-outputs", confirmed: false, feedback: "x".repeat(TEXT) })).rejects.toMatchObject({ code: "INVALID" });
  const [still] = await context.db.select().from(questions).where(eq(questions.id, q!.id));
  expect(still!.status).toBe("pending");
});

test("a runner back without the session: what was written after its last activity is carried by the resume", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const chatSession = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, chatSession);
  await emit(chatSession, { type: "cli-session", cliSessionId: "cli_1" });
  await emit(chatSession, { type: "turn-end" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  // Written to the socket, then the runner restarted before the CLI read it.
  await engine.sendChat(runId, "Make it short");
  const [m] = await engine.db
    .select()
    .from(messages)
    .where(and(eq(messages.runId, runId), eq(messages.role, "user")));
  await delivered(engine, messages, m!.id);
  await engine.reconcile(runnerId, []);
  await engine.idle();
  const resumed = adapter.starts.at(-1)!.start;
  expect(resumed.resumeCliSessionId).toBe("cli_1");
  expect(resumed.prompt).toContain("The owner wrote: Make it short");
});

test("run uses the version current at start", async () => {
  const { context, adapter, engine, workflow, agent } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  const next = buttonThenStep(agent.id);
  (next.steps[0] as AgentStep).prompt = "Write a poem.";
  next.steps.push({ id: "n_more", key: "more", type: "agent", name: "More", agentId: agent.id, prompt: "More." });
  next.edges.push({ from: "n_note", to: "n_more" });
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def: next }, { context });

  const first = adapter.starts[0]!.start;
  expect(first.prompt).toBe("Write a note.");
  await engine.onHarnessEvent(first.sessionId, { type: "result", text: "ok" }, { runnerId: (adapter.starts[0]!.harness as CliHarness).runnerId, seq: 1 });
  // The edit added a step, but this run started on the version without it.
  expect(adapter.starts).toHaveLength(1);
  expect((await runOf(engine, runId)).run.status).toBe("succeeded");

  const second = await engine.startRun(workflow.id);
  expect(adapter.starts[1]!.start).toMatchObject({ runKey: expect.stringMatching(new RegExp(`^${second}-`)), prompt: "Write a poem." });
});

test("a job cannot dispatch to the same owner's runner in another workspace", async () => {
  const { context, engine, adapter, runnerId, agent, harness } = await setup(buttonThenStep);
  const { id: triggerId } = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Start", instructions: "Begin.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  // Inconsistent on purpose: a database whose keys don't carry the workspace lets the agent leave its
  // trigger and harness behind, and only the engine's workspace checks refuse to run it then.
  await context.db.insert(workspaces).values({ id: "sibling", organizationId: context.organizationId });
  await context.db.update(agentsTable).set({ workspaceId: "sibling" }).where(eq(agentsTable.id, agent.id));
  const runId = await engine.startJob(triggerId, context.ownerId);
  expect((await runOf(engine, runId)).run.status).toBe("failed");
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(adapter.starts).toHaveLength(0);

  const secret = "s".repeat(43);
  const { code } = await requestPairing(context.db, secret, { name: "box", os: "linux", arch: "x64", version: "0" }, null);
  await approvePairing(
    context.db,
    context.ownerId,
    { code, name: "Second machine", enroll: false },
    { organizationId: context.organizationId, workspaceId: "sibling" },
  );
  const paired = await collectAccepted(context.db, secret);
  if (paired.status !== "paired") throw new Error("not paired");
  // The agent's harness and runner of its own workspace.
  await context.db.update(harnessesTable).set({ runnerId: paired.runnerId, workspaceId: "sibling" }).where(eq(harnessesTable.id, harness.id));
  const next = await engine.startJob(triggerId, context.ownerId);
  expect(adapter.starts[0]!.harness).toMatchObject({ runnerId: paired.runnerId });
  await engine.onHarnessEvent(adapter.starts[0]!.start.sessionId, { type: "result", text: "done" }, { runnerId: paired.runnerId, seq: 1 });
  expect((await runOf(engine, next)).run.status).toBe("succeeded");
});

test("reconnecting does not deliver an offline session whose workspace differs from the runner", async () => {
  const { context, engine, adapter, runnerId, workflow } = await setup(buttonThenStep);
  adapter.online = false;
  const runId = await engine.startRun(workflow.id);
  expect(adapter.starts).toHaveLength(1);
  // Inconsistent on purpose: a database whose keys don't carry the workspace lets the run leave its
  // steps and runner behind, and only the reconnect's workspace check refuses to deliver it then.
  await context.db.insert(workspaces).values({ id: "sibling", organizationId: context.organizationId });
  await context.db.update(runs).set({ workspaceId: "sibling" }).where(eq(runs.id, runId));
  const sessionId = adapter.starts[0]!.start.sessionId;
  await engine.onHarnessEvent(sessionId, { type: "result", text: "done" }, { runnerId, seq: 1 });
  expect((await runOf(engine, runId)).run.status).toBe("running");
  adapter.online = true;
  await engine.reconcile(runnerId, [sessionId]);
  await engine.idle();
  expect(adapter.starts).toHaveLength(1);
  expect((await runOf(engine, runId)).run.status).toBe("failed");
  expect(adapter.stops).toContain(sessionId);
});

test("jobs keep the source workspace when the resource owner changes organizations", async () => {
  const { context, engine, workflow, agent } = await setup(buttonThenStep);
  const { id: triggerId } = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Start", instructions: "Begin.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await context.db.delete(organizationMembers).where(eq(organizationMembers.userId, context.ownerId));
  await context.db.insert(organizations).values({ id: "another-org" });
  await context.db.insert(workspaces).values({ id: "another-workspace", organizationId: "another-org" });
  await context.db.insert(organizationMembers).values({ organizationId: "another-org", userId: context.ownerId, role: "owner" });
  const workflowRun = await engine.startRun(workflow.id);
  const agentRun = await engine.startJob(triggerId, context.ownerId);
  const placed = await context.db.select({ id: runs.id, workspaceId: runs.workspaceId }).from(runs);
  expect(placed).toHaveLength(2);
  expect(placed).toEqual(expect.arrayContaining([workflowRun, agentRun].map((id) => ({ id, workspaceId: context.workspaceId }))));
  // A new workflow goes to the only workspace the person can open now, never the one they left.
  const unscoped = await call(router.workflows.create, { name: "Unscoped" }, { context });
  expect((await context.db.select({ workspaceId: workflows.workspaceId }).from(workflows).where(eq(workflows.id, unscoped.id)))[0]!.workspaceId).toBe(
    "another-workspace",
  );
});

test("start refuses a workflow with issues", async () => {
  const { workflow, context } = await setup((agentId) => {
    const def = buttonThenStep(agentId);
    (def.steps[0] as AgentStep).prompt = "{{nobody.x}}";
    return def;
  });
  await expect(call(router.runs.start, { workflowId: workflow.id }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("the CLI adapter builds the runner's session.start from the harness, numbered, and reports the write", async () => {
  const { context, harness, engine, workflow, adapter: fake } = await setup(buttonThenStep);
  await engine.startRun(workflow.id);
  const sessionId = fake.starts[0]!.start.sessionId;
  const sent: ServerToRunner[] = [];
  let online = true;
  const adapter = new CliHarnessAdapter(
    context.db,
    recordingHub(sent, () => online),
  );
  const params: StartParams = { sessionId, runKey: "run_1", systemPrompt: "S", prompt: "P", expectedOutputs: [], interactive: false };
  expect(await adapter.start({ ...harness, kind: "claude-code", model: "opus" }, params)).toBe(true);
  expect(sent).toEqual([
    {
      type: "session.start",
      n: 1,
      start: {
        sessionId,
        harness: "claude-code",
        cwd: { mode: "per-run", runKey: "run_1" },
        systemPrompt: "S",
        prompt: "P",
        expectedOutputs: [],
        interactive: false,
        permissionMode: "acceptEdits",
        model: "opus",
        // None until sessions get their agents' skills and tools.
        skills: [],
        mcpServers: [],
      },
    },
  ]);
  // What the adapter sends is what a runner parses.
  expect(parseServerMessage(JSON.stringify(sent[0]))).toEqual(sent[0]);
  // Never received, it goes again under its number: on the runner's connection already, nothing is written.
  expect(await adapter.start({ ...harness, kind: "claude-code" }, params)).toBe(true);
  expect(sent).toHaveLength(1);
  // Nothing is numbered or written while its runner is away.
  online = false;
  expect(await adapter.start({ ...harness, kind: "claude-code" }, params, undefined, { expect: 1, carried: async () => {} })).toBe(false);
  expect(sent).toHaveLength(1);
});

test("a start whose write wasn't recorded resumes from the CLI session its events reported, not afresh", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup(buttonThenStep);
  await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  await startDelivered(engine, sessionId);
  // The server stopped between writing the start and recording it.
  await engine.db.update(stepRuns).set({ startDeliveredAt: null }).where(eq(stepRuns.sessionId, sessionId));
  // The runner restarted too: its backlog brings the CLI session id, and it no longer runs the session.
  await emit(sessionId, { type: "cli-session", cliSessionId: "cli_1" });
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(adapter.starts).toHaveLength(2);
  expect(adapter.starts[1]!.start).toMatchObject({ sessionId, resumeCliSessionId: "cli_1", prompt: RESUME_PROMPT });
});

test("a chat message is carried by the resume even if the session reported something after it was written", async () => {
  const { adapter, engine, emit, workflow, runnerId } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const chatSession = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, chatSession);
  await emit(chatSession, { type: "cli-session", cliSessionId: "cli_1" });
  await engine.sendChat(runId, "Make it small.");
  const [chat] = await engine.db.select().from(messages).where(eq(messages.runId, runId));
  await delivered(engine, messages, chat!.id);
  // Text the session sent before it read the message arrives after the message was written;
  // then the runner restarts without having read it.
  await emit(chatSession, { type: "text", delta: "Thinking..." });
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(adapter.starts).toHaveLength(2);
  expect(adapter.starts[1]!.start.prompt).toContain("The owner wrote: Make it small.");
});

/**
 * A chat on the CLI adapter (protocol 43): its writes recorded, the next input (or, with `start`, the next
 * start) held by `holdNext` until released, its session's start taken and its CLI session reported.
 */
async function numberedChat() {
  const s = await setup(chatThenStep);
  const sent: ServerToRunner[] = [];
  const base = recordingHub(sent);
  let hold: { gate: Promise<void>; reached: () => void; start: boolean } | undefined;
  const hub = {
    ...base,
    isOnline: base.isOnline,
    send: base.send,
    inputOnItsWay: base.inputOnItsWay,
    sendInput: async (runnerId: string, msg: Parameters<RunnerHub["sendInput"]>[1]) => {
      const held = hold?.start === (msg.type === "session.start") ? hold : undefined;
      if (held) {
        hold = undefined;
        held.reached();
        await held.gate;
      }
      return base.sendInput(runnerId, msg);
    },
  } as unknown as RunnerHub;
  const engine = new Engine(s.context.db, new CliHarnessAdapter(s.context.db, hub, s.context.secrets), undefined, undefined, undefined, s.context.secrets);
  onTestFinished(() => engine.stop());
  const runId = await engine.startRun(s.workflow.id);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const sessionId = (sent[0] as Extract<ServerToRunner, { type: "session.start" }>).start.sessionId;
  let seq = 0;
  const emit = (event: HarnessEvent) => engine.onHarnessEvent(sessionId, event, { runnerId: s.runnerId, seq: ++seq });
  await emit({ type: "received", n: 1 });
  await emit({ type: "cli-session", cliSessionId: "cli_1" });
  const holdNext = (start = false) => {
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const at = new Promise<void>((resolve) => (reached = resolve));
    hold = { gate, reached, start };
    return { release, reached: at };
  };
  const starts = () => sent.flatMap((m) => (m.type === "session.start" ? [m] : []));
  const row = async () => (await s.context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId)))[0]!;
  return { ...s, engine, sent, starts, emit, runId, sessionId, holdNext, row };
}

// On a numbered session, as every runner's is: the fake adapter's unnumbered sessions never hear "not running" from a real runner.
test("a chat message sent while the runner's 'not running' resumes the session goes after the resumed start", async () => {
  const s = await numberedChat();
  // The resume held until the message's pass has had the session's write turn: the order that wrote it to the lost session once.
  const resumes = (s.engine as unknown as { resumes: { resume(step: unknown, lost?: boolean): Promise<void> } }).resumes;
  const resume = resumes.resume.bind(resumes);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  resumes.resume = async (step, lost) => (await gate, resume(step, lost));
  // The message's pass, seen asked for and over.
  const delivery = (s.engine as unknown as { delivery: { ask(stepId: string): void; senders: Map<string, unknown> } }).delivery;
  const ask = delivery.ask.bind(delivery);
  let asked = false;
  delivery.ask = (stepId) => ((asked = true), ask(stepId));
  await s.emit(SESSION_NOT_RUNNING);
  await s.engine.sendChat(s.runId, "Still there?");
  await vi.waitFor(() => expect(asked && delivery.senders.size === 0).toBe(true));
  expect(s.sent.filter((m) => m.type === "session.send")).toEqual([]);
  release();
  await vi.waitFor(() => expect(s.starts()).toHaveLength(2));
  const resumed = s.starts()[1]!;
  expect(s.sent.slice(0, s.sent.indexOf(resumed)).filter((m) => m.type === "session.send")).toEqual([]);
  // In the resume's prompt, or sent after it.
  if (!resumed.start.prompt.includes("The owner wrote: Still there?")) {
    await s.emit({ type: "received", n: resumed.n });
    await vi.waitFor(() => expect(s.sent.filter((m) => m.type === "session.send").map((m) => m.text)).toEqual(["Still there?"]));
  }
});

test.each(["a hand-over", "another reconcile"] as const)(
  "a lost session that a reconcile and %s resume at once gets one new number and one start",
  async (other) => {
    const s = await numberedChat();
    const handOver = (s.engine as unknown as { handOver(stepId: string): Promise<void> }).handOver.bind(s.engine);
    const { id } = await s.row();
    // The runner restarted without it, and a slot was handed to resume it meanwhile: each decides on its own read.
    await s.context.db
      .update(stepRuns)
      .set({ working: true, pendingAction: { kind: "resume" } })
      .where(eq(stepRuns.id, id));
    // A resume past its checks waits a moment there for another one: two decided on the same row would both go on together.
    const steps = (s.engine as unknown as { resumes: Record<string, (...args: unknown[]) => Promise<unknown>> }).resumes;
    const audit = steps.auditResume!.bind(steps);
    let arrived = 0;
    let meet!: () => void;
    const met = new Promise<void>((resolve) => (meet = resolve));
    vi.spyOn(steps, "auditResume").mockImplementation(async (...args: unknown[]) => {
      if (++arrived === 2) meet();
      await Promise.race([met, new Promise((resolve) => setTimeout(resolve, 500))]);
      return audit(...args);
    });
    await Promise.all([s.engine.reconcile(s.runnerId, []), other === "a hand-over" ? handOver(id) : s.engine.reconcile(s.runnerId, [])]);
    await s.engine.idle();
    expect(s.starts().map((m) => m.n)).toEqual([1, 2]);
    expect(await s.row()).toMatchObject({ startInput: 2, inputsNumbered: 2, carryFrom: null, pendingAction: null });
  },
);

test("a resume numbers its own start where it retires the lost session's numbers, and a decider meanwhile adds no other", async () => {
  const s = await numberedChat();
  const handOver = (s.engine as unknown as { handOver(stepId: string): Promise<void> }).handOver.bind(s.engine);
  await s.engine.sendChat(s.runId, "Hi");
  await vi.waitFor(() => expect(s.sent.filter((m) => m.type === "session.send")).toEqual([expect.objectContaining({ n: 2 })]));
  // Lost before it took "Hi": its resume's start is numbered, then held on its way to the runner.
  const { release, reached } = s.holdNext(true);
  const first = s.engine.reconcile(s.runnerId, []);
  await reached;
  // One transaction gave the start its number, retired the number "Hi" had, and recorded that the start carries it.
  const [hi] = await s.context.db
    .select()
    .from(messages)
    .where(and(eq(messages.runId, s.runId), eq(messages.text, "Hi")));
  expect(hi).toMatchObject({ input: null, carriedIn: 3, deliveredAt: null });
  expect(await s.row()).toMatchObject({ startInput: 3, inputsNumbered: 3, carryFrom: null, startDeliveredAt: null, pendingAction: null });
  // Meanwhile another catch-up, and a slot handed to resume it, each decide on the session as they read it.
  await s.context.db
    .update(stepRuns)
    .set({ working: true, pendingAction: { kind: "resume" } })
    .where(eq(stepRuns.sessionId, s.sessionId));
  const again = s.engine.reconcile(s.runnerId, []);
  const handed = handOver((await s.row()).id);
  release();
  await Promise.all([first, again, handed]);
  await s.engine.idle();
  expect(s.starts().map((m) => m.n)).toEqual([1, 3]);
  expect(s.sent.filter((m) => m.type === "session.send" && m.n > 2)).toEqual([]);
  expect(await s.row()).toMatchObject({ startInput: 3, inputsNumbered: 3 });
  await s.emit({ type: "received", n: 3 });
  expect((await s.context.db.select().from(messages).where(eq(messages.id, hi!.id)))[0]!.deliveredAt).toBeInstanceOf(Date);
});

test("a resume another server decided on the session as it was before this one's numbers its start nothing", async () => {
  const s = await numberedChat();
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  // A second server on the same database, writing to the same runner: it finds the session lost first.
  const other = new Engine(
    s.context.db,
    new CliHarnessAdapter(s.context.db, recordingHub(s.sent), s.context.secrets),
    undefined,
    undefined,
    undefined,
    s.context.secrets,
  );
  onTestFinished(() => other.stop());
  let go!: () => void;
  const gate = new Promise<void>((resolve) => (go = resolve));
  let reach!: () => void;
  const decided = new Promise<void>((resolve) => (reach = resolve));
  const steps = (other as unknown as { resumes: Record<string, (...args: unknown[]) => Promise<unknown>> }).resumes;
  const audit = steps.auditResume!.bind(steps);
  // Held once it decided, past its checks in its own write turn, before its start is numbered.
  vi.spyOn(steps, "auditResume").mockImplementation(async (...args: unknown[]) => {
    reach();
    await gate;
    return audit(...args);
  });
  const stale = other.reconcile(s.runnerId, []);
  await decided;
  // This server resumes it meanwhile, under the next number.
  await s.engine.reconcile(s.runnerId, []);
  await s.engine.idle();
  expect(s.starts().map((m) => m.n)).toEqual([1, 2]);
  go();
  await stale;
  await other.idle();
  // The other's start expected the session's first: refused where it would be numbered, it goes nowhere.
  expect(s.starts().map((m) => m.n)).toEqual([1, 2]);
  expect(await s.row()).toMatchObject({ startInput: 2, inputsNumbered: 2 });
  expect(await t.metrics()).toContainEqual({
    name: "dispand.sessions.started",
    attributes: { "dispand.harness.kind": "claude-code", "dispand.result": "stopped" },
  });
});

test("a chat message whose write is under way when the session is found lost is carried by the resume", async () => {
  const s = await numberedChat();
  const { release, reached } = s.holdNext();
  await s.engine.sendChat(s.runId, "Make it small.");
  await reached;
  // Found lost with the write still under way: the resume waits for it, and its number is never received.
  const reconciled = s.engine.reconcile(s.runnerId, []);
  release();
  await reconciled;
  await s.engine.idle();
  expect(s.starts()).toHaveLength(2);
  expect(s.starts()[1]!.start.prompt).toContain("The owner wrote: Make it small.");
});

test("a chat message its lost session had received is carried again by the resume", async () => {
  const s = await numberedChat();
  await s.engine.sendChat(s.runId, "Make it small.");
  await vi.waitFor(() => expect(s.sent.filter((m) => m.type === "session.send")).toHaveLength(1));
  await s.emit({ type: "received", n: 2 });
  // Received, then lost: no event proves the CLI's transcript holds it.
  await s.engine.reconcile(s.runnerId, []);
  await s.engine.idle();
  expect(s.starts()).toHaveLength(2);
  expect(s.starts()[1]!.start.prompt).toContain("The owner wrote: Make it small.");
});

test("a chat message a resume carries is never sent on its own after that resume's start", async () => {
  const s = await numberedChat();
  // The delivery has read its row when the runner comes back without the session.
  const read = holdQuery(s.context.db, /^select .* from "messages" where \("messages"\."id" = /, "after");
  await s.engine.sendChat(s.runId, "Make it small.");
  await read.held;
  const reconciled = s.engine.reconcile(s.runnerId, []);
  read.release();
  await reconciled;
  await s.engine.idle();
  expect(s.starts()).toHaveLength(2);
  const resumed = s.starts()[1]!;
  expect(resumed.start.prompt).toContain("The owner wrote: Make it small.");
  // What went to the lost session (if anything) went before the resume's start, never after it.
  expect(s.sent.filter((m) => m.type === "session.send" && m.n > resumed.n)).toEqual([]);
});

test('a runner\'s "not running" reply resumes a session only once its current start was received', async () => {
  const s = await numberedChat();
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  // Found lost: its resume's start is written, not received yet.
  await s.engine.reconcile(s.runnerId, []);
  await s.engine.idle();
  expect(s.starts().map((m) => m.n)).toEqual([1, 2]);
  // A reply to an input written before that start: the start decides, and nothing more resumes the session.
  await s.emit(SESSION_NOT_RUNNING);
  await s.engine.idle();
  expect(s.starts()).toHaveLength(2);
  expect(await t.metrics()).toContainEqual({ name: "dispand.engine.stale_not_running", attributes: {} });
  // Once the start was received, the reply means the session is gone: it resumes.
  await s.emit({ type: "received", n: 2 });
  await s.emit(SESSION_NOT_RUNNING);
  await s.engine.idle();
  expect(s.starts().map((m) => m.n)).toEqual([1, 2, 3]);
});

test("an input is numbered only while no resume of its session is owed, and an answer only as its sender read it", async () => {
  const s = await numberedChat();
  const cli = (s.engine as unknown as { adapter: CliHarnessAdapter }).adapter;
  const [step] = await s.context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, s.sessionId));
  await s.context.db.insert(messages).values({ id: "msg_owed", ownerId: s.context.ownerId, runId: s.runId, stepRunId: step!.id, role: "user", text: "Hi" });
  const message = { table: "messages", id: "msg_owed" } as const;
  // Found lost (`unconfirm`), its resume not written yet: that resume decides what follows it.
  await s.context.db.update(stepRuns).set({ carryFrom: 1 }).where(eq(stepRuns.id, step!.id));
  expect(await cli.send(s.sessionId, "Hi", [], message)).toBe(false);
  await s.context.db.update(stepRuns).set({ carryFrom: null }).where(eq(stepRuns.id, step!.id));
  expect(await cli.send(s.sessionId, "Hi", [], message)).toBe(true);
  // An answer a resume owes as words since its sender read it: refused as an answer, taken as words.
  const answer = { kind: "permission", decision: "allow" } as const;
  await s.context.db.insert(questions).values({
    id: "q_owed",
    runId: s.runId,
    stepRunId: step!.id,
    sessionId: s.sessionId,
    runnerQuestionId: "rq_1",
    placement: "notifications",
    kind: "question",
    status: "answered",
    payload: { kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false },
    answer,
    orphaned: true,
  });
  expect(await cli.answer(s.sessionId, "rq_1", answer, undefined, { table: "questions", id: "q_owed", orphaned: false })).toBe(false);
  expect(await cli.send(s.sessionId, "The owner allowed it.", [], { table: "questions", id: "q_owed", orphaned: true })).toBe(true);
  expect(s.sent.flatMap((m) => (m.type === "session.send" ? [[m.type, m.n]] : []))).toEqual([
    ["session.send", 2],
    ["session.send", 3],
  ]);
  // Its step stopped (a Job stopped while an input was on its way): nothing more of the session is numbered.
  await s.context.db.insert(messages).values({ id: "msg_late", ownerId: s.context.ownerId, runId: s.runId, stepRunId: step!.id, role: "user", text: "Late" });
  await s.context.db.update(stepRuns).set({ status: "failed" }).where(eq(stepRuns.id, step!.id));
  expect(await cli.send(s.sessionId, "Late", [], { table: "messages", id: "msg_late" })).toBe(false);
  expect(s.sent.filter((m) => m.type === "session.send")).toHaveLength(2);
});

/** An engine whose cloud sessions run on a CloudRunner with a scripted model; CLI ones go to the fake adapter. */
async function withCloud(context: Awaited<ReturnType<typeof setup>>["context"], adapter: FakeAdapter, texts: string[]) {
  const inputs: unknown[] = [];
  const cloud = new CloudRunner(context.db, context.secrets, {
    tools: noTools,
    client: () => ({
      turn: async (input) => {
        inputs.push(input);
        const { onText } = input;
        const text = texts.shift() ?? "";
        onText(text);
        return { text, toolCalls: [], raw: null, stop: "end" };
      },
    }),
  });
  const engine = new Engine(context.db, new RoutingAdapter(context.db, adapter, cloud), cloud);
  onTestFinished(() => engine.stop());
  cloud.onEvent((sessionId, event, seq) => engine.onCloudEvent(sessionId, event, seq));
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" },
    { context },
  );
  const agent = await call(router.agents.create, { name: "Cloud writer", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
  return { engine, cloudAgent: agent, inputs };
}

test("a CLI chat continued on a cloud harness tells the cloud model the conversation so far", async () => {
  const { context, adapter, agent, runnerId, workflow } = await setup(chatThenStep);
  const { engine, cloudAgent, inputs } = await withCloud(context, adapter, ["Hello from the cloud"]);
  const runId = await engine.startRun(workflow.id);
  const old = adapter.starts[0]!.start.sessionId;
  let seq = 0;
  const say = (event: HarnessEvent) => engine.onHarnessEvent(old, event, { runnerId, seq: ++seq });
  await say({ type: "cli-session", cliSessionId: "history" });
  await say({ type: "text", delta: "Earlier answer" });
  await say({ type: "error", message: "Disconnected" });
  await call(router.agents.update, { id: agent.id, name: agent.name, harnessId: cloudAgent.harnessId, systemPrompt: agent.systemPrompt }, { context });
  await engine.sendChat(runId, "Go on in the cloud", undefined, [], true);
  await vi.waitFor(() => expect(JSON.stringify(inputs)).toContain("Go on in the cloud"));
  // One model call: the conversation is its history, with no answer of its own.
  expect(JSON.stringify(inputs[0])).toContain("You answered: Earlier answer");
  await vi.waitFor(async () => expect((await call(router.runs.get, { runId }, { context })).messages.at(-1)?.text).toBe("Hello from the cloud"));
  expect(inputs).toHaveLength(1);
});

test("a run whose agent uses a cloud harness completes through CloudRunner", async () => {
  const { context, adapter, workflow, agent } = await setup(buttonThenStep);
  const { engine, cloudAgent } = await withCloud(context, adapter, ["The note."]);
  await call(router.agents.update, { id: agent.id, name: agent.name, harnessId: cloudAgent.harnessId, systemPrompt: agent.systemPrompt }, { context });
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(async () => expect((await runOf(engine, runId)).run.status).toBe("succeeded"));
  const { steps } = await runOf(engine, runId);
  expect(steps.n_note).toMatchObject({ runnerId: CLOUD_SOURCE, outputs: { result: "The note." }, harness: { type: "cloud", kind: "openai-compatible" } });
  expect(adapter.starts).toHaveLength(0);
});

test("cloud and CLI steps in one run each go to their adapter", async () => {
  const { context, adapter, workflow } = await setup((agentId) => ({
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [
      { id: "n_cli", key: "cli", type: "agent", name: "CLI", agentId, prompt: "On the Workstation." },
      { id: "n_cloud", key: "cloud", type: "agent", name: "Cloud", agentId, prompt: "In the cloud." },
    ],
    edges: [
      { from: "n_go", to: "n_cli" },
      { from: "n_go", to: "n_cloud" },
    ],
  }));
  const { engine, cloudAgent } = await withCloud(context, adapter, ["From the cloud."]);
  const def = (await call(router.workflows.get, { id: workflow.id }, { context })).def;
  def.steps = def.steps.map((s) => (s.id === "n_cloud" ? { ...s, agentId: cloudAgent.id } : s));
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def }, { context });
  const runId = await engine.startRun(workflow.id);
  expect(adapter.starts.map((s) => s.start.prompt)).toEqual(["On the Workstation."]);
  await vi.waitFor(async () => expect((await runOf(engine, runId)).steps.n_cloud!.status).toBe("succeeded"));
  expect((await runOf(engine, runId)).run.status).toBe("running");
  // The CLI step's events still come from its runner, through this engine.
  const runnerId = (adapter.starts[0]!.harness as CliHarness).runnerId;
  await engine.onHarnessEvent(adapter.starts[0]!.start.sessionId, { type: "result", text: "From the Workstation." }, { runnerId, seq: 1 });
  const { run, steps } = await runOf(engine, runId);
  expect(run.status).toBe("succeeded");
  expect(steps.n_cli!.outputs).toEqual({ result: "From the Workstation." });
  expect(steps.n_cloud!.outputs).toEqual({ result: "From the cloud." });
});

const approval = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_chat", key: "brief", type: "chat", label: "Brief", agentId, prompt: "Ask." } },
  steps: [
    { id: "n_if", key: "if", type: "condition", name: "If", value: { type: "output", nodeId: "n_chat", name: "approved" }, op: "equals", operand: "yes" },
    { id: "n_ship", key: "ship", type: "agent", name: "Ship", agentId, prompt: "Ship it." },
    { id: "n_stop", key: "stop", type: "agent", name: "Stop", agentId, prompt: "Say no." },
  ],
  edges: [
    { from: "n_chat", to: "n_if" },
    { from: "n_if", to: "n_ship", branch: "then" },
    { from: "n_if", to: "n_stop", branch: "else" },
  ],
});

test("if/else runs the matching branch and the run succeeds", async () => {
  const { adapter, engine, emit, workflow } = await setup(approval);
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { approved: "yes" } });
  expect(adapter.starts.map((s) => s.start.prompt)).toEqual(["Ask.", "Ship it."]);
  let state = await runOf(engine, runId);
  expect(state.steps.n_if).toMatchObject({ status: "succeeded", outputs: { matched: "true" } });
  expect(state.steps.n_stop).toMatchObject({ status: "skipped" });
  expect(state.steps.n_stop!.finishedAt).not.toBeNull();
  await emit(adapter.starts[1]!.start.sessionId, { type: "result", text: "done" });
  state = await runOf(engine, runId);
  expect(state.run.status).toBe("succeeded");
});

test("a condition that can't compare fails the run with its reason", async () => {
  const { adapter, engine, emit, workflow } = await setup((agentId) => {
    const def = approval(agentId);
    def.steps[0] = { ...def.steps[0]!, op: "greater_than", operand: "3" } as WorkflowDef["steps"][number];
    return def;
  });
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { approved: "abc" } });
  const state = await runOf(engine, runId);
  expect(state.steps.n_if).toMatchObject({ status: "failed", error: stored("engine.fail.notNumber", { text: "abc" }) });
  expect(state.run).toMatchObject({ status: "failed", error: stored("engine.fail.notNumber", { text: "abc" }) });
});

/** Chat "list" gives `items` → loop "each" over it, body: "do" (`Do {{each.item}}`). */
const forEach =
  (maxIterations = 20) =>
  (agentId: string): WorkflowDef => ({
    trigger: { type: "manual", field: { id: "n_chat", key: "list", type: "chat", label: "List", agentId, prompt: "Ask." } },
    steps: [
      { id: "n_each", key: "each", type: "loop", name: "Each", list: { type: "output", nodeId: "n_chat", name: "items" }, maxIterations },
      { id: "n_do", key: "do", type: "agent", name: "Do", agentId, prompt: "Do {{each.item}}.", loopId: "n_each" },
    ],
    edges: [{ from: "n_chat", to: "n_each" }],
  });

async function bodyRows(engine: Engine, runId: string) {
  const rows = await engine.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, "n_do")));
  return rows.sort((a, b) => a.iteration - b.iteration);
}

test("each iteration's agent step gets its own session and folder", async () => {
  const { adapter, engine, emit, workflow } = await setup(forEach());
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { items: '["a","b"]' } });
  expect(adapter.starts.map((s) => s.start.prompt)).toEqual(["Ask.", "Do a."]);
  expect((await runOf(engine, runId)).steps.n_each).toMatchObject({ status: "running", sessionId: null });
  // The second iteration opens only once the first is done.
  expect((await bodyRows(engine, runId)).map((r) => r.iteration)).toEqual([1]);
  await emit(adapter.starts[1]!.start.sessionId, { type: "result", text: "did a" });
  expect(adapter.starts.map((s) => s.start.prompt)).toEqual(["Ask.", "Do a.", "Do b."]);
  const rows = await bodyRows(engine, runId);
  expect(rows.map((r) => [r.iteration, r.status])).toEqual([
    [1, "succeeded"],
    [2, "running"],
  ]);
  expect(adapter.starts[2]!.start.runKey).toBe(`${runId}-${rows[1]!.id}`);
  expect(adapter.starts[1]!.start.runKey).not.toBe(adapter.starts[2]!.start.runKey);
  await emit(adapter.starts[2]!.start.sessionId, { type: "result", text: "did b" });
  const state = await runOf(engine, runId);
  expect(state.steps.n_each).toMatchObject({
    status: "succeeded",
    outputs: { count: "2", results: JSON.stringify([{ do: { result: "did a" } }, { do: { result: "did b" } }]) },
  });
  expect(state.run.status).toBe("succeeded");
});

test("empty list skips the body", async () => {
  const { adapter, engine, emit, workflow } = await setup(forEach());
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { items: "[]" } });
  expect(await bodyRows(engine, runId)).toEqual([]);
  const state = await runOf(engine, runId);
  expect(state.steps.n_each).toMatchObject({ status: "succeeded", outputs: { count: "0", results: "[]" } });
  expect(state.run.status).toBe("succeeded");
  expect(adapter.starts).toHaveLength(1);
});

test("list over the cap fails before any iteration", async () => {
  const { adapter, engine, emit, workflow } = await setup(forEach(2));
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { items: "[1,2,3]" } });
  expect(await bodyRows(engine, runId)).toEqual([]);
  const state = await runOf(engine, runId);
  expect(state.steps.n_each).toMatchObject({ status: "failed", error: stored("engine.fail.loopTooMany", { items: 3, max: 2 }) });
  expect(state.run).toMatchObject({ status: "failed", error: stored("engine.fail.loopTooMany", { items: 3, max: 2 }) });
  expect(adapter.starts).toHaveLength(1);
});

test("a list that isn't a JSON array fails the loop", async () => {
  const { adapter, engine, emit, workflow } = await setup(forEach());
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { items: "a, b" } });
  expect((await runOf(engine, runId)).run).toMatchObject({ status: "failed", error: stored("engine.fail.loopNotList", { list: "items" }) });
});

test("a failed iteration fails its loop with the run", async () => {
  const { adapter, engine, emit, workflow } = await setup(forEach());
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { items: '["a","b"]' } });
  await emit(adapter.starts[1]!.start.sessionId, { type: "error", message: "boom" });
  const state = await runOf(engine, runId);
  expect((await bodyRows(engine, runId)).map((r) => [r.iteration, r.status])).toEqual([[1, "failed"]]);
  expect(state.steps.n_each).toMatchObject({ status: "failed", error: "boom" });
  expect(state.run).toMatchObject({ status: "failed", error: "boom" });
});

test("a run waiting in iteration 2 survives an engine restart", async () => {
  const { context, adapter, engine, emit, workflow, runnerId } = await setup(forEach());
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { items: '["a","b"]' } });
  await emit(adapter.starts[1]!.start.sessionId, { type: "result", text: "did a" });
  const second = adapter.starts[2]!.start.sessionId;
  await startDelivered(engine, second);
  await emit(second, {
    type: "question",
    questionId: "rq_1",
    payload: {
      kind: "choice",
      questions: [
        {
          question: "Go on?",
          header: "Go",
          multiSelect: false,
          options: [
            { label: "Yes", description: "" },
            { label: "No", description: "" },
          ],
        },
      ],
    },
  });
  expect((await runOf(engine, runId)).run.status).toBe("waiting");

  const adapter2 = new FakeAdapter();
  const engine2 = new Engine(context.db, adapter2);
  await engine2.recover();
  await engine2.reconcile(runnerId, [second]);
  await engine2.idle();
  expect(adapter2.starts).toEqual([]);
  const [question] = await context.db.select().from(questions).where(eq(questions.runId, runId));
  await engine2.answer(question!.id, { kind: "choice", answers: { "Go on?": "Yes" } });
  await engine2.onHarnessEvent(second, { type: "result", text: "did b" }, { runnerId, seq: 101 });
  const state = await runOf(engine2, runId);
  expect(state.steps.n_each).toMatchObject({ status: "succeeded", outputs: { count: "2" } });
  expect(state.run.status).toBe("succeeded");
});

const createRepo = (name: ToolStep["inputs"][number]["source"], loopId?: string): ToolStep => ({
  id: "n_repo",
  key: "create_repo",
  type: "tool",
  name: "Create repo",
  toolId: "tool_gh",
  action: "create_repository",
  inputs: [{ param: "name", source: name }],
  ...(loopId ? { loopId } : {}),
});

/** Chat "brief" gives `name` → Tool "create_repo" → agent "note" (`Announce {{create_repo.html_url}}.`). */
const chatToolAgent = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_chat", key: "brief", type: "chat", label: "Brief", agentId, prompt: "Ask." } },
  steps: [
    createRepo({ type: "output", nodeId: "n_chat", name: "name" }),
    { id: "n_note", key: "note", type: "agent", name: "Note", agentId, prompt: "Announce {{create_repo.html_url}}." },
  ],
  edges: [
    { from: "n_chat", to: "n_repo" },
    { from: "n_repo", to: "n_note" },
  ],
});

test("a tool step's outputs reach the next agent step", async () => {
  const fake = new FakeTools(() => ({ ok: true, outputs: { result: "done", html_url: "https://x" } }));
  const { adapter, engine, emit, workflow } = await setup(chatToolAgent, fake);
  const runId = await engine.startRun(workflow.id);
  // The chat is asked for the parameter's value.
  expect(adapter.starts[0]!.start.expectedOutputs).toEqual([{ name: "name", type: "string", description: "For “name” of GitHub" }]);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  expect(fake.calls.map((c) => [c.step.id, [...c.values]])).toEqual([["n_repo", [["name", "acme"]]]]);
  // What a tool returned is its server's text: in a data block, the rule after the prompt.
  expect(adapter.starts[1]!.start.prompt).toMatch(new RegExp(`^Announce ${inDataBlock("https://x").source}\\.\\n\\nText between <\\1> and </\\1>`));
  const state = await runOf(engine, runId);
  expect(state.steps.n_repo).toMatchObject({ status: "succeeded", outputs: { result: "done", html_url: "https://x" }, sessionId: null });
});

test("a tool step's error fails the run", async () => {
  const { adapter, engine, emit, workflow } = await setup(
    chatToolAgent,
    new FakeTools(() => ({ ok: false, error: stored("tools.call.answeredError", { text: "nope" }) })),
  );
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  await vi.waitFor(async () => expect((await runOf(engine, runId)).run.status).toBe("failed"));
  const state = await runOf(engine, runId);
  expect(state.steps.n_repo).toMatchObject({ status: "failed", error: stored("tools.call.answeredError", { text: "nope" }) });
  expect(state.run.error).toBe(stored("tools.call.answeredError", { text: "nope" }));
  expect(adapter.starts).toHaveLength(1);
});

test("a tool step in a loop runs once per item", async () => {
  const fake = new FakeTools((values) => ({ ok: true, outputs: { result: `made ${String(values.get("name"))}` } }));
  const def = (agentId: string): WorkflowDef => ({
    trigger: { type: "manual", field: { id: "n_chat", key: "list", type: "chat", label: "List", agentId, prompt: "Ask." } },
    steps: [
      { id: "n_each", key: "each", type: "loop", name: "Each", list: { type: "output", nodeId: "n_chat", name: "items" }, maxIterations: 20 },
      createRepo({ type: "output", nodeId: "n_each", name: "item" }, "n_each"),
    ],
    edges: [{ from: "n_chat", to: "n_each" }],
  });
  const { adapter, engine, emit, workflow } = await setup(def, fake);
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { items: '["a","b"]' } });
  await vi.waitFor(async () => expect((await runOf(engine, runId)).run.status).toBe("succeeded"));
  expect(fake.calls.map((c) => c.values.get("name"))).toEqual(["a", "b"]);
  expect((await runOf(engine, runId)).steps.n_each).toMatchObject({
    outputs: { count: "2", results: JSON.stringify([{ create_repo: { result: "made a" } }, { create_repo: { result: "made b" } }]) },
  });
});

test("the harness event path doesn't wait for a tool call", async () => {
  const fake = new FakeTools();
  const { adapter, engine, emit, workflow } = await setup(chatToolAgent, fake);
  const runId = await engine.startRun(workflow.id);
  // Resolves while the call is still under way.
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  expect(fake.calls).toHaveLength(1);
  expect((await runOf(engine, runId)).steps.n_repo).toMatchObject({ status: "running", startedAt: expect.any(Date) });
});

test("a tool step running at restart fails without a second call", async () => {
  const fake = new FakeTools();
  const { context, adapter, engine, emit, workflow } = await setup(chatToolAgent, fake);
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  expect(fake.calls).toHaveLength(1);
  // A stop cuts the call and writes nothing: the step is still running when Dispand comes back.
  await engine.stop();
  expect((await runOf(engine, runId)).steps.n_repo!.status).toBe("running");

  const engine2 = new Engine(context.db, new FakeAdapter(), undefined, undefined, fake);
  onTestFinished(() => engine2.stop());
  await engine2.recover();
  expect(fake.calls).toHaveLength(1);
  const state = await runOf(engine2, runId);
  expect(state.steps.n_repo).toMatchObject({ status: "failed", error: TOOL_RESTARTED });
  expect(state.run).toMatchObject({ status: "failed", error: TOOL_RESTARTED });
});

test("a call that settles after another process failed its step changes nothing", async () => {
  let settle!: () => void;
  const late = new Promise<void>((resolve) => (settle = resolve));
  const fake = new FakeTools();
  fake.run = (_ownerId, step, values) => {
    fake.calls.push({ step, values });
    return late.then(() => ({ ok: true, outputs: { result: "done", html_url: "https://x" } }));
  };
  const { context, adapter, engine, emit, workflow } = await setup(chatToolAgent, fake);
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  // A crash: another process recovers while this one's call is still under way.
  await new Engine(context.db, new FakeAdapter(), undefined, undefined, fake).recover();
  settle();
  await engine.stop();
  const state = await runOf(engine, runId);
  expect(state.steps.n_repo).toMatchObject({ status: "failed", error: TOOL_RESTARTED, outputs: null });
  expect(adapter.starts).toHaveLength(1);
});

test("a call that settles after another process put its step on waiting for a person changes nothing: the Question stands", async () => {
  let settle!: () => void;
  const late = new Promise<void>((resolve) => (settle = resolve));
  const fake = new FakeTools();
  fake.run = (_run, step, values) => {
    fake.calls.push({ step, values });
    return late.then(() => ({ ok: true, outputs: { result: "done", html_url: "https://x" } }));
  };
  const s = await setup(chatToolAgent, fake);
  const runId = await s.engine.startRun(s.workflow.id);
  await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
  const step = (await runOf(s.engine, runId)).steps.n_repo!;
  await s.context.db.insert(toolEffects).values({
    id: "eff_late",
    workspaceId: s.context.workspaceId,
    runId,
    toolId: "tool_gh",
    action: "create_repository",
    inputHash: "h",
    state: "calling",
    stepRunId: step.id,
  });
  // A crash: another process recovers while this one's call is still under way, and asks its person.
  await new Engine(s.context.db, new FakeAdapter(), undefined, undefined, fake).recover();
  expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "waiting" });
  settle();
  // Its late result lands (before this process stops, which would cut it).
  await new Promise((resolve) => setTimeout(resolve, 300));
  await s.engine.stop();
  expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "waiting", outputs: null });
  const [q] = await s.context.db.select().from(questions).where(eq(questions.runId, runId));
  expect(q).toMatchObject({ status: "pending" });
  expect(s.adapter.starts).toHaveLength(1);
});

test("'do it again' answered while a superseded attempt's call is still out runs the retry: the late result changes nothing", async () => {
  let settle!: () => void;
  const late = new Promise<void>((resolve) => (settle = resolve));
  const fake = new FakeTools();
  fake.run = (_run, step, values) => {
    fake.calls.push({ step, values });
    const outputs = { result: `call ${fake.calls.length}`, html_url: "https://x" };
    return fake.calls.length === 1 ? late.then(() => ({ ok: true, outputs })) : Promise.resolve({ ok: true, outputs });
  };
  const s = await setup(chatToolAgent, fake);
  const runId = await s.engine.startRun(s.workflow.id);
  await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
  const step = (await runOf(s.engine, runId)).steps.n_repo!;
  await s.context.db.insert(toolEffects).values({
    id: "eff_superseded",
    workspaceId: s.context.workspaceId,
    runId,
    toolId: "tool_gh",
    action: "create_repository",
    inputHash: "h",
    state: "calling",
    stepRunId: step.id,
  });
  await new Engine(s.context.db, new FakeAdapter(), undefined, undefined, fake).recover();
  const q = await waitingOn(s, runId);
  await s.engine.answer(q.id, said(q, OPTIONS.notHappened), { type: "user", userId: s.context.ownerId });
  await vi.waitFor(async () => expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "succeeded", outputs: { result: "call 2" } }));
  settle();
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "succeeded", outputs: { result: "call 2" } });
  expect(fake.calls).toHaveLength(2);
});

test("a recovery pass that read a step before another recovered it and a retry began leaves the retry's call alone", async () => {
  let finish!: () => void;
  const second = new Promise<void>((resolve) => (finish = resolve));
  const fake = new FakeTools();
  fake.run = async (run, step, values, signal, stepRunId) => {
    fake.calls.push({ step, values });
    if (fake.calls.length === 1) return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ ok: false, error: "cancelled" })));
    const { id, workspaceId } = run as { id: string; workspaceId: string };
    await fake.db!.insert(toolEffects).values({
      id: "eff_retry",
      workspaceId,
      runId: id,
      toolId: "tool_gh",
      action: "create_repository",
      inputHash: "h",
      state: "calling",
      stepRunId: stepRunId!,
    });
    await second;
    return { ok: true, outputs: { result: "done", html_url: "https://x" } };
  };
  const s = await setup(chatToolAgent, fake);
  fake.db = s.context.db;
  const runId = await s.engine.startRun(s.workflow.id);
  await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
  const step = (await runOf(s.engine, runId)).steps.n_repo!;
  await s.context.db.insert(toolEffects).values({
    id: "eff_first",
    workspaceId: s.context.workspaceId,
    runId,
    toolId: "tool_gh",
    action: "create_repository",
    inputHash: "h",
    state: "calling",
    stepRunId: step.id,
  });
  // A pass held after it read the running step, before it acts on it.
  let reached!: () => void;
  const read = new Promise<void>((resolve) => (reached = resolve));
  let release!: () => void;
  const held = new Promise<boolean>((resolve) => (release = () => resolve(true)));
  const gate: PlaceGate = {
    admits: (work) => (work === "failTool" ? (reached(), held) : true),
    drives: () => true,
    carry: { interrupt: async () => "failed", steer: async () => false, stop: async () => false },
  };
  const stale = new Engine(s.context.db, new FakeAdapter(), undefined, undefined, fake, undefined, gate);
  onTestFinished(() => stale.stop());
  const staleDone = stale.recover();
  await read;
  // Another pass recovers it; its person says "do it again", and the retry's call goes out.
  const other = new Engine(s.context.db, new FakeAdapter(), undefined, undefined, fake);
  onTestFinished(() => other.stop());
  await other.recover();
  const q = await waitingOn(s, runId);
  await s.engine.answer(q.id, said(q, OPTIONS.notHappened), { type: "user", userId: s.context.ownerId });
  await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
  await vi.waitFor(async () => expect(await s.context.db.select().from(toolEffects).where(eq(toolEffects.id, "eff_retry"))).toHaveLength(1));
  release();
  await staleDone;
  const [retry] = await s.context.db.select().from(toolEffects).where(eq(toolEffects.id, "eff_retry"));
  expect(retry).toMatchObject({ state: "calling" });
  expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "running" });
  finish();
  await vi.waitFor(async () => expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "succeeded" }));
});

test("a server drain lets a Tool step's call under way finish, until its deadline", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const fake = new FakeTools();
  fake.run = async (_run, step, values) => {
    fake.calls.push({ step, values });
    await held;
    return { ok: true, outputs: { result: "done", html_url: "https://x" } };
  };
  const s = await setup(chatToolAgent, fake);
  const runId = await s.engine.startRun(s.workflow.id);
  await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
  // Waited for, while its deadline is far.
  let drained = false;
  const drain = s.engine.drain(new Date(Date.now() + 60_000)).then(() => (drained = true));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(drained).toBe(false);
  release();
  await drain;
  expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "succeeded" });

  // A call that outlives the deadline: the drain stops waiting, and the call's step is left to the next start's recovery.
  const stuck = new FakeTools();
  const t = await setup(chatToolAgent, stuck);
  const stuckRun = await t.engine.startRun(t.workflow.id);
  await t.emit(t.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  await vi.waitFor(() => expect(stuck.calls).toHaveLength(1));
  // Past its deadline it cuts the calls under way, and no other starts: for the next tests, they do again.
  onTestFinished(reopenCalls);
  await t.engine.drain(new Date(Date.now() + 50));
  expect((await runOf(t.engine, stuckRun)).steps.n_repo).toMatchObject({ status: "running" });
});

test("a draining server starts no Tool step's call: the step waits, and the next start makes it", async () => {
  const fake = new FakeTools(() => ({ ok: true, outputs: { result: "done", html_url: "https://x" } }));
  const s = await setup(chatToolAgent, fake);
  const runId = await s.engine.startRun(s.workflow.id);
  await s.engine.drain(new Date(Date.now() + 60_000));
  await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  await s.engine.idle();
  expect(fake.calls).toHaveLength(0);
  expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "pending" });
  await s.engine.stop();
  const next = new Engine(s.context.db, new FakeAdapter(), undefined, undefined, fake);
  onTestFinished(() => next.stop());
  await next.recover();
  await vi.waitFor(async () => expect((await runOf(next, runId)).steps.n_repo).toMatchObject({ status: "succeeded" }));
  expect(fake.calls).toHaveLength(1);
});

/** A Tool step whose call loses its answer the first time (`tool_effects`, `uncertain`, as `InstalledTools` records it), then is carried out. */
function losingOnce() {
  const fake = new FakeTools();
  fake.run = async (run, step, values, _signal, stepRunId) => {
    fake.calls.push({ step, values });
    if (fake.calls.length > 1) return { ok: true, outputs: { result: "done", html_url: "https://x" } };
    const { id, workspaceId } = run as { id: string; workspaceId: string };
    const [lost] = await fake
      .db!.insert(toolEffects)
      .values({
        id: `eff_${fake.calls.length}`,
        workspaceId,
        runId: id,
        toolId: "tool_gh",
        action: "create_repository",
        inputHash: "h",
        state: "uncertain",
        stepRunId: stepRunId!,
      })
      .returning();
    return { ok: false, error: "lost", uncertain: lost!.id };
  };
  return fake;
}

/** Until the run's Tool step waits on its Question: that Question. */
async function waitingOn(s: Awaited<ReturnType<typeof setup>>, runId: string) {
  await vi.waitFor(async () => expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "waiting" }));
  const [q] = await s.context.db.select().from(questions).where(eq(questions.runId, runId));
  return q!;
}
const said = (q: typeof questions.$inferSelect, label: string): Parameters<Engine["answer"]>[1] =>
  q.payload.kind === "choice" ? { kind: "choice", answers: { [q.payload.questions[0]!.question]: label } } : { kind: "choice", answers: {} };

test("a Tool step whose call's answer was lost waits for its person, neither redone nor taken as done: 'do it again' calls it once more", async () => {
  const fake = losingOnce();
  const s = await setup(chatToolAgent, fake);
  fake.db = s.context.db;
  const runId = await s.engine.startRun(s.workflow.id);
  await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  const q = await waitingOn(s, runId);
  expect(q).toMatchObject({ kind: "question", apart: false, stepRunId: (await runOf(s.engine, runId)).steps.n_repo!.id, status: "pending" });
  expect((await runOf(s.engine, runId)).run.status).toBe("waiting");
  expect(fake.calls).toHaveLength(1);
  await s.engine.answer(q.id, said(q, OPTIONS.notHappened), { type: "user", userId: s.context.ownerId });
  await vi.waitFor(() => expect(s.adapter.starts).toHaveLength(2));
  expect(fake.calls).toHaveLength(2);
  expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "succeeded" });
  const [effect] = await s.context.db.select().from(toolEffects).where(eq(toolEffects.runId, runId));
  expect(effect).toMatchObject({ state: "notHappened", settledBy: s.context.ownerId });
});

test("a waiting Tool step whose person answers in words of their own keeps waiting on a new Question, which its page is sent", async () => {
  const fake = losingOnce();
  const s = await setup(chatToolAgent, fake);
  fake.db = s.context.db;
  const runId = await s.engine.startRun(s.workflow.id);
  const seen: unknown[] = [];
  const unsubscribe = s.engine.events.subscribe(runId, (e) => seen.push(e));
  onTestFinished(unsubscribe);
  await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  const q = await waitingOn(s, runId);
  await s.engine.answer(q.id, said(q, "I checked, please retry"), { type: "user", userId: s.context.ownerId });
  const pending = await s.context.db
    .select()
    .from(questions)
    .where(and(eq(questions.runId, runId), eq(questions.status, "pending")));
  expect(pending).toHaveLength(1);
  expect(pending[0]!.id).not.toBe(q.id);
  expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "waiting" });
  expect(seen).toContainEqual(expect.objectContaining({ type: "question", question: expect.objectContaining({ id: pending[0]!.id, status: "pending" }) }));
  await s.engine.answer(pending[0]!.id, said(pending[0]!, OPTIONS.notHappened), { type: "user", userId: s.context.ownerId });
  await vi.waitFor(async () => expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "succeeded" }));
  expect(fake.calls).toHaveLength(2);
});

test("a stopped Job whose Tool step waits on a person about a lost answer tells its page the call is no longer asked about", async () => {
  const fake = losingOnce();
  const s = await setup(chatToolAgent, fake);
  fake.db = s.context.db;
  const runId = await s.engine.startRun(s.workflow.id);
  const seen: unknown[] = [];
  const unsubscribe = s.engine.events.subscribe(runId, (e) => seen.push(e));
  onTestFinished(unsubscribe);
  await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  const q = await waitingOn(s, runId);
  // The Question names the call, so two alike calls of one minute are told apart.
  expect(JSON.stringify(q.payload)).toMatch(/\(call eff_[^)]+\)/);
  await s.engine.stopRun(runId);
  expect(seen).toContainEqual({ type: "effects", runId });
});

test("a waiting Tool step fails saying why on 'it happened', on 'don't do it again', and once nobody is left to answer", async () => {
  for (const [answer, error] of [
    [OPTIONS.happened, TOOL_HAPPENED],
    [OPTIONS.declined, TOOL_DECLINED],
    [null, TOOL_NOBODY],
  ] as const) {
    const fake = losingOnce();
    const s = await setup(chatToolAgent, fake);
    fake.db = s.context.db;
    const runId = await s.engine.startRun(s.workflow.id);
    await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
    const q = await waitingOn(s, runId);
    if (answer) await s.engine.answer(q.id, said(q, answer), { type: "user", userId: s.context.ownerId });
    else {
      const later = new Date(Date.now() + 365 * 24 * 3600_000);
      for (let i = 0; i < 5 && (await runOf(s.engine, runId)).run.status === "waiting"; i++) await s.engine.sweepEscalations(later);
    }
    const state = await runOf(s.engine, runId);
    expect(state.steps.n_repo).toMatchObject({ status: "failed", error });
    expect(state.run).toMatchObject({ status: "failed" });
    expect(fake.calls).toHaveLength(1);
  }
});

test("a Tool step's call made again but refused, as its tool's address or account changed, asks its person again: done or failed", async () => {
  for (const [answer, error] of [
    [OPTIONS.happened, TOOL_HAPPENED],
    [OPTIONS.declined, TOOL_DECLINED],
  ] as const) {
    const fake = losingOnce();
    const lose = fake.run.bind(fake);
    // The repeat is refused as `InstalledTools` refuses it (`startEffect`): the call it repeats is unknown again.
    fake.run = async (run, step, values, signal, stepRunId) => {
      if (fake.calls.length === 0) return lose(run, step, values, signal, stepRunId);
      fake.calls.push({ step, values });
      await fake.db!.update(toolEffects).set({ state: "uncertain", questionId: null, settledBy: null, settledAt: null }).where(eq(toolEffects.id, "eff_1"));
      return { ok: false, error: "changed", uncertain: "eff_1", changed: true };
    };
    const s = await setup(chatToolAgent, fake);
    fake.db = s.context.db;
    const runId = await s.engine.startRun(s.workflow.id);
    await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
    const first = await waitingOn(s, runId);
    await s.engine.answer(first.id, said(first, OPTIONS.notHappened), { type: "user", userId: s.context.ownerId });
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
    const q = await vi.waitFor(async () => {
      const [pending] = await s.context.db
        .select()
        .from(questions)
        .where(and(eq(questions.runId, runId), eq(questions.status, "pending")));
      expect(pending).toBeDefined();
      return pending!;
    });
    expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "waiting" });
    const asked = q.payload.kind === "choice" ? q.payload.questions[0]! : undefined;
    expect(asked?.question).toContain(CHANGED);
    expect(asked?.options.map((o) => o.label)).toEqual([OPTIONS.happened, OPTIONS.declined]);
    await s.engine.answer(q.id, said(q, answer), { type: "user", userId: s.context.ownerId });
    expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "failed", error });
    expect(fake.calls).toHaveLength(2);
  }
});

test("a Tool step whose run ended while its call was under way asks nobody when its answer is lost: it fails, its call still uncertain", async () => {
  const fake = losingOnce();
  const lose = fake.run.bind(fake);
  // A branch beside it failed the run meanwhile (`closeEnded` leaves running Tool calls to finish).
  fake.run = async (run, ...rest) => {
    await fake
      .db!.update(runs)
      .set({ status: "failed" })
      .where(eq(runs.id, (run as { id: string }).id));
    return lose(run, ...rest);
  };
  const s = await setup(chatToolAgent, fake);
  fake.db = s.context.db;
  const runId = await s.engine.startRun(s.workflow.id);
  await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  await vi.waitFor(async () => expect((await runOf(s.engine, runId)).steps.n_repo).toMatchObject({ status: "failed", error: TOOL_NOBODY }));
  expect(await s.context.db.select().from(questions).where(eq(questions.runId, runId))).toHaveLength(0);
  const [effect] = await s.context.db.select().from(toolEffects).where(eq(toolEffects.runId, runId));
  expect(effect).toMatchObject({ state: "uncertain", questionId: null });
});

test("a Tool step running at restart waits when its call's outcome is unknown, and says it was carried out when it was", async () => {
  for (const state of ["calling", "done"] as const) {
    const fake = new FakeTools();
    const s = await setup(chatToolAgent, fake);
    const runId = await s.engine.startRun(s.workflow.id);
    await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
    await s.engine.stop();
    const step = (await runOf(s.engine, runId)).steps.n_repo!;
    await s.context.db.insert(toolEffects).values({
      id: `eff_${state}`,
      workspaceId: s.context.workspaceId,
      runId,
      toolId: "tool_gh",
      action: "create_repository",
      inputHash: "h",
      state,
      stepRunId: step.id,
    });
    const engine2 = new Engine(s.context.db, new FakeAdapter(), undefined, undefined, fake);
    onTestFinished(() => engine2.stop());
    await engine2.recover();
    expect(fake.calls).toHaveLength(1);
    const after = await runOf(engine2, runId);
    if (state === "done") expect(after.steps.n_repo).toMatchObject({ status: "failed", error: TOOL_DONE });
    else {
      expect(after.steps.n_repo).toMatchObject({ status: "waiting" });
      const [effect] = await s.context.db.select().from(toolEffects).where(eq(toolEffects.id, "eff_calling"));
      expect(effect).toMatchObject({ state: "uncertain", questionId: expect.any(String) });
    }
  }
});

// Jobs: runs of an agent, started by one of its triggers, with their own definition.

async function jobSetup(placement: "chat" | "button" = "button", instructions = "Sort the mail.") {
  const s = await setup(buttonThenStep);
  const trigger = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Mail", instructions, config: { kind: "manual", placement } },
    { context: s.context },
  );
  return { ...s, trigger };
}

test("a CLI's words after its outputs ended the chat are its answer: kept once, and a step that failed takes none", async () => {
  const { context, engine, adapter, emit, trigger } = await jobSetup("chat");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(1));
  const session = adapter.starts[0]!.start.sessionId;
  // Claude Code's order: the outputs, accepted at once, then the turn's last message, then its result with the same words.
  await emit(session, { type: "tool", name: "mcp__dispand__submit_outputs", status: "started" });
  await emit(session, { type: "outputs-accepted", values: {} });
  await emit(session, { type: "text", delta: "The total is ", newMessage: true });
  await emit(session, { type: "text", delta: "93.24." });
  await emit(session, { type: "result", text: "The total is 93.24." });
  const rows = await context.db.select({ role: messages.role, text: messageText }).from(messages).where(eq(messages.runId, runId)).orderBy(messages.position);
  expect(rows.filter((r) => r.role !== "user")).toEqual([
    { role: "tool", text: "mcp__dispand__submit_outputs" },
    { role: "assistant", text: "The total is 93.24." },
  ]);
  expect((await runOf(engine, runId)).run.status).toBe("succeeded");

  const failed = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  const other = adapter.starts[1]!.start.sessionId;
  await emit(other, { type: "error", message: "boom" });
  await emit(other, { type: "text", delta: "Late words", newMessage: true });
  const late = await context.db.select({ role: messages.role }).from(messages).where(eq(messages.runId, failed));
  expect(late.filter((r) => r.role === "assistant")).toEqual([]);
});

test("native rules are filtered per CLI on Job starts and re-read after removal on resume", async () => {
  const s = await jobSetup();
  const { context, harness, agent, trigger } = s;
  await context.db
    .update(agentsTable)
    .set({
      cliRules: [
        { cli: "claude-code", rule: "Bash(npm test:*)", decision: "allow" },
        { cli: "claude-code", rule: "Edit", decision: "deny" },
        { cli: "codex", rule: "FileChange", decision: "deny" },
        { cli: "claude-code", rule: "Read(//etc/**)", decision: "allow" },
      ],
    })
    .where(eq(agentsTable.id, agent.id));
  const sent: ServerToRunner[] = [];
  const adapter = new CliHarnessAdapter(context.db, recordingHub(sent), context.secrets);
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const first = sent[0] as Extract<ServerToRunner, { type: "session.start" }>;
  expect(first.start.rules).toEqual({ allow: ["Bash(npm test:*)"], deny: ["Edit"] });
  await call(router.agents.removeCliRule, { id: agent.id, cli: "claude-code", rule: "Bash(npm test:*)" }, { context });
  const params = {
    sessionId: first.start.sessionId,
    runKey: runId,
    systemPrompt: "S",
    prompt: "P",
    expectedOutputs: [],
    interactive: false,
    resumeCliSessionId: "cli-1",
  };
  // Each a resume's start: numbered anew, replacing the start before it.
  const resume = (expect: number) => ({ expect, carried: async () => {} });
  await adapter.start(harness, params, undefined, resume(1));
  expect(sent[1]).toMatchObject({ start: { rules: { allow: [], deny: ["Edit"] }, resumeCliSessionId: "cli-1" } });
  await adapter.start({ ...harness, kind: "codex", permissionMode: "default" }, params, undefined, resume(2));
  expect(sent[2]).toMatchObject({ start: { rules: { allow: [], deny: ["FileChange"] } } });
  await adapter.start(harness, { ...params, sessionId: await workflowSession(s) });
  expect(sent[3]).not.toHaveProperty("start.rules");
  expect(first.start.rules).toEqual({ allow: ["Bash(npm test:*)"], deny: ["Edit"] });
});

test.each(["claude-code", "codex"] as const)("%s native approval is offered, saved and sent only to that agent's next Jobs", async (cli) => {
  const { context, engine, agent, starts, harness, runnerId } = await toolingSetup();
  await context.db.update(harnessesTable).set({ kind: cli, permissionMode: "default" }).where(eq(harnessesTable.id, harness.id));
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Work.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(starts()).toHaveLength(1));
  const remembers = cli === "codex" ? "Shell=npm test" : "Bash(npm test:*)";
  await engine.onHarnessEvent(
    starts()[0]!.sessionId,
    {
      type: "question",
      questionId: "native_1",
      payload: { kind: "permission", toolName: cli === "codex" ? "Shell" : "Bash", input: { command: "npm test" }, canAlwaysAllow: true, remembers },
    },
    { runnerId, seq: 1 },
  );
  const [q] = await context.db.select().from(questions).where(eq(questions.runId, runId));
  expect(q!.remember).toMatchObject({ subject: { kind: "cli", agentId: agent.id, cli, rule: remembers }, scopes: ["run", "always"] });
  await engine.answer(q!.id, { kind: "permission", decision: "allow", remember: "always" }, { type: "user", userId: context.ownerId });
  await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(starts()).toHaveLength(2));
  expect(starts()[1]!.rules).toEqual({ allow: [remembers], deny: [] });
  await call(router.agents.removeCliRule, { id: agent.id, cli, rule: remembers }, { context });
  await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(starts()).toHaveLength(3));
  expect(starts()[2]).not.toHaveProperty("rules");
});

test("a resumed Job merges its run's native rules and refuses denial overflow", async () => {
  const { context, harness, agent, trigger } = await jobSetup();
  const sent: ServerToRunner[] = [];
  const adapter = new CliHarnessAdapter(context.db, recordingHub(sent), context.secrets);
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const first = sent[0] as Extract<ServerToRunner, { type: "session.start" }>;
  const subject = { kind: "cli" as const, agentId: agent.id, cli: "claude-code" as const, rule: "Bash(npm test:*)" };
  await context.db
    .update(runs)
    .set({ remembered: { allow: [subject, { ...subject, agentId: "another-agent", rule: "Bash" }], deny: [{ ...subject, rule: "Edit" }] } })
    .where(eq(runs.id, runId));
  await context.db
    .update(agentsTable)
    .set({ cliRules: [{ cli: "claude-code", rule: subject.rule, decision: "allow" }] })
    .where(eq(agentsTable.id, agent.id));
  const params = {
    sessionId: first.start.sessionId,
    runKey: runId,
    systemPrompt: "S",
    prompt: "P",
    expectedOutputs: [],
    interactive: false,
    resumeCliSessionId: "cli-1",
  };
  // A resume's start: numbered anew, replacing the first.
  const resume = (expect: number) => ({ expect, carried: async () => {} });
  await adapter.start(harness, params, undefined, resume(1));
  expect(sent[1]).toMatchObject({ start: { rules: { allow: [subject.rule], deny: ["Edit"] } } });
  await context.db
    .update(agentsTable)
    .set({ cliRules: Array.from({ length: 200 }, (_, i) => ({ cli: "claude-code" as const, rule: `Bash(command${i})`, decision: "deny" as const })) })
    .where(eq(agentsTable.id, agent.id));
  await expect(adapter.start(harness, params, undefined, resume(2))).rejects.toThrow("Too many native denial rules");
  expect(sent).toHaveLength(2);
});

test("a manual button Job runs the agent and finishes", async () => {
  const { context, adapter, engine, emit, agent, trigger } = await jobSetup();
  const runId = await engine.startJob(trigger.id, context.ownerId);
  expect(adapter.starts).toHaveLength(1);
  expect(adapter.starts[0]!.start).toMatchObject({ systemPrompt: agent.systemPrompt, prompt: "Sort the mail.", interactive: false });
  expect(adapter.starts[0]!.harness.model).toBe("opus");

  await emit(adapter.starts[0]!.start.sessionId, { type: "result", text: "Sorted." });
  const { run, steps } = await runOf(engine, runId);
  expect(run).toMatchObject({
    status: "succeeded",
    source: "agent",
    workflowId: null,
    agentId: agent.id,
    triggerId: trigger.id,
    cause: { kind: "user", depth: 0 },
    trigger: { type: "manual" },
  });
  expect(run.snapshot).toEqual({
    id: agent.id,
    name: "Writer",
    harnessId: agent.harnessId,
    systemPrompt: "Be brief.",
    skills: [],
    tools: [],
    bundles: [],
    tables: "all",
    selfLearning: [],
    consults: [],
    escalations: [],
    revision: 0,
  });
  expect(steps.job).toMatchObject({ status: "succeeded", outputs: { result: "Sorted." } });
});

test("a chat Job talks like a chat trigger", async () => {
  const { context, adapter, engine, trigger } = await jobSetup("chat", "Help with the mail.");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  expect(adapter.starts).toHaveLength(1);
  expect(adapter.starts[0]!.start).toMatchObject({ prompt: "Help with the mail.", interactive: true, expectedOutputs: [] });
  await engine.sendChat(runId, "Anything urgent?");
  await engine.idle();
  expect(adapter.sent).toEqual([[adapter.starts[0]!.start.sessionId, "Anything urgent?"]]);
});

test("two quick starts make two Jobs with distinct sessions", async () => {
  const { context, adapter, engine, trigger } = await jobSetup("chat");
  const [a, b] = await Promise.all([engine.startJob(trigger.id, context.ownerId), engine.startJob(trigger.id, context.ownerId)]);
  expect(a).not.toBe(b);
  expect(adapter.starts).toHaveLength(2);
  const [first, second] = adapter.starts.map((s) => s.start);
  expect(first!.sessionId).not.toBe(second!.sessionId);
  expect(first!.runKey).not.toBe(second!.runKey);
});

test("editing the trigger leaves the running Job's def unchanged", async () => {
  const { context, adapter, engine, trigger } = await jobSetup("chat", "Old instructions.");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await call(router.triggers.update, { id: trigger.id, instructions: "New instructions." }, { context });
  const { run } = await runOf(engine, runId);
  expect(run.def!.trigger.field).toMatchObject({ prompt: "Old instructions." });

  await engine.startJob(trigger.id, context.ownerId);
  expect(adapter.starts[1]!.start.prompt).toBe("New instructions.");
});

test("editing the agent leaves a created Job's session unchanged", async () => {
  const { context, adapter, engine, agent, trigger } = await jobSetup();
  const runId = await engine.db.transaction((tx) =>
    engine.createJob(tx, { ownerId: context.ownerId, agentId: agent.id, triggerId: trigger.id, cause: { kind: "user", depth: 0 }, firing: { type: "manual" } }),
  );
  await call(router.agents.update, { ...agent, systemPrompt: "Be long.", model: "claude-sonnet-4-5" }, { context });
  await engine.continueRun(runId);
  expect(adapter.starts[0]!.start.systemPrompt).toBe("Be brief.");
  expect(adapter.starts[0]!.harness.model).toBe("opus");
});

test("a Job is refused for a disabled trigger or another agent's trigger", async () => {
  const { context, engine, agent, harness, trigger } = await jobSetup();
  const other = await call(router.agents.create, { name: "Other", harnessId: harness.id, systemPrompt: "" }, { context });
  const job = (ownerId: string, agentId: string) =>
    engine.db.transaction((tx) =>
      engine.createJob(tx, { ownerId, agentId, triggerId: trigger.id, cause: { kind: "user", depth: 0 }, firing: { type: "manual" } }),
    );
  await expect(job(context.ownerId, other.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Who may start a trigger is `jobs.start`'s check (its workspace): `rpc/levels.test.ts`.
  await call(router.triggers.update, { id: trigger.id, enabled: false }, { context });
  await expect(job(context.ownerId, agent.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await engine.db.select().from(runs)).toEqual([]);
});

test("recover continues a Job after a restart", async () => {
  const { context, adapter, engine, agent, trigger, runnerId } = await jobSetup();
  // Created, and the app stops before anything started.
  const runId = await engine.db.transaction((tx) =>
    engine.createJob(tx, { ownerId: context.ownerId, agentId: agent.id, triggerId: trigger.id, cause: { kind: "user", depth: 0 }, firing: { type: "manual" } }),
  );
  expect(adapter.starts).toEqual([]);
  const adapter2 = new FakeAdapter();
  const engine2 = new Engine(context.db, adapter2);
  onTestFinished(() => engine2.stop());
  await engine2.recover();
  expect(adapter2.starts).toHaveLength(1);
  expect(adapter2.starts[0]!.start.prompt).toBe("Sort the mail.");
  await engine2.onHarnessEvent(adapter2.starts[0]!.start.sessionId, { type: "result", text: "Sorted." }, { runnerId, seq: 1 });
  expect((await runOf(engine2, runId)).run.status).toBe("succeeded");
});

test("deleting an agent keeps its finished Jobs, their link to it cleared and its name kept", async () => {
  const { context, adapter, engine, emit, agent, workflow, trigger } = await jobSetup();
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await emit(adapter.starts[0]!.start.sessionId, { type: "result", text: "Sorted." });
  expect((await runOf(engine, runId)).run.status).toBe("succeeded");
  const steps = (await runOf(engine, runId)).steps;
  await call(router.workflows.delete, { id: workflow.id }, { context });
  await call(router.agents.update, { id: agent.id, name: "Order drafter", harnessId: agent.harnessId, systemPrompt: "" }, { context });
  await call(router.agents.delete, { id: agent.id }, { context });
  expect(await engine.db.select({ id: runs.id, agentId: runs.agentId, agentName: runs.agentName, status: runs.status }).from(runs)).toEqual([
    { id: runId, agentId: null, agentName: "Order drafter", status: "succeeded" },
  ]);
  // Its steps stay as they were.
  expect((await runOf(engine, runId)).steps).toEqual(steps);
});

// Stopping a run by hand.

test("stopping a run fails its open steps and the run, expires its questions and stops its session", async () => {
  const { context, adapter, engine, emit, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const session = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, session);
  await emit(session, { type: "question", questionId: "rq_1", payload: { kind: "confirm-outputs", values: { idea: "notes", audience: "me" } } });

  await engine.stopRun(runId);
  const { run, steps } = await runOf(engine, runId);
  expect(run).toMatchObject({ status: "failed", error: STOPPED });
  expect(run.finishedAt).toBeInstanceOf(Date);
  expect(steps.n_chat).toMatchObject({ status: "failed", error: STOPPED });
  // A step that never started is closed too: nothing of the run is left open.
  expect(steps.n_plan).toMatchObject({ status: "failed", error: STOPPED });
  expect(await context.db.select({ status: questions.status }).from(questions).where(eq(questions.runId, runId))).toEqual([{ status: "expired" }]);
  await vi.waitFor(() => expect(adapter.stops).toEqual([session]));

  // What the session still says changes nothing, and the chat is over.
  await emit(session, { type: "outputs-accepted", values: { idea: "notes", audience: "me" } });
  await emit(session, { type: "error", message: "Stopped" });
  expect((await runOf(engine, runId)).run).toMatchObject({ status: "failed", error: STOPPED });
  expect(adapter.starts).toHaveLength(1);
  await expect(engine.sendChat(runId, "hello?")).rejects.toMatchObject({ code: "CLOSED" });
  await expect(engine.stopRun(runId)).rejects.toMatchObject({ code: "CLOSED" });
  await expect(engine.stopRun("run_nobody")).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("stopping a chat Job ends it", async () => {
  const { context, adapter, engine, trigger } = await jobSetup("chat");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await engine.stopRun(runId);
  expect((await runOf(engine, runId)).run).toMatchObject({ status: "failed", error: STOPPED });
  await vi.waitFor(() => expect(adapter.stops).toEqual([adapter.starts[0]!.start.sessionId]));
});

test("a stop that didn't reach the runner is sent again when the runner is back with the session", async () => {
  const { adapter, engine, workflow, runnerId } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  const session = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, session);
  adapter.online = false;
  await engine.stopRun(runId);
  await vi.waitFor(() => expect(adapter.stops).toEqual([session]));

  adapter.online = true;
  // The runner comes back still running it, and a session whose run is gone (its workflow or
  // agent deleted since): no step of Dispand's is waiting on either, so both are ended.
  await engine.reconcile(runnerId, [session, "ses_gone"]);
  await vi.waitFor(() => expect(adapter.stops).toEqual([session, session, "ses_gone"]));
  expect(adapter.stopSources).toEqual([runnerId, runnerId, runnerId]);
  // Nothing is resumed or started again.
  expect(adapter.starts).toHaveLength(1);
});

test("a reconcile leaves the sessions of steps still going alone", async () => {
  const { adapter, engine, workflow, runnerId } = await setup(buttonThenStep);
  await engine.startRun(workflow.id);
  const session = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, session);
  await engine.reconcile(runnerId, [session]);
  expect(adapter.stops).toEqual([]);
});

test("stopping a run cuts its Tool step's call, and only that run's", async () => {
  const fake = new FakeTools();
  const { adapter, engine, emit, workflow } = await setup(chatToolAgent, fake);
  const first = await engine.startRun(workflow.id);
  const second = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  await emit(adapter.starts[1]!.start.sessionId, { type: "outputs-accepted", values: { name: "other" } });
  expect(fake.calls).toHaveLength(2);

  await engine.stopRun(first);
  expect(fake.signals.map((s) => s.aborted)).toEqual([true, false]);
  const state = await runOf(engine, first);
  expect(state.steps.n_repo).toMatchObject({ status: "failed", error: STOPPED });
  expect(state.run).toMatchObject({ status: "failed", error: STOPPED });
  expect((await runOf(engine, second)).steps.n_repo!.status).toBe("running");
});

test("a session being resumed when its run is stopped is not started again", async () => {
  const { adapter, engine, workflow, runnerId } = await setup(buttonThenStep);
  const runId = await engine.startRun(workflow.id);
  const session = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, session);
  await engine.onHarnessEvent(session, { type: "cli-session", cliSessionId: "cli_1" }, { runnerId, seq: 1 });
  // The runner comes back without the session, and the owner's stop lands after the reconcile
  // found it lost, right before it is resumed.
  const internals = (engine as unknown as { resumes: { resumeHere(step: StepRow, lost?: boolean): Promise<unknown> } }).resumes;
  const resume = internals.resumeHere.bind(internals);
  internals.resumeHere = async (step, lost) => {
    await engine.stopRun(runId);
    return resume(step, lost);
  };
  await engine.reconcile(runnerId, []);
  await engine.stop();
  // No start follows the stop: a stopped run is never resumed.
  expect((await runOf(engine, runId)).run).toMatchObject({ status: "failed", error: STOPPED });
  expect(adapter.starts).toHaveLength(1);
});

test("a Job's snapshot keeps the agent's bundles and tables as they were", async () => {
  const { context, engine, agent, trigger } = await jobSetup();
  const table = await call(router.tables.create, { name: "Clients" }, { context });
  await call(router.agents.update, { ...agent, bundles: ["data"], dataTables: [table.id] }, { context });
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await call(router.agents.update, { ...agent, bundles: [], dataTables: "all" }, { context });
  expect((await runOf(engine, runId)).run.snapshot).toMatchObject({ bundles: ["data"], tables: [table.id] });
});

test("a Job's CLI session start carries the Job's token; a workflow run's has none, and the token is never stored with the step", async () => {
  const s = await setup(buttonThenStep);
  const { context, harness, runnerId, agent } = s;
  const sent: ServerToRunner[] = [];
  const hub = recordingHub(sent);
  const adapter = new CliHarnessAdapter(context.db, hub, context.secrets);
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const [run] = await context.db.select().from(runs).where(eq(runs.id, runId));
  const token = jobTokenOf(context.secrets, run!)!;
  expect(sent[0]).toMatchObject({ type: "session.start", start: { jobToken: token, mcpServers: [] } });
  const [step] = await context.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, "job")));
  expect(JSON.stringify(step)).not.toContain(token);

  // The runner took it, then lost the session: the resumed start carries the token again.
  await tookStarts(engine, runnerId, sent);
  await engine.reconcile(runnerId, []);
  const starts = () => sent.filter((m) => m.type === "session.start");
  await vi.waitFor(() => expect(starts()).toHaveLength(2));
  expect(starts()[1]).toMatchObject({ type: "session.start", start: { jobToken: token } });

  // A workflow run's session has no Job, so no token.
  const params: StartParams = { sessionId: await workflowSession(s), runKey: "run_1", systemPrompt: "S", prompt: "P", expectedOutputs: [], interactive: false };
  await adapter.start({ ...harness, kind: "claude-code" }, params);
  expect(starts()[2]!.start).not.toHaveProperty("jobToken");
});

// Sessions get their agent's skills and runner tools.

async function toolingSetup() {
  const s = await setup(buttonThenStep);
  const { context, runnerId, agent } = s;
  await context.db
    .insert(tools)
    .values({ id: "tool_fetch", ownerId: context.ownerId, workspaceId: context.workspaceId, name: "Fetch", kind: "runner", runnerId, runnerTool: "fetch" });
  const { packageId } = await call(router.skills.create, { name: "review", description: "Reviews.", instructions: "x", requiredToolIds: [] }, { context });
  const withTooling = { ...agent, skillPackageIds: [packageId], toolIds: ["tool_fetch", "tool_gh"] };
  await call(router.agents.update, withTooling, { context });
  const sent: ServerToRunner[] = [];
  const hub = recordingHub(sent);
  const adapter = new CliHarnessAdapter(context.db, hub, context.secrets);
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const starts = () => sent.flatMap((m) => (m.type === "session.start" ? [m.start] : []));
  return { ...s, engine, packageId, withTooling, starts, sent };
}

test("a Job's CLI start carries its agent's skill packages and runner tools, and never an HTTP tool", async () => {
  const { context, engine, agent, packageId, starts, runnerId } = await toolingSetup();
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(starts()).toHaveLength(1));
  expect(starts()[0]).toMatchObject({
    skills: [{ packageId, name: "review" }],
    // The HTTP tool (GitHub) stays on the server: its address and headers never travel.
    mcpServers: [{ name: runnerServerName({ id: "tool_fetch", runnerId, tool: "fetch" }), type: "runner", tool: "fetch" }],
  });
  expect(JSON.stringify(starts()[0])).not.toContain("mcp.example.com");
});

test("a CLI's call of a runner tool reads as the tool and its action, as in the cloud; other names stay as the CLI gave them", async () => {
  const { context, engine, agent, starts, runnerId } = await toolingSetup();
  const action = { name: "browser_take_screenshot", description: "", inputSchema: { type: "object" } };
  await context.db
    .update(tools)
    .set({ actions: [action] })
    .where(eq(tools.id, "tool_fetch"));
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(starts()).toHaveLength(1));
  const session = starts()[0]!.sessionId;
  const server = runnerServerName({ id: "tool_fetch", runnerId, tool: "fetch" });
  const names = [`mcp__${server}__${action.name}`, "Bash", `mcp__${server}__gone`, "mcp__job__submit_outputs"];
  for (const [i, name] of names.entries()) await engine.onHarnessEvent(session, { type: "tool", name, status: "started" }, { runnerId, seq: 100 + i });
  const rows = await context.db
    .select({ text: messages.text })
    .from(messages)
    .where(and(eq(messages.runId, runId), eq(messages.role, "tool")))
    .orderBy(messages.position);
  expect(rows.map((r) => r.text)).toEqual(["Fetch browser_take_screenshot", "Bash", `mcp__${server}__gone`, "mcp__job__submit_outputs"]);
});

test("a workflow step's CLI start carries its agent's skills and runner tools too", async () => {
  const { engine, workflow, packageId, starts, runnerId } = await toolingSetup();
  await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(starts()).toHaveLength(1));
  expect(starts()[0]).toMatchObject({
    skills: [{ packageId, name: "review" }],
    mcpServers: [{ name: runnerServerName({ id: "tool_fetch", runnerId, tool: "fetch" }), type: "runner", tool: "fetch" }],
  });
  expect(starts()[0]).not.toHaveProperty("jobToken");
});

test("a tool of another runner than the harness's is not sent", async () => {
  const { context, engine, workflow, harness, starts } = await toolingSetup();
  // The harness moved to another runner since the tool was attached.
  const other = await addRunner(context, "Laptop");
  await context.db.update(harnessesTable).set({ runnerId: other.runnerId }).where(eq(harnessesTable.id, harness.id));
  await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(starts()).toHaveLength(1));
  expect(starts()[0]!.mcpServers).toEqual([]);
});

test("a resume carries the tooling as it is then", async () => {
  const { context, engine, workflow, runnerId, withTooling, starts, sent } = await toolingSetup();
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(starts()).toHaveLength(1));
  const [step] = await context.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, "n_note")));
  await tookStarts(engine, runnerId, sent);
  expect((await context.db.select().from(stepRuns).where(eq(stepRuns.id, step!.id)))[0]!.startDeliveredAt).toBeInstanceOf(Date);
  // The skill and the tool are taken back, then the runner loses the session.
  await call(router.agents.update, { ...withTooling, skillPackageIds: [], toolIds: [] }, { context });
  await engine.reconcile(runnerId, []);
  await vi.waitFor(() => expect(starts()).toHaveLength(2));
  expect(starts()[1]).toMatchObject({ skills: [], mcpServers: [] });
  // Nothing of the tooling is kept with the step.
  expect(JSON.stringify(step!.start)).not.toMatch(/review|fetch/);
});

test("a Job whose agent moved to another runner still starts with its skill where it runs, and that runner is served it for that session only", async () => {
  const { context, engine, agent, packageId, withTooling, runnerId, starts } = await toolingSetup();
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  // The Job is created, then its agent moves to a harness on another runner: the Job still
  // starts on the runner of its snapshot's harness, with the skill its run holds.
  const runId = await engine.db.transaction((tx) =>
    engine.createJob(tx, { ownerId: context.ownerId, agentId: agent.id, triggerId: trigger.id, cause: { kind: "user", depth: 0 }, firing: { type: "manual" } }),
  );
  expect(await packageForRunner(context.db, runnerId, packageId, "ses_none")).toBeNull();
  const other = await runnerWithClis(context, "Laptop");
  const elsewhere = await call(
    router.harnesses.create,
    { name: "Elsewhere", runnerId: other.runnerId, kind: "claude-code", permissionMode: "default" },
    { context },
  );
  await call(router.agents.update, { ...withTooling, harnessId: elsewhere.id, toolIds: ["tool_gh"] }, { context });
  await engine.continueRun(runId);
  await vi.waitFor(() => expect(starts()).toHaveLength(1));
  expect(starts()[0]).toMatchObject({ skills: [{ packageId }] });
  expect(await packageForRunner(context.db, runnerId, packageId, starts()[0]!.sessionId)).not.toBeNull();
  expect(await packageForRunner(context.db, other.runnerId, packageId, starts()[0]!.sessionId)).toBeNull();
});

test("a Job's CLI session start names the actions that run unasked, at most 500; a workflow run's names none", async () => {
  const s = await setup(buttonThenStep);
  const { context, harness, agent } = s;
  const sent: ServerToRunner[] = [];
  const hub = recordingHub(sent);
  const adapter = new CliHarnessAdapter(context.db, hub, context.secrets);
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const action = (name: string) => ({ name, description: "", inputSchema: { type: "object" }, readOnly: true as const });
  const toolIds = ["tool_a", "tool_b", "tool_c"];
  for (const id of toolIds) {
    await context.db.insert(tools).values({
      id,
      ownerId: context.ownerId,
      workspaceId: context.workspaceId,
      name: id,
      kind: "http",
      url: "https://example.com/mcp",
      transport: "streamable-http",
      actions: Array.from({ length: 200 }, (_, i) => action(`read_${i}`)),
    });
  }
  const fields = { id: agent.id, name: agent.name, harnessId: agent.harnessId, systemPrompt: agent.systemPrompt };
  await call(router.agents.update, { ...fields, toolIds: ["tool_a"] }, { context });
  await call(router.agents.setToolPermission, { agentId: agent.id, toolId: "tool_a", action: "read_7", permission: "ask" }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const unasked = (i: number) => (sent[i] as { start: { unasked?: string[] } }).start.unasked;
  expect(unasked(0)).toHaveLength(199);
  expect(unasked(0)).toContain(exposedName({ id: "tool_a", name: "tool_a" }, "read_8"));
  expect(unasked(0)).not.toContain(exposedName({ id: "tool_a", name: "tool_a" }, "read_7"));

  // More than the protocol carries: the start still goes, with 500 names (the CLI prompts for the rest).
  await call(router.agents.update, { ...fields, toolIds }, { context });
  await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  expect(unasked(1)).toHaveLength(500);
  expect(() => parseServerMessage(JSON.stringify(sent[1]))).not.toThrow();

  const params: StartParams = { sessionId: await workflowSession(s), runKey: "run_1", systemPrompt: "S", prompt: "P", expectedOutputs: [], interactive: false };
  await adapter.start({ ...harness, kind: "claude-code" }, params);
  expect((sent[2] as { start: Record<string, unknown> }).start).not.toHaveProperty("unasked");
});

test("a Job's CLI session start lists the agents it may consult, by name, at most 50; an agent that may consult none gets no list", async () => {
  const { context, harness, agent } = await setup(buttonThenStep);
  const sent: ServerToRunner[] = [];
  const hub = recordingHub(sent);
  const adapter = new CliHarnessAdapter(context.db, hub, context.secrets);
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect((sent[0] as { start: Record<string, unknown> }).start).not.toHaveProperty("askTargets");

  const consulted = [];
  for (let i = 0; i < 51; i++) {
    consulted.push(
      await call(
        router.agents.create,
        { name: `Expert ${String(i).padStart(2, "0")}`, description: `Knows ${i}`, harnessId: harness.id, systemPrompt: "" },
        { context },
      ),
    );
  }
  await context.db.insert(agentConsults).values(consulted.map((c) => ({ agentId: agent.id, consultedId: c.id })));
  await context.db.update(agentsTable).set({ consultMode: "whitelist" }).where(eq(agentsTable.id, agent.id));
  await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  // More than the protocol carries: the start still goes, with the first 50 by name.
  const targets = (sent[1] as { start: { askTargets?: unknown[] } }).start.askTargets;
  expect(targets).toHaveLength(50);
  expect(targets![0]).toEqual({ kind: "agent", id: consulted[0]!.id, name: "Expert 00", description: "Knows 0" });
  expect(() => parseServerMessage(JSON.stringify(sent[1]))).not.toThrow();
});

test("a Job's session start, its runner events and its question are traced with the Job's id, and none of their words leave", async () => {
  const instructions = "Sort the mail of sentinel-client-name";
  const s = await jobSetup("button", instructions);
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const runId = await s.engine.startJob(s.trigger.id, s.context.ownerId);
  const { sessionId } = await launchedStep(s.context.db, runId);
  const start = t.spans().find((x) => x.name === "engine.session.start")!;
  expect(start.attributes).toMatchObject({
    "dispand.job.id": runId,
    "dispand.run.id": runId,
    "dispand.harness.kind": "claude-code",
    "dispand.session.id": sessionId,
  });
  await s.emit(sessionId, { type: "text", delta: "sentinel-agent-words" });
  await s.emit(sessionId, {
    type: "question",
    questionId: "rq_1",
    payload: { kind: "permission", toolName: "Bash", input: { command: "echo sentinel-tool-input" }, canAlwaysAllow: false },
  });
  const event = t.spans().find((x) => x.name === "engine.event")!;
  expect(event.attributes).toMatchObject({ "dispand.event.type": "question", "dispand.job.id": runId });
  // Text deltas are counted, not traced one by one.
  expect(t.spans().filter((x) => x.name === "engine.event")).toHaveLength(1);
  const [q] = await s.context.db.select().from(questions).where(eq(questions.runId, runId));
  await s.engine.answer(q!.id, { kind: "permission", decision: "deny", message: "sentinel-owner-reply" }, { type: "user", userId: s.context.ownerId });
  // The engine hands the start over without waiting, and counts it once it has landed.
  await s.engine.idle();
  const points = await t.metrics();
  expect(points).toContainEqual({ name: "dispand.harness.events", attributes: { "dispand.event.type": "text" } });
  expect(points).toContainEqual({ name: "dispand.questions.opened", attributes: { "dispand.question.kind": "approval" } });
  expect(points).toContainEqual({
    name: "dispand.questions.answered",
    attributes: { "dispand.question.kind": "approval", "dispand.answer.decision": "deny", "dispand.answer.by": "user" },
  });
  expect(points).toContainEqual({ name: "dispand.sessions.started", attributes: { "dispand.harness.kind": "claude-code", "dispand.result": "ok" } });
  const all = await t.all();
  for (const sentinel of ["sentinel-client-name", "sentinel-agent-words", "sentinel-tool-input", "sentinel-owner-reply"]) expect(all).not.toContain(sentinel);
});

test("runner grants start on Jobs and narrowing reaches Job and workflow sessions", async () => {
  const { context, engine, agent, workflow, starts, sent, runnerId } = await toolingSetup();
  const action = { name: "draft_email", description: "", inputSchema: { type: "object" } };
  await context.db
    .update(tools)
    .set({ actions: [action] })
    .where(eq(tools.id, "tool_fetch"));
  await givePermissions(context.db, agent.id, "tool_fetch", { unasked: [action.name] });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await engine.startJob(trigger.id, context.ownerId);
  await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(starts()).toHaveLength(2));
  expect(starts()[0]!.mcpServers).toMatchObject([{ unasked: [action.name] }]);
  expect(starts()[1]!.mcpServers[0]).not.toHaveProperty("unasked");
  await call(
    router.agents.setToolPermission,
    { agentId: agent.id, toolId: "tool_fetch", action: action.name, permission: "ask" },
    { context: { ...context, engine } },
  );
  const updates = sent.filter((m) => m.type === "session.permissions");
  expect(updates).toHaveLength(2);
  expect(updates.map((m) => m.sessionId).sort()).toEqual(
    starts()
      .map((m) => m.sessionId)
      .sort(),
  );
  for (const update of updates) expect(update.servers).toEqual([{ name: runnerServerName({ id: "tool_fetch", runnerId, tool: "fetch" }), unasked: [] }]);
  await call(
    router.agents.setToolPermission,
    { agentId: agent.id, toolId: "tool_fetch", action: action.name, permission: "off" },
    { context: { ...context, engine } },
  );
  const denied = sent.filter((m) => m.type === "session.permissions").slice(2);
  expect(denied).toHaveLength(2);
  for (const update of denied)
    expect(update.servers).toEqual([{ name: runnerServerName({ id: "tool_fetch", runnerId, tool: "fetch" }), unasked: [], denied: [action.name] }]);
  await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(starts()).toHaveLength(3));
  expect(starts()[2]!.mcpServers).toMatchObject([{ denied: [action.name] }]);
  expect(starts()[2]!.mcpServers[0]).not.toHaveProperty("unasked");
});

test.each([false, true])("workspace disabling narrows live Job and workflow sessions (skill-only: %s)", async (implicit) => {
  const { context, engine, agent, workflow, withTooling, starts, sent, runnerId } = await toolingSetup();
  const action = { name: "draft_email", description: "", inputSchema: {} };
  await context.db
    .update(tools)
    .set({ actions: [action] })
    .where(eq(tools.id, "tool_fetch"));
  if (implicit) {
    const { packageId } = await call(
      router.skills.create,
      { name: "mail", description: "Mail", instructions: "Draft", requiredToolIds: ["tool_fetch"] },
      { context },
    );
    await call(router.agents.update, { ...withTooling, toolIds: ["tool_gh"], skillPackageIds: [packageId] }, { context });
  }
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await engine.startJob(trigger.id, context.ownerId);
  await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(starts()).toHaveLength(2));
  await call(router.tools.setActionEnabled, { toolId: "tool_fetch", action: action.name, enabled: false }, { context: { ...context, engine } });
  const updates = sent.filter((m) => m.type === "session.permissions");
  expect(updates).toHaveLength(2);
  expect(updates.map((m) => m.sessionId).sort()).toEqual(
    starts()
      .map((m) => m.sessionId)
      .sort(),
  );
  for (const update of updates)
    expect(update.servers).toEqual([{ name: runnerServerName({ id: "tool_fetch", runnerId, tool: "fetch" }), unasked: [], denied: [action.name] }]);
  await call(router.tools.setActionEnabled, { toolId: "tool_fetch", action: action.name, enabled: true }, { context: { ...context, engine } });
  // Enabling narrows too (its new permission revision can revoke), and gives back nothing the sessions were denied.
  const again = sent.filter((m) => m.type === "session.permissions").slice(2);
  expect(again).toHaveLength(2);
  for (const update of again)
    expect(update.servers).toEqual([{ name: runnerServerName({ id: "tool_fetch", runnerId, tool: "fetch" }), unasked: [], denied: [action.name] }]);
});

test("workspace disabling narrows the live sessions of another member's agent too", async () => {
  const { context, engine, agent, workflow, starts, sent } = await toolingSetup();
  const action = { name: "draft_email", description: "", inputSchema: {} };
  await context.db
    .update(tools)
    .set({ actions: [action] })
    .where(eq(tools.id, "tool_fetch"));
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await engine.startJob(trigger.id, context.ownerId);
  await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(starts()).toHaveLength(2));
  await context.db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  await context.db.update(agentsTable).set({ ownerId: "user_bo" }).where(eq(agentsTable.id, agent.id));
  await call(router.tools.setActionEnabled, { toolId: "tool_fetch", action: action.name, enabled: false }, { context: { ...context, engine } });
  expect(sent.filter((m) => m.type === "session.permissions")).toHaveLength(2);
});

test("run ceilings and denials are sent on Job and workflow permission updates and resumes", async () => {
  const { context, engine, agent, workflow, starts, sent, runnerId } = await toolingSetup();
  const actions = ["read", "send"].map((name) => ({ name, description: name, inputSchema: {} }));
  await context.db.update(tools).set({ actions }).where(eq(tools.id, "tool_fetch"));
  const [tool] = await context.db.select().from(tools).where(eq(tools.id, "tool_fetch"));
  const subject = { kind: "tool" as const, agentId: agent.id, toolId: tool!.id, action: "read", target: toolPermissionTarget(tool!) };
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const job = await engine.startJob(trigger.id, context.ownerId);
  const run = await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(starts()).toHaveLength(2));
  // Each session asked to read, and its person allowed it for the run, remembered: the session lets it run from then on.
  const sessions = await context.db
    .select()
    .from(stepRuns)
    .where(and(or(eq(stepRuns.runId, job), eq(stepRuns.runId, run)), isNotNull(stepRuns.sessionId)));
  for (const [i, step] of sessions.entries()) {
    await context.db.insert(questions).values({
      id: `q_read_${i}`,
      ownerId: context.ownerId,
      addresseeId: context.ownerId,
      runId: step.runId,
      stepRunId: step.id,
      sessionId: step.sessionId,
      placement: "notifications",
      kind: "approval",
      payload: { kind: "permission", toolName: "mcp__fetch__read", input: {}, canAlwaysAllow: false },
      status: "pending",
      remember: { scopes: ["run"], subject, mark: toolMark(context.secrets, { tool: tool!, mine: null }) },
    });
    const by = { type: "user" as const, userId: context.ownerId };
    expect(await remember(context.db, { questionId: `q_read_${i}`, secrets: context.secrets, decision: "allow", scope: "run", by })).toBe(true);
  }
  await context.db
    .update(runs)
    .set({ remembered: { allow: [subject], deny: [{ ...subject, action: "send" }] } })
    .where(or(eq(runs.id, job), eq(runs.id, run)));
  await engine.narrowSessions(agent.id, context.db);
  const updates = sent.filter((m) => m.type === "session.permissions");
  expect(updates).toHaveLength(2);
  for (const update of updates)
    expect(update.servers).toEqual([{ name: runnerServerName({ id: tool!.id, runnerId, tool: "fetch" }), unasked: ["read"], denied: ["send"] }]);
  await tookStarts(engine, runnerId, sent);
  const steps = await context.db
    .select()
    .from(stepRuns)
    .where(or(eq(stepRuns.runId, job), eq(stepRuns.runId, run)));
  expect(steps.filter((s) => s.sessionId && s.startDeliveredAt)).toHaveLength(2);
  await engine.reconcile(runnerId, []);
  await vi.waitFor(() => expect(starts()).toHaveLength(4));
  for (const start of starts().slice(2)) expect(start.mcpServers).toMatchObject([{ unasked: ["read"], denied: ["send"] }]);
});

test.each([[["send.email"]], [["send_email"]], [["send.email", "send_email"]]])(
  "Claude startup grants do not authorize an asking action with the same alias: %j",
  async (names) => {
    const { context, engine, agent, starts } = await toolingSetup();
    await context.db
      .update(tools)
      .set({ actions: ["send.email", "send_email"].map((name) => ({ name, description: "", inputSchema: {} })) })
      .where(eq(tools.id, "tool_fetch"));
    await givePermissions(context.db, agent.id, "tool_fetch", { unasked: names });
    const trigger = await call(
      router.triggers.create,
      { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
      { context },
    );
    await engine.startJob(trigger.id, context.ownerId);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    const ref = starts()[0]!.mcpServers[0]!;
    if (names.length === 2) expect(ref).toMatchObject({ unasked: ["send.email", "send_email"] });
    else expect(ref).not.toHaveProperty("unasked");
  },
);

test("retrying a refused Codex start uses the corrected harness in the same Job", async () => {
  const { context, engine, adapter, emit, trigger, harness } = await jobSetup("chat");
  await call(router.harnesses.update, { ...harness, kind: "codex", permissionMode: "bypassPermissions" }, { context });
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const old = adapter.starts[0]!.start;
  await emit(old.sessionId, { type: "error", message: "Bypass refused" });
  await expect(engine.sendChat(runId, "First send racing refusal")).rejects.toMatchObject({ code: "CLOSED" });
  await call(router.harnesses.update, { ...harness, kind: "codex", permissionMode: "default" }, { context });
  await engine.sendChat(runId, "Try again.", undefined, [], true);
  await emit(old.sessionId, { type: "session-ended" });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  const retry = adapter.starts[1]!;
  expect(retry.harness).toMatchObject({ permissionMode: "default" });
  expect(retry.start.runKey).not.toBe(old.runKey);
  expect(retry.start.prompt).toContain("Try again.");
  const reopened = await runOf(engine, runId);
  expect(reopened.run).toMatchObject({ status: "running", error: null });
  expect(reopened.steps[trigger.id]).toMatchObject({ status: "running", error: null });
  // A person's stop ends the session, not the conversation: the owner can go on in it.
  await engine.stopRun(runId);
  await engine.sendChat(runId, "Again?", undefined, [], true);
  expect((await runOf(engine, runId)).run).toMatchObject({ status: "running", error: null });
});

test("a chat that failed before obtaining a session starts normally on the next owner message", async () => {
  const { context, runnerId, engine, adapter, trigger, harness } = await jobSetup("chat");
  await call(router.harnesses.update, { ...harness, kind: "codex", permissionMode: "default" }, { context });
  await context.db
    .update(runners)
    .set({ lastSeenAt: new Date(), clis: { claude: "2.1.248" } })
    .where(eq(runners.id, runnerId));
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const before = await runOf(engine, runId);
  expect(runView(before.run)).toMatchObject({ status: "failed", continuationNodeId: trigger.id });
  expect(storedText(before.run.error!)).toMatchObject({ key: "engine.fail.codexMissing" });
  expect(before.steps[trigger.id]!.sessionId).toBeNull();
  await call(router.harnesses.update, { ...harness, kind: "claude-code", permissionMode: "default" }, { context });
  await context.db
    .insert(attachments)
    .values({ id: "att_retry", workspaceId: context.workspaceId, ownerId: context.ownerId, name: "notes.txt", mime: "text/plain", size: 3, image: false });
  await engine.sendChat(runId, "Start here", undefined, ["att_retry"], true);
  const [sent] = await context.db.select().from(messages).where(eq(messages.runId, runId));
  expect(sent).toMatchObject({ stepRunId: before.steps[trigger.id]!.id, files: [{ id: "att_retry", name: "notes.txt" }] });
  await vi.waitFor(() => expect(adapter.sent).toEqual([[adapter.starts[0]!.start.sessionId, "Start here"]]));
  const after = await runOf(engine, runId);
  expect(after.run).toMatchObject({ status: "running", error: null });
  expect(after.steps[trigger.id]!.id).toBe(before.steps[trigger.id]!.id);
  await engine.stopRun(runId);
  expect(runView((await runOf(engine, runId)).run)).toMatchObject({ continuationNodeId: trigger.id });
  // Only the owner's explicit continuation reopens it, not a message draining from its queue.
  await expect(engine.sendChat(runId, "Revive?")).rejects.toMatchObject({ code: "CLOSED" });
});

test("a transcript that cannot resume falls back to a fresh session in the same conversation", async () => {
  const { context, adapter, engine, emit, trigger } = await jobSetup("chat");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const old = adapter.starts[0]!.start;
  await emit(old.sessionId, { type: "cli-session", cliSessionId: "history" });
  await emit(old.sessionId, { type: "text", delta: "Earlier answer" });
  await emit(old.sessionId, { type: "error", message: "Disconnected" });
  await context.db
    .insert(attachments)
    .values({ id: "att_go", workspaceId: context.workspaceId, ownerId: context.ownerId, name: "notes.txt", mime: "text/plain", size: 3, image: false });
  await engine.sendChat(runId, "Continue", undefined, ["att_go"], true);
  await emit(old.sessionId, { type: "session-ended" });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  const resume = adapter.starts[1]!.start;
  expect(resume.resumeCliSessionId).toBe("history");
  // Its start carries the message with its file (protocol 44): nothing follows it.
  expect(resume.prompt).toContain("The owner wrote: Continue");
  expect(resume.files).toEqual([{ attachmentId: "att_go", path: attachmentPath("att_go", "notes.txt") }]);
  await engine.idle();
  expect(adapter.sent.map(([id]) => id)).not.toContain(resume.sessionId);
  await emit(resume.sessionId, { type: "error", kind: "cannot-resume", message: "Transcript no longer available" });
  await engine.sendChat(runId, "Still here", undefined, [], true);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(3));
  const fresh = adapter.starts[2]!.start;
  expect(fresh).not.toHaveProperty("resumeCliSessionId");
  expect(fresh.runKey).not.toBe(old.runKey);
  // The fresh CLI is told the conversation so far and asked the turns never answered, files included, in one turn.
  expect(fresh.prompt).toContain("You answered: Earlier answer");
  expect(fresh.prompt).toMatch(/New since then, to answer now:\n\nThe owner wrote: Continue\n\n[^]*The owner wrote: Still here$/);
  expect(fresh.files).toEqual([{ attachmentId: "att_go", path: attachmentPath("att_go", "notes.txt") }]);
  await engine.idle();
  expect(adapter.sent.map(([id]) => id)).not.toContain(fresh.sessionId);
  const [withFile] = await context.db
    .select()
    .from(messages)
    .where(and(eq(messages.runId, runId), eq(messages.text, "Continue")));
  expect(withFile).toMatchObject({ files: [{ id: "att_go" }], deliveredAt: expect.any(Date) });
  const view = await call(router.runs.get, { runId }, { context });
  expect(view.messages.map((m) => m.text)).toEqual(["Earlier answer", "Continue", "Still here"]);
});

test("a resume the runner couldn't take starts fresh next time, even once its process has ended", async () => {
  const { context, adapter, engine, emit, trigger } = await jobSetup("chat");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const old = adapter.starts[0]!.start;
  await emit(old.sessionId, { type: "cli-session", cliSessionId: "history" });
  await emit(old.sessionId, { type: "error", message: "Disconnected" });
  await engine.sendChat(runId, "Continue", undefined, [], true);
  await emit(old.sessionId, { type: "session-ended" });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  const resume = adapter.starts[1]!.start;
  await startDelivered(engine, resume.sessionId);
  await emit(resume.sessionId, { type: "error", kind: "cannot-resume", message: "Transcript no longer available" });
  // The runner says the failed process ended: that is no sign the transcript worked.
  await emit(resume.sessionId, { type: "session-ended" });
  await engine.sendChat(runId, "Still here", undefined, [], true);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(3));
  expect(adapter.starts[2]!.start).not.toHaveProperty("resumeCliSessionId");
  await vi.waitFor(() => expect(adapter.sent).toContainEqual([adapter.starts[2]!.start.sessionId, "Continue"]));
});

test("a resume refused for another reason than its transcript keeps the transcript", async () => {
  const { context, adapter, engine, emit, trigger } = await jobSetup("chat");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const old = adapter.starts[0]!.start;
  await emit(old.sessionId, { type: "cli-session", cliSessionId: "history" });
  await emit(old.sessionId, { type: "error", message: "Disconnected" });
  await engine.sendChat(runId, "Continue", undefined, [], true);
  await emit(old.sessionId, { type: "session-ended" });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  const resume = adapter.starts[1]!.start;
  await startDelivered(engine, resume.sessionId);
  // Refused before the CLI launched (an MCP server the runner doesn't have): the transcript is still there.
  await emit(resume.sessionId, { type: "error", message: "unknown MCP server" });
  await engine.sendChat(runId, "Still here", undefined, [], true);
  await emit(resume.sessionId, { type: "session-ended" });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(3));
  expect(adapter.starts[2]!.start.resumeCliSessionId).toBe("history");
});

test("a resume whose start never reached the runner keeps the transcript", async () => {
  const { context, adapter, engine, emit, trigger } = await jobSetup("chat");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const old = adapter.starts[0]!.start;
  await emit(old.sessionId, { type: "cli-session", cliSessionId: "history" });
  await emit(old.sessionId, { type: "error", message: "Disconnected" });
  await engine.sendChat(runId, "Continue", undefined, [], true);
  adapter.online = false;
  await emit(old.sessionId, { type: "session-ended" });
  await engine.idle();
  const step = await agentStep(context.db, runId);
  await engine.stopRun(runId);
  expect((await context.db.select().from(stepRuns).where(eq(stepRuns.id, step.id)))[0]).toMatchObject({ startDeliveredAt: null });
  adapter.online = true;
  await engine.sendChat(runId, "Again", undefined, [], true);
  await emit(step.sessionId!, { type: "session-ended" });
  await vi.waitFor(() => expect(adapter.starts.at(-1)!.start.resumeCliSessionId).toBe("history"));
});

test("a workflow chat goes on after a stop in the same run, and its follow-up then runs once", async () => {
  const { context, adapter, engine, emit, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const first = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, first);
  await emit(first, { type: "cli-session", cliSessionId: "cli_1" });
  await emit(first, { type: "text", delta: "What shall we build?" });
  await engine.stopRun(runId);
  expect((await call(router.runs.get, { runId }, { context })).run).toMatchObject({ status: "failed", continuationNodeId: "n_chat" });
  await engine.sendChat(runId, "A chat app for teams", undefined, [], true);
  expect((await runOf(engine, runId)).steps.n_plan).toMatchObject({ status: "pending", error: null });
  await emit(first, { type: "session-ended" });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  const resumed = adapter.starts[1]!.start;
  expect(resumed.resumeCliSessionId).toBe("cli_1");
  await emit(resumed.sessionId, { type: "outputs-accepted", values: { idea: "a chat app", audience: "teams" } });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(3));
  expect(adapter.starts[2]!.start.prompt).toBe("Plan a chat app for teams.");
  await emit(adapter.starts[2]!.start.sessionId, { type: "result", text: "The plan." });
  await vi.waitFor(async () => expect((await runOf(engine, runId)).run.status).toBe("succeeded"));
  expect(adapter.starts).toHaveLength(3);
});

test("a workflow chat that failed goes on in the same run, and its follow-up then runs", async () => {
  const { adapter, engine, emit, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const first = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, first);
  await emit(first, { type: "cli-session", cliSessionId: "cli_1" });
  await emit(first, { type: "text", delta: "What shall we build?" });
  await emit(first, { type: "error", message: "Disconnected" });
  expect((await runOf(engine, runId)).run.status).toBe("failed");
  await engine.sendChat(runId, "A chat app for teams", undefined, [], true);
  await emit(first, { type: "session-ended" });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  await emit(adapter.starts[1]!.start.sessionId, { type: "outputs-accepted", values: { idea: "a chat app", audience: "teams" } });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(3));
  expect(adapter.starts[2]!.start.prompt).toBe("Plan a chat app for teams.");
});

test.each([
  ["an agent", "This chat can't go on: a later step uses an agent that no longer exists. Start the workflow again."],
  ["a tool", null],
])("a stopped workflow chat whose later step uses %s deleted since says so, and stays stopped", async (used, words) => {
  const { context, adapter, engine, workflow, harness, agent } = await setup(chatThenStep);
  const planner = await call(router.agents.create, { name: "Planner", harnessId: harness.id, systemPrompt: "" }, { context });
  const def = used === "an agent" ? chatThenStep(agent.id) : chatToolAgent(agent.id);
  const save = (saved: WorkflowDef) => call(router.workflows.update, { id: workflow.id, name: "Ship", def: saved }, { context });
  await save(used === "an agent" ? { ...def, steps: def.steps.map((step) => ({ ...(step as AgentStep), agentId: planner.id })) } : def);
  const runId = await engine.startRun(workflow.id);
  await engine.stopRun(runId);
  // Both may go once the workflow's current version drops them: a run that is over holds nothing.
  await save({ ...def, steps: [], edges: [] });
  if (used === "an agent") await call(router.agents.delete, { id: planner.id }, { context: { ...context, engine } });
  else await context.db.delete(tools).where(eq(tools.id, "tool_gh"));
  await expect(call(router.runs.sendChat, { runId, text: "Go on", continueChat: true }, { context: { ...context, engine } })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    ...(words ? { message: words } : {}),
  });
  const after = await runOf(engine, runId);
  expect(after.run).toMatchObject({ status: "failed", error: STOPPED });
  expect(Object.values(after.steps).map((step) => step.status)).toEqual(Object.values(after.steps).map(() => "failed"));
  expect(
    await context.db
      .select()
      .from(messages)
      .where(and(eq(messages.runId, runId), eq(messages.role, "user"))),
  ).toEqual([]);
  expect(adapter.starts).toHaveLength(1);
});

test("a stopped workflow chat goes on when only a step that is done used an agent deleted since", async () => {
  const { context, engine, workflow, harness, agent } = await setup(chatThenStep);
  const planner = await call(router.agents.create, { name: "Planner", harnessId: harness.id, systemPrompt: "" }, { context });
  const def = chatThenStep(agent.id);
  const save = (saved: WorkflowDef) => call(router.workflows.update, { id: workflow.id, name: "Ship", def: saved }, { context });
  const done: AgentStep = { ...(def.steps[0] as AgentStep), id: "n_done", key: "done", name: "Done", agentId: planner.id };
  await save({ ...def, steps: [...def.steps, done], edges: [...def.edges, { from: "n_chat", to: "n_done" }] });
  const runId = await engine.startRun(workflow.id);
  await context.db
    .update(stepRuns)
    .set({ status: "succeeded", startedAt: new Date(), finishedAt: new Date() })
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, "n_done")));
  await engine.stopRun(runId);
  await save(def);
  await call(router.agents.delete, { id: planner.id }, { context: { ...context, engine } });
  await call(router.runs.sendChat, { runId, text: "Go on", continueChat: true }, { context: { ...context, engine } });
  expect((await runOf(engine, runId)).run).toMatchObject({ status: "running" });
});

test("a finished workflow chat goes on without running its follow-up again", async () => {
  const { context, adapter, engine, emit, workflow } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const chat = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, chat);
  await emit(chat, { type: "cli-session", cliSessionId: "cli_1" });
  await emit(chat, { type: "outputs-accepted", values: { idea: "notes", audience: "me" } });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  await emit(adapter.starts[1]!.start.sessionId, { type: "result", text: "The plan." });
  await vi.waitFor(async () => expect((await runOf(engine, runId)).run.status).toBe("succeeded"));
  expect((await call(router.runs.get, { runId }, { context })).run).toMatchObject({ continuationNodeId: "n_chat" });
  await engine.sendChat(runId, "One more idea", undefined, [], true);
  await emit(chat, { type: "session-ended" });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(3));
  const resumed = adapter.starts[2]!.start;
  expect(resumed).toMatchObject({ resumeCliSessionId: "cli_1", interactive: true });
  await emit(resumed.sessionId, { type: "outputs-accepted", values: { idea: "better notes", audience: "me" } });
  await vi.waitFor(async () => expect((await runOf(engine, runId)).run.status).toBe("succeeded"));
  expect(adapter.starts).toHaveLength(3);
  expect((await runOf(engine, runId)).steps.n_plan).toMatchObject({ status: "succeeded" });
});

test("a message queued before a stop fails without reviving the chat; the owner's next one reopens it", async () => {
  const { context, engine, runId } = await busyChat();
  const { queuedId } = await engine.sendChat(runId, "Later");
  await engine.stopRun(runId);
  expect((await call(router.runs.get, { runId }, { context })).run.status).toBe("failed");
  await engine.sendChat(runId, "Go on", undefined, [], true);
  const view = await call(router.runs.get, { runId }, { context });
  expect(view.run.status).toBe("running");
  expect(view.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["Go on"]);
  expect(view.queue).toMatchObject([{ id: queuedId, state: "failed" }]);
});

test("a finished Job chat reopens with a new token and waits for the old process to exit", async () => {
  const { context, adapter, trigger, runnerId } = await jobSetup("chat");
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  let seq = 0;
  const emit = (id: string, event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(id, event, { runnerId, seq: ++seq });
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const old = adapter.starts[0]!.start;
  await emit(old.sessionId, { type: "cli-session", cliSessionId: "cli_history" });
  await emit(old.sessionId, { type: "text", delta: "First answer." });
  await emit(old.sessionId, { type: "outputs-accepted", values: {} });
  const before = await runOf(engine, runId);
  const token = jobTokenOf(context.secrets, before.run)!;
  await engine.sendChat(runId, "One more thing.");
  const reopened = await runOf(engine, runId);
  expect(reopened.run).toMatchObject({ status: "running", finishedAt: null });
  expect(reopened.run.rootId).not.toBe(before.run.rootId);
  expect(jobTokenOf(context.secrets, reopened.run)).not.toBe(token);
  expect(await jobOfToken(context.db, token)).toBeNull();
  expect(reopened.steps[trigger.id]).toMatchObject({ id: before.steps[trigger.id]!.id, cliSessionId: "cli_history", status: "running", finishedAt: null });
  expect(reopened.steps[trigger.id]!.sessionId).not.toBe(old.sessionId);
  expect(adapter.stops).toContain(old.sessionId);
  expect(adapter.starts).toHaveLength(1);
  await emit(old.sessionId, { type: "result", text: "Late old result." });
  expect((await runOf(engine, runId)).run.status).toBe("running");
  await emit(old.sessionId, { type: "session-ended" });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  const resumed = adapter.starts[1]!.start;
  expect(resumed).toMatchObject({ sessionId: reopened.steps[trigger.id]!.sessionId, resumeCliSessionId: "cli_history", runKey: old.runKey });
  expect(resumed.prompt).toContain("One more thing.");
  expect(adapter.sent).toEqual([]);
  await emit(resumed.sessionId, { type: "text", delta: "Second answer." });
  await emit(resumed.sessionId, { type: "outputs-accepted", values: {} });
  expect((await runOf(engine, runId)).run.status).toBe("succeeded");
  const transcript = await context.db.select().from(messages).where(eq(messages.runId, runId)).orderBy(messages.position);
  expect(transcript.map((m) => m.text)).toEqual(["First answer.", "One more thing.", "Second answer."]);
  const [entry] = await context.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, runId), eq(audit.action, "job.reopened")));
  expect(entry!.actor).toEqual({ type: "user", userId: context.ownerId });
});

test("a reopened chat survives restart and waits for a live old process before resuming once", async () => {
  const { context, adapter, engine, emit, trigger, runnerId } = await jobSetup("chat");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const old = adapter.starts[0]!.start;
  await emit(old.sessionId, { type: "cli-session", cliSessionId: "cli_history" });
  await emit(old.sessionId, { type: "outputs-accepted", values: {} });
  await Promise.all([engine.sendChat(runId, "Continue."), engine.sendChat(runId, "And this.")]);
  await engine.stop();
  const after = new FakeAdapter();
  const recovered = new Engine(context.db, after);
  onTestFinished(() => recovered.stop());
  await recovered.recover();
  await recovered.reconcile(runnerId, [old.sessionId]);
  expect(after.starts).toEqual([]);
  await recovered.onHarnessEvent(old.sessionId, { type: "session-ended" }, { runnerId: "other-runner", seq: 9 });
  await recovered.idle();
  expect(after.starts).toEqual([]);
  await recovered.reconcile(runnerId, []);
  await vi.waitFor(() => expect(after.starts).toHaveLength(1));
  expect(after.starts[0]!.start).toMatchObject({ resumeCliSessionId: "cli_history" });
  expect(after.starts[0]!.start.prompt).toContain("Continue.");
  expect(after.starts[0]!.start.prompt).toContain("And this.");
  expect(after.sent).toEqual([]);
});

test.each(["failed", "stopped", "no-history", "button"])("a %s Job cannot reopen a chat", async (kind) => {
  const { context, adapter, engine, emit, trigger } = await jobSetup(kind === "button" ? "button" : "chat");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const id = adapter.starts[0]!.start.sessionId;
  if (kind !== "no-history") await emit(id, { type: "cli-session", cliSessionId: "cli_history" });
  if (kind === "stopped") await engine.stopRun(runId);
  else await emit(id, kind === "failed" ? { type: "error", message: "Failed" } : { type: "result", text: "Done" });
  await expect(engine.sendChat(runId, "Continue?")).rejects.toMatchObject({ code: "CLOSED" });
  expect(adapter.starts).toHaveLength(1);
});

test("a reopened CLI Job carries a fresh endpoint token and only its remaining tools", async () => {
  const { context, engine, agent, runnerId, starts, withTooling } = await toolingSetup();
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(starts()).toHaveLength(1));
  const old = starts()[0]!;
  expect(old.jobToken).toBeTruthy();
  expect(old.mcpServers).not.toEqual([]);
  await engine.onHarnessEvent(old.sessionId, { type: "cli-session", cliSessionId: "cli_history" }, { runnerId, seq: 1 });
  await engine.onHarnessEvent(old.sessionId, { type: "outputs-accepted", values: {} }, { runnerId, seq: 2 });
  await call(router.agents.update, { ...withTooling, skillPackageIds: [], toolIds: [] }, { context });
  await engine.sendChat(runId, "Continue.");
  expect(starts()).toHaveLength(1);
  await engine.onHarnessEvent(old.sessionId, { type: "session-ended" }, { runnerId, seq: 3 });
  await vi.waitFor(() => expect(starts()).toHaveLength(2));
  const resumed = starts()[1]!;
  expect(resumed).toMatchObject({ resumeCliSessionId: "cli_history", skills: [], mcpServers: [] });
  expect(resumed.jobToken).toBeTruthy();
  expect(resumed.jobToken).not.toBe(old.jobToken);
  expect(await jobOfToken(context.db, old.jobToken!)).toBeNull();
  expect(await jobOfToken(context.db, resumed.jobToken!)).toMatchObject({ runId, agentId: agent.id });
});

/** A chat reopened with "New turn." while its runner was offline, then the server restarted: `recovered`, on `after`, starts it again on `recover()`. */
async function reopenedOffline() {
  const { context, adapter, engine, emit, trigger, runnerId } = await jobSetup("chat");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const old = adapter.starts[0]!.start;
  await engine.sendChat(runId, "Old turn.");
  await vi.waitFor(async () => expect((await context.db.select().from(messages).where(eq(messages.runId, runId)))[0]!.deliveredAt).toBeInstanceOf(Date));
  await emit(old.sessionId, { type: "cli-session", cliSessionId: "cli_history" });
  await emit(old.sessionId, { type: "outputs-accepted", values: {} });
  adapter.online = false;
  await engine.sendChat(runId, "New turn.");
  const reopened = Object.values((await runOf(engine, runId)).steps)[0]!;
  // A permission update sent before this new process starts can report it absent.
  await emit(reopened.sessionId!, SESSION_NOT_RUNNING);
  await emit(old.sessionId, { type: "session-ended" });
  await engine.stop();
  const after = new FakeAdapter();
  const recovered = new Engine(context.db, after);
  onTestFinished(() => recovered.stop());
  return { context, runnerId, after, recovered };
}

test("an offline reopened chat retries its new turn without replaying the old conversation", async () => {
  const { runnerId, after, recovered } = await reopenedOffline();
  // The runner reported no session, then the recovery started the chat on that connection.
  after.connection = "conn_2";
  await recovered.recover();
  await recovered.reconcile(runnerId, [], "conn_2");
  await recovered.idle();
  expect(after.starts).toHaveLength(1);
  expect(after.starts[0]!.start.prompt).toContain("New turn.");
  expect(after.starts[0]!.start.prompt).not.toContain("Old turn.");
  expect(after.sent).toEqual([]);
});

/**
 * Holds the first query of `db` outside a transaction whose SQL matches `match`, on PGlite or
 * behind a pool: before it runs, or once its rows are read, until `release`.
 */
function holdQuery(db: Db, match: RegExp, when: "before" | "after") {
  type Query = (...args: unknown[]) => Promise<unknown>;
  const client = (db as unknown as { $client: { query: Query } }).$client;
  const query: Query = client.query.bind(client);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const held = new Promise<void>((resolve) => (reached = resolve));
  let done = false;
  const spy = vi.spyOn(client, "query").mockImplementation(async (...args: unknown[]) => {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text;
    if (done || !match.test(text)) return query(...args);
    done = true;
    if (when === "before") {
      reached();
      await gate;
    }
    const result = await query(...args);
    if (when === "after") {
      reached();
      await gate;
    }
    return result;
  });
  onTestFinished(() => {
    release();
    spy.mockRestore();
  });
  return { held, release };
}

// The runner reconnects (its report on `conn_2` lists no session) while the recovery's start is
// under way. That start was written on the connection that reported, after its report (it isn't
// lost), or on the one before, which the runner lost along with the session (it resumes). It settles
// while the reconcile lists the runner's steps: before they are read, or after (rows older than it).
test.each([
  ["current", "before"],
  ["current", "after"],
  ["earlier", "before"],
  ["earlier", "after"],
] as const)(
  "a start written on the runner's %s connection that settles while a reconcile reads its steps (%s the read) is resumed only if lost",
  async (on, when) => {
    const { context, runnerId, after, recovered } = await reopenedOffline();
    let write!: () => void;
    after.hold = new Promise<void>((resolve) => (write = resolve));
    after.connection = on === "current" ? "conn_2" : "conn_1";
    // The recovery's start settles once written: held, it is not awaited yet.
    const recovering = recovered.recover();
    await vi.waitFor(() => expect(after.starts).toHaveLength(1));
    const listing = holdQuery(context.db, /from "step_runs" inner join "runs" .*"step_runs"\."runner_id" = /, when);
    const reconciled = recovered.reconcile(runnerId, [], "conn_2");
    await listing.held;
    write();
    // Recorded before the listing goes on: read as written ("before"), or older than it ("after").
    await recovering;
    listing.release();
    await reconciled;
    await recovered.idle();
    expect(after.starts).toHaveLength(on === "current" ? 1 : 2);
    if (on === "earlier") expect(after.starts[1]!.start).toMatchObject({ sessionId: after.starts[0]!.start.sessionId, resumeCliSessionId: "cli_history" });
  },
);

/**
 * A reconcile writes the step's start (held) while a hand-over of its slot decides on the same session: the hand-over
 * takes what the slot was handed for (`pending_action`) before the start is written, and adds no start of its own.
 */
async function handOverWhileReconciling(t: Pick<Awaited<ReturnType<typeof setup>>, "adapter" | "engine" | "runnerId">, step: () => Promise<StepRow>) {
  let write!: () => void;
  t.adapter.hold = new Promise<void>((resolve) => (write = resolve));
  const reconciled = t.engine.reconcile(t.runnerId, []);
  await vi.waitFor(() => expect(t.adapter.starts).toHaveLength(2));
  const handed = (t.engine as unknown as { handOver(stepId: string): Promise<void> }).handOver((await step()).id);
  await vi.waitFor(async () => expect((await step()).pendingAction).toBeNull());
  write();
  await reconciled;
  await handed;
  await t.engine.idle();
  expect(t.adapter.starts).toHaveLength(2);
}

test("a slot handed over for a start a reconcile is writing meanwhile sends it once, and is done", async () => {
  const { context, adapter, engine, workflow, runnerId } = await setup(buttonThenStep);
  // A start never written (its runner was away), handed a slot to go again (`pending_action`).
  adapter.online = false;
  await engine.startRun(workflow.id);
  await engine.idle();
  const { sessionId } = adapter.starts[0]!.start;
  const step = async () => (await context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId)))[0]!;
  await context.db
    .update(stepRuns)
    .set({ working: true, pendingAction: { kind: "start" } })
    .where(eq(stepRuns.sessionId, sessionId));
  adapter.online = true;
  // The runner is back: its reconcile writes the start, and the hand-over decides on it while that write is under way.
  await handOverWhileReconciling({ adapter, engine, runnerId }, step);
  expect(await step()).toMatchObject({ pendingAction: null, startDeliveredAt: expect.any(Date) });
});

test.each([
  ["handed a slot", true],
  ["waiting for one", false],
])("a step %s for an action no writer makes fails rather than guess what to do", async (_, working) => {
  const { context, adapter, engine, workflow } = await setup(buttonThenStep);
  await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  await startDelivered(engine, sessionId);
  const step = async () => (await context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId)))[0]!;
  await context.db
    .update(stepRuns)
    .set({ working, pendingAction: { kind: "restart" } as unknown as PendingAction })
    .where(eq(stepRuns.sessionId, sessionId));
  await engine.deliver((await step()).id);
  await engine.idle();
  expect(await step()).toMatchObject({ status: "failed", error: STATE_UNREADABLE, working: false });
  expect(adapter.starts).toHaveLength(1);
});

test("a slot handed over to resume a session a reconcile is resuming resumes it once", async () => {
  const { context, adapter, engine, emit, workflow, runnerId } = await setup(buttonThenStep);
  await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  await startDelivered(engine, sessionId);
  await emit(sessionId, { type: "cli-session", cliSessionId: "cli_1" });
  const step = async () => (await context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId)))[0]!;
  // Lost, and handed a slot to resume, while a reconcile resumes it: its resume's start is being written.
  await context.db
    .update(stepRuns)
    .set({ working: true, pendingAction: { kind: "resume" } })
    .where(eq(stepRuns.sessionId, sessionId));
  await handOverWhileReconciling({ adapter, engine, runnerId }, step);
  expect(adapter.starts[1]!.start).toMatchObject({ sessionId, resumeCliSessionId: "cli_1" });
  expect((await step()).pendingAction).toBeNull();
});

test("a Job whose start went to the runner's previous connection resumes on the next, with nothing else sent to it", async () => {
  const { context, adapter, engine, workflow, runnerId } = await setup(buttonThenStep);
  // The Job's start is being written on the runner's connection when that connection drops.
  let write!: () => void;
  adapter.hold = new Promise<void>((resolve) => (write = resolve));
  adapter.connection = "conn_1";
  // It settles once its start is written: held, it is not awaited yet.
  const started = engine.startRun(workflow.id);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(1));
  const { sessionId } = adapter.starts[0]!.start;
  // The runner reconnects without it, and stays connected; no one sends the Job anything.
  adapter.connection = "conn_2";
  const reconciled = engine.reconcile(runnerId, [], "conn_2");
  write();
  const runId = await started;
  await reconciled;
  await engine.idle();
  // It never reported its CLI session: it starts afresh, in a new folder, on the new connection.
  expect(adapter.starts).toHaveLength(2);
  expect(adapter.starts[1]!.start).toMatchObject({ sessionId, prompt: expect.stringContaining("Write a note.") });
  expect(adapter.starts[1]!.start.runKey).not.toBe(adapter.starts[0]!.start.runKey);
  expect(adapter.sent).toEqual([]);
  expect((await runOf(engine, runId)).run.status).toBe("running");
  const [step] = await context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
  expect(step!.startConnection).toBe("conn_2");
});

test("an answer's delivery decided on a row read before a resume carried it sends nothing", async () => {
  const { context, adapter, engine, emit, workflow, runnerId } = await setup(buttonThenStep);
  const internals = (
    engine as unknown as {
      delivery: { inTurn(sessionId: string, write: () => Promise<boolean>): Promise<boolean>; writeAnswer(step: StepRow, q: QuestionRow): Promise<boolean> };
    }
  ).delivery;
  const runId = await engine.startRun(workflow.id);
  const { sessionId } = adapter.starts[0]!.start;
  await engine.idle();
  await emit(sessionId, { type: "cli-session", cliSessionId: "cli_1" });
  await emit(sessionId, { type: "question", questionId: "rq_1", payload: { kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false } });
  const [asked] = await context.db.select().from(questions).where(eq(questions.runId, runId));
  // Answered while the runner is away: the answer waits, and the lost session's resume carries it.
  adapter.online = false;
  await engine.answer(asked!.id, { kind: "permission", decision: "allow" });
  await engine.idle();
  const [read] = await context.db.select().from(questions).where(eq(questions.id, asked!.id));
  const [stepRead] = await context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
  adapter.online = true;
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(adapter.starts.at(-1)!.start.prompt).toContain("The owner allowed Bash.");
  const answers = adapter.answers.length;
  // A pass that read the answer before the resume was written writes it now, in the session's turn.
  expect(await internals.inTurn(sessionId, () => internals.writeAnswer(stepRead!, runBound(read!)))).toBe(true);
  await engine.idle();
  expect(adapter.answers).toHaveLength(answers);
});

test.each(["resume", "launch"] as const)(
  "a start decided by %s on a step read before another start of its session was written sends nothing",
  async (entry) => {
    const { context, adapter, engine, emit, workflow, runnerId } = await setup(buttonThenStep);
    // Every start goes through `resume` (a lost session) or `launch` (the others): each is handed a step its caller read earlier.
    const internals = engine as unknown as {
      resumes: { resume(step: StepRow): Promise<void> };
      starts: { launch(harness: Harness, start: StartParams, step: StepRow): Promise<void> };
    };
    if (entry === "launch") adapter.online = false;
    await engine.startRun(workflow.id);
    await engine.idle();
    const { sessionId } = adapter.starts[0]!.start;
    const step = async () => (await context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId)))[0]!;
    if (entry === "resume") {
      await emit(sessionId, { type: "cli-session", cliSessionId: "cli_1" });
      // Written a while ago, as a start long before its loss is.
      await context.db
        .update(stepRuns)
        .set({ startDeliveredAt: new Date(Date.now() - 60_000) })
        .where(eq(stepRuns.sessionId, sessionId));
    }
    // Lost, or never reached: the runner's reconcile sends it again, and that start is written.
    const read = await step();
    adapter.online = true;
    await engine.reconcile(runnerId, []);
    await engine.idle();
    expect(adapter.starts).toHaveLength(2);
    expect((await step()).startDeliveredAt).not.toEqual(read.startDeliveredAt);
    if (entry === "resume") await internals.resumes.resume(read);
    else await internals.starts.launch(read.harness!, read.start!, read);
    await engine.idle();
    expect(adapter.starts).toHaveLength(2);
  },
);

/** A chat waiting on its question, with "Make it small." written while its runner was away (not delivered). */
async function chatWithUnsent() {
  const env = await setup(chatThenStep);
  const runId = await env.engine.startRun(env.workflow.id);
  const sessionId = env.adapter.starts[0]!.start.sessionId;
  await startDelivered(env.engine, sessionId);
  await env.emit(sessionId, { type: "cli-session", cliSessionId: "cli_1" });
  await env.emit(sessionId, {
    type: "question",
    questionId: "rq_1",
    payload: { kind: "choice", questions: [{ question: "Who for?", header: "Audience", options: [{ label: "Teams" }], multiSelect: false }] },
  });
  const [question] = await env.context.db.select().from(questions).where(eq(questions.runId, runId));
  env.adapter.online = false;
  await env.engine.sendChat(runId, "Make it small.");
  await env.engine.idle();
  env.adapter.online = true;
  env.adapter.sent.length = 0;
  const [message] = await env.context.db
    .select()
    .from(messages)
    .where(and(eq(messages.runId, runId), eq(messages.role, "user")));
  expect(message!.deliveredAt).toBeNull();
  const answer = () => env.engine.answer(question!.id, { kind: "choice", answers: { "Who for?": "Teams" } });
  const sent = () => env.adapter.sent.filter(([, text]) => text === "Make it small.");
  return { ...env, sessionId, message: message!, answer, sent };
}

// The owner answers (its sender's pass sends what the chat missed) while the runner's reconcile asks for the
// same. One pass runs per step at a time: whichever asked second runs after it, reads the rows again, and
// sends nothing more.
test.each(["answer", "reconcile"] as const)("a chat message asked for by two paths at once goes once (the %s's pass first)", async (first) => {
  const { context, engine, runnerId, sessionId, message, answer, sent } = await chatWithUnsent();
  // The first pass holds once it has read what is owed.
  const read = holdQuery(context.db, /from "messages" where .*"messages"\."delivered_at" is null/, "after");
  const asked = first === "answer" ? answer() : engine.reconcile(runnerId, [sessionId]);
  await read.held;
  await (first === "answer" ? engine.reconcile(runnerId, [sessionId]) : answer());
  // Asked again meanwhile: nothing goes before the pass under way does.
  expect(sent()).toEqual([]);
  read.release();
  await asked;
  await engine.idle();
  expect(sent()).toHaveLength(1);
  await delivered(engine, messages, message.id);
});

test("a steer asked for during a reconcile still joins its turn when that turn runs on", async () => {
  const { context, adapter, engine, runnerId, runId, sessionId } = await busyChat();
  const { queuedId } = await engine.sendChat(runId, "Also add tests.");
  // The runner reconnects, still running the turn; the owner sends the queued message into it meanwhile.
  const listing = holdQuery(context.db, /from "step_runs" inner join "runs" .*"step_runs"\."runner_id" = /, "after");
  const reconciled = engine.reconcile(runnerId, [sessionId]);
  await listing.held;
  await engine.steerQueued(runId, queuedId!);
  listing.release();
  await reconciled;
  await engine.idle();
  expect(adapter.steers).toEqual([[sessionId, "first", queuedId, "Also add tests."]]);
  expect(adapter.sent).toEqual([]);
});

test("chat messages written while the runner was away reach the session in the order written", async () => {
  const { context, adapter, engine, workflow, runnerId } = await setup(chatThenStep);
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  await startDelivered(engine, sessionId);
  // As the hub's adapters do, a send reads where the session runs before it writes.
  const send = adapter.send.bind(adapter);
  adapter.send = async (id, text) => {
    await context.db.select({ runnerId: stepRuns.runnerId }).from(stepRuns).where(eq(stepRuns.sessionId, id));
    return send(id, text);
  };
  for (let round = 1; round <= 10; round++) {
    adapter.online = false;
    await engine.sendChat(runId, `First ${round}`);
    await engine.sendChat(runId, `Second ${round}`);
    await engine.idle();
    adapter.online = true;
    adapter.sent.length = 0;
    // The runner is back: what it missed goes after the reconcile, the second after the first.
    await engine.reconcile(runnerId, [sessionId]);
    await engine.idle();
    expect(adapter.sent.map(([, text]) => text)).toEqual([`First ${round}`, `Second ${round}`]);
  }
});

test("stopping a reopened chat while it waits prevents a later exit acknowledgement from resuming it", async () => {
  const { context, adapter, engine, emit, trigger } = await jobSetup("chat");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const old = adapter.starts[0]!.start.sessionId;
  await emit(old, { type: "cli-session", cliSessionId: "cli_history" });
  await emit(old, { type: "outputs-accepted", values: {} });
  await engine.sendChat(runId, "Continue.");
  await engine.stopRun(runId);
  await emit(old, { type: "session-ended" });
  await engine.idle();
  expect(adapter.starts).toHaveLength(1);
  expect((await runOf(engine, runId)).run.status).toBe("failed");
});

test("a reopened chat sends prompt overflow only after its resumed start is written", async () => {
  const { context, adapter, engine, emit, trigger } = await jobSetup("chat");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const old = adapter.starts[0]!.start.sessionId;
  await emit(old, { type: "cli-session", cliSessionId: "cli_history" });
  await emit(old, { type: "outputs-accepted", values: {} });
  await engine.sendChat(runId, "a".repeat(100_000));
  await engine.sendChat(runId, "b".repeat(100_000));
  let write!: () => void;
  adapter.hold = new Promise<void>((resolve) => (write = resolve));
  try {
    await emit(old, { type: "session-ended" });
    // Held in the session's write turn, where the resume is decided after the event is handled.
    await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
    expect(adapter.starts[1]!.start.prompt).toContain("a".repeat(100_000));
    expect(adapter.sent).toEqual([]);
    write();
    await engine.stop();
    expect(adapter.sent).toEqual([[adapter.starts[1]!.start.sessionId, "b".repeat(100_000)]]);
  } finally {
    write();
  }
});

test("a successful chat cannot reopen on its revoked historical runner", async () => {
  const { context, adapter, engine, emit, trigger, runnerId } = await jobSetup("chat");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const old = adapter.starts[0]!.start.sessionId;
  await emit(old, { type: "cli-session", cliSessionId: "cli_history" });
  await emit(old, { type: "outputs-accepted", values: {} });
  await context.db.update(runners).set({ revokedAt: new Date() }).where(eq(runners.id, runnerId));
  await expect(engine.sendChat(runId, "Continue?")).rejects.toMatchObject({ code: "CLOSED" });
  expect((await runOf(engine, runId)).run.status).toBe("succeeded");
});

test("one runner's catch-up holds back no other runner's deliveries", async () => {
  const context = await ownerContext();
  const adapter = new Fake(["narrowPermissions"]);
  const engine = new Engine(context.db, adapter);
  onTestFinished(() => engine.stop());
  let seq = 0;
  const chatOn = async (name: string) => {
    const { runnerId } = await runnerWithClis(context, name);
    const harness = asCli(await call(router.harnesses.create, { name, runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
    const agent = await call(router.agents.create, { name: `${name} agent`, harnessId: harness.id, systemPrompt: "" }, { context });
    const workflow = await call(router.workflows.create, { name: `${name} chat` }, { context });
    const def: WorkflowDef = {
      trigger: { type: "manual", field: { id: "n_chat", key: "brief", type: "chat", label: "Brief", agentId: agent.id, prompt: "Ask." } },
      steps: [],
      edges: [],
    };
    await call(router.workflows.update, { id: workflow.id, name: `${name} chat`, def }, { context });
    const runId = await engine.startRun(workflow.id);
    const step = await agentStep(context.db, runId);
    const sessionId = step.sessionId!;
    for (const event of [
      { type: "turn-start", turnId: "t1", interruptible: true },
      { type: "turn-end", turnId: "t1" },
    ] as const)
      await engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
    return { runnerId, runId, sessionId };
  };
  const a = await chatOn("Workstation");
  const b = await chatOn("Laptop");
  // Runner A reconnects, and its catch-up waits on A's own session.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const narrow = adapter.narrowPermissions!.bind(adapter);
  const narrowing = vi.spyOn(adapter, "narrowPermissions").mockImplementation(async (sessionId, db) => {
    if (sessionId === a.sessionId) await held;
    return narrow(sessionId, db);
  });
  const reconciling = engine.reconcile(a.runnerId, [a.sessionId]);
  await vi.waitFor(() => expect(narrowing.mock.calls.map(([sessionId]) => sessionId)).toContain(a.sessionId));
  // Meanwhile a message to runner B's chat goes at once.
  await engine.sendChat(b.runId, "Hi from B");
  await vi.waitFor(() => expect(adapter.sent.map(([sessionId, text]) => [sessionId, text])).toContainEqual([b.sessionId, "Hi from B"]));
  release();
  await reconciling;
});
