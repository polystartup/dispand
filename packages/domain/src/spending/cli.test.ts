import type { HarnessEvent } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, chatQueue, messages, modelPrices, runs, spending, spendingCalls, spendingLimits, stepRuns } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { costOf, listPrice } from "./prices.ts";
import { decide } from "./reservations.ts";

type Context = Awaited<ReturnType<typeof ownerContext>>;
type Counts = { input?: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number; output?: number };

/** A usage report of one model's counts since the session's last report, summing `calls` when given. */
const usage = (model: string, counts: Counts, extra: { login?: "key" | "plan"; estimated?: true; calls?: number } = {}): HarnessEvent => ({
  type: "usage",
  login: extra.login ?? "key",
  ...(extra.estimated ? { estimated: true } : {}),
  models: [{ model, input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, ...counts, ...(extra.calls ? { calls: extra.calls } : {}) }],
});

const SONNET = "claude-sonnet-5-5";
/** Claude Sonnet 5.5's list price is $10 a million output tokens: these cost $1 (below the $5 limit per Job), and $10. */
const ONE_DOLLAR = { output: 100_000 };
const TEN_DOLLARS = { output: 1_000_000 };

/** A workspace with a runner's CLI harness and an agent on it, and a monthly budget of `cents` when given. */
async function workspace(kind: "claude-code" | "codex", cents?: number, context?: Context) {
  context ??= await ownerContext();
  const { runnerId } = await runnerWithClis(context, `Runner ${kind}`);
  const harness = await call(router.harnesses.create, { name: kind, runnerId, kind, permissionMode: "default" }, { context });
  if (cents !== undefined)
    await context.db
      .insert(spendingLimits)
      .values({ id: `lim_${kind}`, workspaceId: context.workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: cents });
  const agent = await call(router.agents.create, { name: `Writer ${kind}`, harnessId: harness.id, systemPrompt: "" }, { context });
  const fake = new FakeAdapter(["holdSession"]);
  const engine = new Engine(context.db, fake, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  return { context, runnerId, harnessId: harness.id, agentId: agent.id, fake, engine };
}

/** A Job of the workspace's agent (a chat with `placement: "chat"`), started on its runner, with its session reported. */
async function job(w: Awaited<ReturnType<typeof workspace>>, placement: "button" | "chat" = "button") {
  const { context, engine, runnerId } = w;
  const trigger = await call(
    router.triggers.create,
    { agentId: w.agentId, name: `Go ${Math.random()}`, instructions: "Work.", config: { kind: "manual", placement } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const step = async () =>
    (
      await context.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))
    )[0]!;
  await vi.waitFor(async () => expect((await step()).startDeliveredAt).toBeTruthy());
  const { id: stepId, sessionId } = await step();
  let seq = 0;
  const emit = (event: HarnessEvent, at = ++seq) => engine.onHarnessEvent(sessionId!, event, { runnerId, seq: at });
  await emit({ type: "cli-session", cliSessionId: `cli_${stepId}` });
  await emit({ type: "turn-start", turnId: "first", interruptible: false });
  return { runId, stepId, sessionId: sessionId!, step, emit, last: () => seq };
}

const ledger = (context: Context) => context.db.select().from(spendingCalls);
/** What the workspace's month settled (each call also counts toward its agent's and its trigger's rows). */
const settled = async (context: Context) =>
  (await context.db.select({ micros: spending.settledMicros }).from(spending).where(eq(spending.scope, "workspace")))[0]?.micros ?? 0;

test("cli › a Claude Code session past its budget is held at the next report, ended once its cut turn has, and goes on in a new turn when the hold ends", async () => {
  const w = await workspace("claude-code", 100);
  const j = await job(w);
  await j.emit(usage(SONNET, { input: 100_000 }));
  expect(w.fake.holds).toEqual([]);
  // $1.20 settled of $1: held at this report, told once, its session not stopped yet: its cut turn is under way.
  await j.emit(usage(SONNET, ONE_DOLLAR));
  expect(await settled(w.context)).toBe(1_200_000);
  expect(w.fake.holds).toEqual([[j.sessionId, "budget"]]);
  expect(await j.step()).toMatchObject({
    status: "running",
    working: false,
    pendingAction: { kind: "resume", paused: "budget" },
    resumeAfterSession: { sessionId: j.sessionId, ended: false },
  });
  expect(w.fake.stops).toEqual([]);
  // The cut call comes with the turn's end: recorded, and the hold told again.
  await j.emit(usage(SONNET, { output: 172 }));
  expect(w.fake.holds).toHaveLength(2);
  expect(await ledger(w.context)).toHaveLength(3);
  // The held turn's end fails nothing: its session is ended then, and a later held end (a turn the CLI started by itself) ends it again.
  await j.emit({ type: "turn-end", turnId: "first", held: true });
  await vi.waitFor(() => expect(w.fake.stops).toEqual([j.sessionId]));
  await j.emit({ type: "turn-end", held: true });
  await vi.waitFor(() => expect(w.fake.stops).toEqual([j.sessionId, j.sessionId]));
  await j.emit({ type: "session-ended" });
  await w.engine.idle();
  expect(await j.step()).toMatchObject({ status: "running", resumeAfterSession: { sessionId: j.sessionId, ended: true }, pendingAction: { paused: "budget" } });
  expect(w.fake.starts).toHaveLength(1);
  // Raised: its transcript resumes in a new turn.
  await w.context.db.update(spendingLimits).set({ amountCents: 5000 }).where(eq(spendingLimits.id, "lim_claude-code"));
  await w.engine.releaseBudgets(w.context.workspaceId, "raise");
  await vi.waitFor(() => expect(w.fake.starts).toHaveLength(2));
  expect(w.fake.starts[1]!.start).toMatchObject({ sessionId: j.sessionId, resumeCliSessionId: `cli_${j.stepId}` });
  await vi.waitFor(async () => expect(await j.step()).toMatchObject({ pendingAction: null, resumeAfterSession: null }));
  expect((await w.context.db.select().from(runs).where(eq(runs.id, j.runId)))[0]).toMatchObject({ status: "running", error: null });
});

test("cli › a held session that ends once its budget has room again resumes in a new turn, its mark gone, with no release", async () => {
  const w = await workspace("claude-code", 100);
  const j = await job(w);
  await j.emit(usage(SONNET, { input: 100_000 }));
  await j.emit(usage(SONNET, ONE_DOLLAR));
  expect(await j.step()).toMatchObject({ pendingAction: { kind: "resume", paused: "budget" } });
  // Raised while its cut turn ends, before any release pass: its end resumes it.
  await w.context.db.update(spendingLimits).set({ amountCents: 5000 }).where(eq(spendingLimits.id, "lim_claude-code"));
  await j.emit({ type: "turn-end", turnId: "first", held: true });
  await vi.waitFor(() => expect(w.fake.stops).toEqual([j.sessionId]));
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(w.fake.starts).toHaveLength(2));
  await vi.waitFor(async () => expect(await j.step()).toMatchObject({ pendingAction: null, resumeAfterSession: null }));
});

