import { readdirSync, readFileSync } from "node:fs";
import { call } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agents, audit, cloudSessions, modelPrices, runs, spending, spendingLimits, stepRuns } from "../db/schema.ts";
import { Paused } from "../db/jsonb.ts";
import { createEngine } from "../engine/cli-harness.ts";
import type { Engine } from "../engine/engine.ts";
import { stepView } from "../engine/views.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import type { ToolCaller } from "../cloud/runner.ts";
import { fakeModel, say, type Script } from "../cloud/test-model.ts";
import { budgetHolds, workspaceMonth } from "./holds.ts";

const tools: ToolCaller = {
  specs: async () => [{ key: "tool", label: "Tool", ask: false, spec: { name: "", description: "", inputSchema: { type: "object" } } }],
  call: async () => ({ text: "ok", isError: false }),
};

/** A model call that costs $0.10 at the harness's price, and asks for one more tool call. */
const paid: Script = () => ({ toolCalls: [{ id: `c_${Math.random()}`, name: "Tool", args: {} }], usage: { input: 100_000, output: 0 } });

const job = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
  steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId, prompt: "Write a note." }],
  edges: [{ from: "n_go", to: "n_note" }],
});

/** A workspace whose cloud harness charges $1 per million tokens, with a budget of `cents` a month, and an engine on `model`. */
async function setup(model: ReturnType<typeof fakeModel>, cents: number) {
  const context = await ownerContext();
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  await context.db
    .insert(modelPrices)
    .values({ harnessId: harness.id, model: "m", inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 });
  await context.db
    .insert(spendingLimits)
    .values({ id: "lim", workspaceId: context.workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: cents });
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context });
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def: job(agent.id) }, { context });
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: model.client, tools });
  onTestFinished(() => engine.stop());
  return { context: { ...context, engine }, engine, workflow, agent };
}

const noteStep = async (engine: Engine, runId: string) =>
  (
    await engine.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, "n_note")))
  )[0]!;

/** Raises the budget to `cents` as a manager's write does: in a transaction, its release once it commits. */
async function raise(engine: Engine, workspaceId: string, cents: number) {
  const release = await engine.db.transaction(async (tx) => {
    await tx.update(spendingLimits).set({ amountCents: cents }).where(eq(spendingLimits.id, "lim"));
    return engine.budgetChanged(tx, workspaceId);
  });
  await release();
}

