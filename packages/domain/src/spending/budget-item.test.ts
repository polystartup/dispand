import { call } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  agents,
  audit,
  modelPrices,
  pollItems,
  questions,
  runs,
  spending,
  spendingCalls,
  spendingLimits,
  stepRuns,
  triggers,
  workspaceMembers,
} from "../db/schema.ts";

import { PushSender, type PushPayload, type Send } from "../push/sender.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext } from "../runners/test-support.ts";
import { tracer } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { recordReached } from "./audit.ts";
import { chosenOf, closeRelieved, type ReachedPayload, topUp } from "./items.ts";
import { recordCall } from "./ledger.ts";
import { periodOf } from "./periods.ts";
import type { Applying } from "./scopes.ts";
import { waitingAt } from "./waits.ts";

type Owner = Awaited<ReturnType<typeof ownerContext>>;

/** A device of the owner's, subscribed now, and a sender whose pushes are recorded. */
async function device(context: Owner) {
  await call(
    router.push.subscribe,
    { endpoint: "https://push.example.com/phone", keys: { p256dh: "p256dh-key", auth: "auth-key" }, language: "en" },
    { context },
  );
  const sent: PushPayload[] = [];
  const send = vi.fn<Send>(async (_subscription, payload) => void sent.push(JSON.parse(payload) as PushPayload));
  const sender = new PushSender(context.db, context.engine, context.secrets, { subject: "mailto:push@example.com", send, windowMs: 10_000 });
  onTestFinished(() => sender.stop());
  return { sent, sender };
}

/** An agent "Mail triage" with a running Job on a harness whose model costs $1 a million tokens, and a call of `dollars` on it. */
async function spender(context: Owner) {
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  const agent = await call(router.agents.create, { name: "Mail triage", harnessId: harness.id, systemPrompt: "" }, { context });
  await context.db
    .insert(runs)
    .values({ id: "run_1", workspaceId: context.workspaceId, ownerId: context.ownerId, source: "agent", version: 1, agentId: agent.id, status: "running" });
  await context.db.insert(stepRuns).values({ id: "step_1", runId: "run_1", nodeId: "job", status: "running" });
  await context.db
    .insert(modelPrices)
    .values({ harnessId: harness.id, model: "m", inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 });
  const spend = (dollars: number) =>
    recordCall(context.db, {
      stepRunId: "step_1",
      at: new Date(),
      harness: { id: harness.id, kind: "openai-compatible" },
      model: "m",
      usage: { input: dollars * 1e6, output: 0 },
    });
  return { agent, spend };
}

/** The reach of `b` told, as the engine tells it when a call finds no room (`Engine.publish`). */
const reach = (context: Owner, b: Applying, need = 720_000) => context.db.transaction((tx) => recordReached(tx, context.workspaceId, b, need));

const notices = (context: Owner) => call(router.questions.notices, { status: "all" }, { context });
/** A budget as a paused chat's form shows it: its period kind, amount and period's end now, in the default budget time zone. */
const seen = async (context: Owner, period: "day" | "month", cents: number) => ({
  seen: { period, cents, end: (await periodOf(context.db, period, "UTC", new Date())).end },
});
const workspaceBudget = (cents: number): Applying => ({ scope: "workspace", budget: { cents, period: "month" } });

test("one item per budget and period, however many Jobs pause, pushed once with no amount", async () => {
  const context = await ownerContext();
  const { sent, sender } = await device(context);
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { spend } = await spender(context);
  await spend(9.5);
  await reach(context, workspaceBudget(1000));
  await reach(context, workspaceBudget(1000));
  await spend(0.4);
  await reach(context, workspaceBudget(1000));

  const items = (await notices(context)).filter((n) => n.notice.notice === "reached");
  expect(items).toEqual([
    expect.objectContaining({
      status: "pending",
      notice: expect.objectContaining({
        notice: "reached",
        scope: "workspace",
        period: "month",
        amounts: { limitCents: 1000, estimatedMicros: 9_500_000, subscriptionMicros: 0, reserveMicros: 720_000 },
      }),
      waiting: { jobs: 0, chats: 0, consults: 0, workflowRuns: 0, pollItems: 0, tableChanges: 0 },
    }),
  ]);
  await sender.flush();
  await sender.flush();
  // At $9.50 of $10: too little left for the next call, said as a spent budget's push says it.
  // Its badge counts the 80% warning too: it waits in the Inbox, though it sends no push.
  expect(sent).toEqual([{ text: "This workspace's monthly budget is holding its work.", count: 1, itemId: items[0]!.id, waiting: 2 }]);
});

test("it is read by whoever manages the workspace, whoever set the budget, and a former manager can't answer it", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "manager");
  const { agent, spend } = await spender(owner);
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 100 } }, { context: pat });
  await spend(1);
  await reach(owner, { scope: "agent", agentId: agent.id, budget: { cents: 100, period: "day" } });
  const [item] = await notices(pat);
  expect(item).toMatchObject({ notice: { scope: "agent", agentId: agent.id, name: "Mail triage", period: "day" } });
  expect((await notices(owner)).map((n) => n.id)).toEqual([item!.id]);

  await owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "pat"));
  await expect(call(router.questions.acknowledge, { questionId: item!.id }, { context: pat })).rejects.toThrow();
  expect((await notices(owner)).map((n) => n.id)).toEqual([item!.id]);
  expect(await notices(pat)).toEqual([]);
  await call(router.questions.acknowledge, { questionId: item!.id }, { context: owner });
  expect((await notices(owner))[0]).toMatchObject({ status: "answered", answer: { kind: "notice", action: "waited" } });
  expect(await owner.db.select({ actor: audit.actor, details: audit.details }).from(audit).where(eq(audit.action, "budget.answered"))).toEqual([
    { actor: { type: "user", userId: owner.ownerId }, details: { scope: "agent", period: "day", answer: "waited" } },
  ]);
});

