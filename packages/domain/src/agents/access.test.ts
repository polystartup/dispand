import { call } from "@orpc/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import type { Tx } from "../db/client.ts";
import {
  agentConsults,
  agentSkills,
  agents,
  agentToolDecisions,
  agentTools,
  audit,
  chatQueue,
  conversationReads,
  memories,
  memoryRevisions,
  questions,
  runLimits,
  runs,
  skillPackages,
  skillPackageTools,
  stepRuns,
  tools,
  workspaceMembers,
} from "../db/schema.ts";
import { forced, settled, waitingSessions } from "../db/test-support.ts";
import { limitUsed } from "../access/limit-writes.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { stemOf } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { kit, MINUTE, privateMail, type PrivateMail } from "../triggers/test-support-private.ts";

// Who an agent is open to, private as it is made until its owner opens it (`setAccess`), and what it leaves as it is opened.

type Context = PrivateMail["pat"];
const NOT_FOUND = { code: "NOT_FOUND" };

async function setup() {
  const s = await privateMail(["shared"]);
  const make = (by: Context, name: string, extra: object = {}) =>
    call(router.agents.create, { name, harnessId: s.harnessId, systemPrompt: "Be brief.", ...extra }, { context: by });
  const agent = await make(s.pat, "Notes", { access: "private" });
  const open = (by: Context, id = agent.id) => call(router.agents.setAccess, { id, access: "workspace" }, { context: by });
  const get = async (id = agent.id) => (await s.db.select().from(agents).where(eq(agents.id, id)))[0]!;
  const trigger = (by: Context, config: object, agentId = agent.id) =>
    call(router.triggers.create, { agentId, name: "Morning", instructions: "Work.", config: config as never }, { context: by });
  const start = async (by: Context, triggerId: string) => (await call(router.jobs.start, { triggerId }, { context: by })).runId;
  const chat = async (by: Context, agentId = agent.id) => (await call(router.agents.chat, { agentId }, { context: by })).triggerId;
  let seq = 0;
  /** The Job's session asks this agent a question. */
  const consult = async (runId: string, agentId: string) => {
    // A chat's session is its trigger's step's, a Job's its own.
    const [step] = await s.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
    const { sessionId, runnerId } = step!;
    const questionId = `rq_${++seq}`;
    await s.owner.engine.onHarnessEvent(
      sessionId!,
      { type: "question", questionId, payload: { kind: "consult", agentId, question: "Which plan?" } },
      { runnerId: runnerId!, seq },
    );
    const row = async () => (await s.db.select().from(questions).where(eq(questions.runnerQuestionId, questionId)))[0]!;
    return { ...(await row()), row };
  };
  return { ...s, made: agent, makeAgent: make, open, get, trigger, start, chat, consult };
}

test("agent access › its owner alone opens a private agent, and nobody makes one of the workspace's private", async () => {
  const s = await setup();
  for (const context of [s.sam, s.mia, s.owner]) await expect(s.open(context)).rejects.toMatchObject(NOT_FOUND);
  await s.open(s.pat);
  // As it is already: nothing asked for.
  for (const context of [s.pat, s.sam]) await s.open(context);
  for (const context of [s.pat, s.sam, s.mia, s.owner])
    await expect(call(router.agents.setAccess, { id: s.made.id, access: "private" } as never, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await s.get()).toMatchObject({ access: "workspace", ownerId: "pat" });
  const rows = await s.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "agent.updated"), eq(audit.resourceId, s.made.id)));
  expect(rows.map((r) => r.details)).toEqual([{ status: "workspace" }]);
});

test("agent access › a private agent's triggers are private, none is opened before it, its owner has a chat of their own, and no workflow uses it", async () => {
  const s = await setup();
  const mine = await s.trigger(s.pat, s.CONFIGS.schedule);
  expect([mine.access, (await s.trigger(s.pat, s.CONFIGS.button)).access]).toEqual(["private", "private"]);
  await expect(call(router.triggers.update, { id: mine.id, access: "workspace" }, { context: s.pat })).rejects.toMatchObject({
    data: { key: "triggers.agentPrivate" },
  });
  s.time.add(10 * MINUTE);
  await s.scheduler.tick();
  expect((await s.jobsOf(mine.id)).map((r) => [r.ownerId, r.conversationId === r.id])).toEqual([["pat", true]]);
  const own = await s.chat(s.pat);
  expect(await s.chat(s.pat)).toBe(own);
  expect(await s.start(s.pat, own)).toBeDefined();
  await expect(s.chat(s.sam)).rejects.toMatchObject(NOT_FOUND);
  await expect(s.owner.engine.startJob(own, "sam")).rejects.toMatchObject(NOT_FOUND);
  // Its owner's own workflow neither: everyone reads what a workflow runs.
  await expect(call(router.workflows.save, { name: "Brief", def: usingNotes(s.made.id) as never }, { context: s.pat })).rejects.toMatchObject(NOT_FOUND);
});

