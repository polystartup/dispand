import { call } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { audit, eventFires, events, pushSubscriptions, questions, runs, spending, stepRuns } from "../db/schema.ts";
import { rendered } from "../messages/index.ts";
import { type PushPayload, PushSender, pushTargets } from "../push/sender.ts";
import { router } from "../rpc/router.ts";
import { launchedStep } from "../runners/test-support.ts";
import { PRIVATE_NAME } from "../triggers/access.ts";
import { privateMail } from "../triggers/test-support-private.ts";
import { hiddenSource } from "./items.ts";
import { reconcileJobLimits } from "./job-items.ts";
import { recordCall } from "./ledger.ts";

// What who manages the workspace sets on someone's private agent: they read what it costs and its limits, never what it does or what a limit
// does to it, which its owner alone is told, with who set each.

/** Pat's private agent Orchid with a button and a table trigger, on both of which Mia, a manager, set what it may spend. */
async function setup() {
  const base = await privateMail(["shared"]);
  // On the engine's own clock, which its budgets read.
  const [pat, sam, mia] = [base.pat, base.sam, base.mia].map((c) => ({ ...c, now: () => new Date() })) as [typeof base.pat, typeof base.sam, typeof base.mia];
  const s = { ...base, pat, sam, mia };
  const { db, owner } = s;
  const { workspaceId } = owner;
  const fields = { name: "Orchid", harnessId: s.harnessId, systemPrompt: "", bundles: ["data" as const], access: "private" as const };
  const { id } = await call(router.agents.create, fields, { context: s.pat });
  const make = (config: object) =>
    call(router.triggers.create, { agentId: id, name: "Petal", instructions: "Go.", config: config as never }, { context: s.pat });
  const [button, watch] = [await make(s.CONFIGS.button), await make(s.CONFIGS.table)];
  const start = async () => (await call(router.jobs.start, { triggerId: button.id }, { context: s.pat })).runId;
  const notices = (context: typeof s.pat) => call(router.questions.notices, { status: "all" }, { context });
  /** A call of the Job's that costs about a dollar. */
  const spend = async (runId: string) => {
    const { id: stepRunId } = await launchedStep(db, runId);
    const price = { rates: { input: 10_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const harness = { id: s.harnessId, kind: "claude-code" };
    await recordCall(db, {
      stepRunId,
      at: new Date(),
      harness: harness as never,
      model: "claude-orchid",
      usage: { input: 100_000, output: 0 },
      price,
    });
  };
  const setBudget = (context: typeof s.pat, cents: number) =>
    call(router.spending.setBudget, { scope: "agent", agentId: id, budget: { period: "month", cents } }, { context });
  return { ...s, db, workspaceId, id, button, watch, start, notices, spend, setBudget };
}

/** The devices of these people, there before anything was asked; gives what a push sends each. */
async function pushing(s: Awaited<ReturnType<typeof setup>>, ...people: (typeof s.pat)[]) {
  for (const context of people) {
    const keys = { p256dh: "p256dh-key", auth: "auth-key" };
    await call(router.push.subscribe, { endpoint: `https://push.example.com/${context.ownerId}`, keys, language: "en" }, { context });
  }
  await s.db.update(pushSubscriptions).set({ createdAt: new Date(0) });
  return async () => {
    const sent: [string, string][] = [];
    const send = async (to: { endpoint: string }, payload: string) =>
      void sent.push([to.endpoint.split("/").at(-1)!, (JSON.parse(payload) as PushPayload).text]);
    const sender = new PushSender(s.db, s.owner.engine, s.owner.secrets, { subject: "mailto:push@example.com", send: send as never });
    await sender.flush();
    await sender.stop();
    return sent;
  };
}

/** What of it no manager is told. */
const wordsOf = (s: Awaited<ReturnType<typeof setup>>, ...runIds: string[]) => ["Orchid", "orchid", "Petal", s.button.id, s.watch.id, ...runIds];
const tells = (value: unknown, words: string[]) => words.filter((word) => JSON.stringify(value).includes(word));

test("a private agent's budget › reached, it pauses its Jobs as any agent's, and tells its owner, never a manager", async () => {
  const s = await setup();
  await s.setBudget(s.mia, 1);
  const first = await s.start();
  await s.spend(first);
  const second = await s.start();
  await s.owner.engine.idle();
  const [step] = await s.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, second), eq(stepRuns.nodeId, "job")));
  expect(step!.pendingAction).toMatchObject({ paused: "budget", by: { scope: "agent", id: s.id } });

  const [told, ...more] = await s.notices(s.pat);
  expect(more).toEqual([]);
  expect(told).toMatchObject({ status: "pending", managersChange: true, notice: { notice: "reached", scope: "agent", name: "Orchid" }, waiting: { jobs: 1 } });
  for (const context of [s.mia, s.owner, s.sam]) {
    expect(await s.notices(context)).toEqual([]);
    expect(await call(router.questions.count, undefined, { context })).toEqual({ count: 0 });
    await expect(call(router.questions.acknowledge, { questionId: told!.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(call(router.questions.mute, { questionId: told!.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  // On its row, whose it is: what a listing across workspaces goes by.
  expect((await s.db.select().from(questions).where(eq(questions.id, told!.id)))[0]!.addresseeId).toBe("pat");
  // A manager reads that it is spent, and nothing of what waits.
  const read = await call(router.spending.agent, { agentId: s.id }, { context: s.mia });
  expect(read.budget).toMatchObject({ reached: true, waiting: { jobs: 0, chats: 0, consults: 0, pollItems: 0, tableChanges: 0 } });
  for (const subject of [{ scope: "agent" as const, agentId: s.id }, { scope: "workspace" as const }])
    expect(await call(router.spending.waits, { subject }, { context: s.mia })).toMatchObject({ started: null, triggers: [], items: [], otherJobs: 0 });
  // Its owner sees to it, and raising it is a manager's still.
  await call(router.questions.acknowledge, { questionId: told!.id }, { context: s.pat });
  await expect(s.setBudget(s.pat, 100_000)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await s.setBudget(s.mia, 100_000);
  await s.owner.engine.idle();
  expect((await s.db.select().from(stepRuns).where(eq(stepRuns.id, step!.id)))[0]!.pendingAction?.paused).toBeUndefined();
});

test("a private agent's limit per Job › reached, its owner is told and may stop the Job; a manager gets no item, no Job's id and no Audit row", async () => {
  const s = await setup();
  const push = await pushing(s, s.pat, s.mia);
  await call(router.spending.setJobLimit, { scope: "agent", agentId: s.id, cents: 1 }, { context: s.mia });
  const runId = await s.start();
  await s.spend(runId);
  await reconcileJobLimits(s.db, s.workspaceId);
  const [told] = await s.notices(s.pat);
  expect(told).toMatchObject({
    notice: { notice: "jobLimit", agentName: "Orchid", source: { kind: "trigger", name: "Petal" } },
    jobLimit: { mayLetGoOn: false, jobs: [{ runId, mayStop: true }] },
  });
  // Its record says "Private agent": its owner's push, its name.
  expect(await push()).toEqual([["pat", rendered("en", "inbox.jobLimit.push", { agent: "Orchid", count: 1 })]]);
  for (const context of [s.mia, s.owner]) {
    expect(await s.notices(context)).toEqual([]);
    expect(tells(await call(router.spending.month, undefined, { context }), wordsOf(s, runId))).toEqual([]);
    await expect(call(router.questions.letGoOn, { questionId: told!.id, runIds: [runId], cents: 500 }, { context })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    // Nor that something was asked: the Audit files it under the agent.
    expect((await call(router.audit.list, {}, { context })).rows.filter((r) => r.action.startsWith("question."))).toEqual([]);
  }
  await expect(call(router.questions.letGoOn, { questionId: told!.id, runIds: [runId], cents: 500 }, { context: s.pat })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await call(router.questions.stopJobLimit, { questionId: told!.id, runIds: [runId] }, { context: s.pat });
  expect((await s.db.select().from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("failed");
});

test("a private agent's limits › a manager reads its cost and limits alone; its owner reads each limit, and who set it", async () => {
  const s = await setup();
  await s.setBudget(s.mia, 2_000);
  await call(router.spending.setJobLimit, { scope: "agent", agentId: s.id, cents: 50 }, { context: s.owner });
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: s.button.id, cents: 40 }, { context: s.mia });
  const runId = await s.start();
  await s.spend(runId);
  const month = await call(router.spending.month, undefined, { context: s.mia });
  expect(month.byAgent.filter((a) => a.agentId === s.id)).toMatchObject([{ name: "Private agent", triggers: [] }]);
  expect(month.byAgent.find((a) => a.agentId === s.id)!.spend.estimatedMicros).toBeGreaterThan(0);
  expect(month.budgets.flatMap((b) => (b.scope === "agent" ? [[b.agentId, b.limitMicros]] : []))).toEqual([[s.id, 20_000_000]]);
  expect(month.jobLimits.flatMap((l) => (l.scope === "agent" ? [[l.agentId, l.cents, l.paused]] : []))).toEqual([[s.id, 50, 0]]);
  // The model it runs on is among its owner's alone; the workspace's use counts it, naming none.
  expect(month.byModel).toEqual([]);
  expect((await call(router.spending.month, undefined, { context: s.pat })).byModel.map((m) => m.model)).toEqual(["claude-orchid"]);

  const names = { budget: "mia", jobLimit: "Ada" };
  expect(await call(router.spending.agent, { agentId: s.id }, { context: s.pat })).toMatchObject({
    budget: { cents: 2_000 },
    jobLimit: { cents: 50 },
    setBy: names,
  });
  expect(await call(router.spending.trigger, { triggerId: s.button.id }, { context: s.pat })).toMatchObject({ setBy: { budget: null, jobLimit: "mia" } });
  expect(await call(router.spending.agent, { agentId: s.id }, { context: s.mia })).not.toHaveProperty("setBy");
  // An agent of the workspace's says it as it did: in the Audit, to who manages it.
  await call(router.spending.setJobLimit, { scope: "agent", agentId: s.agent.id, cents: 50 }, { context: s.mia });
  expect(await call(router.spending.agent, { agentId: s.agent.id }, { context: s.pat })).not.toHaveProperty("setBy");
});

test("a private trigger's waiting changes › no manager is told how many wait at a budget, nor since when", async () => {
  const s = await setup();
  // Pat's private trigger on Clerk, which everyone uses, as well as on the private agent.
  const onClerk = await s.make(s.pat, s.CONFIGS.table, { access: "private" });
  const by = { scope: "workspace", period: "month" } as const;
  await call(router.spending.setBudget, { scope: "workspace", cents: 0 }, { context: s.mia });
  await call(router.rows.create, { tableId: s.table.id, values: {} }, { context: s.owner });
  const [event] = await s.db.select().from(events).where(eq(events.tableId, s.table.id));
  const fire = (id: string, triggerId: string) => ({
    id,
    ownerId: "pat",
    triggerId,
    eventId: event!.id,
    status: "deferred" as const,
    heldBy: by,
    createdAt: new Date(),
  });
  await s.db.delete(eventFires).where(inArray(eventFires.triggerId, [onClerk.id, s.watch.id]));
  await s.db.insert(eventFires).values([fire("fire_1", onClerk.id), fire("fire_2", s.watch.id)]);
  const waits = (context: typeof s.pat) => call(router.spending.waits, { subject: { scope: "workspace" } }, { context });
  expect((await waits(s.pat)).items).toHaveLength(2);
  for (const context of [s.mia, s.owner, s.sam]) expect((await waits(context)).items).toEqual([]);
  expect(await s.db.select().from(audit).where(eq(audit.action, "budget.stopped"))).toEqual([]);
});

test("a private trigger's paused Jobs › at a budget, a manager counts them among other Jobs, with no trigger, id or time; its owner reads them", async () => {
  const s = await setup();
  // Pat's private trigger on Clerk, which everyone uses, and a Job it made, its own conversation, paused at the workspace's budget.
  const onClerk = await s.make(s.pat, s.CONFIGS.button, { access: "private" });
  await s.db.insert(runs).values({
    id: "run_private",
    workspaceId: s.workspaceId,
    ownerId: "pat",
    source: "agent",
    version: 1,
    agentId: onClerk.agentId,
    status: "running",
    triggerId: onClerk.id,
    jobTriggerId: onClerk.id,
    jobTriggerName: PRIVATE_NAME,
    conversationId: "run_private",
  });
  const by = { scope: "workspace", period: "month" } as const;
  await s.db
    .insert(stepRuns)
    .values({ id: "step_private", runId: "run_private", nodeId: "n", status: "pending", pendingAction: { kind: "start", paused: "budget", by } as never });
  const waits = (context: typeof s.pat) => call(router.spending.waits, { subject: { scope: "workspace" } }, { context });
  expect((await waits(s.pat)).triggers).toMatchObject([{ triggerId: onClerk.id, count: 1, runIds: ["run_private"] }]);
  for (const context of [s.mia, s.owner]) expect(await waits(context)).toMatchObject({ started: null, triggers: [], otherJobs: 1 });
  expect(await waits(s.sam)).toMatchObject({ started: null, triggers: [], otherJobs: 0 });
});

test("a private agent's use › a member is told of no private agent: its calls are in “Other”, with no harness; who manages the workspace reads that one made them, on no harness either, its owner of which model", async () => {
  const s = await setup();
  await s.spend(await s.start());
  const today = new Date().toISOString().slice(0, 10);
  const rows = async (context: typeof s.pat) => (await call(router.spending.usage, { from: today, to: today }, { context })).rows;
  const told = async (context: typeof s.pat) => (await rows(context)).map((r) => [r.model, r.harnessId, r.costMicros > 0]);
  expect(await told(s.pat)).toEqual([["claude-orchid", s.harnessId, true]]);
  for (const context of [s.mia, s.owner]) expect(await told(context)).toEqual([["Private agent", null, true]]);
  expect(await told(s.sam)).toEqual([["Other", null, true]]);
  for (const context of [s.mia, s.sam]) expect((await rows(context))[0]!.harnessName).toBeNull();
});

test("a private agent's budget › since when it is reached, and its trigger's, is told to its owner alone", async () => {
  const s = await setup();
  await s.setBudget(s.mia, 1);
  const own = { scope: "trigger" as const, triggerId: s.button.id, budget: { period: "month" as const, cents: 1 } };
  await call(router.spending.setBudget, own, { context: s.mia });
  await s.spend(await s.start());
  // As told when each was: the trigger's too, which its agent's went before.
  await s.db.update(spending).set({ reachedAt: new Date() });
  const since = async (context: typeof s.pat) => {
    const { budgets } = await call(router.spending.month, undefined, { context });
    const [agent, trigger] = [
      (await call(router.spending.agent, { agentId: s.id }, { context })).budget!,
      (await call(router.spending.trigger, { triggerId: s.button.id }, { context })).budget!,
    ];
    const all = [...budgets.filter((b) => b.scope !== "workspace"), agent, trigger];
    expect(all.map((b) => b.reached)).toEqual([true, true, true, true]);
    return all.map((b) => b.reachedAt !== null);
  };
  expect(await since(s.pat)).toEqual([true, true, true, true]);
  expect(await since(s.mia)).toEqual([false, false, false, false]);
  // Its trigger deleted, whose it was is its Jobs' to say.
  await call(router.triggers.delete, { id: s.button.id }, { context: s.pat });
  const kept = async (context: typeof s.pat) =>
    (await call(router.spending.month, undefined, { context })).budgets.flatMap((b) => (b.scope === "trigger" ? [b.reachedAt !== null] : []));
  expect([await kept(s.pat), await kept(s.mia)]).toEqual([[true], [false]]);
});

test("a private agent's notices › those that wait are its owner's, for a push too, and the workspace's once it is opened, as every open Inbox reads again", async () => {
  const s = await setup();
  const fields = { name: "Fern", harnessId: s.harnessId, systemPrompt: "", access: "private" as const };
  const { id } = await call(router.agents.create, fields, { context: s.pat });
  const button = { agentId: id, name: "Frond", instructions: "Go.", config: s.CONFIGS.button };
  const { id: triggerId } = await call(router.triggers.create, { ...button, access: "private" }, { context: s.pat });
  await call(router.spending.setBudget, { scope: "agent", agentId: id, budget: { period: "month", cents: 1 } }, { context: s.mia });
  await call(router.spending.setJobLimit, { scope: "agent", agentId: id, cents: 1 }, { context: s.mia });
  const start = async () => (await call(router.jobs.start, { triggerId }, { context: s.pat })).runId;
  await s.spend(await start());
  await reconcileJobLimits(s.db, s.workspaceId);
  await start();
  await s.owner.engine.idle();
  const push = await pushing(s, s.pat, s.mia);
  const kinds = async (context: typeof s.pat) => (await s.notices(context)).map((n) => n.notice.notice).sort();
  const targets = async () => (await pushTargets(s.db)).map((t) => t.userId).sort();
  const pending = () => s.db.select({ to: questions.addresseeId }).from(questions).where(eq(questions.status, "pending"));
  expect([await kinds(s.mia), await kinds(s.pat)]).toEqual([[], ["jobLimit", "reached"]]);
  expect(await pending()).toEqual([{ to: "pat" }, { to: "pat" }]);
  expect(await targets()).toContain("pat");
  expect((await push()).map(([to]) => to)).toEqual(["pat"]);
  // Opened, they are the workspace's.
  const told = vi.spyOn(s.pat.engine, "questionChanged");
  await call(router.agents.setAccess, { id, access: "workspace" }, { context: s.pat });
  expect(told).toHaveBeenCalledWith(s.workspaceId);
  expect([await kinds(s.mia), await kinds(s.pat)]).toEqual([["jobLimit", "reached"], []]);
  // As it already is: nothing changed, nobody is told.
  told.mockClear();
  await call(router.agents.setAccess, { id, access: "workspace" }, { context: s.pat });
  expect(told).not.toHaveBeenCalled();
});

test("a private agent's trigger › its budget reached, its owner's push says its agent's name, and nobody else is sent one", async () => {
  const s = await setup();
  const push = await pushing(s, s.pat, s.mia);
  const own = { scope: "trigger" as const, triggerId: s.button.id, budget: { period: "month" as const, cents: 1 } };
  await call(router.spending.setBudget, own, { context: s.mia });
  await s.spend(await s.start());
  await s.start();
  await s.owner.engine.idle();
  expect(await push()).toEqual([["pat", rendered("en", "inbox.budget.push.trigger", { agent: "Orchid", count: 1 })]]);
});

test("a private agent's Job › a notice says nothing of the run it names once that run is gone, to its owner either, nor to anyone else while it is there", async () => {
  const s = await setup();
  const runId = await s.start();
  const named = { kind: "notice", notice: "jobLimit", source: { kind: "job", runId }, openedAt: "" } as const;
  const told = () => Promise.all(["pat", "mia"].map((id) => hiddenSource(s.db, named, id)));
  expect(await told()).toEqual([null, "gone"]);
  await s.db.delete(runs).where(eq(runs.id, runId));
  expect(await told()).toEqual(["gone", "gone"]);
});
