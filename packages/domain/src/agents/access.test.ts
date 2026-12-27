import { call } from "@orpc/server";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { expect, test } from "vitest";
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
  plugins,
  questions,
  runs,
  skillPackages,
  stepRuns,
  triggers,
  workspaceMembers,
} from "../db/schema.ts";
import { forced, settled } from "../db/test-support.ts";
import { storedSentence } from "../messages/index.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { stemOf } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { kit, MINUTE, privateMail, type PrivateMail } from "../triggers/test-support-private.ts";

// Who an agent is open to, as its owner changes it (`setAccess`): what stands on it as it becomes private, and what it leaves as it is opened.

type Context = PrivateMail["pat"];
const NOT_FOUND = { code: "NOT_FOUND" };
const FORBIDDEN = { code: "FORBIDDEN" };

async function setup() {
  const s = await privateMail(["shared"]);
  const make = (by: Context, name: string, extra: object = {}) =>
    call(router.agents.create, { name, harnessId: s.harnessId, systemPrompt: "Be brief.", ...extra }, { context: by });
  const agent = await make(s.pat, "Notes");
  const set = (by: Context, access: "private" | "workspace", id = agent.id) => call(router.agents.setAccess, { id, access }, { context: by });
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
  return { ...s, made: agent, makeAgent: make, set, get, trigger, start, chat, consult };
}

test("agent access › its owner alone makes it private or opens it; Stem, one a workflow uses and one of nobody's stay the workspace's", async () => {
  const s = await setup();
  for (const context of [s.sam, s.mia, s.owner])
    await expect(s.set(context, "private")).rejects.toMatchObject({ ...FORBIDDEN, data: { key: "agent.ownAccess" } });
  // As it is already: nothing asked for.
  await s.set(s.sam, "workspace");
  await s.set(s.pat, "private");
  for (const context of [s.sam, s.mia, s.owner]) await expect(s.set(context, "workspace")).rejects.toMatchObject(NOT_FOUND);
  await s.set(s.pat, "workspace");
  const rows = await s.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "agent.updated"), eq(audit.resourceId, s.made.id)))
    .orderBy(audit.id);
  expect(rows.map((r) => r.details)).toEqual([{ status: "private" }, { status: "workspace" }]);

  const stem = await stemOf(s.pat, s.harnessId);
  await expect(s.set(s.pat, "private", stem.agentId)).rejects.toMatchObject({ ...FORBIDDEN, data: { key: "agent.guard.private" } });
  const def = {
    trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Go" } },
    steps: [{ id: "n_ask", key: "ask", type: "agent", name: "Ask", agentId: s.made.id, prompt: "Go." }],
    edges: [{ from: "n_start", to: "n_ask" }],
  };
  const flow = await call(router.workflows.save, { name: "Brief", def: def as never }, { context: s.sam });
  await expect(s.set(s.pat, "private")).rejects.toMatchObject({ code: "CONFLICT", data: { key: "agent.workflowUses" } });
  await call(router.workflows.delete, { id: flow.id }, { context: s.sam });
  await s.set(s.pat, "private");
  // Its owner's own workflow neither: everyone reads what a workflow runs.
  await expect(call(router.workflows.save, { name: "Brief", def: def as never }, { context: s.pat })).rejects.toMatchObject(NOT_FOUND);
  // Whose owner was deleted: nobody's to make private.
  const orphan = await s.makeAgent(s.pat, "Orphan");
  await s.db.update(agents).set({ ownerId: null }).where(eq(agents.id, orphan.id));
  for (const context of [s.pat, s.owner]) await expect(s.set(context, "private", orphan.id)).rejects.toMatchObject(FORBIDDEN);
});

