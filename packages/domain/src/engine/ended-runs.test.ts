import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agents, organizations, questions, runs, stepRuns, tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { sweepContent } from "../retention/sweep.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import type { ToolExecutor } from "../tools/executor.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { Engine } from "./engine.ts";
import { RUN_ENDED, TOOL_RESTARTED } from "./errors.ts";
import { FakeAdapter } from "./test-support.ts";

// A run that has ended hands none of its steps a slot again: a step goes on only while its turn is
// under way (a session's, or a Tool step's call), and every other one closes (`Engine.closeEnded`).

const DAY = 24 * 60 * 60_000;

async function setup(def: (agentId: string) => WorkflowDef, toolSteps?: ToolExecutor) {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "acceptEdits" }, { context }));
  // Its unattended questions reach a person: escalation is on (a new agent starts with it off).
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief.", escalateMode: "auto" }, { context });
  // `create_repository(name)`, for the Tool step.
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
  const workflow = await call(router.workflows.create, { name: "Branches" }, { context });
  await call(router.workflows.update, { id: workflow.id, name: "Branches", def: def(agent.id) }, { context });
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter, undefined, undefined, toolSteps);
  onTestFinished(() => engine.stop());
  let seq = 0;
  const emit = (sessionId: string, event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  const step = async (runId: string, nodeId: string) =>
    (
      await context.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, nodeId)))
    )[0]!;
  const questionsOf = (runId: string) => context.db.select().from(questions).where(eq(questions.runId, runId));
  return { context, runnerId, workflow, adapter, engine, emit, step, questionsOf };
}

/** A button, then one agent step per node, all at once. */
const branches =
  (...nodes: string[]) =>
  (agentId: string): WorkflowDef => ({
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: nodes.map((id) => ({ id, key: id.slice(2), type: "agent" as const, name: id, agentId, prompt: "Work." })),
    edges: nodes.map((to) => ({ from: "n_go", to })),
  });

const choice = (question: string) => ({
  kind: "choice" as const,
  questions: [{ question, header: "Pick", multiSelect: false, options: [{ label: "A", description: "" }] }],
});

const crash = { type: "error", message: "The CLI crashed" } as const;

test("a branch waiting on its question closes when another fails, and the run's content goes once its period has passed", async () => {
  const { context, workflow, adapter, engine, emit, step, questionsOf } = await setup(branches("n_ask", "n_crash"));
  const runId = await engine.startRun(workflow.id);
  const [ask, crashing] = [await step(runId, "n_ask"), await step(runId, "n_crash")];
  await emit(ask.sessionId!, { type: "question", questionId: "rq_1", payload: choice("Which?") });
  expect(await step(runId, "n_ask")).toMatchObject({ status: "waiting" });

  await emit(crashing.sessionId!, crash);
  expect(await step(runId, "n_ask")).toMatchObject({ status: "failed", error: RUN_ENDED, finishedAt: expect.any(Date), working: false });
  expect((await questionsOf(runId)).map((q) => q.status)).toEqual(["expired"]);
  // Its CLI, still waiting for the answer, is told to end, as the one that failed is.
  expect(adapter.stops).toEqual([crashing.sessionId, ask.sessionId]);

  // Nothing of it is left open: retention empties it once its period has passed.
  await context.db.update(organizations).set({ contentRetentionDays: 1 }).where(eq(organizations.id, context.organizationId));
  expect((await sweepContent(context.db, new Date(Date.now() + 2 * DAY))).runs).toBe(1);
  expect((await context.db.select({ at: runs.contentRemovedAt }).from(runs).where(eq(runs.id, runId)))[0]!.at).toEqual(expect.any(Date));
});

