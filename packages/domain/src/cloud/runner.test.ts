import { call } from "@orpc/server";
import { TEXT } from "@dispand/runner-protocol";
import OpenAI from "openai";
import type { CloudEvent } from "../messages/record-result.ts";
import { currentTraceId, stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  audit,
  chatQueue,
  cloudSessions,
  toolEffects,
  harnesses,
  messages,
  modelPrices,
  questions,
  roots,
  runs,
  spending,
  spendingCalls,
  spendingReservations,
  stepRuns,
  waits,
} from "../db/schema.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { RoutingAdapter } from "../engine/routing-adapter.ts";
import { answerText, REPLIED, RESUME_PROMPT } from "../engine/answers.ts";
import { STOPPED } from "../engine/errors.ts";
import { CLOUD_SOURCE } from "../engine/harness.ts";
import type { PlaceGate } from "../engine/places.ts";
import { stepView } from "../engine/views.ts";
import { heldRefusal } from "../workspace/gate.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, pendingQuestion, runEnded, setHeld, whenRun } from "../runners/test-support.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { writeMemory } from "../memory/store.ts";
import { TEXTS } from "./builtins.ts";
import { createModelClient, MAX_RETRY_WAIT_MS, MODEL_RETRIES } from "./clients.ts";
import { fakeFetch, fixture } from "./fake-fetch.ts";
import { OMITTED_TEXT, type ChatItem, type TurnInput } from "./model-client.ts";
import { fakeModel, say, use, type Script } from "./test-model.ts";
import { CloudRunner, combineToolCallers, textStream, type ToolCaller } from "./runner.ts";
import { platformToolCaller } from "../platform/cloud.ts";
import { stored } from "../messages/index.ts";
import { cutCallId } from "../tools/effect-settling.ts";

/** Two MCP-like tools; `hold` keeps calls of `create_repo` running. */
function fakeTools(hold = false) {
  const calls: [string, unknown][] = [];
  const unasked = new Set<string>();
  const spec = (key: string, label: string, description: string) => ({
    key,
    label,
    spec: { name: "", description, inputSchema: { type: "object" } },
    always: true as const,
    ...(unasked.has(key) ? { ask: false as const } : {}),
  });
  const tools: ToolCaller = {
    specs: async () => [spec("t1:create_repo", "GitHub create_repo", "Create a repository"), spec("t1:list_repos", "GitHub list_repos", "List repositories")],
    call: async (_session, key, args) => {
      calls.push([key, args]);
      if (hold && key === "t1:create_repo") await new Promise(() => {});
      return { text: `ran ${key}`, isError: false };
    },
    allowAlways: async (_session, key) => void unasked.add(key),
  };
  return { tools, calls };
}

const lastTool = (items: ChatItem[]) => items.findLast((i) => i.role === "tool") as Extract<ChatItem, { role: "tool" }>;

async function cloudChat(
  model: ReturnType<typeof fakeModel>,
  tools = fakeTools().tools,
  reserve?: ConstructorParameters<typeof CloudRunner>[2]["reserve"],
  gate?: PlaceGate,
) {
  const empty = (agentId: string): WorkflowDef => {
    const def = chat(agentId);
    return { ...def, trigger: { ...def.trigger, field: { ...def.trigger.field, prompt: "" } } as WorkflowDef["trigger"] };
  };
  const { context, workflow } = await setup(empty, { client: model.client });
  // One runner drives the session, as in the app: the engine's own.
  const runner = new CloudRunner(context.db, context.secrets, { client: model.client, tools, ...(reserve ? { reserve } : {}), ...(gate ? { gate } : {}) });
  const engine = new Engine(context.db, new RoutingAdapter(context.db, new CliHarnessAdapter(context.db, context.hub, context.secrets), runner), runner);
  onTestFinished(() => engine.stop());
  runner.onEvent((sessionId, event, seq) => engine.onCloudEvent(sessionId, event, seq));
  const runId = await engine.startRun(workflow.id);
  // Its start went, with the turn's end it emits: the chat waits between turns.
  await engine.idle();
  expect((await stepOf(engine, runId, "n_chat")).turnStatus).toBe("idle");
  const sessionId = (await stepOf(engine, runId, "n_chat")).sessionId!;
  const session = async () => (await context.db.select().from(cloudSessions).where(eq(cloudSessions.id, sessionId)))[0]!;
  return { context, runner, sessionId, session };
}

test("a draining server lets a cloud session's tool call finish, then lets go before its next model call; the next start goes on", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const { tools, calls } = fakeTools();
  const call = tools.call;
  const started: string[] = [];
  tools.call = async (...args) => (started.push(args[1]), await held, call(...args));
  const model = fakeModel(use("GitHub_create_repo", { name: "x" }, "c1"), say("Done."));
  const { context, runner, sessionId, session } = await cloudChat(model, tools);
  await tools.allowAlways!(sessionId, "t1:create_repo");
  await runner.send(sessionId, "Make it.");
  await vi.waitFor(() => expect(started).toHaveLength(1));
  let drained = false;
  const drain = runner.drain().then(() => (drained = true));
  await new Promise((resolve) => setTimeout(resolve, 100));
  // Its tool call is waited for.
  expect(drained).toBe(false);
  release();
  await drain;
  // Answered, and no model call after it: the session still runs, for the next start.
  expect(lastTool((await session()).items)).toMatchObject({ callId: "c1", result: "ran t1:create_repo" });
  expect(model.inputs).toHaveLength(1);
  expect((await session()).status).toBe("running");
  await runner.close();

  const next = new CloudRunner(context.db, context.secrets, { client: model.client, tools });
  const engine = new Engine(context.db, new RoutingAdapter(context.db, new CliHarnessAdapter(context.db, context.hub, context.secrets), next), next);
  onTestFinished(() => engine.stop());
  next.onEvent((id, event, seq) => engine.onCloudEvent(id, event, seq));
  await engine.recover();
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  expect(calls).toHaveLength(1);
});

test.each([false, true])(
  "interrupt fences late model output and errors, preserves partial text, and resumes the same session (late failure: %s)",
  async (fail) => {
    let release!: () => void;
    let lateDone = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = fakeModel(async (input) => {
      input.onText("Partial answer");
      await held;
      input.onText(" late text");
      lateDone = true;
      if (fail) throw new Error("late provider failure");
      return { text: "Late answer" };
    }, say("New answer"));
    const { runner, sessionId, session } = await cloudChat(model);
    const events: unknown[] = [];
    runner.onEvent(async (_id, event) => {
      events.push(event);
    });
    await runner.send(sessionId, "First input");
    await vi.waitFor(() => expect(events).toContainEqual({ type: "text", delta: "Partial answer", newMessage: true }));
    const first = (await session()).turnId!;
    expect(await runner.interrupt(sessionId, first)).toBe("requested");
    expect(await session()).toMatchObject({ status: "idle", pending: null, inFlight: null });
    expect((await session()).items).toContainEqual({ role: "user", text: "First input" });
    expect((await session()).items).toContainEqual({ role: "assistant", text: "Partial answer", toolCalls: [] });
    await runner.send(sessionId, "Next input");
    await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
    await vi.waitFor(async () => expect((await session()).status).toBe("idle"));
    release();
    await vi.waitFor(() => expect(lateDone).toBe(true));
    expect(model.inputs[0]!.signal.aborted).toBe(true);
    expect(events).not.toContainEqual({ type: "text", delta: " late text" });
    expect(events).not.toContainEqual(expect.objectContaining({ type: "error" }));
    expect((await session()).items.at(-1)).toMatchObject({ role: "assistant", text: "New answer" });
    expect(model.inputs[1]!.items).toEqual(
      expect.arrayContaining([
        { role: "user", text: "First input" },
        { role: "assistant", text: "Partial answer", toolCalls: [] },
        { role: "user", text: "Next input" },
      ]),
    );
  },
);

test("a cloud call's row shows what the model gave it, in its order, and the turn's end shows on its answer", async () => {
  const tools: ToolCaller = {
    specs: async () => [{ key: "tool", label: "Tool", ask: false, spec: { name: "", description: "", inputSchema: { type: "object" } } }],
    call: async () => ({ text: "3 invoices", isError: false }),
  };
  const model = fakeModel(use("Tool", { limit: 5, query: "unpaid invoices", filter: { year: 2026 } }), say("Found 3."));
  const { context, runner, sessionId, session } = await cloudChat(model, tools);
  await runner.send(sessionId, "Find the unpaid invoices");
  await vi.waitFor(async () => expect((await session()).items.at(-1)).toMatchObject({ role: "assistant", text: "Found 3." }));
  const runId = (await context.db.select({ runId: stepRuns.runId }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId)))[0]!.runId;
  await vi.waitFor(async () => {
    const rows = await context.db.select().from(messages).where(eq(messages.runId, runId)).orderBy(messages.position);
    expect(rows.filter((m) => m.role !== "user").map((m) => [m.role, m.text, m.args, !!m.endedAt])).toEqual([
      [
        "tool",
        "Tool",
        [
          { name: "query", value: "unpaid invoices" },
          { name: "limit", value: "5" },
          { name: "filter", value: '{\n  "year": 2026\n}' },
        ],
        false,
      ],
      ["assistant", "Found 3.", null, true],
    ]);
  });
});

test("interrupt settles every pending tool call without replaying work, and persists idle across recovery", async () => {
  const invoke = vi.fn(async (_id: string, _key: string, _args: unknown, signal: AbortSignal) => {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    return { text: "Late tool success", isError: false };
  });
  const tools: ToolCaller = {
    specs: async () => [{ key: "tool", label: "Tool", ask: false, spec: { name: "", description: "", inputSchema: { type: "object" } } }],
    call: invoke,
  };
  const model = fakeModel(
    () => ({
      toolCalls: [
        { id: "one", name: "Tool", args: {} },
        { id: "two", name: "Tool", args: {} },
      ],
    }),
    say("Continued"),
  );
  const { context, runner, sessionId, session } = await cloudChat(model, tools);
  await runner.send(sessionId, "Do two things");
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  const turnId = (await session()).turnId!;
  expect(await runner.interrupt(sessionId, turnId)).toBe("requested");
  expect((await session()).items.filter((item) => item.role === "tool")).toEqual([
    { role: "tool", callId: "one", name: "Tool", result: "Interrupted. The tool's completion is unknown.", isError: true },
    { role: "tool", callId: "two", name: "Tool", result: "Not run: the turn was interrupted.", isError: true },
  ]);
  const recovered = new CloudRunner(context.db, context.secrets, { client: model.client, tools });
  await recovered.recover();
  expect((await session()).status).toBe("idle");
  expect(model.inputs).toHaveLength(1);
  expect(invoke).toHaveBeenCalledTimes(1);
  await recovered.send(sessionId, "Continue now");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  await vi.waitFor(async () => expect((await session()).status).toBe("idle"));
  expect(await recovered.interrupt(sessionId, turnId)).toBe("stale");
});

test("interrupt preserves queued input and attachments for a fresh turn after the old one ends", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const model = fakeModel(async () => {
    await held;
    return { text: "Old" };
  }, say("Next"));
  const { runner, sessionId, session } = await cloudChat(model);
  const events: CloudEvent[] = [];
  runner.onEvent(async (_id, event) => {
    events.push(event);
  });
  await runner.send(sessionId, "First");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  const oldId = (await session()).turnId!;
  await runner.send(sessionId, "Queued input", [{ id: "fil_kept", name: "notes.txt" }]);
  expect(await runner.interrupt(sessionId, oldId)).toBe("requested");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  expect(model.inputs[1]!.items).toContainEqual({ role: "user", text: "Queued input", files: [{ id: "fil_kept", name: "notes.txt" }] });
  await vi.waitFor(async () => expect((await session()).status).toBe("idle"));
  const starts = events.filter((event) => event.type === "turn-start");
  expect(starts).toHaveLength(2);
  expect(starts[1]!.turnId).not.toBe(oldId);
  expect(events.filter((event) => event.type === "turn-end")).toEqual([
    { type: "turn-end", turnId: oldId },
    { type: "turn-end", turnId: starts[1]!.turnId },
  ]);
  release();
});

test("interrupt clears a pending approval and ignores its late answer", async () => {
  const model = fakeModel(use("GitHub_create_repo", { name: "x" }), say("Continued"));
  const { runner, sessionId, session } = await cloudChat(model);
  await runner.send(sessionId, "Create something");
  await vi.waitFor(async () => expect((await session()).status).toBe("waiting"));
  const pending = await session();
  expect(await runner.interrupt(sessionId, pending.turnId!)).toBe("requested");
  await runner.answer(sessionId, pending.pending!.questionId, { kind: "permission", decision: "allow" });
  expect((await session()).status).toBe("idle");
  expect((await session()).pending).toBeNull();
  expect(model.inputs).toHaveLength(1);
  await runner.send(sessionId, "Different request");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  expect(lastTool(model.inputs[1]!.items)).toMatchObject({ isError: true, result: "Not run: the turn was interrupted." });
});

test("a send during turn-end delivery starts a fresh identity and rejects the previous turn's interrupt", async () => {
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const model = fakeModel(say("First"), async () => {
    await held;
    return { text: "Second" };
  });
  const { runner, sessionId, session } = await cloudChat(model);
  const started: string[] = [];
  runner.onEvent(async (_id, event) => {
    if (event.type === "turn-start") started.push(event.turnId);
    if (event.type === "turn-end" && started.length === 1) void runner.send(sessionId, "Next");
  });
  await runner.send(sessionId, "First");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  expect(started).toHaveLength(2);
  expect(started[1]).not.toBe(started[0]);
  expect(await runner.interrupt(sessionId, started[0]!)).toBe("stale");
  expect((await session()).status).toBe("running");
  finish();
  await vi.waitFor(async () => expect((await session()).status).toBe("idle"));
});

test("a chat message, a steer or an answer given as words that a restart sends again reaches the model once, its turn over or not", async () => {
  const model = fakeModel(say("One."), say("Two."), say("Three."), say("Four."));
  const { runner, sessionId, session } = await cloudChat(model);
  const idle = () => vi.waitFor(async () => expect(await session()).toMatchObject({ status: "idle", queued: [] }));
  const first = { table: "messages", id: "msg_1" } as const;
  // Queued, its delivery never recorded: sent again while its turn runs, then once it is over.
  expect(await runner.send(sessionId, "CALL one", [], first)).toBe(true);
  expect(await runner.send(sessionId, "CALL one", [], first)).toBe(true);
  await idle();
  expect(await runner.send(sessionId, "CALL one", [], first)).toBe(true);
  expect(await runner.steer(sessionId, "turn_gone", "msg_1", "CALL one")).toBe(true);
  await idle();
  expect(model.inputs).toHaveLength(1);
  const words = { table: "questions", id: "q_1", orphaned: true } as const;
  await runner.send(sessionId, "Yes", [], words);
  await idle();
  await runner.send(sessionId, "Yes", [], words);
  await idle();
  // The same words in another message are another message.
  await runner.send(sessionId, "CALL one", [], { table: "messages", id: "msg_2" });
  await idle();
  expect(model.inputs).toHaveLength(3);
  expect((await session()).items.flatMap((i) => (i.role === "user" ? [i.text] : []))).toEqual(["CALL one", "Yes", "CALL one"]);
});