test("agent access › made private, its triggers are private, a colleague's stops and stays, it leaves its plugin and every list, and only its owner talks to it", async () => {
  const s = await setup();
  const pluginId = await kit(s);
  await s.db
    .update(agents)
    .set({ pluginId, pluginComponent: "Notes", upstream: { name: "Notes" } })
    .where(eq(agents.id, s.made.id));
  await s.db
    .update(plugins)
    .set({ created: { agent: [s.made.id], from: { "agent:Notes": s.made.id } } })
    .where(eq(plugins.id, pluginId));
  const [mine, sams] = [await s.trigger(s.pat, s.CONFIGS.schedule), await s.trigger(s.sam, s.CONFIGS.schedule)];
  const lister = await s.makeAgent(s.sam, "Lister", { consultMode: "whitelist", consults: [{ agentId: s.made.id }] });
  const chatId = await s.chat(s.sam);
  const theirs = await s.start(s.sam, chatId);
  const asking = await s.start(s.sam, (await s.trigger(s.sam, s.CONFIGS.button, lister.id)).id);
  const waiting = await s.consult(asking, s.made.id);
  expect(waiting.consultRunId).not.toBeNull();

  await s.set(s.pat, "private");
  const rows = await s.db.select().from(triggers).where(eq(triggers.agentId, s.made.id));
  expect(rows.map((t) => t.access)).toEqual(["private", "private", "private"]);
  expect(await s.db.select().from(agentConsults).where(eq(agentConsults.consultedId, s.made.id))).toEqual([]);
  // The consult under way ended with the list it was on.
  expect(await waiting.row()).toMatchObject({ status: "answered", answer: { kind: "consult", outcome: "failed" } });
  expect((await s.db.select().from(runs).where(eq(runs.id, waiting.consultRunId!)))[0]!.status).toBe("failed");
  expect(await s.get()).toMatchObject({ pluginId: null, upstream: null, access: "private" });
  expect((await s.db.select().from(plugins).where(eq(plugins.id, pluginId)))[0]!.created).toEqual({ agent: [], from: {} });

  // The colleague's trigger fires nothing, nor can they write in the chat they had, which stays theirs to read.
  s.time.add(10 * MINUTE);
  await s.scheduler.tick();
  expect([(await s.jobsOf(mine.id)).map((r) => [r.ownerId, r.conversationId === r.id]), await s.jobsOf(sams.id)]).toEqual([[["pat", true]], []]);
  await expect(call(router.triggers.get, { id: sams.id }, { context: s.sam })).rejects.toMatchObject(NOT_FOUND);
  await expect(s.start(s.sam, chatId)).rejects.toMatchObject(NOT_FOUND);
  await expect(s.owner.engine.startJob(chatId, "sam")).rejects.toMatchObject(NOT_FOUND);
  await expect(call(router.runs.sendChat, { runId: theirs, text: "Hello?" }, { context: s.sam })).rejects.toMatchObject({
    data: { key: "engine.agentPrivate" },
  });
  expect(await call(router.runs.get, { runId: theirs }, { context: s.sam })).toBeDefined();
  // Nobody opens a trigger of it, nor makes one that is.
  await expect(call(router.triggers.update, { id: mine.id, access: "workspace" }, { context: s.pat })).rejects.toMatchObject({
    data: { key: "triggers.agentPrivate" },
  });
  expect((await s.trigger(s.pat, s.CONFIGS.button)).access).toBe("private");
  // Its owner has a chat of their own.
  const own = await s.chat(s.pat);
  expect(own).not.toBe(chatId);
  expect(await s.chat(s.pat)).toBe(own);
  expect(await s.start(s.pat, own)).toBeDefined();

  await s.set(s.pat, "workspace");
  s.time.add(10 * MINUTE);
  await s.scheduler.tick();
  expect((await s.jobsOf(sams.id)).map((r) => r.ownerId)).toEqual(["sam"]);
});

