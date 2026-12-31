import type { Transaction } from "@electric-sql/pglite";
import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agents, audit, harnesses, modelPrices, runs, spending, spendingCalls, spendingLimits, spendingReservations, stepRuns } from "../db/schema.ts";
import type { ToolCaller } from "../cloud/runner.ts";
import { fakeModel, say, type Script } from "../cloud/test-model.ts";
import { pgliteClient } from "../db/test-support.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { router } from "../rpc/router.ts";
import { jobStepOf, ownerContext, recordingDb, secondWorkspace } from "../runners/test-support.ts";
import { budgetHolds, workspaceMonth } from "./holds.ts";
import { recordCall } from "./ledger.ts";
import { periodOf } from "./periods.ts";
import { outputCap } from "../cloud/models.ts";
import { keyTagOf } from "../harnesses/cloud.ts";
import { stored } from "../messages/index.ts";
import { decide, type Gate, jobLimitOf, releaseReservationsOf, RESERVATION_TTL_MS } from "./reservations.ts";
import { jobSpending, runMarks } from "./job.ts";
import { myUsage, subscriptionShares, workspaceUsage } from "./usage.ts";

type Context = Awaited<ReturnType<typeof ownerContext>>;

const tools: ToolCaller = {
  specs: async () => [{ key: "tool", label: "Tool", ask: false, spec: { name: "", description: "", inputSchema: { type: "object" } } }],
  call: async () => ({ text: "ok", isError: false }),
};

/** A model call of 100,000 input tokens that asks for one more tool call. */
const paid: Script = () => ({ toolCalls: [{ id: `c_${Math.random()}`, name: "Tool", args: {} }], usage: { input: 100_000, output: 0 } });

/** A workspace with a cloud harness whose model `m` costs `dollars` per million tokens of every kind, and a budget of `cents` a month (none: the default). */
async function workspace(dollars: number, cents?: number, context?: Context) {
  context ??= await ownerContext();
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  const rate = dollars * 1e6;
  await context.db
    .insert(modelPrices)
    .values({ harnessId: harness.id, model: "m", inputMicros: rate, outputMicros: rate, cacheReadMicros: rate, cacheWriteMicros: rate });
  if (cents !== undefined)
    await context.db
      .insert(spendingLimits)
      .values({ id: "lim", workspaceId: context.workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: cents });
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context });
  return { context, harness: { id: harness.id, kind: "openai-compatible" as const }, agent };
}

/** A running run of `agentId` (a Job, or a workflow run's) with a step `step_<id>` on the harness. */
async function step(context: Context, agentId: string, harnessId: string, id: string, run: Partial<typeof runs.$inferInsert> = {}) {
  await context.db
    .insert(runs)
    .values({ id: `run_${id}`, workspaceId: context.workspaceId, ownerId: context.ownerId, source: "agent", version: 1, agentId, status: "running", ...run });
  await context.db.insert(stepRuns).values({ id: `step_${id}`, runId: run.id ?? `run_${id}`, nodeId: id, status: "running", harnessId });
  return `step_${id}`;
}

/** A call whose worst case is `worst` at $1 a million tokens (`workspace(1)`): no input, and `worst` tokens of output at most. */
const costing = (worst: number) => ({ tokens: 0, cap: worst, model: "m", keyTag: "none:workspace" });
const gate = (context: Context, stepId: string, worst: number, connection: string) =>
  context.db.transaction((tx) => decide(tx, stepId, costing(worst), connection));
const reserved = (g: Gate) => (g.kind === "go" ? g.ids : []);
/** A call of `step` billed at `tokens` input tokens, settling `reservation`. */
const bill = (context: Context, harness: { id: string; kind: "openai-compatible" }, stepRunId: string, tokens: number, reservation: string[] | null) =>
  recordCall(context.db, { stepRunId, at: new Date(), harness, model: "m", usage: { input: tokens, output: 0 }, reservation });
const settled = async (context: Context) =>
  (await context.db.select({ micros: spending.settledMicros }).from(spending).where(eq(spending.scope, "workspace")))[0]?.micros;