test("a top-up lets the budget spend more this period only, closes its item and is recorded", async () => {
  const context = await ownerContext();
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { spend } = await spender(context);
  await spend(10);
  await reach(context, workspaceBudget(1000));

  await call(router.spending.topUp, { subject: { scope: "workspace" }, cents: 300, ...(await seen(context, "month", 1000)) }, { context });
  expect((await notices(context)).find((n) => n.notice.notice === "reached")).toMatchObject({
    status: "answered",
    answer: { kind: "notice", action: "topped-up", cents: 300 },
    answeredBy: { you: true },
  });
  expect(await call(router.spending.workspace, undefined, { context })).toMatchObject({ month: { limitMicros: 13_000_000, reached: false } });
  // Next month starts at the budget again.
  const next = await periodOf(context.db, "month", "UTC", new Date(Date.now() + 32 * 24 * 60 * 60 * 1000));
  const [row] = await context.db
    .select({ topUp: spending.topUpCents })
    .from(spending)
    .where(and(eq(spending.scope, "workspace"), eq(spending.periodStart, next.start)));
  expect(row).toBeUndefined();
  expect(await context.db.select({ actor: audit.actor, details: audit.details }).from(audit).where(eq(audit.action, "budget.answered"))).toEqual([
    { actor: { type: "user", userId: context.ownerId }, details: { scope: "workspace", period: "month", topUp: 300, answer: "topped-up" } },
  ]);

  // A member can't, nor can anyone top up a budget that isn't set.
  const mia = await personContext(context, "mia", "member");
  const month = await seen(context, "month", 1000);
  await expect(call(router.spending.topUp, { subject: { scope: "workspace" }, cents: 100, ...month }, { context: mia })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await call(router.spending.setBudget, { scope: "workspace", cents: null }, { context });
  await expect(call(router.spending.topUp, { subject: { scope: "workspace" }, cents: 100, ...month }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
});

test("a raise anywhere closes the item as raised by its setter; the reset closes it as gone on", async () => {
  const context = await ownerContext();
  const { agent, spend } = await spender(context);
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 100 } }, { context });
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  await spend(10);
  await reach(context, { scope: "agent", agentId: agent.id, budget: { cents: 100, period: "day" } });
  await reach(context, workspaceBudget(1000));
  const [byAgent, byWorkspace] = ["agent", "workspace"].map(
    (scope) => async () => (await notices(context)).find((n) => n.notice.notice === "reached" && n.notice.scope === scope)!,
  );
  expect(await byAgent!()).toMatchObject({ status: "pending" });

  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 2000 } }, { context });
  expect(await byAgent!()).toMatchObject({
    status: "answered",
    answer: { kind: "notice", action: "raised", budget: { cents: 2000, period: "day" } },
    answeredBy: { you: true },
  });
  // The workspace's is still reached: it waits for its reset.
  const open = await byWorkspace!();
  expect(open).toMatchObject({ status: "pending" });
  const end = (open.notice as { end: string }).end;
  expect(await closeRelieved(context.db, context.workspaceId, new Date(new Date(end).getTime() + 1000))).toBe(1);
  expect(await byWorkspace!()).toMatchObject({ status: "answered", answer: { kind: "notice", action: "reset" }, answeredBy: null });
  // Each closing is in the Audit, naming no content.
  const closings = await context.db.select({ id: audit.resourceId, details: audit.details }).from(audit).where(eq(audit.action, "question.answered"));
  expect(closings).toHaveLength(2);
  expect(closings).toEqual(
    expect.arrayContaining([
      { id: (await byAgent!()).id, details: { questionKind: "notice", decision: "raised", answeredBy: "person" } },
      { id: open.id, details: { questionKind: "notice", decision: "reset", answeredBy: "nobody" } },
    ]),
  );
});

test("a time-zone change that joins a reached day to the one that just ended leaves one item open, topped up once", async () => {
  // The hour after London's short day of the spring clock change: UTC's day started when that one did.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-03-28T22:30:00Z") });
  onTestFinished(() => void vi.useRealTimers());
  const context = await ownerContext();
  const { agent, spend } = await spender(context);
  const subject = { scope: "agent", agentId: agent.id } as const;
  await call(router.spending.setTimeZone, { timeZone: "Europe/London" }, { context });
  await call(router.spending.setBudget, { ...subject, budget: { period: "day", cents: 100 } }, { context });
  const reached = async () => (await notices(context)).filter((n) => n.notice.notice === "reached");
  await spend(1);
  await reach(context, { ...subject, budget: { cents: 100, period: "day" } });
  const [ended] = await reached();
  vi.setSystemTime(new Date("2027-03-28T23:30:00Z"));
  await spend(1);
  await reach(context, { ...subject, budget: { cents: 100, period: "day" } });
  const open = async () =>
    (
      await context.db
        .select({ id: questions.id })
        .from(questions)
        .where(and(eq(questions.kind, "notice"), eq(questions.status, "pending")))
    ).map((q) => q.id);
  // Both are open: nobody has read the Inbox since the first one's reset.
  expect(await open()).toHaveLength(2);
  const current = (await open()).find((id) => id !== ended!.id)!;

  const told = vi.spyOn(context.engine, "questionChanged");
  await call(router.spending.setTimeZone, { timeZone: "UTC" }, { context });
  expect(await open()).toEqual([current]);
  expect(told).toHaveBeenCalledWith(context.workspaceId);
  expect((await reached()).find((n) => n.id === ended!.id)).toMatchObject({
    status: "answered",
    answer: { kind: "notice", action: "reset" },
    answeredBy: null,
    answeredAt: new Date("2027-03-28T23:00:00Z"),
  });
  const closings = await context.db.select({ id: audit.resourceId, details: audit.details }).from(audit).where(eq(audit.action, "question.answered"));
  expect(closings).toEqual([{ id: ended!.id, details: { questionKind: "notice", decision: "reset", answeredBy: "nobody" } }]);

  const topUpFrom = (questionId: string) =>
    context.db.transaction((tx) => topUp(tx, { workspaceId: context.workspaceId, by: context.ownerId }, subject, { cents: 100, questionId }));
  expect([await topUpFrom(current), await topUpFrom(ended!.id)]).toEqual(["done", "notPending"]);
});