test("agent access › opened, it alone opens: its triggers and past Jobs stay its owner's, its memory stays without what they cleared, and no account is granted", async () => {
  const s = await setup();
  const button = await s.trigger(s.pat, s.CONFIGS.button);
  const past = await s.start(s.pat, button.id);
  const talk = await s.start(s.pat, await s.chat(s.pat));
  const where = { scope: "agent" as const, agentId: s.made.id };
  const write = (path: string, body: string, revision?: number) =>
    call(router.memories.write, { where, entry: { path, name: path, description: path, type: "fact", body }, revision }, { context: s.pat });
  const kept = await write("kept.md", "First words");
  await write("kept.md", "Kept words", 1);
  const cleared = await write("cleared.md", "Cleared words");
  const opening = () => call(router.agents.opening, { id: s.made.id }, { context: s.pat });
  expect(await opening()).toEqual({ memory: true, waiting: 0, triggers: true });
  await call(router.memories.remove, { id: cleared.id }, { context: s.pat });

  await s.open(s.pat);
  const [read] = await call(router.agents.list, undefined, { context: s.sam }).then((all) => all.filter((a) => a.id === s.made.id));
  expect(read).toMatchObject({ name: "Notes", access: "workspace", systemPrompt: "Be brief." });
  expect((await call(router.triggers.list, { agentId: s.made.id }, { context: s.sam })).map((t) => t.id)).toEqual([]);
  for (const runId of [past, talk]) await expect(call(router.runs.get, { runId }, { context: s.sam })).rejects.toMatchObject(NOT_FOUND);
  expect((await call(router.runs.list, { agentId: s.made.id }, { context: s.sam })).length).toBe(0);
  const told = JSON.stringify(await call(router.memories.list, where, { context: s.sam }));
  expect([told.includes("Kept words"), told.includes("Cleared words"), told.includes("First words")]).toEqual([true, false, false]);
  expect(await s.db.select().from(memories).where(eq(memories.id, cleared.id))).toEqual([]);
  expect((await s.db.select().from(memoryRevisions).where(eq(memoryRevisions.memoryId, kept.id))).map((r) => [r.revision, r.body])).toEqual([
    [1, "Kept words"],
  ]);
  // Its history goes on from there.
  await call(
    router.memories.write,
    { where, entry: { path: "kept.md", name: "Kept", description: "Kept", type: "fact", body: "By Sam" }, revision: 1 },
    { context: s.sam },
  );
  await call(router.memories.revert, { id: kept.id }, { context: s.sam });
  expect(JSON.stringify(await call(router.memories.list, where, { context: s.mia }))).toContain("Kept words");
  // That its owner has private triggers on it is told to nobody else, though anyone may ask what opening it would say.
  expect(await call(router.agents.opening, { id: s.made.id }, { context: s.sam })).toMatchObject({ triggers: false });
  // Each trigger is opened on its own page.
  expect(await call(router.triggers.update, { id: button.id, access: "workspace" }, { context: s.pat })).toMatchObject({ access: "workspace" });
  // A colleague has a chat with it, not its owner's.
  expect(await s.start(s.sam, await s.chat(s.sam))).toBeDefined();
});

