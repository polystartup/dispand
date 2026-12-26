import { readdirSync } from "node:fs";
import { join, sep } from "node:path";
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
import { joinCreatedTable } from "../platform/rights.ts";
import { router } from "../rpc/router.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { owner, parse } from "../test-support-source.ts";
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

/** What an agent is made of, by the names that read or write it: its tables, and the helpers that read them for the id they are given. */
const TABLES = ["agents", "agentTools", "agentSkills", "agentTables", "agentConsults", "agentEscalations", "agentNativePlugins", "agentToolDecisions"];
const PARTS = new Set([...TABLES, "memories", "memoryRevisions"]);
const HELPERS = new Set([
  ...["skillsAndTools", "scopeOf", "tableScope", "agentsWithTables", "escalationRights", "consultRights", "savedPermissions", "strictTargets"],
  ...["unaskedByAgent", "listMemory", "packagesRequiring"],
]);

/** The places a run uses its agent, each covered by a use made above. */
const COVERED: Record<string, string> = {
  "a session's start":
    "engine/session-harness.ts#sessionHarness engine/session-starts.ts#SessionStarts.openSession engine/session-starts.ts#agentTargets engine/session-starts.ts#escalationTargets engine/cli-harness.ts#CliHarnessAdapter.start engine/tooling.ts#steerByCommunity",
  "a session's resume": "engine/job-reads.ts#lostScope engine/job-reads.ts#withMemory",
  "a message": "assistant/invoke.ts#invokedSnapshot",
  "a model chosen for it": "engine/chat-selection.ts#checkChatSelection",
  "a question of its session's": "engine/routing.ts#allowed engine/routing.ts#placeOf engine/engine.ts#Engine.applyEvent",
  "an answer to its session": "agents/remember.ts#nativeAnswerPermission",
  "a tool's answer remembered":
    "agents/remember.ts#write agents/remember.ts#offerForQuestion agents/remember.ts#reviewedTarget agents/tool-ask.ts#writePermission engine/question-flow.ts#QuestionFlow.lockAsker",
  "a command rule remembered": "agents/remember.ts#nativeSubject agents/remember.ts#writeNative",
  "a tool of Dispand's": "platform/rights.ts#rightsOf memory/tools.ts#answer",
  "its agent's tools":
    "engine/tooling.ts#permittedTooling engine/tooling.ts#sessionTooling agents/skills-and-tools.ts#skillsAndTools agents/tool-ask.ts#savedPermissions agents/tool-ask.ts#storedPermissions agents/tool-ask.ts#strictTargets agents/tool-ask.ts#packagesRequiring",
  "its agent's skills and plugins": "engine/tooling.ts#holdings",
  "a table it makes": "platform/rights.ts#joinCreatedTable",
  "memory in its prompt": "memory/read.ts#memoryForJob memory/store.ts#listMemory",
  "memory it writes": "memory/store.ts#writeMemory memory/store.ts#commit memory/store.ts#full",
  "memory it removes": "memory/store.ts#removeMemory memory/store.ts#removeMemoryById memory/store.ts#onEntry memory/store.ts#lockedEntry",
  "an agent it consults":
    "engine/consults.ts#rightsProblem engine/consults.ts#closedNow agents/consults.ts#consultRights agents/consults.ts#pairProblem agents/escalations.ts#escalationRights engine/consulting.ts#Consulting.openWaitingConsults",
  "what tells that it changed": "engine/agent-print.ts#printOf",
  "what tells that it moved": "engine/moved.ts#movedOf",
};
/** The cloud session's test above: each model call, with the instructions its start gave it. */
const CLOUD = "cloud/runner.ts#CloudRunner.modelCall cloud/runner.ts#CloudRunner.start";

