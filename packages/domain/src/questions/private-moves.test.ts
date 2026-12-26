import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, questions, runs, toolSignIns } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { launchedStep } from "../runners/test-support.ts";
import { privateMail, type PrivateMail } from "../triggers/test-support-private.ts";

// An item of what is private to someone moves to nobody (`receive.ts`): its person passes it to no colleague, and no manager
// takes it over, however long it waited.

const DAY = 24 * 60 * 60 * 1000;
const ALLOW = { kind: "permission" as const, decision: "allow" as const };
const refused = (key: string) => ({ code: "BAD_REQUEST", data: { key } });
const NOT_FOUND = { code: "NOT_FOUND", data: { key: "questions.notFound" } };

type By = PrivateMail["pat"];
const pass = (questionId: string, to: string, by: By) => call(router.questions.pass, { questionId, to }, { context: by });
const takeOver = (questionId: string, by: By) => call(router.questions.takeOver, { questionId }, { context: by });
const receivers = (questionId: string, by: By) => call(router.questions.receivers, { questionId }, { context: by });
const listed = async (by: By) => (await call(router.questions.list, { status: "pending" }, { context: by })).map((q) => q.id);

/** An Approval of the Job `runId`, or with `question` a routed Question, that has waited for Pat for two days. */
async function ask(s: PrivateMail, id: string, runId: string, over: Partial<typeof questions.$inferInsert> = {}) {
  const step = await launchedStep(s.db, runId);
  const payload = { kind: "permission" as const, toolName: "echo", input: { message: "orchid" }, canAlwaysAllow: false };
  await s.db.insert(questions).values({
    ...{ id, ownerId: "pat", addresseeId: "pat", runId, stepRunId: step.id, placement: "notifications", kind: "approval", status: "pending", payload },
    createdAt: new Date(Date.now() - 2 * DAY),
    ...over,
  });
  return id;
}

/** Whom `id` waits on. */
const addressee = async (s: PrivateMail, id: string) => (await s.db.select().from(questions).where(eq(questions.id, id)))[0]!.addresseeId;

/** Nobody but Pat gets it, and a manager isn't told that it is there. */
async function stays(s: PrivateMail, id: string) {
  await expect(receivers(id, s.pat)).rejects.toMatchObject(refused("questions.move.conversation"));
  for (const to of ["sam", "mia", s.owner.ownerId]) await expect(pass(id, to, s.pat)).rejects.toMatchObject(refused("questions.move.conversation"));
  // As for an id of no item.
  for (const by of [s.sam, s.mia, s.owner])
    for (const questionId of [id, "q_none"]) {
      await expect(pass(questionId, by.ownerId, by)).rejects.toMatchObject(NOT_FOUND);
      await expect(receivers(questionId, by)).rejects.toMatchObject(NOT_FOUND);
      await expect(takeOver(questionId, by)).rejects.toMatchObject(NOT_FOUND);
    }
  expect(await addressee(s, id)).toBe("pat");
}

test("an item of a private trigger's Job stays with its owner: they pass it to nobody, and no manager takes it over or learns of it", async () => {
  const s = await privateMail();
  const trigger = await s.make(s.pat, s.CONFIGS.button);
  expect(trigger.access).toBe("private");
  const job = await s.fire("button", trigger.id);
  await stays(s, await ask(s, "q_approval", job.id));
  const choice = { kind: "choice" as const, questions: [{ question: "Which?", header: "Which", options: [{ label: "A" }], multiSelect: false }] };
  const route = { hop: 0 as const, reason: "starter" as const, tried: ["pat"] };
  await stays(s, await ask(s, "q_question", job.id, { kind: "question", payload: choice, route, answerBy: new Date(Date.now() + DAY) }));
});

