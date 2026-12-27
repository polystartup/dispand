import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join, posix, sep } from "node:path";
import type { HarnessEvent, QuestionPayload } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import ts from "typescript";
import { expect, onTestFinished, test, vi } from "vitest";
import { CloudRunner, noTools } from "../cloud/runner.ts";
import { fakeModel, say } from "../cloud/test-model.ts";
import {
  agentConsults,
  agents,
  agentSkills,
  agentTables,
  agentToolDecisions,
  agentTools,
  chatQueue,
  memories,
  messages,
  questions,
  runs,
  skillPackages,
  stepRuns,
  tables,
  tools,
} from "../db/schema.ts";
import { forced, settled } from "../db/test-support.ts";
import { agentPrint } from "../engine/agent-print.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { consultProblem } from "../engine/consults.ts";
import { Engine } from "../engine/engine.ts";
import { RoutingAdapter } from "../engine/routing-adapter.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { sessionHolds, sessionTooling } from "../engine/tooling.ts";
import { memoryForJob } from "../memory/read.ts";
import type { MemoryAuthor } from "../memory/model.ts";
import { removeMemory, writeMemory } from "../memory/store.ts";
import { rendered, storedSentence } from "../messages/index.ts";
import { callPlatformTool, type JobIdentity, toolsOf } from "../platform/call.ts";
import { askedName, exposedName, exposedTools } from "../platform/exposed.ts";
import { joinCreatedTable, type Rights } from "../platform/rights.ts";
import { router } from "../rpc/router.ts";
import { WriteInput, writeSkill } from "../skills/proposed.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { owner, parse, shape, statementOf, unwrap } from "../test-support-source.ts";
import { privateMail } from "../triggers/test-support-private.ts";
import type { WorkflowDef } from "../workflows/model.ts";

// A private agent serves only its owner's own private work, decided where a run uses it (`openToRun`, `triggers/access.ts`): never by what the
// agent was as the run began. Each use is made here by a run that began while the agent was the workspace's, once a colleague's and once its
// owner's own; the last test lists every place in the code that reads or writes an agent, by the use here that covers it, or says why it is none.

const CLOSED = "Notes is private now: only its owner uses it.";
const NOTHING = "nothing";
const USED = "used";

/** Pat's agent Notes, the workspace's, with a tool, a skill, a table, a memory and an agent to consult; and an engine whose harness records what reaches it. */
async function world() {
  const s = await privateMail(["shared"]);
  const { db } = s;
  const { workspaceId } = s.owner;
  const fake = new FakeAdapter(["steer", "narrowPermissions", "connectionFor"]);
  const engine = new Engine(db, fake, undefined, undefined, undefined, s.owner.secrets);
  onTestFinished(() => engine.stop());
  const as = <C extends object>(context: C) => ({ ...context, engine });
  const [pat, sam] = [as(s.pat), as(s.sam)];
  await db.insert(skillPackages).values({ id: "skill_notes", workspaceId, ownerId: "pat", name: "notes", description: "Notes" });
  const fields = { name: "Notes", harnessId: s.harnessId, systemPrompt: "Mind the notes.", toolIds: [s.toolIds.shared], skillPackageIds: ["skill_notes"] };
  const rights = { bundles: ["data" as const], tables: [s.table.id], selfLearning: ["agent" as const] };
  const { id } = await call(
    router.agents.create,
    { ...fields, ...rights, consultMode: "whitelist", consults: [{ agentId: s.agent.id }], escalateMode: "auto" },
    { context: pat },
  );
  const where = { scope: "agent" as const, agentId: id };
  const entry = { path: "kept.md", name: "Kept", description: "Kept", type: "fact" as const, body: "Kept" };
  await call(router.memories.write, { where, entry }, { context: pat });
  /** Pat makes it private. */
  const close = () => call(router.agents.setAccess, { id, access: "private" }, { context: pat });
  /** What a Job may write on it. */
  const state = async () => ({
    agent: await db.select().from(agents).where(eq(agents.id, id)),
    tools: await db.select().from(agentTools).where(eq(agentTools.agentId, id)),
    skills: await db.select().from(agentSkills).where(eq(agentSkills.agentId, id)),
    decisions: await db.select().from(agentToolDecisions).where(eq(agentToolDecisions.agentId, id)),
    tables: await db.select().from(agentTables).where(eq(agentTables.agentId, id)),
    consults: await db.select().from(agentConsults).where(eq(agentConsults.agentId, id)),
    memory: await db.select().from(memories).where(eq(memories.agentId, id)).orderBy(asc(memories.id)),
  });
  return { ...s, engine, fake, pat, sam, id, close, state, where, entry, workspaceId, runnerId: `runner_${s.harnessId}` };
}
type World = Awaited<ReturnType<typeof world>>;

/** `by`'s chat with Notes, its session live and its first turn over. */
async function chatOf(w: World, by: World["pat"]) {
  const { triggerId } = await call(router.agents.chat, { agentId: w.id }, { context: by });
  const runId = await w.engine.startJob(triggerId, by.ownerId);
  const run = async () => (await w.db.select().from(runs).where(eq(runs.id, runId)))[0]!;
  const step = async () =>
    (
      await w.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))
    )[0]!;
  await vi.waitFor(async () => expect((await step()).startDeliveredAt).toBeTruthy());
  const { sessionId } = await step();
  let seq = 0;
  const emit = (event: HarnessEvent) => w.engine.onHarnessEvent(sessionId!, event, { runnerId: w.runnerId, seq: ++seq });
  await emit({ type: "cli-session", cliSessionId: `history_${runId}` });
  await emit({ type: "turn-start", turnId: "first", interruptible: true });
  await emit({ type: "turn-end", turnId: "first" });
  const job: JobIdentity = { runId, ownerId: by.ownerId, workspaceId: w.workspaceId, agentId: w.id };
  /** The session asks its person something; the question once it is asked. */
  const ask = async (payload: QuestionPayload) => {
    await emit({ type: "question", questionId: "rq", payload });
    return (await w.db.select().from(questions).where(eq(questions.runId, runId)))[0];
  };
  /** Why its session ended, once it did. */
  const ended = async () => {
    await w.engine.idle();
    const { status, error } = await step();
    expect(w.fake.stops).toContain(sessionId);
    return status === "failed" ? storedSentence(error!) : status;
  };
  return { runId, triggerId, sessionId: sessionId!, run, step, emit, job, ask, ended, by: { type: "user" as const, userId: by.ownerId } };
}
type Chat = Awaited<ReturnType<typeof chatOf>>;