test("a steer during the turn's last model call joins that turn: the turn goes on with it and ends once", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const model = fakeModel(async () => {
    await held;
    return { text: "First answer" };
  }, say("Steered answer"));
  const { runner, sessionId, session } = await cloudChat(model);
  const events: CloudEvent[] = [];
  runner.onEvent(async (_id, event) => {
    events.push(event);
  });
  await runner.send(sessionId, "First");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  const turnId = (await session()).turnId!;
  expect(await runner.steer(sessionId, turnId, "msg_1", "Also this")).toBe(true);
  release();
  await vi.waitFor(async () => expect((await session()).status).toBe("idle"));
  expect(model.inputs[1]!.items.slice(-2)).toEqual([
    { role: "assistant", text: "First answer", toolCalls: [], raw: { fake: true } },
    { role: "user", text: "Also this" },
  ]);
  expect(events).toContainEqual({ type: "steer-result", turnId, requestId: "msg_1", outcome: "steered" });
  expect(events.filter((e) => e.type === "turn-start")).toEqual([{ type: "turn-start", turnId, interruptible: true }]);
  expect(events.filter((e) => e.type === "turn-end")).toEqual([{ type: "turn-end", turnId }]);
});

test("a steer for a turn that already ended is the next message: it starts a turn of its own", async () => {
  const model = fakeModel(say("First answer"), say("Next answer"));
  const { runner, sessionId, session } = await cloudChat(model);
  const events: CloudEvent[] = [];
  runner.onEvent(async (_id, event) => {
    events.push(event);
  });
  await runner.send(sessionId, "First");
  await vi.waitFor(async () => expect((await session()).status).toBe("idle"));
  const [ended] = events.filter((e) => e.type === "turn-end");
  expect(await runner.steer(sessionId, ended!.turnId!, "msg_1", "Late")).toBe(true);
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  await vi.waitFor(async () => expect((await session()).status).toBe("idle"));
  expect(events).toContainEqual({ type: "steer-result", turnId: ended!.turnId, requestId: "msg_1", outcome: "queued" });
  expect(model.inputs[1]!.items.at(-1)).toEqual({ role: "user", text: "Late" });
  expect(events.filter((e) => e.type === "turn-start")).toHaveLength(2);
});

const buttonStep = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
  steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId, prompt: "Write a note." }],
  edges: [{ from: "n_go", to: "n_note" }],
});

const chat = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_chat", key: "brief", type: "chat", label: "Brief", agentId, prompt: "Ask what to build." } },
  steps: [{ id: "n_plan", key: "plan", type: "agent", name: "Plan", agentId, prompt: "Plan {{brief.idea}}." }],
  edges: [{ from: "n_chat", to: "n_plan" }],
});

/** A button, a step that must give `idea`, and a step using it. */
const stepWithOutputs = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
  steps: [
    { id: "n_think", key: "think", type: "agent", name: "Think", agentId, prompt: "Find an idea." },
    { id: "n_use", key: "use", type: "agent", name: "Use", agentId, prompt: "Use {{think.idea}}." },
  ],
  edges: [
    { from: "n_go", to: "n_think" },
    { from: "n_think", to: "n_use" },
  ],
});

async function setup(def: (agentId: string) => WorkflowDef, deps: Parameters<typeof createEngine>[4], harnessInput?: Record<string, unknown>) {
  const context = await ownerContext();
  const harness = await call(
    router.harnesses.create,
    (harnessInput ?? {
      type: "cloud",
      name: "API",
      kind: "openai-compatible",
      baseUrl: "https://llm.test/v1",
      model: "m",
      systemPrompt: "You work for Dispand.",
    }) as never,
    { context },
  );
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def: def(agent.id) }, { context });
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, deps);
  onTestFinished(() => engine.stop());
  return { context, engine, workflow, agent, harness };
}

/** Model `m` of `harnessId` priced at $1 per million tokens: unpriced, it counts at the dearest rates, and its limit per Job would hold long or many calls. */
const priceM = (db: Engine["db"], harnessId: string) =>
  db.insert(modelPrices).values({ harnessId, model: "m", inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 });

async function stepOf(engine: Engine, runId: string, nodeId: string) {
  const steps = await engine.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
  return steps.find((s) => s.nodeId === nodeId)!;
}

/** The run's step once `ok` holds for it (`whenRun`): however many model calls that takes. */
const stepWhen = (engine: Engine, runId: string, nodeId: string, ok: (step: typeof stepRuns.$inferSelect) => boolean) =>
  whenRun(engine, runId, async () => {
    const step = (await engine.db.select().from(stepRuns).where(eq(stepRuns.runId, runId))).find((s) => s.nodeId === nodeId);
    return step && ok(step) ? step : undefined;
  });

/** The run's one cloud session once its turn has ended (`whenRun`): the session writes it idle before the engine hears of it. */
const sessionIdle = (engine: Engine, runId: string) =>
  whenRun(engine, runId, async () => ((await engine.db.select().from(cloudSessions))[0]?.status === "idle" ? true : undefined));

const runStatus = async (engine: Engine, runId: string) => (await engine.db.select().from(runs).where(eq(runs.id, runId)))[0]!;
/** The run once it has ended, as `status`: however many model calls that takes. */
const until = async (engine: Engine, runId: string, status: string) => {
  const run = await runEnded(engine, runId);
  expect(run.status).toBe(status);
  return run;
};

test("a step's text and result reach the engine, with both system prompts", async () => {
  const model = fakeModel(say("Here is the note."));
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await until(engine, runId, "succeeded");
  const step = await stepOf(engine, runId, "n_note");
  expect(step).toMatchObject({ status: "succeeded", outputs: { result: "Here is the note." }, runnerId: "cloud", cliSessionId: step.sessionId });
  const transcript = await engine.db.select().from(messages).where(eq(messages.stepRunId, step.id));
  expect(transcript.map((m) => [m.role, m.text])).toEqual([["assistant", "Here is the note."]]);
  expect(model.inputs[0]!.system).toBe("You work for Dispand.\n\nBe brief.");
  expect(model.inputs[0]!.items).toEqual([{ role: "user", text: "Write a note." }]);
  expect(model.inputs[0]!.tools.map((t) => t.name)).toEqual(["ask_user", "request_approval"]);
});

test("an answer too long for a step's result ends there with [truncated], as a tool's does", async () => {
  const model = fakeModel(say(`${"a".repeat(TEXT)}THE END`));
  const { engine, workflow, harness } = await setup(buttonStep, { client: model.client });
  await priceM(engine.db, harness.id);
  const runId = await engine.startRun(workflow.id);
  await until(engine, runId, "succeeded");
  const { result } = (await stepOf(engine, runId, "n_note")).outputs as { result: string };
  expect(result).toHaveLength(TEXT);
  expect(result.endsWith("a\n[truncated]")).toBe(true);
});

test("chat jobs keep the agent’s effort and inherit the harness default when the override is cleared", async () => {
  const model = fakeModel(say("First"), say("Again"), say("Next job"));
  const { context, engine, agent } = await setup(
    chat,
    { client: model.client },
    {
      type: "cloud",
      kind: "openai",
      name: "API",
      apiKey: "test-key",
      model: "m",
      effort: "low",
      systemPrompt: "",
    },
  );
  const trigger = await call(
    router.triggers.create,
    {
      agentId: agent.id,
      name: "Chat",
      instructions: "Say hello.",
      config: { kind: "manual", placement: "chat" },
    },
    { context },
  );
  await call(router.agents.update, { ...agent, effort: "high" }, { context });
  const first = await engine.startJob(trigger.id, context.ownerId);
  await stepWhen(engine, first, trigger.id, (s) => s.turnStatus === "idle");
  expect((await engine.db.select().from(runs).where(eq(runs.id, first)))[0]?.snapshot?.effort).toBe("high");

  await call(router.agents.update, { ...agent, effort: null }, { context });
  await engine.sendChat(first, "Again");
  await whenRun(engine, first, async () => model.inputs.length === 2 || undefined);
  const next = await engine.startJob(trigger.id, context.ownerId);
  await stepWhen(engine, next, trigger.id, (s) => s.turnStatus === "idle");
  expect(model.harnesses.map((h) => h.effort)).toEqual(["high", "high", "low"]);
});

test("the next cloud call uses this conversation's model and effort and keeps its history", async () => {
  const model = fakeModel(say("First answer"), say("Second answer"));
  const { context, engine, agent, harness } = await setup(
    chat,
    { client: model.client },
    {
      type: "cloud",
      kind: "openai",
      name: "API",
      apiKey: "test-key",
      model: "m",
      effort: "low",
      systemPrompt: "",
    },
  );
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Say hello.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await stepWhen(engine, runId, trigger.id, (s) => s.turnStatus === "idle");
  const choice = { harnessId: harness.id, model: "other", effort: "high" } as const;
  await engine.setChatSelection(runId, choice, context.ownerId);
  await engine.sendChat(runId, "A follow-up question");
  await whenRun(engine, runId, async () => model.inputs.length === 2 || undefined);
  expect(model.harnesses.map(({ model, effort }) => [model, effort])).toEqual([
    ["m", "low"],
    ["other", "high"],
  ]);
  expect(JSON.stringify(model.inputs[1]!.items)).toContain("First answer");
  expect(JSON.stringify(model.inputs[1]!.items)).toContain("A follow-up question");
});

test("ask_user becomes a choice question and the answer resumes the loop", async () => {
  const questionsAsked = {
    questions: [
      {
        question: "Which stack?",
        header: "Stack",
        options: [
          { label: "Node", description: "" },
          { label: "Go", description: "Fast" },
        ],
        multiSelect: false,
      },
    ],
  };
  const model = fakeModel(use("ask_user", questionsAsked), say("Node it is."));
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  expect(q.payload).toEqual({
    kind: "choice",
    questions: [{ question: "Which stack?", header: "Stack", options: [{ label: "Node" }, { label: "Go", description: "Fast" }], multiSelect: false }],
  });
  expect(q.placement).toBe("notifications");
  expect((await runStatus(engine, runId)).status).toBe("waiting");
  await engine.answer(q.id, { kind: "choice", answers: { "Which stack?": "Node" } });
  await until(engine, runId, "succeeded");
  expect(lastTool(model.inputs[1]!.items)).toMatchObject({ callId: "call_ask_user", result: "The owner answered: “Which stack?”: Node.", isError: false });
  const step = await stepOf(engine, runId, "n_note");
  const transcript = await engine.db.select().from(messages).where(eq(messages.stepRunId, step.id));
  expect(transcript.map((m) => [m.role, m.text])).toEqual([
    ["tool", "ask_user"],
    ["assistant", "Node it is."],
  ]);
});

test("a failed cloud chat resumes its transcript on an explicit owner message", async () => {
  const model = fakeModel(
    say("Before the failure"),
    () => {
      throw new Error("Provider offline");
    },
    say("Back online"),
  );
  const { context, engine, agent } = await setup(chat, { client: model.client });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Say hello.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await stepWhen(engine, runId, trigger.id, (s) => s.turnStatus === "idle");
  await engine.sendChat(runId, "Next turn");
  await until(engine, runId, "failed");
  const before = await stepOf(engine, runId, trigger.id);
  const view = await call(router.runs.get, { runId }, { context });
  expect(view.run.continuationNodeId).toBe(trigger.id);
  await engine.sendChat(runId, "Try again", undefined, [], true);
  await whenRun(engine, runId, async () => model.inputs.length >= 3 || undefined);
  expect(model.inputs).toHaveLength(3);
  expect(model.inputs[2]!.items).toContainEqual(expect.objectContaining({ role: "assistant", text: "Before the failure" }));
  expect(model.inputs[2]!.items.at(-1)).toMatchObject({ role: "user", text: expect.stringContaining("Try again") });
  expect((await stepOf(engine, runId, trigger.id)).sessionId).not.toBe(before.sessionId);
});

test("a chat continued after its answer failed midway gives the model the part the person can read", async () => {
  const model = fakeModel(
    say("Hello."),
    (input) => {
      input.onText("Step 1: I chose Postgres. Step 2:");
      throw Object.assign(new Error("cut"), { status: 503 });
    },
    say("Step 2: the tables."),
  );
  const { engine, workflow } = await setup(chat, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await stepWhen(engine, runId, "n_chat", (s) => s.turnStatus === "idle");
  await engine.sendChat(runId, "Plan it");
  await until(engine, runId, "failed");
  await engine.sendChat(runId, "Go on from there", undefined, [], true);
  await whenRun(engine, runId, async () => model.inputs.length >= 3 || undefined);
  expect(model.inputs[2]!.items.slice(-3)).toEqual([
    { role: "user", text: "Plan it" },
    { role: "assistant", text: "Step 1: I chose Postgres. Step 2:", toolCalls: [] },
    { role: "user", text: expect.stringContaining("Go on from there") },
  ]);
});

test.each(["stop", "outage"])("an answer cut midway by a %s keeps in the transcript the part already shown, once", async (cut) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const model = fakeModel(async (input) => {
    input.onText("Partial answer");
    await held;
    return { text: " and more" };
  });
  const { context, runner, sessionId, session } = await cloudChat(model);
  onTestFinished(() => release());
  const events: CloudEvent[] = [];
  runner.onEvent(async (_id, event) => void events.push(event));
  await runner.send(sessionId, "First input");
  await vi.waitFor(() => expect(events).toContainEqual({ type: "text", delta: "Partial answer", newMessage: true }));
  if (cut === "stop") await Promise.all([runner.stop(sessionId), runner.stop(sessionId)]);
  else {
    const outage = sessionWritesLost(context.db);
    release();
    await vi.waitFor(() => expect(outage.writes()).toBeGreaterThanOrEqual(2));
    outage.back();
  }
  await vi.waitFor(async () => expect((await session()).status).toBe("done"), 5_000);
  const kept = (await session()).items;
  expect(kept.map((x) => x.role)).toEqual(["user", "assistant"]);
  expect(kept[1]).toEqual({ role: "assistant", text: expect.stringMatching(/^Partial answer/), toolCalls: [] });
});

test("cloud chat activity starts with execution and returns to idle between turns", async () => {
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const model = fakeModel(async () => {
    await held;
    return { text: "Hello" };
  }, say("Again"));
  const { context, engine, agent } = await setup(chat, { client: model.client });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Say hello.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  expect((await stepOf(engine, runId, trigger.id)).turnStatus).toBe("running");
  finish();
  await stepWhen(engine, runId, trigger.id, (s) => s.turnStatus === "idle");
  await engine.sendChat(runId, "Continue");
  await whenRun(engine, runId, async () => model.inputs.length >= 2 || undefined);
  expect(model.inputs).toHaveLength(2);
  await stepWhen(engine, runId, trigger.id, (s) => s.turnStatus === "idle");
  const activity = await context.db.select().from(audit).where(eq(audit.action, "job.turn"));
  expect(activity.map((row) => row.details)).toEqual([{ status: "running" }, { status: "idle" }, { status: "running" }, { status: "idle" }]);
});