test("cli › a held session's end that a runner reports as an error fails nothing", async () => {
  const w = await workspace("claude-code", 100);
  const j = await job(w);
  await j.emit(usage(SONNET, ONE_DOLLAR));
  expect(w.fake.holds).toEqual([[j.sessionId, "budget"]]);
  await j.emit({ type: "error", message: "interrupted" });
  expect(await j.step()).toMatchObject({ status: "running", error: null });
});

test("cli › a Codex usage update counts once, even replayed", async () => {
  const w = await workspace("codex", 10_000);
  const j = await job(w);
  const update = usage("gpt-6.2-sol", { input: 1000, cacheRead: 20_000, output: 50 });
  await j.emit(update);
  // The runner resends what wasn't acked: the same event, under the same seq.
  await j.emit(update, j.last());
  expect(await ledger(w.context)).toMatchObject([{ model: "gpt-6.2-sol", inputTokens: 1000, cacheReadTokens: 20_000, outputTokens: 50 }]);
  expect(await settled(w.context)).toBe(
    costOf(listPrice("openai", "gpt-6.2-sol"), { input: 1000, cacheRead: 20_000, cacheWrite: 0, cacheWrite1h: 0, output: 50 }),
  );
});

test("cli › a cloud call's reservation holds no CLI session, what was settled does, and a held one stays held while nothing is left", async () => {
  const w = await workspace("claude-code", 100);
  const a = await job(w);
  const b = await job(w);
  // $0.50 of $1 settled by a CLI session.
  await a.emit(usage(SONNET, { output: 50_000 }));
  // A cloud call of the workspace reserves $0.45 of what is left: at $1 a million tokens, 450,000 of output at most.
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context: w.context },
  );
  await w.context.db
    .insert(modelPrices)
    .values({ harnessId: cloud.id, model: "m", inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 });
  await w.context.db.insert(runs).values({
    id: "run_cloud",
    workspaceId: w.context.workspaceId,
    ownerId: w.context.ownerId,
    source: "agent",
    version: 1,
    agentId: w.agentId,
    status: "running",
  });
  await w.context.db.insert(stepRuns).values({ id: "step_cloud", runId: "run_cloud", nodeId: "cloud", status: "running", harnessId: cloud.id });
  const gate = await w.context.db.transaction((tx) => decide(tx, "step_cloud", { tokens: 0, cap: 450_000, model: "m", keyTag: "none:workspace" }, "cloud_1"));
  expect(gate.kind).toBe("go");
  // $0.10 more leaves $0.40 settled: a CLI session reserves nothing, and isn't held on another call's reservation
  // (a release reads what was settled: held so, it would be released at once, and held again as it resumed).
  await b.emit(usage(SONNET, { output: 10_000 }));
  expect(w.fake.holds).toEqual([]);
  // $0.40 more leaves nothing: held.
  await b.emit(usage(SONNET, { output: 40_000 }));
  expect(w.fake.holds).toEqual([[b.sessionId, "budget"]]);
  // And the first one's next turn is cut as it starts.
  await a.emit({ type: "turn-end", turnId: "first" });
  await a.emit({ type: "turn-start", turnId: "second", interruptible: false });
  expect(w.fake.holds).toEqual([
    [b.sessionId, "budget"],
    [a.sessionId, "budget"],
  ]);
  // Ended, the held session isn't started again while nothing is left, by its own end or a release.
  await b.emit({ type: "turn-end", turnId: "first", held: true });
  await b.emit({ type: "session-ended" });
  await w.engine.releaseBudgets(w.context.workspaceId, "raise");
  await w.engine.idle();
  expect(await b.step()).toMatchObject({ working: false, pendingAction: { paused: "budget" }, resumeAfterSession: { sessionId: b.sessionId, ended: true } });
  expect(w.fake.starts).toHaveLength(2);
});