test("an item of a Job from before its trigger was made private goes to nobody who can't open the trigger, and leaves whom it was passed to", async () => {
  const s = await privateMail(["shared"]);
  const trigger = await s.make(s.pat, s.CONFIGS.button, { access: "workspace" });
  const job = await s.fire("button", trigger.id);
  expect((await s.db.select().from(runs).where(eq(runs.id, job.id)))[0]!.conversationId).toBeNull();
  const [first, second] = [await ask(s, "q_first", job.id), await ask(s, "q_second", job.id)];
  expect((await receivers(first, s.pat)).map((p) => p.id).sort()).toEqual(["mia", "sam", s.owner.ownerId].sort());
  await pass(first, "sam", s.pat);
  expect(await listed(s.sam)).toEqual([first]);

  await s.update(s.pat, trigger.id, { access: "private" });
  expect(await receivers(second, s.pat)).toEqual([]);
  await expect(pass(second, "sam", s.pat)).rejects.toMatchObject(refused("questions.move.receiver"));
  await expect(takeOver(second, s.mia)).rejects.toMatchObject(refused("questions.move.receiver"));
  expect(await addressee(s, second)).toBe("pat");
  // Checked again at each use of what was passed.
  expect(await listed(s.sam)).toEqual([]);
  await expect(call(router.questions.answer, { questionId: first, answer: ALLOW }, { context: s.sam })).rejects.toMatchObject(NOT_FOUND);
});

test("in a Job everyone reads, an item about a person's own account on a tool stays theirs, and another of the Job's moves", async () => {
  const s = await privateMail();
  const trigger = await s.make(s.pat, s.CONFIGS.button, { access: "workspace" });
  const job = await s.fire("button", trigger.id);
  expect((await s.db.select().from(runs).where(eq(runs.id, job.id)))[0]!.conversationId).toBeNull();
  const [mine] = await s.db.select({ id: toolSignIns.id }).from(toolSignIns).where(eq(toolSignIns.userId, "pat"));
  const subject = { kind: "tool" as const, agentId: s.agent.id, toolId: s.toolIds.mail, action: "list", target: "target" };
  const [call_, apart, other] = [
    await ask(s, "q_call", job.id, { remember: { scopes: [], subject: { ...subject, signIn: mine!.id } } }),
    await ask(s, "q_apart", job.id, { apart: true, stepRunId: null, remember: { scopes: [], subject: { ...subject, signIn: mine!.id } } }),
    await ask(s, "q_other", job.id, { remember: { scopes: [], subject } }),
  ];
  for (const id of [call_, apart]) {
    await expect(receivers(id, s.pat)).rejects.toMatchObject(refused("questions.move.account"));
    await expect(pass(id, "sam", s.pat)).rejects.toMatchObject(refused("questions.move.account"));
    // One asked apart is told to its person alone.
    await expect(takeOver(id, s.mia)).rejects.toMatchObject(id === apart ? NOT_FOUND : refused("questions.move.account"));
    expect(await addressee(s, id)).toBe("pat");
  }
  await takeOver(other, s.mia);
  expect(await addressee(s, other)).toBe("mia");
});

test("an item of a private agent's Job stays with its owner, and so does one of what it consulted", async () => {
  const s = await privateMail(["shared"]);
  const fields = { name: "Notes", harnessId: s.harnessId, systemPrompt: "", access: "private" as const };
  const { id: agentId } = await call(router.agents.create, fields, { context: s.pat });
  const { id } = await call(router.triggers.create, { agentId, name: "Go", instructions: "Go.", config: s.CONFIGS.button }, { context: s.pat });
  const job = await s.fire("button", id);
  await stays(s, await ask(s, "q_private", job.id));
  // A Job of a shared agent, consulted from it.
  const shared = await s.make(s.pat, s.CONFIGS.button, { access: "workspace" });
  const consulted = await s.fire("button", shared.id);
  await s.db.update(runs).set({ conversationId: job.id }).where(eq(runs.id, consulted.id));
  await stays(s, await ask(s, "q_consulted", consulted.id));
});

test("an item of a Job from before its agent was private goes to nobody who can't open the agent", async () => {
  const s = await privateMail(["shared"]);
  const trigger = await s.make(s.pat, s.CONFIGS.button, { access: "workspace" });
  const job = await s.fire("button", trigger.id);
  // As one consulted: of no trigger, which would be closed with its agent.
  await s.db.update(runs).set({ triggerId: null }).where(eq(runs.id, job.id));
  const id = await ask(s, "q_before", job.id);
  expect(await receivers(id, s.pat)).toHaveLength(3);
  await s.db.update(agents).set({ access: "private", ownerId: "pat" }).where(eq(agents.id, s.agent.id));
  expect(await receivers(id, s.pat)).toEqual([]);
  await expect(pass(id, "sam", s.pat)).rejects.toMatchObject(refused("questions.move.receiver"));
  await expect(takeOver(id, s.mia)).rejects.toMatchObject(refused("questions.move.receiver"));
});