test("a branch whose turn is under way goes on once another fails, and ends as it would", async () => {
  const { workflow, adapter, engine, emit, step } = await setup(branches("n_work", "n_crash"));
  const runId = await engine.startRun(workflow.id);
  const [work, crashing] = [await step(runId, "n_work"), await step(runId, "n_crash")];
  await emit(crashing.sessionId!, crash);
  expect(await step(runId, "n_work")).toMatchObject({ status: "running", working: true });
  expect(adapter.stops).toEqual([crashing.sessionId]);

  await emit(work.sessionId!, { type: "result", text: "Done." });
  expect(await step(runId, "n_work")).toMatchObject({ status: "succeeded", outputs: { result: "Done." } });
});

test("a branch of an ended run that asks a question closes instead: nobody is asked", async () => {
  const { workflow, adapter, engine, emit, step, questionsOf } = await setup(branches("n_work", "n_crash"));
  const runId = await engine.startRun(workflow.id);
  const [work, crashing] = [await step(runId, "n_work"), await step(runId, "n_crash")];
  await emit(crashing.sessionId!, crash);
  await emit(work.sessionId!, { type: "question", questionId: "rq_1", payload: choice("Which?") });
  expect(await step(runId, "n_work")).toMatchObject({ status: "failed", error: RUN_ENDED, working: false });
  expect(await questionsOf(runId)).toEqual([]);
  expect(adapter.stops).toEqual([crashing.sessionId, work.sessionId]);
});

test("a branch of an ended run whose session is lost closes instead of resuming, counted", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const { workflow, adapter, engine, emit, step } = await setup(branches("n_work", "n_crash"));
  const runId = await engine.startRun(workflow.id);
  const [work, crashing] = [await step(runId, "n_work"), await step(runId, "n_crash")];
  await emit(crashing.sessionId!, crash);
  await emit(work.sessionId!, { type: "error", kind: "not-running", message: "gone" });
  // Its resume is decided in the session's write turn, after the event is handled.
  await engine.idle();
  expect(await step(runId, "n_work")).toMatchObject({ status: "failed", error: RUN_ENDED, working: false });
  expect(adapter.starts).toHaveLength(2);
  expect(await t.metrics()).toContainEqual({ name: "dispand.engine.ended_steps", attributes: {} });
});

test("a reconcile keeps an ended run's turn going on its live session, and closes the branches whose session is gone or can't go on", async () => {
  const { context, runnerId, workflow, adapter, engine, emit, step, questionsOf } = await setup(branches("n_live", "n_lost", "n_stuck", "n_crash"));
  const runId = await engine.startRun(workflow.id);
  const [live, stuck, crashing] = [await step(runId, "n_live"), await step(runId, "n_stuck"), await step(runId, "n_crash")];
  // Its answer, given while its runner was away, never reached it.
  await emit(live.sessionId!, { type: "question", questionId: "rq_1", payload: choice("Which?") });
  adapter.online = false;
  await engine.answer((await questionsOf(runId))[0]!.id, { kind: "choice", answers: { "Which?": "A" } });
  await engine.idle();
  adapter.online = true;
  expect(await step(runId, "n_live")).toMatchObject({ status: "running", working: true, pendingAction: null });
  await emit(crashing.sessionId!, crash);
  // Left waiting, with no slot, as a run that failed before this fix left its waiting branches.
  await context.db.update(stepRuns).set({ status: "waiting", working: false }).where(eq(stepRuns.id, stuck.id));

  const narrowed = vi.fn(async () => true);
  adapter.narrowPermissions = narrowed;

  await engine.reconcile(runnerId, [live.sessionId!, stuck.sessionId!]);
  await engine.idle();
  // The one going on does so under its permissions narrowed, as every live session, and gets what it missed.
  expect(narrowed).toHaveBeenCalledExactlyOnceWith(live.sessionId);
  expect(adapter.answers.map(([session, id]) => [session, id])).toEqual([
    [live.sessionId, "rq_1"],
    [live.sessionId, "rq_1"],
  ]);
  expect(await step(runId, "n_live")).toMatchObject({ status: "running", working: true });
  expect(await step(runId, "n_lost")).toMatchObject({ status: "failed", error: RUN_ENDED });
  expect(await step(runId, "n_stuck")).toMatchObject({ status: "failed", error: RUN_ENDED });
  // The live session whose step closed is told to end, as the failed one was; the one going on isn't.
  expect(adapter.stops).toEqual([crashing.sessionId, stuck.sessionId]);
});