test("agent access › opening ends the consults that wait on the private agents it listed, as many as its owner is told, and is not refused when more do", async () => {
  const s = await setup();
  const other = await s.makeAgent(s.pat, "Ledger", { access: "private" });
  const fields = { id: s.made.id, name: "Notes", harnessId: s.harnessId, systemPrompt: "Be brief." };
  await call(router.agents.update, { ...fields, consultMode: "whitelist", consults: [{ agentId: other.id }, { agentId: s.agent.id }] }, { context: s.pat });
  // A colleague's list, or one the workspace opens, takes neither.
  const listing = { ...s.clerk, id: s.agent.id, consultMode: "whitelist" as const, consults: [{ agentId: other.id }] };
  for (const context of [s.sam, s.pat])
    await expect(call(router.agents.update, listing, { context })).rejects.toMatchObject({ data: { key: "agent.notFound" } });

  const button = await s.trigger(s.pat, s.CONFIGS.button);
  const job = await s.start(s.pat, button.id);
  const [first, stays] = [await s.consult(job, other.id), await s.consult(job, s.agent.id)];
  expect([first.consultRunId, stays.consultRunId]).not.toContain(null);
  const opening = await call(router.agents.opening, { id: s.made.id }, { context: s.pat });
  expect(opening).toEqual({ memory: false, waiting: 1, triggers: true });
  // One more since the dialog was read.
  const second = await s.consult(await s.start(s.pat, button.id), other.id);
  await s.open(s.pat);
  for (const q of [first, second]) expect(await q.row()).toMatchObject({ status: "answered", answer: { outcome: "failed" } });
  // The rest stays with its Job, its owner's.
  expect((await stays.row()).status).toBe("pending");
  expect((await s.db.select().from(agentConsults).where(eq(agentConsults.agentId, s.made.id))).map((c) => c.consultedId)).toEqual([s.agent.id]);
  expect(await call(router.questions.list, { status: "all", agentId: s.agent.id }, { context: s.sam })).toEqual([]);
});

test("agent access › its owner's own private conversation alone consults it, and is shared by nobody while it has a Job there", async () => {
  const s = await setup();
  // On Stem's side of `configure`, which an older runner's session doesn't cross.
  await s.db
    .update(agents)
    .set({ bundles: ["configure"] })
    .where(eq(agents.id, s.made.id));
  const stem = await stemOf(s.pat, s.harnessId);
  const [pats, sams, shared] = [await s.start(s.pat, stem.triggerId), await s.start(s.sam, stem.triggerId), await s.start(s.pat, stem.triggerId)];
  const listed = async (runId: string) => (await s.db.select().from(runs).where(eq(runs.id, runId)))[0]!.snapshot!.consults!.map((c) => c.agentId);
  expect([(await listed(pats)).includes(s.made.id), (await listed(sams)).includes(s.made.id)]).toEqual([true, false]);
  // Shared, everyone reads what it says: it asks it no more.
  await call(router.runs.share, { runId: shared, version: 0 }, { context: s.pat });
  expect(await (await s.consult(shared, s.made.id)).row()).toMatchObject({ status: "answered", consultRunId: null });
  expect(await (await s.consult(sams, s.made.id)).row()).toMatchObject({ status: "answered", consultRunId: null });

  const asked = await s.consult(pats, s.made.id);
  const [consulted] = await s.db.select().from(runs).where(eq(runs.id, asked.consultRunId!));
  expect(consulted).toMatchObject({ agentId: s.made.id, ownerId: "pat", conversationId: pats });
  await expect(call(router.runs.get, { runId: consulted!.id }, { context: s.sam })).rejects.toMatchObject(NOT_FOUND);
  await expect(call(router.runs.share, { runId: pats, version: 0 }, { context: s.pat })).rejects.toMatchObject({
    code: "CONFLICT",
    data: { key: "agent.privateChat" },
  });
  expect((await call(router.runs.access, { runId: pats }, { context: s.pat })).conversation).toMatchObject({ mine: true, canShare: false });

  // What a chat read of it is said to its person before they share it.
  const reading = await s.start(s.pat, stem.triggerId);
  const job: JobIdentity = { runId: reading, ownerId: "pat", workspaceId: s.owner.workspaceId, agentId: stem.agentId };
  expect(await callPlatformTool(s.owner, job, "agents_get", { id: s.made.id })).toMatchObject({ ok: true, output: { name: "Notes" } });
  expect(await s.db.select().from(conversationReads).where(eq(conversationReads.conversationId, reading))).toMatchObject([{ source: "agents" }]);
  expect(await call(router.runs.get, { runId: reading }, { context: s.pat })).toMatchObject({ privateReads: { agents: true, conversations: 0 } });
});

