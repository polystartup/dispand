import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agents, audit, chatQueue, harnesses, messages, personalGrants, roots, runs, stepRuns, tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import type { ToolExecutor } from "../tools/executor.ts";
import type { ToolStep, WorkflowDef } from "../workflows/model.ts";
import { Engine } from "./engine.ts";
import { TOOL_RESTARTED } from "./errors.ts";
import { CLOUD_SOURCE } from "./harness.ts";
import { FakeAdapter as Fake } from "./test-support.ts";
import type { Place, PlaceGate, PlaceWork } from "./places.ts";

// The engine asks its gate before working on a step's place, and a refusal writes nothing: what
// the work would have sent stays owed in its rows. Without a gate (every other test) nothing is asked.

/** Steers, as a CLI harness does. */
class FakeAdapter extends Fake {
  constructor() {
    super(["steer"]);
  }
}

/** Refuses the work `refuses` names, on the places `on` picks (every place by default); records each ask. */
class FakeGate implements PlaceGate {
  asked: [PlaceWork, Place][] = [];
  refuses = new Set<PlaceWork>();
  on: (place: Place) => boolean = () => true;
  admits(work: PlaceWork, place: Place) {
    this.asked.push([work, place]);
    return !(this.refuses.has(work) && this.on(place));
  }
  drives() {
    return true;
  }
  carry = { interrupt: async () => "failed" as const, steer: async () => false, stop: async () => false };
}

/** A Tool step call that settles only when it is cut. */
class PendingTools implements ToolExecutor {
  calls = 0;
  signals: AbortSignal[] = [];
  run(_workspaceId: string, _step: ToolStep, _values: unknown, signal: AbortSignal): ReturnType<ToolExecutor["run"]> {
    this.calls++;
    this.signals.push(signal);
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ ok: false, error: "cancelled" })));
  }
}

const chat = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_chat", key: "brief", type: "chat", label: "Brief", agentId, prompt: "Ask what to build." } },
  steps: [],
  edges: [],
});

const button = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
  steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId, prompt: "Write a note." }],
  edges: [{ from: "n_go", to: "n_note" }],
});

const tool = (): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
  steps: [
    {
      id: "n_repo",
      key: "create_repo",
      type: "tool",
      name: "Create repo",
      toolId: "tool_gh",
      action: "create_repository",
      inputs: [{ param: "name", source: { type: "value", value: "acme" } }],
    },
  ],
  edges: [{ from: "n_go", to: "n_repo" }],
});

async function setup(def: (agentId: string) => WorkflowDef, maxWorking = 5) {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "acceptEdits" }, { context }));
  await context.db.update(harnesses).set({ maxWorking }).where(eq(harnesses.id, harness.id));
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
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
  const gate = new FakeGate();
  const toolSteps = new PendingTools();
  const engine = new Engine(context.db, adapter, undefined, undefined, toolSteps, undefined, gate);
  onTestFinished(() => engine.stop());
  let seq = 0;
  const emit = (sessionId: string, event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  /** The run's one step that isn't a button (its chat, its agent step, its Tool step). */
  const step = async (runId: string) => (await context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId))).find((s) => s.nodeId !== "n_go")!;
  return { context, runnerId, workflow, adapter, gate, toolSteps, engine, emit, step };
}

test("a refused launch decides nothing and issues no grant", async () => {
  const { context, runnerId, workflow, adapter, gate, engine, step } = await setup(button);
  gate.refuses.add("launch");
  const runId = await engine.startRun(workflow.id);
  await engine.idle();
  // Its rows say a start is owed: the step runs a session whose start was never written.
  const owed = await step(runId);
  expect(owed).toMatchObject({ status: "running", sessionId: expect.any(String), startDeliveredAt: null });
  expect(adapter.starts).toEqual([]);
  expect(await context.db.select().from(personalGrants).where(eq(personalGrants.stepRunId, owed.id))).toEqual([]);
  expect(gate.asked).toContainEqual(["launch", { stepId: owed.id, sessionId: owed.sessionId }]);
  // Nothing was decided: the place's holder sends it once (a reconcile decides in the session's write turn, after any start under way).
  gate.refuses.clear();
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(adapter.starts.map((s) => s.start.sessionId)).toEqual([owed.sessionId]);
});

