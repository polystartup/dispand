import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { reviewSignals } from "../assistant/review.ts";
import { sweepAudit } from "../audit/sweep.ts";
import { audit, modelPrices, organizations, questions, runs, spending, stepRuns, user, workspaceMembers, workspaces } from "../db/schema.ts";
import { PushSender, type Send } from "../push/sender.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { type NoticePayload, openUpgradeNotices } from "./items.ts";
import { recordCall } from "./ledger.ts";

type Owner = Awaited<ReturnType<typeof ownerContext>>;
const DAY = 24 * 60 * 60 * 1000;

/** Marks the workspace as one that existed when budgets came, `ago` before `now`. */
const upgrade = (context: Owner, now: Date, ago = DAY, workspaceId = context.workspaceId) =>
  context.db
    .update(workspaces)
    .set({ budgetsSince: new Date(now.getTime() - ago) })
    .where(eq(workspaces.id, workspaceId));

const notices = (context: Owner) => call(router.questions.notices, { status: "all" }, { context });

/** A device of the owner's, subscribed now, and a sender whose pushes are recorded. */
async function device(context: Owner) {
  await call(
    router.push.subscribe,
    { endpoint: "https://push.example.com/phone", keys: { p256dh: "p256dh-key", auth: "auth-key" }, language: "en" },
    { context },
  );
  const send = vi.fn<Send>(async () => {});
  const sender = new PushSender(context.db, context.engine, context.secrets, { subject: "mailto:push@example.com", send, windowMs: 10_000 });
  onTestFinished(() => sender.stop());
  return { send, sender };
}

/** A running Job with one step on a cloud harness whose model `m` costs $1 per million tokens, and a call of `dollars` on it. */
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
      usage: { input: dollars * 1_000_000, output: 0 },
    });
  return { agent, spend };
}

test("a notice has no run: it is listed, counted by the bell and outlives every Job", async () => {
  const context = await ownerContext();
  const now = new Date();
  await upgrade(context, now);
  await context.db
    .insert(runs)
    .values({ id: "run_1", workspaceId: context.workspaceId, ownerId: context.ownerId, source: "agent", version: 1, status: "running" });
  expect(await openUpgradeNotices(context.db, now)).toBe(1);

  const [notice] = await notices(context);
  expect(notice).toMatchObject({
    kind: "notice",
    status: "pending",
    notice: { kind: "notice", notice: "upgrade", budgetCents: 5000, jobLimitCents: 500 },
    answer: null,
  });
  expect(await call(router.questions.count, undefined, { context })).toEqual({ count: 1 });
  // Never one of the run-bound items `list` reads.
  expect(await call(router.questions.list, { status: "all" }, { context })).toEqual([]);

  await context.db.delete(runs);
  expect(await notices(context)).toEqual([notice]);
  expect(await call(router.questions.count, undefined, { context })).toEqual({ count: 1 });
});

test("the upgrade notice opens once per upgraded workspace, with no push, also after a restart", async () => {
  const context = await ownerContext();
  const now = new Date();
  const { send, sender } = await device(context);
  await upgrade(context, now);

  expect(await openUpgradeNotices(context.db, now)).toBe(1);
  // A restart opens none again, acknowledged or not.
  expect(await openUpgradeNotices(context.db, now)).toBe(0);
  const [notice] = await notices(context);
  await call(router.questions.acknowledge, { questionId: notice!.id }, { context });
  expect(await openUpgradeNotices(context.db, now)).toBe(0);
  expect(await context.db.select().from(questions)).toHaveLength(1);

  await sender.flush();
  expect(send).not.toHaveBeenCalled();
  // Opened by the scheduler, kinds only.
  expect(
    await context.db
      .select({ actor: audit.actor, details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, "question.asked"), eq(audit.resourceId, notice!.id))),
  ).toEqual([{ actor: { type: "scheduler" }, details: { questionKind: "notice", scope: "workspace" } }]);
});