test("agent access › a Job keeps the private agent it reads on its run, and a conversation holding it is shared by nobody, whichever comes first", async () => {
  const s = await setup();
  await s.db
    .update(agents)
    .set({ bundles: ["configure"] })
    .where(eq(agents.id, s.made.id));
  const stem = await stemOf(s.pat, s.harnessId);
  const job = async () => {
    const runId = await s.start(s.pat, stem.triggerId);
    return { runId, ownerId: "pat", workspaceId: s.owner.workspaceId, agentId: stem.agentId } satisfies JobIdentity;
  };
  const limits = async (runId: string) => (await s.db.select().from(runLimits).where(eq(runLimits.runId, runId))).map((l) => `${l.itemType}:${l.itemId}`);
  const share = (runId: string) => call(router.runs.share, { runId, version: 0 }, { context: s.pat });

  // Read, then shared: kept on its run, and named to its person, who may open it.
  const reading = await job();
  expect(await callPlatformTool(s.owner, reading, "agents_get", { id: s.made.id })).toMatchObject({ ok: true });
  expect(await limits(reading.runId)).toEqual([`agent:${s.made.id}`]);
  await expect(share(reading.runId)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "agent.limitedChat" }, message: expect.stringContaining("Notes") });
  expect((await call(router.runs.access, { runId: reading.runId }, { context: s.pat })).conversation).toMatchObject({ canShare: false });
  // Listing gives every one it may open: each is kept too.
  const listing = await job();
  expect(await callPlatformTool(s.owner, listing, "agents_list", {})).toMatchObject({ ok: true });
  expect(await limits(listing.runId)).toEqual([`agent:${s.made.id}`]);
  // However many strings an answer holds: one parameter.
  const big = await job();
  const strings = [...Array.from({ length: 70_000 }, (_, i) => `cell ${i}`), s.made.id];
  await limitUsed(s.db, big, { input: [], answer: strings });
  expect(await limits(big.runId)).toEqual([`agent:${s.made.id}`]);
  // One its person can't open is not named to them.
  const sams = await call(router.agents.create, { name: "Diary", harnessId: s.harnessId, systemPrompt: "", access: "private" }, { context: s.sam });
  const other = await job();
  await s.db.insert(runLimits).values({ runId: other.runId, itemType: "agent", itemId: sams.id });
  await expect(share(other.runId)).rejects.toMatchObject({ data: { key: "agent.limitedChatUnnamed" }, message: expect.not.stringContaining("Diary") });
  // One it may not open is kept too, as an approved item makes one of its approver's.
  const making = await job();
  await limitUsed(s.db, making, { input: [], answer: [sams.id] });
  expect(await limits(making.runId)).toEqual([`agent:${sams.id}`]);

  // Shared, then read: refused, nothing kept, and the Job goes on.
  const shared = await job();
  await share(shared.runId);
  expect(await callPlatformTool(s.owner, shared, "agents_get", { id: s.made.id })).toMatchObject({ ok: false });
  expect(await limits(shared.runId)).toEqual([]);
  expect((await s.db.select().from(runs).where(eq(runs.id, shared.runId)))[0]!.status).toBe("running");
  // Shared, a call naming one it may not open keeps it on the conversation, each of its Jobs, a later one included: from
  // then on, only who may open it reads them. Its person still does.
  const later = await job();
  await s.db.update(runs).set({ conversationId: shared.runId }).where(eq(runs.id, later.runId));
  await expect(call(router.runs.get, { runId: shared.runId }, { context: s.mia })).resolves.toBeTruthy();
  await limitUsed(s.db, shared, { input: [], answer: [s.made.id] });
  expect(await limits(shared.runId)).toEqual([`agent:${s.made.id}`]);
  for (const runId of [shared.runId, later.runId]) {
    await expect(call(router.runs.get, { runId }, { context: s.mia })).rejects.toMatchObject(NOT_FOUND);
    await expect(call(router.runs.get, { runId }, { context: s.pat })).resolves.toBeTruthy();
  }
  // A limit holds back the share, never its stop.
  expect((await call(router.runs.access, { runId: shared.runId }, { context: s.pat })).conversation).not.toHaveProperty("canShare");
  // One that read its person's private agents, kept before limits were with no item, isn't shared, naming nothing.
  const before = await job();
  await s.db.insert(conversationReads).values({ conversationId: before.runId, source: "agents" });
  await expect(share(before.runId)).rejects.toMatchObject({ data: { key: "agent.limitedChatUnnamed" } });
});