test("a refused narrowing only stores its session's permissions, which the holder's next delivery sends", async () => {
  const { context, workflow, adapter, gate, engine, step } = await setup(button);
  const narrowed: [string, boolean | undefined][] = [];
  adapter.narrowPermissions = async (sessionId, _db, _read, send) => (narrowed.push([sessionId, send]), send !== false);
  const runId = await engine.startRun(workflow.id);
  await engine.idle();
  const live = await step(runId);
  gate.refuses.add("narrow");
  await engine.narrowWorkspaceSessions(context.workspaceId);
  expect(gate.asked).toContainEqual(["narrow", { stepId: live.id, sessionId: live.sessionId }]);
  expect(narrowed).toEqual([[live.sessionId, false]]);
  await engine.deliver(live.id);
  expect(narrowed).toEqual([
    [live.sessionId, false],
    [live.sessionId, undefined],
  ]);
});

test("a refused hand-over leaves pending_action set", async () => {
  const { workflow, adapter, gate, engine, step } = await setup(button, 1);
  const first = await engine.startRun(workflow.id);
  const second = await engine.startRun(workflow.id);
  expect(await step(second)).toMatchObject({ working: false, queuedAt: expect.any(Date) });
  gate.refuses.add("handOver");
  // The first one's slot goes to the second, whose start is then owed to its place's holder.
  await engine.stopRun(first);
  await engine.idle();
  expect(await step(second)).toMatchObject({ working: true, pendingAction: { kind: "start" }, sessionId: null });
  expect(adapter.starts).toHaveLength(1);
  expect(gate.asked.filter(([work]) => work === "handOver")).toHaveLength(1);
});

test("a refused steer leaves its queued item steering", async () => {
  const { context, workflow, adapter, gate, engine, emit } = await setup(chat);
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  await emit(sessionId, { type: "turn-start", turnId: "first", interruptible: true });
  const { queuedId } = await engine.sendChat(runId, "Now");
  gate.refuses.add("message");
  await engine.steerQueued(runId, queuedId!);
  await engine.idle();
  expect(adapter.steers).toEqual([]);
  expect((await context.db.select().from(chatQueue).where(eq(chatQueue.id, queuedId!)))[0]!.state).toBe("steering");
  // Owed, unclaimed: the holder's next delivery claims it.
  expect((await context.db.select().from(messages).where(eq(messages.id, queuedId!)))[0]).toMatchObject({ deliveredAt: null });
});

/**
 * A steer another process wrote into the chat's running turn: its gate refused to send it, and hints this one. With `job`,
 * the chat is a Job's, whose root may pause; a workflow's run has none.
 */
async function refusedSteer({ context, workflow, adapter, gate, engine, emit }: Awaited<ReturnType<typeof setup>>, job = false) {
  const runId = job ? await engine.startJob((await chatTrigger(context)).id, context.ownerId) : await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  await emit(sessionId, { type: "turn-start", turnId: "first", interruptible: true });
  const { queuedId } = await engine.sendChat(runId, "Now");
  gate.refuses.add("message");
  await engine.steerQueued(runId, queuedId!);
  await engine.idle();
  gate.refuses.delete("message");
  return { runId, sessionId, queuedId: queuedId! };
}