test("reservations › two calls on two connections can't pass a budget together", async () => {
  const { context, harness, agent } = await workspace(1, 10);
  const a = await step(context, agent.id, harness.id, "a");
  const b = await step(context, agent.id, harness.id, "b");
  // $0.10: room for one worst case of $0.06, not two.
  const gates = await Promise.all([gate(context, a, 60_000, "cloud_1"), gate(context, b, 60_000, "cloud_2")]);
  expect(gates.map((g) => g.kind).sort()).toEqual(["go", "wait"]);
  expect(await context.db.select({ micros: spendingReservations.micros }).from(spendingReservations)).toEqual([{ micros: 60_000 }]);
});

test("reservations › a call that bills past its reservation passes the limit by that difference only", async () => {
  const { context, harness, agent } = await workspace(1, 10);
  const a = await step(context, agent.id, harness.id, "a");
  const b = await step(context, agent.id, harness.id, "b");
  const first = reserved(await gate(context, a, 50_000, "cloud_1"));
  const second = reserved(await gate(context, b, 50_000, "cloud_1"));
  expect([first.length, second.length]).toEqual([1, 1]);
  // The first bills $0.02 past what it reserved; the second what it reserved.
  await bill(context, harness, a, 70_000, first);
  await bill(context, harness, b, 50_000, second);
  expect(await settled(context)).toBe(120_000);
  expect(await context.db.select().from(spendingReservations)).toEqual([]);
  expect(await gate(context, a, 1, "cloud_1")).toEqual({
    kind: "held",
    hold: "budget",
    need: 1,
    by: { scope: "workspace", budget: { cents: 10, period: "month" } },
  });
});

test("reservations › a call blocked only by other calls' reservations runs once they settle, after a settle on another connection too", async () => {
  const { context, harness, agent } = await workspace(1, 3);
  const model = fakeModel(say("Done."));
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: model.client, tools });
  onTestFinished(() => engine.stop());
  // Another replica's call holds $0.02 of the $0.03: this one's worst case, its 16,000-token cap and its input, doesn't fit beside it.
  const other = reserved(await gate(context, await step(context, agent.id, harness.id, "other"), 20_000, "cloud_other"));
  const trigger = await call(
    router.triggers.create,
    { name: "Start", agentId: agent.id, instructions: "Go", config: { kind: "manual", placement: "button" } },
    { context: { ...context, engine } },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: { ...context, engine } });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect(model.inputs).toHaveLength(0);
  const waiting = await jobStepOf(context.db, runId);
  expect(waiting.pendingAction?.paused).toBeUndefined();
  // Repointed meanwhile: the call that waited goes to where the harness now points.
  await context.db.update(harnesses).set({ baseUrl: "https://moved.test/v1" }).where(eq(harnesses.id, harness.id));
  // Settled there, which wakes nothing here: the waiting call asks again on its timer.
  await bill(context, harness, "step_other", 1_000, other);
  await vi.waitFor(async () => expect((await context.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"), {
    timeout: 5_000,
  });
  expect(await context.db.select().from(spendingReservations)).toEqual([]);
  expect(model.harnesses.map((h) => h.baseUrl)).toEqual(["https://moved.test/v1"]);
});

test("reservations › a step held for its own next call holds only itself, after a reset too", async () => {
  const { context, harness, agent } = await workspace(1, 10);
  const big = await step(context, agent.id, harness.id, "big");
  const small = await step(context, agent.id, harness.id, "small");
  // A call that could cost $0.20, more than the whole $0.10: held, and still held in a new month.
  expect(await gate(context, big, 200_000, "cloud_1")).toMatchObject({ kind: "held", hold: "budget", need: 200_000, by: { scope: "workspace" } });
  await context.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "deliver", paused: "budget", need: 200_000 } })
    .where(eq(stepRuns.id, big));
  expect(await budgetHolds(context.db, big)).toBe("budget");
  expect(await budgetHolds(context.db, small)).toBeNull();
  expect((await gate(context, small, 10_000, "cloud_1")).kind).toBe("go");
  // Told as reached: what it settled leaves no room for the call it holds.
  expect(await workspaceMonth(context.db, context.workspaceId)).toMatchObject({ reached: true, need: 200_000 });
});