// A PostgreSQL server runs them at once: PGlite, one statement at a time, would show neither wait.
test.skipIf(!onPostgres)(
  "agent access › sharing a conversation while its Job keeps a limit: whichever holds the conversation first, the other sees it",
  async () => {
    const s = await setup();
    const stem = await stemOf(s.pat, s.harnessId);
    const job = async () => {
      const runId = await s.start(s.pat, stem.triggerId);
      return { runId, ownerId: "pat", workspaceId: s.owner.workspaceId, agentId: stem.agentId } satisfies JobIdentity;
    };
    const limits = async (runId: string) => (await s.db.select().from(runLimits).where(eq(runLimits.runId, runId))).map((l) => `${l.itemType}:${l.itemId}`);
    const share = (runId: string) => call(router.runs.share, { runId, version: 0 }, { context: s.pat });

    // At the same moment, the call keeping its limit first: the share waits for it, then refuses.
    const racing = await job();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let inserted!: () => void;
    const keeping = new Promise<void>((r) => (inserted = r));
    const using = s.db.transaction(async (tx) => {
      await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, racing.runId)).for("share");
      await tx.insert(runLimits).values({ runId: racing.runId, itemType: "agent", itemId: s.made.id });
      inserted();
      await held;
    });
    await keeping;
    const sharing = share(racing.runId).then(
      () => "shared",
      (e: { data?: { key?: string } }) => e.data?.key,
    );
    await new Promise((r) => setTimeout(r, 100));
    release();
    await using;
    expect(await sharing).toBe("agent.limitedChat");

    // The share first, during the call: keeping its limits waits for it, then keeps them, and only who may open them reads it.
    const late = await job();
    let shareRelease!: () => void;
    const shareHeld = new Promise<void>((r) => (shareRelease = r));
    let locked!: () => void;
    const lockedNow = new Promise<void>((r) => (locked = r));
    const sharingTx = s.db.transaction(async (tx) => {
      await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, late.runId)).for("update");
      await tx.update(runs).set({ sharedAt: new Date(), shareVersion: 1 }).where(eq(runs.id, late.runId));
      locked();
      await shareHeld;
    });
    await lockedNow;
    const use = limitUsed(s.db, late, { input: [s.made.id], answer: ["Notes"] });
    await new Promise((r) => setTimeout(r, 100));
    shareRelease();
    await Promise.all([sharingTx, use]);
    expect(await limits(late.runId)).toEqual([`agent:${s.made.id}`]);
    await expect(call(router.runs.get, { runId: late.runId }, { context: s.mia })).rejects.toMatchObject(NOT_FOUND);
  },
);

test("agent access › what a Job used goes with what it gives: to the Job it consults, to a Job that names it", async () => {
  const s = await setup();
  // On Stem's side of `configure`, which an older runner's session doesn't cross.
  await s.db
    .update(agents)
    .set({ bundles: ["configure"] })
    .where(eq(agents.id, s.made.id));
  const stem = await stemOf(s.pat, s.harnessId);
  const limits = async (runId: string) =>
    (await s.db.select().from(runLimits).where(eq(runLimits.runId, runId))).map((l) => `${l.itemType}:${l.itemId}`).sort();
  const asker = await s.start(s.pat, stem.triggerId);
  await s.db.insert(runLimits).values({ runId: asker, itemType: "agent", itemId: "agent_gone" });
  // The Job it consults is started with what it used, as its question may hold it.
  const asked = await s.consult(asker, s.made.id);
  expect(await limits(asked.consultRunId!)).toContain("agent:agent_gone");
  // A call that names a run, as jobs_get reads it, keeps what that run and its conversation used.
  const reader = await s.start(s.pat, stem.triggerId);
  await limitUsed(s.db, { runId: reader, ownerId: "pat", workspaceId: s.owner.workspaceId }, { input: [asker], answer: [] });
  expect(await limits(reader)).toEqual(["agent:agent_gone"]);
});

test("agent access › a private agent's Jobs keep it and its trigger as they start, and every one of its Jobs keeps it as it is deleted", async () => {
  const s = await setup();
  const chatTrigger = await s.chat(s.pat, s.made.id);
  const started = await s.start(s.pat, chatTrigger);
  const of = async (runId: string) => (await s.db.select().from(runLimits).where(eq(runLimits.runId, runId))).map((l) => l.itemType).sort();
  expect(await of(started)).toEqual(["agent", "trigger"]);
  // One that has none yet (made before limits were kept) gets both on its deletion.
  await s.db.delete(runLimits).where(eq(runLimits.runId, started));
  await call(router.agents.delete, { id: s.made.id }, { context: s.pat });
  expect(await of(started)).toEqual(["agent", "trigger"]);
  // Gone, the run is its own person's alone.
  await expect(call(router.runs.get, { runId: started }, { context: s.mia })).rejects.toMatchObject(NOT_FOUND);
  await expect(call(router.runs.get, { runId: started }, { context: s.pat })).resolves.toBeTruthy();
});