test("a call made once the budget is reached is never sent: the step is held, not failed, and goes on at once when raised", async () => {
  const model = fakeModel(paid, paid, paid, paid, paid, say("Done."));
  const { engine, workflow, context } = await setup(model, 25);
  const runId = await engine.startRun(workflow.id);
  // $0.30 spent, past the $0.25: the fourth call never reaches the provider; its worst case is kept as what it needs, with what it sends.
  await vi.waitFor(async () =>
    expect((await noteStep(engine, runId)).pendingAction).toEqual({
      kind: "deliver",
      paused: "budget",
      need: expect.any(Number) as number,
      call: { tokens: expect.any(Number) as number, cap: 16_000, model: "m", keyTag: "none:workspace" },
      by: { scope: "workspace", period: "month" },
    }),
  );
  await engine.idle();
  expect(model.inputs).toHaveLength(3);
  expect(await workspaceMonth(engine.db, context.workspaceId)).toMatchObject({ reached: true, settledMicros: 300_000, limitMicros: 250_000 });
  expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("running");
  expect((await noteStep(engine, runId)).working).toBe(false);
  // Told reached in a transaction of its own once the hold commits, from the cloud turn, which `idle()` doesn't follow.
  await vi.waitFor(async () =>
    expect((await engine.db.select({ reachedAt: spending.reachedAt }).from(spending).where(eq(spending.scope, "workspace")))[0]!.reachedAt).toBeInstanceOf(
      Date,
    ),
  );

  await raise(engine, context.workspaceId, 1000);
  await vi.waitFor(async () => expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"));
  expect(model.inputs).toHaveLength(6);
});

test("work held at a budget goes on at the month's reset", async () => {
  const model = fakeModel(paid, say("Done."));
  const { engine, workflow } = await setup(model, 5);
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(async () => expect((await noteStep(engine, runId)).pendingAction?.paused).toBe("budget"));
  // Still held: the sweep finds the month spent and leaves it.
  expect(await engine.releaseBudgets()).toBe(0);
  // A new month: the spent one is past.
  await engine.db.update(spending).set({ periodStart: new Date("2020-01-01T00:00:00Z"), periodEnd: new Date("2020-02-01T00:00:00Z") });
  expect(await engine.releaseBudgets()).toBe(1);
  await vi.waitFor(async () => expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"));
});

test("a removed budget releases at once, and a run started under a reached budget is held before its session starts", async () => {
  const model = fakeModel(paid, say("Done."), say("Second."));
  const { engine, workflow, context } = await setup(model, 5);
  const first = await engine.startRun(workflow.id);
  await vi.waitFor(async () => expect((await noteStep(engine, first)).pendingAction?.paused).toBe("budget"));
  const second = await engine.startRun(workflow.id);
  await vi.waitFor(async () =>
    expect((await noteStep(engine, second)).pendingAction).toEqual({ kind: "start", paused: "budget", by: { scope: "workspace", period: "month" } }),
  );
  expect((await noteStep(engine, second)).sessionId).toBeNull();
  expect(model.inputs).toHaveLength(1);

  const release = await engine.db.transaction(async (tx) => {
    await tx.update(spendingLimits).set({ amountCents: null }).where(eq(spendingLimits.id, "lim"));
    return engine.budgetChanged(tx, context.workspaceId);
  });
  await release();
  for (const runId of [first, second])
    await vi.waitFor(async () => expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"));
});

test("work held at a spent budget goes on once its model is marked as not charging, and new work on it starts", async () => {
  const model = fakeModel(paid, say("Done."), say("Second."));
  const { engine, workflow, context, agent } = await setup(model, 5);
  const succeeds = (runId: string) =>
    vi.waitFor(async () => expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"));
  const first = await engine.startRun(workflow.id);
  await vi.waitFor(async () => expect((await noteStep(engine, first)).pendingAction?.paused).toBe("budget"));
  await call(router.spending.setPrice, { harnessId: agent.harnessId, model: "m", price: { free: true } }, { context });
  await succeeds(first);
  await succeeds(await engine.startRun(workflow.id));
  // The budget is as spent as it was.
  expect(await workspaceMonth(engine.db, context.workspaceId)).toMatchObject({ spent: true, settledMicros: 100_000 });
});

test("a Job held at a budget writes job.paused once, with its reason", async () => {
  const model = fakeModel(paid, paid, say("Done."));
  const { context, engine, agent } = await setup(model, 5);
  const trigger = await call(
    router.triggers.create,
    { name: "Start", agentId: agent.id, instructions: "Go", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  await vi.waitFor(async () => {
    const steps = await engine.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
    expect(steps.some((s) => s.pendingAction?.paused === "budget")).toBe(true);
  });
  // Woken again while still held: it stays held, and is told once (the budget reached, once its hold commits).
  await engine.releaseBudgets();
  await engine.idle();
  const paused = await engine.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.jobId, runId), eq(audit.action, "job.paused")));
  expect(paused).toEqual([{ details: { reason: "budget", scope: "workspace" } }]);
  // The budget reached, once for the month: its amounts in cents and the Jobs it holds.
  const budgetRows = () =>
    engine.db
      .select({ action: audit.action, ownerId: audit.ownerId, actor: audit.actor, resourceType: audit.resourceType, details: audit.details })
      .from(audit)
      .where(inArray(audit.action, ["budget.reached", "budget.resumed"]))
      .orderBy(audit.id);
  expect(await budgetRows()).toEqual([
    {
      action: "budget.reached",
      ownerId: null,
      actor: { type: "scheduler" },
      resourceType: "budget",
      // The next call's worst case: its output cap, 16,000 tokens at $1 per million, and its input.
      details: { scope: "workspace", period: "month", limit: 5, spent: 10, subscriptionUse: 0, reserve: 2, jobs: 1 },
    },
  ]);
  await raise(engine, context.workspaceId, 1000);
  expect((await budgetRows()).at(-1)).toEqual({
    action: "budget.resumed",
    ownerId: null,
    actor: { type: "scheduler" },
    resourceType: "budget",
    details: { scope: "workspace", period: "month", why: "raise", jobs: 1 },
  });
});

test("Stem's Job held at the budget is told as any agent's, under its Job", async () => {
  const model = fakeModel(paid, paid, say("Done."));
  const { context, engine, agent } = await setup(model, 5);
  const trigger = await call(
    router.triggers.create,
    { name: "Start", agentId: agent.id, instructions: "Go", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await engine.db.update(agents).set({ builtIn: "assistant" }).where(eq(agents.id, agent.id));
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  await vi.waitFor(async () => {
    const steps = await engine.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
    expect(steps.some((s) => s.pendingAction?.paused === "budget")).toBe(true);
  });
  expect(
    await engine.db
      .select({
        ownerId: audit.ownerId,
        actor: audit.actor,
        actorAgentId: audit.actorAgentId,
        jobId: audit.jobId,
        details: audit.details,
      })
      .from(audit)
      .where(eq(audit.action, "job.paused")),
  ).toEqual([
    {
      ownerId: context.ownerId,
      actor: { type: "job", runId },
      actorAgentId: agent.id,
      jobId: runId,
      details: expect.objectContaining({ reason: "budget", scope: "workspace" }),
    },
  ]);
});

test("a step on its person's own subscription is never held, nor one with no harness", async () => {
  const model = fakeModel(paid, say("Done."));
  const { engine, workflow } = await setup(model, 5);
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(async () => expect((await noteStep(engine, runId)).pendingAction?.paused).toBe("budget"));
  const step = await noteStep(engine, runId);
  expect(await budgetHolds(engine.db, step.id)).toBe("budget");
  await engine.db
    .update(stepRuns)
    .set({ placement: { kind: "personal", enrollmentId: "enr", actorId: "someone" } })
    .where(eq(stepRuns.id, step.id));
  expect(await budgetHolds(engine.db, step.id)).toBeNull();
  const [trigger] = await engine.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, "n_go")));
  expect(await budgetHolds(engine.db, trigger!.id)).toBeNull();
});

test("a workspace no person set holds $50 a month", async () => {
  const context = await ownerContext();
  expect(await workspaceMonth(context.db, context.workspaceId)).toEqual({
    spendingId: null,
    limitMicros: 50_000_000,
    settledMicros: 0,
    reached: false,
    spent: false,
    need: null,
    periodEnd: null,
  });
});

test("every pause reason reads in both languages", () => {
  for (const lang of ["en", "fr"]) {
    const runs = JSON.parse(readFileSync(new URL(`../../../../apps/web/src/locales/${lang}/runs.json`, import.meta.url), "utf8")) as {
      paused: Record<string, string>;
    };
    // And `runner`: a turn its runner paused as it stopped (`stepView`), no hold.
    expect(
      Object.keys(runs.paused).sort((a, b) => a.localeCompare(b)),
      lang,
    ).toEqual([...Paused.options, "runner"].sort((a, b) => a.localeCompare(b)));
  }
});

test("every check of whether a run may work asks about its step's budget, but settling an idle chat and locking a consult's root", () => {
  // Every engine module, so a part split out of the engine is read as it was; a declaration is no check.
  const dir = new URL("../engine/", import.meta.url);
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("test-support"))
    .sort();
  const calls = files.flatMap((file) =>
    [...readFileSync(new URL(file, dir), "utf8").matchAll(/(?<!function )rootGoing(?:Locked)?\(([^()]*(?:\([^()]*\))?[^()]*)\)/g)].map((m) => ({
      file,
      args: m[1]!.split(",").map((a) => a.trim()),
    })),
  );
  expect(calls.length).toBeGreaterThan(10);
  // Without a step: the two that hold nothing (the organization gate is off for them too), a cloud turn's claim, which asks the
  // budget itself under its step's lock, and the cloud recovery, whose model calls are each checked.
  expect(calls.filter(({ args }) => args.length < 4).map(({ file, args }) => [file, args.join(", ")])).toEqual([
    ["chats.ts", "tx, runId, REFUSES_NONE"],
    ["chats.ts", "tx, step.runId, this.refused"],
    ["consulting.ts", "tx, runId, REFUSES_NONE"],
    ["engine.ts", "this.db, runId, this.refused"],
  ]);
});

const chat = (agentId: string): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_chat", key: "brief", type: "chat", label: "Brief", agentId, prompt: "" } },
  steps: [],
  edges: [],
});