/** A chat Trigger for the setup's agent. */
async function chatTrigger(context: Awaited<ReturnType<typeof setup>>["context"]) {
  const [agent] = await context.db.select({ id: agents.id }).from(agents);
  return call(
    router.triggers.create,
    { agentId: agent!.id, name: "Talk", instructions: "Ask what to build.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
}

test("a steer still owed when its turn ends, the turn having written after it, takes a slot again and goes on it; that slot then goes back and the queue moves on", async () => {
  const s = await setup(chat);
  const { context, adapter, engine, emit, step } = s;
  const { runId, sessionId, queuedId } = await refusedSteer(s);
  // The turn writes on after the steer, then ends before any pass sends it.
  await emit(sessionId, { type: "text", delta: "Still on it." });
  await emit(sessionId, { type: "turn-end", turnId: "first" });
  await engine.idle();
  expect(adapter.steers).toEqual([[sessionId, "first", queuedId, "Now"]]);
  // Its harness takes it as the next message, on the slot taken for it: that turn's end gives the slot back and acknowledges it.
  await emit(sessionId, { type: "steer-result", turnId: "first", requestId: queuedId, outcome: "queued" });
  await emit(sessionId, { type: "turn-start", turnId: "second", interruptible: true });
  await emit(sessionId, { type: "text", delta: "Done." });
  await emit(sessionId, { type: "turn-end", turnId: "second" });
  await engine.idle();
  expect(await step(runId)).toMatchObject({ working: false, turnStatus: "idle" });
  expect((await context.db.select().from(chatQueue).where(eq(chatQueue.id, queuedId)))[0]).toMatchObject({ state: "dispatched", ackedAt: expect.any(Date) });
  expect(adapter.steers).toHaveLength(1);
  expect(adapter.sent).toEqual([]);
});

test("a steer still owed when an interrupted turn ends waits for a slot like any input, behind a Job handed the one it freed, and then goes", async () => {
  const s = await setup(chat, 1);
  const { workflow, adapter, engine, emit, step } = s;
  adapter.interrupt = async () => "requested";
  const { runId, sessionId, queuedId } = await refusedSteer(s);
  const other = await engine.startRun(workflow.id);
  expect(await step(other)).toMatchObject({ working: false, queuedAt: expect.any(Date) });
  await engine.interruptChat(runId, "first");
  await emit(sessionId, { type: "turn-end", turnId: "first" });
  await engine.idle();
  // The freed slot went to the Job queued first; the chat queues for the next one.
  expect(await step(other)).toMatchObject({ working: true });
  expect(await step(runId)).toMatchObject({ working: false, queuedAt: expect.any(Date) });
  expect(adapter.steers).toEqual([]);
  await engine.stopRun(other);
  await engine.idle();
  expect(adapter.steers).toEqual([[sessionId, "first", queuedId, "Now"]]);
  expect(await step(runId)).toMatchObject({ working: true });
});

test.each(["its turn ran", "received after it went idle", "received as it went idle"] as const)(
  "a slot handed for a steer the runner took after its turn ended goes back once that steer's turn has run, and is kept for it until then (%s)",
  async (when) => {
    const ranFirst = when === "its turn ran";
    const s = await setup(chat, 1);
    const { context, workflow, adapter, engine, emit, step } = s;
    const runId = await engine.startRun(workflow.id);
    const sessionId = adapter.starts[0]!.start.sessionId;
    await emit(sessionId, { type: "turn-start", turnId: "first", interruptible: true });
    const { queuedId } = await engine.sendChat(runId, "Now");
    // A numbered session's steer, written and not received yet when its turn ends: owed until its receipt.
    await context.db.update(stepRuns).set({ startInput: 1 }).where(eq(stepRuns.sessionId, sessionId));
    const steer = adapter.steer!;
    adapter.steer = async (session, turnId, requestId, text, files) => {
      const written = await steer(session, turnId, requestId, text, files);
      await context.db.update(messages).set({ input: 2 }).where(eq(messages.id, requestId));
      return written;
    };
    adapter.onItsWay = async (_session, input) => input === 2;
    await engine.steerQueued(runId, queuedId!);
    await engine.idle();
    const other = await engine.startRun(workflow.id);
    await emit(sessionId, { type: "text", delta: "Still on it." });
    await emit(sessionId, { type: "turn-end", turnId: "first" });
    await engine.idle();
    // The freed slot went to the Job queued first; the chat queued for its steer, still owed.
    expect(await step(other)).toMatchObject({ working: true });
    expect(await step(runId)).toMatchObject({ working: false, queuedAt: expect.any(Date) });
    // Its receipt: the runner took it after the turn ended (or in the very instant it went idle), and runs it as a turn of its own.
    const deliveredAt = when === "received as it went idle" ? (await step(runId)).idleSince! : new Date();
    await context.db.update(messages).set({ deliveredAt }).where(eq(messages.id, queuedId!));
    const turn = async () => {
      await emit(sessionId, { type: "turn-start", turnId: "second", interruptible: true });
      await emit(sessionId, { type: "text", delta: "Done." });
      await emit(sessionId, { type: "turn-end", turnId: "second" });
      await engine.idle();
    };
    if (ranFirst) await turn();
    await engine.stopRun(other);
    await engine.idle();
    if (ranFirst) {
      // Handed the slot with nothing left to answer: it goes back, not held by an idle chat.
      expect(await step(runId)).toMatchObject({ working: false, queuedAt: null, pendingAction: null });
    } else {
      // Received, its turn not run yet: the slot stays for that turn, whose end gives it back.
      expect(await step(runId)).toMatchObject({ working: true, queuedAt: null });
      await turn();
      expect(await step(runId)).toMatchObject({ working: false });
    }
    expect(adapter.steers).toHaveLength(1);
  },
);

test.each(["a hint", "a reconnect", "its turn's end replayed"] as const)(
  "an idle chat owing a steer and held by nothing, found on %s while its root may not go on, is held for it, and sends it once the root goes on",
  async (how) => {
    const s = await setup(chat);
    const { context, runnerId, adapter, gate, engine, emit, step } = s;
    const { runId, sessionId } = await refusedSteer(s, true);
    const [run] = await context.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, runId));
    const root = (state: "paused" | "going") => context.db.update(roots).set({ state }).where(eq(roots.id, run!.rootId!));
    // Its turn ends with its root going: the slot goes back, and the wake after it is lost here (a crash, a moved place).
    await emit(sessionId, { type: "text", delta: "Still on it." });
    gate.refuses.add("wake");
    await emit(sessionId, { type: "turn-end", turnId: "first" });
    await engine.idle();
    gate.refuses.clear();
    expect(await step(runId)).toMatchObject({ working: false, pendingAction: null });
    // Its root may not go on now (a checkpoint here, a spent budget alike): the recovery holds it for that delivery.
    await root("paused");
    const { id } = await step(runId);
    const recover = async () => {
      if (how === "a hint") await engine.deliver(id);
      else if (how === "a reconnect") await engine.reconcile(runnerId, [sessionId]);
      // The turn's end was its third event.
      else await engine.onHarnessEvent(sessionId, { type: "turn-end", turnId: "first" }, { runnerId, seq: 3 });
      await engine.idle();
    };
    await recover();
    expect(await step(runId)).toMatchObject({ working: false, queuedAt: null, pendingAction: { kind: "deliver" } });
    expect(adapter.steers).toEqual([]);
    await root("going");
    await recover();
    expect(adapter.steers.map(([, , , text]) => text)).toEqual(["Now"]);
  },
);

