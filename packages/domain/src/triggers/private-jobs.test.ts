import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { runs, tools, toolSignIns } from "../db/schema.ts";
import { addresseeOf } from "../engine/addressee.ts";
import { storedSentence } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { ownWork } from "../runners/grants.ts";
import { signInFor, type Work } from "../tools/sign-in-for.ts";
import { privateMail, type PrivateMail } from "./test-support-private.ts";

// Whose private account a trigger's Jobs use: its owner's, only while the use they opened holds.

const KINDS = ["schedule", "poll", "webhook", "table", "button"] as const;
const NOBODY = "Mail uses each person's own account, only in their own conversations and the triggers they allowed it on, and this work isn't one of them.";

/** The person whose private account on Mail the work uses now, or the sentence it is refused with. */
async function account(s: PrivateMail, work: Work): Promise<string> {
  const [mail] = await s.db.select().from(tools).where(eq(tools.id, s.toolIds.mail));
  const chosen = await signInFor(s.db, mail!, work);
  return "refused" in chosen ? storedSentence(chosen.refused) : (chosen.mine?.userId ?? "the shared one");
}
/** Pat's sign-in there is, which their triggers are opened for. */
const patsOf = async (s: PrivateMail) => (await s.db.select().from(toolSignIns).where(eq(toolSignIns.userId, "pat")))[0]!.id;
const accountOf = (s: PrivateMail, run: { id: string }) => account(s, { runId: run.id, agentId: s.agent.id });

test.each(KINDS)("the Jobs of a %s trigger use its owner's private account while the use they opened holds, whoever edits its instructions", async (kind) => {
  const s = await privateMail();
  await s.signIn("sam");
  const { id } = await s.make(s.pat, s.CONFIGS[kind], { access: "workspace" });
  const first = await s.fire(kind, id);
  expect(await accountOf(s, first)).toBe("pat");
  // The agent asks first, as ever: its owner, who alone may say yes.
  expect(await addresseeOf(s.db, first.id)).toBe("pat");
  await s.db.update(runs).set({ status: "succeeded" });
  await s.update(s.sam, id, { instructions: "By Sam." });
  const second = await s.fire(kind, id);
  expect(await accountOf(s, second)).toBe("pat");
  await s.db.update(runs).set({ status: "succeeded" });

  // Sam's now: neither the last owner's account nor Sam's, from the Jobs under way on.
  await s.update(s.sam, id, { takeOver: true });
  expect(await accountOf(s, first)).toBe(NOBODY);
  // Nobody but its owner presses a button for its owner, and the poll now reads nothing (`private-polls.test.ts`).
  if (kind === "button" || kind === "poll") return;
  expect(await accountOf(s, await s.fire(kind, id))).toBe(NOBODY);
});

test.each(KINDS)("the Jobs of a private %s trigger are its owner's private conversations, and use their private account", async (kind) => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.CONFIGS[kind]);
  const job = await s.fire(kind, id);
  expect(job).toMatchObject({ conversationId: job.id, ownerId: "pat" });
  expect(await ownWork(s.db, job.id)).toEqual({ person: "pat", shared: false, openedFor: [s.toolIds.mail, await patsOf(s)], trigger: "private", fired: true });
  expect(await accountOf(s, job)).toBe("pat");
});

test("a trigger's use of a private account is only what its owner opened: not a colleague's press, a page's code, nor one nobody opened", async () => {
  const s = await privateMail();
  await s.signIn("sam");
  const { id } = await s.make(s.pat, s.CONFIGS.button, { access: "workspace" });
  const { runId: sams } = await call(router.jobs.start, { triggerId: id }, { context: s.sam });
  const page = await s.owner.engine.startJob(id, "pat", undefined, undefined, undefined, "page_1");
  for (const run of [sams, page]) expect(await accountOf(s, { id: run })).toBe(NOBODY);
  // On an agent someone else gave the tool to, Pat's trigger uses none until Pat opens it.
  await s.give(s.owner, "shared");
  const later = await s.make(s.pat, s.CONFIGS.schedule);
  await s.give(s.owner, "shared", "mail");
  expect(await accountOf(s, await s.fire("schedule", later.id))).toBe(NOBODY);
});