test("Stem's item is any agent's: to whoever manages its budget, with its amounts, a top-up and a raise, and no word of who opened it first", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const { agent } = await spender(owner);
  await owner.db.insert(agents).values({
    id: "stem_pat",
    workspaceId: owner.workspaceId,
    ownerId: "pat",
    name: "Stem",
    harnessId: agent.harnessId,
    systemPrompt: "",
    builtIn: "assistant",
  });
  const limit = { id: "lim_pat", workspaceId: owner.workspaceId, kind: "budget", scope: "agent", agentId: "stem_pat" } as const;
  await owner.db.insert(spendingLimits).values({ ...limit, period: "day", amountCents: 500 });
  await reach(owner, { scope: "agent", agentId: "stem_pat", budget: { cents: 500, period: "day" } }, 6_000_000);
  // Not to Pat, who doesn't manage the workspace and can't top it up.
  expect(await notices(pat)).toEqual([]);
  const [item] = await notices(owner);
  expect(item).toMatchObject({ status: "pending", notice: { notice: "reached", scope: "agent", name: "Stem", period: "day", amounts: { limitCents: 500 } } });
  expect(JSON.stringify({ ...item, notice: { ...item!.notice, agentId: null } })).not.toContain("pat");
  const topUpBy = (context: Owner) =>
    call(router.spending.topUp, { subject: { scope: "agent", agentId: "stem_pat" }, cents: 100, questionId: item!.id } as never, { context });
  await expect(topUpBy(pat)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await topUpBy(owner);
  expect((await notices(owner))[0]).toMatchObject({ status: "answered", answer: { action: "topped-up", cents: 100 } });
  expect(
    await owner.db.select({ actor: audit.actor, agentId: audit.actorAgentId, details: audit.details }).from(audit).where(eq(audit.action, "budget.answered")),
  ).toMatchObject([{ actor: { type: "user", userId: owner.ownerId }, agentId: "stem_pat", details: { scope: "agent", period: "day", answer: "topped-up" } }]);
});

test("the item counts what waits and names no Job, chat or person", async () => {
  const context = await ownerContext();
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { spend } = await spender(context);
  await spend(10);
  await context.db
    .update(stepRuns)
    .set({ pendingAction: { paused: "budget", by: { scope: "workspace", period: "month" } } as never })
    .where(eq(stepRuns.id, "step_1"));
  await reach(context, workspaceBudget(1000));
  const [item] = await notices(context);
  expect(item!.waiting).toMatchObject({ jobs: 1 });
  const said = JSON.stringify(item);
  for (const named of ["run_1", "step_1", context.ownerId, "Ada"]) expect(said).not.toContain(named);
  expect(await context.db.select().from(questions).where(eq(questions.runId, "run_1"))).toEqual([]);
});

test("the item counts the waiting items of Stem's triggers as any agent's, and leaves out another person's chats", async () => {
  const context = await ownerContext();
  await personContext(context, "pat", "member");
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { agent, spend } = await spender(context);
  await spend(10);
  await context.db.insert(agents).values({
    id: "stem_pat",
    workspaceId: context.workspaceId,
    ownerId: "pat",
    name: "Stem",
    harnessId: agent.harnessId,
    systemPrompt: "",
    builtIn: "assistant",
  });
  await context.db.insert(runs).values({
    id: "run_pat",
    workspaceId: context.workspaceId,
    ownerId: "pat",
    source: "agent",
    conversationId: "run_pat",
    version: 1,
    agentId: "stem_pat",
    status: "running",
  });
  await context.db.insert(stepRuns).values({ id: "step_pat", runId: "run_pat", nodeId: "job", status: "running", start: { interactive: true } as never });
  await context.db
    .update(stepRuns)
    .set({ pendingAction: { paused: "budget", by: { scope: "workspace", period: "month" } } as never })
    .where(inArray(stepRuns.id, ["step_1", "step_pat"]));
  await context.db.insert(triggers).values({
    id: "trg_pat",
    ownerId: "pat",
    agentId: "stem_pat",
    kind: "poll",
    name: "Pat's mail",
    config: { kind: "poll", toolId: "tool_1", action: "list", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 },
  } as never);
  await context.db.insert(pollItems).values({
    id: "item_pat",
    ownerId: "pat",
    triggerId: "trg_pat",
    itemId: "m1",
    content: "{}",
    firstSeen: new Date(),
    status: "deferred",
    heldBy: { scope: "workspace", period: "month" },
    message: waitingAt({ scope: "workspace", period: "month" }),
  });
  await reach(context, workspaceBudget(1000));
  const [item] = await notices(context);
  expect(item!.waiting).toMatchObject({ jobs: 1, chats: 0, pollItems: 1 });
});