test("agent access › what it uses of a plugin is told to who manages the workspace without saying whose, and its Ask holds back no one else's poll", async () => {
  const s = await setup();
  const pluginId = await kit(s);
  const pollable = async () => (await call(router.tools.pollable, { id: s.toolIds.shared }, { context: s.sam })).map((a) => [a.pollable, a.askedBy]);
  await s.db.delete(agentTools).where(eq(agentTools.agentId, s.agent.id));
  await call(
    router.agents.update,
    { id: s.made.id, name: "Notes", harnessId: s.harnessId, systemPrompt: "Be brief.", toolIds: [s.toolIds.mail, s.toolIds.shared] },
    { context: s.pat },
  );
  await s.db.delete(agentToolDecisions).where(eq(agentToolDecisions.agentId, s.made.id));
  expect(await pollable()).toEqual([[true, []]]);
  const preview = (context: Context) => call(router.plugins.uninstallPreview, { id: pluginId }, { context });
  for (const context of [s.sam, s.mia]) expect(JSON.stringify(await preview(context))).not.toContain("Notes");
  expect(await preview(s.sam)).not.toHaveProperty("privateTriggers");
  expect(await preview(s.mia)).toMatchObject({ privateTriggers: { key: "plugins.reason.privateAgentUses" } });
  // Who deletes a tool it has is told that one does, not that it is private; by name, the one they may open.
  const remove = () => call(router.tools.delete, { id: s.toolIds.shared }, { context: s.mia });
  await expect(remove()).rejects.toMatchObject({ code: "CONFLICT", message: "An agent uses this tool." });
  await s.db.insert(agentTools).values({ agentId: s.agent.id, toolId: s.toolIds.shared });
  await expect(remove()).rejects.toMatchObject({ message: "The agent “Clerk” uses this tool." });
});

test("agent access › once its owner left, a private agent runs nothing and stays, for who manages the workspace to delete; back, it goes on", async () => {
  const s = await setup();
  const schedule = await s.trigger(s.pat, s.CONFIGS.schedule);
  const { organizationId, workspaceId } = s.owner;
  await call(router.workspace.removePerson, { organizationId, workspaceId, userId: "pat" }, { context: s.owner });
  s.time.add(10 * MINUTE);
  await s.scheduler.tick();
  expect(await s.jobsOf(schedule.id)).toEqual([]);
  expect(await call(router.agents.closed, undefined, { context: s.mia })).toEqual([{ id: s.made.id, owner: null }]);
  await s.db.insert(workspaceMembers).values({ workspaceId, userId: "pat", role: "member" });
  s.time.add(10 * MINUTE);
  await s.scheduler.tick();
  expect((await s.jobsOf(schedule.id)).map((r) => r.ownerId)).toEqual(["pat"]);
  await call(router.agents.delete, { id: s.made.id }, { context: s.mia });
  expect(await s.db.select().from(agents).where(eq(agents.id, s.made.id))).toEqual([]);
});

test("agent access › the Audit hides one deleted while private by its access, never by a name an open one may have too", async () => {
  const s = await setup();
  const named = await s.makeAgent(s.pat, "Private agent");
  for (const id of [named.id, s.made.id]) await call(router.agents.delete, { id }, { context: s.pat });
  const deletion = async (context: Context, id: string) =>
    (await call(router.audit.list, {}, { context })).rows.filter((r) => r.action === "agent.deleted" && r.resourceId === id).map((r) => r.details);
  const memories = { memories: 0, privateMemories: 0 };
  expect(await deletion(s.mia, named.id)).toEqual([{ agentName: "Private agent", access: "workspace", ...memories }]);
  expect(await deletion(s.mia, s.made.id)).toEqual([]);
  const rows = await s.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "agent.deleted"), eq(audit.resourceId, s.made.id)));
  expect(rows.map((r) => r.details)).toEqual([{ agentName: "Private agent", access: "private", ...memories }]);
});