const words = (err: unknown) => {
  if (err instanceof Error) return err.message;
  throw err;
};
const refused = (work: Promise<unknown>) => work.then(() => USED, words);
/** What a read gave: `USED` when it holds something. */
const given = (value: unknown) => ((Array.isArray(value) ? value.length > 0 : value) ? USED : NOTHING);

const authorOf = (w: World, c: Chat): MemoryAuthor => ({ type: "agent", agentId: w.id, runId: c.runId, configure: false });
/** The permission question a CLI session asks about Notes' tool. */
const toolQuestion = (w: World): QuestionPayload => ({
  ...{ kind: "permission", input: {}, canAlwaysAllow: false },
  toolName: askedName(exposedName({ id: w.toolIds.shared, name: "Shared" }, "list")),
});
const ruleQuestion: QuestionPayload = { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: true, remembers: "Bash(ls:*)" };

/**
 * Each use, by what a run does with its agent: it readies `c`, a chat that began while the agent was the workspace's, closes the agent, and
 * gives what came of the use, `USED` or why not.
 */
const USES: Record<string, (w: World, c: Chat) => Promise<string>> = {
  "a session's start": async (w, c) => {
    const runId = await w.db.transaction((tx) =>
      w.engine.createJob(tx, {
        ...{ ownerId: c.job.ownerId, agentId: w.id, triggerId: c.triggerId, cause: { kind: "user", depth: 0 }, firing: { type: "manual" } },
      }),
    );
    await w.close();
    const before = w.fake.starts.length;
    await w.engine.continueRun(runId);
    await w.engine.idle();
    const [run] = await w.db.select().from(runs).where(eq(runs.id, runId));
    return w.fake.starts.length > before ? USED : storedSentence(run!.error!);
  },
  "a session's resume": async (w, c) => {
    await c.emit({ type: "turn-start", turnId: "second", interruptible: true });
    await w.close();
    const before = w.fake.starts.length;
    await w.engine.reconcile(w.runnerId, []);
    await w.engine.idle();
    return w.fake.starts.length > before ? USED : storedSentence((await c.run()).error!);
  },
  "a message": async (w, c) => {
    await w.close();
    return refused(w.engine.sendChat(c.runId, "Go on."));
  },
  "a queued message": async (w, c) => {
    await c.emit({ type: "turn-start", turnId: "second", interruptible: true });
    const { queuedId } = await w.engine.sendChat(c.runId, "And this.");
    await w.close();
    await c.emit({ type: "turn-end", turnId: "second" });
    await w.engine.idle();
    const [item] = await w.db.select().from(chatQueue).where(eq(chatQueue.id, queuedId!));
    return item!.state === "failed" ? storedSentence(item!.error!) : given(w.fake.sent.some(([, text]) => text === "And this."));
  },
  "a queued message sent into its turn": async (w, c) => {
    await c.emit({ type: "turn-start", turnId: "second", interruptible: true });
    const { queuedId } = await w.engine.sendChat(c.runId, "And this.");
    await w.close();
    return refused(w.engine.steerQueued(c.runId, queuedId!));
  },
  "a model chosen for it": async (w, c) => {
    await w.close();
    return refused(w.engine.setChatSelection(c.runId, { harnessId: w.harnessId, model: "opus", effort: null }, c.job.ownerId));
  },
  "a message its session is owed": async (w, c) => {
    // Kept while its runner was away.
    w.fake.online = false;
    await w.engine.sendChat(c.runId, "While you were away.");
    await w.engine.idle();
    w.fake.online = true;
    w.fake.sent.length = 0;
    await w.close();
    await w.engine.reconcile(w.runnerId, [c.sessionId]);
    await w.engine.idle();
    return w.fake.sent.length ? USED : c.ended();
  },
  "an answer to its session": async (w, c) => {
    const q = await c.ask({ kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false });
    await w.close();
    await refused(w.engine.answer(q!.id, { kind: "permission", decision: "allow" }, c.by));
    await w.engine.idle();
    return w.fake.answers.length ? USED : c.ended();
  },
  "a question of its session's": async (w, c) => {
    await w.close();
    return (await c.ask({ kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false })) ? USED : c.ended();
  },
  "a tool's answer remembered": async (w, c) => {
    const q = await c.ask(toolQuestion(w));
    expect(q!.remember!.scopes).toContain("always");
    await w.close();
    // Its Job stopped as it waited, the question with it.
    const came = await refused(w.engine.answer(q!.id, { kind: "permission", decision: "allow", remember: "always" }, c.by));
    return came === USED ? USED : c.ended();
  },
  "a command rule remembered": async (w, c) => {
    const q = await c.ask(ruleQuestion);
    expect(q!.remember!.scopes).toContain("always");
    await w.close();
    // Its Job stopped as it waited, the question with it.
    const came = await refused(w.engine.answer(q!.id, { kind: "permission", decision: "allow", remember: "always" }, c.by));
    return came === USED ? USED : c.ended();
  },
  "a tool of Dispand's": async (w, c) => {
    await w.close();
    const done = await callPlatformTool({ ...w.owner, engine: w.engine }, c.job, "memory_read", { scope: "agent" });
    return done.ok ? USED : done.error;
  },
  "the tools of Dispand's it lists": async (w, c) => {
    await w.close();
    return given(await toolsOf(w.db, c.job));
  },
  "its agent's tools": async (w, c) => {
    await w.close();
    const { httpTools } = await sessionTooling(w.db, c.sessionId);
    expect(given(httpTools)).toBe(given(await exposedTools(w.db, c.job)));
    return given(httpTools);
  },
  "its agent's skills and plugins": async (w, c) => {
    await w.close();
    return given((await sessionHolds(w.db, c.sessionId)).skills);
  },
  "a table it makes": async (w, c) => {
    await w.close();
    const made = w.db.transaction(async (tx) => {
      await tx.insert(tables).values({ id: "table_made", workspaceId: w.workspaceId, ownerId: c.job.ownerId, name: "Made" });
      await joinCreatedTable(tx, c.job, "table_made");
    });
    const came = await refused(made);
    expect(await w.db.select().from(tables).where(eq(tables.id, "table_made"))).toHaveLength(came === USED ? 1 : 0);
    return came;
  },
  "a skill it makes": async (w, c) => {
    await w.close();
    const skill = WriteInput.parse({ kind: "create", name: "made", description: "Made", instructions: "Make it." });
    const rights: Rights = { bundles: [], tables: [], selfLearning: ["agent"] };
    const app = { ...w.owner, engine: w.engine };
    const came = await refused(writeSkill(app, c.job, skill, rights, { by: "pat", shown: undefined }));
    expect(await w.db.select().from(skillPackages).where(eq(skillPackages.name, "made"))).toHaveLength(came === USED ? 1 : 0);
    return came;
  },
  "memory in its prompt": async (w, c) => {
    await w.close();
    return given((await memoryForJob(w.db, await c.run())).scopes);
  },
  "memory it writes": async (w, c) => {
    await w.close();
    const by = { ownerId: c.job.ownerId, workspaceId: w.workspaceId, where: w.where, author: authorOf(w, c), mode: "add" as const };
    const done = await writeMemory(w.db, { ...by, entry: { ...w.entry, path: "new.md" } });
    return "error" in done ? done.error : USED;
  },
  "memory it removes": async (w, c) => {
    await w.close();
    const done = await removeMemory(w.db, c.job.ownerId, w.workspaceId, w.where, w.entry.path, authorOf(w, c));
    return typeof done === "object" ? done.error : given(done);
  },
  "an agent it consults": async (w, c) => {
    expect(await consultProblem(w.db, c.runId, w.agent.id)).toBeNull();
    await w.close();
    return (await consultProblem(w.db, c.runId, w.agent.id)) ?? USED;
  },
  "what tells that it changed": async (w, c) => {
    await w.close();
    return given(await agentPrint(w.db, await c.run(), null));
  },
  "what tells that it moved": async (w, c) => {
    await w.db
      .update(stepRuns)
      .set({ harness: { type: "cli", kind: "codex", id: "gone" } as never })
      .where(eq(stepRuns.runId, c.runId));
    await w.db
      .insert(messages)
      .values({ id: "msg_1", runId: c.runId, stepRunId: (await c.step()).id, role: "user", text: "Hi", ownerId: c.job.ownerId } as never);
    await w.db.update(runs).set({ shareVersion: 7 }).where(eq(runs.id, c.runId));
    await w.close();
    return given(await call(router.runs.moved, { runId: c.runId }, { context: c.job.ownerId === "pat" ? w.pat : w.sam }));
  },
};