test("engine interruption withdraws a cloud approval without ending the conversation", async () => {
  const model = fakeModel(use("GitHub_create_repo", { name: "x" }), say("Different response"));
  const tools = fakeTools();
  const { engine, workflow } = await setup(chat, { client: model.client, tools: tools.tools });
  const runId = await engine.startRun(workflow.id);
  const question = await pendingQuestion(engine, runId);
  const before = await stepOf(engine, runId, "n_chat");
  expect(await engine.interruptChat(runId, before.turnId!)).toEqual({ outcome: "requested" });
  expect((await engine.db.select().from(questions).where(eq(questions.id, question.id)))[0]).toMatchObject({ status: "expired", answer: null });
  expect(await stepOf(engine, runId, "n_chat")).toMatchObject({ sessionId: before.sessionId, status: "running", turnStatus: "idle", working: false });
  expect(tools.calls).toEqual([]);
  await engine.sendChat(runId, "Do something else");
  await whenRun(engine, runId, async () => model.inputs.length >= 2 || undefined);
  expect(model.inputs).toHaveLength(2);
  await stepWhen(engine, runId, "n_chat", (s) => s.turnStatus === "idle");
});

test("engine interruption keeps the slot for input already queued for the chat", async () => {
  let releaseOld!: () => void;
  let releaseNext!: () => void;
  const old = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  const next = new Promise<void>((resolve) => {
    releaseNext = resolve;
  });
  const model = fakeModel(
    async () => {
      await old;
      return { text: "Old" };
    },
    async () => {
      await next;
      return { text: "New" };
    },
  );
  const { engine, workflow } = await setup(chat, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  const before = await stepOf(engine, runId, "n_chat");
  // Sent during the turn, it waits in the chat's queue, and goes once the interrupted turn ends.
  expect((await engine.sendChat(runId, "Already queued")).queuedId).toBeDefined();
  expect(await engine.interruptChat(runId, before.turnId!)).toEqual({ outcome: "requested" });
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  expect(await stepOf(engine, runId, "n_chat")).toMatchObject({ working: true, turnStatus: "running", sessionId: before.sessionId });
  expect((await stepOf(engine, runId, "n_chat")).turnId).not.toBe(before.turnId);
  releaseNext();
  await stepWhen(engine, runId, "n_chat", (s) => !s.working && s.turnStatus === "idle");
  releaseOld();
});

test("send now steers a queued message into the running cloud turn: the model reads it once, at its next call", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const model = fakeModel(
    async () => {
      await held;
      return { text: "First answer" };
    },
    say("Steered answer"),
    say("Later answer"),
  );
  const { context, engine, workflow } = await setup(chat, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  const { queuedId: later } = await engine.sendChat(runId, "Later");
  const { queuedId: now } = await engine.sendChat(runId, "Also this");
  await engine.steerQueued(runId, now!);
  const queue = async () => Object.fromEntries((await context.db.select().from(chatQueue).where(eq(chatQueue.runId, runId))).map((q) => [q.id, q]));
  // The cloud session says at once that it joined the turn.
  await vi.waitFor(async () => expect((await queue())[now!]).toMatchObject({ state: "dispatched", ackedAt: expect.any(Date) }));
  release();
  await whenRun(engine, runId, async () => model.inputs.length >= 3 || undefined);
  expect(model.inputs).toHaveLength(3);
  expect(model.inputs[1]!.items.at(-1)).toEqual({ role: "user", text: "Also this" });
  expect(model.inputs[2]!.items.at(-1)).toEqual({ role: "user", text: "Later" });
  expect(model.inputs[2]!.items.filter((i) => i.role === "user" && i.text === "Also this")).toHaveLength(1);
  expect((await queue())[later!]!.state).toBe("dispatched");
  // Each model call's answer is its own row, the steered message's included (#475).
  await vi.waitFor(async () =>
    expect(
      (await context.db.select().from(messages).where(eq(messages.runId, runId)).orderBy(messages.position))
        .filter((m) => m.role === "assistant")
        .map((m) => m.text),
    ).toEqual(["First answer", "Steered answer", "Later answer"]),
  );
  // A cloud session takes it beside its tools: steering stops none.
  expect((await call(router.runs.get, { runId }, { context })).steps.find((s) => s.interactive)!.steering).toEqual({ interruptsTools: false });
});

test("interrupting an approval queues the cloud continuation behind an occupied harness slot", async () => {
  let ask!: () => void;
  let finishOther!: () => void;
  const first = new Promise<void>((resolve) => {
    ask = resolve;
  });
  const other = new Promise<void>((resolve) => {
    finishOther = resolve;
  });
  const model = fakeModel(
    async () => {
      await first;
      return { toolCalls: [{ id: "blocked", name: "GitHub_create_repo", args: { name: "x" } }] };
    },
    async () => {
      await other;
      return { text: "Other done" };
    },
    say("Queued response"),
  );
  const { context, engine, agent, harness } = await setup(chat, { client: model.client, tools: fakeTools().tools });
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, harness.id));
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Chat", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  expect((await engine.sendChat(runId, "Queued input")).queuedId).toBeDefined();
  ask();
  await pendingQuestion(engine, runId);
  const before = await stepOf(engine, runId, trigger.id);
  expect(before.working).toBe(false);
  const note = await call(router.workflows.create, { name: "Other" }, { context });
  await call(router.workflows.update, { id: note.id, name: "Other", def: buttonStep(agent.id) }, { context });
  const otherRun = await engine.startRun(note.id);
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  expect(await engine.interruptChat(runId, before.turnId!)).toEqual({ outcome: "requested" });
  await vi.waitFor(async () => expect((await stepOf(engine, runId, trigger.id)).queuedAt).not.toBeNull());
  expect(model.inputs).toHaveLength(2);
  expect((await stepOf(engine, runId, trigger.id)).working).toBe(false);
  expect((await stepOf(engine, runId, trigger.id)).turnStatus).toBe("idle");
  expect(await engine.claimCloudTurn(before.sessionId!)).toBe(false);
  const queued = await context.db.select().from(audit).where(eq(audit.action, "job.queued"));
  expect(queued.filter((entry) => entry.jobId === runId)).toHaveLength(1);
  finishOther();
  await until(engine, otherRun, "succeeded");
  await whenRun(engine, runId, async () => model.inputs.length >= 3 || undefined);
  expect(model.inputs).toHaveLength(3);
  expect(model.inputs[2]!.items.filter((item) => item.role === "user" && item.text === "Queued input")).toHaveLength(1);
  await stepWhen(engine, runId, trigger.id, (s) => !s.working && s.turnStatus === "idle" && s.queuedAt === null);
});

test("stopping a turn whose approval answer waits for a slot leaves the slot free", async () => {
  let ask!: () => void;
  let finishOther!: () => void;
  const first = new Promise<void>((resolve) => (ask = resolve));
  const other = new Promise<void>((resolve) => (finishOther = resolve));
  const model = fakeModel(
    async () => {
      await first;
      return { toolCalls: [{ id: "blocked", name: "GitHub_create_repo", args: { name: "x" } }] };
    },
    async () => {
      await other;
      return { text: "Other done" };
    },
  );
  const { context, engine, agent, harness } = await setup(chat, { client: model.client, tools: fakeTools().tools });
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, harness.id));
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Chat", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  ask();
  const question = await pendingQuestion(engine, runId);
  const note = await call(router.workflows.create, { name: "Other" }, { context });
  await call(router.workflows.update, { id: note.id, name: "Other", def: buttonStep(agent.id) }, { context });
  const otherRun = await engine.startRun(note.id);
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  await engine.answer(question.id, { kind: "permission", decision: "allow" });
  const waiting = await stepOf(engine, runId, trigger.id);
  expect(await engine.interruptChat(runId, waiting.turnId!)).toEqual({ outcome: "requested" });
  await stepWhen(engine, runId, trigger.id, (s) => s.turnStatus === "idle");
  finishOther();
  await until(engine, otherRun, "succeeded");
  await stepWhen(engine, runId, trigger.id, (s) => !s.working && s.queuedAt === null);
});

test("a steer sent while a cloud turn waits on an approval goes as the next message once that turn is stopped", async () => {
  let ask!: () => void;
  const first = new Promise<void>((resolve) => (ask = resolve));
  const model = fakeModel(
    async () => {
      await first;
      return { toolCalls: [{ id: "blocked", name: "GitHub_create_repo", args: { name: "x" } }] };
    },
    say("Steered response"),
    say("Next response"),
  );
  const { context, engine, agent } = await setup(chat, { client: model.client, tools: fakeTools().tools });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Chat", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  const { queuedId } = await engine.sendChat(runId, "Steer this");
  expect(queuedId).toBeDefined();
  ask();
  await pendingQuestion(engine, runId);
  // Waiting on its approval, the turn gave its slot back; "Send now", then Stop.
  const waiting = await stepOf(engine, runId, trigger.id);
  expect(waiting.working).toBe(false);
  await engine.steerQueued(runId, queuedId!);
  expect(await engine.interruptChat(runId, waiting.turnId!)).toEqual({ outcome: "requested" });
  await whenRun(
    engine,
    runId,
    async () => model.inputs.some((input) => input.items.some((item) => item.role === "user" && item.text === "Steer this")) || undefined,
  );
  await vi.waitFor(async () =>
    expect((await context.db.select().from(chatQueue).where(eq(chatQueue.id, queuedId!)))[0]).toMatchObject({ state: "dispatched" }),
  );
  // The queue drained: the next message isn't held behind it.
  await stepWhen(engine, runId, trigger.id, (s) => s.turnStatus === "idle");
  expect((await engine.sendChat(runId, "Next")).queuedId).toBeUndefined();
});