/** Every other place that names one: why no run uses its agent there. A file ending in `procedures.ts` is left out: `private.test.ts` calls each procedure, and what serves one is listed below. */
const NOT_USES: Record<string, string> = {
  "the checks themselves, and who an agent is open to":
    "agents/hold.ts#holdAgent triggers/access.ts#openAgent triggers/access.ts#onAgent triggers/access.ts#standing triggers/access.ts#closedTriggers triggers/access.ts#recordedAgentNameSql triggers/access.ts#agentNameFor triggers/access.ts#privateAgents triggers/access.ts#isPrivate triggers/access.ts#openToRun triggers/access.ts#closedToRun agents/access.ts#dropped agents/access.ts#listsPrivate agents/access.ts#openingOf agents/access.ts#setAccess agents/access.ts#close platform/readiness.ts#openAmong workflows/sharing.ts#ofPrivateAgent engine/problems.ts#presentAgents memory/store.ts#reachable memory/store.ts#readableMemory memory/store.ts#scopeExists",
  "makes the run, its agent held and open to it then (`createJob`), or counts a new one's rights":
    "engine/engine.ts#Engine.createJob platform/rights.ts#AgentRow platform/rights.ts#agentsWithTables platform/rights.ts#scopeOf platform/rights.ts#agentRights",
  "a type, a condition or a lock its caller uses":
    "agents/tool-ask.ts#DECISION agents/tool-ask.ts#Decision memory/store.ts#MemoryEntry memory/store.ts#MemoryRevision memory/store.ts#inScope engine/step-rows.ts#lockAgents db/same-workspace.ts#KINDS[3][0] engine/discovery.ts#agentWorkspace engine/discovery.ts#triggerWorkspace engine/discovery.ts#ofTriggers",
  "a person's or a Job's call of a procedure, which `private.test.ts` makes":
    "agents/consults.ts#consultsOf agents/consults.ts#setConsults agents/escalations.ts#escalationsOf agents/escalations.ts#setEscalations agents/builtin.ts#assistantGuard agents/builtin.ts#findAssistant agents/builtin.ts#ensureAssistant agents/chat-trigger.ts#firstChatTrigger agents/chat-trigger.ts#ensureChat agents/usage.ts#agentUsingPackage agents/usage.ts#seenBy agents/usage.ts#toolHolder agents/audit.ts#beforeRemoval agents/tool-ask.ts#heldTools agents/tool-ask.ts#unaskedByAgent agents/tool-ask.ts#decide agents/tool-ask.ts#saveChosenTools agents/tool-ask.ts#endRuns agents/tool-ask.ts#endLostRuns agents/tool-ask.ts#endRunsLostWith agents/tool-ask.ts#endRunsLostIn agents/tool-ask.ts#askAgain agents/tool-ask.ts#endUnlistedRuns assistant/commands.ts#assistantCommands assistant/review.ts#reviewSignals audit/list.ts#openAgents audit/list.ts#listAudit data/tables.ts#remove jobs/consults.ts#namesOf jobs/failures.ts#failuresOf memory/store.ts#moveMemory memory/store.ts#acceptMemory memory/store.ts#revertMemory memory/store.ts#restoreMemory memory/store.ts#forgetPast memory/store.ts#memoryRevisionsOf pages/build.ts#notStartable pages/versions.ts#startedBy platform/manager-items.ts#draftOf platform/proposals.ts#snapshotToolPermissions platform/proposals.ts#recordInPlugin platform/proposals.ts#recordCreated platform/proposals.ts#beforesOf platform/proposals.ts#itemsView platform/readiness.ts#draftPluginsOf platform/readiness.ts#readinessOf platform/setup-inbox.ts#setupCards platform/setup-propose.ts#harnessPicker platform/setup-propose.ts#clashes platform/spending-proposals.ts#shown platform/tools.ts#triggerTables platform/tools.ts#runsOnShown platform/tools.ts#pluginRights questions/own-inbox.ts#ownInbox search/resources.ts#searchResources tools/sign-in-for.ts#keepAnswer workflows/conversation-runners.ts#nextRunnerId runners/move-tools.ts#pollsOn runners/move-tools.ts#holds",
  "a plugin's elements, which no private agent is of":
    "plugins/closure.ts#leavingRows plugins/closure.ts#inUse plugins/closure.ts#privatelyUsed plugins/conflicts.ts#keepAgent plugins/definitions.ts#parseAgent plugins/drafts.ts#DraftInput.systemPrompt plugins/resolve.ts#fieldNow plugins/resolve.ts#apply plugins/resolve.ts#elementTable plugins/setup-draft.ts#DraftAgent.systemPrompt plugins/setup-draft.ts#draftItems plugins/setup.ts#everyones plugins/setup.ts#agentSetup plugins/update.ts#agentValues plugins/update.ts#elementPlans plugins/write-field.ts#writeFields",
  "a trigger's own, before it has a run":
    "engine/scheduler.ts#workspaceOfAgent engine/scheduler.ts#claimAgentOf engine/scheduler.ts#agentNameOf engine/scheduler.ts#Scheduler.recordPoll engine/scheduler.ts#Scheduler.claimEvent engine/scheduler.ts#Scheduler.fireEvent tools/pollable.ts#pollableActions tools/pollable.ts#pollProblem triggers/drops.ts#itemDrops triggers/private-use.ts#privateHeld triggers/webhooks.ts#store retention/sweep.ts#contentSweepScopes retention/triggers.ts#itemWorkspace spending/holds.ts#triggerHold spending/waits.ts#triggersIn",
  "names it in a record, or finds whom to ask or what to charge, and gives a run nothing of it":
    "engine/addressee.ts#addresseeOf engine/budget-holds.ts#BudgetHolds.budgetChanged engine/roots.ts#askCheckpoint engine/consulting.ts#consultedAgent engine/consults.ts#agentName engine/step-rows.ts#agentHarnesses platform/approvals.ts#useUp push/sender.ts#waitingItems spending/items.ts#triggerAgentName spending/ledger.ts#recordCall spending/reads.ts#monthReads spending/rows.ts#agentBudgets spending/rows.ts#triggerBudgets spending/rows.ts#jobLimitRows spending/rows.ts#agentSpending spending/rows.ts#triggerSpending spending/rows.ts#ofHiddenAgent spending/rows.ts#settersOf spending/items.ts#privateAbout spending/items.ts#addressToOwner spending/items.ts#isFor spending/items.ts#hiddenSource spending/items.ts#ofPrivateAgent spending/waits.ts#whatWaits spending/scopes.ts#stepsWhere spending/scopes.ts#agentNameOf spending/settings.ts#limitedAgent spending/settings.ts#limitedTrigger spending/settings.ts#harnessPrices workspace/system.ts#status",
  "ends it, or what its sessions had":
    "engine/engine.ts#Engine.narrowWorkspaceSessions engine/engine.ts#Engine.deleteAgents workspace/deletion.ts#Deleted.counts workspace/deletion.ts#deleteWorkspaceIn workspace/people.ts#endPersonSignIns",
};