test("cli › a release before a held session's end lets its step go once, and tells the session to end once", async () => {
  const w = await workspace("claude-code", 100);
  const j = await job(w);
  await j.emit(usage(SONNET, ONE_DOLLAR));
  expect(w.fake.holds).toEqual([[j.sessionId, "budget"]]);
  // Raised, then a scheduler tick, while the session still drains (a subagent's last calls).
  await w.context.db.update(spendingLimits).set({ amountCents: 5000 }).where(eq(spendingLimits.id, "lim_claude-code"));
  await w.engine.releaseBudgets(w.context.workspaceId, "raise");
  await w.engine.releaseBudgets();
  expect(await w.context.db.select().from(audit).where(eq(audit.action, "budget.resumed"))).toHaveLength(1);
  expect(w.fake.stops).toEqual([j.sessionId]);
  const step = await j.step();
  expect(step).toMatchObject({ pendingAction: { kind: "resume" }, resumeAfterSession: { sessionId: j.sessionId, ended: false } });
  expect(step.pendingAction).not.toHaveProperty("paused");
  // A runner reconnecting with it still live is told to end it again, not to hold it.
  await w.engine.reconcile(w.runnerId, [j.sessionId]);
  expect(w.fake.stops).toEqual([j.sessionId, j.sessionId]);
  expect(w.fake.holds).toEqual([[j.sessionId, "budget"]]);
  // Ended (quietly, as a held runner ends one), it resumes in a new turn.
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(w.fake.starts).toHaveLength(2));
  expect(w.fake.starts[1]!.start).toMatchObject({ sessionId: j.sessionId, resumeCliSessionId: `cli_${j.stepId}` });
});