test(
  "reservations › the gate reads a Job's limits at one moment: its trigger deleted after any of its statements, the call is held at the limit the Job kept",
  { tags: ["pglite-only"] },
  async () => {
    const { context, harness, agent } = await workspace(1);
    const trigger = await call(
      router.triggers.create,
      { name: "Mail", agentId: agent.id, instructions: "Go", config: { kind: "manual", placement: "button" } },
      { context },
    );
    // The trigger's limit per Job, $1, under the workspace's $5: a call that could cost $2 is held at it.
    const limit = {
      id: "lim_trigger",
      workspaceId: context.workspaceId,
      kind: "jobLimit" as const,
      scope: "trigger" as const,
      triggerId: trigger.id,
      amountCents: 100,
    };
    const job = await step(context, agent.id, harness.id, "job", { jobTriggerId: trigger.id, jobTriggerName: "Mail" });
    // What deleting the trigger commits at once (`keepTriggerLimits`): its limit per Job written onto its Job, its own row gone.
    const deletion = [`update runs set job_limit_cents = 100 where id = 'run_job'`, `delete from spending_limits where id = 'lim_trigger'`];
    // Each statement of the gate's transaction sees what committed before it: the deletion lands after its `at`-th.
    const client = pgliteClient(context.db);
    const transaction = client.transaction.bind(client);
    let at = 1;
    for (; ; at++) {
      await context.db.update(runs).set({ jobLimitCents: null }).where(eq(runs.id, "run_job"));
      await context.db.insert(spendingLimits).values(limit).onConflictDoNothing();
      let sent = 0;
      let landed = false;
      const spy = vi.spyOn(client, "transaction").mockImplementation(((work: (tx: Transaction) => Promise<unknown>) =>
        transaction(async (tx) => {
          const query = tx.query.bind(tx);
          tx.query = (async (...args: Parameters<Transaction["query"]>) => {
            const result = await query(...args);
            if (++sent === at) {
              landed = true;
              for (const write of deletion) await query(write);
            }
            return result;
          }) as Transaction["query"];
          return work(tx);
        })) as never);
      const decided = await gate(context, job, 2_000_000, "cloud_1");
      spy.mockRestore();
      if (!landed) break;
      expect(decided, `deleted after statement ${at}`).toMatchObject({ kind: "held", hold: "jobLimit" });
    }
    // The deletion landed after at least one statement: the hook reached the gate's transaction.
    expect(at).toBeGreaterThan(1);
  },
);

test("reservations › a dead call's reservation is released by the tick", async () => {
  const { context, harness, agent } = await workspace(1, 10);
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { tools });
  onTestFinished(() => engine.stop());
  const a = await step(context, agent.id, harness.id, "a");
  await gate(context, a, 60_000, "cloud_dead");
  const fresh = reserved(await gate(context, a, 10_000, "cloud_live"));
  await context.db
    .update(spendingReservations)
    .set({ createdAt: new Date(Date.now() - RESERVATION_TTL_MS - 60_000) })
    .where(eq(spendingReservations.connection, "cloud_dead"));
  await new Scheduler(context.db, engine).tick();
  expect(await context.db.select({ id: spendingReservations.id }).from(spendingReservations)).toEqual(fresh.map((id) => ({ id })));
});