test.each(["replayed", "hinted"] as const)("a chat whose start isn't recorded yet, %s, starts nothing again", async (how) => {
  const { context, runnerId, workflow, adapter, engine, emit, step } = await setup(chat);
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId;
  await emit(sessionId, { type: "turn-start", turnId: "first", interruptible: true });
  await emit(sessionId, { type: "turn-end", turnId: "first" });
  await engine.idle();
  // As a cloud chat with no instructions is while its start is written: its first turn's end applied, its start not
  // recorded yet (its write waits for that end), a message owed. A replay then (a boot) would start it again.
  const { id } = await step(runId);
  await context.db.update(stepRuns).set({ startDeliveredAt: null }).where(eq(stepRuns.id, id));
  await context.db.insert(messages).values({ id: "msg_hi", ownerId: context.ownerId, runId, stepRunId: id, role: "user", text: "Hi" });
  const starts = adapter.starts.length;
  // The turn's end was its second event.
  if (how === "replayed") await engine.onHarnessEvent(sessionId, { type: "turn-end", turnId: "first" }, { runnerId, seq: 2 });
  else await engine.deliver(id);
  await engine.idle();
  expect(adapter.starts).toHaveLength(starts);
});

test.each(["a hint", "a reconnect", "its turn's end replayed"] as const)(
  "an idle chat holding no slot, a steer still owed, is held while its root is paused, takes nothing on %s meanwhile, and takes a slot and sends it once the root goes on",
  async (how) => {
    const s = await setup(chat);
    const { context, runnerId, adapter, engine, emit, step } = s;
    const { runId, sessionId } = await refusedSteer(s, true);
    const [run] = await context.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, runId));
    const root = (state: "paused" | "going") => context.db.update(roots).set({ state }).where(eq(roots.id, run!.rootId!));
    // Its root paused when its turn ends: the slot goes back, and the steer is held for the root, as a message sent then is.
    await emit(sessionId, { type: "text", delta: "Still on it." });
    await root("paused");
    await emit(sessionId, { type: "turn-end", turnId: "first" });
    await engine.idle();
    expect(await step(runId)).toMatchObject({ working: false, turnStatus: "idle", pendingAction: { kind: "deliver" } });
    const { id } = await step(runId);
    const recover = async () => {
      if (how === "a hint") await engine.deliver(id);
      else if (how === "a reconnect") await engine.reconcile(runnerId, [sessionId]);
      // The turn's end was its third event.
      else await engine.onHarnessEvent(sessionId, { type: "turn-end", turnId: "first" }, { runnerId, seq: 3 });
      await engine.idle();
    };
    await recover();
    expect(adapter.steers).toEqual([]);
    // Still held: no slot taken and given back, no place in the queue.
    expect(await step(runId)).toMatchObject({ working: false, queuedAt: null, pendingAction: { kind: "deliver" } });
    // The root goes on, its own wake lost here (a crash, or the place moved): the next one sends it.
    await root("going");
    await recover();
    expect(adapter.steers.map(([, , , text]) => text)).toEqual(["Now"]);
    expect(await step(runId)).toMatchObject({ working: true });
  },
);