test("it names the limits in force, and never opens for a budget a person set or removed, or a workspace made later", async () => {
  const owner = await ownerContext();
  const now = new Date();
  // Made after budgets came: no budgets_since, so it is asked for its budget where it starts spending.
  expect(await openUpgradeNotices(owner.db, now)).toBe(0);

  const { a, b } = await secondWorkspace(owner);
  await upgrade(owner, now, DAY, "ws_b");
  await call(router.spending.setBudget, { scope: "workspace", cents: 9000 }, { context: b });
  expect(await openUpgradeNotices(owner.db, now)).toBe(0);
  await call(router.spending.setBudget, { scope: "workspace", cents: null }, { context: b });
  expect(await openUpgradeNotices(owner.db, now)).toBe(0);

  // Its limit per Job changed, its budget untouched: told, with the limit in force.
  await upgrade(owner, now);
  await call(router.spending.setJobLimit, { scope: "workspace", cents: 800 }, { context: a });
  expect(await openUpgradeNotices(owner.db, now)).toBe(1);
  expect(await notices(a)).toEqual([expect.objectContaining({ notice: { kind: "notice", notice: "upgrade", budgetCents: 5000, jobLimitCents: 800 } })]);
  expect(await notices(b)).toEqual([]);
});

test("another workspace's notice is never listed, counted, acknowledged or pushed there", async () => {
  const owner = await ownerContext();
  const now = new Date();
  const { a, b } = await secondWorkspace(owner);
  const { send, sender } = await device(a);
  await upgrade(owner, now, DAY, "ws_b");
  expect(await openUpgradeNotices(owner.db, now)).toBe(1);
  const [notice] = await notices(b);

  expect(await notices(a)).toEqual([]);
  expect(await call(router.questions.count, undefined, { context: a })).toEqual({ count: 0 });
  await expect(call(router.questions.acknowledge, { questionId: notice!.id }, { context: a })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await sender.flush();
  expect(send).not.toHaveBeenCalled();
});

test("an upgrade is told only within its organization's Audit retention, so a swept notice never opens again", async () => {
  const context = await ownerContext();
  const now = new Date();
  await context.db.update(organizations).set({ auditRetentionDays: 1 });
  await upgrade(context, now, 2 * DAY);
  expect(await openUpgradeNotices(context.db, now)).toBe(0);

  await upgrade(context, now, DAY / 2);
  expect(await openUpgradeNotices(context.db, now)).toBe(1);
  const [notice] = await notices(context);
  await call(router.questions.acknowledge, { questionId: notice!.id }, { context });
  // Its month over and a day past: the closed notice goes with its spending row.
  const later = new Date(now.getTime() + 40 * DAY);
  await sweepAudit(context.db, later);
  expect(await context.db.select().from(questions)).toEqual([]);
  expect(await openUpgradeNotices(context.db, later)).toBe(0);
});

test("a notice is the workspace's: each of those who manage it reads, counts and may answer it, no member does, and the first answer settles it for all", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "manager");
  const mia = await personContext(owner, "mia", "member");
  const now = new Date();
  await upgrade(owner, now);
  await openUpgradeNotices(owner.db, now);
  const [notice] = await notices(owner);
  expect((await notices(pat)).map((n) => n.id)).toEqual([notice!.id]);
  expect(await notices(mia)).toEqual([]);

  // The owner's bell, open meanwhile, clears as Pat answers.
  const abort = new AbortController();
  const bell = await call(router.questions.stream, undefined, { context: owner, signal: abort.signal });
  onTestFinished(() => abort.abort());
  expect((await bell.next()).value).toEqual({ count: 1, permissions: expect.any(Array) });
  expect(await call(router.questions.count, undefined, { context: mia })).toEqual({ count: 0 });
  const acknowledge = (context: Owner) => call(router.questions.acknowledge, { questionId: notice!.id }, { context });
  // Both at once: one answer, and one Audit row.
  const answers = await Promise.allSettled([acknowledge(pat), acknowledge(owner)]);
  expect(answers.filter((a) => a.status === "fulfilled")).toHaveLength(1);
  const first = answers[0].status === "fulfilled" ? pat : owner;
  const second = first === pat ? owner : pat;
  expect((await bell.next()).value).toEqual({ count: 0, permissions: expect.any(Array) });
  const [{ name }] = (await owner.db.select({ name: user.name }).from(user).where(eq(user.id, first.ownerId))) as [{ name: string }];
  await expect(acknowledge(second)).rejects.toMatchObject({
    code: "CONFLICT",
    message: `Already answered by ${name}.`,
    data: { key: "questions.answer.answeredBy", values: { name } },
  });
  expect((await notices(first))[0]).toMatchObject({ status: "answered", answeredBy: { you: true, name } });
  expect((await notices(second))[0]).toMatchObject({ status: "answered", answeredBy: { you: false, name } });
  expect(await owner.db.select({ id: audit.id }).from(audit).where(eq(audit.action, "question.answered"))).toHaveLength(1);
});

