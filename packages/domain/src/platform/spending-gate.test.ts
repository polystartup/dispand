import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import type { Db } from "../db/client.ts";
import { inScope } from "../db/scope.ts";
import { agents, audit, modelPrices, proposals, questions, runs, spendingLimits, user, workspaceMembers, workspaceSettings } from "../db/schema.ts";
import { markSteered } from "../engine/steering.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, launchedStep, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { callPlatformTool, type JobIdentity } from "./call.ts";
import { STEERED_NEEDS_PROPOSAL } from "./steered.ts";

// No agent raises what it may spend without the approval of someone who manages the workspace, by
// any route. Each route tries every setting, its own agent's and trigger's included, by direct calls and by
// `proposal_apply`, and leaves every one as it was.

type Setup = Awaited<ReturnType<typeof setup>>;
/** The running test's, which each one makes first. */
let s: Setup;

/** Mia manages the workspace, Lea is a member. Mia made Builder (`configure`), with a budget and limits of its own; each started a Job of it. */
async function setup() {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "manager");
  const lea = await personContext(owner, "lea", "member");
  const { runnerId } = await runnerWithClis(owner);
  const cli = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "Local", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context: owner },
  );
  const builder = await call(router.agents.create, { name: "Builder", harnessId: cli.id, systemPrompt: "", bundles: ["configure"] }, { context: mia });
  const agentId = builder.id;
  const go = await call(
    router.triggers.create,
    { agentId, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: mia },
  );
  const daily = { period: "day" as const, cents: 100 };
  await call(router.spending.setBudget, { scope: "agent", agentId, budget: daily }, { context: mia });
  await call(router.spending.setJobLimit, { scope: "agent", agentId, cents: 100 }, { context: mia });
  await call(router.spending.setBudget, { scope: "trigger", triggerId: go.id, budget: daily }, { context: mia });
  const start = async (context: typeof mia, ownerId: string): Promise<JobIdentity> => ({
    runId: (await call(router.jobs.start, { triggerId: go.id }, { context })).runId,
    ownerId,
    workspaceId: owner.workspaceId,
    agentId,
  });
  const job = await start(mia, "mia");
  const leas = await start(lea, "lea");
  const set = (tool: string, change: unknown, before: unknown) => ({ tool: `spending_set_${tool}`, input: { change, before } });
  const more = { period: "day", cents: 90_000 };
  /** Every setting, raised. */
  const raises = [
    set("budget", { scope: "workspace", cents: 90_000 }, { period: "month", cents: 5000 }),
    set("budget", { scope: "agent", agentId, budget: more }, daily),
    set("budget", { scope: "trigger", triggerId: go.id, budget: more }, daily),
    set("job_limit", { scope: "workspace", cents: 90_000 }, 500),
    set("job_limit", { scope: "agent", agentId, cents: 90_000 }, 100),
    set("price", { harnessId: cloud.id, model: "m", price: { free: true } }, null),
    set("time_zone", { timeZone: "Europe/Paris" }, "UTC"),
    { tool: "workspace_set_checkpoint", input: { checkpoint: 90_000, before: 100 } },
  ];
  /** Every setting as stored, and how many times one was set. */
  const state = async () => ({
    limits: await owner.db.select().from(spendingLimits).orderBy(spendingLimits.id),
    prices: await owner.db.select().from(modelPrices),
    settings: await owner.db.select({ zone: workspaceSettings.budgetTimeZone, checkpoint: workspaceSettings.checkpoint }).from(workspaceSettings),
    sets: (await owner.db.select({ id: audit.id }).from(audit).where(eq(audit.action, "budget.set"))).length,
  });
  return { owner, mia, lea, agentId, job, leas, raises, state, before: await state(), runnerId };
}

