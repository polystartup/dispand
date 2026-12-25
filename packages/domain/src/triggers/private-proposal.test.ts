import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { eventFires, proposals, questions } from "../db/schema.ts";
import { applyProposal, callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { proposalView } from "../platform/proposals.ts";
import { router } from "../rpc/router.ts";
import { stemOf } from "../runners/test-support.ts";
import { MINUTE, privateMail, type PrivateMail } from "./test-support-private.ts";

// An agent's proposal that opens a private trigger, or takes a poll of a private account over: its card says what goes, as the
// trigger's form does, and no more than it said goes, neither as it is approved nor as it is applied.

type Person = PrivateMail["pat"];
type Drops = { waiting: number; polls: boolean };

/** Pat's private poll, with polls and one item that waits. */
async function setup() {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"));
  await s.update(s.pat, id, { rateCap: 1 });
  await s.scheduler.tick();
  s.mailbox.push({ id: "m1" }, { id: "m2" });
  s.time.add(6 * MINUTE);
  await s.scheduler.tick();
  /** One more item waits. */
  const more = async () => {
    s.mailbox.push({ id: `m${s.mailbox.length + 1}` });
    s.time.add(6 * MINUTE);
    await s.scheduler.tick();
  };
  /** `by`'s Stem proposes `inputs`, each a change of a trigger, and asks them. */
  const propose = async (by: Person, ...inputs: object[]) => {
    const stem = await stemOf(by, s.harnessId);
    const { runId } = await call(router.jobs.start, { triggerId: stem.triggerId }, { context: by });
    const job: JobIdentity = { runId, ownerId: by.ownerId, workspaceId: s.owner.workspaceId, agentId: stem.agentId };
    const items = inputs.map((input) => ({ tool: "triggers_update", input }));
    const made = (await callPlatformTool(s.owner, job, "propose", { outcome: "Open it", difference: "Everyone reads it.", items })) as {
      output: { proposalId: string };
    };
    const { proposalId } = made.output;
    const questionId = `q_${proposalId}`;
    await s.db.insert(questions).values({
      ...{ id: questionId, ownerId: by.ownerId, addresseeId: by.ownerId, runId, placement: "notifications", kind: "approval", status: "pending", proposalId },
      payload: { kind: "permission", toolName: "request_approval", input: { proposal: proposalId }, canAlwaysAllow: false },
    });
    await s.db.update(proposals).set({ status: "asked", questionId }).where(eq(proposals.id, proposalId));
    /** What the card says goes, by item. */
    const card = async () =>
      (await call(router.questions.list, { status: "all" }, { context: by })).find((q) => q.id === questionId)!.proposal!.items.map((i) => i.drops);
    const answer = (decision: "allow" | "deny", ...drops: ({ item: number } & Drops)[]) =>
      call(router.questions.answer, { questionId, answer: { kind: "permission", decision }, ...(drops.length ? { drops } : {}) }, { context: by });
    const status = async () => (await s.db.select().from(proposals).where(eq(proposals.id, proposalId)))[0]!.status;
    return { job, proposalId, card, answer, status, apply: () => applyProposal(s.owner, job, proposalId) };
  };
  const waiting = async () => Object.values(await s.itemsOf(id)).filter((status) => status === "deferred").length;
  return { ...s, id, more, propose, waiting };
}

test("a proposal that opens a private trigger says to its owner what goes, never to a Job, and no longer once it is answered", async () => {
  const s = await setup();
  const p = await s.propose(s.pat, { id: s.id, access: "workspace" }, { id: s.id, name: "Mail" });
  expect(await p.card()).toEqual([{ waiting: 1, polls: true }, undefined]);
  // What goes is a loss, on the closed card too.
  const view = (await proposalView(s.db, "pat", p.proposalId))!;
  expect(view.consequences).toEqual(
    expect.arrayContaining([
      { item: 0, kind: "loss" },
      { item: 0, kind: "information" },
    ]),
  );
  const jobs = (await proposalView(s.db, p.job, p.proposalId))!;
  expect(jobs.items.some((item) => "drops" in item) || jobs.consequences.some((c) => c.kind === "loss")).toBe(false);
  await p.answer("deny");
  expect(await p.card()).toEqual([undefined, undefined]);
  expect(await s.waiting()).toBe(1);
});

test("a private trigger's table changes that wait are told to its owner, on its form and on a proposal's card, as no loss; opened, they start Jobs of the workspace", async () => {
  const s = await setup();
  const { id } = await s.make(s.pat, s.CONFIGS.table);
  await s.update(s.pat, id, { rateCap: 1 });
  const change = () => call(router.rows.create, { tableId: s.table.id, values: {} }, { context: s.owner });
  const told = async (context = s.pat) => (await call(router.triggers.get, { id }, { context })).drops;
  await change();
  await s.scheduler.tick();
  expect(await told()).toBeUndefined();
  await change();
  await change();
  await s.scheduler.tick();
  const drops = { waiting: 0, polls: false, changes: 2 };
  expect(await told()).toEqual(drops);
  const p = await s.propose(s.pat, { id, access: "workspace" }, { id, name: "Rows" });
  expect(await p.card()).toEqual([drops, undefined]);
  expect((await proposalView(s.db, "pat", p.proposalId))!.consequences!.filter((c) => c.kind === "loss")).toEqual([]);
  expect((await proposalView(s.db, p.job, p.proposalId))!.items.some((item) => "drops" in item)).toBe(false);
  // One more by then refuses nothing: none goes.
  await change();
  await s.scheduler.tick();
  await p.answer("allow", { item: 0, waiting: 0, polls: false });
  expect(await p.apply()).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }, { outcome: "made" }] } });
  expect([(await s.row(id)).access, await told()]).toEqual(["workspace", undefined]);
  await s.update(s.pat, id, { rateCap: 60 });
  s.time.add(MINUTE);
  await s.scheduler.tick();
  expect((await s.db.select().from(eventFires).where(eq(eventFires.triggerId, id))).map((f) => f.status)).toEqual(Array(4).fill("started"));
  expect((await s.jobsOf(id)).filter((r) => r.conversationId === null)).toHaveLength(3);
});