test("reservations › a gone process's reservations are released by its connection, in every workspace; another process's stay", async () => {
  const context = await ownerContext();
  await secondWorkspace(context, "ws_b");
  await context.db.insert(spending).values([
    { id: "sp_a", workspaceId: context.workspaceId, scope: "workspace" },
    { id: "sp_b", workspaceId: "ws_b", scope: "workspace" },
  ]);
  const held = (id: string, workspaceId: string, spendingId: string, connection: string) => ({
    id,
    workspaceId,
    spendingId,
    stepRunId: `step_${id}`,
    connection,
    micros: 1_000,
  });
  await context.db
    .insert(spendingReservations)
    .values([
      held("x_a", context.workspaceId, "sp_a", "process-x"),
      held("x_b", "ws_b", "sp_b", "process-x"),
      held("y_a", context.workspaceId, "sp_a", "process-y"),
    ]);
  expect(await releaseReservationsOf(context.db, "process-x")).toBe(2);
  expect(await context.db.select({ id: spendingReservations.id }).from(spendingReservations)).toEqual([{ id: "y_a" }]);
});

test("reservations › an embedder names the connection its cloud calls reserve on", async () => {
  const { context, agent } = await workspace(1, 10);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const model = fakeModel(async () => {
    await held;
    return { text: "Done." };
  });
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: model.client, tools, connection: "process-lease_1" });
  onTestFinished(async () => {
    release();
    await engine.stop();
  });
  const trigger = await call(
    router.triggers.create,
    { name: "Start", agentId: agent.id, instructions: "Go", config: { kind: "manual", placement: "button" } },
    { context: { ...context, engine } },
  );
  await call(router.jobs.start, { triggerId: trigger.id }, { context: { ...context, engine } });
  await vi.waitFor(() => expect(model.inputs).toHaveLength(1), { timeout: 5_000 });
  expect(await context.db.select({ connection: spendingReservations.connection }).from(spendingReservations)).toEqual([{ connection: "process-lease_1" }]);
});

test("reservations › the gate locks its spending row after its run's and step's, and gives back the slot before it", { tags: ["pglite-only"] }, async () => {
  const owner = await ownerContext();
  const { db, statements } = await recordingDb(owner.db);
  const context = { ...owner, db };
  const { harness, agent } = await workspace(1, 10, context);
  const engine = createEngine(db, context.hub, context.secrets, context.dataEvents, { tools });
  onTestFinished(() => engine.stop());
  await step(context, agent.id, harness.id, "a");
  await db.update(stepRuns).set({ sessionId: "cloud_session", runnerId: "cloud", working: true }).where(eq(stepRuns.id, "step_a"));
  // Two calls: one that fits, one that the budget holds.
  for (const worst of [10_000, 200_000]) {
    statements.length = 0;
    await engine.reserveCall("cloud_session", costing(worst), "cloud_1");
    // A held call's budget is told reached once its transaction commits, in a transaction of its own.
    await engine.idle();
    const locks = statements.flatMap((q) => {
      const table =
        /^(?:update|insert into|delete from) "(\w+)"/.exec(q)?.[1] ?? /^select .* from "(\w+)".* for (?:update|share|no key update|key share)/s.exec(q)?.[1];
      return table ? [table] : [];
    });
    // A held call is decided again in a transaction of its own, which begins with its run's lock.
    const locked = locks.slice(
      Math.max(
        0,
        locks.findIndex((t) => t === "roots" || t === "runs"),
      ),
    );
    const firstSpending = locked.indexOf("spending");
    expect(firstSpending, String(worst)).toBeGreaterThan(-1);
    expect(
      locked.slice(firstSpending).filter((t) => ["runs", "roots", "step_runs"].includes(t) || t.startsWith("harness")),
      String(worst),
    ).toEqual([]);
  }
});

/** A Job of the agent, started from a button trigger, on an engine with `model`. */
async function startJob(context: Context, agentId: string, model: ReturnType<typeof fakeModel>) {
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: model.client, tools });
  onTestFinished(() => engine.stop());
  const withEngine = { ...context, engine };
  const trigger = await call(
    router.triggers.create,
    { name: "Start", agentId, instructions: "Go", config: { kind: "manual", placement: "button" } },
    { context: withEngine },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: withEngine });
  return { engine, runId, context: withEngine };
}