test("a trigger's budget opens its item, named by the trigger and its agent, and its push names the agent", async () => {
  const context = await ownerContext();
  const { sent, sender } = await device(context);
  const { agent } = await spender(context);
  await context.db.insert(triggers).values({
    id: "trg_mail",
    ownerId: context.ownerId,
    agentId: agent.id,
    kind: "poll",
    name: "New mail",
    config: { kind: "poll", toolId: "tool_1", action: "list", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 },
  } as never);
  await call(router.spending.setBudget, { scope: "trigger", triggerId: "trg_mail", budget: { period: "day", cents: 100 } }, { context });
  await reach(context, { scope: "trigger", triggerId: "trg_mail", name: "New mail", budget: { cents: 100, period: "day" } }, 2_000_000);

  const [item] = await notices(context);
  expect(item).toMatchObject({ notice: { scope: "trigger", triggerId: "trg_mail", name: "New mail", agentName: "Mail triage", period: "day" } });
  await sender.flush();
  expect(sent.map((p) => p.text)).toEqual(["The budget of a trigger of Mail triage is holding its work."]);
  // Its top-up, for this period only, closes it.
  await call(router.spending.topUp, { subject: { scope: "trigger", triggerId: "trg_mail" }, cents: 200, questionId: item!.id }, { context });
  expect((await notices(context))[0]).toMatchObject({ status: "answered", answer: { kind: "notice", action: "topped-up", cents: 200 } });
  expect(await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "budget.answered"))).toEqual([
    { details: { scope: "trigger", triggerId: "trg_mail", period: "day", topUp: 200, answer: "topped-up" } },
  ]);

  // A trigger's budget a person sets at or below what it spent pauses its work without an item: they decided it.
  await call(router.spending.setBudget, { scope: "trigger", triggerId: "trg_mail", budget: { period: "month", cents: 0 } }, { context });
  await reach(context, { scope: "trigger", triggerId: "trg_mail", name: "New mail", budget: { cents: 0, period: "month" } }, 2_000_000);
  expect((await notices(context)).filter((n) => n.status === "pending")).toEqual([]);
});

test("a reach with room left for its call opens no item: a top-up or a raise came first", async () => {
  const context = await ownerContext();
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { spend } = await spender(context);
  await spend(9);
  await reach(context, workspaceBudget(1000), 500_000);
  expect((await notices(context)).filter((n) => n.notice.notice === "reached")).toEqual([]);
  // The period's reach is still to be told: the next one opens its item.
  await spend(1);
  await reach(context, workspaceBudget(1000));
  expect((await notices(context)).filter((n) => n.notice.notice === "reached")).toMatchObject([{ status: "pending" }]);
});

test("a reach told after its budget was raised enough, or removed, claims nothing: the next reach opens its item", async () => {
  const context = await ownerContext();
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { spend } = await spender(context);
  await spend(10);
  // The hold read $10; a raise to $20 committed before its reach was told.
  await call(router.spending.setBudget, { scope: "workspace", cents: 2000 }, { context });
  await reach(context, workspaceBudget(1000));
  const reached = async () => (await notices(context)).filter((n) => n.notice.notice === "reached");
  expect(await reached()).toEqual([]);
  await spend(10);
  await reach(context, workspaceBudget(2000));
  expect(await reached()).toMatchObject([{ status: "pending", notice: { budgetCents: 2000 } }]);

  const other = await ownerContext();
  await call(router.spending.setBudget, { scope: "workspace", cents: null }, { context: other });
  await reach(other, workspaceBudget(1000));
  expect(await notices(other)).toEqual([]);
});

test("a budget a person sets at $0 pauses its work without an item: they decided it; raised, its next reach opens one", async () => {
  const context = await ownerContext();
  await call(router.spending.setBudget, { scope: "workspace", cents: 0 }, { context });
  await reach(context, workspaceBudget(0));
  expect(await notices(context)).toEqual([]);

  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { spend } = await spender(context);
  await spend(10);
  await reach(context, workspaceBudget(1000));
  expect((await notices(context)).filter((n) => n.notice.notice === "reached")).toMatchObject([{ status: "pending" }]);
});

test("members read who answered a reached budget's item and what they chose, until its period ends", async () => {
  const context = await ownerContext();
  const ana = await personContext(context, "ana", "manager");
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { spend } = await spender(context);
  const chosen = (now?: Date) => chosenOf(context.db, context.workspaceId, { scope: "workspace", period: "month" }, now);
  await spend(10);
  await reach(context, workspaceBudget(1000));
  // Nothing while it waits.
  expect(await chosen()).toBeNull();
  const item = (await notices(context)).find((n) => n.notice.notice === "reached")!;
  await call(router.questions.acknowledge, { questionId: item.id }, { context: ana });
  expect(await chosen()).toMatchObject({ name: "ana", answer: { kind: "notice", action: "waited" }, period: "month" });
  await context.db.update(questions).set({ status: "pending", answer: null, answeredBy: null }).where(eq(questions.id, item.id));
  await call(router.spending.topUp, { subject: { scope: "workspace" }, cents: 500, questionId: item.id }, { context: ana });
  expect(await chosen()).toMatchObject({ name: "ana", answer: { kind: "notice", action: "topped-up", cents: 500 } });
  expect(await chosen(new Date(new Date((item.notice as { end: string }).end).getTime() + 1000))).toBeNull();
  // Once they left the workspace, their choice isn't said, nor their name.
  await context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "ana"));
  expect(await chosen()).toBeNull();
  expect((await notices(context)).find((n) => n.id === item.id)).toMatchObject({ status: "answered", answeredBy: null });
});