test("agent access › a private agent holds back no colleague's deletion of a skill or a tool it uses, and loses it; its owner is told, by its name", async () => {
  const s = await setup();
  const has = async () => [
    (await s.db.select().from(agentSkills).where(eq(agentSkills.agentId, s.made.id))).length,
    (await s.db.select().from(agentTools).where(eq(agentTools.agentId, s.made.id))).length,
  ];
  const lost = async () => (await s.db.select().from(audit).where(eq(audit.resourceId, s.made.id))).filter((r) => r.action === "agent.updated").length;
  await s.db.insert(skillPackages).values({ id: "skill_notes", workspaceId: s.owner.workspaceId, ownerId: "pat", name: "notes", description: "Notes" });
  await s.db.insert(agentSkills).values({ agentId: s.made.id, packageId: "skill_notes" });
  const remove = (context: Context) => call(router.skills.delete, { packageId: "skill_notes" }, { context });
  await s.db.insert(skillPackageTools).values({ packageId: "skill_notes", toolId: s.toolIds.shared });
  await s.db.insert(agentToolDecisions).values({ agentId: s.made.id, toolId: s.toolIds.shared, action: "list", decision: "run" });
  await expect(remove(s.pat)).rejects.toMatchObject({ message: "The agent “Notes” uses this skill." });
  // One the reader may open is named, whichever was given it first.
  await s.db.insert(agentSkills).values({ agentId: s.agent.id, packageId: "skill_notes" });
  await expect(remove(s.sam)).rejects.toMatchObject({ message: "The agent “Clerk” uses this skill." });
  await s.db.delete(agentSkills).where(eq(agentSkills.agentId, s.agent.id));
  await remove(s.sam);
  expect([await has(), await lost()]).toEqual([[0, 0], 1]);
  // The tool it brought is lost with it: given back, what ran asks.
  const [run] = await s.db.select().from(agentToolDecisions).where(eq(agentToolDecisions.agentId, s.made.id));
  expect(run!.decision).toBe("ask");

  // A shared account Sam began to connect and never finished, theirs to delete.
  const begun = { ownerId: "sam", oauthStatus: "authorize" as const, signedInAt: null };
  await s.db.update(tools).set(begun).where(eq(tools.id, s.toolIds.shared));
  await s.db.insert(agentTools).values({ agentId: s.made.id, toolId: s.toolIds.shared });
  const removeMine = () => call(router.tools.deleteMine, { id: s.toolIds.shared }, { context: s.sam });
  await expect(removeMine()).rejects.toMatchObject({ message: "The agent “Clerk” uses this tool." });
  await s.db.delete(agentTools).where(eq(agentTools.agentId, s.agent.id));
  await removeMine();
  expect([await has(), await lost()]).toEqual([[0, 0], 2]);
});

test.skipIf(!onPostgres).each(["skill", "tool"] as const)(
  "agent access › a colleague deletes a %s as the owner of a private agent that has it saves what it may do: neither waits for the other for ever",
  async (kind) => {
    const s = await setup();
    const toolId = s.toolIds.shared;
    const row = { id: "skill_notes", workspaceId: s.owner.workspaceId, ownerId: "sam", name: "notes", description: "Notes" };
    await s.db.delete(agentTools).where(eq(agentTools.toolId, toolId));
    if (kind === "skill") {
      await s.db.insert(skillPackages).values(row);
      await s.db.insert(skillPackageTools).values({ packageId: row.id, toolId });
      await s.db.insert(agentSkills).values({ agentId: s.made.id, packageId: row.id });
    } else {
      await s.db.update(tools).set({ ownerId: "sam", oauthStatus: "authorize", signedInAt: null }).where(eq(tools.id, toolId));
      await s.db.insert(agentTools).values({ agentId: s.made.id, toolId });
    }
    const removed = () =>
      kind === "skill"
        ? call(router.skills.delete, { packageId: row.id }, { context: s.sam })
        : call(router.tools.deleteMine, { id: toolId }, { context: s.sam });
    const permit = () => call(router.agents.setToolPermission, { agentId: s.made.id, toolId, action: "list", permission: "run" }, { context: s.pat });
    const hold = (tx: Tx) =>
      kind === "skill"
        ? tx.select().from(skillPackages).where(eq(skillPackages.id, row.id)).for("update")
        : tx.select().from(tools).where(eq(tools.id, toolId)).for("update");
    expect(await forced(s.db, hold, removed, permit)).toEqual([null, expect.objectContaining(NOT_FOUND)]);
  },
);

