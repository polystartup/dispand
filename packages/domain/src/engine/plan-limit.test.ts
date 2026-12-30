import { call } from "@orpc/server";
import { asc, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, harnesses, messages, personalGrants, questions, runners, runs, stepRuns, subscriptionEnrollments, subscriptionLimits } from "../db/schema.ts";
import { STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { newId } from "../ids.ts";
import { router } from "../rpc/router.ts";
import { checkGrant, GRANT_TTL_MS } from "../runners/grants.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";

// A person's own limit on their own subscription, at work (`spending/plan-holds.ts`): Dispand starts no new turn on it
// while a window is at or past the share they set. Mia enrolled her Codex subscription, with a limit of 80% on its
// 5-hour window; the runner has a workspace model key too, which nothing of hers may move to.

const HOUR = 3_600_000;
const AT = "2026-11-11T09:00:00.000Z";
type Event = Parameters<Engine["onHarnessEvent"]>[1];

async function setup() {
  const context = await ownerContext();
  const mia = await personContext(context, "mia", "member");
  const max = await personContext(context, "max", "manager");
  const { db, workspaceId } = context;
  const adapter = new FakeAdapter();
  const engine = new Engine(db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const as = <C extends object>(person: C) => ({ ...person, engine });
  /** A runner with a Codex harness and the enrollment `id` of `userId` (Mia's: of one same account). */
  const machine = async (id: string, userId = "mia") => {
    const { runnerId } = await runnerWithClis(context, id);
    await db
      .update(runners)
      .set({ clis: { codex: { version: "0.169.0", signedIn: true }, modelKeys: ["openai"] } })
      .where(eq(runners.id, runnerId));
    const harness = asCli(await call(router.harnesses.create, { name: `Codex ${id}`, runnerId, kind: "codex", permissionMode: "default" }, { context }));
    await db.update(harnesses).set({ maxWorking: 10 }).where(eq(harnesses.id, harness.id));
    await db.insert(subscriptionEnrollments).values({ id, workspaceId, runnerId, userId, harness: "codex", identity: `sha256:${userId}` });
    const agent = await call(router.agents.create, { name: `Clerk ${id}`, harnessId: harness.id, systemPrompt: "Be brief." }, { context });
    const trigger = await call(
      router.triggers.create,
      { agentId: agent.id, name: "Go", instructions: "Sort.", config: { kind: "manual", placement: "button" } },
      { context },
    );
    return { runnerId, agentId: agent.id, triggerId: trigger.id };
  };
  const one = await machine("enr_1");
  const limit = (percent: number | null, window = "300") =>
    call(router.spending.setPlanLimit, { enrollmentId: "enr_1", window, percent }, { context: as(mia) });
  await limit(80);
  /** What the runner of `enrollmentId` reports now of the 5-hour window. */
  const report = async (usedPercent: number, resetsAt: number | undefined = Date.now() + HOUR, enrollmentId = "enr_1", userId = "mia") => {
    const values = { limits: { windows: [{ minutes: 300, usedPercent, ...(resetsAt ? { resetsAt } : {}) }], reached: false }, reportedAt: new Date() };
    await db
      .insert(subscriptionLimits)
      .values({ enrollmentId, workspaceId, userId, ...values })
      .onConflictDoUpdate({ target: subscriptionLimits.enrollmentId, set: values });
    return resetsAt;
  };
  const created = async (input: Parameters<Engine["createJob"]>[1]) => {
    const runId = await db.transaction((tx) => engine.createJob(tx, input));
    await engine.continueRun(runId);
    await engine.idle();
    return runId;
  };
  /** A Job Mia started by hand. */
  const job = ({ agentId, triggerId } = one, ownerId = "mia") =>
    created({ ownerId, agentId, triggerId, cause: { kind: "user", depth: 0 }, firing: { type: "manual" } });
  /** A Job fired by a schedule of Mia's. */
  const scheduled = async () => {
    const daily = await call(
      router.triggers.create,
      { agentId: one.agentId, name: "Daily", instructions: "Sort.", config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" } },
      { context: mia },
    );
    return created({
      ownerId: "mia",
      agentId: one.agentId,
      triggerId: daily.id,
      cause: { kind: "schedule", scheduledFor: AT, depth: 0 },
      firing: { type: "schedule", scheduledFor: AT },
    });
  };
  /** A Job of the agent that `asker` consulted, as `openConsult` makes it. */
  const consult = async (asker: string) =>
    created({
      ownerId: "mia",
      agentId: one.agentId,
      cause: { kind: "consult", questionId: newId("q"), jobId: asker, depth: 1 },
      firing: { type: "consult", questionId: "q", outputs: {} },
      rootId: (await db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, asker)))[0]!.rootId!,
    });
  const step = async (runId: string) => (await db.select().from(stepRuns).where(eq(stepRuns.runId, runId))).find((s) => s.harnessId)!;
  const startsOf = (runId: string) => adapter.starts.filter((s) => s.start.runKey.startsWith(`${runId}-`));
  /** What its page reads of its step. */
  const shown = async (runId: string, person: typeof mia = mia) => {
    const { id } = await step(runId);
    return (await call(router.runs.get, { runId }, { context: as(person) })).steps.find((x) => x.id === id)!;
  };
  let seq = 0;
  /** An event of its session. */
  const on = async (runId: string, event: Event) => {
    const { sessionId, runnerId } = await step(runId);
    await engine.onHarnessEvent(sessionId!, event, { runnerId: runnerId!, seq: ++seq });
    await engine.idle();
  };
  const rows = async (action: "job.paused" | "budget.resumed" | "budget.answered") =>
    db.select().from(audit).where(eq(audit.action, action)).orderBy(asc(audit.id));
  const told = async (runId: string) => (await rows("job.paused")).filter((r) => r.jobId === runId).map((r) => r.details);
  const tick = async () => {
    const n = await engine.releaseBudgets();
    await engine.idle();
    return n;
  };
  /** Mia's chat, its first turn over: idle, waiting for her. */
  const chat = async () => {
    const talk = await call(
      router.triggers.create,
      { agentId: one.agentId, name: "Talk", instructions: "Help.", config: { kind: "manual", placement: "chat" } },
      { context },
    );
    const { runId } = await call(router.jobs.start, { triggerId: talk.id }, { context: as(mia) });
    await engine.idle();
    return runId;
  };
  const turn = async (runId: string, turnId: string) => {
    await on(runId, { type: "turn-start", turnId, interruptible: true });
    await on(runId, { type: "turn-end", turnId });
  };
  const say = async (runId: string, text: string) => {
    await call(router.runs.sendChat, { runId, text }, { context: as(mia) });
    await engine.idle();
  };
  const goOn = async (runId: string, context: object = mia) => {
    await call(router.jobs.continuePastPlanLimit, { runId }, { context: as(context) as never });
    await engine.idle();
  };
  /** Holding no slot and out of the queue, for the plan limit. */
  const waits = (until: number, kind = "start") => ({
    working: false,
    queuedAt: null,
    pendingAction: { kind, paused: "planLimit", plan: { harness: "codex", window: "300", until: new Date(until).toISOString() } },
  });
  return {
    context,
    db,
    mia,
    max,
    adapter,
    engine,
    one,
    machine,
    limit,
    report,
    created,
    job,
    scheduled,
    consult,
    step,
    startsOf,
    shown,
    on,
    rows,
    told,
    tick,
    chat,
    turn,
    say,
    goOn,
    waits,
  };
}

test("a schedule's Job waits at its start while a window is past its owner's share, says so, and goes on at the reset", async () => {
  const s = await setup();
  const until = await s.report(80);
  const runId = await s.scheduled();
  expect(await s.step(runId)).toMatchObject({ status: "pending", placement: { kind: "personal" }, ...s.waits(until) });
  expect(s.startsOf(runId)).toEqual([]);
  // Whoever opens the Job reads that it waits, for which window and until when; never the figures.
  const plan = { harness: "codex", window: "300", until: new Date(until).toISOString() };
  for (const person of [s.mia, s.max]) expect(await s.shown(runId, person)).toMatchObject({ paused: "planLimit", plan });
  expect(Object.keys((await s.step(runId)).pendingAction!.plan!).sort()).toEqual(["harness", "until", "window"]);
  // Checked again at each tick, it stays held and is told once.
  expect(await s.tick()).toBe(0);
  expect(await s.told(runId)).toEqual([{ reason: "planLimit", window: "300" }]);
  // The reset comes: the same report counts for nothing.
  await s.report(80, Date.now() - 1);
  expect(await s.tick()).toBe(1);
  expect(await s.step(runId)).toMatchObject({ status: "running", working: true, pendingAction: null, placement: { kind: "personal" } });
  expect(s.startsOf(runId).map((x) => x.grant?.enrollmentId)).toEqual(["enr_1"]);
  expect(await s.shown(runId)).not.toHaveProperty("plan");
  expect((await s.rows("budget.resumed")).map((r) => [r.ownerId, r.details])).toEqual([
    ["mia", { setting: "plan-limit", harnessKind: "codex", why: "reset", jobs: 1 }],
  ]);
  expect(await s.tick()).toBe(0);
});

test.each([
  ["raised", 90, "raise"],
  ["removed", null, "removal"],
] as const)("held work goes on at once when the limit is %s, and stays while it still holds", async (_, percent, why) => {
  const s = await setup();
  await s.report(85);
  const runId = await s.scheduled();
  await s.limit(82);
  await s.engine.idle();
  expect(s.startsOf(runId)).toEqual([]);
  await s.limit(percent);
  await s.engine.idle();
  expect(s.startsOf(runId)).toHaveLength(1);
  expect((await s.rows("budget.resumed")).map((r) => r.details.why)).toEqual([why]);
});

test("no report, a reset that passed, a window with no reset and one below its share hold nothing", async () => {
  const s = await setup();
  expect(s.startsOf(await s.job())).toHaveLength(1);
  await s.report(99, Date.now() - 1);
  expect(s.startsOf(await s.job())).toHaveLength(1);
  await s.report(99, 0);
  expect(s.startsOf(await s.job())).toHaveLength(1);
  await s.report(79.9);
  expect(s.startsOf(await s.job())).toHaveLength(1);
});

test("a turn under way is never cut when a report crosses the line: its requests, its questions and its end go; the next message waits", async () => {
  const s = await setup();
  await s.report(10);
  const runId = await s.chat();
  await s.on(runId, { type: "turn-start", turnId: "t1", interruptible: true });
  const until = await s.report(95);
  const grant = s.startsOf(runId)[0]!.grant!;
  expect(await checkGrant(s.db, s.one.runnerId, grant.id)).toBe(GRANT_TTL_MS);
  // It asks, and her answer goes to the worker that asked.
  const payload = {
    kind: "choice" as const,
    questions: [{ question: "Which?", header: "Pick", multiSelect: false, options: [{ label: "A", description: "" }] }],
  };
  await s.on(runId, { type: "question", questionId: "rq_1", payload });
  const [q] = await s.db.select().from(questions).where(eq(questions.runId, runId));
  await s.engine.answer(q!.id, { kind: "choice", answers: { "Which?": "A" } }, { type: "user", userId: "mia" });
  await vi.waitFor(() => expect(s.adapter.answers.map(([, id]) => id)).toEqual(["rq_1"]));
  await s.engine.deliver((await s.step(runId)).id);
  expect(await s.tick()).toBe(0);
  expect(await s.step(runId)).toMatchObject({ status: "running", working: true, pendingAction: null });
  expect([s.adapter.stops, s.adapter.holds, s.adapter.interrupts, await s.told(runId)]).toEqual([[], [], [], []]);
  await s.on(runId, { type: "turn-end", turnId: "t1" });
  const starts = s.startsOf(runId).length;
  await s.say(runId, "And the rest?");
  expect(await s.step(runId)).toMatchObject({ status: "running", ...s.waits(until, "resume") });
  expect(s.adapter.starts).toHaveLength(starts);
  expect(s.adapter.sent).toEqual([]);
  // Nothing is lost: it goes to a fresh worker once the window resets.
  await s.report(95, Date.now() - 1);
  expect(await s.tick()).toBe(1);
  expect(s.adapter.starts.at(-1)!.start.prompt).toContain("And the rest?");
  expect(s.adapter.starts).toHaveLength(starts + 1);
  expect(await s.step(runId)).toMatchObject({ working: true, pendingAction: null });
});

test("a message queued during the turn that crosses the line waits at that turn's end", async () => {
  const s = await setup();
  const runId = await s.chat();
  await s.on(runId, { type: "turn-start", turnId: "t1", interruptible: true });
  await s.say(runId, "Queued meanwhile");
  await s.report(95);
  await s.on(runId, { type: "turn-end", turnId: "t1" });
  expect(await s.step(runId)).toMatchObject({ working: false, queuedAt: null, pendingAction: { paused: "planLimit" } });
  expect(s.adapter.starts).toHaveLength(1);
  expect(await s.told(runId)).toHaveLength(1);
});

test("a session lost mid-turn resumes in a new turn: it waits, whatever is left of its grant", async () => {
  const s = await setup();
  const runId = await s.scheduled();
  const until = await s.report(95);
  await s.on(runId, { type: "error", kind: "not-running", message: "gone" });
  expect(await s.step(runId)).toMatchObject({ status: "running", error: null, ...s.waits(until, "resume") });
  expect(await s.db.select().from(personalGrants)).toEqual([]);
  // Its runner back without it, twice: still held, told once.
  for (let i = 0; i < 2; i++) await s.engine.reconcile(s.one.runnerId, []);
  await s.engine.idle();
  expect(s.adapter.starts).toHaveLength(1);
  expect(await s.told(runId)).toHaveLength(1);
  await s.limit(null);
  await s.engine.idle();
  expect(s.adapter.starts).toHaveLength(2);
});

test("a start its runner never got waits when it would go again past the line", async () => {
  const s = await setup();
  s.adapter.online = false;
  const runId = await s.scheduled();
  const until = await s.report(95);
  s.adapter.online = true;
  const starts = s.adapter.starts.length;
  await s.engine.reconcile(s.one.runnerId, []);
  await s.engine.idle();
  expect(s.adapter.starts).toHaveLength(starts);
  expect(await s.step(runId)).toMatchObject(s.waits(until));
  await s.limit(null);
  await s.engine.idle();
  expect(s.adapter.starts).toHaveLength(starts + 1);
  expect(await s.step(runId)).toMatchObject({ working: true, pendingAction: null });
});

test("a chat waits, its person continues past the limit, its next turns go until the reset it waited for, then it holds again", async () => {
  const s = await setup();
  const runId = await s.chat();
  await s.turn(runId, "t1");
  const until = await s.report(95);
  await s.say(runId, "One");
  expect(await s.shown(runId)).toMatchObject({ paused: "planLimit" });
  const other = await s.scheduled();
  await s.goOn(runId);
  expect(s.adapter.starts.at(-1)!.start.prompt).toContain("One");
  expect(s.startsOf(other)).toEqual([]);
  const past = async () => (await s.db.select({ at: runs.planOverrideUntil }).from(runs).where(eq(runs.id, runId)))[0]!.at;
  expect((await past())!.getTime()).toBe(until);
  // Her own choice, in her own list alone.
  expect((await s.rows("budget.answered")).map((r) => [r.ownerId, r.actor, r.jobId, r.details])).toEqual([
    ["mia", { type: "user", userId: "mia" }, runId, { setting: "plan-limit", answer: "continue" }],
  ]);
  const listed = async (context: typeof s.max) => (await call(router.audit.list, { action: "budget" }, { context })).rows.map((r) => r.action);
  expect(await listed(s.max)).toEqual([]);
  // Nor does a manager who can't open her chat read that it waited at her limit.
  const paused = async (context: typeof s.max) => (await call(router.audit.list, { action: "job.paused" }, { context })).rows.map((r) => r.jobId);
  expect(await paused(s.max)).toEqual([]);
  // The next message goes too, asking nothing.
  await s.turn(runId, "t2");
  await s.say(runId, "Two");
  expect(s.adapter.starts.at(-1)!.start.prompt).toContain("Two");
  await s.turn(runId, "t3");
  // Its time passed, a later window past its share holds it again.
  await s.db
    .update(runs)
    .set({ planOverrideUntil: new Date(Date.now() - 1) })
    .where(eq(runs.id, runId));
  const starts = s.adapter.starts.length;
  await s.say(runId, "Three");
  expect(s.adapter.starts).toHaveLength(starts);
  expect(await s.shown(runId)).toMatchObject({ paused: "planLimit" });
  expect(await s.told(runId)).toHaveLength(2);
});

test("only the run's person continues past the limit, on a run they started by hand, while it is held for it", async () => {
  const s = await setup();
  const runId = await s.chat();
  await s.turn(runId, "t1");
  // Not held.
  await expect(s.goOn(runId)).rejects.toMatchObject({ code: "CONFLICT" });
  await s.report(95);
  await s.say(runId, "One");
  const byHand = await s.job();
  const zoe = await personContext(s.context, "zoe", "member");
  for (const id of [runId, byHand]) for (const person of [zoe, s.max, s.context]) await expect(s.goOn(id, person)).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Never a Job, hers included.
  const job = { runId, ownerId: "mia", workspaceId: s.context.workspaceId, agentId: s.one.agentId };
  await expect(s.goOn(byHand, { ...s.mia, job })).rejects.toMatchObject({ code: "FORBIDDEN" });
  // Nor what she didn't start by hand: it waits.
  const schedule = await s.scheduled();
  await expect(s.goOn(schedule)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await s.rows("budget.answered")).toEqual([]);
  expect((await s.db.select({ at: runs.planOverrideUntil }).from(runs)).every((r) => r.at === null)).toBe(true);
  expect([...s.startsOf(byHand), ...s.startsOf(schedule)]).toEqual([]);
  await s.goOn(byHand);
  expect(s.startsOf(byHand)).toHaveLength(1);
});

test("a consult under a chat that continued goes, one under a Job that didn't waits, and one under her schedule's Job waits too", async () => {
  const s = await setup();
  const chat = await s.chat();
  await s.turn(chat, "t1");
  const other = await s.job();
  const schedule = await s.scheduled();
  await s.report(95);
  await s.say(chat, "One");
  await s.goOn(chat);
  const under = await s.consult(chat);
  expect(s.startsOf(await s.consult(under))).toHaveLength(1);
  expect(s.startsOf(under)).toHaveLength(1);
  const waiting = await s.consult(other);
  expect(s.startsOf(waiting)).toEqual([]);
  expect(await s.shown(waiting)).toMatchObject({ paused: "planLimit" });
  // Nobody continues a consult: it isn't a run its person started by hand.
  await expect(s.goOn(waiting)).rejects.toMatchObject({ code: "CONFLICT" });
  // Her schedule's work is hers, its consults too: on her subscription, so it waits at her limit.
  const scheduled = await s.consult(schedule);
  expect(s.startsOf(scheduled)).toEqual([]);
  expect(await s.shown(scheduled)).toMatchObject({ paused: "planLimit" });
});

test("a consult held under a chat mid-turn shows on the chat, and goes on once its person continues there, whoever else asks", async () => {
  const s = await setup();
  const chat = await s.chat();
  await s.on(chat, { type: "turn-start", turnId: "t1", interruptible: true });
  const until = await s.report(95);
  const asked = await s.consult(chat);
  const deeper = await s.consult(asked);
  const other = await s.job();
  expect([...s.startsOf(asked), ...s.startsOf(deeper)]).toEqual([]);
  // The chat's own turn goes on: the chat isn't held, what waits in it is told, never the figures.
  expect(await s.step(chat)).toMatchObject({ working: true, pendingAction: null });
  const waits = async (runId: string, person: typeof s.mia = s.mia) => (await call(router.runs.access, { runId }, { context: person })).consultPlan;
  expect(await waits(chat)).toEqual({ harness: "codex", window: "300", until: new Date(until).toISOString() });
  expect(await waits(other)).toBeUndefined();
  const zoe = await personContext(s.context, "zoe", "member");
  for (const person of [zoe, s.max]) await expect(s.goOn(chat, person)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(s.startsOf(asked)).toEqual([]);
  await s.goOn(chat);
  expect(s.startsOf(asked)).toHaveLength(1);
  expect(s.startsOf(deeper)).toHaveLength(1);
  expect(s.startsOf(other)).toEqual([]);
  expect(await waits(chat)).toBeUndefined();
  const [run] = await s.db.select({ at: runs.planOverrideUntil }).from(runs).where(eq(runs.id, chat));
  expect(run!.at!.getTime()).toBe(until);
  expect((await s.rows("budget.answered")).map((r) => r.jobId)).toEqual([chat]);
  expect((await s.rows("budget.resumed")).map((r) => r.details)).toEqual([{ setting: "plan-limit", harnessKind: "codex", why: "continue", jobs: 2 }]);
});

test("continuing says so of that run and its consults alone: another person's work whose window reset meanwhile went on at its reset", async () => {
  const s = await setup();
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const maxs = await s.machine("enr_2", "max");
  await call(router.spending.setPlanLimit, { enrollmentId: "enr_2", window: "300", percent: 80 }, { context: { ...s.max, engine: s.engine } });
  await s.report(95);
  await s.report(95, undefined, "enr_2", "max");
  const hers = await s.job();
  const under = await s.consult(hers);
  const his = await s.job(maxs, "max");
  await s.report(95, Date.now() - 1, "enr_2", "max");
  await s.goOn(hers);
  for (const id of [hers, under, his]) expect(s.startsOf(id)).toHaveLength(1);
  const resumed = (await s.rows("budget.resumed")).map((r) => [r.ownerId, r.details.why, r.details.jobs]);
  expect(resumed.sort()).toEqual([
    ["max", "reset", 1],
    ["mia", "continue", 2],
  ]);
  const counted = (await t.metrics()).filter((m) => m.name === "dispand.plan_limit.holds").map((m) => m.attributes["dispand.result"]);
  expect(counted).toEqual(expect.arrayContaining(["overridden", "released"]));
});

test("a held start never sent is told once however often the server restarts or its root goes on", async () => {
  const s = await setup();
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  s.adapter.online = false;
  const runId = await s.scheduled();
  const until = await s.report(95);
  s.adapter.online = true;
  await s.engine.reconcile(s.one.runnerId, []);
  await s.engine.idle();
  const starts = s.adapter.starts.length;
  for (let i = 0; i < 3; i++) {
    await s.engine.recover();
    await s.engine.idle();
  }
  const [run] = await s.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, runId));
  await (s.engine as unknown as { goOn(rootId: string): Promise<void> }).goOn(run!.rootId!);
  await s.engine.idle();
  expect(await s.step(runId)).toMatchObject(s.waits(until));
  expect(await s.told(runId)).toHaveLength(1);
  // Logged where it is counted (`recordPlanPaused`).
  expect(t.logs().filter((l) => l.body === "step held at a plan limit")).toHaveLength(1);
  await s.limit(null);
  await s.engine.idle();
  expect(s.adapter.starts).toHaveLength(starts + 1);
  expect(await s.step(runId)).toMatchObject({ working: true, pendingAction: null });
});