test("reconcile skips refused steps without unconfirming them", async () => {
  const { runnerId, workflow, adapter, gate, engine, emit, step } = await setup(chat);
  const kept = await engine.startRun(workflow.id);
  const lost = await engine.startRun(workflow.id);
  const keptStep = await step(kept);
  const lostStep = await step(lost);
  for (const s of [keptStep, lostStep]) await emit(s.sessionId!, { type: "turn-start", turnId: "first", interruptible: true });
  // Another process holds the first one's place: its runner reports neither session, and only the second resumes here.
  gate.refuses.add("reconcile");
  gate.on = (place) => place.stepId === keptStep.id;
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(await step(kept)).toMatchObject({ status: "running", turnStatus: "running", turnId: "first", startDeliveredAt: keptStep.startDeliveredAt });
  expect((await step(lost)).turnStatus).toBe("unknown");
  expect(adapter.starts.map((s) => s.start.sessionId)).toEqual([keptStep.sessionId, lostStep.sessionId, lostStep.sessionId]);
  expect(adapter.stops).toEqual([]);
});

test("recovery fails only the Tool steps whose caller the gate reports gone", async () => {
  const { context, workflow, gate, toolSteps, engine, step } = await setup(tool);
  const live = await engine.startRun(workflow.id);
  const gone = await engine.startRun(workflow.id);
  expect(toolSteps.calls).toBe(2);
  // This process stops: its calls are cut, and both steps are left running.
  await engine.stop();
  const liveStep = await step(live);
  gate.refuses.add("failTool");
  gate.on = (place) => place.stepId === liveStep.id;
  const recovering = new Engine(context.db, new FakeAdapter(), undefined, undefined, toolSteps, undefined, gate);
  onTestFinished(() => recovering.stop());
  await recovering.recover();
  expect((await step(live)).status).toBe("running");
  expect(await step(gone)).toMatchObject({ status: "failed", error: TOOL_RESTARTED });
  expect((await context.db.select({ status: runs.status }).from(runs).where(eq(runs.id, live)))[0]!.status).toBe("running");
  expect(toolSteps.calls).toBe(2);
});

test("a refused Tool step call claims nothing", async () => {
  const { workflow, gate, toolSteps, engine, step } = await setup(tool);
  gate.refuses.add("tool");
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(gate.asked.some(([work]) => work === "tool")).toBe(true));
  expect(toolSteps.calls).toBe(0);
  expect(await step(runId)).toMatchObject({ status: "pending", startedAt: null });
});

// `deliver`: what a place's holder runs for a step another process wrote work for.

test("deliver › a message written after the session's start is sent once", async () => {
  const { context, workflow, adapter, gate, engine, emit, step } = await setup(chat);
  const runId = await engine.startRun(workflow.id);
  const chatStep = await step(runId);
  await emit(chatStep.sessionId!, { type: "turn-start", turnId: "first", interruptible: true });
  await emit(chatStep.sessionId!, { type: "turn-end", turnId: "first" });
  // Another process writes it and is refused its delivery: it stays owed.
  gate.refuses.add("message");
  await engine.sendChat(runId, "Written elsewhere");
  await engine.idle();
  expect(adapter.sent).toEqual([]);
  gate.refuses.clear();
  await engine.deliver(chatStep.id);
  await engine.idle();
  await engine.deliver(chatStep.id);
  await engine.idle();
  expect(adapter.sent.map(([, text]) => text)).toEqual(["Written elsewhere"]);
  expect((await context.db.select().from(messages).where(eq(messages.runId, runId)))[0]!.deliveredAt).not.toBeNull();
});