/** The reach of `b` told for run `runId`'s hold, as the engine tells it (`Engine.publish`). */
const reachFor = (context: Owner, b: Applying, runId: string, need = 720_000) =>
  context.db.transaction((tx) => recordReached(tx, context.workspaceId, b, need, { runId }));
const reachedItems = async (context: Owner) => (await notices(context)).filter((n) => n.notice.notice === "reached");

test("a reach after a top-up too small for it opens a new item, with exactly one new push", async () => {
  const context = await ownerContext();
  const { sent, sender } = await device(context);
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { spend } = await spender(context);
  await spend(10);
  await reach(context, workspaceBudget(1000));
  const [first] = await reachedItems(context);
  await sender.flush();
  // Spent, its push says what one with too little left says (the first test's $9.50 of $10): never whether it was spent.
  expect(sent.map((p) => p.text)).toEqual(["This workspace's monthly budget is holding its work."]);

  // $1 more, from its item: the next call still needs more than that.
  await call(router.spending.topUp, { subject: { scope: "workspace" }, cents: 100, questionId: first!.id }, { context });
  await spend(1);
  await reach(context, workspaceBudget(1000));
  const items = await reachedItems(context);
  expect(items.map((i) => i.status)).toEqual(["pending", "answered"]);
  expect(items[0]!.notice).toMatchObject({ amounts: { limitCents: 1100 } });
  await sender.flush();
  await sender.flush();
  expect(sent.map((p) => p.itemId)).toEqual([first!.id, items[0]!.id]);
  // Told again while it is open: it grows, with no other item or push.
  await reach(context, workspaceBudget(1000));
  expect(await reachedItems(context)).toHaveLength(2);
});

test("a top-up from an item another manager answered meanwhile, or another period's, is refused and says who answered: never twice", async () => {
  const context = await ownerContext();
  const pat = await personContext(context, "pat", "manager");
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { spend } = await spender(context);
  await spend(10);
  await reach(context, workspaceBudget(1000));
  const [item] = await reachedItems(context);
  const topUpBy = (by: Owner) => call(router.spending.topUp, { subject: { scope: "workspace" }, cents: 200, questionId: item!.id }, { context: by });
  // Both at once: one tops it up.
  const answers = await Promise.allSettled([topUpBy(pat), topUpBy(context)]);
  expect(answers.filter((a) => a.status === "fulfilled")).toHaveLength(1);
  await expect(topUpBy(context)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "questions.answer.answeredBy" } });
  expect(await call(router.spending.workspace, undefined, { context })).toMatchObject({ month: { limitMicros: 12_000_000 } });
});

test("a top-up from its item is refused once another manager made its budget monthly, and credits no period", async () => {
  const context = await ownerContext();
  const { agent, spend } = await spender(context);
  const subject = { scope: "agent" as const, agentId: agent.id };
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 100 } }, { context });
  await spend(1);
  await reach(context, { ...subject, budget: { cents: 100, period: "day" } });
  const [item] = await reachedItems(context);
  const ana = await personContext(context, "ana", "manager");
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "month", cents: 100 } }, { context: ana });
  // "Let it spend $5 more today", from the day's item.
  await expect(call(router.spending.topUp, { subject, cents: 500, questionId: item!.id }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  const credited = await context.db.select({ topUp: spending.topUpCents }).from(spending).where(eq(spending.agentId, agent.id));
  expect(credited.filter((r) => r.topUp !== 0)).toEqual([]);
});

test("a top-up from what a form showed is refused once its budget changed: bound to nothing, another period, amount or kind", async () => {
  const context = await ownerContext();
  const { agent, spend } = await spender(context);
  const subject = { scope: "agent" as const, agentId: agent.id };
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 100 } }, { context });
  await spend(1);
  const day = await seen(context, "day", 100);
  await expect(call(router.spending.topUp, { subject, cents: 100 } as never, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  // Yesterday, as a form left open past midnight shows it; another amount.
  const yesterday = { seen: { ...day.seen, end: new Date(day.seen.end.getTime() - 24 * 60 * 60 * 1000) } };
  for (const stale of [yesterday, { seen: { ...day.seen, cents: 200 } }])
    await expect(call(router.spending.topUp, { subject, cents: 100, ...stale }, { context })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "This budget changed since you saw it: read it again before topping it up.",
    });
  // Made monthly meanwhile: refused, and no period is credited.
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "month", cents: 100 } }, { context });
  await expect(call(router.spending.topUp, { subject, cents: 100, ...day }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  const rows = () => context.db.select({ period: spending.period, topUp: spending.topUpCents }).from(spending).where(eq(spending.agentId, agent.id));
  expect((await rows()).filter((r) => r.topUp !== 0)).toEqual([]);
  // As the form shows it now: this month's.
  await call(router.spending.topUp, { subject, cents: 100, ...(await seen(context, "month", 100)) }, { context });
  expect((await rows()).filter((r) => r.topUp !== 0)).toEqual([{ period: "month", topUp: 100 }]);
});

test("a top-up that waited past its period's reset is refused, as its clock is read again under the period's lock", async () => {
  const context = await ownerContext();
  const { agent, spend } = await spender(context);
  const subject = { scope: "agent" as const, agentId: agent.id };
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 100 } }, { context });
  await spend(1);
  const { seen: day } = await seen(context, "day", 100);
  // Its period is found at the first read; by the time it holds the lock, the day has ended.
  const times = [new Date()];
  const clock = () => times.shift() ?? day.end;
  const at = { workspaceId: context.workspaceId, by: context.ownerId };
  expect(await context.db.transaction((tx) => topUp(tx, at, subject, { cents: 100, seen: day }, clock))).toBe("changed");
  expect(await context.db.transaction((tx) => topUp(tx, at, subject, { cents: 100, seen: day }))).toBe("done");
});