/** The uses that give nothing, where a sentence would have nobody to read it: a list, a session's start, a notice. */
const SILENT = [
  "the tools of Dispand's it lists",
  "its agent's tools",
  "its agent's skills and plugins",
  "memory in its prompt",
  "what tells that it changed",
  "what tells that it moved",
];

test.each(Object.keys(USES))(
  "private agent uses › %s: a colleague's chat that began before it was made private uses it no more and writes nothing to it, its owner's own goes on",
  async (use) => {
    const w = await world();
    const c = await chatOf(w, w.sam);
    const closes = vi.spyOn(w, "close");
    const before = await w.state();
    expect(await USES[use]!(w, c)).toBe(SILENT.includes(use) ? NOTHING : CLOSED);
    expect(closes).toHaveBeenCalledTimes(1);
    const { agent, ...rest } = await w.state();
    expect({ ...rest, agent: agent.map((a) => ({ ...a, access: "workspace" })) }).toEqual(before);

    const again = await world();
    expect(await USES[use]!(again, await chatOf(again, again.pat))).toBe(USED);
  },
);

test("private agent uses › its owner's own Job that the workspace reads uses it no more, nor their chat while it is shared", async () => {
  const w = await world();
  const schedule = await call(
    router.triggers.create,
    { agentId: w.id, name: "Morning", instructions: "Work.", config: w.CONFIGS.schedule },
    { context: w.pat },
  );
  const job = await w.fire("schedule", schedule.id);
  expect(job).toMatchObject({ ownerId: "pat", conversationId: null });
  const c = await chatOf(w, w.pat);
  const { version } = await call(router.runs.share, { runId: c.runId, version: 0 }, { context: w.pat });
  await w.close();
  const read = async (runId: string) => {
    const done = await callPlatformTool({ ...w.owner, engine: w.engine }, { ...c.job, runId }, "memory_read", { scope: "agent" });
    return done.ok ? USED : done.error;
  };
  expect(await read(job.id)).toBe(CLOSED);
  expect(await read(c.runId)).toBe("This agent is private now: stop sharing this conversation to go on.");
  await call(router.runs.unshare, { runId: c.runId, version }, { context: w.pat });
  expect(await read(c.runId)).toBe(USED);
});

test("private agent uses › its owner's answer in a chat they share is remembered on it no more, until they stop sharing", async () => {
  for (const about of [toolQuestion, () => ruleQuestion]) {
    const w = await world();
    const c = await chatOf(w, w.pat);
    const { version } = await call(router.runs.share, { runId: c.runId, version: 0 }, { context: w.pat });
    const q = await c.ask(about(w));
    await w.close();
    const before = await w.state();
    const answer = () => refused(w.engine.answer(q!.id, { kind: "permission", decision: "allow", remember: "always" }, c.by));
    expect(await answer()).toBe("This agent is private now: stop sharing this conversation to go on.");
    expect(await w.state()).toEqual(before);
    await call(router.runs.unshare, { runId: c.runId, version }, { context: w.pat });
    expect(await answer()).toBe(USED);
  }
});

test("private agent uses › a workflow's chat goes on with its agent only while the agent is open to it", async () => {
  const w = await world();
  const chat: WorkflowDef = {
    trigger: { type: "manual", field: { id: "n_chat", key: "brief", type: "chat", label: "Brief", agentId: w.id, prompt: "" } },
    steps: [],
    edges: [],
  };
  const { id: flowId } = await call(router.workflows.save, { name: "Brief", def: chat }, { context: w.pat });
  const start = async (by: World["pat"]) => {
    const { runId } = await call(router.runs.start, { workflowId: flowId }, { context: by });
    await vi.waitFor(async () => expect((await w.db.select().from(stepRuns).where(eq(stepRuns.runId, runId)))[0]!.startDeliveredAt).toBeTruthy());
    return runId;
  };
  const [sams, pats] = [await start(w.sam), await start(w.pat)];
  // Over for now, so that nothing at work holds the agent: its person may still go on with each.
  for (const id of [sams, pats]) {
    await w.db.update(stepRuns).set({ status: "succeeded" }).where(eq(stepRuns.runId, id));
    await w.db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, id));
  }
  await call(router.workflows.delete, { id: flowId }, { context: w.pat });
  await w.close();
  const go = (runId: string) => refused(w.engine.sendChat(runId, "Go on.", undefined, [], true));
  expect(await go(sams)).toBe("Private agent is private now: only its owner uses it.");
  expect(await w.db.select().from(messages).where(eq(messages.runId, sams))).toEqual([]);
  expect(await go(pats)).toBe(USED);
});

