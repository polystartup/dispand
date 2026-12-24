import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, messages, runners, subscriptionEnrollments, subscriptionLimits, subscriptionPlanCaps, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { callPlatformTool, type JobIdentity, toolsOf } from "./call.ts";
import { proposalView } from "./proposals.ts";

// Any agent with `configure` proposes a limit on its person's own subscription; only that person approves it, whoever
// manages the workspace, checked when it is proposed and again in the write.

const TOOL = "spending_set_plan_limit";
const NOT_THEIRS = { ok: false, error: expect.stringMatching(/^Only the person whose own subscription it is can approve/) };

/**
 * Lea, a member, has two Claude accounts, one of them on two runners; Mia, a manager, has one, and Bo, a member, none. Each
 * has a chat with Mia's Stem going, and Lea a Job of Builder (`configure`), which Mia made.
 */
async function setup() {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  const mia = await personContext(owner, "mia", "manager");
  const lea = await personContext(owner, "lea", "member");
  const bo = await personContext(owner, "bo", "member");
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const start = async (context: typeof mia, ownerId: string, triggerId: string, agentId: string): Promise<JobIdentity> => ({
    runId: (await call(router.jobs.start, { triggerId }, { context })).runId,
    ownerId,
    workspaceId,
    agentId,
  });
  const { triggerId, agentId } = await stemOf(mia, harness.id);
  const chats = { lea: await start(lea, "lea", triggerId, agentId), bo: await start(bo, "bo", triggerId, agentId) };
  const made = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context: mia });
  const go = await call(
    router.triggers.create,
    { agentId: made.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: mia },
  );
  const builder = await start(lea, "lea", go.id, made.id);
  const enroll = async (id: string, userId: string, identity: string) => {
    const on = await runnerWithClis(owner, id);
    await db.insert(subscriptionEnrollments).values({ id, workspaceId, runnerId: on.runnerId, userId, harness: "claude-code", identity });
  };
  await enroll("enr_a1", "lea", "sha256:a");
  await enroll("enr_a2", "lea", "sha256:a");
  await enroll("enr_b", "lea", "sha256:b");
  await enroll("enr_mia", "mia", "sha256:m");
  const tool = (as: JobIdentity, name: string, input: unknown) => callPlatformTool(owner, as, name, input);
  const propose = (as: JobIdentity, input: unknown) =>
    tool(as, "propose", { outcome: "Keep some use for you", difference: "It stops at your share.", items: [{ tool: TOOL, input }] });
  /** A proposal of `as`'s, approved by `by`, then applied: what its one item came to. */
  const apply = async (as: JobIdentity, input: unknown, by = as.ownerId, between = async () => {}) => {
    const proposed = await propose(as, input);
    expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true });
    const id = (proposed as { output: { proposalId: string } }).output.proposalId;
    await approveAs(db, id, by);
    await between();
    const applied = await tool(as, "proposal_apply", { proposalId: id });
    return { id, item: (applied as { output: { items: { outcome: string; error?: string }[] } }).output.items[0]! };
  };
  const caps = async () =>
    (await db.select().from(subscriptionPlanCaps).orderBy(subscriptionPlanCaps.identity)).map((c) => [c.userId, c.identity, c.caps] as const);
  const sets = () =>
    db
      .select({ ownerId: audit.ownerId, actor: audit.actor, details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, "budget.set"), eq(audit.workspaceId, workspaceId)));
  return { owner, db, mia, lea, chats, builder, tool, propose, apply, caps, sets };
}

const LIMIT = { harness: "claude-code", window: "10080:Opus", percent: 80 };