test("agent access › made private, each Job of it that waits for an answer and isn't its owner's own stops then, saying why, and what it asked goes", async () => {
  const s = await setup();
  const { engine } = s.owner;
  /** The Job's session asks its person whether it may run a command. */
  const ask = async (runId: string) => {
    const questionId = `ask_${runId}`;
    const [step] = await s.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
    const payload = { kind: "permission" as const, toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false };
    const at = { runnerId: step!.runnerId! };
    await engine.onHarnessEvent(step!.sessionId!, { type: "turn-start", turnId: "turn", interruptible: true }, { ...at, seq: 1_000 });
    await engine.onHarnessEvent(step!.sessionId!, { type: "question", questionId, payload }, { ...at, seq: 1_001 });
    return async () => {
      const [q] = await s.db.select().from(questions).where(eq(questions.runnerQuestionId, questionId));
      const [run] = await s.db.select().from(runs).where(eq(runs.id, runId));
      return [run!.status, q!.status, run!.error && storedSentence(run!.error)];
    };
  };
  const button = await s.trigger(s.sam, s.CONFIGS.button);
  const schedule = await s.trigger(s.pat, s.CONFIGS.schedule);
  s.time.add(MINUTE);
  await s.scheduler.tick();
  await engine.idle();
  const theirs = [await s.start(s.sam, button.id), await s.start(s.sam, await s.chat(s.sam)), (await s.jobsOf(schedule.id))[0]!.id];
  const [own, shared] = [await s.start(s.pat, await s.chat(s.pat)), await s.start(s.pat, await s.chat(s.pat))];
  await call(router.runs.share, { runId: shared, version: 0 }, { context: s.pat });
  const waiting = ["waiting", "pending", null];
  const [closed, kept] = [await Promise.all(theirs.map(ask)), await Promise.all([own, shared].map(ask))];
  for (const read of [...closed, ...kept]) expect(await read()).toEqual(waiting);
  // One that asks an agent, the Job made of that one included.
  const notes = { id: s.made.id, name: "Notes", harnessId: s.harnessId, systemPrompt: "Be brief." };
  await call(router.agents.update, { ...notes, consultMode: "auto" }, { context: s.pat });
  const asking = await s.start(s.sam, button.id);
  const consult = await s.consult(asking, s.agent.id);
  expect(consult.consultRunId).not.toBeNull();
  // And a message queued behind what its chat waits for.
  const { queuedId } = await engine.sendChat(theirs[1]!, "And this.");
  expect(queuedId).toBeDefined();

  await s.set(s.pat, "private");
  await engine.idle();
  for (const read of closed) expect(await read()).toEqual(["failed", "expired", "Notes is private now: only its owner uses it."]);
  expect((await consult.row()).status).toBe("expired");
  const ended = await s.db
    .select({ status: runs.status })
    .from(runs)
    .where(inArray(runs.id, [asking, consult.consultRunId!]));
  expect(ended.map((r) => r.status)).toEqual(["failed", "failed"]);
  expect(await s.db.select().from(chatQueue).where(eq(chatQueue.id, queuedId!))).toMatchObject([{ state: "failed" }]);
  // Nothing left for a colleague to answer.
  expect(await call(router.questions.list, { status: "pending" }, { context: s.sam })).toEqual([]);
  // Its owner's own goes on, and the one they share once they stop.
  for (const read of kept) expect(await read()).toEqual(waiting);
});

test("agent access › opened, it alone opens: its triggers and past Jobs stay its owner's, its memory stays without what they cleared, and no account is granted", async () => {
  const s = await setup();
  await s.set(s.pat, "private");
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

  await s.set(s.pat, "workspace");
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
  await s.set(s.pat, "private");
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
  await s.set(s.pat, "workspace");
  for (const q of [first, second]) expect(await q.row()).toMatchObject({ status: "answered", answer: { outcome: "failed" } });
  // The rest stays with its Job, its owner's.
  expect((await stays.row()).status).toBe("pending");
  expect((await s.db.select().from(agentConsults).where(eq(agentConsults.agentId, s.made.id))).map((c) => c.consultedId)).toEqual([s.agent.id]);
  expect(await call(router.questions.list, { status: "all", agentId: s.agent.id }, { context: s.sam })).toEqual([]);
});