test("deliver › a pass asks its place once per kind, however many rows it writes", async () => {
  const { context, workflow, adapter, gate, engine, emit, step } = await setup(chat);
  const runId = await engine.startRun(workflow.id);
  const chatStep = await step(runId);
  await emit(chatStep.sessionId!, { type: "turn-start", turnId: "first", interruptible: true });
  await emit(chatStep.sessionId!, { type: "turn-end", turnId: "first" });
  // Owed rows written meanwhile (another process's), then the owner's next message: its pass writes them all.
  for (const text of ["One", "Two", "Three"])
    await context.db.insert(messages).values({ id: `msg_${text}`, ownerId: context.ownerId, runId, stepRunId: chatStep.id, role: "user", text });
  const mark = gate.asked.length;
  await engine.sendChat(runId, "Four");
  await engine.idle();
  expect(adapter.sent.map(([, text]) => text)).toEqual(["One", "Two", "Three", "Four"]);
  expect(gate.asked.slice(mark).filter(([work]) => work === "message")).toHaveLength(1);
});

test("deliver › a refused message whose root paused writes nothing, not even a hold", async () => {
  const { context, workflow, adapter, gate, engine, emit, step } = await setup(chat);
  const runId = await engine.startRun(workflow.id);
  const chatStep = await step(runId);
  await emit(chatStep.sessionId!, { type: "turn-start", turnId: "first", interruptible: true });
  await emit(chatStep.sessionId!, { type: "turn-end", turnId: "first" });
  gate.refuses.add("message");
  await engine.sendChat(runId, "Written elsewhere");
  await engine.idle();
  // Owed to the place's holder, on its slot; then its root pauses at a checkpoint.
  expect(await step(runId)).toMatchObject({ working: true, pendingAction: null });
  const [run] = await context.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, runId));
  await context.db.update(roots).set({ state: "paused" }).where(eq(roots.id, run!.rootId!));
  // The gate is asked first: refused, nothing is held either (the slot stays where the holder decides).
  await engine.deliver(chatStep.id);
  await engine.idle();
  expect(adapter.sent).toEqual([]);
  expect(await step(runId)).toMatchObject({ working: true, pendingAction: null });
  expect(gate.asked.filter(([work]) => work === "message").length).toBeGreaterThanOrEqual(2);
});

test("deliver › a stopped step's session is ended and its Tool call cut", async () => {
  const chatRun = await setup(chat);
  const runId = await chatRun.engine.startRun(chatRun.workflow.id);
  const chatStep = await chatRun.step(runId);
  // Stopped by another process, which reaches neither the session nor the call.
  const elsewhere = new Engine(chatRun.context.db, new FakeAdapter());
  onTestFinished(() => elsewhere.stop());
  await elsewhere.stopRun(runId);
  expect(chatRun.adapter.stops).toEqual([]);
  await chatRun.engine.deliver(chatStep.id);
  await chatRun.engine.idle();
  expect(chatRun.adapter.stops).toEqual([chatStep.sessionId]);

  const toolRun = await setup(tool);
  const toolRunId = await toolRun.engine.startRun(toolRun.workflow.id);
  const toolStep = await toolRun.step(toolRunId);
  const signal = toolRun.toolSteps.signals[0]!;
  const other = new Engine(toolRun.context.db, new FakeAdapter());
  onTestFinished(() => other.stop());
  await other.stopRun(toolRunId);
  expect(signal.aborted).toBe(false);
  await toolRun.engine.deliver(toolStep.id);
  expect(signal.aborted).toBe(true);
});