const entry = (name: string) => ({ path: `${name}.md`, name, description: name, type: "fact" as const, body: name });
type On = { s: Awaited<ReturnType<typeof setup>>; by: { context: Context }; agentId: string; noteId: string; goneId: string; mineId: string };
const memoryOf = (agentId: string) => ({ scope: "agent" as const, agentId });
const WRITES: Record<string, (on: On) => Promise<unknown>> = {
  "a trigger": ({ s, agentId, by }) => call(router.triggers.create, { agentId, name: "Morning", instructions: "Work.", config: s.CONFIGS.button }, by),
  "a new entry": ({ agentId, by }) => call(router.memories.write, { where: memoryOf(agentId), entry: entry("new") }, by),
  "an entry's change": ({ agentId, by }) =>
    call(router.memories.write, { where: memoryOf(agentId), entry: { ...entry("note"), body: "Again" }, revision: 2 }, by),
  "an entry's removal": ({ noteId, by }) => call(router.memories.remove, { id: noteId }, by),
  "an entry accepted": ({ noteId, by }) => call(router.memories.accept, { id: noteId, revision: 2 }, by),
  "an entry reverted": ({ noteId, by }) => call(router.memories.revert, { id: noteId }, by),
  "an entry restored": ({ goneId, by }) => call(router.memories.restore, { id: goneId }, by),
  "a private entry moved": ({ agentId, mineId, by }) => call(router.memories.move, { id: mineId, revision: 1, to: memoryOf(agentId) }, by),
};
test.skipIf(!onPostgres).each(Object.keys(WRITES))(
  "agent access › %s written on an agent as a colleague deletes it is answered as for an id of none",
  async (name) => {
    const s = await setup();
    const by = { context: s.sam };
    const agentId = s.agent.id;
    const keep = async (path: string, body = path, revision?: number) =>
      (await call(router.memories.write, { where: memoryOf(agentId), entry: { ...entry(path), body }, revision }, by)).id;
    await keep("note", "Before");
    const noteId = await keep("note", "note", 1);
    // As an agent wrote it: only its words are accepted.
    const author = { type: "agent" as const, agentId, runId: "run_1", configure: false };
    await s.db.update(memories).set({ author }).where(eq(memories.id, noteId));
    const goneId = await keep("gone");
    await call(router.memories.remove, { id: goneId }, by);
    const mine = { id: "mem_mine", workspaceId: s.owner.workspaceId, ownerId: "sam", scope: "person" as const, personId: "sam", agentId, revision: 1 };
    await s.db.insert(memories).values({ ...mine, ...entry("mine"), author: { type: "user" } });
    let written!: Promise<unknown>;
    await s.db.transaction(async (tx) => {
      await tx.delete(agents).where(eq(agents.id, agentId));
      written = settled(WRITES[name]!({ s, by, agentId, noteId, goneId, mineId: mine.id }));
      await vi.waitFor(async () => expect(await waitingSessions(s.db)).toBe(1), { timeout: 10_000 });
    });
    expect(await written).toMatchObject(NOT_FOUND);
  },
);

const usingNotes = (agentId: string) => ({
  trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Go" } },
  steps: [{ id: "n_ask", key: "ask", type: "agent", name: "Ask", agentId, prompt: "Go." }],
  edges: [{ from: "n_start", to: "n_ask" }],
});
test.skipIf(!onPostgres).each(["the save", "the deletion"] as const)(
  "agent access › a workflow saved as an agent of its is deleted, %s first: never one without the other",
  async (first) => {
    const s = await setup();
    await s.open(s.pat);
    const save = () => call(router.workflows.save, { name: "Brief", def: usingNotes(s.made.id) as never }, { context: s.sam });
    const remove = () => call(router.agents.delete, { id: s.made.id }, { context: s.pat });
    const hold = (tx: Parameters<Parameters<typeof forced>[1]>[0]) => tx.select().from(agents).where(eq(agents.id, s.made.id)).for("update");
    const [won, lost] = await forced(s.db, hold, first === "the save" ? save : remove, first === "the save" ? remove : save);
    expect(won).toBeNull();
    expect(lost).toMatchObject(first === "the save" ? { code: "CONFLICT", data: { key: "agent.workflowUses" } } : NOT_FOUND);
  },
);

test("agent access › a message queued in a chat that ends as its agent is deleted fails with it", async () => {
  const s = await setup();
  const { engine } = s.owner;
  const runId = await s.start(s.pat, await s.chat(s.pat));
  const [step] = await s.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
  await engine.onHarnessEvent(step!.sessionId!, { type: "turn-start", turnId: "turn", interruptible: true }, { runnerId: step!.runnerId!, seq: 1_000 });
  const { queuedId } = await engine.sendChat(runId, "And this.");
  expect(queuedId).toBeDefined();
  await call(router.agents.delete, { id: s.made.id }, { context: s.pat });
  await engine.idle();
  expect(await s.db.select().from(chatQueue).where(eq(chatQueue.id, queuedId!))).toMatchObject([{ state: "failed" }]);
});