/** Chat "list" gives `items` → loop "each" over it (body "do"), and beside it agent "crash". */
const loopBeside = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_chat", key: "list", type: "chat", label: "List", agentId, prompt: "Ask." } },
  steps: [
    { id: "n_each", key: "each", type: "loop", name: "Each", list: { type: "output", nodeId: "n_chat", name: "items" }, maxIterations: 20 },
    { id: "n_do", key: "do", type: "agent", name: "Do", agentId, prompt: "Do {{each.item}}.", loopId: "n_each" },
    { id: "n_crash", key: "crash", type: "agent", name: "Crash", agentId, prompt: "Work." },
  ],
  edges: [
    { from: "n_chat", to: "n_each" },
    { from: "n_chat", to: "n_crash" },
  ],
});

test("a loop beside a branch that fails closes, its iteration under way goes on, and a restart closes a loop an ended run left running", async () => {
  const { context, workflow, adapter, engine, emit, step } = await setup(loopBeside);
  const runId = await engine.startRun(workflow.id);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { items: '["a","b"]' } });
  const crashing = await step(runId, "n_crash");
  const doing = adapter.starts.find((s) => s.start.prompt === "Do a.")!.start.sessionId;
  await emit(crashing.sessionId!, crash);
  expect(await step(runId, "n_each")).toMatchObject({ status: "failed", error: RUN_ENDED });
  expect(await step(runId, "n_do")).toMatchObject({ status: "running", iteration: 1 });
  await emit(doing, { type: "result", text: "did a" });
  expect((await context.db.select().from(stepRuns).where(eq(stepRuns.nodeId, "n_do"))).map((s) => [s.iteration, s.status])).toEqual([[1, "succeeded"]]);

  // Left running, as a run that failed before this fix left its loop: the next start closes it.
  await context.db.update(stepRuns).set({ status: "running", error: null, finishedAt: null }).where(eq(stepRuns.nodeId, "n_each"));
  const restarted = new Engine(context.db, new FakeAdapter());
  onTestFinished(() => restarted.stop());
  await restarted.recover();
  expect(await step(runId, "n_each")).toMatchObject({ status: "failed", error: RUN_ENDED });
});

/** Chat "talk", and beside it, with no edge from the chat, agent "crash": both start at once. */
const chatBeside = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_chat", key: "talk", type: "chat", label: "Talk", agentId, prompt: "Talk." } },
  steps: [{ id: "n_crash", key: "crash", type: "agent", name: "Crash", agentId, prompt: "Work." }],
  edges: [],
});

test("a chat closed because another branch failed after it started stays over: its run could never finish", async () => {
  const { workflow, engine, emit, step } = await setup(chatBeside);
  const runId = await engine.startRun(workflow.id);
  const chat = await step(runId, "n_chat");
  await emit(chat.sessionId!, { type: "turn-start", turnId: "first", interruptible: true });
  await emit(chat.sessionId!, { type: "turn-end", turnId: "first" });
  await emit((await step(runId, "n_crash")).sessionId!, crash);
  expect(await step(runId, "n_chat")).toMatchObject({ status: "failed", error: RUN_ENDED });

  await expect(engine.sendChat(runId, "Go on.", undefined, [], true)).rejects.toMatchObject({ code: "CLOSED" });
  expect(await step(runId, "n_chat")).toMatchObject({ status: "failed", error: RUN_ENDED });
  expect(await step(runId, "n_crash")).toMatchObject({ status: "failed" });
});