test("submit_outputs in a chat asks confirm-outputs, then emits outputs-accepted", async () => {
  const model = fakeModel(say("What shall we build?"), use("submit_outputs", { idea: "a chat app" }), say("The plan."));
  const { engine, workflow } = await setup(chat, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await sessionIdle(engine, runId);
  await engine.sendChat(runId, "A chat app");
  const q = await pendingQuestion(engine, runId);
  expect(q).toMatchObject({ placement: "chat", payload: { kind: "confirm-outputs", values: { idea: "a chat app" } } });
  expect(model.inputs[1]!.items.at(-1)).toEqual({ role: "user", text: "A chat app" });
  await engine.answer(q.id, { kind: "confirm-outputs", confirmed: true });
  await until(engine, runId, "succeeded");
  expect((await stepOf(engine, runId, "n_chat")).outputs).toEqual({ idea: "a chat app" });
  // The chat ended with the confirmation: the third call is the next step's.
  expect(model.inputs).toHaveLength(3);
  expect(model.inputs[2]!.items).toEqual([{ role: "user", text: "Plan a chat app." }]);
});

test("a chat's unconfirmed outputs go back to the model with the feedback", async () => {
  const model = fakeModel(use("submit_outputs", { idea: "x" }), say("Tell me more."));
  const { engine, workflow } = await setup(chat, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  await engine.answer(q.id, { kind: "confirm-outputs", confirmed: false, feedback: "Not x." });
  await whenRun(engine, runId, async () => model.inputs.length >= 2 || undefined);
  expect(model.inputs).toHaveLength(2);
  expect(lastTool(model.inputs[1]!.items)).toMatchObject({ result: "Not x." });
});

test("reminds once then fails", async () => {
  const model = fakeModel(say("Thinking."), say("Still thinking."));
  const { engine, workflow } = await setup(stepWithOutputs, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  const run = await until(engine, runId, "failed");
  expect(run.error).toBe(stored("engine.fail.noOutputs"));
  expect(model.inputs[1]!.items.at(-1)).toEqual({ role: "user", text: "Call submit_outputs with: idea" });
});

test("a chat whose values nothing uses ends with submit_outputs without a confirmation", async () => {
  const model = fakeModel(say("What shall we build?"), use("submit_outputs", {}), say("The plan."));
  const plain = (agentId: string): WorkflowDef => ({
    ...chat(agentId),
    steps: [{ ...chat(agentId).steps[0]!, prompt: "Plan something." }] as WorkflowDef["steps"],
  });
  const { engine, workflow } = await setup(plain, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await sessionIdle(engine, runId);
  expect(model.inputs[0]!.tools.map((t) => t.name)).toContain("submit_outputs");
  await engine.sendChat(runId, "Anything");
  await until(engine, runId, "succeeded");
  expect(await engine.db.select().from(questions).where(eq(questions.runId, runId))).toEqual([]);
  expect((await stepOf(engine, runId, "n_chat")).status).toBe("succeeded");
});

test("submit_outputs outside a chat completes the step at once; missing values are asked again", async () => {
  const model = fakeModel(use("submit_outputs", {}, "c1"), use("submit_outputs", { idea: "boats" }, "c2"), say("Used."));
  const { engine, workflow } = await setup(stepWithOutputs, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await until(engine, runId, "succeeded");
  expect((await stepOf(engine, runId, "n_think")).outputs).toEqual({ idea: "boats" });
  expect(lastTool(model.inputs[1]!.items)).toMatchObject({
    result: "Missing outputs: idea. Call submit_outputs again with every value, as text.",
    isError: true,
  });
});

test("a denied tool call returns an error result to the model", async () => {
  const { tools, calls } = fakeTools();
  const model = fakeModel(use("GitHub_create_repo", { name: "x" }), say("Understood."));
  const { engine, workflow } = await setup(buttonStep, { client: model.client, tools });
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  expect(q.payload).toEqual({ kind: "permission", toolName: "GitHub create_repo", input: { name: "x" }, canAlwaysAllow: true });
  await engine.answer(q.id, { kind: "permission", decision: "deny", message: "Not today." });
  await until(engine, runId, "succeeded");
  expect(calls).toEqual([]);
  expect(lastTool(model.inputs[1]!.items)).toMatchObject({ callId: "call_GitHub_create_repo", result: "Not today.", isError: true });
  expect(model.inputs[0]!.tools.map((t) => t.name)).toEqual(["ask_user", "request_approval", "GitHub_create_repo", "GitHub_list_repos"]);
});

test("always allow skips the next question for that tool only", async () => {
  const { tools, calls } = fakeTools();
  const model = fakeModel(
    use("GitHub_list_repos", {}, "a"),
    use("GitHub_list_repos", { page: 2 }, "b"),
    use("GitHub_create_repo", { name: "x" }, "c"),
    say("Done."),
  );
  const { engine, workflow } = await setup(buttonStep, { client: model.client, tools });
  const runId = await engine.startRun(workflow.id);
  const first = await pendingQuestion(engine, runId);
  await engine.answer(first.id, { kind: "permission", decision: "allow-always" });
  // The second list_repos runs without a question; create_repo asks.
  const second = await pendingQuestion(engine, runId);
  expect(second.payload).toMatchObject({ kind: "permission", toolName: "GitHub create_repo" });
  expect(calls).toEqual([
    ["t1:list_repos", {}],
    ["t1:list_repos", { page: 2 }],
  ]);
  await engine.answer(second.id, { kind: "permission", decision: "allow" });
  await until(engine, runId, "succeeded");
  expect(calls).toHaveLength(3);
  expect(lastTool(model.inputs[3]!.items)).toMatchObject({ callId: "c", result: "ran t1:create_repo", isError: false });
  // Each Approval says what came of the call it allowed.
  const outcomes = await engine.db.select({ id: questions.id, outcome: questions.outcome }).from(questions).where(eq(questions.runId, runId));
  expect(Object.fromEntries(outcomes.map((q) => [q.id, q.outcome]))).toEqual({ [first.id]: "done", [second.id]: "done" });
});

/** A button Job whose cloud session runs `create_repo`, held there (`inFlight`): the process driving it is then taken as gone. */
async function cutMidCall() {
  const held = fakeTools(true);
  const model = fakeModel(use("GitHub_create_repo", { name: "x" }, "c1"));
  const { context, engine, workflow } = await setup(buttonStep, { client: model.client, tools: held.tools });
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  await engine.answer(q.id, { kind: "permission", decision: "allow" });
  // Recorded in flight, then called: the row may show it before the tool is reached.
  await vi.waitFor(async () => {
    const [s] = await engine.db.select().from(cloudSessions);
    if (!s?.inFlight) throw new Error("not in flight yet");
    expect(held.calls).toHaveLength(1);
  });
  const [s] = await context.db.select().from(cloudSessions);
  const session = async () => (await context.db.select().from(cloudSessions).where(eq(cloudSessions.id, s!.id)))[0]!;
  return { context, engine, runId, held, sessionId: s!.id, session };
}

/** A gate that holds a recovery between its claim and its settle: `asked` once it holds it, `claim()` lets it go on. */
function recoveryHeld() {
  let claim!: () => void;
  const holding = new Promise<boolean>((resolve) => (claim = () => resolve(true)));
  let reached!: () => void;
  const asked = new Promise<void>((resolve) => (reached = resolve));
  const gate: PlaceGate = {
    admits: () => true,
    drives: (work) => (work === "recover" ? (reached(), holding) : true),
    carry: { interrupt: async () => "failed", steer: async () => false, stop: async () => false },
  };
  return { gate, asked, claim };
}

test("restart mid tool call does not rerun it", async () => {
  const { context, runId, held } = await cutMidCall();

  // Dispand restarts: a new engine and cloud runner over the same database.
  const after = fakeModel(say("I'll check whether it exists."));
  const fresh = fakeTools();
  const engine2 = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: after.client, tools: fresh.tools });
  onTestFinished(() => engine2.stop());
  await engine2.recover();
  await until(engine2, runId, "succeeded");
  expect(held.calls).toHaveLength(1);
  expect(fresh.calls).toEqual([]);
  expect(lastTool(after.inputs[0]!.items)).toEqual({ role: "tool", callId: "c1", name: "GitHub_create_repo", result: TEXTS.restarted, isError: true });
});

test("a call cut by a restart is answered from its own invocation's record, never from an earlier call the model gave the same id", async () => {
  const { context, runId, sessionId, session } = await cutMidCall();
  const { ref } = (await session()).inFlight!;
  const record = { workspaceId: context.workspaceId, runId, toolId: "tool_x", action: "create_repo", inputHash: "h" };
  // An earlier call with the model's same id "c1", carried out, and this one, whose outcome is unknown.
  await context.db.insert(toolEffects).values([
    { ...record, id: "eff_before", state: "done", callId: cutCallId(sessionId, "c1") },
    { ...record, id: "eff_this", state: "calling", callId: cutCallId(sessionId, ref) },
  ]);
  const after = fakeModel(say("I'll check."));
  const engine2 = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: after.client, tools: fakeTools().tools });
  onTestFinished(() => engine2.stop());
  await engine2.recover();
  await vi.waitFor(() => expect(after.inputs).toHaveLength(1));
  const told = lastTool(after.inputs[0]!.items) as { result: string };
  expect(told.result).toContain("eff_this");
  expect(told.result).not.toMatch(/carried out/);
});

const toolResults = (items: ChatItem[], callId: string) => items.filter((i) => i.role === "tool" && i.callId === callId);

test("a loop woken on a session whose call was cut elsewhere answers it as cut, without a recovery first", async () => {
  const { context, sessionId, session } = await cutMidCall();
  // Another process takes the session's next entry before any recovery: a message wakes its loop there.
  const after = fakeModel(say("I'll check whether it exists."));
  const fresh = fakeTools();
  const elsewhere = new CloudRunner(context.db, context.secrets, { client: after.client, tools: fresh.tools });
  onTestFinished(() => elsewhere.close());
  expect(await elsewhere.send(sessionId, "Go on.")).toBe(true);
  // A button Job's session ends with its turn.
  await vi.waitFor(async () => expect((await session()).status).toBe("done"));
  expect(fresh.calls).toEqual([]);
  expect(lastTool(after.inputs[0]!.items)).toEqual({ role: "tool", callId: "c1", name: "GitHub_create_repo", result: TEXTS.restarted, isError: true });
  expect((await session()).inFlight).toBeNull();
});

test("a recovery that takes over after a woken loop answered the cut call adds nothing to it", async () => {
  const { context, sessionId, session } = await cutMidCall();
  // The gate holds the recovery between its claim and its settle, while a message wakes the session's loop.
  const { gate, asked, claim } = recoveryHeld();
  const after = fakeModel(say("I'll check whether it exists."));
  const fresh = fakeTools();
  const elsewhere = new CloudRunner(context.db, context.secrets, { client: after.client, tools: fresh.tools, gate });
  onTestFinished(() => elsewhere.close());
  const recovered = elsewhere.recover();
  await asked;
  expect(await elsewhere.send(sessionId, "Go on.")).toBe(true);
  // A button Job's session ends with its turn.
  await vi.waitFor(async () => expect((await session()).status).toBe("done"));
  const settled = await session();
  claim();
  await recovered;
  // One answer for the cut call, and the turn after it as the loop left it.
  expect(fresh.calls).toEqual([]);
  expect(toolResults((await session()).items, "c1")).toEqual([
    { role: "tool", callId: "c1", name: "GitHub_create_repo", result: TEXTS.restarted, isError: true },
  ]);
  expect((await session()).items).toEqual(settled.items);
  expect(after.inputs).toHaveLength(1);
});

test("a recovery held at its gate while a woken loop runs its next call leaves that call alone", async () => {
  const { context, sessionId, session } = await cutMidCall();
  const { gate, asked, claim } = recoveryHeld();
  // After the cut call, the model makes another, which runs without asking and holds.
  const after = fakeModel(use("GitHub_create_repo", { name: "y" }, "c2"), say("Created."));
  const fresh = fakeTools(true);
  await fresh.tools.allowAlways!(sessionId, "t1:create_repo");
  const elsewhere = new CloudRunner(context.db, context.secrets, { client: after.client, tools: fresh.tools, gate });
  onTestFinished(() => elsewhere.close());
  const recovered = elsewhere.recover();
  await asked;
  expect(await elsewhere.send(sessionId, "Go on.")).toBe(true);
  await vi.waitFor(async () => expect((await session()).inFlight?.callId).toBe("c2"));
  claim();
  // Driven here by then: live, and its call in flight is its own, not a cut one.
  expect(await recovered).toEqual([sessionId]);
  const now = await session();
  expect(now.inFlight?.callId).toBe("c2");
  expect(toolResults(now.items, "c2")).toEqual([]);
  expect(fresh.calls).toEqual([["t1:create_repo", { name: "y" }]]);
});

test("on boot, a cloud turn of a root paused at a checkpoint isn't run again until the root goes on", async () => {
  const { context, engine, runId } = await cutMidCall();
  // Its root is paused at a checkpoint when Dispand restarts.
  await engine.db.insert(roots).values({ id: "root_1", workspaceId: context.workspaceId, ownerId: context.ownerId, kind: "user", state: "paused" });
  await engine.db.update(runs).set({ rootId: "root_1" }).where(eq(runs.id, runId));
  const after = fakeModel(say("Done."));
  const engine2 = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: after.client, tools: fakeTools().tools });
  onTestFinished(() => engine2.stop());
  await engine2.recover();
  await new Promise((r) => setTimeout(r, 100));
  // Nothing of it ran: no model call, and no question asked again. The call the restart cut is
  // recorded as cut all the same, so it never runs again by itself.
  expect(after.inputs).toEqual([]);
  const [session] = await engine2.db.select().from(cloudSessions);
  expect(session!.inFlight).toBeNull();
  expect(lastTool(session!.items)).toMatchObject({ callId: "c1", result: TEXTS.restarted, isError: true });
  expect(await engine2.db.select().from(questions)).toHaveLength(1);
  expect(await stepOf(engine2, runId, "n_note")).toMatchObject({ working: false, pendingAction: { kind: "resume" } });
  // The root went on (its answer committed) before the next start: that start hands it back, and
  // the session goes on from the cut call, which it doesn't make again.
  await engine.db.update(roots).set({ state: "going" }).where(eq(roots.id, "root_1"));
  const engine3 = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: after.client, tools: fakeTools().tools });
  onTestFinished(() => engine3.stop());
  await engine3.recover();
  await until(engine3, runId, "succeeded");
  expect(after.inputs).toHaveLength(1);
  expect(lastTool(after.inputs[0]!.items)).toMatchObject({ callId: "c1", result: TEXTS.restarted, isError: true });
});

test("a resumed cloud Job's model calls read its memory as it is at the resume", async () => {
  const held = fakeTools(true);
  const model = fakeModel(use("GitHub_create_repo", { name: "x" }, "c1"));
  const { context, engine, agent } = await setup(buttonStep, { client: model.client, tools: held.tools });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Write a note.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const remember = (path: string, body: string) =>
    writeMemory(context.db, {
      ownerId: context.ownerId,
      workspaceId: context.workspaceId,
      where: { scope: "agent", agentId: agent.id },
      entry: { path, name: path, description: path, type: "fact", body },
      author: { type: "user" },
      mode: "upsert",
    });
  await remember("before.md", "Known before the start.");
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const q = await pendingQuestion(engine, runId);
  expect(model.inputs[0]!.system).toContain("Known before the start.");
  await engine.answer(q.id, { kind: "permission", decision: "allow" });
  await vi.waitFor(async () => {
    const [s] = await engine.db.select().from(cloudSessions);
    if (!s?.inFlight) throw new Error("not in flight yet");
  });
  // Paused at a checkpoint across a restart, then resumed: what was written meanwhile is read.
  await engine.db.insert(roots).values({ id: "root_1", workspaceId: context.workspaceId, ownerId: context.ownerId, kind: "user", state: "paused" });
  await engine.db.update(runs).set({ rootId: "root_1" }).where(eq(runs.id, runId));
  const after = fakeModel(say("Done."));
  const engine2 = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: after.client, tools: fakeTools().tools });
  onTestFinished(() => engine2.stop());
  await engine2.recover();
  await remember("before.md", "Rewritten while paused.");
  await engine.db.update(roots).set({ state: "going" }).where(eq(roots.id, "root_1"));
  const engine3 = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: after.client, tools: fakeTools().tools });
  onTestFinished(() => engine3.stop());
  await engine3.recover();
  await until(engine3, runId, "succeeded");
  expect(after.inputs[0]!.system).toContain("Rewritten while paused.");
  expect(after.inputs[0]!.system).not.toContain("Known before the start.");
  expect(after.inputs[0]!.system.match(/# Memory/g)).toHaveLength(1);
});

test("on boot, the last event is handed to the engine again", async () => {
  const model = fakeModel(say("Done."));
  const { context, engine, workflow } = await setup(buttonStep, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await until(engine, runId, "succeeded");
  // The result was written but the engine never got it (the server stopped in between).
  const step = await stepOf(engine, runId, "n_note");
  await engine.db.update(stepRuns).set({ status: "running", outputs: null, finishedAt: null, eventSeq: 0 }).where(eq(stepRuns.id, step.id));
  await engine.db.update(runs).set({ status: "running", finishedAt: null }).where(eq(runs.id, runId));
  const engine2 = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: fakeModel().client });
  onTestFinished(() => engine2.stop());
  await engine2.recover();
  expect(await stepOf(engine2, runId, "n_note")).toMatchObject({ status: "succeeded", outputs: { result: "Done." } });
});