test("a button its owner presses is its trigger's Job: its use of the private account holds only while the trigger does", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.CONFIGS.button, { access: "private" });
  const { runId } = await call(router.jobs.start, { triggerId: id }, { context: s.pat });
  expect(await accountOf(s, { id: runId })).toBe("pat");
  await call(router.triggers.delete, { id }, { context: s.pat });
  expect(await ownWork(s.db, runId)).toMatchObject({ person: null, shared: false });
});

test("a button made private, never opened to its owner's account, doesn't use it as they press it; opened, it does", async () => {
  const s = await privateMail(["shared"]);
  const { id } = await s.make(s.pat, s.CONFIGS.button, { access: "private" });
  await s.give(s.owner, "shared", "mail");
  expect(await s.row(id)).toMatchObject({ access: "private", privateOpenedBy: null });
  const job = await s.fire("button", id);
  expect(job.conversationId).toBe(job.id);
  expect(await accountOf(s, job)).toBe(NOBODY);
  await s.allowAccount(s.pat, id);
  expect(await accountOf(s, await s.fire("button", id))).toBe("pat");
});

test("a trigger's Job everyone reads, made before its owner made it private, uses no private account", async () => {
  const s = await privateMail(["shared"]);
  const { id } = await s.make(s.pat, s.CONFIGS.schedule);
  const job = await s.fire("schedule", id);
  await s.give(s.pat, "shared", "mail");
  await s.allowAccount(s.pat, id);
  expect(await s.row(id)).toMatchObject({ access: "private", privateOpenedBy: "pat" });
  expect(await ownWork(s.db, job.id)).toEqual({ person: null, shared: false, fired: true });
  await s.update(s.pat, id, { access: "workspace" });
  expect(await ownWork(s.db, job.id)).toEqual({
    person: "pat",
    shared: false,
    openedFor: [s.toolIds.mail, await patsOf(s)],
    trigger: "workspace",
    fired: true,
  });
});

test("what a trigger's Job consults is its owner's own work too; a deleted trigger's Job is nobody's, and one whose owner left has no account", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.CONFIGS.schedule, { access: "workspace" });
  const job = await s.fire("schedule", id);
  const consulted = await s.db.transaction((tx) =>
    s.owner.engine.createJob(tx, {
      ownerId: "pat",
      agentId: s.agent.id,
      cause: { kind: "consult", questionId: "q", jobId: job.id, depth: 1 },
      firing: { type: "consult", questionId: "q", outputs: {} },
      rootId: job.rootId!,
    }),
  );
  expect(await accountOf(s, { id: consulted })).toBe("pat");
  const place = { organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId };
  await call(router.workspace.removePerson, { ...place, userId: "pat" }, { context: s.owner });
  expect(await accountOf(s, job)).not.toBe("pat");
  await call(router.triggers.delete, { id }, { context: s.owner });
  for (const run of [job.id, consulted]) expect(await ownWork(s.db, run)).toEqual({ person: null, shared: false });
});

test("a Job someone else ran again uses no private account, and a private trigger's is kept as nobody's case", async () => {
  const s = await privateMail();
  const open = await s.make(s.pat, s.CONFIGS.schedule, { access: "workspace" });
  const job = await s.fire("schedule", open.id);
  expect(await accountOf(s, job)).toBe("pat");
  await s.db
    .update(runs)
    .set({ trigger: { ...job.trigger, byOther: true } as typeof job.trigger })
    .where(eq(runs.id, job.id));
  expect(await accountOf(s, job)).toBe(NOBODY);

  const { id } = await s.make(s.pat, s.CONFIGS.webhook);
  const hooked = await s.fire("webhook", id);
  await s.db.update(runs).set({ status: "succeeded", finishedAt: s.time.now() }).where(eq(runs.id, hooked.id));
  expect(await call(router.cases.forJob, { runId: hooked.id }, { context: s.pat })).toMatchObject({ keepable: false });
  await expect(call(router.cases.keep, { runId: hooked.id }, { context: s.pat })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("a private trigger's record is its owner's alone", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.CONFIGS.schedule);
  const record = (context: typeof s.pat) => call(router.agents.record, { agentId: s.agent.id, triggerId: id, timeZone: "UTC" }, { context });
  expect(await record(s.pat)).toMatchObject({ marks: [] });
  for (const context of [s.sam, s.mia, s.owner]) await expect(record(context)).rejects.toMatchObject({ code: "NOT_FOUND" });
});