test("80% opens one notice a month, with no push, and writes budget.warned; an agent's budget opens none", async () => {
  const context = await ownerContext();
  const { send, sender } = await device(context);
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { agent, spend } = await spender(context);
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "month", cents: 100 } }, { context });

  // Past its agent's budget, but under 80% of the workspace's.
  await spend(7);
  expect(await notices(context)).toEqual([]);
  await spend(1.5);
  await spend(0.5);
  const told = await notices(context);
  expect(told).toEqual([
    expect.objectContaining({
      status: "pending",
      notice: expect.objectContaining({ notice: "warned", limitCents: 1000, estimatedMicros: 8_500_000, subscriptionMicros: 0, timeZone: "UTC" }),
    }),
  ]);
  const { start, end } = told[0]!.notice as { start: string; end: string };
  expect(new Date(start).getUTCDate()).toBe(1);
  expect(new Date(end).getTime()).toBeGreaterThan(Date.now());

  expect(await context.db.select({ actor: audit.actor, details: audit.details }).from(audit).where(eq(audit.action, "budget.warned"))).toEqual([
    { actor: { type: "scheduler" }, details: { scope: "workspace", period: "month", limit: 1000, spent: 850, subscriptionUse: 0 } },
  ]);
  await sender.flush();
  expect(send).not.toHaveBeenCalled();
});

test("a month that passes 80% and its whole budget in one call, a step held at it, still opens its one 80% notice", async () => {
  const context = await ownerContext();
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  const { spend } = await spender(context);
  await context.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "start", paused: "budget", need: 2_000_000, by: { scope: "workspace", period: "month" } } as never })
    .where(eq(stepRuns.id, "step_1"));
  await spend(10.5);
  await spend(1);
  expect((await notices(context)).map((n) => n.notice.notice)).toEqual(["warned"]);
});