test("a chat message under a reached budget is kept, told held at once, and goes by itself, once, when the budget lets it", async () => {
  const model = fakeModel(paid, say("Hello."), say("Reply."));
  const { context, engine, agent } = await setup(model, 5);
  const workflow = await call(router.workflows.create, { name: "Talk" }, { context });
  await call(router.workflows.update, { id: workflow.id, name: "Talk", def: chat(agent.id) }, { context });
  const runId = await engine.startRun(workflow.id);
  await engine.idle();
  await engine.sendChat(runId, "First.");
  // Its call spent the month: the next one waits.
  await vi.waitFor(async () => expect((await workspaceMonth(engine.db, context.workspaceId)).reached).toBe(true));
  await vi.waitFor(async () => expect((await chatStep(engine, runId)).pendingAction?.paused).toBe("budget"));
  await engine.sendChat(runId, "Second.");
  await engine.idle();
  expect(model.inputs).toHaveLength(1);
  // Its person sees at once that it is held, and why: the step's line as before the message.
  expect(stepView(await chatStep(engine, runId))).toMatchObject({ paused: "budget" });

  await raise(engine, context.workspaceId, 1000);
  await vi.waitFor(() => expect(model.inputs).toHaveLength(3));
  await vi.waitFor(async () => expect((await chatStep(engine, runId)).turnStatus).not.toBe("running"));
  await engine.idle();
  // Sent by itself, once: no later message needed, none lost or repeated.
  expect(model.inputs).toHaveLength(3);
  const said = (n: number) => model.inputs[n]!.items.filter((i) => i.role === "user" && i.text === "Second.").length;
  expect([said(1), said(2)]).toEqual([0, 1]);
});