test("private agent uses › made private, a runner session it isn't open to loses its tools at once", async () => {
  const w = await world();
  const [sams, pats] = [await chatOf(w, w.sam), await chatOf(w, w.pat)];
  const told: Record<string, number> = {};
  w.fake.narrowPermissions = async (sessionId, _db, read) => ((told[sessionId] = read!.httpTools.length), true);
  await w.close();
  expect(told).toEqual({ [sams.sessionId]: 0, [pats.sessionId]: 1 });
  expect(await w.db.select().from(tools).where(eq(tools.id, w.toolIds.shared))).toHaveLength(1);
});

test("private agent uses › a cloud session's turn under way stops before its next model call", async () => {
  for (const [who, calls] of [
    ["sam", 1],
    ["pat", 2],
  ] as const) {
    const w = await world();
    const cloud = { type: "cloud" as const, name: "API", kind: "openai-compatible" as const, baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" };
    const harness = await call(router.harnesses.create, cloud as never, { context: w.owner });
    await w.db.update(agents).set({ harnessId: harness.id, model: null }).where(eq(agents.id, w.id));
    let release!: () => void;
    // Its first call asks for a tool there is none of, so the turn goes on with a second.
    const model = fakeModel(() => new Promise((resolve) => (release = () => resolve({ toolCalls: [{ id: "c1", name: "nothing", args: {} }] }))), say("Done"));
    const driver = new CloudRunner(w.db, w.owner.secrets, { client: model.client, tools: noTools });
    const engine = new Engine(
      w.db,
      new RoutingAdapter(w.db, new CliHarnessAdapter(w.db, w.owner.hub, w.owner.secrets), driver),
      driver,
      undefined,
      undefined,
      w.owner.secrets,
    );
    driver.onEvent((sessionId, event, seq) => engine.onCloudEvent(sessionId, event, seq));
    onTestFinished(() => engine.stop());
    const by = w[who];
    const { triggerId } = await call(router.agents.chat, { agentId: w.id }, { context: by });
    const runId = await engine.startJob(triggerId, by.ownerId);
    await engine.idle();
    await engine.sendChat(runId, "Work.");
    await vi.waitFor(() => expect(model.inputs).toHaveLength(1));
    await w.close();
    release();
    const step = async () => (await w.db.select().from(stepRuns).where(eq(stepRuns.runId, runId)))[0]!;
    await vi.waitFor(async () => expect(who === "sam" ? (await step()).status : (await step()).turnStatus).toBe(who === "sam" ? "failed" : "idle"));
    expect(model.inputs).toHaveLength(calls);
    if (who === "sam") expect(storedSentence((await step()).error!)).toBe(CLOSED);
  }
});

const WRITES: Record<string, (w: World, c: Chat) => Promise<string>> = {
  "writes memory": async (w, c) => {
    const by = { ownerId: "sam", workspaceId: w.workspaceId, where: w.where, author: authorOf(w, c), mode: "add" as const };
    const done = await writeMemory(w.db, { ...by, entry: { ...w.entry, path: "new.md" } });
    return "error" in done ? done.error : USED;
  },
  "makes a table": (w, c) =>
    refused(
      w.db.transaction(async (tx) => {
        await tx.insert(tables).values({ id: "table_made", workspaceId: w.workspaceId, ownerId: "sam", name: "Made" });
        await joinCreatedTable(tx, c.job, "table_made");
      }),
    ),
  "sends a message": (w, c) => refused(w.engine.sendChat(c.runId, "Go on.")),
};
test.each(Object.keys(WRITES).flatMap((use) => (["its owner", "the colleague"] as const).map((first) => [use, first] as const)))(
  "private agent uses › a colleague's run that %s as its owner makes it private, %s first: before it, or not at all",
  async (use, first) => {
    const w = await world();
    const c = await chatOf(w, w.sam);
    let came = "";
    const [close, uses] = [w.close, async () => (came = await WRITES[use]!(w, c))];
    const [a, b] = first === "its owner" ? [close, uses] : [uses, close];
    const hold = (tx: Parameters<Parameters<typeof forced>[1]>[0]) => tx.select().from(agents).where(eq(agents.id, w.id)).for("update");
    const ended = onPostgres ? await forced(w.db, hold, a, b) : [await settled(a()), await settled(b())];
    expect(ended).toEqual([null, null]);
    expect(came).toBe(first === "its owner" ? CLOSED : USED);
  },
);

test("private agent uses › the sentence in French", () => {
  expect(rendered("fr", "engine.agentPrivate", { agent: "Notes" })).toBe("Notes est privé désormais : seul son propriétaire l’utilise.");
});

/** What an agent is made of, by the tables that hold it, and the helpers that read them for the id they are given, each by its file. */
const TABLES = ["agents", "agentTools", "agentSkills", "agentTables", "agentConsults", "agentEscalations", "agentNativePlugins", "agentToolDecisions"];
const PARTS = new Set([...TABLES, "memories", "memoryRevisions"]);
/** Where they are, and the type of a Job's snapshot, whose holder may read an agent off it under any name. */
const SCHEMA = ["db/schema.ts", "db/jsonb.ts"];
const isPart = (name: string) => PARTS.has(name) || name === "AgentSnapshot";
const HELPERS: Record<string, string> = {
  ...{ skillsAndTools: "agents/skills-and-tools.ts", escalationRights: "agents/escalations.ts", consultRights: "agents/consults.ts" },
  ...{ scopeOf: "platform/rights.ts", tableScope: "platform/rights.ts", agentsWithTables: "platform/rights.ts", agentRights: "platform/rights.ts" },
  ...{
    savedPermissions: "agents/tool-ask.ts",
    strictTargets: "agents/tool-ask.ts",
    unaskedByAgent: "agents/tool-ask.ts",
    packagesRequiring: "agents/tool-ask.ts",
  },
  ...{ listMemory: "memory/store.ts", inScope: "memory/store.ts", agentName: "engine/consults.ts" },
};
/** What of an agent a Job's snapshot holds, by its keys there. */
const HELD = "name|tools|skills|tables|bundles";
// built from the constant list of parts, no input (a Semgrep false positive)
// nosemgrep
const SQL_PART = new RegExp(`"?\\b(?:${[...PARTS].map((t) => t.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)).join("|")})\\b"?`);
// built from the constant SQL_PART, no input (a Semgrep false positive)
// nosemgrep
const SQL_TABLE = new RegExp(`\\b(?:from|join|into|update|using|table)\\s+${SQL_PART.source}|${SQL_PART.source.replaceAll('"?', '"')}\\s*\\.`, "i");
const SQL_HELD = new RegExp(`\\bsnapshot"?\\}?\\s*#?->>?\\s*'\\{?(?:${HELD}|systemPrompt)\\b`);

/** The nodes of `file` that name what an agent is made of, or read it off a Job's snapshot, however they are written. */
function namedIn(path: string, file: ts.SourceFile): ts.Node[] {
  const found: ts.Node[] = [];
  const module = (from: ts.Node) => (ts.isStringLiteralLike(from) && from.text.startsWith(".") ? posix.join(posix.dirname(path), from.text) : "");
  // Local names: `agents as agentsTable`, `* as schema`, and a helper in its own file.
  const names = new Set(Object.keys(HELPERS).filter((name) => HELPERS[name] === path));
  const whole = new Set<string>();
  for (const s of file.statements) {
    const named = ts.isImportDeclaration(s) && s.importClause?.namedBindings;
    if (!named) continue;
    const from = module(s.moduleSpecifier);
    if (ts.isNamespaceImport(named)) {
      if (SCHEMA.includes(from) || Object.values(HELPERS).includes(from)) whole.add(named.name.text);
      continue;
    }
    for (const e of named.elements) {
      const name = (e.propertyName ?? e.name).text;
      if (SCHEMA.includes(from) ? isPart(name) : HELPERS[name] === from) names.add(e.name.text);
    }
  }
  const declares = (n: ts.Node): n is ts.FunctionDeclaration | ts.VariableDeclaration => ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n);
  const key = (n: ts.Node | undefined) => (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) ? n.text : "");
  const isHeld = (name: string) => HELD.split("|").includes(name);
  // A snapshot, by its name or what it was given: `run.snapshot!`, `job` once `const job = run.snapshot && …`, a parameter of its type.
  const snapshots = new Map<string, Set<string>>();
  const within = (n: ts.Node) => owner(n)?.path ?? "";
  const isSnapshot = (n: ts.Node): boolean => {
    const e = unwrap(n);
    if (ts.isIdentifier(e)) return /snapshot$/i.test(e.text) || !!snapshots.get(within(e))?.has(e.text);
    if (ts.isPropertyAccessExpression(e)) return /snapshot$/i.test(e.name.text);
    if (ts.isElementAccessExpression(e)) return /snapshot$/i.test(key(e.argumentExpression));
    if (ts.isConditionalExpression(e)) return isSnapshot(e.whenTrue) || isSnapshot(e.whenFalse);
    if (ts.isBinaryExpression(e)) return isSnapshot(e.right) || isSnapshot(e.left);
    return ts.isObjectLiteralExpression(e) && e.properties.some((p) => ts.isSpreadAssignment(p) && isSnapshot(p.expression));
  };
  const alias = (n: ts.Node): void => {
    if ((ts.isParameter(n) || ts.isVariableDeclaration(n)) && ts.isIdentifier(n.name)) {
      const typed = n.type && /^(?:AgentSnapshot|RunRow\["snapshot"\])/.test(n.type.getText());
      if (typed || (n.initializer && isSnapshot(n.initializer))) snapshots.set(within(n.name), (snapshots.get(within(n.name)) ?? new Set()).add(n.name.text));
    }
    n.forEachChild(alias);
  };
  file.forEachChild(alias);

  // An agent's instructions wherever a run holds them; a harness's own are its page's.
  const instructions = (name: string) => name === "systemPrompt" && !path.startsWith("harnesses/");
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) return;
    const { parent } = n;
    const isKey =
      (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || declares(parent)) && parent.name === n;
    if (ts.isIdentifier(n) && (names.has(n.text) || whole.has(n.text)) && !isKey && !ts.isTypeQueryNode(parent)) {
      // Of a whole module, only what it is asked for; handed on whole, all of it.
      const of = ts.isPropertyAccessExpression(parent)
        ? parent.name.text
        : ts.isElementAccessExpression(parent)
          ? key(parent.argumentExpression) || "agents"
          : "agents";
      if (names.has(n.text) || isPart(of) || of in HELPERS) found.push(n);
    }
    // A module loaded as it is needed: whatever it is asked for.
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && [...SCHEMA, ...Object.values(HELPERS)].includes(module(n.arguments[0]!)))
      found.push(n);
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
      const name = ts.isPropertyAccessExpression(n) ? n.name.text : key(n.argumentExpression);
      if (instructions(name) || (isHeld(name) && isSnapshot(n.expression))) found.push(n);
    }
    if (ts.isBindingElement(n)) {
      const name = key(n.propertyName ?? n.name);
      const from = n.parent.parent;
      const of = ts.isVariableDeclaration(from)
        ? !!from.initializer && isSnapshot(from.initializer)
        : ts.isBindingElement(from) && /snapshot$/i.test(key(from.propertyName));
      if (instructions(name) || (isHeld(name) && of)) found.push(n);
    }
    const sql = ts.isTaggedTemplateExpression(n)
      ? n.tag.getText() === "sql" && n.template
      : ts.isCallExpression(n) && n.expression.getText() === "sql.raw" && n.arguments[0];
    if (sql && (SQL_TABLE.test(sql.getText()) || SQL_HELD.test(sql.getText()))) found.push(n);
    n.forEachChild(visit);
  };
  file.forEachChild(visit);
  return found;
}