test("a provider error fails the step with a short message", async () => {
  const key = "sk-very-secret-key-123456";
  const fetch = (async () =>
    new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${key}` } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    })) as typeof globalThis.fetch;
  const { engine, workflow } = await setup(
    buttonStep,
    { client: (h) => createModelClient(h, { fetch }) },
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", apiKey: key, model: "m", systemPrompt: "" },
  );
  const runId = await engine.startRun(workflow.id);
  const run = await until(engine, runId, "failed");
  expect(run.error).toBe(stored("cloud.fail.keyRefused"));
  const dump = JSON.stringify([
    await engine.db.select().from(stepRuns),
    await engine.db.select().from(messages),
    await engine.db.select().from(cloudSessions),
    run,
  ]);
  expect(dump).not.toContain(key);
});

/** A `fetch` that answers each model call with the next status (its `retry-after-ms` as given), then with a streamed answer. */
function busyProvider(...answers: ({ status: number; wait?: string } | "answer")[]) {
  const calls: number[] = [];
  const fetch = (async () => {
    const next = answers.shift() ?? "answer";
    calls.push(next === "answer" ? 200 : next.status);
    if (next === "answer") return new Response(fixture("chat-end.sse"), { status: 200, headers: { "content-type": "text/event-stream" } });
    return new Response(JSON.stringify({ error: { message: "busy" } }), {
      status: next.status,
      headers: { "content-type": "application/json", ...(next.wait === undefined ? {} : { "retry-after-ms": next.wait }) },
    });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

test("a model call the provider turns away for a while is made again once it says, on the same transcript", async () => {
  const provider = busyProvider({ status: 429, wait: "1" }, { status: 503, wait: "1" }, { status: 529, wait: "1" }, "answer");
  const { engine, workflow } = await setup(buttonStep, { client: (h) => createModelClient(h, { fetch: provider.fetch }) });
  const runId = await engine.startRun(workflow.id);
  await until(engine, runId, "succeeded");
  expect(provider.calls).toEqual([429, 503, 529, 200]);
  expect((await stepOf(engine, runId, "n_note")).outputs).toEqual({ result: "Done." });
});

test("a model call that waits before its retry holds none of the budget meanwhile", async () => {
  const provider = busyProvider({ status: 429, wait: String(MAX_RETRY_WAIT_MS) });
  const { engine, workflow } = await setup(buttonStep, { client: (h) => createModelClient(h, { fetch: provider.fetch }) });
  let reservedAtCall: unknown[] = [];
  const fetchOnce = provider.fetch;
  provider.fetch = async (...args: Parameters<typeof fetch>) => {
    reservedAtCall = await engine.db.select().from(spendingReservations);
    return fetchOnce(...args);
  };
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(provider.calls).toEqual([429]));
  expect(reservedAtCall).toHaveLength(1);
  await vi.waitFor(async () => expect(await engine.db.select().from(spendingReservations)).toEqual([]));
  expect(await stepOf(engine, runId, "n_note")).toMatchObject({ status: "running" });
  expect(await engine.db.select().from(spendingCalls)).toEqual([]);
});

// One `setup` a test: a second one empties the database while the first engine may still write.
test("a model call still turned away after its retries fails the step", async () => {
  const busy = busyProvider(...Array.from({ length: MODEL_RETRIES + 1 }, () => ({ status: 429, wait: "1" })));
  const { engine, workflow } = await setup(buttonStep, { client: (h) => createModelClient(h, { fetch: busy.fetch }) });
  const run = await until(engine, await engine.startRun(workflow.id), "failed");
  expect(run.error).toBe(stored("cloud.fail.rateLimited"));
  expect(busy.calls).toHaveLength(MODEL_RETRIES + 1);
});

test("a model call the provider asks to wait too long for fails the step at once", async () => {
  const later = busyProvider({ status: 503, wait: String(MAX_RETRY_WAIT_MS + 1) });
  const { engine, workflow } = await setup(buttonStep, { client: (h) => createModelClient(h, { fetch: later.fetch }) });
  const refused = await until(engine, await engine.startRun(workflow.id), "failed");
  expect(refused.error).toBe(stored("cloud.fail.providerError", { status: 503 }));
  expect(later.calls).toEqual([503]);
});

test("a spend limit the provider says inside its stream fails the step at once, saying who can raise it", async () => {
  const { fetch, sent } = fakeFetch("responses-spend-limit.sse");
  const { engine, workflow } = await setup(buttonStep, { client: (h) => createModelClient({ ...h, kind: "openai" }, { fetch }) });
  const run = await until(engine, await engine.startRun(workflow.id), "failed");
  expect(run.error).toBe(stored("cloud.fail.outOfCredit"));
  expect(sent).toHaveLength(1);
});

/** The refusal an OpenAI(-compatible) provider answers a call past the model's context window with. */
const tooLong = () =>
  OpenAI.APIError.generate(
    400,
    { error: { message: "Your input exceeds the context window of this model.", code: "context_length_exceeded" } },
    undefined,
    new Headers(),
  );

test("a call the provider finds too long is made again at once with half the history, and the step goes on", async () => {
  // Two tool results of about 30k tokens each: within the default budget (`contextBudget`), not within half of it.
  const tools: ToolCaller = {
    specs: async () => [{ key: "tool", label: "Tool", ask: false, spec: { name: "", description: "", inputSchema: { type: "object" } } }],
    call: async () => ({ text: "x".repeat(90_000), isError: false }),
  };
  const model = fakeModel(
    use("Tool", {}, "c1"),
    use("Tool", {}, "c2"),
    () => {
      throw tooLong();
    },
    say("Done."),
  );
  const { engine, workflow, harness } = await setup(buttonStep, { client: model.client, tools });
  await priceM(engine.db, harness.id);
  const runId = await engine.startRun(workflow.id);
  await until(engine, runId, "succeeded");
  expect(model.inputs).toHaveLength(4);
  expect(model.inputs[2]!.items.map((x) => x.role)).toEqual(["user", "assistant", "tool", "assistant", "tool"]);
  // The oldest call and its result are left out; the task and the latest call stay.
  expect(model.inputs[3]!.items).toEqual([
    { role: "user", text: "Write a note." },
    { role: "user", text: OMITTED_TEXT, omission: true },
    ...model.inputs[2]!.items.slice(3),
  ]);
  // Only what was sent: the session keeps its whole history.
  const [session] = await engine.db.select().from(cloudSessions);
  expect(session!.items.filter((x) => x.role === "tool")).toHaveLength(2);
  expect(session!.items.some((x) => x.role === "user" && x.omission)).toBe(false);
});

test("a call still too long with less history fails the step, saying so", async () => {
  const refuse = () => {
    throw tooLong();
  };
  const model = fakeModel(refuse, refuse, refuse);
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const run = await until(engine, await engine.startRun(workflow.id), "failed");
  expect(run.error).toBe(stored("cloud.fail.contextTooLong"));
  expect(model.inputs).toHaveLength(2);
});

test("a model call that fails once its answer began to stream isn't made again", async () => {
  const model = fakeModel((input) => {
    input.onText("Half an ans");
    throw Object.assign(new Error("cut"), { status: 503 });
  }, say("never"));
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const run = await until(engine, await engine.startRun(workflow.id), "failed");
  expect(run.error).toBe(stored("cloud.fail.providerError", { status: 503 }));
  expect(model.inputs).toHaveLength(1);
});

test("a hold that lands while an answer streams ends that call and says why, the server goes on with the others, and the call is made again once released", async () => {
  const unhandled: unknown[] = [];
  const listen = (err: unknown) => void unhandled.push(err);
  process.on("unhandledRejection", listen);
  onTestFinished(() => void process.off("unhandledRejection", listen));
  const telemetry = await captureTelemetry();
  let refused: unknown;
  const model = fakeModel(async (input) => {
    await setHeld(context, true);
    input.onText("Half an answer");
    // The refused write is known while the answer still streams.
    await new Promise((resolve) => setTimeout(resolve, 20));
    input.onText(", and more");
    refused = await engine.db
      .update(runs)
      .set({ error: null })
      .then(
        () => null,
        (err: unknown) => heldRefusal(err)?.message,
      );
    return { text: "Half an answer, and more" };
  }, say("Whole."));
  const { context, engine, workflow } = await setup(buttonStep, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(refused).toMatch(/is being moved/));
  await engine.idle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(unhandled).toEqual([]);
  expect(telemetry.logs().filter((l) => l.body === "cloud turn cut, its workspace held")).toHaveLength(1);
  // The process serves on: what is read is read.
  expect((await engine.db.select({ status: runs.status }).from(runs))[0]).toEqual({ status: "running" });
  expect(model.inputs).toHaveLength(1);
  await setHeld(context, false);
  await engine.redrainReleased(new Date());
  await until(engine, runId, "succeeded");
  expect(model.inputs).toHaveLength(2);
  expect(unhandled).toEqual([]);
});

test("a model call that fails once a tool call began to stream isn't made again", async () => {
  const model = fakeModel((input) => {
    input.onToolCall?.();
    throw Object.assign(new Error("cut"), { status: 503, headers: new Headers({ "retry-after-ms": "1" }) });
  }, say("never"));
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const run = await until(engine, await engine.startRun(workflow.id), "failed");
  expect(run.error).toBe(stored("cloud.fail.providerError", { status: 503 }));
  expect(model.inputs).toHaveLength(1);
});

test.each([false, true])(
  "a failed write while an answer streams fails its session only, and the call is still counted (the provider fails too: %s)",
  async (fail) => {
    const unhandled: unknown[] = [];
    const listen = (err: unknown) => void unhandled.push(err);
    process.on("unhandledRejection", listen);
    onTestFinished(() => void process.off("unhandledRejection", listen));
    const model = fakeModel(async (input) => {
      const lost = vi.spyOn(engine.db, "update").mockImplementationOnce(() => {
        throw new Error("Connection terminated unexpectedly");
      });
      input.onText("Half an ans");
      // The write fails while the answer still streams.
      await vi.waitFor(() => expect(lost).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 10));
      lost.mockRestore();
      input.onText("wer");
      input.onUsage?.({ input: 120, output: 7 });
      if (fail) throw Object.assign(new Error("cut"), { status: 503 });
      return { usage: { input: 120, output: 7 } };
    });
    const { engine, workflow } = await setup(buttonStep, { client: model.client });
    const run = await runEnded(engine, await engine.startRun(workflow.id));
    expect(unhandled).toEqual([]);
    expect(run).toMatchObject({ status: "failed", error: stored("cloud.fail.internal") });
    expect(await engine.db.select({ input: spendingCalls.inputTokens, output: spendingCalls.outputTokens }).from(spendingCalls)).toEqual([
      { input: 120, output: 7 },
    ]);
  },
);

test("an answer cut after a failed write is estimated from all that streamed, not only what was written", async () => {
  const model = fakeModel(async (input) => {
    const lost = vi.spyOn(engine.db, "update").mockImplementationOnce(() => {
      throw new Error("Connection terminated unexpectedly");
    });
    input.onText("abc");
    await vi.waitFor(() => expect(lost).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 10));
    lost.mockRestore();
    input.onText("x".repeat(9_000));
    throw Object.assign(new Error("cut"), { status: 503 });
  });
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  await until(engine, await engine.startRun(workflow.id), "failed");
  // 9,003 bytes at about 3 a token.
  expect(await engine.db.select({ output: spendingCalls.outputTokens, estimated: spendingCalls.estimated }).from(spendingCalls)).toEqual([
    { output: 3_001, estimated: true },
  ]);
});

/** The database refuses every write to a session until the function it returns is called; `writes` counts those refused. */
function sessionWritesLost(db: Engine["db"]) {
  const update = db.update.bind(db);
  let writes = 0;
  const spy = vi.spyOn(db, "update").mockImplementation((table) => {
    if ((table as unknown) !== cloudSessions) return update(table);
    writes++;
    throw new Error("Connection terminated unexpectedly");
  });
  const back = () => spy.mockRestore();
  onTestFinished(back);
  return { back, writes: () => writes };
}

test("a database outage that outlasts the answer still fails the Job once the database is back", async () => {
  let outage!: ReturnType<typeof sessionWritesLost>;
  const model = fakeModel((input) => {
    outage = sessionWritesLost(engine.db);
    input.onText("Half an answer");
    return {};
  });
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  // The text's write, then the one that ends the session.
  await vi.waitFor(() => expect(outage.writes()).toBeGreaterThanOrEqual(2));
  outage.back();
  await vi.waitFor(async () => expect((await engine.db.select().from(cloudSessions))[0]!.status).toBe("done"), 5_000);
  expect(await runEnded(engine, runId)).toMatchObject({ status: "failed", error: stored("cloud.fail.internal") });
  expect(model.inputs).toHaveLength(1);
});

test("a shutdown during a database outage doesn't wait for the database, and leaves the session to the next start", async () => {
  let outage!: ReturnType<typeof sessionWritesLost>;
  const model = fakeModel((input) => {
    outage = sessionWritesLost(engine.db);
    input.onText("Half an answer");
    return {};
  });
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  await engine.startRun(workflow.id);
  await vi.waitFor(() => expect(outage.writes()).toBeGreaterThanOrEqual(2));
  await engine.stop();
  outage.back();
  expect((await engine.db.select().from(cloudSessions))[0]!.status).toBe("running");
});

test("the agent's model overrides the harness's for cloud sessions", async () => {
  const model = fakeModel(say("ok"));
  const { context, engine, workflow, agent } = await setup(buttonStep, { client: model.client });
  await call(router.agents.update, { ...agent, model: "bigger" }, { context });
  const runId = await engine.startRun(workflow.id);
  await until(engine, runId, "succeeded");
  expect(model.harnesses[0]!.model).toBe("bigger");
});

test("at 50 model calls in one turn the Job asks its person, and Go on starts the count again", async () => {
  const loop: Script[] = Array.from({ length: 50 }, (_, i) => use("ask_user", { questions: [] }, `c${i}`));
  const model = fakeModel(...loop, say("Done."));
  const { engine, workflow, harness } = await setup(buttonStep, { client: model.client });
  await priceM(engine.db, harness.id);
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  expect(q.kind).toBe("approval");
  expect(q.payload).toMatchObject({
    kind: "permission",
    toolName: "turn_limit",
    input: { calls: 50, spentMicros: expect.any(Number), chat: false },
    canAlwaysAllow: false,
  });
  expect(model.inputs).toHaveLength(50);
  await engine.answer(q.id, { kind: "permission", decision: "allow" });
  await until(engine, runId, "succeeded");
  expect(model.inputs).toHaveLength(51);
  expect(model.inputs[50]!.items.at(-1)).toEqual({ role: "user", text: TEXTS.wentOn, goOn: true });
});

test("Stop at the bound of model calls ends the Job as stopped by hand", async () => {
  const loop: Script[] = Array.from({ length: 50 }, (_, i) => use("ask_user", { questions: [] }, `c${i}`));
  const model = fakeModel(...loop, say("never"));
  const { engine, workflow, harness } = await setup(buttonStep, { client: model.client });
  await priceM(engine.db, harness.id);
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  await engine.answer(q.id, { kind: "permission", decision: "deny" });
  const run = await until(engine, runId, "failed");
  expect(run.error).toBe(STOPPED);
  expect(model.inputs).toHaveLength(50);
});

test("Stop at the bound of model calls on one branch stops the whole Job: a parallel branch makes no more calls", async () => {
  let a = 0;
  let b = 0;
  let releaseB!: () => void;
  const heldB = new Promise<void>((resolve) => {
    releaseB = resolve;
  });
  const client = () => ({
    async turn(input: TurnInput) {
      const branchB = input.items.some((i) => i.role === "user" && i.text === "Branch B.");
      if (branchB) {
        b += 1;
        await heldB;
      } else a += 1;
      return { text: "", toolCalls: [{ id: `c${a}-${b}`, name: "ask_user", args: { questions: [] } }], raw: {}, stop: "tool_use" as const };
    },
  });
  const branches = (agentId: string): WorkflowDef => ({
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [
      { id: "n_a", key: "a", type: "agent", name: "A", agentId, prompt: "Branch A." },
      { id: "n_b", key: "b", type: "agent", name: "B", agentId, prompt: "Branch B." },
    ],
    edges: [
      { from: "n_go", to: "n_a" },
      { from: "n_go", to: "n_b" },
    ],
  });
  const { engine, workflow, harness } = await setup(branches, { client });
  await priceM(engine.db, harness.id);
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  expect(b).toBe(1);
  await engine.answer(q.id, { kind: "permission", decision: "deny" });
  const run = await until(engine, runId, "failed");
  expect(run.error).toBe(STOPPED);
  releaseB();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(b).toBe(1);
  expect(a).toBe(50);
  expect(await stepOf(engine, runId, "n_b")).toMatchObject({ status: "failed", error: STOPPED });
});

test("in a chat, the bound of model calls asks in the chat, and Stop ends the turn, not the chat", async () => {
  const loop: Script[] = Array.from({ length: 50 }, (_, i) => use("ask_user", { questions: [] }, `c${i}`));
  const model = fakeModel(...loop, say("Here."));
  const { engine, workflow, harness } = await setup(chat, { client: model.client });
  await priceM(engine.db, harness.id);
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  expect(q).toMatchObject({ placement: "chat", payload: { toolName: "turn_limit", input: { chat: true } } });
  await engine.answer(q.id, { kind: "permission", decision: "deny" });
  await stepWhen(engine, runId, "n_chat", (s) => !s.working && s.turnStatus === "idle");
  expect(await runStatus(engine, runId)).toMatchObject({ status: "running" });
  await engine.sendChat(runId, "Just the first ten, then.");
  await whenRun(engine, runId, async () => model.inputs[50]);
  expect(model.inputs[50]!.items.at(-1)).toEqual({ role: "user", text: "Just the first ten, then." });
});

/** An answer stopped at the output limit inside a call to `GitHub_list_repos`, with what it was given so far. */
const cutCall =
  (args: unknown, id: string, stop: "max_tokens" | "refusal" = "max_tokens"): Script =>
  () => ({ toolCalls: [{ id, name: "GitHub_list_repos", args }], stop, usage: { input: 10, output: 100 } });

test("a call cut at the output limit is answered so without running, and a second cut in a row ends the turn, both counted", async () => {
  const { tools, calls } = fakeTools();
  const model = fakeModel(cutCall({ page: 1 }, "a"), cutCall({}, "b"), say("never"));
  const { engine, workflow } = await setup(buttonStep, { client: model.client, tools });
  const runId = await engine.startRun(workflow.id);
  const run = await until(engine, runId, "failed");
  expect(run.error).toBe(stored("cloud.fail.tokenLimit"));
  expect(calls).toEqual([]);
  expect(model.inputs).toHaveLength(2);
  expect(lastTool(model.inputs[1]!.items)).toMatchObject({ callId: "a", result: TEXTS.cutArgs("GitHub_list_repos"), isError: true });
  expect(await stepOf(engine, runId, "n_note")).toMatchObject({ inputTokens: 20, outputTokens: 200 });
});

test("a shorter call after a cut one runs, and the turn goes on", async () => {
  const { tools, calls } = fakeTools();
  const model = fakeModel(cutCall({ page: 1 }, "a"), use("GitHub_list_repos", { page: 2 }, "b"), say("Done."));
  const { engine, workflow } = await setup(buttonStep, { client: model.client, tools });
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  expect(q.payload).toMatchObject({ toolName: "GitHub list_repos", input: { page: 2 } });
  await engine.answer(q.id, { kind: "permission", decision: "allow" });
  await until(engine, runId, "succeeded");
  expect(calls).toEqual([["t1:list_repos", { page: 2 }]]);
});

test.each(["max_tokens", "refusal"] as const)("a call the answer stopped in before its arguments never runs or asks (%s)", async (stop) => {
  const { tools, calls } = fakeTools();
  const model = fakeModel(() => ({ toolCalls: [{ id: "x", name: "GitHub_list_repos", args: {} }], stop }), say("Stopping there."));
  const { engine, workflow } = await setup(buttonStep, { client: model.client, tools });
  const runId = await engine.startRun(workflow.id);
  await until(engine, runId, "succeeded");
  expect(calls).toEqual([]);
  expect(lastTool(model.inputs[1]!.items)).toMatchObject({ callId: "x", result: TEXTS.cutArgs("GitHub_list_repos"), isError: true });
});

test("no call of an answer stopped at the output limit runs, whichever was being written; a field named like the mark is an argument", async () => {
  const { tools, calls } = fakeTools();
  const model = fakeModel(
    () => ({
      toolCalls: [
        { id: "a", name: "GitHub_list_repos", args: {} },
        { id: "b", name: "GitHub_list_repos", args: { page: 2 } },
      ],
      stop: "max_tokens",
    }),
    use("GitHub_list_repos", { __cut: false }, "c"),
    say("Done."),
  );
  const { engine, workflow } = await setup(buttonStep, { client: model.client, tools });
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  expect(q.payload).toMatchObject({ input: { __cut: false } });
  await engine.answer(q.id, { kind: "permission", decision: "allow" });
  await until(engine, runId, "succeeded");
  expect(calls).toEqual([["t1:list_repos", { __cut: false }]]);
  const answered = model.inputs[1]!.items.filter((i) => i.role === "tool");
  expect(answered.map((i) => [i.callId, i.result])).toEqual([
    ["a", TEXTS.cutArgs("GitHub_list_repos")],
    ["b", TEXTS.cutArgs("GitHub_list_repos")],
  ]);
});

test.each([
  ["written, then Stop", false],
  ["written as the reply to the Approval", true],
])("a message sent while the bound of model calls waits in a chat shared since goes once it is stopped: %s", async (_, reply) => {
  const loop: Script[] = Array.from({ length: 50 }, (_, i) => use("ask_user", { questions: [] }, `c${i}`));
  const model = fakeModel(...loop, say("Here."));
  const { context, engine, workflow, harness } = await setup(chat, { client: model.client });
  await priceM(engine.db, harness.id);
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  // Shared while it waits: the message starts a new session, once the old one owes nothing.
  await call(router.runs.share, { runId, version: 0 }, { context });
  if (reply) await engine.replyChat(runId, { text: "Just the first ten.", attachmentIds: [], continueChat: false, answers: [q.id] });
  else {
    expect((await engine.sendChat(runId, "Just the first ten.")).queuedId).toBeDefined();
    await engine.answer(q.id, { kind: "permission", decision: "deny" });
  }
  await whenRun(engine, runId, async () => model.inputs[50]);
  expect(model.inputs[50]!.items.at(-1)).toMatchObject({ role: "user", text: expect.stringContaining("Just the first ten.") });
  const queued = await context.db.select({ state: chatQueue.state }).from(chatQueue).where(eq(chatQueue.runId, runId));
  expect(queued.filter((x) => x.state === "pending")).toEqual([]);
});

test("an empty text delta doesn't stall the session", async () => {
  const model = fakeModel((input) => {
    input.onText("");
    return { text: "Done." };
  });
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await until(engine, runId, "succeeded");
});

test("text pushed while a delta is being written goes out too", async () => {
  const sent: string[] = [];
  const stream = textStream(async (d) => void sent.push(d));
  stream.push("a");
  await Promise.resolve();
  stream.push("b");
  await Promise.resolve();
  await Promise.resolve();
  stream.push("c");
  await stream.done();
  expect(sent.join("")).toBe("abc");
});

test("stopping a run whose cloud session waits for an answer ends the session: no model call follows", async () => {
  const questionsAsked = {
    questions: [
      {
        question: "Which stack?",
        header: "Stack",
        options: [
          { label: "Node", description: "" },
          { label: "Go", description: "" },
        ],
        multiSelect: false,
      },
    ],
  };
  const model = fakeModel(use("ask_user", questionsAsked), say("Node it is."));
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  await engine.stopRun(runId);
  const step = await stepOf(engine, runId, "n_note");
  await vi.waitFor(async () => {
    const [session] = await engine.db.select().from(cloudSessions).where(eq(cloudSessions.id, step.sessionId!));
    expect(session!.status).toBe("done");
  });
  // A late answer finds the question expired, and the model is never called again.
  await expect(engine.answer(q.id, { kind: "choice", answers: { "Which stack?": "Node" } })).rejects.toThrow();
  expect(model.inputs).toHaveLength(1);
  expect(await runStatus(engine, runId)).toMatchObject({ status: "failed", error: STOPPED });
});

test("request_approval asks the owner and tells the model the answer", async () => {
  const model = fakeModel(use("request_approval", { message: "Send this draft to the client?" }), say("Sent."));
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  expect(q.payload).toEqual({ kind: "permission", toolName: "request_approval", input: { message: "Send this draft to the client?" }, canAlwaysAllow: false });
  expect(q.kind).toBe("approval");
  expect(model.inputs.at(0)!.tools.map((t) => t.name)).toEqual(["ask_user", "request_approval"]);
  await engine.answer(q.id, { kind: "permission", decision: "allow" });
  await until(engine, runId, "succeeded");
  expect(lastTool(model.inputs[1]!.items)).toMatchObject({ callId: "call_request_approval", result: "Approved.", isError: false });
});

test("request_approval denied gives the model the owner's words, and asks again the next time", async () => {
  const model = fakeModel(
    use("request_approval", { message: "Delete the folder?" }),
    use("request_approval", { message: "Archive it instead?" }, "c2"),
    say("Archived."),
  );
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  const first = await pendingQuestion(engine, runId);
  await engine.answer(first.id, { kind: "permission", decision: "deny", message: "Never delete." });
  expect(lastTool((await whenRun(engine, runId, async () => model.inputs[1])).items)).toMatchObject({
    result: "Denied: Never delete.",
    isError: true,
  });
  // An approval is for one request: the next one waits for its own answer.
  const second = await vi.waitFor(async () => {
    const rows = await engine.db.select().from(questions).where(eq(questions.runId, runId));
    const q = rows.find((r) => r.status === "pending");
    if (!q) throw new Error("no second question yet");
    return q;
  });
  expect(second.payload).toMatchObject({ input: { message: "Archive it instead?" } });
  await engine.answer(second.id, { kind: "permission", decision: "allow" });
  await until(engine, runId, "succeeded");
});

test("a denied request_approval covers the turn's other calls, even one whose id an earlier answer used", async () => {
  const { tools, calls } = fakeTools();
  const model = fakeModel(
    use("GitHub_list_repos", {}, "c1"),
    () => ({
      toolCalls: [
        { id: "c0", name: "request_approval", args: { message: "Create the repository?" } },
        { id: "c1", name: "GitHub_create_repo", args: {} },
      ],
    }),
    say("Not created."),
  );
  const { engine, workflow } = await setup(buttonStep, {
    client: model.client,
    tools: { ...tools, specs: async (id) => (await tools.specs(id)).map((s) => ({ ...s, ask: false as const })) },
  });
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  await engine.answer(q.id, { kind: "permission", decision: "deny" });
  await until(engine, runId, "succeeded");
  expect(calls.map(([key]) => key)).toEqual(["t1:list_repos"]);
  expect(lastTool(model.inputs[2]!.items)).toMatchObject({ callId: "c1", result: TEXTS.notRunAfterDenial, isError: true });
});

test("a message answers the approval the chat waits on: nothing is approved, and the agent reads it once, at its next call", async () => {
  const model = fakeModel(use("request_approval", { message: "Add three clerks?" }), say("Two, then."));
  const { context, engine, workflow } = await setup(chat, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  await call(router.runs.sendChat, { runId, text: "Two are enough", answers: [q.id] }, { context: { ...context, engine } });
  const next = await whenRun(engine, runId, async () => model.inputs[1]);
  expect(next.items.slice(-2)).toMatchObject([
    { role: "tool", result: `Denied: ${REPLIED}`, isError: true },
    { role: "user", text: "Two are enough" },
  ]);
  await stepWhen(engine, runId, "n_chat", (s) => !s.working && s.turnStatus === "idle");
  expect(model.inputs).toHaveLength(2);
  const run = await call(router.runs.get, { runId }, { context });
  expect(run.messages.filter((m) => m.text === "Two are enough")).toHaveLength(1);
  // Told as an answer given by writing, without the words kept for the agent.
  expect(run.questions[0]).toMatchObject({ status: "answered", replied: true, answer: { kind: "permission", decision: "deny" } });
  expect(JSON.stringify(run.questions)).not.toContain(REPLIED.slice(0, 30));
  expect(run.queue).toEqual([]);
});

test("request_approval without words, or with too many, is refused without a question", async () => {
  const model = fakeModel(
    use("request_approval", { message: "  " }),
    use("request_approval", { message: "x".repeat(4001) }, "c2"),
    use("request_approval", {}, "c3"),
    say("Fine."),
  );
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await until(engine, runId, "succeeded");
  expect(await engine.db.select().from(questions).where(eq(questions.runId, runId))).toEqual([]);
  expect(lastTool(model.inputs[1]!.items).isError).toBe(true);
  expect(lastTool(model.inputs[3]!.items).isError).toBe(true);
});

test("a model call is a span with the harness's kind, how the turn ended and how many tools it asked for, never the prompt or the answer", async () => {
  const model = fakeModel(say("sentinel-model-answer"));
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const runId = await engine.startRun(workflow.id);
  await until(engine, runId, "succeeded");
  const [span] = t.spans().filter((x) => x.name === "model.turn");
  expect(span!.attributes).toMatchObject({ "dispand.harness.kind": "openai-compatible", "dispand.result": "end", "dispand.model.tool_calls": 0 });
  expect(await t.metrics()).toContainEqual({
    name: "dispand.model.calls",
    attributes: { "dispand.harness.kind": "openai-compatible", "dispand.result": "end" },
  });
  const all = await t.all();
  for (const sentinel of ["sentinel-model-answer", "You work for Dispand.", "Be brief."]) expect(all).not.toContain(sentinel);
});

test("a model call counts the provider's input and output tokens, by direction, on its span and as a metric", async () => {
  const model = fakeModel(() => ({ text: "Done.", usage: { input: 25, output: 4 } }));
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  await until(engine, await engine.startRun(workflow.id), "succeeded");
  const [span] = t.spans().filter((x) => x.name === "model.turn");
  expect(span!.attributes).toMatchObject({ "dispand.model.tokens.input": 25, "dispand.model.tokens.output": 4 });
  const points = (await t.metrics()).filter((m) => m.name === "dispand.model.tokens").map((m) => m.attributes);
  expect(points).toEqual(
    expect.arrayContaining([
      { "dispand.harness.kind": "openai-compatible", "dispand.token.direction": "input" },
      { "dispand.harness.kind": "openai-compatible", "dispand.token.direction": "output" },
    ]),
  );
});

test("a step adds up its model calls' tokens, cache reads and writes apart, and skips counts no provider could mean", async () => {
  const tools: ToolCaller = {
    specs: async () => [{ key: "tool", label: "Tool", ask: false, spec: { name: "", description: "", inputSchema: { type: "object" } } }],
    call: async () => ({ text: "ok", isError: false }),
  };
  const model = fakeModel(
    () => ({ toolCalls: [{ id: "c1", name: "Tool", args: {} }], usage: { input: 100, output: 10, cacheRead: 60, cacheWrite: 5 } }),
    () => ({ toolCalls: [{ id: "c2", name: "Tool", args: {} }], usage: { input: -1, output: 2.5 } }),
    () => ({ text: "Done.", usage: { input: 50, output: 5 } }),
  );
  const { engine, workflow } = await setup(buttonStep, { client: model.client, tools });
  const runId = await engine.startRun(workflow.id);
  await until(engine, runId, "succeeded");
  const step = await stepOf(engine, runId, "n_note");
  expect(step).toMatchObject({ inputTokens: 150, outputTokens: 15, cacheReadTokens: 60, cacheWriteTokens: 5 });
  expect(stepView(step).usage).toEqual({ input: 150, output: 15, cacheRead: 60, cacheWrite: 5 });
  // The button's own step made no model call: no usage.
  expect(stepView(await stepOf(engine, runId, "n_go"))).not.toHaveProperty("usage");
});

test("a call that fails after its provider reported usage is recorded, and one refused before any is not", async () => {
  const model = fakeModel(
    (input) => {
      input.onUsage?.({ input: 120, output: 7, cacheRead: 20 });
      throw Object.assign(new Error("cut"), { status: 400 });
    },
    () => {
      throw Object.assign(new Error("refused"), { status: 400 });
    },
  );
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  await until(engine, await engine.startRun(workflow.id), "failed");
  await until(engine, await engine.startRun(workflow.id), "failed");
  expect(
    await engine.db
      .select({
        input: spendingCalls.inputTokens,
        cacheRead: spendingCalls.cacheReadTokens,
        output: spendingCalls.outputTokens,
        estimated: spendingCalls.estimated,
      })
      .from(spendingCalls),
  ).toEqual([{ input: 100, cacheRead: 20, output: 7, estimated: false }]);
});

test("a call cut mid-answer counts what it streamed when the provider's counts say less, and never less than they say", async () => {
  const model = fakeModel(
    // Counts from the start only (as Anthropic's), then 120,000 bytes of tool arguments: about 40,000 tokens.
    (input) => {
      input.onUsage?.({ input: 120, output: 1, cacheRead: 20 });
      input.onGenerated?.(120_000);
      throw Object.assign(new Error("cut"), { status: 400 });
    },
    // Counts above what streamed: they stand.
    (input) => {
      input.onUsage?.({ input: 120, output: 50_000 });
      input.onGenerated?.(30);
      throw Object.assign(new Error("cut"), { status: 400 });
    },
    // No counts, no text, no stop: a connection cut while a tool call was written is counted too.
    (input) => {
      input.onGenerated?.(30_000);
      throw Object.assign(new Error("cut"), { status: 400 });
    },
  );
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  for (let i = 0; i < 3; i++) await until(engine, await engine.startRun(workflow.id), "failed");
  const rows = await engine.db
    .select({ input: spendingCalls.inputTokens, output: spendingCalls.outputTokens, estimated: spendingCalls.estimated })
    .from(spendingCalls)
    .orderBy(spendingCalls.at);
  expect(rows).toEqual([
    { input: 100, output: 40_000, estimated: true },
    { input: 120, output: 50_000, estimated: false },
    { input: expect.any(Number), output: 10_000, estimated: true },
  ]);
  expect(rows[2]!.input).toBeGreaterThan(0);
});

test("a call a stop cuts before any usage or text is still counted, estimated from what it sent", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const model = fakeModel(async () => {
    await held;
    return { text: "Late" };
  }, say("Next."));
  const { runner, sessionId, session, context } = await cloudChat(model);
  onTestFinished(() => release());
  await runner.send(sessionId, "First input");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  expect(await runner.interrupt(sessionId, (await session()).turnId!)).toBe("requested");
  await vi.waitFor(async () => expect(await context.db.select().from(spendingCalls)).toHaveLength(1));
  const [row] = await context.db.select().from(spendingCalls);
  expect(row).toMatchObject({ estimated: true, outputTokens: 0 });
  expect(row!.inputTokens).toBeGreaterThan(0);
});

/** Reservations the gate made for model calls of `stepRunId`, `resv_1`… on each connection; lists those left. */
async function reserved(context: Awaited<ReturnType<typeof cloudChat>>["context"], stepRunId: string, connections: string[]) {
  await context.db.insert(spending).values({ id: "sp_1", workspaceId: context.workspaceId, scope: "workspace" });
  await context.db
    .insert(spendingReservations)
    .values(
      connections.map((connection, i) => ({ id: `resv_${i + 1}`, workspaceId: context.workspaceId, spendingId: "sp_1", stepRunId, connection, micros: 1_000 })),
    );
  return () => context.db.select({ id: spendingReservations.id }).from(spendingReservations);
}

test("a recovery while an interrupted turn's model call is still under way leaves its session alone: its reservation stays, nothing is replayed or woken", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const model = fakeModel(async () => {
    await held;
    return { text: "Late" };
  }, say("Next."));
  // Hosted: recovery runs while this process serves, and its gate admits this session.
  const admits: PlaceGate = {
    admits: () => true,
    drives: () => true,
    carry: { interrupt: async () => "failed", steer: async () => false, stop: async () => false },
  };
  const { runner, sessionId, session, context } = await cloudChat(model, fakeTools().tools, undefined, admits);
  onTestFinished(() => release());
  // The cut call's record holds: it stays under way, unrecorded, once the turn's loop has let go.
  let recorded!: () => void;
  const recording = new Promise<void>((resolve) => (recorded = resolve));
  onTestFinished(() => recorded());
  const internals = runner as unknown as { driving: Map<string, unknown>; record: () => Promise<void>; deliver: () => Promise<void>; kick: () => void };
  const record = vi.spyOn(internals, "record").mockImplementation(() => recording);
  await runner.send(sessionId, "First input");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  expect(await runner.interrupt(sessionId, (await session()).turnId!)).toBe("requested");
  await vi.waitFor(() => expect(record).toHaveBeenCalled());
  await vi.waitFor(() => expect(internals.driving.has(sessionId)).toBe(false));
  const reservations = await reserved(context, (await session()).stepRunId, [runner.connection]);
  const deliver = vi.spyOn(internals, "deliver");
  const kick = vi.spyOn(internals, "kick");
  expect(await runner.recover()).toEqual([sessionId]);
  expect(await reservations()).toEqual([{ id: "resv_1" }]);
  expect(deliver).not.toHaveBeenCalled();
  expect(kick).not.toHaveBeenCalled();
});

test("a recovery held at its gate while a message starts a model call keeps that call's reservation", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const model = fakeModel(async () => {
    await held;
    return { text: "Late" };
  });
  const { gate, asked, claim } = recoveryHeld();
  const { runner, sessionId, session, context } = await cloudChat(model, fakeTools().tools, undefined, gate);
  onTestFinished(() => release());
  const recovered = runner.recover();
  await asked;
  await runner.send(sessionId, "First input");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  const reservations = await reserved(context, (await session()).stepRunId, [runner.connection]);
  claim();
  expect(await recovered).toEqual([sessionId]);
  expect(await reservations()).toEqual([{ id: "resv_1" }]);
});

test("a recovery of a reopened chat's former session, on another process, keeps the reservation of a call its newer session has under way", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const model = fakeModel(async () => {
    await held;
    return { text: "Late" };
  });
  const { runner, sessionId, session, context } = await cloudChat(model);
  onTestFinished(() => release());
  await runner.send(sessionId, "First input");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  const current = await session();
  // Left in place on the same step when the chat was reopened.
  await context.db.insert(cloudSessions).values({ ...current, id: "cs_former", status: "idle", turnId: null, lastEvent: null, inFlight: null });
  const reservations = await reserved(context, current.stepRunId, [runner.connection]);
  // Another process takes the former session over; its gate leaves it the newer one this process drives.
  const gate: PlaceGate = {
    admits: () => true,
    drives: (work, id) => work !== "recover" || id === "cs_former",
    carry: { interrupt: async () => "failed", steer: async () => false, stop: async () => false },
  };
  const elsewhere = new CloudRunner(context.db, context.secrets, { client: model.client, tools: fakeTools().tools, gate });
  onTestFinished(() => elsewhere.close());
  expect(await elsewhere.recover()).toEqual(["cs_former"]);
  expect(await reservations()).toEqual([{ id: "resv_1" }]);
});

test("a call stopped while it reserves is neither sent nor counted", async () => {
  let release!: () => void;
  const reserving = new Promise<void>((resolve) => {
    release = resolve;
  });
  let asked = 0;
  const model = fakeModel(say("Late."));
  const { runner, sessionId, session, context } = await cloudChat(model, fakeTools().tools, async () => {
    asked++;
    await reserving;
    return { kind: "go", ids: [], at: new Date() };
  });
  try {
    await runner.send(sessionId, "First input");
    await vi.waitFor(() => expect(asked).toBe(1));
    expect(await runner.interrupt(sessionId, (await session()).turnId!)).toBe("requested");
  } finally {
    release();
  }
  await runner.close();
  expect(model.inputs).toHaveLength(0);
  expect(await context.db.select().from(spendingCalls)).toEqual([]);
});

test("a call that ends without usage counts what it streamed, reasoning included, when its answer is shorter", async () => {
  const model = fakeModel((input) => {
    input.onGenerated?.(30_000);
    return { text: "Hi." };
  });
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  await until(engine, await engine.startRun(workflow.id), "succeeded");
  const [row] = await engine.db.select().from(spendingCalls);
  expect(row).toMatchObject({ outputTokens: 10_000, estimated: true });
});

test("a call whose provider reports no usage is estimated from its size and flagged", async () => {
  const model = fakeModel(say("Done, all of it."));
  const { engine, workflow } = await setup(buttonStep, { client: model.client });
  await until(engine, await engine.startRun(workflow.id), "succeeded");
  const [row] = await engine.db.select().from(spendingCalls);
  // Its answer's 16 bytes at about 3 a token; its input as the context budget measured what it sent.
  expect(row).toMatchObject({ outputTokens: 6, estimated: true, priceNotSet: true, model: "m" });
  expect(row!.inputTokens).toBeGreaterThan(0);
  expect(row!.costMicros).toBeGreaterThan(0);
});

test("a cloud Job's model turns and tool calls are in its trace, after a restart too", async () => {
  const traced: (string | undefined)[] = [];
  const tools = fakeTools().tools;
  const recording: ToolCaller = { ...tools, call: async (...args) => (traced.push(currentTraceId()), tools.call(...args)) };
  const model = fakeModel(use("GitHub_list_repos", {}, "c1"));
  const { context, engine, agent } = await setup(buttonStep, { client: model.client, tools: recording });
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "List them.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const q = await pendingQuestion(engine, runId);
  const job = await runStatus(engine, runId);
  // Dispand restarts while the call waits for the owner; the answer wakes the session in no trace of the Job's.
  const after = fakeModel(say("Two repositories."));
  const engine2 = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: after.client, tools: recording });
  onTestFinished(() => engine2.stop());
  await engine2.recover();
  await engine2.answer(q.id, { kind: "permission", decision: "allow" });
  await until(engine2, runId, "succeeded");
  const turns = t.spans().filter((x) => x.name === "model.turn");
  expect(turns).toHaveLength(2);
  for (const turn of turns) expect([turn.spanContext().traceId, turn.parentSpanContext?.spanId]).toEqual([job.traceId, job.spanId]);
  expect(traced).toEqual([job.traceId]);
  // Made with nothing traced around it, the Job's trace is a new one, and its creation's row is in it.
  const [created] = await context.db.select().from(audit).where(eq(audit.action, "job.created"));
  expect(created!.traceId).toBe(job.traceId);
});

test("a chat with no instructions makes no model call until the owner writes: the first message is the first turn", async () => {
  const model = fakeModel(say("Hello there."));
  const noInstructions = (agentId: string): WorkflowDef => {
    const def = chat(agentId);
    return { ...def, trigger: { ...def.trigger, field: { ...def.trigger.field, prompt: "" } } as WorkflowDef["trigger"] };
  };
  const { engine, workflow } = await setup(noInstructions, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  // Its start went, with the turn's end it emits.
  await engine.idle();
  expect((await engine.db.select().from(cloudSessions))[0]!.status).toBe("idle");
  // Waiting for the owner, it holds no slot.
  expect((await stepOf(engine, runId, "n_chat")).working).toBe(false);
  expect(model.inputs).toHaveLength(0);
  await engine.sendChat(runId, "Hi");
  await whenRun(engine, runId, async () => model.inputs.length >= 1 || undefined);
  expect(model.inputs).toHaveLength(1);
  expect(model.inputs[0]!.items).toEqual([{ role: "user", text: "Hi" }]);
});

test("a chat message its session took before a restart, its delivery not recorded, is delivered without the model reading it again", async () => {
  const model = fakeModel(say("Hello there."));
  const noInstructions = (agentId: string): WorkflowDef => {
    const def = chat(agentId);
    return { ...def, trigger: { ...def.trigger, field: { ...def.trigger.field, prompt: "" } } as WorkflowDef["trigger"] };
  };
  const { context, engine, workflow } = await setup(noInstructions, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await engine.idle();
  await engine.sendChat(runId, "Hi");
  await vi.waitFor(async () => expect((await engine.db.select().from(cloudSessions))[0]).toMatchObject({ status: "idle", items: [{ text: "Hi" }, {}] }));
  await engine.stop();
  await engine.db.update(messages).set({ deliveredAt: null }).where(eq(messages.role, "user"));
  const after = fakeModel(say("Hello again."));
  const engine2 = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: after.client });
  onTestFinished(() => engine2.stop());
  await engine2.recover();
  await vi.waitFor(async () => expect((await engine2.db.select().from(messages).where(eq(messages.role, "user")))[0]!.deliveredAt).toBeTruthy());
  await engine2.idle();
  expect(after.inputs).toEqual([]);
  // No turn runs for it: the chat holds no place of its harness.
  expect(await stepOf(engine2, runId, "n_chat")).toMatchObject({ working: false, turnStatus: "idle" });
  // The next message starts the next turn.
  await engine2.sendChat(runId, "And now?");
  await vi.waitFor(() => expect(after.inputs).toHaveLength(1));
  expect(after.inputs[0]!.items.filter((i) => i.role === "user")).toEqual([
    { role: "user", text: "Hi" },
    { role: "user", text: "And now?" },
  ]);
});

test("a chat message a former session took, owed to the chat's session now, is not marked delivered by the restart", async () => {
  const model = fakeModel(say("Hello there."), say("Hello again."));
  const { context, runner, sessionId, session } = await cloudChat(model);
  await runner.send(sessionId, "Hi", [], { table: "messages", id: "msg_hi" });
  await vi.waitFor(async () => expect((await session()).status).toBe("idle"));
  const row = await session();
  await context.db
    .insert(cloudSessions)
    .values({ ...row, id: "cs_former", items: [{ role: "user", text: "Mine", id: "msg_owed" }], status: "done", lastEvent: null });
  const [step] = await context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
  await context.db.insert(messages).values({ id: "msg_owed", ownerId: context.ownerId, runId: step!.runId, stepRunId: step!.id, role: "user", text: "Mine" });
  await new CloudRunner(context.db, context.secrets, { client: model.client, tools: fakeTools().tools }).recover();
  const [owed] = await context.db.select().from(messages).where(eq(messages.id, "msg_owed"));
  expect(owed!.deliveredAt).toBeNull();
});

test("a message the owner writes while a chat with no instructions starts is its first turn, once that start is written", async () => {
  const model = fakeModel(say("Hello there."));
  const noInstructions = (agentId: string): WorkflowDef => {
    const def = chat(agentId);
    return { ...def, trigger: { ...def.trigger, field: { ...def.trigger.field, prompt: "" } } as WorkflowDef["trigger"] };
  };
  const { context, engine, workflow } = await setup(noInstructions, { client: model.client });
  // Written while the start is under way, right before the turn's end that start emits and its write waits for.
  const applied = engine.onCloudEvent.bind(engine);
  let written = false;
  engine.onCloudEvent = async (sessionId, event, seq) => {
    if (event.type === "turn-end" && !written) {
      written = true;
      const [step] = await engine.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
      await context.db.insert(messages).values({ id: "msg_hi", ownerId: context.ownerId, runId: step!.runId, stepRunId: step!.id, role: "user", text: "Hi" });
    }
    return applied(sessionId, event, seq);
  };
  const runId = await engine.startRun(workflow.id);
  await whenRun(engine, runId, async () => model.inputs.length >= 1 || undefined);
  expect(model.inputs[0]!.items).toEqual([{ role: "user", text: "Hi" }]);
});

test("a cloud session holds its harness's slot only while it works: not between chat turns, nor while it asks", async () => {
  const model = fakeModel(
    say("What shall we build?"),
    use("ask_user", { questions: [{ question: "Which stack?", header: "Stack", options: [{ label: "Node", description: "" }], multiSelect: false }] }),
    say("Done."),
  );
  const { context, engine, workflow, agent, harness } = await setup(chat, { client: model.client });
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, harness.id));
  const working = async (runId: string, nodeId: string) => (await stepOf(engine, runId, nodeId)).working;
  const chatRun = await engine.startRun(workflow.id);
  // Its first turn ended, as the engine saw it (its model call made, its turn idle again).
  await whenRun(engine, chatRun, async () => (model.inputs.length === 1 && (await stepOf(engine, chatRun, "n_chat")).turnStatus === "idle") || undefined);
  expect((await engine.db.select().from(cloudSessions))[0]!.status).toBe("idle");
  // Between turns, the chat holds no slot: the next run starts on the only one.
  expect(await working(chatRun, "n_chat")).toBe(false);
  const note = await call(router.workflows.create, { name: "Note" }, { context });
  await call(router.workflows.update, { id: note.id, name: "Note", def: buttonStep(agent.id) }, { context });
  const noteRun = await engine.startRun(note.id);
  const q = await pendingQuestion(engine, noteRun);
  // Asking, it gives the slot back; its answer takes one again, and the loop goes on.
  expect(await working(noteRun, "n_note")).toBe(false);
  await engine.answer(q.id, { kind: "choice", answers: { "Which stack?": "Node" } });
  await until(engine, noteRun, "succeeded");
  expect(await working(noteRun, "n_note")).toBe(false);
  expect(model.inputs).toHaveLength(3);
});

test("a finished cloud Job reopens in the same Job with its complete model transcript", async () => {
  const model = fakeModel(
    () => ({
      text: "First answer.",
      toolCalls: [
        { id: "end1", name: "submit_outputs", args: {} },
        { id: "old_trailing", name: "submit_outputs", args: {} },
      ],
    }),
    () => ({ text: "Second answer.", toolCalls: [{ id: "end2", name: "submit_outputs", args: {} }] }),
  );
  const set = await setup(buttonStep, { client: model.client });
  const { context, engine } = set;
  const { runId, trigger } = await answeredChat(set);
  const before = await stepOf(engine, runId, trigger.id);
  await engine.sendChat(runId, "One more thing.");
  await until(engine, runId, "succeeded");
  const after = await stepOf(engine, runId, trigger.id);
  expect(after.id).toBe(before.id);
  expect(after.sessionId).not.toBe(before.sessionId);
  expect(after.cliSessionId).toBe(after.sessionId);
  const continued = model.inputs.find((input) => input.items.some((item) => item.role === "user" && item.text.includes("One more thing.")))!;
  expect(continued.items.some((item) => item.role === "assistant" && item.text === "First answer.")).toBe(true);
  expect(continued.items.some((item) => item.role === "tool" && item.callId === "old_trailing" && item.isError)).toBe(true);
  expect(continued.items.some((item) => item.role === "user" && item.text.includes("First request."))).toBe(true);
  const transcript = await context.db.select().from(messages).where(eq(messages.runId, runId)).orderBy(messages.position);
  expect(transcript.filter((m) => m.role !== "tool").map((m) => m.text)).toEqual(["First request.", "First answer.", "One more thing.", "Second answer."]);
});

test("a call counts at the instant and the price its gate admitted it at, not those of its end", async () => {
  // Admitted in the last instant of last month, at a price the gate read: $2 a million tokens of every kind.
  const admitted = new Date(Date.UTC(2026, 9, 31, 23, 59, 59, 999));
  const rates = { input: 2e6, output: 2e6, cacheRead: 2e6, cacheWrite: 2e6 };
  const model = fakeModel(() => ({ text: "Done.", usage: { input: 1_000, output: 1_000 } }));
  const { runner, sessionId, context } = await cloudChat(model, fakeTools().tools, async () => ({ kind: "go", ids: [], at: admitted, price: { rates } }));
  await runner.send(sessionId, "First input");
  await vi.waitFor(async () => expect(await context.db.select().from(spendingCalls)).toHaveLength(1));
  const [row] = await context.db.select().from(spendingCalls);
  expect(row).toMatchObject({ at: admitted, costMicros: 4_000 });
});

/** Holds the first call of `target[name]` until `go`; `reached` once it is held there. */
function stallFirst(target: object, name: string) {
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  let go!: () => void;
  const gate = new Promise<void>((resolve) => (go = resolve));
  const members = target as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = members[name]!.bind(target);
  let first = true;
  vi.spyOn(members, name).mockImplementation(async (...args: unknown[]) => {
    if (first) {
      first = false;
      reach();
      await gate;
    }
    return original(...args);
  });
  return { reached, go };
}

/**
 * A slot handed to resume the step's session (`handOver`), as one is for a session found lost while held. Returned once
 * the resume has taken it and had time to go wrong; `done` settles with the resume.
 */
async function resumeHanded(engine: Engine, stepId: string) {
  await engine.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "resume" } })
    .where(eq(stepRuns.id, stepId));
  const done = (engine as unknown as { handOver(stepId: string): Promise<void> }).handOver(stepId);
  await vi.waitFor(async () => {
    const [step] = await engine.db.select().from(stepRuns).where(eq(stepRuns.id, stepId));
    expect(step!.pendingAction).toBeNull();
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { done };
}

test("a chat message being written to a cloud session when a resume of it is decided reaches the model once", async () => {
  const model = fakeModel(say("What should I build?"), say("Small it is."), say("Back."));
  const { engine, workflow } = await setup(chat, { client: model.client });
  const runId = await engine.startRun(workflow.id);
  await stepWhen(engine, runId, "n_chat", (s) => s.turnStatus === "idle");
  const step = await stepOf(engine, runId, "n_chat");
  const cloud = (engine as unknown as { cloud: CloudRunner }).cloud;
  const sending = stallFirst(cloud, "send");
  await engine.sendChat(runId, "Make it small.");
  await sending.reached;
  // The resume waits for the write under way: it neither carries the message nor reads its row before that write lands.
  const { done: resumed } = await resumeHanded(engine, step.id);
  expect(model.inputs).toHaveLength(1);
  sending.go();
  await resumed;
  await engine.idle();
  // Everything queued was taken in (the resume's prompt joins the turn under way, or starts the next).
  const session = async () => (await engine.db.select().from(cloudSessions).where(eq(cloudSessions.id, step.sessionId!)))[0]!;
  await vi.waitFor(async () => expect(await session()).toMatchObject({ status: "idle", queued: [] }));
  const sent = (await engine.db.select().from(messages).where(eq(messages.runId, runId))).filter((m) => m.role === "user");
  expect(sent.map((m) => [m.text, !!m.deliveredAt])).toEqual([["Make it small.", true]]);
  const told = (await session()).items.flatMap((i) => (i.role === "user" ? [i.text] : []));
  expect(told.filter((text) => text.startsWith(RESUME_PROMPT))).toHaveLength(1);
  expect(told.filter((text) => text.includes("Make it small."))).toHaveLength(1);
});

test("an answer read before a cloud resume whose prompt would owe it as words reaches the model once, and is delivered only so", async () => {
  const asked = {
    questions: [{ question: "Which stack?", header: "Stack", options: [{ label: "Node", description: "" }], multiSelect: false }],
  };
  const model = fakeModel(use("ask_user", asked), say("Noted."), say("Back."));
  const { engine, workflow, harness } = await setup(buttonStep, { client: model.client });
  // Priced, so its Job's limit lets a call carry the long answer.
  await priceM(engine.db, harness.id);
  const runId = await engine.startRun(workflow.id);
  const q = await pendingQuestion(engine, runId);
  // Its words fit a message, not a resume's prompt beside that prompt's own text: a resume reading it first would owe it as words.
  const header = answerText({
    payload: { kind: "choice", questions: asked.questions },
    answer: { kind: "choice", answers: { "Which stack?": "" } },
    answeredBy: null,
  });
  const text = "x".repeat(TEXT - header.length - 1);
  const checking = stallFirst((engine as unknown as { delivery: object }).delivery, "checkedAnswer");
  const answering = engine.answer(q.id, { kind: "choice", answers: { "Which stack?": text } });
  await checking.reached;
  const step = await stepOf(engine, runId, "n_note");
  const { done: resumed } = await resumeHanded(engine, step.id);
  expect(model.inputs).toHaveLength(1);
  checking.go();
  await answering;
  await resumed;
  await until(engine, runId, "succeeded");
  await engine.idle();
  const [row] = await engine.db.select().from(questions).where(eq(questions.id, q.id));
  expect(row!.deliveredAt).not.toBeNull();
  // Given once: as the tool call's result, or as words after the resume; never answered "not answered" and dropped.
  const items = model.inputs.at(-1)!.items;
  const given = items.filter((i) => (i.role === "tool" && i.result.includes(text)) || (i.role === "user" && i.text.includes(text)));
  expect(given).toHaveLength(1);
});

/** A chat Job on the cloud harness whose first request was answered: its step succeeded. */
async function answeredChat({ context, engine, agent }: Awaited<ReturnType<typeof setup>>) {
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(async () => expect((await stepOf(engine, runId, trigger.id)).cliSessionId).toBeTruthy());
  await engine.sendChat(runId, "First request.");
  await until(engine, runId, "succeeded");
  return { runId, trigger };
}

test("on boot, a reopened chat's resume still being decided when the cloud sessions are listed reaches the model once", async () => {
  const model = fakeModel(
    () => ({ text: "First answer.", toolCalls: [{ id: "end1", name: "submit_outputs", args: {} }] }),
    () => ({ text: "Second answer.", toolCalls: [{ id: "end2", name: "submit_outputs", args: {} }] }),
  );
  const set = await setup(buttonStep, { client: model.client });
  const { engine } = set;
  const { runId, trigger } = await answeredChat(set);
  // Reopened: its new session's resume is decided in that session's write turn, held there before its cloud session is written.
  const resuming = stallFirst((engine as unknown as { resumes: object }).resumes, "auditResume");
  await engine.sendChat(runId, "One more thing.");
  await resuming.reached;
  const { sessionId } = await stepOf(engine, runId, trigger.id);
  // Boot work lists the cloud sessions meanwhile (`CloudRunner.recover`): the new one isn't written yet, so it isn't listed.
  const cloud = (engine as unknown as { cloud: CloudRunner }).cloud;
  const live = await cloud.recover();
  expect(live).not.toContain(sessionId);
  // The reconcile of what it listed decides on the new session in that turn, behind the resume.
  const turns = (engine as unknown as { delivery: Record<string, (...args: unknown[]) => unknown> }).delivery;
  const inTurn = turns.inTurn!.bind(turns);
  let queued!: () => void;
  const deciding = new Promise<void>((resolve) => (queued = resolve));
  vi.spyOn(turns, "inTurn").mockImplementation((...args: unknown[]) => {
    const turn = inTurn(...args);
    if (args[0] === sessionId) queued();
    return turn;
  });
  const reconciled = engine.reconcile(CLOUD_SOURCE, live, cloud.connection);
  await deciding;
  resuming.go();
  await reconciled;
  await until(engine, runId, "succeeded");
  await engine.idle();
  // Written by this process after the listing, on its own connection: not lost, so not resumed a second time.
  const [session] = await engine.db.select().from(cloudSessions).where(eq(cloudSessions.id, sessionId!));
  const told = [...session!.items.flatMap((i) => (i.role === "user" ? [i.text] : [])), ...session!.queued.map((q) => (typeof q === "string" ? q : q.text))];
  expect(told.filter((text) => text.includes("One more thing."))).toHaveLength(1);
});

test("a call after jobs_wait in the same answer isn't run: the Job waits, and goes on after the wake, told it wasn't", async () => {
  const fake = fakeTools();
  const due = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const model = fakeModel(
    () => ({
      toolCalls: [
        { id: "w1", name: "jobs_wait", args: { until: due } },
        { id: "c2", name: "GitHub_list_repos", args: {} },
      ],
    }),
    say("Done."),
  );
  // Read at call time: the engine it holds is built after the caller.
  const app: { current?: ReturnType<Parameters<typeof platformToolCaller>[0]> } = {};
  const { context, engine, agent } = await setup(buttonStep, {
    client: model.client,
    tools: combineToolCallers(
      platformToolCaller(() => app.current!),
      fake.tools,
    ),
  });
  app.current = { ...context, engine };
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Write a note.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  // The run waits once jobs_wait commits; the loop answers the next call after, then lets go before its model call.
  const [session] = await engine.db.select().from(cloudSessions);
  await vi.waitFor(async () => expect(toolResults((await engine.db.select().from(cloudSessions))[0]!.items, "c2")).toHaveLength(1));
  const runner = (engine as unknown as { cloud: { driving: Map<string, unknown> } }).cloud;
  await vi.waitFor(() => expect(runner.driving.has(session!.id)).toBe(false));
  expect((await runStatus(engine, runId)).status).toBe("waiting");
  expect(fake.calls).toEqual([]);
  expect(model.inputs).toHaveLength(1);
  const [wait] = await engine.db.select().from(waits).where(eq(waits.runId, runId));
  expect(wait).toMatchObject({ kind: "time", state: "waiting" });

  await engine.settleWaits(new Date(Date.now() + 2 * 60 * 60 * 1000));
  await until(engine, runId, "succeeded");
  expect(fake.calls).toEqual([]);
  expect(toolResults(model.inputs[1]!.items, "c2")).toEqual([{ role: "tool", callId: "c2", name: "GitHub_list_repos", result: TEXTS.waiting, isError: true }]);
  expect(model.inputs[1]!.items.at(-1)).toMatchObject({ role: "user", text: expect.stringContaining("jobs_wait") });
});

test("a cloud chat that waits: its person's message ends the wait, and the model's next call reads why, then the message, in the same turn", async () => {
  const due = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const model = fakeModel(() => ({ toolCalls: [{ id: "w1", name: "jobs_wait", args: { until: due } }] }), say("No news yet."));
  // Read at call time: the engine it holds is built after the caller.
  const app: { current?: ReturnType<Parameters<typeof platformToolCaller>[0]> } = {};
  const { context, engine, agent } = await setup(buttonStep, { client: model.client, tools: platformToolCaller(() => app.current!) });
  app.current = { ...context, engine };
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  await vi.waitFor(async () => expect((await stepOf(engine, runId, trigger.id)).cliSessionId).toBeTruthy());
  await engine.sendChat(runId, "Tell me when the order ships.");
  await vi.waitFor(async () => expect((await runStatus(engine, runId)).status).toBe("waiting"));
  const [session] = await engine.db.select().from(cloudSessions);
  const runner = (engine as unknown as { cloud: { driving: Map<string, unknown> } }).cloud;
  await vi.waitFor(() => expect(runner.driving.has(session!.id)).toBe(false));

  await engine.sendChat(runId, "Any news?");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  await engine.idle();
  const [wait] = await engine.db.select().from(waits).where(eq(waits.runId, runId));
  expect(wait).toMatchObject({ state: "ended" });
  expect(await engine.db.select().from(chatQueue).where(eq(chatQueue.runId, runId))).toEqual([]);
  const said = model.inputs[1]!.items.flatMap((i) => (i.role === "user" ? [i.text] : [])).join("\n");
  expect(said).toContain("Your person sent a message, which ended the wait");
  expect(said.indexOf("ended the wait")).toBeLessThan(said.indexOf("Any news?"));
  expect(model.inputs).toHaveLength(2);
});

test("a cloud Job stopped while its loop is held lets go of it: the runner keeps no held session for it", async () => {
  const due = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const model = fakeModel(() => ({ toolCalls: [{ id: "w1", name: "jobs_wait", args: { until: due } }] }));
  const app: { current?: ReturnType<Parameters<typeof platformToolCaller>[0]> } = {};
  const { context, engine, agent } = await setup(buttonStep, { client: model.client, tools: platformToolCaller(() => app.current!) });
  app.current = { ...context, engine };
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Watch.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const runner = (engine as unknown as { cloud: { held: Set<string> } }).cloud;
  await vi.waitFor(() => expect(runner.held.size).toBe(1));
  await engine.stopRun(runId);
  await engine.idle();
  expect(runner.held.size).toBe(0);
});