const chatStep = async (engine: Engine, runId: string) => (await engine.db.select().from(stepRuns).where(eq(stepRuns.runId, runId)))[0]!;

test("a flood of runs stops within the budget plus one call per working session, and every run is held, none failed", async () => {
  const script = Array.from({ length: 60 }, () => paid);
  const model = fakeModel(...script);
  const { engine, workflow, context } = await setup(model, 50);
  const ids = await Promise.all(Array.from({ length: 6 }, () => engine.startRun(workflow.id)));
  await vi.waitFor(
    async () => {
      const steps = await Promise.all(ids.map((id) => noteStep(engine, id)));
      expect(steps.every((s) => s.pendingAction?.paused === "budget")).toBe(true);
    },
    { timeout: 20_000 },
  );
  await engine.idle();
  // $0.50, and at most one $0.10 call more for each of the harness's 5 working sessions.
  const { settledMicros } = await workspaceMonth(engine.db, context.workspaceId);
  expect(settledMicros).toBeGreaterThanOrEqual(500_000);
  expect(settledMicros).toBeLessThanOrEqual(500_000 + 5 * 100_000);
  expect((await engine.db.select({ status: runs.status }).from(runs)).every((r) => r.status === "running")).toBe(true);
});

test("a turn held mid-way stays held across a restart, and goes on in the same turn once released", async () => {
  const model = fakeModel(paid);
  const { engine, workflow, context } = await setup(model, 5);
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(async () => expect((await noteStep(engine, runId)).pendingAction?.paused).toBe("budget"));
  await engine.stop();
  const turnId = (await engine.db.select({ turnId: cloudSessions.turnId }).from(cloudSessions))[0]!.turnId;

  const after = fakeModel(say("Done."));
  const restarted = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: after.client, tools });
  onTestFinished(() => restarted.stop());
  await restarted.recover();
  await restarted.idle();
  expect(after.inputs).toEqual([]);
  expect((await noteStep(restarted, runId)).pendingAction?.paused).toBe("budget");

  await raise(restarted, context.workspaceId, 1000);
  await vi.waitFor(async () => expect((await restarted.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"));
  expect(after.inputs).toHaveLength(1);
  // The same turn, its tool result once: nothing of it was replayed.
  expect(after.inputs[0]!.items.filter((i) => i.role === "tool")).toHaveLength(1);
  expect((await restarted.db.select({ turnId: cloudSessions.turnId }).from(cloudSessions))[0]!.turnId).toBe(turnId);
});

test("a turn claimed once a budget holds its chat gives the slot back and is marked, so its release finds it", async () => {
  const model = fakeModel(say("Hello."), say("Again."));
  const { context, engine, agent } = await setup(model, 1000);
  const workflow = await call(router.workflows.create, { name: "Talk" }, { context });
  await call(router.workflows.update, { id: workflow.id, name: "Talk", def: chat(agent.id) }, { context });
  const runId = await engine.startRun(workflow.id);
  await engine.idle();
  await engine.sendChat(runId, "First.");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  await engine.idle();
  // Its turn ended, as the engine sees it: `idle()` doesn't wait for a cloud turn, which records its call first.
  await vi.waitFor(async () => expect((await chatStep(engine, runId)).turnStatus).not.toBe("running"));
  const step = await chatStep(engine, runId);
  // Another session spends the month meanwhile.
  await engine.db.update(spendingLimits).set({ amountCents: 0 }).where(eq(spendingLimits.id, "lim"));
  await engine.db.update(stepRuns).set({ working: true }).where(eq(stepRuns.id, step.id));
  expect(await engine.claimCloudTurn(step.sessionId!)).toBe(false);
  expect(await chatStep(engine, runId)).toMatchObject({ working: false, pendingAction: { kind: "deliver", paused: "budget" } });
});

test("a message to a chat holding its slot once a budget holds it gives the slot back and is marked, and its reply comes once released", async () => {
  const model = fakeModel(say("Hello."), say("Again."));
  const { context, engine, agent } = await setup(model, 1000);
  const workflow = await call(router.workflows.create, { name: "Talk" }, { context });
  await call(router.workflows.update, { id: workflow.id, name: "Talk", def: chat(agent.id) }, { context });
  const runId = await engine.startRun(workflow.id);
  await engine.idle();
  await engine.sendChat(runId, "First.");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
  await engine.idle();
  await vi.waitFor(async () => expect((await chatStep(engine, runId)).turnStatus).not.toBe("running"));
  const step = await chatStep(engine, runId);
  // Idle, its slot still held for its next message, when another session spends the month.
  await engine.db.update(stepRuns).set({ working: true }).where(eq(stepRuns.id, step.id));
  await engine.db.update(spendingLimits).set({ amountCents: 0 }).where(eq(spendingLimits.id, "lim"));
  await engine.sendChat(runId, "Second.");
  expect(await chatStep(engine, runId)).toMatchObject({ working: false, pendingAction: { kind: "deliver", paused: "budget" } });
  expect(model.inputs).toHaveLength(1);
  await raise(engine, context.workspaceId, 1000);
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  expect(model.inputs[1]!.items).toContainEqual({ role: "user", text: "Second." });
});