test("an item muted after its month ended mutes nothing new: its month is its period's, not the click's", async () => {
  const context = await ownerContext();
  const { agent, spend } = await spender(context);
  const b: Applying = { scope: "agent", agentId: agent.id, budget: { cents: 100, period: "day" } };
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 100 } }, { context });
  // Reached 40 days ago: last month's item, still open after its reset.
  const before = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  await context.db.transaction((tx) => recordReached(tx, context.workspaceId, b, 9_000_000, { now: before }));
  // Muted from a page read before the reset: no Inbox read since has closed it as reset.
  const [item] = await context.db.select({ id: questions.id }).from(questions).where(eq(questions.kind, "notice"));
  await call(router.questions.mute, { questionId: item!.id }, { context });
  const [muted] = await context.db.select({ answer: questions.answer }).from(questions).where(eq(questions.id, item!.id));
  expect(new Date((muted!.answer as { until: string }).until).getTime()).toBeLessThan(Date.now());
  // This month's reach is told.
  await spend(1);
  await reach(context, b);
  expect(await reachedItems(context)).toHaveLength(2);
});

test("a raise closes the item in its own write, and the period's next reach opens a new one", async () => {
  const context = await ownerContext();
  const { agent, spend } = await spender(context);
  const agentBudget = (cents: number): Applying => ({ scope: "agent", agentId: agent.id, budget: { cents, period: "day" } });
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 100 } }, { context });
  await spend(1);
  await reach(context, agentBudget(100));
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 200 } }, { context });
  expect((await context.db.select({ status: questions.status }).from(questions)).map((q) => q.status)).toEqual(["answered"]);
  await spend(1);
  await reach(context, agentBudget(200));
  expect((await reachedItems(context)).map((i) => [i.status, i.answer?.action ?? null])).toEqual([
    ["pending", null],
    ["answered", "raised"],
  ]);
});

test("a muted item closes as waited, writes budget.answered as muted, and its budget opens no item this month", async () => {
  const context = await ownerContext();
  const { sent, sender } = await device(context);
  const { agent, spend } = await spender(context);
  const agentBudget = (cents: number): Applying => ({ scope: "agent", agentId: agent.id, budget: { cents, period: "day" } });
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 100 } }, { context });
  await spend(1);
  await reach(context, agentBudget(100));
  const [item] = await reachedItems(context);
  await sender.flush();
  await call(router.questions.mute, { questionId: item!.id }, { context });
  const [muted] = await reachedItems(context);
  expect(muted).toMatchObject({ status: "answered", answer: { kind: "notice", action: "muted" } });
  expect(await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "budget.answered"))).toEqual([
    { details: { scope: "agent", period: "day", answer: "muted" } },
  ]);

  // Raised, then reached again this month: told in the Audit only, with no item or push.
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 200 } }, { context });
  await spend(1);
  expect(await reach(context, agentBudget(200))).toBe(true);
  expect(await reachedItems(context)).toHaveLength(1);
  await sender.flush();
  expect(sent).toHaveLength(1);
  const until = new Date((muted!.answer as { until: string }).until);
  // Once its month has ended, a reach opens its item again.
  await context.db.transaction((tx) => recordReached(tx, context.workspaceId, agentBudget(200), 9_000_000, { now: new Date(until.getTime() + 1000) }));
  expect(await reachedItems(context)).toHaveLength(2);
});