test("job limit › a Job pauses before a call that could pass $5, and a reset doesn't release it; raising the default lets it go on", async () => {
  // $10 per million tokens: each call costs $1, and the next one's worst case is its 16,000-token cap, $0.16, and its input.
  const { context, agent } = await workspace(10);
  const model = fakeModel(paid, paid, paid, paid, paid, paid, say("Done."));
  const { engine, runId, context: withEngine } = await startJob(context, agent.id, model);
  await vi.waitFor(async () => expect((await jobStepOf(engine.db, runId)).pendingAction?.paused).toBe("jobLimit"));
  await engine.idle();
  expect(model.inputs).toHaveLength(5);
  expect((await jobStepOf(engine.db, runId)).working).toBe(false);
  const rows = await engine.db
    .select({ action: audit.action, details: audit.details })
    .from(audit)
    .where(and(eq(audit.jobId, runId)));
  expect(rows.filter((r) => r.action === "job.paused" || r.action === "budget.jobLimitReached")).toEqual([
    { action: "job.paused", details: { reason: "jobLimit", scope: "job", limit: 500, spent: 500 } },
    { action: "budget.jobLimitReached", details: { scope: "job", limit: 500, spent: 500, reserve: 17 } },
  ]);

  // A new month: the workspace's budget resets, the Job's limit doesn't.
  await engine.db.update(spending).set({ periodStart: new Date("2020-01-01T00:00:00Z"), periodEnd: new Date("2020-02-01T00:00:00Z") });
  expect(await engine.releaseBudgets()).toBe(0);
  expect((await jobStepOf(engine.db, runId)).pendingAction?.paused).toBe("jobLimit");

  await call(router.spending.setJobLimit, { scope: "workspace", cents: 1000 }, { context: withEngine });
  await vi.waitFor(async () => expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"));
  expect(model.inputs).toHaveLength(7);
});

test("job limit › a Job held for a model with no price goes on once a manager prices it", async () => {
  const context = await ownerContext();
  // No price: counted at the dearest list rates, so a 30,000-token cap alone could pass $5.
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "", maxTokens: 30_000 } as never,
    { context },
  );
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context });
  const model = fakeModel(say("Done."));
  const { engine, runId, context: withEngine } = await startJob(context, agent.id, model);
  await vi.waitFor(async () => expect((await jobStepOf(engine.db, runId)).pendingAction?.paused).toBe("jobLimit"));
  expect(model.inputs).toHaveLength(0);
  await call(
    router.spending.setPrice,
    { harnessId: harness.id, model: "m", price: { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 } },
    { context: withEngine },
  );
  await vi.waitFor(async () => expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"));
  expect(model.inputs).toHaveLength(1);
});

test("job limit › a chat and a step on a person's own subscription have no limit per Job; Stem's Job has one, as any agent's", async () => {
  const { context, harness, agent } = await workspace(1);
  const stem = await call(router.agents.create, { name: "Stem", harnessId: harness.id, systemPrompt: "" }, { context });
  await context.db.update(agents).set({ builtIn: "assistant" }).where(eq(agents.id, stem.id));
  const job = await step(context, agent.id, harness.id, "job");
  const chat = await step(context, agent.id, harness.id, "chat");
  await context.db
    .update(stepRuns)
    .set({ start: { prompt: "", interactive: true } as never })
    .where(eq(stepRuns.id, chat));
  const stemJob = await step(context, stem.id, harness.id, "stem");
  const personal = await step(context, agent.id, harness.id, "personal");
  await context.db
    .update(stepRuns)
    .set({ placement: { kind: "personal" } as never })
    .where(eq(stepRuns.id, personal));
  for (const limited of [job, stemJob]) expect(await jobLimitOf(context.db, limited)).toEqual({ limitMicros: 5_000_000, spentMicros: 0 });
  for (const free of [chat, personal]) expect(await jobLimitOf(context.db, free), free).toBeNull();
});