/**
 * What tells one listing of a place from another: the statements there that name it, by their shape (`shape`: formatting aside), or the parameter,
 * for one a function is given. So a use added to a function already listed, or one that changes, is a new listing.
 */
const listing = (nodes: ts.Node[]) => {
  const at = (n: ts.Node) => ts.findAncestor(n, (a) => ts.isParameter(a) && declaresAt(a.parent)) ?? statementOf(n);
  const code = [...new Set(nodes.map(at))].map((n) => shape(n)).sort();
  return createHash("sha256").update(code.join("\n")).digest("hex").slice(0, 6);
};
const declaresAt = (n: ts.Node) => ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);

/** The places a run uses its agent, each covered by a use made above, with what it is there (`listing`). */
const COVERED: Record<string, string> = {
  "a session's start": `
    engine/session-harness.ts#sessionHarness:698cda
    engine/session-starts.ts#SessionStarts.openSession:4d51e7
    engine/session-starts.ts#agentTargets:305bd7
    engine/session-starts.ts#escalationTargets:d8479a
    engine/cli-harness.ts#CliHarnessAdapter.start:a0ffd4
    engine/tooling.ts#steerByCommunity:5d616e
  `,
  "a session's resume": `
    engine/job-reads.ts#lostScope:f09a82
    engine/job-reads.ts#withMemory:e73790
  `,
  "a message": `
    assistant/invoke.ts#invokedSnapshot:6380f1
    engine/chats.ts#selectSkill:53afdb
  `,
  "a model chosen for it": `
    engine/chat-selection.ts#checkChatSelection:cc6e2c
  `,
  "a question of its session's": `
    engine/routing.ts#allowed:297cb8
    engine/routing.ts#placeOf:4e149b
    engine/engine.ts#Engine.applyEvent:c93fc1
  `,
  "an answer to its session": `
    agents/remember.ts#nativeAnswerPermission:ae51cd
  `,
  "a tool's answer remembered": `
    agents/remember.ts#write:141754
    agents/remember.ts#offerForQuestion:2f2aca
    agents/remember.ts#reviewedTarget:2dd7ac
    agents/tool-ask.ts#writePermission:88aa8c
    engine/question-flow.ts#QuestionFlow.lockAsker:13fc28
  `,
  "a command rule remembered": `
    agents/remember.ts#nativeSubject:2cd6a1
    agents/remember.ts#writeNative:0f3911
  `,
  "a tool of Dispand's": `
    data/table-access.ts#opened:ec67ba
    platform/rights.ts#rightsOf:81f647
    memory/tools.ts#answer:e8af87
    skills/proposed.ts#ownSkill:787dd2
    skills/proposed.ts#writeShown:7f9c50
  `,
  "its agent's tools": `
    engine/tooling.ts#permittedTooling:8a2084
    engine/tooling.ts#toolingOf:258288
    engine/tooling.ts#sessionTooling:7005db
    agents/skills-and-tools.ts#skillsAndTools:be91d3
    agents/tool-ask.ts#savedPermissions:d3c267
    agents/tool-ask.ts#storedPermissions:45d92b
    agents/tool-ask.ts#strictTargets:69cf61
    agents/tool-ask.ts#packagesRequiring:434b3f
  `,
  "its agent's skills and plugins": `
    engine/tooling.ts#holdings:a13e2c
  `,
  "a table it makes": `
    platform/rights.ts#joinCreatedTable:ed747e
  `,
  "a skill it makes": `
    skills/proposed.ts#giveToAgent:e33cec
  `,
  "memory in its prompt": `
    memory/read.ts#memoryForJob:35c872
    memory/store.ts#listMemory:1a262c
  `,
  "memory it writes": `
    memory/store.ts#writeMemory:049cbf
    memory/store.ts#commit:b7f2a3
    memory/store.ts#full:824c8e
  `,
  "memory it removes": `
    memory/store.ts#removeMemory:32972e
    memory/store.ts#onEntry:c9d2e1
    memory/store.ts#lockedEntry:2a6fb0
  `,
  "an agent it consults": `
    engine/consults.ts#rightsProblem:9f007a
    engine/consults.ts#closedNow:032b23
    agents/consults.ts#consultRights:776db7
    agents/consults.ts#pairProblem:efb760
    agents/escalations.ts#escalationRights:cc0a30
    engine/consulting.ts#Consulting.openWaitingConsults:7cf1dd
    engine/consulting.ts#Consulting.openConsult:644638
    engine/consulting.ts#Consulting.deliverConsult:426cd8
    engine/consulting.ts#steers:0cbd31
  `,
  "what tells that it changed": `
    engine/agent-print.ts#printOf:36b79a
  `,
  "what tells that it moved": `
    engine/moved.ts#movedOf:44e8a8
  `,
};
/** The cloud session's test above: each model call, with the instructions its start gave it. */
const CLOUD = `
    cloud/runner.ts#CloudRunner.modelCall:d4412f
    cloud/runner.ts#CloudRunner.start:5ded6d
  `;