test("deliver › an awaited call rejects when its pass fails, and a later call does the work", async () => {
  const chatRun = await setup(chat);
  const runId = await chatRun.engine.startRun(chatRun.workflow.id);
  const chatStep = await chatRun.step(runId);
  const elsewhere = new Engine(chatRun.context.db, new FakeAdapter());
  onTestFinished(() => elsewhere.stop());
  await elsewhere.stopRun(runId);
  // A database error under the pass: its caller learns it, rather than take the step as done.
  const steps = chatRun.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  vi.spyOn(steps, "holderWork").mockRejectedValueOnce(new Error("database unavailable"));
  await expect(chatRun.engine.deliver(chatStep.id)).rejects.toThrow("database unavailable");
  expect(chatRun.adapter.stops).toEqual([]);
  await chatRun.engine.deliver(chatStep.id);
  await chatRun.engine.idle();
  expect(chatRun.adapter.stops).toEqual([chatStep.sessionId]);
});

test("deliver › an awaited call rejects when a row's write fails, after the other rows went", async () => {
  const { context, workflow, adapter, engine, emit, step } = await setup(chat);
  const runId = await engine.startRun(workflow.id);
  const chatStep = await step(runId);
  await emit(chatStep.sessionId!, { type: "turn-start", turnId: "first", interruptible: true });
  await emit(chatStep.sessionId!, { type: "turn-end", turnId: "first" });
  // The chat holds its slot through its turn; two rows are owed meanwhile (another process's).
  await engine.sendChat(runId, "Zero");
  await engine.idle();
  for (const text of ["One", "Two"])
    await context.db.insert(messages).values({ id: `msg_${text}`, ownerId: context.ownerId, runId, stepRunId: chatStep.id, role: "user", text });
  // The first row's write meets a database error.
  const send = adapter.send.bind(adapter);
  vi.spyOn(adapter, "send")
    .mockImplementationOnce(() => Promise.reject(new Error("database unavailable")))
    .mockImplementation(send);
  await expect(engine.deliver(chatStep.id)).rejects.toThrow("database unavailable");
  expect(adapter.sent.map(([, text]) => text)).toEqual(["Zero", "Two"]);
  await engine.deliver(chatStep.id);
  expect(adapter.sent.map(([, text]) => text)).toEqual(["Zero", "Two", "One"]);
});

test("deliver › a step that succeeded keeps its session: it ends it itself", async () => {
  const { workflow, adapter, engine, emit, step } = await setup(button);
  const runId = await engine.startRun(workflow.id);
  const noteStep = await step(runId);
  // Its last model call may still be under way: a stop now would cut it, and lose its usage.
  await emit(noteStep.sessionId!, { type: "result", text: "Done: the note." });
  await engine.idle();
  expect(await step(runId)).toMatchObject({ status: "succeeded" });
  const stops = [...adapter.stops];
  await engine.deliver(noteStep.id);
  await engine.idle();
  expect(adapter.stops).toEqual(stops);
});

test("a stopped step's sessions end, the one it was replacing too while that one is still owed its end", async () => {
  // Stopped here: its session and the one it waits to replace are told to end.
  const here = await setup(chat);
  const hereRun = await here.engine.startRun(here.workflow.id);
  const replacing = await here.step(hereRun);
  await here.context.db
    .update(stepRuns)
    .set({ resumeAfterSession: { sessionId: "ses_old", ended: false } })
    .where(eq(stepRuns.id, replacing.id));
  await here.engine.stopRun(hereRun);
  expect(here.adapter.stops).toEqual([replacing.sessionId, "ses_old"]);

  // Stopped by another process: its place's holder delivers both ends.
  const held = await setup(chat);
  const heldRun = await held.engine.startRun(held.workflow.id);
  const owed = await held.step(heldRun);
  await held.context.db
    .update(stepRuns)
    .set({ resumeAfterSession: { sessionId: "ses_old", ended: false } })
    .where(eq(stepRuns.id, owed.id));
  const elsewhere = new Engine(held.context.db, new FakeAdapter());
  onTestFinished(() => elsewhere.stop());
  await elsewhere.stopRun(heldRun);
  await held.engine.deliver(owed.id);
  await held.engine.idle();
  expect(held.adapter.stops).toEqual([owed.sessionId, "ses_old"]);

  // A held CLI turn drains in the step's own session: it is told once.
  const draining = await setup(chat);
  const drainingRun = await draining.engine.startRun(draining.workflow.id);
  const drained = await draining.step(drainingRun);
  await draining.context.db
    .update(stepRuns)
    .set({ resumeAfterSession: { sessionId: drained.sessionId!, ended: false } })
    .where(eq(stepRuns.id, drained.id));
  await draining.engine.stopRun(drainingRun);
  expect(draining.adapter.stops).toEqual([drained.sessionId]);

  // One that has ended already isn't told again.
  const ended = await setup(chat);
  const endedRun = await ended.engine.startRun(ended.workflow.id);
  const done = await ended.step(endedRun);
  await ended.context.db
    .update(stepRuns)
    .set({ resumeAfterSession: { sessionId: "ses_old", ended: true } })
    .where(eq(stepRuns.id, done.id));
  await ended.engine.stopRun(endedRun);
  expect(ended.adapter.stops).toEqual([done.sessionId]);
});