test("private harness › its owner's money: no budget holds or moves it, its limit per Job stops it hard at what the key spent, and it shows in Your usage", async () => {
  // A $0.10 monthly budget, and the owner's own model key at $1 a million tokens.
  const { context, harness, agent } = await workspace(1, 10);
  await context.db.update(harnesses).set({ access: "private", ownerId: context.ownerId, apiKeySealed: "sealed-own" }).where(eq(harnesses.id, harness.id));
  await call(router.spending.setJobLimit, { scope: "agent", agentId: agent.id, cents: 20 }, { context });
  const own = await step(context, agent.id, harness.id, "own");
  const [{ sealed }] = (await context.db.select({ sealed: harnesses.apiKeySealed }).from(harnesses).where(eq(harnesses.id, harness.id))) as [
    { sealed: string | null },
  ];
  const keyed = (keyTag: string, worst: number) => context.db.transaction((tx) => decide(tx, own, { ...costing(worst), keyTag }, "cloud_1"));
  // Made ready with another key than the harness holds now: it waits, to be made again with the harness read again.
  expect(await keyed("another", 150_000)).toEqual({ kind: "wait" });
  // Saved before tags named who pays (none, its key's hash alone, or no key): unknown, so it neither spends nor is refused;
  // it waits the same, and the call made again carries the tag the harness has now (below), so it never waits for ever.
  const hashOnly = keyTagOf({ apiKeySealed: sealed, type: "cloud", access: "private" }).split(":")[0];
  const untagged = context.db.transaction((tx) => decide(tx, own, { tokens: 0, cap: 150_000, model: "m" }, "cloud_1"));
  for (const old of [await keyed(hashOnly!, 150_000), await keyed("none", 150_000), await untagged]) expect(old).toEqual({ kind: "wait" });
  expect(await context.db.select().from(spendingReservations)).toEqual([]);
  // With the key it holds: a worst case past the whole budget goes, and costs the workspace nothing.
  const first = await keyed(keyTagOf({ apiKeySealed: sealed, type: "cloud", access: "private" }), 150_000);
  expect(first).toMatchObject({ kind: "go", ownKey: { userId: context.ownerId } });
  // Recorded as the gate decided: made a Workspace harness while the call ran, it is still its owner's.
  await context.db.update(harnesses).set({ access: "workspace" }).where(eq(harnesses.id, harness.id));
  await recordCall(context.db, {
    stepRunId: own,
    at: new Date(),
    harness,
    model: "m",
    usage: { input: 150_000, output: 0 },
    reservation: reserved(first),
    ...(first.kind === "go" && first.ownKey ? { ownKey: first.ownKey } : {}),
  });
  await context.db.update(harnesses).set({ access: "private" }).where(eq(harnesses.id, harness.id));
  // Nothing settled on the workspace's month, the agent's or the trigger's.
  expect(await context.db.select({ scope: spending.scope }).from(spending)).toEqual([]);
  expect(
    await context.db
      .select({
        cost: spendingCalls.costMicros,
        value: spendingCalls.valueMicros,
        personal: spendingCalls.personal,
        userId: spendingCalls.userId,
        enrollmentId: spendingCalls.enrollmentId,
      })
      .from(spendingCalls),
  ).toEqual([{ cost: 0, value: 150_000, personal: true, userId: context.ownerId, enrollmentId: null }]);
  expect(await budgetHolds(context.db, own)).toBeNull();
  // The limit per Job set on their agent is a hard stop on what the key spent: $0.15 of $0.20 leaves no room for $0.06, and the
  // call is refused, its step to end; never held, nor told to the workspace's limits as a Job waiting at one.
  expect(await jobLimitOf(context.db, own)).toBeNull();
  expect(await keyed(keyTagOf({ apiKeySealed: sealed, type: "cloud", access: "private" }), 60_000)).toEqual({
    kind: "refused",
    message: stored("cloud.fail.ownKeyJobLimit"),
  });
  expect(await keyed(keyTagOf({ apiKeySealed: sealed, type: "cloud", access: "private" }), 40_000)).toMatchObject({ kind: "go" });
  const today = new Date().toISOString().slice(0, 10);
  const mine = await myUsage(context.db, context, context.ownerId, { from: today, to: today }, new Date());
  expect(mine.keys).toEqual([{ harnessId: harness.id, name: "API", provider: "unknown", live: true }]);
  expect(mine.rows).toMatchObject([{ enrollmentId: null, harnessId: harness.id, model: "m", valueMicros: 150_000 }]);
  // Its owner's money on the Job's page: theirs to see, never another reader's of the Job.
  const page = (id: string) => jobSpending(context.db, context.workspaceId, "run_own", { id, readable: undefined, open: sql`true` });
  expect((await page(context.ownerId))?.spend).toEqual({ estimatedMicros: 150_000, subscriptionMicros: 0 });
  expect((await page("someone_else"))?.spend).toEqual({ estimatedMicros: 0, subscriptionMicros: 0 });
  // Nor to a Job of theirs, which reads as them: their money is read in their own session.
  const asJob = await jobSpending(context.db, context.workspaceId, "run_own", { id: context.ownerId, asJob: true, readable: undefined, open: sql`true` });
  expect(asJob?.spend).toEqual({ estimatedMicros: 0, subscriptionMicros: 0 });
  // Not the workspace's spend in the Jobs lists, nor a subscription's or the workspace's use: no share, no usage row.
  expect((await runMarks(context.db, ["run_own"])).get("run_own")?.spend).toEqual({ estimatedMicros: 0, subscriptionMicros: 0 });
  expect((await workspaceUsage(context.db, context.workspaceId, { everyone: true, hidden: sql`false` }, { from: today, to: today }, new Date())).rows).toEqual(
    [],
  );
  expect((await subscriptionShares(context.db, context, { userId: context.ownerId, everyone: true }, { from: today, to: today }, new Date())).total.calls).toBe(
    0,
  );
});