test("cli › a held session that ends without its held turn-end still gives back what it may not have read", async () => {
  const w = await workspace("claude-code", 100);
  const j = await job(w, "chat");
  // A steer on its way when the hold came.
  await w.context.db
    .insert(chatQueue)
    .values({ id: "msg_steer", ownerId: w.context.ownerId, runId: j.runId, stepRunId: j.stepId, state: "steering", text: "Also add a title." });
  await w.context.db.insert(messages).values({
    id: "msg_steer",
    ownerId: w.context.ownerId,
    runId: j.runId,
    stepRunId: j.stepId,
    role: "user",
    text: "Also add a title.",
    deliveredAt: new Date(),
  });
  await j.emit(usage(SONNET, ONE_DOLLAR));
  // Its CLI exits while held: no held turn-end, only its end once a release tells it to end.
  await j.emit({ type: "error", message: "exited" });
  await w.context.db.update(spendingLimits).set({ amountCents: 5000 }).where(eq(spendingLimits.id, "lim_claude-code"));
  await w.engine.releaseBudgets(w.context.workspaceId, "raise");
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(w.fake.starts).toHaveLength(2));
  expect(w.fake.starts[1]!.start.prompt).toContain("Also add a title.");
  // Given back once, with the session's end: acknowledged, so a later hold of the resumed turn doesn't give it back again.
  expect((await w.context.db.select().from(chatQueue).where(eq(chatQueue.id, "msg_steer")))[0]).toMatchObject({
    state: "dispatched",
    ackedAt: expect.any(Date),
  });
});

test("cli › a held session whose CLI died before its held end resumes once a release tells it to end", async () => {
  const w = await workspace("claude-code", 100);
  const j = await job(w);
  await j.emit(usage(SONNET, ONE_DOLLAR));
  // The CLI exits by itself while held: its error fails nothing, and doesn't say that the session is gone, so it is told to end.
  await j.emit({ type: "error", message: "exited" });
  expect(w.fake.stops).toEqual([j.sessionId]);
  await w.context.db.update(spendingLimits).set({ amountCents: 5000 }).where(eq(spendingLimits.id, "lim_claude-code"));
  await w.engine.releaseBudgets(w.context.workspaceId, "raise");
  expect(w.fake.starts).toHaveLength(1);
  // The runner, no longer running it, answers the stop with its end.
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(w.fake.starts).toHaveLength(2));
});

test("cli › a release while a limit still holds a held step leaves it held and its session running", async () => {
  const w = await workspace("claude-code", 100);
  const j = await job(w);
  await j.emit(usage(SONNET, ONE_DOLLAR));
  await w.engine.releaseBudgets();
  expect(w.fake.stops).toEqual([]);
  expect(await j.step()).toMatchObject({ pendingAction: { paused: "budget" }, resumeAfterSession: { ended: false } });
});