test("plan limit › proposed and approved by the subscriber, it applies once to each of their accounts, with its Audit rows", async () => {
  const s = await setup();
  for (const job of [s.chats.lea, s.builder]) expect((await toolsOf(s.db, job)).map((t) => t.name)).toContain(TOOL);
  // Alone, an agent sets none.
  expect(await s.tool(s.chats.lea, TOOL, LIMIT)).toMatchObject({ ok: false, error: expect.stringMatching(/needs the owner's approval/) });
  const { id, item } = await s.apply(s.chats.lea, LIMIT);
  expect(item).toMatchObject({ outcome: "made" });
  expect(await s.caps()).toEqual([
    ["lea", "sha256:a", { "10080:Opus": 80 }],
    ["lea", "sha256:b", { "10080:Opus": 80 }],
  ]);
  const set = {
    ownerId: "lea",
    actor: { type: "user", userId: "lea" },
    details: { setting: "plan-limit", harnessKind: "claude-code", window: "10080:Opus", percent: 80 },
  };
  expect(await s.sets()).toEqual([set, set]);
  // It changes nothing of what the workspace may spend, and sets nothing up.
  expect((await proposalView(s.db, "lea", id))!.consequences).toEqual([]);
  expect((await s.db.select().from(messages).where(eq(messages.runId, s.chats.lea.runId))).filter((m) => m.text === "setup")).toEqual([]);
  // Once.
  expect(await s.tool(s.chats.lea, TOOL, LIMIT)).toMatchObject({ ok: false });
});

test("plan limit › approved with null, it removes that window's limit and leaves the others", async () => {
  const s = await setup();
  await s.apply(s.chats.lea, LIMIT);
  await s.apply(s.chats.lea, { ...LIMIT, window: "300", percent: 50 });
  expect((await s.apply(s.chats.lea, { ...LIMIT, percent: null })).item).toMatchObject({ outcome: "made" });
  expect((await s.caps()).map((c) => c[2])).toEqual([{ "300": 50 }, { "300": 50 }]);
});

test("plan limit › anyone else's approval sets nothing, a manager with a subscription of their own included", async () => {
  const s = await setup();
  for (const by of ["mia", "bo", s.owner.ownerId]) {
    const { item } = await s.apply(s.chats.lea, LIMIT, by);
    expect(item, by).toMatchObject({ outcome: "refused", error: NOT_THEIRS.error });
  }
  expect(await s.caps()).toEqual([]);
  expect(await s.sets()).toEqual([]);
});

test("plan limit › the subscriber's enrollment is read as it is applied: ended or without access since, it sets nothing", async () => {
  const s = await setup();
  const { db } = s;
  const membership = and(eq(workspaceMembers.workspaceId, s.owner.workspaceId), eq(workspaceMembers.userId, "lea"));
  const [member] = await db.select().from(workspaceMembers).where(membership);
  const left = await s.apply(s.chats.lea, LIMIT, "lea", async () => {
    await db.delete(workspaceMembers).where(membership);
  });
  expect(left.item).toMatchObject({ outcome: "refused", error: NOT_THEIRS.error });
  await db.insert(workspaceMembers).values(member!);
  const ended = await s.apply(s.chats.lea, LIMIT, "lea", async () => {
    await s.db.update(runners).set({ revokedAt: new Date(), tokenHash: null }).where(eq(runners.name, "enr_b"));
    await s.db.delete(subscriptionEnrollments).where(eq(subscriptionEnrollments.identity, "sha256:a"));
  });
  expect(ended.item).toMatchObject({ outcome: "refused", error: NOT_THEIRS.error });
  expect(await s.caps()).toEqual([]);
  expect(await s.sets()).toEqual([]);
});

test("plan limit › proposed for an Approval that goes to someone else, it is refused, that person subscribed or not", async () => {
  const s = await setup();
  // Lea lost access: her Job's approvals go to Builder's maker, Mia, who has a subscription of her own.
  await s.db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, s.owner.workspaceId), eq(workspaceMembers.userId, "lea")));
  expect(await s.propose(s.builder, LIMIT)).toMatchObject({ ok: false, error: expect.stringMatching(/goes to someone else/) });
});

test("plan limit › proposed for a person with no subscription on that CLI, it is refused", async () => {
  const s = await setup();
  expect(await s.propose(s.chats.bo, LIMIT)).toMatchObject({ ok: false, error: expect.stringMatching(/no Claude subscription of their own/) });
  // Lea's are on Claude Code.
  expect(await s.propose(s.chats.lea, { ...LIMIT, harness: "codex" })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/no ChatGPT subscription of their own/),
  });
});

test("plan limit › its input is a window's key and a share from 1 to 99", async () => {
  const s = await setup();
  for (const wrong of [{ percent: 0 }, { percent: 100 }, { window: "week" }, { window: "300:" }, { harness: "cursor" }])
    expect(await s.propose(s.chats.lea, { ...LIMIT, ...wrong }), JSON.stringify(wrong)).toMatchObject({
      ok: false,
      error: expect.stringContaining(`(${TOOL}): ${Object.keys(wrong)[0]}: `),
    });
});

test("plan limit › nothing the agent gets holds a figure of the person's windows", async () => {
  const s = await setup();
  const resetsAt = Date.now() + 86_400_000;
  await s.db.insert(subscriptionLimits).values({
    enrollmentId: "enr_a1",
    workspaceId: s.owner.workspaceId,
    userId: "lea",
    limits: { windows: [{ minutes: 10080, model: "Opus", usedPercent: 73.25, resetsAt }], reached: false },
    reportedAt: new Date(),
  });
  const proposed = await s.propose(s.chats.lea, LIMIT);
  const id = (proposed as { output: { proposalId: string } }).output.proposalId;
  await approveAs(s.db, id, "lea");
  const made = await s.tool(s.chats.lea, TOOL, LIMIT);
  expect(made).toEqual({ ok: true, output: LIMIT });
  for (const text of [proposed, made, await proposalView(s.db, s.chats.lea, id)].map((v) => JSON.stringify(v))) {
    expect(text).not.toContain("73.25");
    expect(text).not.toContain(String(resetsAt));
  }
});