test("job limit › in a workflow run, each agent step has its own limit, and the second starts at $0", async () => {
  const { context, harness, agent } = await workspace(1);
  const first = await step(context, agent.id, harness.id, "first", { source: "workflow", agentId: null });
  await context.db.insert(stepRuns).values({ id: "step_second", runId: "run_first", nodeId: "second", status: "running", harnessId: harness.id });
  await bill(context, harness, first, 5_000_000, null);
  expect(await jobLimitOf(context.db, first)).toEqual({ limitMicros: 5_000_000, spentMicros: 5_000_000 });
  expect(await jobLimitOf(context.db, "step_second")).toEqual({ limitMicros: 5_000_000, spentMicros: 0 });
  expect(await gate(context, first, 1, "cloud_1")).toEqual({ kind: "held", hold: "jobLimit", need: 1 });
  expect((await gate(context, "step_second", 1, "cloud_1")).kind).toBe("go");
});

test("budget › a top-up says whether what it held still waits, as the release left it", async () => {
  // $10 per million tokens: each call costs $1; a $3 budget holds the Job before its fourth.
  const { context, agent } = await workspace(10, 300);
  await call(router.spending.setJobLimit, { scope: "workspace", cents: 10_000 }, { context });
  const model = fakeModel(paid, paid, paid, paid, paid, paid, say("Done."));
  const { engine, runId, context: withEngine } = await startJob(context, agent.id, model);
  await vi.waitFor(async () => expect((await jobStepOf(engine.db, runId)).pendingAction?.paused).toBe("budget"));
  await engine.idle();
  // As its chat's form shows the budget: $3 this month.
  const seen = { period: "month" as const, cents: 300, end: (await periodOf(context.db, "month", "UTC", new Date())).end };
  // $0.10 more can't hold its next call (its worst case is its 16,000-token cap, $0.16, and its input): it still waits.
  expect(await call(router.spending.topUp, { subject: { scope: "workspace" }, cents: 10, seen }, { context: withEngine })).toEqual({ stillWaits: true });
  expect((await jobStepOf(engine.db, runId)).pendingAction?.paused).toBe("budget");
  // $20 more lets it go on.
  expect(await call(router.spending.topUp, { subject: { scope: "workspace" }, cents: 2000, seen }, { context: withEngine })).toEqual({ stillWaits: false });
  await vi.waitFor(async () => expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"));
});

test("gate › a price raised before a call's gate is the one it reserves at, and the price it was admitted at is what it costs", async () => {
  const { context, harness, agent } = await workspace(1, 10);
  const a = await step(context, agent.id, harness.id, "a");
  // Raised to $3 a million while the call waited for its gate: its worst case is priced at the gate, at $3.
  const raise = (dollars: number) =>
    context.db
      .update(modelPrices)
      .set({ inputMicros: dollars * 1e6, outputMicros: dollars * 1e6, cacheReadMicros: dollars * 1e6, cacheWriteMicros: dollars * 1e6 })
      .where(eq(modelPrices.harnessId, harness.id));
  await raise(3);
  const admitted = await gate(context, a, 10_000, "cloud_1");
  expect(admitted).toMatchObject({ kind: "go", price: { rates: { output: 3e6 } } });
  expect(await context.db.select({ micros: spendingReservations.micros }).from(spendingReservations)).toEqual([{ micros: 30_000 }]);
  // Raised again while it runs: it costs what its gate's price makes it, $3 a million.
  await raise(9);
  if (admitted.kind !== "go") throw new Error("not admitted");
  await recordCall(context.db, {
    stepRunId: a,
    at: admitted.at,
    harness,
    model: "m",
    usage: { input: 0, output: 10_000 },
    reservation: admitted.ids,
    ...(admitted.price ? { price: admitted.price } : {}),
  });
  expect(await settled(context)).toBe(30_000);
});

test("gate › a call admitted in a period's last instant counts in that period, whenever it settles", async () => {
  const { context, harness, agent } = await workspace(1, 10);
  const a = await step(context, agent.id, harness.id, "a");
  const month = await periodOf(context.db, "month", "UTC", new Date());
  const last = new Date(month.end.getTime() - 1);
  const admitted = await context.db.transaction((tx) => decide(tx, a, costing(10_000), "cloud_1", last));
  if (admitted.kind !== "go") throw new Error("not admitted");
  expect(admitted.at).toEqual(last);
  // Settled after the period ended: still this period's, where its reservation was.
  await recordCall(context.db, { stepRunId: a, at: admitted.at, harness, model: "m", usage: { input: 0, output: 10_000 }, reservation: admitted.ids });
  expect(
    await context.db
      .select({ start: spending.periodStart, micros: spending.settledMicros })
      .from(spending)
      .where(and(eq(spending.scope, "workspace"), eq(spending.settledMicros, 10_000))),
  ).toEqual([{ start: month.start, micros: 10_000 }]);
});

test("gate › an agent's $5 daily budget with $0.13 spent lets the next gpt-6.2-astra call go at its default cap", async () => {
  const context = await ownerContext();
  const created = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "gpt-6.2-astra", systemPrompt: "" } as never,
    { context },
  );
  const harness = { id: created.id, kind: "openai-compatible" as const };
  const agent = await call(router.agents.create, { name: "Stem", harnessId: harness.id, systemPrompt: "" }, { context });
  await context.db
    .insert(spendingLimits)
    .values({ id: "lim", workspaceId: context.workspaceId, kind: "budget", scope: "agent", agentId: agent.id, period: "day", amountCents: 500 });
  const a = await step(context, agent.id, harness.id, "a");
  // 16,250 input tokens at $8 a million: $0.13 settled.
  await recordCall(context.db, { stepRunId: a, at: new Date(), harness, model: "gpt-6.2-astra", usage: { input: 16_250, output: 0 }, reservation: null });
  // A prompt estimated at 30,000 tokens, sent with the cap every such call carries: it fits $4.87 left.
  const next = { tokens: 30_000, cap: outputCap({ kind: harness.kind, model: "gpt-6.2-astra" }), model: "gpt-6.2-astra", keyTag: "none:workspace" };
  expect((await context.db.transaction((tx) => decide(tx, a, next, "cloud_1"))).kind).toBe("go");
});