/** Every other place that names one: why no run uses its agent there. A file ending in `procedures.ts` is left out: `private.test.ts` calls each procedure, `procedure-writes.test.ts` lists those that write, and what serves one is listed below. */
const NOT_USES: Record<string, string> = {
  "the checks themselves, and who an agent is open to": `
    agents/hold.ts#holdAgent:eb1621
    triggers/access.ts#openAgent:9b544d
    triggers/access.ts#onAgent:881220
    triggers/access.ts#standing:498490
    triggers/access.ts#closedTriggers:85088f
    triggers/access.ts#recordedAgentNameSql:d425b5
    triggers/access.ts#agentNameFor:4aea52
    triggers/access.ts#privateAgents:33fdf7
    triggers/access.ts#isPrivate:163231
    triggers/access.ts#openToRun:023798
    triggers/access.ts#closedToRun:f3ffee
    agents/access.ts#dropped:062e45
    agents/access.ts#listsPrivate:671201
    agents/access.ts#openingOf:1c5dcf
    agents/access.ts#setAccess:d3bdc8
    agents/access.ts#close:e749ec
    platform/readiness.ts#keepOpen:93833d
    workflows/sharing.ts#ofPrivateAgent:6a60aa
    engine/problems.ts#presentAgents:8b3543
    memory/store.ts#reachable:fddfac
    memory/store.ts#readableMemory:607ea2
    memory/store.ts#scopeExists:28cdbe
  `,
  "makes the run, its agent held and open to it then (`createJob`), or counts a new one's rights": `
    engine/engine.ts#Engine.createJob:e9e060
    engine/job-def.ts#jobDef:c50649
    platform/rights.ts#AgentRow:f6cf54
    platform/rights.ts#agentsWithTables:b88152
    platform/rights.ts#scopeOf:987f3a
    platform/rights.ts#agentRights:d42eb1
  `,
  "a type, a condition or a lock its caller uses": `
    agents/tool-ask.ts#DECISION:59a329
    agents/tool-ask.ts#Decision:c96ee9
    memory/store.ts#MemoryEntry:1127e1
    memory/store.ts#MemoryRevision:a7a588
    platform/rights.ts#tableScope:2e97c3
    memory/store.ts#inScope:87c64d
    engine/step-rows.ts#lockAgents:670114
    db/same-workspace.ts#KINDS[3][0]:889b42
    engine/discovery.ts#agentWorkspace:1156d3
    engine/discovery.ts#triggerWorkspace:823497
    engine/discovery.ts#ofTriggers:55736e
    jobs/rerun.ts#rerunJob:b46def
    engine/engine.ts#Engine.startCases:d7283b
  `,
  "a person's or a Job's call of a procedure, which `private.test.ts` makes": `
    agents/tool-ask.ts#heldForWrite:70a965
    agents/tool-ask.ts#setLimits:486db9
    data/managers-only.ts#refuseSkillChange:bd8b1c
    data/managers-only.ts#tablesOfAgents:6ed2be
    data/managers-only.ts#usesOf:6be64e
    agents/consults.ts#consultsOf:5c0960
    agents/consults.ts#setConsults:f2cea0
    agents/escalations.ts#escalationsOf:eaf7bd
    agents/escalations.ts#setEscalations:c66bf1
    agents/builtin.ts#assistantGuard:399635
    agents/builtin.ts#findAssistant:ed3a4c
    agents/builtin.ts#ensureAssistant:375601
    agents/chat-trigger.ts#firstChatTrigger:fb37a1
    agents/chat-trigger.ts#ensureChat:f43307
    agents/usage.ts#agentUsingPackage:6c1eaf
    agents/usage.ts#seenBy:f623ee
    agents/usage.ts#toolHolder:06bead
    agents/audit.ts#beforeRemoval:e2f9ca
    agents/tool-ask.ts#heldTools:81edf3
    agents/tool-ask.ts#unaskedByAgent:dcbb0b
    agents/tool-ask.ts#decide:e0fa70
    agents/tool-ask.ts#saveChosenTools:1516a6
    agents/tool-ask.ts#endRuns:491ab9
    agents/tool-ask.ts#endLostRuns:c7d6ad
    agents/tool-ask.ts#endRunsLostWith:7d5bfe
    agents/tool-ask.ts#endRunsLostIn:e2c439
    agents/tool-ask.ts#askAgain:225123
    agents/tool-ask.ts#endUnlistedRuns:5eb11f
    assistant/commands.ts#assistantCommands:1f585f
    assistant/review.ts#reviewSignals:bb7b17
    audit/list.ts#openAgents:addc73
    data/tables.ts#remove:13ff89
    jobs/consults.ts#namesOf:57b150
    jobs/failures.ts#failuresOf:ec78d2
    memory/store.ts#acceptMemory:91b416
    memory/store.ts#revertMemory:aeb370
    memory/store.ts#restoreMemory:369112
    memory/store.ts#forgetPast:e59673
    memory/store.ts#memoryRevisionsOf:af1a50
    pages/build.ts#notStartable:ee272c
    pages/versions.ts#startedBy:da2f4a
    platform/manager-items.ts#draftOf:867d3f
    platform/proposals.ts#snapshotToolPermissions:ad5439
    platform/proposals.ts#recordInPlugin:83146b
    platform/proposals.ts#beforesOf:ad9076
    platform/proposals.ts#itemsView:f83082
    platform/readiness.ts#draftPluginsOf:94f240
    platform/readiness.ts#readinessOf:d9e6ba
    platform/setup-inbox.ts#setupCards:bf4e7d
    platform/setup-propose.ts#harnessPicker:fa46c5
    platform/setup-propose.ts#clashes:b6123e
    platform/spending-proposals.ts#shown:85a69c
    platform/tools.ts#triggerTables:dc4baa
    platform/tools.ts#runsOnShown:3411da
    questions/own-inbox.ts#ownInbox:b7f7ea
    search/resources.ts#searchResources:755421
    tools/sign-in-for.ts#keepAnswer:6ce44e
    workflows/conversation-runners.ts#nextRunnerId:97d224
    workflows/conversations.ts#conversations:51e46a
    runners/move-tools.ts#pollsOn:a17259
    runners/move-tools.ts#holds:b615b9
    agents/record.ts#agentRecord:b348cd
    audit/list.ts#newest:463d98
    data/tables.ts#triggersOn:5d4f1f
    jobs/case-runs.ts#agentOf:3d8b15
    jobs/cases.ts#list:d96fd0
    notes/notes.ts#list:1f55b4
    platform/proposals.ts#couldHaveMade:1ff850
    questions/stuck.ts#lostSignIns:e868d4
    questions/stuck.ts#failingPolls:aea8d0
    skills/proposed.ts#holdersOf:857bd2
  `,
  "a plugin's elements, which no private agent is of": `
    plugins/closure.ts#leavingRows:ae4943
    plugins/closure.ts#inUse:f50adc
    plugins/closure.ts#privatelyUsed:e0abb8
    plugins/conflicts.ts#keepAgent:665d2c
    plugins/definitions.ts#parseAgent:55958e
    plugins/drafts.ts#DraftInput.systemPrompt:bd6051
    plugins/drafts.ts#draft:ab77ca
    plugins/setup-draft.ts#draftedAgent:c8cfe8
    plugins/resolve.ts#fieldNow:2174ad
    plugins/resolve.ts#apply:baf183
    plugins/resolve.ts#elementTable:14d2ea
    plugins/setup-draft.ts#DraftAgent.systemPrompt:1915a7
    plugins/setup-draft.ts#draftItems:12cb24
    plugins/setup.ts#everyones:eb4f57
    plugins/setup.ts#agentSetup:2f9726
    plugins/update.ts#agentValues:3c22d5
    plugins/update.ts#elementPlans:e8f3c3
    plugins/write-field.ts#writeFields:0ecd21
    plugins/created.ts#recordCreated:3d0fad
    plugins/setup-export.ts#readSetup:260943
    plugins/setup-export.ts#draftOf:fbbdd9
  `,
  "a plugin's release notes, which Stem reads for the workspace's agents alone": `
    plugins/readings.ts#textNow:5f5bfd
    plugins/readings.ts#privateNow:9b43ce
    plugins/release-notes-job.ts#read:449de0
    plugins/release-notes-job.ts#usesShown:699bfc
    plugins/release-notes-job.ts#currentOf:1d4e1b
    plugins/release-notes-job.ts#fieldOf:27a8c2
    plugins/release-notes-job.ts#setField:718a94
    plugins/release-notes-job.ts#makeEdit:95fae8
    plugins/release-notes-job.ts#stemHarness:814637
    plugins/uses.ts#pluginUses:927a1c
  `,
  "a trigger's own, before it has a run": `
    engine/engine.ts#Engine.checkEventInput:a70e83
    engine/scheduler.ts#workspaceOfAgent:c51634
    engine/scheduler.ts#claimAgentOf:abad26
    engine/scheduler.ts#agentNameOf:9c6c56
    engine/scheduler.ts#Scheduler.recordPoll:f46f47
    engine/scheduler.ts#Scheduler.claimEvent:6f8c39
    engine/scheduler.ts#Scheduler.fireEvent:299d91
    tools/pollable.ts#pollableActions:9701b6
    tools/pollable.ts#pollProblem:25fb1d
    triggers/drops.ts#itemDrops:ce5200
    triggers/private-use.ts#privateHeld:de8d5b
    triggers/webhooks.ts#store:0242e8
    retention/sweep.ts#contentSweepScopes:1cc62e
    retention/triggers.ts#itemWorkspace:248fce
    spending/waits.ts#triggersIn:182b0c
    runners/grants.ts#ownedTrigger:a61814
    engine/scheduler.ts#Scheduler.claimBatch:38190c
    jobs/rerun.ts#inputRefused:8e3f0a
    triggers/recorded-changes.ts#readsTable:243128
    spending/trigger-hold.ts#triggerHold:834deb
  `,
  "names it in a record, or finds whom to ask or what to charge, and gives a run nothing of it": `
    questions/receive.ts#mayReceive:1288ad
    engine/addressee.ts#addresseeOf:28197f
    engine/budget-holds.ts#BudgetHolds.budgetChanged:d011aa
    engine/roots.ts#askCheckpoint:158183
    engine/consulting.ts#consultedAgent:8f48e4
    engine/consults.ts#agentName:accefc
    engine/step-rows.ts#agentHarnesses:28eeaf
    platform/approvals.ts#useUp:e6a83f
    push/sender.ts#waitingItems:02b7e2
    spending/items.ts#triggerAgentName:c296e0
    spending/ledger.ts#recordCall:e2b413
    spending/reads.ts#monthReads:a98a7a
    spending/rows.ts#agentBudgets:2677f3
    spending/rows.ts#triggerBudgets:50757c
    spending/rows.ts#jobLimitRows:7a717c
    spending/rows.ts#agentSpending:a45af8
    spending/rows.ts#triggerSpending:7c1eb1
    spending/rows.ts#ofHiddenAgent:bc0e21
    spending/rows.ts#settersOf:300b0e
    spending/items.ts#privateAbout:1b0369
    spending/items.ts#addressToOwner:66078a
    spending/items.ts#isFor:df0a08
    spending/items.ts#hiddenSource:37f85b
    spending/items.ts#ofPrivateAgent:814859
    spending/waits.ts#whatWaits:bf8cb0
    spending/scopes.ts#stepsWhere:e622e7
    spending/scopes.ts#agentNameOf:8c9ea4
    spending/settings.ts#limitedAgent:74e07c
    spending/settings.ts#limitedTrigger:af47c1
    spending/settings.ts#harnessPrices:657471
    workspace/system.ts#status:648190
    notifications/email.ts#emailItems:0f27cd
    push/sender.ts#failedItems:3485f6
    push/sender.ts#noteItems:f577b1
    questions/away.ts#awaySummary:226b02
    spending/holds.ts#callsFree:364ca3
  `,
  "Stem, which is never private": `
    connector/mcp.ts#serverFor:3106cf
  `,
  "the database's client, which is given every table": `
    auth.ts#createAuth:701939
    db/client.ts#driverFor:513f05
  `,
  "ends it, or what its sessions had": `
    engine/engine.ts#Engine.narrowWorkspaceSessions:83cdc6
    engine/engine.ts#Engine.deleteAgents:9e96c8
    workspace/deletion.ts#deleteWorkspaceIn:435757
    workspace/people.ts#endPersonSignIns:39d088
    tools/sign-in-for.ts#renewChats:bb851d
  `,
};