test("only an agent's or a trigger's item can be muted, by whoever manages the workspace", async () => {
  const context = await ownerContext();
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { spend } = await spender(context);
  await spend(10);
  await reach(context, workspaceBudget(1000));
  const [item] = await reachedItems(context);
  await expect(call(router.questions.mute, { questionId: item!.id }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const mia = await personContext(context, "mia", "member");
  await expect(call(router.questions.mute, { questionId: item!.id }, { context: mia })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await reachedItems(context))[0]).toMatchObject({ status: "pending" });
});

test("a person's own chat or button Job paused after the item closed opens it again, once per person and period, naming no one", async () => {
  const context = await ownerContext();
  const { sent, sender } = await device(context);
  await personContext(context, "pat", "member");
  await personContext(context, "mia", "member");
  await personContext(context, "zoe", "member");
  await personContext(context, "lee", "member");
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { agent, spend } = await spender(context);
  const run = async (id: string, ownerId: string, chat: boolean, agentId = agent.id) => {
    await context.db.insert(runs).values({
      id,
      workspaceId: context.workspaceId,
      ownerId,
      source: "agent",
      version: 1,
      agentId,
      status: "running",
      ...(chat ? { conversationId: id } : { cause: { kind: "user", depth: 0 } }),
    });
    await context.db
      .insert(stepRuns)
      .values({ id: `step_${id}`, runId: id, nodeId: "job", status: "running", ...(chat ? { start: { interactive: true } as never } : {}) });
  };
  await spend(10);
  // While its item is open, or before one ever opened, a hold opens no other.
  await run("chat_pat", "pat", true);
  await reachFor(context, workspaceBudget(1000), "chat_pat");
  await reachFor(context, workspaceBudget(1000), "chat_pat");
  const [first] = await reachedItems(context);
  await sender.flush();
  await call(router.questions.acknowledge, { questionId: first!.id }, { context });

  // As the engine tells it, within the trace of the conversation that paused.
  const telemetry = await captureTelemetry();
  onTestFinished(telemetry.stop);
  await tracer("test").startActiveSpan("job", async (span) => {
    await reachFor(context, workspaceBudget(1000), "chat_pat");
    span.end();
  });
  await run("chat_pat_2", "pat", true);
  await reachFor(context, workspaceBudget(1000), "chat_pat_2");
  let items = await reachedItems(context);
  expect(items).toHaveLength(2);
  // Pat's conversation is Pat's: the owner learns only that one paused, and since when.
  expect(items[0]).toMatchObject({ status: "pending", notice: { reopened: { kind: "private", since: expect.any(String) } } });
  expect(Object.keys((items[0]!.notice as ReachedPayload).reopened!).sort()).toEqual(["kind", "since"]);
  expect(JSON.stringify(items[0])).not.toMatch(/chat_pat|"pat"|step_|Writer/);
  await sender.flush();

  // Another person's button Job: once more. A Job a schedule started: none.
  await call(router.questions.acknowledge, { questionId: items[0]!.id }, { context });
  await run("job_mia", "mia", false);
  await reachFor(context, workspaceBudget(1000), "job_mia");
  await reachFor(context, workspaceBudget(1000), "run_1");
  items = await reachedItems(context);
  expect(items.map((i) => i.notice.notice === "reached" && i.notice.reopened?.kind)).toEqual(["job", "private", undefined]);
  await sender.flush();
  // A Job of Stem's a person started, in no conversation, is the workspace's, as any agent's.
  await call(router.questions.acknowledge, { questionId: items[0]!.id }, { context });
  await context.db.insert(agents).values({
    id: "agent_stem",
    workspaceId: context.workspaceId,
    ownerId: "mia",
    name: "Stem",
    harnessId: agent.harnessId,
    systemPrompt: "",
    builtIn: "assistant",
  });
  await run("stem_job_zoe", "zoe", false, "agent_stem");
  await reachFor(context, workspaceBudget(1000), "stem_job_zoe");
  expect((await reachedItems(context))[0]).toMatchObject({ status: "pending", notice: { reopened: { kind: "job" } } });
  await sender.flush();
  expect(sent).toHaveLength(4);
  // What a private conversation consulted, held while the conversation itself isn't, is told in the same words.
  await run("chat_lee", "lee", true);
  await call(router.questions.acknowledge, { questionId: (await reachedItems(context))[0]!.id }, { context });
  await context.db.insert(runs).values({
    id: "run_lee_asked",
    workspaceId: context.workspaceId,
    ownerId: "lee",
    source: "agent",
    version: 1,
    agentId: agent.id,
    status: "running",
    conversationId: "chat_lee",
    cause: { kind: "consult", questionId: "q_lee", jobId: "chat_lee", depth: 1 },
  });
  await reachFor(context, workspaceBudget(1000), "run_lee_asked");
  const [asking] = await reachedItems(context);
  expect(asking).toMatchObject({ status: "pending", notice: { reopened: { kind: "private" } } });
  expect(JSON.stringify(asking)).not.toMatch(/lee|Mail triage/);
  // Nor does the Audit name whose, or which: not by its trace either.
  const asked = await context.db
    .select({ details: audit.details, ownerId: audit.ownerId, jobId: audit.jobId, traceId: audit.traceId })
    .from(audit)
    .where(eq(audit.action, "question.asked"));
  expect(asked).toEqual(
    Array.from({ length: 4 }, () => ({ details: { questionKind: "notice", scope: "workspace" }, ownerId: null, jobId: null, traceId: null })),
  );
});

test("an item opened again for a manager's own private chat says so to them, and to the others only that a private conversation paused, as each may read it now", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "manager");
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context: pat });
  const { agent, spend } = await spender(owner);
  await spend(10);
  await reach(owner, workspaceBudget(1000));
  const [first] = await reachedItems(pat);
  await call(router.questions.acknowledge, { questionId: first!.id }, { context: pat });
  const chat = async (id: string) => {
    await owner.db
      .insert(runs)
      .values({ id, workspaceId: owner.workspaceId, ownerId: "pat", source: "agent", conversationId: id, version: 1, agentId: agent.id, status: "running" });
    await owner.db.insert(stepRuns).values({ id: `step_${id}`, runId: id, nodeId: "job", status: "running", start: { interactive: true } as never });
  };
  await chat("chat_pat");
  await reachFor(owner, workspaceBudget(1000), "chat_pat");
  const reopened = async (context: Owner) => (await reachedItems(context))[0]!;
  expect(await reopened(pat)).toMatchObject({ status: "pending", notice: { reopened: { kind: "chat" } } });
  // The period's figures as first told: its first reach, and no cost of the chat's next call.
  expect((await reopened(pat)).notice).toMatchObject({ reachedAt: (first!.notice as { reachedAt: string }).reachedAt, amounts: { reserveMicros: null } });
  expect(await reopened(owner)).toMatchObject({ status: "pending", notice: { reopened: { kind: "private" } } });
  expect(JSON.stringify((await reopened(owner)).notice)).not.toMatch(/chat_pat|"pat"/);
  const share = (sharedAt: Date | null) => owner.db.update(runs).set({ sharedAt }).where(eq(runs.id, "chat_pat"));
  await share(new Date());
  expect(await reopened(owner)).toMatchObject({ notice: { reopened: { kind: "chat" } } });
  await share(null);
  // Still once per person: Pat's next chat this period opens nothing more.
  await call(router.questions.acknowledge, { questionId: (await reopened(owner)).id }, { context: owner });
  await chat("chat_pat_2");
  await reachFor(owner, workspaceBudget(1000), "chat_pat_2");
  expect(await reachedItems(owner)).toHaveLength(2);
  // Deleted since, whether it was private is gone with it: nothing of it is said.
  await owner.db.delete(runs).where(eq(runs.id, "chat_pat"));
  for (const context of [owner, pat]) expect((await reopened(context)).notice).not.toHaveProperty("reopened");
});