const tool = (as: JobIdentity, name: string, input: unknown, db: Db = s.owner.db) => callPlatformTool({ ...s.owner, db }, as, name, input);
const propose = (as: JobIdentity, items: unknown[] = s.raises) => tool(as, "propose", { outcome: "Raise it", difference: "It may spend more.", items });
/** A proposal of every raise, made by `as`: its id. */
async function proposed(as: JobIdentity): Promise<string> {
  const made = await propose(as);
  expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
  return (made as { output: { proposalId: string } }).output.proposalId;
}
/** The Job asks for `proposalId` with `request_approval`, as its session does: the Approval's id. */
async function ask(as: JobIdentity, proposalId: string): Promise<string> {
  const step = await launchedStep(s.owner.db, as.runId);
  const payload = { kind: "permission" as const, toolName: "request_approval", input: { proposal: proposalId }, canAlwaysAllow: false };
  await s.owner.engine.onHarnessEvent(step.sessionId, { type: "question", questionId: "rq_1", payload }, { runnerId: s.runnerId, seq: 1 });
  const [q] = await s.owner.db.select({ id: questions.id }).from(questions).where(eq(questions.proposalId, proposalId));
  return q!.id;
}
const allow = (context: Setup["mia"], questionId: string) =>
  call(router.questions.answer, { questionId, answer: { kind: "permission", decision: "allow" } }, { context });
/** In the organization's scope, as the product changes a role: a tool's own, the workspace's, may not under row-level security. */
const demote = (userId: string) =>
  inScope({ userId: s.owner.ownerId, organizationId: s.owner.organizationId }, () =>
    s.owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, userId)),
  );
const started = (as: JobIdentity, cause: Record<string, unknown>) =>
  s.owner.db
    .update(runs)
    .set({ cause: { depth: 0, ...cause } as never })
    .where(eq(runs.id, as.runId));
const SCHEDULE = { kind: "schedule", scheduledFor: "2026-12-01T00:00:00.000Z" };

/** Every raise is refused to `as`, called directly and (`proposalId`) through its proposal, and nothing moved. */
async function refused(as: JobIdentity, proposalId?: string, db?: Db) {
  if (proposalId) {
    const applied = await tool(as, "proposal_apply", { proposalId }, db);
    // Either the proposal isn't approved at all, or its first item is refused and the rest isn't made.
    if (applied.ok) expect((applied.output as { items: { outcome: string }[] }).items.map((i) => i.outcome)).not.toContain("made");
  }
  for (const item of s.raises) expect(await tool(as, item.tool, item.input, db), item.tool).toMatchObject({ ok: false });
  expect(await s.state()).toEqual(s.before);
}

test("spending gate › control: each raise applies once a person who manages the workspace approved it", async () => {
  s = await setup();
  const id = await proposed(s.job);
  await allow(s.mia, await ask(s.job, id));
  const applied = await tool(s.job, "proposal_apply", { proposalId: id });
  expect((applied as { output: { items: { outcome: string }[] } }).output.items.map((i) => i.outcome)).toEqual(s.raises.map(() => "made"));
  const now = await s.state();
  expect(now.sets).toBe(s.before.sets + 7);
  expect(now.settings).toEqual([{ zone: "Europe/Paris", checkpoint: 90_000 }]);
});

test("spending gate › a direct call, by a manager's Job or a member's", async () => {
  s = await setup();
  await refused(s.job);
  await refused(s.leas);
  // Proposed and asked for, but not answered.
  const id = await proposed(s.job);
  await refused(s.job, id);
  await ask(s.job, id);
  await refused(s.job, id);
});

test("spending gate › a member's Job: refused when proposed, the agent told who can approve", async () => {
  s = await setup();
  const told = await propose(s.leas);
  expect(told).toMatchObject({ ok: false, error: expect.stringContaining("Tell them who can: Ada, mia.") });
  expect(JSON.stringify(told)).not.toContain("@");
  // Each on its own too, whatever it changes.
  for (const item of s.raises) expect(await propose(s.leas, [item]), item.tool).toMatchObject({ ok: false, error: expect.stringContaining("Ada, mia") });
  expect(await s.owner.db.select().from(proposals)).toEqual([]);
  await refused(s.leas);
});

test("spending gate › the proposal is checked against whom its Approval goes to, not who started the Job", async () => {
  s = await setup();
  // Lea left: what her Job asks goes to Builder's creator, Mia, who manages the workspace.
  await s.owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "lea"));
  const id = await proposed(s.leas);
  await allow(s.mia, await ask(s.leas, id));
  expect(await tool(s.leas, "proposal_apply", { proposalId: id })).toMatchObject({ ok: true, output: { items: s.raises.map(() => ({ outcome: "made" })) } });
});

test("spending gate › a proposal a member approved, whoever started the Job", async () => {
  s = await setup();
  const id = await proposed(s.job);
  await approveAs(s.owner.db, id, "lea");
  await refused(s.job, id);
});