// `carried`: what the process driving a cloud session runs for a call another process's gate carried to it.

test("carried › an interrupt runs the session's own interrupt here, and writes nothing of the caller's", async () => {
  const { context, workflow, engine, emit, step } = await setup(chat);
  const runId = await engine.startRun(workflow.id);
  const chatStep = await step(runId);
  await emit(chatStep.sessionId!, { type: "turn-start", turnId: "first", interruptible: true });
  const before = await step(runId);
  const audited = (await context.db.select().from(audit)).length;
  const adapter = new Fake(["interrupt"]);
  const driver = new Engine(context.db, adapter);
  onTestFinished(() => driver.stop());
  expect(await driver.carried.interrupt(chatStep.sessionId!, "first")).toBe("requested");
  expect(adapter.interrupts).toEqual([[chatStep.sessionId, "first"]]);
  // The caller records it (its Audit row) and withdraws its turn: the driver does neither again.
  expect((await context.db.select().from(audit)).length).toBe(audited);
  expect(await step(runId)).toEqual(before);
  // An adapter that can't interrupt, or fails to, answers so.
  expect(await new Engine(context.db, new Fake()).carried.interrupt(chatStep.sessionId!, "first")).toBe("failed");
  adapter.interrupt = () => Promise.reject(new Error("gone"));
  expect(await driver.carried.interrupt(chatStep.sessionId!, "first")).toBe("failed");
});

test("carried › a stop ends the cloud session here, whatever its step's state", async () => {
  const { context, workflow, engine, step } = await setup(chat);
  const runId = await engine.startRun(workflow.id);
  const chatStep = await step(runId);
  const adapter = new Fake();
  const driver = new Engine(context.db, adapter);
  onTestFinished(() => driver.stop());
  expect(await driver.carried.stop(chatStep.sessionId!)).toBe(true);
  expect(adapter.stops).toEqual([chatStep.sessionId]);
  expect(adapter.stopSources).toEqual([CLOUD_SOURCE]);
  expect(await step(runId)).toMatchObject({ status: "running" });
});

test("deliver › called twice at once, each row goes once", async () => {
  const { workflow, adapter, gate, engine, emit, step } = await setup(chat);
  const runId = await engine.startRun(workflow.id);
  const chatStep = await step(runId);
  await emit(chatStep.sessionId!, { type: "turn-start", turnId: "first", interruptible: true });
  await emit(chatStep.sessionId!, { type: "turn-end", turnId: "first" });
  gate.refuses.add("message");
  await engine.sendChat(runId, "One");
  await engine.idle();
  gate.refuses.clear();
  await Promise.all([engine.deliver(chatStep.id), engine.deliver(chatStep.id)]);
  await engine.idle();
  expect(adapter.sent.map(([, text]) => text)).toEqual(["One"]);
});

test("deliver › a slot handed to a queued step whose hand-over was refused starts it", async () => {
  const { workflow, adapter, gate, engine, step } = await setup(button, 1);
  const first = await engine.startRun(workflow.id);
  const second = await engine.startRun(workflow.id);
  gate.refuses.add("handOver");
  await engine.stopRun(first);
  await engine.idle();
  const owed = await step(second);
  expect(owed).toMatchObject({ status: "pending", working: true, pendingAction: { kind: "start" } });
  gate.refuses.clear();
  await engine.deliver(owed.id);
  await engine.idle();
  expect(adapter.starts).toHaveLength(2);
  expect(await step(second)).toMatchObject({ status: "running", pendingAction: null });
});
