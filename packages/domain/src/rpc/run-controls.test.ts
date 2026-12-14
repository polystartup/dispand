import { call } from "@orpc/server";
import type { ServerToRunner } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { z } from "zod";
import { openAttachment } from "../data/files.ts";
import * as schema from "../db/schema.ts";
import { agents, artifacts, attachments, chatQueue, messages, pollItems, proposals, questions, runs, stepRuns, workspaceMembers } from "../db/schema.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { PLATFORM_TOOLS, procedureOf, procedurePaths } from "../platform/tools.ts";
import { harnessIn, ownerContext, personContext, recordingHub, runnerWithClis, secondWorkspace, stemOf } from "../runners/test-support.ts";
import { defaultWorkflowDef } from "../workflows/model.ts";
import { router } from "./router.ts";

// Everyone in a workspace reads its runs (`readableRun`), and reading one opens no control: each
// procedure that takes the id of something of a run is listed here with who may use it, and a new
// one fails until it is.

type Context = Awaited<ReturnType<typeof ownerContext>>;
type Reader = Context & { job?: { runId: string; ownerId: string; workspaceId: string; agentId: string } };

/** An input naming a run, or something of one: a step, a question, a queued message, a turn, a proposal, an artifact or a file sent in it. */
const OF_A_RUN = /"(runIds?|jobId|stepRunId|stepId|questionIds?|queuedId|turnId|proposalId|attachmentIds?|fileIds?|pollItemIds)":/;
/** Those that take it as `id`. */
const BY_ID = ["jobs.get", "artifacts.get"];

/** Gives what it names to whoever reads the run. */
const READS = [
  "runs.get",
  "runs.stream",
  "runs.access",
  "runs.conversations",
  "jobs.get",
  "jobs.def",
  "jobs.consults",
  "artifacts.get",
  "spending.job",
  // The workspace's Audit, its managers' to read, narrowed to one Job.
  "audit.list",
];
/** Acts on the run, or on what a person has in it: its person's alone. */
const STARTERS = [
  "runs.sendChat",
  "runs.setChatSelection",
  "runs.steerQueued",
  "runs.editQueued",
  "runs.removeQueued",
  "runs.interruptChat",
  "runs.stop",
  // The setup of a conversation, and the sign-ins and settings that wake it once done.
  "tools.setupReadiness",
  "tools.authorize",
  "tools.fillSettings",
  "harnesses.create",
  "plugins.setUp",
  // The skills a conversation's message box offers.
  "assistantCommands",
];
/** Answers an item of the Inbox: whoever it goes to. */
const ADDRESSEES = [
  "questions.answer",
  "questions.consent",
  "questions.acknowledge",
  "questions.mute",
  "questions.letGoOn",
  "questions.stopJobLimit",
  "spending.topUp",
];
/** What a manager may do to another person's run too: see to its failure; stop it at a budget, but never a chat or a workflow run; drop a trigger's waiting items. */
const MANAGERS = ["runs.acknowledge", "spending.stopJobs", "spending.dropItems"];

test("run controls › every procedure that takes a run, a step, a question, a queued message or a file of one says who may use it", () => {
  const taking = procedurePaths(router).filter((path) => {
    const input = procedureOf(router, path)["~orpc"].inputSchema;
    return BY_ID.includes(path) || (!!input && OF_A_RUN.test(JSON.stringify(z.toJSONSchema(input, { io: "input", unrepresentable: "any" }))));
  });
  expect(taking.sort()).toEqual([...READS, ...STARTERS, ...ADDRESSEES, ...MANAGERS].sort());
  // A Job reads runs, and no tool of its gives it a control of one.
  const tools = PLATFORM_TOOLS.map((t) => t.path);
  expect(tools.filter((path) => [...STARTERS, ...ADDRESSEES, ...MANAGERS].includes(path))).toEqual([]);
});

/**
 * Ana, a manager, in a conversation with her Stem: a turn under way, a message in her queue, a
 * Question with a proposal's items, a notice of Jobs at their limit, and files she sent, queued
 * and still holds. In her workspace, Bo, a member, Mia, a manager, the owner, and a Job of Bo's. Zoe is in
 * another workspace of the organization, with a Job of hers.
 */
