import { call } from "@orpc/server";
import { asc, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, harnesses, messages, personalGrants, questions, runners, stepRuns, subscriptionEnrollments, subscriptionLimits } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { router } from "../rpc/router.ts";
import { checkGrant, GRANT_TTL_MS } from "../runners/grants.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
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
  /** A runner with a Codex harness and Mia's enrollment `id`, of one same account. */
  const machine = async (id: string) => {
    const { runnerId } = await runnerWithClis(context, id);
    await db
      .update(runners)
      .set({ clis: { codex: { version: "0.169.0", signedIn: true }, modelKeys: ["openai"] } })
      .where(eq(runners.id, runnerId));
    const harness = asCli(await call(router.harnesses.create, { name: `Codex ${id}`, runnerId, kind: "codex", permissionMode: "default" }, { context }));
    await db.update(harnesses).set({ maxWorking: 10 }).where(eq(harnesses.id, harness.id));
    await db.insert(subscriptionEnrollments).values({ id, workspaceId, runnerId, userId: "mia", harness: "codex", identity: "sha256:a" });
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
  const report = async (usedPercent: number, resetsAt: number | undefined = Date.now() + HOUR, enrollmentId = "enr_1") => {
    const values = { limits: { windows: [{ minutes: 300, usedPercent, ...(resetsAt ? { resetsAt } : {}) }], reached: false }, reportedAt: new Date() };
    await db
      .insert(subscriptionLimits)
      .values({ enrollmentId, workspaceId, userId: "mia", ...values })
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
    waits,
  };
}

test("a schedule's Job waits at its start while a window is past its owner's share, says so, and goes on at the reset", async () => {
  const s = await setup();
  const until = (await s.report(80))!;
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
  const until = (await s.report(95))!;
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
  const until = (await s.report(95))!;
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
  const until = (await s.report(95))!;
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
  const until = (await s.report(95))!;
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