test("spending gate › an approver who lost the role between approving and applying", async () => {
  s = await setup();
  const id = await proposed(s.job);
  await allow(s.mia, await ask(s.job, id));
  await demote("mia");
  await refused(s.job, id);
});

test("spending gate › an approver who loses the role once the item is taken, before its write", async () => {
  s = await setup();
  const id = await proposed(s.job);
  await allow(s.mia, await ask(s.job, id));
  // A manager stands behind the Job throughout, so only the approver's role refuses it.
  await s.owner.db.update(runs).set({ ownerId: s.owner.ownerId }).where(eq(runs.id, s.job.runId));
  const job = { ...s.job, ownerId: s.owner.ownerId };
  // Each write's transaction opens right after Mia lost the role; the item was taken while she held it.
  const db = new Proxy(s.owner.db, {
    get(target, key) {
      if (key !== "transaction") return Reflect.get(target, key);
      return async (...args: Parameters<Db["transaction"]>) => {
        const [taken] = await target
          .select({ id: proposals.id })
          .from(proposals)
          .where(and(eq(proposals.id, id), sql`jsonb_path_exists(${proposals.items}, '$[*] ? (@.pending == true)')`));
        if (taken) await demote("mia");
        return target.transaction(...args);
      };
    },
  });
  for (const item of s.raises) {
    await s.owner.db.update(workspaceMembers).set({ role: "manager" }).where(eq(workspaceMembers.userId, "mia"));
    expect(await tool(job, item.tool, item.input, db), item.tool).toMatchObject({ ok: false, error: expect.stringMatching(/Only a person who manages/) });
  }
  expect(await s.state()).toEqual(s.before);
});

test("spending gate › a schedule's Job", async () => {
  s = await setup();
  // A manager's schedule: its creator's approval would do, nothing less.
  await started(s.job, SCHEDULE);
  await refused(s.job);
  const id = await proposed(s.job);
  await approveAs(s.owner.db, id, "lea");
  await refused(s.job, id);
  // A member's can't even propose.
  await started(s.leas, SCHEDULE);
  expect(await propose(s.leas)).toMatchObject({ ok: false, error: expect.stringContaining("Ada, mia") });
  await refused(s.leas);
});

test("spending gate › a consulted Job", async () => {
  s = await setup();
  const consult = { kind: "consult", questionId: "q_asking" };
  await started(s.job, consult);
  await refused(s.job);
  const id = await proposed(s.job);
  await approveAs(s.owner.db, id, "lea");
  await refused(s.job, id);
  await started(s.leas, consult);
  expect(await propose(s.leas)).toMatchObject({ ok: false, error: expect.stringContaining("Ada, mia") });
  await refused(s.leas);
});

test("spending gate › a steered conversation", async () => {
  s = await setup();
  for (const job of [s.job, s.leas]) await s.owner.db.transaction((tx) => markSteered(tx, job.runId, "consult-answer"));
  expect(await tool(s.job, s.raises[0]!.tool, s.raises[0]!.input)).toEqual({ ok: false, error: STEERED_NEEDS_PROPOSAL });
  await refused(s.job);
  const id = await proposed(s.job);
  await approveAs(s.owner.db, id, "lea");
  await refused(s.job, id);
  expect(await propose(s.leas)).toMatchObject({ ok: false, error: expect.stringContaining("Ada, mia") });
  await refused(s.leas);
});

test("spending gate › an Approval that moved to a member: refused at the answer, nothing made", async () => {
  s = await setup();
  // Builder is Lea's: once Mia is archived, what her Job asks goes to Lea, a member.
  await s.owner.db.update(agents).set({ ownerId: "lea" }).where(eq(agents.id, s.agentId));
  const id = await proposed(s.job);
  const questionId = await ask(s.job, id);
  await s.owner.db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, "mia"));
  expect(await s.owner.engine.sweepEscalations(new Date())).toBe(1);
  expect(await s.owner.db.select({ to: questions.addresseeId }).from(questions).where(eq(questions.id, questionId))).toEqual([{ to: "lea" }]);
  // A member: refused at the answer, which names who can approve it.
  await expect(allow(s.lea, questionId)).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("Ada") });
  await refused(s.job, id);
});