async function conversation() {
  const base = await ownerContext();
  const { runnerId } = await runnerWithClis(base);
  const harness = await call(router.harnesses.create, { name: "CLI", kind: "claude-code", runnerId, permissionMode: "default" }, { context: base });
  const sent: ServerToRunner[] = [];
  const engine = new Engine(base.db, new CliHarnessAdapter(base.db, recordingHub(sent), base.secrets), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner: Context = { ...base, engine };
  const { db, workspaceId } = owner;
  const ana = await personContext(owner, "ana", "manager");
  const bo = await personContext(owner, "bo", "member");
  const mia = await personContext(owner, "mia", "manager");
  const stem = await stemOf(ana, harness.id);
  const { runId } = await call(router.jobs.start, { triggerId: stem.triggerId }, { context: ana });
  const [step] = await db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
  const of = { ownerId: "ana", runId, stepRunId: step!.id };
  await db.update(stepRuns).set({ status: "running", turnId: "turn", turnStatus: "running", interruptible: true }).where(eq(stepRuns.id, step!.id));
  const hold = async (name: string) => (await call(router.files.hold, { file: new File([name], name) }, { context: ana })).id;
  const files = { sent: await hold("sent.txt"), queued: await hold("queued.txt"), held: await hold("held.txt") };
  for (const id of [files.sent, files.queued]) await db.update(attachments).set({ jobId: runId }).where(eq(attachments.id, id));
  await db.insert(messages).values([
    { ...of, id: "msg_asked", role: "user", text: "Read this", files: [{ id: files.sent, name: "sent.txt" }] },
    { ...of, id: "msg_shown", role: "tool", text: "artifact_show" },
  ]);
  await db
    .insert(artifacts)
    .values({ id: "art", runId, stepRunId: step!.id, messageId: "msg_shown", title: "Chart", format: "html", code: "<p>Chart</p>" } as never);
  await db.insert(chatQueue).values({ ...of, id: "queued", text: "An unsent draft", files: [{ id: files.queued, name: "queued.txt" }] });
  await db.insert(proposals).values({
    id: "prop",
    ownerId: "ana",
    runId,
    agentId: stem.agentId,
    items: [{ tool: "tables_create", input: { name: "Only Ana reads this" } }] as never,
    status: "asked" as never,
    questionId: "q",
  });
  await db.insert(questions).values({
    ...of,
    id: "q",
    addresseeId: "ana",
    proposalId: "prop",
    placement: "notifications",
    kind: "approval",
    status: "pending",
    payload: { kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false },
  });
  await db.insert(schema.spending).values({ id: "held", workspaceId, scope: "workspace" });
  await db.insert(questions).values({
    id: "notice",
    ownerId: "ana",
    spendingId: "held",
    addresseeId: "ana",
    placement: "notifications",
    kind: "notice",
    status: "pending",
    payload: { kind: "notice", notice: "jobLimit", source: { kind: "workflowRun", runId }, agentName: "Stem", openedAt: new Date(0).toISOString() },
  });
  const { a, b } = await secondWorkspace(owner);
  const zoe = { ...(await personContext(owner, "zoe", "member")), workspaceId: b.workspaceId };
  await db.update(workspaceMembers).set({ workspaceId: b.workspaceId }).where(eq(workspaceMembers.userId, "zoe"));
  /** `person`'s own Job of another agent, in `at`. */
  const jobOf = async (person: string, at: string): Promise<Reader> => {
    const id = `job_${person}`;
    const agentId = `agent_${person}`;
    await db.insert(agents).values({
      id: agentId,
      ownerId: person,
      workspaceId: at,
      harnessId: at === workspaceId ? harness.id : (await harnessIn(db, at, person)).harnessId,
      name: id,
      systemPrompt: "",
    } as never);
    await db.insert(runs).values({ id, ownerId: person, workspaceId: at, agentId, source: "agent", version: 1, status: "running" });
    return { ...owner, ownerId: person, workspaceId: at, headers: new Headers(), job: { runId: id, ownerId: person, workspaceId: at, agentId } };
  };
  return {
    owner: { ...a, engine },
    ana,
    bo,
    mia,
    zoe,
    job: await jobOf("bo", workspaceId),
    elsewhere: await jobOf("zoe", b.workspaceId),
    runId,
    stem,
    files,
    harness,
    runnerId,
  };
}

/** What `as` gets of `path`: what it answers (a stream's first event), or its refusal's code and key. */
async function answered(path: string, input: object, as: Reader) {
  try {
    const out: unknown = await call(procedureOf(router, path) as never, input as never, { context: as as never });
    if (!out || typeof out !== "object" || !("next" in out)) return { out };
    const events = out as AsyncGenerator<unknown>;
    const first = await events.next();
    await events.return(undefined);
    return { out: first.value };
  } catch (err) {
    const { code, data } = err as { code?: string; data?: { key?: string } };
    if (!code) throw err;
    return { refused: code, key: data?.key };
  }
}

/** Every row a control could change, to compare before and after a refused one. */
async function state(db: Context["db"]) {
  const tables = [schema.runs, stepRuns, chatQueue, questions, messages, proposals, attachments, schema.audit] as const;
  return Promise.all(tables.map(async (t) => (await db.select().from(t as typeof runs)).map((r) => JSON.stringify(r)).sort()));
}

test("run controls › everyone in the workspace reads a person's chat with their Stem, its Jobs too; someone of another workspace, or their Job, finds no run", async () => {
  const s = await conversation();
  const inputs: [string, object][] = [
    ["runs.get", { runId: s.runId }],
    ["runs.stream", { runId: s.runId }],
    ["runs.access", { runId: s.runId }],
    ["jobs.get", { id: s.runId }],
    ["jobs.def", { runId: s.runId }],
    ["jobs.consults", { runId: s.runId }],
    ["artifacts.get", { id: "art" }],
    ["spending.job", { runId: s.runId }],
  ];
  for (const [path, input] of inputs) {
    for (const as of [s.ana, s.bo, s.mia, s.owner, s.job]) expect(await answered(path, input, as), `${path} as ${as.ownerId}`).toHaveProperty("out");
    for (const as of [s.zoe, s.elsewhere]) expect(await answered(path, input, as), `${path} as ${as.ownerId}`).toMatchObject({ refused: "NOT_FOUND" });
  }
  const found = async (as: Reader) =>
    (await call(router.runs.conversations, { runId: s.runId }, { context: as })).map((c) => [c.id, c.startedBy, c.canContinue]);
  expect(await found(s.ana)).toEqual([[s.runId, null, true]]);
  expect(await found(s.bo)).toEqual([[s.runId, "ana", false]]);
  expect(await found(s.zoe)).toEqual([]);
});

test("run controls › a reader gets neither the unsent queue nor the items of a proposal that goes to someone else, and a file once it was sent", async () => {
  const s = await conversation();
  for (const path of ["runs.get", "runs.stream"]) {
    expect(JSON.stringify(await answered(path, { runId: s.runId }, s.ana)), path).toMatch(/An unsent draft.*Only Ana reads this/);
    for (const as of [s.bo, s.mia, s.owner, s.job]) {
      const read = JSON.stringify(await answered(path, { runId: s.runId }, as));
      expect(read, path).toContain("Read this");
      for (const kept of ["An unsent draft", "Only Ana reads this", s.files.queued, s.files.held]) expect(read, path).not.toContain(kept);
    }
  }
  for (const as of [s.bo, s.mia, s.job]) expect(JSON.stringify(await answered("jobs.get", { id: s.runId }, as))).not.toContain("Only Ana reads this");
  const opens = async (person: string, id: string) => {
    const file = await openAttachment(s.owner.db, s.owner.files, person, id);
    await file?.body.cancel();
    return !!file;
  };
  for (const person of ["ana", "bo", "mia", s.owner.ownerId]) expect(await opens(person, s.files.sent), person).toBe(true);
  expect(await opens("zoe", s.files.sent)).toBe(false);
  for (const id of [s.files.queued, s.files.held]) {
    expect(await opens("ana", id)).toBe(true);
    for (const person of ["bo", "mia", "zoe", s.owner.ownerId]) expect(await opens(person, id), person).toBe(false);
  }
});

test("run controls › only its person sends in a chat, changes its model or its queue, interrupts, stops, answers or sets it up: never a colleague, a manager, the owner or another Job", async () => {
  const s = await conversation();
  const { runId } = s;
  const reviewed = "a".repeat(64);
  // In an order each of which still works after the ones before it, for Ana.
  const controls: [string, object][] = [
    ["assistantCommands", { agentId: s.stem.agentId, runId }],
    ["tools.setupReadiness", { runId }],
    ["tools.authorize", { id: "tool_none", runId }],
    ["tools.fillSettings", { id: "tool_none", settings: {}, runId }],
    ["plugins.setUp", { id: "plugin_none", pick: { agents: [], primitives: [], triggers: [] }, reviewed, runId }],
    ["harnesses.create", { name: "Another", kind: "claude-code", runnerId: s.runnerId, permissionMode: "default", runId }],
    ["runs.setChatSelection", { runId, chatSelection: { harnessId: s.harness.id, model: "opus", effort: null } }],
    ["runs.editQueued", { runId, queuedId: "queued", text: "Changed" }],
    ["runs.steerQueued", { runId, queuedId: "queued" }],
    ["runs.removeQueued", { runId, queuedId: "queued" }],
    ["runs.sendChat", { runId, text: "And this" }],
    ["runs.interruptChat", { runId, turnId: "turn" }],
    ["questions.answer", { questionId: "q", answer: { kind: "permission", decision: "allow" } }],
    ["questions.consent", { questionId: "q" }],
    ["questions.mute", { questionId: "notice" }],
    ["questions.acknowledge", { questionId: "notice" }],
    ["questions.letGoOn", { questionId: "notice", runIds: [runId], cents: 100 }],
    ["questions.stopJobLimit", { questionId: "notice", runIds: [runId] }],
    ["runs.stop", { runId }],
  ];
  // Every one of the lists, but a top-up: it names a budget's item, never a run (`spending/budget-item.test.ts`).
  expect(controls.map(([path]) => path).sort()).toEqual([...STARTERS, ...ADDRESSEES].filter((path) => path !== "spending.topUp").sort());
  const before = await state(s.owner.db);
  const refusals = new Map<string, object>();
  for (const [path, input] of controls) {
    for (const as of [s.bo, s.mia, s.owner, s.zoe, s.job, s.elsewhere] as Reader[]) {
      const refusal = await answered(path, input, as);
      expect(["NOT_FOUND", "FORBIDDEN"], `${path} as ${as.job ? "a Job of " : ""}${as.ownerId}: ${JSON.stringify(refusal)}`).toContain(
        (refusal as { refused?: string }).refused,
      );
      if (as === s.owner) refusals.set(path, refusal);
    }
  }
  expect(await state(s.owner.db)).toEqual(before);
  // The same calls pass that check for Ana: what stops one then is the state it finds, never whose run it is.
  for (const [path, input] of controls.filter(([path]) => path !== "questions.consent"))
    expect(await answered(path, input, s.ana), path).not.toEqual(refusals.get(path));
});

test("run controls › a manager, not a member, sees to a colleague's failure and stops their Job at a budget, but never their chat or workflow run", async () => {
  const s = await conversation();
  const { db, workspaceId } = s.owner;
  const held = { kind: "start", paused: "budget", by: { scope: "workspace", period: "month" } } as never;
  await db.insert(schema.spendingLimits).values({ id: "lim", workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 0 });
  await db.update(stepRuns).set({ pendingAction: held }).where(eq(stepRuns.runId, s.runId));
  for (const [id, source] of [
    ["run_scheduled", "agent"],
    ["run_flow", "workflow"],
  ] as const) {
    await db.insert(runs).values({
      id,
      ownerId: "ana",
      workspaceId,
      source,
      agentId: source === "agent" ? s.stem.agentId : null,
      version: 1,
      status: "running",
      def: defaultWorkflowDef("start"),
    });
    await db.insert(stepRuns).values({ id: `${id}_step`, runId: id, nodeId: "job", status: "running", harnessId: s.harness.id, pendingAction: held });
  }
  await db.insert(runs).values({
    id: "run_failed",
    ownerId: "ana",
    workspaceId,
    source: "workflow",
    version: 1,
    status: "failed",
    error: "boom" as never,
    finishedAt: new Date(),
  });
  await db
    .insert(pollItems)
    .values({ id: "item", ownerId: "ana", triggerId: s.stem.triggerId, itemId: "item", content: "{}", firstSeen: new Date(), status: "deferred" } as never);
  const named = { subject: { scope: "workspace" }, runIds: [s.runId, "run_flow", "run_scheduled"] };
  const failure = { runId: "run_failed" };
  const items = { subject: { scope: "workspace" }, pollItemIds: ["item"], tableChangeIds: [] };
  const before = await state(db);
  for (const as of [s.bo, s.zoe]) {
    expect(await answered("spending.stopJobs", named, as)).toEqual({ out: { jobs: 0 } });
    expect(await answered("runs.acknowledge", failure, as)).toMatchObject({ refused: "NOT_FOUND" });
    expect(await answered("spending.dropItems", items, as)).toMatchObject({ refused: "FORBIDDEN" });
  }
  for (const path of MANAGERS) expect(await answered(path, { ...named, ...failure, ...items }, s.job), path).toMatchObject({ refused: "FORBIDDEN" });
  expect(await state(db)).toEqual(before);
  expect(await answered("spending.stopJobs", named, s.mia)).toEqual({ out: { jobs: 1 } });
  expect((await db.select({ id: runs.id, status: runs.status }).from(runs).where(eq(runs.id, "run_scheduled")))[0]).toMatchObject({ status: "failed" });
  expect(await answered("runs.acknowledge", failure, s.mia)).toEqual({ out: { acknowledged: true } });
  // Ana's own: the chat and the workflow run no one else could stop.
  expect(await answered("spending.stopJobs", named, s.ana)).toEqual({ out: { jobs: 2 } });
});