test("private agent uses › a place is found however it names an agent's parts, and listed anew once a use joins it", () => {
  const imports = `
    import * as schema from "../db/schema.ts";
    import { agentTools as chosen, runs } from "../db/schema.ts";
    import { agentRights } from "../platform/rights.ts";
    import { inScope } from "../db/scope.ts";
  `;
  const places = (body: string) => {
    const nodes = namedIn("engine/made.ts", parse("made.ts", `${imports}\nasync function use(run, db) { ${body} }`));
    return nodes.length ? listing(nodes) : null;
  };
  const USED_BY = [
    "db.select().from(chosen);",
    "db.select().from(schema.agents);",
    'db.select().from(schema["agentSkills"]);',
    "all(schema);",
    'const { memories } = await import("../db/schema.ts");',
    'const store = await import("../memory/store.ts");',
    "await agentRights(db, run.agentId);",
    "db.execute(sql`select name from agents where id = ${run.agentId}`);",
    'db.execute(sql.raw("select 1 from agent_tools"));',
    "db.select({ name: sql`${runs.snapshot} ->> 'name'` }).from(runs);",
    "say(run.agent.systemPrompt);",
    'say(run.agent["systemPrompt"]);',
    "const { systemPrompt } = run.agent;",
    ...["name", "tools", "skills", "tables", "bundles"].map((held) => `say(run.snapshot!.${held});`),
    'say(run.snapshot?.["tools"]);',
    "const { tools: given } = run.snapshot;",
    "const job = run.snapshot && !run.over ? run.snapshot : null; say(job.tables);",
    "const agent = { ...run.snapshot, model: null }; say(agent.name);",
    "const kept = (of: AgentSnapshot) => of.skills;",
  ];
  expect(USED_BY.filter((body) => places(body) === null)).toEqual([]);
  // Another table, another module's `inScope`, another thing's name, and words.
  const OTHERS = ["db.select().from(schema.runs);", "inScope(run, () => run.name);", "say(run.snapshot.revision, run.tools);", 'say("Read from agents.");'];
  expect(OTHERS.filter((body) => places(body) !== null)).toEqual([]);
  const [one, two] = ["say(run.snapshot.name);", "say(run.snapshot.name); say(run.snapshot.tools);"].map(places);
  expect(one).not.toBe(two);
  expect(places("say( run.snapshot.name )")).toBe(one);
});