test("cli › a step held at the budget whose Job's limit is then spent stays held when the budget is raised", async () => {
  const w = await workspace("claude-code", 100);
  const j = await job(w);
  await j.emit(usage(SONNET, ONE_DOLLAR));
  expect(w.fake.holds).toEqual([[j.sessionId, "budget"]]);
  // The cut turn's calls report $5 more: its Job's $5 limit is spent too.
  await j.emit(usage(SONNET, { output: 500_000 }));
  expect(w.fake.holds.at(-1)).toEqual([j.sessionId, "jobLimit"]);
  expect(await j.step()).toMatchObject({ pendingAction: { paused: "jobLimit" } });
  await w.context.db.update(spendingLimits).set({ amountCents: 10_000 }).where(eq(spendingLimits.id, "lim_claude-code"));
  await w.engine.releaseBudgets(w.context.workspaceId, "raise");
  expect(w.fake.stops).toEqual([]);
  expect(await j.step()).toMatchObject({ pendingAction: { paused: "jobLimit" } });
});

test("cli › a CLI session past its limit per Job is held there", async () => {
  const w = await workspace("claude-code", 10_000);
  const j = await job(w);
  // $10 of the $5 a Job may spend, well under the $100 budget.
  await j.emit(usage(SONNET, TEN_DOLLARS));
  expect(w.fake.holds).toEqual([[j.sessionId, "jobLimit"]]);
  expect(await j.step()).toMatchObject({ pendingAction: { kind: "resume", paused: "jobLimit" } });
  // A raise of the budget doesn't release it.
  await w.engine.releaseBudgets(w.context.workspaceId, "raise");
  expect(await j.step()).toMatchObject({ pendingAction: { paused: "jobLimit" } });
});