test("a workflow run she started waits as well, and is no conversation to continue", async () => {
  const s = await setup();
  await s.report(95);
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context: s.context });
  const def = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: s.one.agentId, prompt: "Write a note." }],
    edges: [{ from: "n_go", to: "n_note" }],
  };
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def: def as never }, { context: s.context });
  const { runId } = await call(router.runs.start, { workflowId: workflow.id }, { context: { ...s.mia, engine: s.engine } });
  await s.engine.idle();
  expect(await s.step(runId)).toMatchObject({ status: "pending", pendingAction: { paused: "planLimit" } });
  await expect(s.goOn(runId)).rejects.toMatchObject({ code: "CONFLICT" });
  // A workflow run writes no Job's Audit row.
  expect(await s.rows("job.paused")).toEqual([]);
  await s.limit(null);
  await s.engine.idle();
  expect(s.startsOf(runId)).toHaveLength(1);
});

test("a chat whose last worker left owed what it was started for waits for no limit, and no release finds it again", async () => {
  const s = await setup();
  const runId = await s.chat();
  await s.turn(runId, "t1");
  const { id } = await s.step(runId);
  const [owed] = await s.db
    .insert(messages)
    .values({ id: newId("msg"), ownerId: "mia", runId, stepRunId: id, role: "user", text: "Owed" })
    .returning();
  await s.db.update(stepRuns).set({ workerStartedFor: owed!.id }).where(eq(stepRuns.id, id));
  await s.report(95);
  await s.engine.deliver(id);
  expect(await s.step(runId)).toMatchObject({ working: false, pendingAction: null });
  // Held before it was known: the release clears it once.
  await s.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "deliver", paused: "planLimit", plan: { harness: "codex", window: "300", until: new Date().toISOString() } } })
    .where(eq(stepRuns.id, id));
  await s.report(95, Date.now() - 1);
  await s.tick();
  expect(await s.tick()).toBe(0);
  expect(await s.step(runId)).toMatchObject({ working: false, pendingAction: null });
  expect(s.adapter.starts).toHaveLength(1);
});