test("private agent uses › every place in the code that reads or writes an agent is one of these uses, or says why no run uses it there", () => {
  const src = join(import.meta.dirname, "..");
  const files = (readdirSync(src, { recursive: true }) as string[])
    .map((f) => f.split(sep).join("/"))
    .filter((f) => f.endsWith(".ts") && !/\.test\.ts$|test-support|^evals\/|^db\/(schema|upgrade-fixture)\.ts$|procedures\.ts$/.test(f));
  const found = new Map<string, ts.Node[]>();
  for (const f of files)
    for (const n of namedIn(f, parse(join(src, f)))) {
      const place = `${f}#${owner(n)?.path ?? "(none)"}`;
      found.set(place, [...(found.get(place) ?? []), n]);
    }
  expect(Object.keys(COVERED).filter((use) => !(use in USES))).toEqual([]);
  const listed = [...Object.values(COVERED), CLOUD, ...Object.values(NOT_USES)].flatMap((sites) => sites.trim().split(/\s+/));
  expect(listed.filter((site, i) => listed.indexOf(site) !== i)).toEqual([]);
  // A new one is given with its statements, to be listed once whoever adds it knows why it is no use of a private agent, or covers it.
  const places = [...found].map(([place, nodes]) => [`${place}:${listing(nodes)}`, [...new Set(nodes.map((n) => statementOf(n).getText()))]] as const);
  expect(Object.fromEntries(places.filter(([place]) => !listed.includes(place)))).toEqual({});
  expect(listed.filter((place) => !places.some(([p]) => p === place))).toEqual([]);
});