test("cli › a report delayed past midnight counts in the period it arrives in", async () => {
  const w = await workspace("claude-code", 10_000);
  const j = await job(w);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-01T00:00:05Z") });
  onTestFinished(() => void vi.useRealTimers());
  // A call made on 31 December, reported once the year has turned: it counts in January (the budget's zone is UTC).
  await j.emit(usage(SONNET, { output: 1000 }));
  const [row] = await w.context.db.select({ start: spending.periodStart }).from(spending);
  expect(row?.start?.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  expect((await ledger(w.context))[0]?.at.toISOString()).toBe("2027-01-01T00:00:05.000Z");
});

test("cli › a step on its person's own subscription costs $0, keeps its tokens and is never held, even with nothing left", async () => {
  const w = await workspace("claude-code", 100);
  const j = await job(w);
  await w.context.db
    .update(stepRuns)
    .set({ placement: { kind: "personal", enrollmentId: "enr_1", actorId: w.context.ownerId } })
    .where(eq(stepRuns.id, j.stepId));
  // Another Job spends the whole budget.
  const spent = await job(w);
  await spent.emit(usage(SONNET, ONE_DOLLAR));
  expect(w.fake.holds).toEqual([[spent.sessionId, "budget"]]);
  // Past the limit per Job too, by its tokens' list price: still nothing to hold.
  await j.emit(usage(SONNET, TEN_DOLLARS, { login: "plan" }));
  await j.emit({ type: "turn-end", turnId: "first" });
  await j.emit({ type: "turn-start", turnId: "second", interruptible: false });
  expect((await ledger(w.context)).filter((c) => c.stepRunId === j.stepId)).toMatchObject([
    // Its person and enrollment, from its placement, and its list-price value beside a cost of 0.
    {
      outputTokens: 1_000_000,
      costMicros: 0,
      valueMicros: 10_000_000,
      personal: true,
      planLogin: true,
      userId: w.context.ownerId,
      enrollmentId: "enr_1",
      provider: "anthropic",
    },
  ]);
  expect(await settled(w.context)).toBe(1_000_000);
  // No budget row of its own moved, not even its trigger's: every row is the other Job's dollar.
  expect((await w.context.db.select({ micros: spending.settledMicros }).from(spending)).every((r) => r.micros === 1_000_000)).toBe(true);
  expect(w.fake.holds).toEqual([[spent.sessionId, "budget"]]);
  expect((await j.step()).pendingAction).toBeNull();
});

test("cli › an enrollment replaced halfway keeps its calls: a report that comes late still names the one that served it", async () => {
  const w = await workspace("codex", 10_000);
  const place = (stepId: string, enrollmentId: string) =>
    w.context.db
      .update(stepRuns)
      .set({ placement: { kind: "personal", enrollmentId, actorId: w.context.ownerId } })
      .where(eq(stepRuns.id, stepId));
  const first = await job(w);
  await place(first.stepId, "enr_old");
  await first.emit(usage("gpt-5.6-terra", ONE_DOLLAR, { login: "plan" }));
  // Replaced: the next Job is placed on the new enrollment, and the first one's late report arrives after.
  const second = await job(w);
  await place(second.stepId, "enr_new");
  await second.emit(usage("gpt-5.6-terra", ONE_DOLLAR, { login: "plan" }));
  await first.emit(usage("gpt-5.6-terra", ONE_DOLLAR, { login: "plan" }));
  // A key's call on the same harness names nobody.
  const keyed = await job(w);
  await keyed.emit(usage("gpt-5.6-terra", ONE_DOLLAR));
  const rows = await ledger(w.context);
  const of = (stepId: string) => rows.filter((r) => r.stepRunId === stepId).map((r) => [r.enrollmentId, r.userId, r.costMicros, r.provider]);
  expect(of(first.stepId)).toEqual([
    ["enr_old", w.context.ownerId, 0, "openai"],
    ["enr_old", w.context.ownerId, 0, "openai"],
  ]);
  expect(of(second.stepId)).toEqual([["enr_new", w.context.ownerId, 0, "openai"]]);
  expect(of(keyed.stepId)).toEqual([[null, null, expect.any(Number), "openai"]]);
  // Every call keeps its value at list prices, whoever paid: the key's is also what it cost.
  const key = rows.find((r) => r.stepRunId === keyed.stepId)!;
  expect(key.valueMicros).toBe(key.costMicros);
  expect(rows.every((r) => r.valueMicros === key.valueMicros)).toBe(true);
});

test("cli › a plan login's calls count at list prices, labelled as subscription use", async () => {
  const w = await workspace("claude-code", 10_000);
  const j = await job(w);
  await j.emit(usage(SONNET, { input: 2, cacheRead: 20_000, cacheWrite: 7000, cacheWrite1h: 7000, output: 146 }, { login: "plan" }));
  const cost = costOf(listPrice("anthropic", SONNET), { input: 2, cacheRead: 20_000, cacheWrite: 7000, cacheWrite1h: 7000, output: 146 });
  expect(await ledger(w.context)).toMatchObject([{ planLogin: true, estimated: false, priceNotSet: false, costMicros: cost, cacheWrite1hTokens: 7000 }]);
  expect(await settled(w.context)).toBe(cost);
});

test("cli › a report that sums several calls is priced per call: at the long-context rates only when its calls average above the threshold (#785)", async () => {
  const w = await workspace("claude-code", 10_000);
  const j = await job(w);
  const haiku = "claude-haiku-5-5";
  // 240,000 prompt tokens: 8 calls of 30,000 (a subagent's), 2 of 120,000, then a protocol-48 runner's report, priced as one call.
  const counts = { input: 0, cacheRead: 240_000, cacheWrite: 0, cacheWrite1h: 0, output: 800 };
  await j.emit(usage(haiku, counts, { calls: 8 }));
  await j.emit(usage(haiku, counts, { calls: 2 }));
  await j.emit(usage(haiku, counts));
  const price = listPrice("anthropic", haiku);
  const [short, long] = [costOf(price, counts, 8), costOf(price, counts)];
  // $0.01 a million cache reads and $0.50 output, against $0.05 and $2.50.
  expect([short, long]).toEqual([2400 + 400, 12_000 + 2000]);
  expect((await ledger(w.context)).map((r) => r.costMicros)).toEqual([short, long, long]);
  expect(await settled(w.context)).toBe(short + 2 * long);
});

test("cli › an unpriced CLI model counts at its provider's dearest rates, flagged; an estimated report keeps its flag", async () => {
  const w = await workspace("claude-code", 10_000);
  const j = await job(w);
  await j.emit(usage("claude-unlisted-1", { input: 1000, output: 100 }));
  await j.emit(usage(SONNET, { input: 500, output: 10 }, { estimated: true }));
  const dearest = listPrice("anthropic", "claude-unlisted-1");
  expect(dearest.notSet).toBe(true);
  expect(await ledger(w.context)).toMatchObject([
    { model: "claude-unlisted-1", priceNotSet: true, costMicros: costOf(dearest, { input: 1000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 100 }) },
    { model: SONNET, estimated: true, priceNotSet: false },
  ]);
});

test("cli › a Codex input the held session never ran goes again in the resume's prompt", async () => {
  const w = await workspace("codex", 100);
  const j = await job(w, "chat");
  const [input] = await w.context.db
    .insert(messages)
    .values({
      id: "msg_waiting",
      ownerId: w.context.ownerId,
      runId: j.runId,
      stepRunId: j.stepId,
      role: "user",
      text: "And then the summary.",
      deliveredAt: new Date(),
    })
    .returning();
  await w.context.db.update(stepRuns).set({ codexInputId: input!.id }).where(eq(stepRuns.id, j.stepId));
  await j.emit(usage("gpt-6.2-sol", { output: 200_000 }));
  expect(w.fake.holds).toEqual([[j.sessionId, "budget"]]);
  await j.emit({ type: "turn-end", turnId: "first", held: true });
  expect((await w.context.db.select().from(messages).where(eq(messages.id, "msg_waiting")))[0]?.deliveredAt).toBeNull();
  await j.emit({ type: "session-ended" });
  await w.context.db.update(spendingLimits).set({ amountCents: 10_000 }).where(eq(spendingLimits.id, "lim_codex"));
  await w.engine.releaseBudgets(w.context.workspaceId, "raise");
  await vi.waitFor(() => expect(w.fake.starts).toHaveLength(2));
  expect(w.fake.starts[1]!.start.prompt).toContain("And then the summary.");
});

test("cli › what a session reports after its outputs completed its step still counts, and holds nothing", async () => {
  const w = await workspace("claude-code", 100);
  const j = await job(w);
  await j.emit({ type: "result", text: "Done." });
  expect((await j.step()).status).toBe("succeeded");
  // The turn's last calls come with its result, after the step completed.
  await j.emit(usage(SONNET, ONE_DOLLAR));
  expect(await ledger(w.context)).toMatchObject([{ outputTokens: 100_000, costMicros: 1_000_000 }]);
  expect(await settled(w.context)).toBe(1_000_000);
  expect(w.fake.holds).toEqual([]);
});

test("cli › reports of two sessions at once are held on the total they make together", async () => {
  const w = await workspace("claude-code", 100);
  const a = await job(w);
  const b = await job(w);
  // $0.60 each: each fits alone, not both.
  await Promise.all([a.emit(usage(SONNET, { output: 60_000 })), b.emit(usage(SONNET, { output: 60_000 }))]);
  expect(await settled(w.context)).toBe(1_200_000);
  // The one that settled last is held at once; the other at its next report or turn, whatever it reports.
  expect(w.fake.holds.length).toBeGreaterThanOrEqual(1);
  await a.emit(usage(SONNET, { output: 1 }));
  await b.emit(usage(SONNET, { output: 1 }));
  expect(new Set(w.fake.holds.map(([session]) => session))).toEqual(new Set([a.sessionId, b.sessionId]));
});

test("cli › a report whose limits weren't asked after its commit has them asked on its replay, and counts once", async () => {
  const w = await workspace("claude-code", 100);
  const j = await job(w);
  const enforce = vi.spyOn(w.engine as unknown as { enforceCli: () => Promise<void> }, "enforceCli").mockRejectedValueOnce(new Error("lost"));
  await j.emit(usage(SONNET, ONE_DOLLAR)).catch(() => undefined);
  expect(w.fake.holds).toEqual([]);
  // Unacknowledged, the runner sends it again.
  await j.emit(usage(SONNET, ONE_DOLLAR), j.last());
  expect(enforce).toHaveBeenCalledTimes(2);
  expect(w.fake.holds).toEqual([[j.sessionId, "budget"]]);
  expect(await ledger(w.context)).toHaveLength(1);
  expect(await settled(w.context)).toBe(1_000_000);
});

test("cli › a runner that reconnects with a held session still live is told again and ends it once its held end comes", async () => {
  const w = await workspace("claude-code", 100);
  const j = await job(w);
  await j.emit(usage(SONNET, ONE_DOLLAR));
  expect(w.fake.holds).toEqual([[j.sessionId, "budget"]]);
  const narrowed: string[] = [];
  w.fake.narrowPermissions = async (sessionId) => (narrowed.push(sessionId), true);
  await w.engine.reconcile(w.runnerId, [j.sessionId]);
  expect(w.fake.holds).toEqual([
    [j.sessionId, "budget"],
    [j.sessionId, "budget"],
  ]);
  // Its tools narrowed as any live session's: a subagent may still run, and nothing is stopped before the runner says its held turn ended.
  expect(narrowed).toEqual([j.sessionId]);
  expect(w.fake.stops).toEqual([]);
  await j.emit({ type: "turn-end", held: true });
  await vi.waitFor(() => expect(w.fake.stops).toEqual([j.sessionId]));
  expect(await j.step()).toMatchObject({ pendingAction: { kind: "resume", paused: "budget" }, resumeAfterSession: { sessionId: j.sessionId, ended: false } });
  // Gone by the next hello: its transcript resumes once the limit lets it.
  await j.emit({ type: "session-ended" });
  expect(await j.step()).toMatchObject({ resumeAfterSession: { sessionId: j.sessionId, ended: true } });
});

test.each(["dispatched", "steering"] as const)(
  "cli › a chat's message (%s) a held Claude Code session may not have read goes again in the resume's prompt",
  async (state) => {
    const w = await workspace("claude-code", 100);
    const j = await job(w, "chat");
    await w.context.db
      .insert(chatQueue)
      .values({ id: "msg_queued", ownerId: w.context.ownerId, runId: j.runId, stepRunId: j.stepId, state, text: "Also add a title." });
    await w.context.db.insert(messages).values({
      id: "msg_queued",
      ownerId: w.context.ownerId,
      runId: j.runId,
      stepRunId: j.stepId,
      role: "user",
      text: "Also add a title.",
      deliveredAt: new Date(),
    });
    await j.emit(usage(SONNET, ONE_DOLLAR));
    await j.emit({ type: "turn-end", turnId: "first", held: true });
    expect((await w.context.db.select().from(messages).where(eq(messages.id, "msg_queued")))[0]?.deliveredAt).toBeNull();
    expect((await w.context.db.select().from(chatQueue).where(eq(chatQueue.id, "msg_queued")))[0]?.ackedAt).toBeInstanceOf(Date);
    // A steer's result that comes after the held end, as the runner sends it, changes nothing.
    if (state === "steering") await j.emit({ type: "steer-result", requestId: "msg_queued", turnId: "first", outcome: "queued" });
    expect((await w.context.db.select().from(messages).where(eq(messages.id, "msg_queued")))[0]?.deliveredAt).toBeNull();
    await j.emit({ type: "session-ended" });
    await w.context.db.update(spendingLimits).set({ amountCents: 10_000 }).where(eq(spendingLimits.id, "lim_claude-code"));
    await w.engine.releaseBudgets(w.context.workspaceId, "raise");
    await vi.waitFor(() => expect(w.fake.starts).toHaveLength(2));
    expect(w.fake.starts[1]!.start.prompt).toContain("Also add a title.");
  },
);