/** Chat "list" gives `items` → agent "gone" and loop "each" (body "do"), ready together, "gone" first. */
const startsTogether = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_chat", key: "list", type: "chat", label: "List", agentId, prompt: "Ask." } },
  steps: [
    { id: "n_gone", key: "gone", type: "agent", name: "Gone", agentId, prompt: "Work." },
    { id: "n_each", key: "each", type: "loop", name: "Each", list: { type: "output", nodeId: "n_chat", name: "items" }, maxIterations: 20 },
    { id: "n_do", key: "do", type: "agent", name: "Do", agentId, prompt: "Do {{each.item}}.", loopId: "n_each" },
  ],
  edges: [
    { from: "n_chat", to: "n_gone" },
    { from: "n_chat", to: "n_each" },
  ],
});

test("a start that fails the run ends its batch: a loop ready beside it never starts", async () => {
  const { context, workflow, adapter, engine, emit, step } = await setup(startsTogether);
  const runId = await engine.startRun(workflow.id);
  // Its agent is deleted while the chat talks: the next start of it fails the run.
  await context.db.delete(agents);
  await emit(adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { items: '["a"]' } });
  expect((await context.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]).toEqual({ status: "failed" });
  expect(await step(runId, "n_gone")).toMatchObject({ status: "failed" });
  expect(await step(runId, "n_each")).toMatchObject({ status: "pending", startedAt: null });
  expect(adapter.starts).toHaveLength(1);
});

/** Records each Tool step call, which settles only when `settle` is called or the engine stops. */
class HeldTools implements ToolExecutor {
  calls = 0;
  settle!: () => void;
  run(_ownerId: string, _step: unknown, _values: unknown, signal: AbortSignal): ReturnType<ToolExecutor["run"]> {
    this.calls++;
    return new Promise((resolve) => {
      this.settle = () => resolve({ ok: true, outputs: { result: "made" } });
      signal.addEventListener("abort", () => resolve({ ok: false, error: "cancelled" }));
    });
  }
}

/** Chat "brief" gives `name` → Tool "create_repo", and beside it agent "crash". */
const toolBeside = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_chat", key: "brief", type: "chat", label: "Brief", agentId, prompt: "Ask." } },
  steps: [
    {
      id: "n_repo",
      key: "create_repo",
      type: "tool",
      name: "Create repo",
      toolId: "tool_gh",
      action: "create_repository",
      inputs: [{ param: "name", source: { type: "output", nodeId: "n_chat", name: "name" } }],
    },
    { id: "n_crash", key: "crash", type: "agent", name: "Crash", agentId, prompt: "Work." },
  ],
  edges: [
    { from: "n_chat", to: "n_repo" },
    { from: "n_chat", to: "n_crash" },
  ],
});

async function toolSetup() {
  const held = new HeldTools();
  const s = await setup(toolBeside, held);
  const runId = await s.engine.startRun(s.workflow.id);
  await s.emit(s.adapter.starts[0]!.start.sessionId, { type: "outputs-accepted", values: { name: "acme" } });
  expect(held.calls).toBe(1);
  await s.emit((await s.step(runId, "n_crash")).sessionId!, crash);
  return { ...s, held, runId };
}

test("a Tool step's call under way goes on once another branch fails, and settles as it would", async () => {
  const { step, held, runId } = await toolSetup();
  expect(await step(runId, "n_repo")).toMatchObject({ status: "running" });
  held.settle();
  await vi.waitFor(async () => expect(await step(runId, "n_repo")).toMatchObject({ status: "succeeded", outputs: { result: "made" } }));
});

test("a Tool step of an ended run that a restart cut fails once Dispand is back", async () => {
  const { context, engine, step, held, runId } = await toolSetup();
  // A stop cuts the call and writes nothing: the step is still running when Dispand comes back.
  await engine.stop();
  expect(await step(runId, "n_repo")).toMatchObject({ status: "running" });
  const restarted = new Engine(context.db, new FakeAdapter(), undefined, undefined, held);
  onTestFinished(() => restarted.stop());
  await restarted.recover();
  expect(await step(runId, "n_repo")).toMatchObject({ status: "failed", error: TOOL_RESTARTED });
  expect(held.calls).toBe(1);
});