test("two enrollments of one account on two runners hold together", async () => {
  const s = await setup();
  const two = await s.machine("enr_2");
  await s.report(95, undefined, "enr_2");
  const [here, there] = [await s.job(), await s.job(two)];
  for (const id of [here, there]) expect(await s.shown(id)).toMatchObject({ paused: "planLimit" });
  await s.report(95, Date.now() - 1, "enr_2");
  expect(await s.tick()).toBe(2);
  expect((await s.rows("budget.resumed")).map((r) => r.details.jobs)).toEqual([2]);
});

test("the mark follows the window that holds longest, silently", async () => {
  const s = await setup();
  const until = await s.report(95);
  const runId = await s.scheduled();
  await s.report(95, until + HOUR);
  await s.tick();
  expect(await s.step(runId)).toMatchObject(s.waits(until + HOUR));
  expect(await s.told(runId)).toHaveLength(1);
});

test("work on the workspace's credentials never waits for a person's plan limit", async () => {
  const s = await setup();
  await s.report(95);
  const runId = await s.job(s.one, "max");
  expect(s.startsOf(runId)).toHaveLength(1);
  expect(await s.step(runId)).toMatchObject({ placement: { kind: "workspace" }, pendingAction: null });
});

test("holds are counted by CLI and what became of them", async () => {
  const s = await setup();
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  await s.report(95);
  const byHand = await s.job();
  await s.scheduled();
  await s.goOn(byHand);
  await s.limit(null);
  const counted = (await t.metrics()).filter((m) => m.name === "dispand.plan_limit.holds").map((m) => m.attributes);
  for (const result of ["held", "overridden", "released"]) expect(counted).toContainEqual({ "dispand.harness.kind": "codex", "dispand.result": result });
});