test("agent access › its owner's own private conversation alone consults it, and is shared by nobody while it has a Job there", async () => {
  const s = await setup();
  await s.set(s.pat, "private");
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

test("agent access › a conversation shared before its agent was made private goes on only once its owner stops sharing it", async () => {
  const s = await setup();
  const runId = await s.start(s.pat, await s.chat(s.pat));
  const { version } = await call(router.runs.share, { runId, version: 0 }, { context: s.pat });
  await s.set(s.pat, "private");
  const send = () => call(router.runs.sendChat, { runId, text: "Go on." }, { context: s.pat });
  await expect(send()).rejects.toMatchObject({ data: { key: "engine.agentPrivateShared" } });
  // Its name isn't told to who still reads it.
  const seen = await call(router.runs.conversations, { runId }, { context: s.sam });
  expect(seen).toMatchObject([{ id: runId, agentName: "Private agent", canContinue: false }]);
  await call(router.runs.unshare, { runId, version }, { context: s.pat });
  await expect(send()).resolves.toBeDefined();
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
  expect(await pollable()).toEqual([[false, ["Notes"]]]);
  await s.set(s.pat, "private");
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
  await s.set(s.pat, "private");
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

const USES: Record<string, (s: Awaited<ReturnType<typeof setup>>, chatId: string) => Promise<unknown>> = {
  "starts a Job of it": (s, chatId) => s.owner.engine.startJob(chatId, "sam"),
  "makes a trigger on it": (s) => s.trigger(s.sam, s.CONFIGS.schedule),
};
test.each(Object.keys(USES).flatMap((use) => (["its owner", "the colleague"] as const).map((first) => [use, first] as const)))(
  "agent access › a colleague %s as its owner makes it private, %s first: before it, or not at all",
  async (use, first) => {
    const s = await setup();
    const chatId = await s.chat(s.sam);
    const [close, uses] = [() => s.set(s.pat, "private"), () => USES[use]!(s, chatId)];
    const [a, b] = first === "its owner" ? [close, uses] : [uses, close];
    const hold = (tx: Parameters<Parameters<typeof forced>[1]>[0]) => tx.select().from(agents).where(eq(agents.id, s.made.id)).for("update");
    const ended = onPostgres ? await forced(s.db, hold, a, b) : [await settled(a()), await settled(b())];
    const [closed, used] = first === "its owner" ? ended : ended.toReversed();
    expect(closed).toBeNull();
    expect(used).toEqual(first === "its owner" ? expect.objectContaining(NOT_FOUND) : null);
    const rows = await s.db.select().from(triggers).where(eq(triggers.agentId, s.made.id));
    expect(rows.map((t) => t.access)).toEqual(rows.map(() => "private"));
    expect(rows).toHaveLength(use === "makes a trigger on it" && first === "the colleague" ? 2 : 1);
  },
);

test("agent access › the Audit hides one deleted while private by its access, never by a name an open one may have too", async () => {
  const s = await setup();
  const named = await s.makeAgent(s.pat, "Private agent");
  await s.set(s.pat, "private");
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

test("agent access › who deletes a skill a private agent uses is told that an agent does, by its name only when they may open it", async () => {
  const s = await setup();
  await s.db.insert(skillPackages).values({ id: "skill_notes", workspaceId: s.owner.workspaceId, ownerId: "pat", name: "notes", description: "Notes" });
  await s.db.insert(agentSkills).values({ agentId: s.made.id, packageId: "skill_notes" });
  await s.set(s.pat, "private");
  const remove = (context: Context) => call(router.skills.delete, { packageId: "skill_notes" }, { context });
  for (const context of [s.sam, s.mia]) await expect(remove(context)).rejects.toMatchObject({ code: "CONFLICT", message: "An agent uses this skill." });
  await expect(remove(s.pat)).rejects.toMatchObject({ message: "The agent “Notes” uses this skill." });
  // One the reader may open is named, whichever was given it first.
  await s.db.insert(agentSkills).values({ agentId: s.agent.id, packageId: "skill_notes" });
  await expect(remove(s.sam)).rejects.toMatchObject({ message: "The agent “Clerk” uses this skill." });
});

const usingNotes = (agentId: string) => ({
  trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Go" } },
  steps: [{ id: "n_ask", key: "ask", type: "agent", name: "Ask", agentId, prompt: "Go." }],
  edges: [{ from: "n_start", to: "n_ask" }],
});
/** What a colleague does as Pat makes Notes private, readied while it is the workspace's; and what of it is left once they were too late. */
type Race = { go: () => Promise<unknown>; kept?: () => Promise<unknown> };
const RACES: Record<string, (s: Awaited<ReturnType<typeof setup>>) => Race | Promise<Race>> = {
  "deletes it": (s) => ({ go: () => call(router.agents.delete, { id: s.made.id }, { context: s.sam }) }),
  "saves a workflow with it": (s) => ({
    go: () => call(router.workflows.save, { name: "Brief", def: usingNotes(s.made.id) as never }, { context: s.sam }),
  }),
  "lets it run a tool's action": async (s) => {
    const notes = { id: s.made.id, name: "Notes", harnessId: s.harnessId, systemPrompt: "Be brief.", toolIds: [s.toolIds.shared] };
    await call(router.agents.update, { ...notes, toolPermissions: [{ toolId: s.toolIds.shared, unasked: [] }] }, { context: s.pat });
    const change = { agentId: s.made.id, toolId: s.toolIds.shared, action: "list", permission: "run" as const };
    const kept = () => s.db.select().from(agentToolDecisions).where(eq(agentToolDecisions.agentId, s.made.id));
    return { go: () => call(router.agents.setToolPermission, change, { context: s.sam }), kept };
  },
  "deletes a trigger of it": async (s) => {
    const { id } = await s.trigger(s.pat, s.CONFIGS.schedule);
    const kept = () => s.db.select({ id: triggers.id }).from(triggers).where(eq(triggers.id, id));
    return { go: () => call(router.triggers.delete, { id }, { context: s.sam }), kept };
  },
  "renames a trigger of it": async (s) => {
    const { id } = await s.trigger(s.pat, s.CONFIGS.schedule);
    const kept = () => s.db.select({ name: triggers.name }).from(triggers).where(eq(triggers.id, id));
    return { go: () => call(router.triggers.update, { id, name: "Evening" }, { context: s.sam }), kept };
  },
  ...Object.fromEntries(
    (["writes", "removes", "reverts"] as const).map((act) => [
      `${act} its memory`,
      async (s: Awaited<ReturnType<typeof setup>>) => {
        const where = { scope: "agent" as const, agentId: s.made.id };
        const entry = { path: "kept.md", name: "Kept", description: "Kept", type: "fact" as const, body: "By Pat" };
        const { id } = await call(router.memories.write, { where, entry }, { context: s.pat });
        const acts = {
          writes: () => call(router.memories.write, { where, entry: { ...entry, body: "By Sam" }, revision: 1 }, { context: s.sam }),
          removes: () => call(router.memories.remove, { id }, { context: s.sam }),
          reverts: () => call(router.memories.revert, { id }, { context: s.sam }),
        };
        const kept = () => s.db.select().from(memories).where(eq(memories.agentId, s.made.id));
        return { go: acts[act], kept };
      },
    ]),
  ),
};
test.skipIf(!onPostgres).each(Object.keys(RACES).flatMap((use) => (["its owner", "the colleague"] as const).map((first) => [use, first] as const)))(
  "agent access › a colleague who %s as its owner makes it private, %s first: the second finds what the first left",
  async (use, first) => {
    const s = await setup();
    const { go, kept = () => Promise.resolve(null) } = await RACES[use]!(s);
    const before = await kept();
    const close = () => s.set(s.pat, "private");
    const [a, b] = first === "its owner" ? [close, go] : [go, close];
    const hold = (tx: Parameters<Parameters<typeof forced>[1]>[0]) => tx.select().from(agents).where(eq(agents.id, s.made.id)).for("update");
    const [won, lost] = await forced(s.db, hold, a, b);
    expect(won).toBeNull();
    if (first === "its owner") {
      expect(lost).toMatchObject(NOT_FOUND);
      expect(await kept()).toEqual(before);
    } else if (use === "deletes it") expect(lost).toMatchObject(NOT_FOUND);
    else if (use === "saves a workflow with it") expect(lost).toMatchObject({ code: "CONFLICT", data: { key: "agent.workflowUses" } });
    else {
      expect(lost).toBeNull();
      expect(await kept()).not.toEqual(before);
    }
  },
);