test("acknowledging a notice records the person as its actor; a Job can't, and nobody acknowledges it twice", async () => {
  const context = await ownerContext();
  const now = new Date();
  await upgrade(context, now);
  await openUpgradeNotices(context.db, now);
  const [notice] = await notices(context);

  const job = { ...context, job: await jobIdentity(context) };
  await expect(call(router.questions.acknowledge, { questionId: notice!.id }, { context: job })).rejects.toMatchObject({ code: "FORBIDDEN" });
  // Answered only by acknowledging: never as a run's question.
  await expect(
    call(router.questions.answer, { questionId: notice!.id, answer: { kind: "confirm-outputs", confirmed: true } }, { context }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });

  await call(router.questions.acknowledge, { questionId: notice!.id }, { context });
  expect((await notices(context))[0]).toMatchObject({
    status: "answered",
    answer: { kind: "notice", action: "acknowledged" },
    answeredBy: { you: true, name: expect.any(String) },
  });
  expect(await call(router.questions.count, undefined, { context })).toEqual({ count: 0 });
  expect(
    await context.db
      .select({ actor: audit.actor, details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, "question.answered"), eq(audit.resourceId, notice!.id))),
  ).toEqual([{ actor: { type: "user", userId: context.ownerId }, details: { questionKind: "notice", decision: "acknowledged", answeredBy: "person" } }]);
  await expect(call(router.questions.acknowledge, { questionId: notice!.id }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
});

test("a notice of any kind, closed or open, is read by whoever manages the workspace: not once they lost the role, and again once it is back", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "manager");
  const { sender, send } = await device(pat);
  const { agent } = await spender(owner);
  const period = { start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z", timeZone: "UTC" };
  const spent = { estimatedMicros: 9_000_000, subscriptionMicros: 0 };
  const reached = {
    kind: "notice",
    notice: "reached",
    period: "month",
    ...period,
    reachedAt: period.start,
    budgetCents: 900,
    amounts: { limitCents: 900, reserveMicros: null, ...spent },
  } as const;
  const jobLimit = { kind: "notice", notice: "jobLimit", agentName: "Mail triage", openedAt: period.start } as const;
  // Every kind a notice has: a new one fails to compile until it is here. An export's and an import's are each member's own (`exports/export.test.ts`, `imports/run.test.ts`), and an access item its person's (`engine/trigger-hold.test.ts`).
  const every: { [K in Exclude<NoticePayload["notice"], "exported" | "imported" | "accessHeld">]: Extract<NoticePayload, { notice: K }>[] } = {
    upgrade: [{ kind: "notice", notice: "upgrade", budgetCents: 5000, jobLimitCents: 500 }],
    warned: [{ kind: "notice", notice: "warned", ...period, limitCents: 1000, ...spent }],
    reached: [
      { ...reached, scope: "workspace" },
      { ...reached, scope: "agent", agentId: agent.id, name: "Mail triage" },
      { ...reached, scope: "trigger", triggerId: "trg_gone", name: "Morning mail", agentName: "Mail triage" },
    ],
    jobLimit: [
      { ...jobLimit, source: { kind: "trigger", triggerId: "trg_gone", name: "Morning mail" } },
      { ...jobLimit, source: { kind: "job", runId: "run_1" } },
    ],
    pluginScan: [{ kind: "notice", notice: "pluginScan", scan: "malware", count: 1 }],
    automationsHeld: [{ kind: "notice", notice: "automationsHeld", by: "user_gone" }],
  };
  await owner.db.insert(spending).values({ id: "month", workspaceId: owner.workspaceId, scope: "workspace" });
  // Addressed to Pat, as a version before 0188 wrote them: run again for a while, it leaves some after the migration.
  const of = { spendingId: "month", placement: "notifications", kind: "notice", addresseeId: "pat" } as const;
  const closed = {
    ...of,
    status: "answered",
    answer: { kind: "notice", action: "acknowledged" },
    answeredAt: new Date(),
    answeredBy: { type: "user", userId: "pat" },
  } as const;
  const payloads = Object.values(every).flat();
  await owner.db.insert(questions).values(payloads.map((payload, n) => ({ ...closed, id: `closed_${n}`, payload })));
  // A workflow run's is its starter's too, whatever their role.
  const flow = { ...jobLimit, source: { kind: "workflowRun", runId: "run_flow" } } as const;
  await owner.db.insert(runs).values({ id: "run_flow", workspaceId: owner.workspaceId, ownerId: "pat", version: 1, status: "succeeded" });
  await owner.db.insert(questions).values({ ...closed, id: "flow", payload: flow });
  const ids = async () => (await notices(pat)).map((n) => n.id).sort();
  const all = [...payloads.map((_, n) => `closed_${n}`), "flow"].sort();
  expect(await ids()).toEqual(all);

  // An open one, of a budget in force.
  await call(router.spending.setBudget, { scope: "workspace", cents: 900 }, { context: owner });
  await owner.db
    .insert(questions)
    .values({ ...of, id: "open", status: "pending", payload: { ...reached, scope: "workspace", end: "2999-01-01T00:00:00.000Z" } });
  const role = (to: "manager" | "member") => owner.db.update(workspaceMembers).set({ role: to }).where(eq(workspaceMembers.userId, "pat"));
  await role("member");
  await sender.flush();
  expect(send).not.toHaveBeenCalled();
  for (const questionId of ["open", "closed_0"])
    for (const answer of [router.questions.acknowledge, router.questions.mute])
      await expect(call(answer, { questionId }, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await ids()).toEqual(["flow"]);
  expect((await notices(owner)).map((n) => n.id).sort()).toEqual([...all, "open"].sort());
  // Nothing was removed: read at use.
  await role("manager");
  expect(await ids()).toEqual([...all, "open"].sort());
});

test("the weekly review doesn't count a notice among the Questions open more than three days", async () => {
  const context = await ownerContext();
  const now = new Date();
  await upgrade(context, now, 10 * DAY);
  await openUpgradeNotices(context.db, now);
  await context.db.update(questions).set({ createdAt: new Date(now.getTime() - 5 * DAY) });
  const signals = await reviewSignals(context.db, context.workspaceId, context.ownerId, now, "UTC");
  expect(signals.filter((s) => s.kind === "question-open")).toEqual([]);
});