test("a trial she starts runs steered on her subscription and waits at her limit as her other Jobs; a colleague's trial of it runs on the workspace key", async () => {
  const s = await setup();
  await s.db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, s.one.runnerId));
  // The owner's schedule, off and kept on the workspace's model key: a trial is its presser's own start all the same.
  const daily = await call(
    router.triggers.create,
    {
      agentId: s.one.agentId,
      name: "Daily",
      instructions: "Sort.",
      config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" },
      enabled: false,
      workspaceKey: true,
    },
    { context: s.context },
  );
  expect(daily.workspaceKey).toBe(true);
  const tried = async (person: object) => {
    const { runId } = await call(router.jobs.try, { triggerId: daily.id }, { context: { ...person, engine: s.engine } as never });
    await s.engine.idle();
    return runId;
  };
  const until = await s.report(80);
  const hers = await tried(s.mia);
  expect(await s.step(hers)).toMatchObject({ placement: { kind: "personal", enrollmentId: "enr_1", actorId: "mia" }, ...s.waits(until) });
  expect(s.startsOf(hers)).toEqual([]);
  const theirs = await tried(s.max);
  expect(await s.step(theirs)).toMatchObject({ placement: { kind: "workspace" } });
  expect(s.startsOf(theirs).map((x) => [x.grant, x.start.steered])).toEqual([[undefined, true]]);
  // Her reset comes: her trial starts steered, on a grant of her enrollment.
  await s.report(80, Date.now() - 1);
  await s.tick();
  expect(s.startsOf(hers).map((x) => [x.grant?.enrollmentId, x.start.steered])).toEqual([["enr_1", true]]);
});