test("approved as its card said, it goes; when more would go by then, the approval is refused and the card says how much", async () => {
  const s = await setup();
  const p = await s.propose(s.pat, { id: s.id, access: "workspace" });
  const refused = { code: "BAD_REQUEST", data: { key: "questions.answer.dropsMore" } };
  // A page that told nothing of it, or not of its polls.
  await expect(p.answer("allow")).rejects.toMatchObject(refused);
  await expect(p.answer("allow", { item: 0, waiting: 1, polls: false })).rejects.toMatchObject(refused);
  await s.more();
  await expect(p.answer("allow", { item: 0, waiting: 1, polls: true })).rejects.toMatchObject(refused);
  expect([await p.status(), await p.card(), await s.waiting()]).toEqual(["asked", [{ waiting: 2, polls: true }], 2]);
  await p.answer("allow", { item: 0, waiting: 2, polls: true });
  expect(await p.status()).toBe("approved");
  expect(await p.apply()).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }] } });
  expect([(await s.row(s.id)).access, await s.waiting()]).toEqual(["workspace", 0]);
});

test("what grew between the approval and the change refuses the change, which drops nothing; less than was said goes", async () => {
  const s = await setup();
  const first = await s.propose(s.pat, { id: s.id, access: "workspace" });
  await first.answer("allow", { item: 0, waiting: 1, polls: true });
  await s.more();
  const stopped = await first.apply();
  expect(stopped).toMatchObject({ ok: true, output: { items: [{ outcome: "refused", error: expect.stringMatching(/more would be dropped/i) }] } });
  expect([(await s.row(s.id)).access, await s.waiting(), !!(await s.lastPoll(s.id))]).toEqual(["private", 2, true]);

  const again = await s.propose(s.pat, { id: s.id, access: "workspace" });
  expect(await again.card()).toEqual([{ waiting: 2, polls: true }]);
  await again.answer("allow", { item: 0, waiting: 5, polls: true });
  expect(await again.apply()).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }] } });
  expect(await s.waiting()).toBe(0);
});

test("a proposal that takes over a poll of a private account says what waits goes, to who approves it", async () => {
  const s = await setup();
  await s.update(s.pat, s.id, { access: "workspace" });
  await s.more();
  await s.more();
  const waiting = await s.waiting();
  expect(waiting).toBeGreaterThan(0);
  const p = await s.propose(s.sam, { id: s.id, takeOver: true }, { id: s.id, name: "Mail" });
  expect(await p.card()).toEqual([{ waiting, polls: false }, undefined]);
  await expect(p.answer("allow")).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await p.answer("allow", { item: 0, waiting, polls: false });
  await p.apply();
  expect([(await s.row(s.id)).ownerId, await s.waiting()]).toEqual(["sam", 0]);
  // Its owner's own takes nothing over.
  const own = await s.propose(s.sam, { id: s.id, takeOver: true });
  expect(await own.card()).toEqual([undefined]);
});

test("a poll whose owner left becomes its approver's by any change of it, and says what waits goes", async () => {
  const s = await setup();
  await s.update(s.pat, s.id, { access: "workspace" });
  await s.more();
  await s.more();
  const { organizationId, workspaceId } = s.owner;
  await call(router.workspace.removePerson, { organizationId, workspaceId, userId: "pat" }, { context: s.owner });
  const waiting = await s.waiting();
  expect(waiting).toBeGreaterThan(0);
  const p = await s.propose(s.sam, { id: s.id, name: "Mail" });
  expect(await p.card()).toEqual([{ waiting, polls: false }]);
  await p.answer("allow", { item: 0, waiting, polls: false });
  await p.apply();
  expect([(await s.row(s.id)).ownerId, await s.waiting()]).toEqual(["sam", 0]);
});