test("private agent uses › every place in the code that reads or writes an agent is one of these uses, or says why no run uses it there", () => {
  const src = join(import.meta.dirname, "..");
  const files = (readdirSync(src, { recursive: true }) as string[])
    .map((f) => f.split(sep).join("/"))
    .filter((f) => f.endsWith(".ts") && !/\.test\.ts$|test-support|^evals\/|^db\/(schema|upgrade-fixture)\.ts$|procedures\.ts$/.test(f));
  const found = new Set<string>();
  for (const f of files) {
    const file = parse(join(src, f));
    // Local names: `agents as agentsTable`.
    const names = new Set<string>(file.statements.flatMap((s) => (ts.isFunctionDeclaration(s) && s.name && HELPERS.has(s.name.text) ? [s.name.text] : [])));
    for (const s of file.statements) {
      const named = ts.isImportDeclaration(s) && s.importClause?.namedBindings;
      if (!named || !ts.isNamedImports(named)) continue;
      const schema = ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text.endsWith("/schema.ts");
      for (const e of named.elements) {
        const name = (e.propertyName ?? e.name).text;
        if ((schema && PARTS.has(name)) || HELPERS.has(name)) names.add(e.name.text);
      }
    }
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n)) return;
      const { parent } = n;
      // Its instructions, wherever a run holds them.
      const instructions = ts.isPropertyAccessExpression(n) && n.name.text === "systemPrompt" && !f.startsWith("harnesses/");
      const isKey = (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent) || ts.isFunctionDeclaration(parent)) && parent.name === n;
      if (instructions || (ts.isIdentifier(n) && names.has(n.text) && !isKey && !ts.isTypeQueryNode(parent))) found.add(`${f}#${owner(n)?.path ?? "(none)"}`);
      n.forEachChild(visit);
    };
    file.forEachChild(visit);
  }
  expect(Object.keys(COVERED).filter((use) => !(use in USES))).toEqual([]);
  const listed = [...Object.values(COVERED), CLOUD, ...Object.values(NOT_USES)].flatMap((sites) => sites.split(" "));
  expect(listed.filter((site, i) => listed.indexOf(site) !== i)).toEqual([]);
  expect([...found].sort()).toEqual(listed.sort());
});