test("an open item lists every other limit on its work, the reached ones among them, and the trigger spending most, Stem's as any agent's", async () => {
  const context = await ownerContext();
  await personContext(context, "pat", "member");
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { agent, spend } = await spender(context);
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 100 } }, { context });
  await spend(10);
  // Its Job held at the agent's budget (not its limit per Job), whose next call the workspace's has no room for either.
  await call(router.spending.setJobLimit, { scope: "workspace", cents: 100_000 }, { context });
  await context.db
    .update(stepRuns)
    .set({ harnessId: agent.harnessId, pendingAction: { paused: "budget", need: 720_000, by: { scope: "agent", id: agent.id, period: "day" } } as never })
    .where(eq(stepRuns.id, "step_1"));
  await reach(context, { scope: "agent", agentId: agent.id, budget: { cents: 100, period: "day" } });
  await reach(context, workspaceBudget(1000));
  await context.db.insert(triggers).values({
    id: "trg_mail",
    ownerId: context.ownerId,
    agentId: agent.id,
    kind: "poll",
    name: "New mail",
    config: { kind: "poll", toolId: "tool_1", action: "list", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 },
  } as never);
  const ledger = (id: string, micros: number, over: Partial<typeof spendingCalls.$inferInsert>) => ({
    id,
    workspaceId: context.workspaceId,
    at: new Date(),
    runId: "run_gone",
    stepRunId: "step_gone",
    model: "m",
    inputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 1,
    costMicros: micros,
    ...over,
  });
  await context.db.insert(spendingCalls).values([
    ledger("c_mail", 3_000_000, { agentId: agent.id, agentName: "Mail triage", triggerId: "trg_mail", triggerName: "New mail" }),
    // Its Jobs before a rename kept the old name: one trigger, $5 in all, ahead of another's $4.
    ledger("c_mail_before", 2_000_000, { agentId: agent.id, agentName: "Mail triage", triggerId: "trg_mail", triggerName: "Old mail" }),
    ledger("c_digest", 4_000_000, { agentId: agent.id, agentName: "Mail triage", triggerId: "trg_digest", triggerName: "Digest" }),
    ledger("c_stem", 6_000_000, { agentId: "agent_stem", agentName: "Stem", triggerId: "trg_stem", triggerName: "Morning mail" }),
  ]);

  const items = await reachedItems(context);
  const byScope = (scope: string) => items.find((i) => i.notice.notice === "reached" && i.notice.scope === scope)!;
  expect(byScope("agent")).toMatchObject({
    others: [{ scope: "workspace", period: "month", reached: true, limitMicros: 10_000_000, leftMicros: 0 }],
    topTrigger: { name: "New mail", deleted: false, spentMicros: 5_000_000 },
  });
  expect(byScope("workspace")).toMatchObject({
    others: [{ scope: "agent", agentId: agent.id, name: "Mail triage", period: "day", reached: true }],
    topTrigger: { name: "Morning mail", spentMicros: 6_000_000 },
  });
  // Answered, it says only what it was.
  await call(router.questions.acknowledge, { questionId: byScope("agent").id }, { context });
  const answered = (await reachedItems(context)).find((i) => i.notice.notice === "reached" && i.notice.scope === "agent");
  expect(answered).not.toHaveProperty("others");
});

test("a raise still at or below the spend closes the item and opens no other: its pause is its setter's decision", async () => {
  const context = await ownerContext();
  const { agent, spend } = await spender(context);
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 100 } }, { context });
  await spend(2);
  await reach(context, { scope: "agent", agentId: agent.id, budget: { cents: 100, period: "day" } });
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 150 } }, { context });
  await reach(context, { scope: "agent", agentId: agent.id, budget: { cents: 150, period: "day" } });
  expect((await reachedItems(context)).map((i) => [i.status, i.answer?.action ?? null])).toEqual([["answered", "raised"]]);
});

test("a reach that finds the item of a budget since raised closes it as raised and opens its own; a top-up from it is refused", async () => {
  const context = await ownerContext();
  const { agent, spend } = await spender(context);
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 100 } }, { context });
  await spend(1);
  await reach(context, { scope: "agent", agentId: agent.id, budget: { cents: 100, period: "day" } });
  const [stale] = await reachedItems(context);
  // Raised to $2, its write letting the period go, before anything closed that item.
  await context.db
    .update(spendingLimits)
    .set({ amountCents: 200 })
    .where(and(eq(spendingLimits.agentId, agent.id), eq(spendingLimits.kind, "budget")));
  await context.db.update(spending).set({ reachedAt: null }).where(eq(spending.agentId, agent.id));
  await expect(
    call(router.spending.topUp, { subject: { scope: "agent", agentId: agent.id }, cents: 100, questionId: stale!.id }, { context }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await spend(1);
  await reach(context, { scope: "agent", agentId: agent.id, budget: { cents: 200, period: "day" } });
  expect((await reachedItems(context)).map((i) => [i.status, i.answer?.action ?? null, (i.notice as { budgetCents: number }).budgetCents])).toEqual([
    ["pending", null, 200],
    ["answered", "raised", 100],
  ]);
});
