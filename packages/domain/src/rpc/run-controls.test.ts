import { call } from "@orpc/server";
import type { ServerToRunner } from "@dispand/runner-protocol";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";
import { openAttachment } from "../data/files.ts";
import * as schema from "../db/schema.ts";
import {
  agentConsults,
  agents,
  artifacts,
  attachments,
  chatQueue,
  messages,
  proposals,
  questions,
  runs,
  type RunTrigger,
  stepRuns,
  workspaceMembers,
} from "../db/schema.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { runView, stepView } from "../engine/views.ts";
import { writeMemory } from "../memory/store.ts";
import { readMemory } from "../memory/tools.ts";
import { PLATFORM_TOOLS, procedureOf, procedurePaths } from "../platform/tools.ts";
import { harnessIn, ownerContext, personContext, recordingHub, runnerWithClis, secondWorkspace, stemOf } from "../runners/test-support.ts";
import { JOB } from "../triggers/model.ts";
import { defaultWorkflowDef } from "../workflows/model.ts";
import { router } from "./router.ts";
import { agentStep } from "../engine/test-support.ts";

// A run in a conversation is read by its conversation's person alone, and by the Jobs of the same agent in
// their conversations; one in none, by the whole workspace (`readableRun`). Reading one opens no control. Each procedure that takes the id of something of a run is listed
// here with who may use it, and a new one fails until it is.

type Context = Awaited<ReturnType<typeof ownerContext>>;
type Reader = Context & { job?: { runId: string; ownerId: string; workspaceId: string; agentId: string } };

/** An input naming a run, or something of one: a step, a question, a queued message, a turn, a proposal, an artifact or a file sent in it. */
const OF_A_RUN = /"(runIds?|jobId|stepRunId|stepId|questionIds?|queuedId|turnId|proposalId|attachmentIds?|fileIds?|pollItemIds)":/;
/** Those that take it as `id`. */
const BY_ID = ["jobs.get", "artifacts.get", "artifacts.consent", "artifacts.setConsent"];

/** Gives what it names to whoever reads the run. */
const READS = [
  "runs.get",
  "runs.stream",
  "runs.access",
  "runs.moved",
  "runs.agentUpdated",
  "runs.instructions",
  "runs.conversations",
  "jobs.get",
  "jobs.def",
  "jobs.consults",
  "jobs.helpers",
  "jobs.helper",
  "jobs.did",
  "artifacts.get",
  // The reader's own say over what runs in their browser, kept for them alone: it changes nothing of the run.
  "artifacts.consent",
  "artifacts.setConsent",
  // A copy of its input, for its agent's cases: it changes nothing of the Job.
  "cases.keep",
  "cases.forJob",
  "spending.job",
];
/** What the run's Browser shows live: whoever may open the run, as `READS`, but never a Job (`workflows/browser.test.ts`). */
const WATCHES = ["runs.browser"];
/** The workspace's Audit, its managers' to read, narrowed to one Job. */
const AUDIT = ["audit.list", "audit.download"];
/** Acts on the run, or on what a person has in it: its person's alone. */
const STARTERS = [
  "runs.sendChat",
  "runs.addContext",
  "runs.setChatSelection",
  "runs.steerQueued",
  "runs.editQueued",
  "runs.removeQueued",
  "runs.interruptChat",
  "runs.stop",
  // One of its helpers: whoever may stop the Job.
  "runs.stopHelper",
  // A Job's wait, which whoever may stop it ends or moves.
  "runs.goOn",
  "runs.changeDeadline",
  // Past their own plan limit.
  "jobs.continuePastPlanLimit",
  "jobs.continueOnSubscription",
  // Who reads it: no manager's to decide either.
  "runs.share",
  "runs.unshare",
  // The setup of a conversation, and the sign-ins and settings that wake it once done.
  "tools.setupReadiness",
  "tools.tickSetupStep",
  "tools.postponeSetup",
  "tools.sendSetupStep",
  "tools.authorize",
  "tools.connect",
  "tools.fillSettings",
  "tools.connectMailbox",
  "harnesses.create",
  "plugins.setUp",
  // The skills a conversation's message box offers.
  "assistantCommands",
];
/** Answers an item of the Inbox, or passes it on: whoever it goes to; takes one over, of a run in no conversation: a manager; a notice about spending, whoever manages the workspace. */
const ADDRESSEES = [
  "questions.receivers",
  "questions.pass",
  "questions.takeOver",
  "questions.answer",
  "questions.answerTogether",
  "questions.consent",
  "questions.acknowledge",
  "questions.mute",
  "questions.letGoOn",
  "questions.stopJobLimit",
  "questions.stopPageRequests",
  "spending.topUp",
];
/** What a manager may do to a Job they read, never to another person's workflow run: see to its failure, run it again, stop it at a budget; and drop a trigger's waiting items. */
const MANAGERS = ["runs.acknowledge", "jobs.rerun", "spending.stopJobs", "spending.dropItems"];
/** A file the calling Job may read (`readableFiles`, as `files_read`): its own, or of a table it works on; nobody else's. */
const JOB_FILES = ["rows.importFile"];

test("run controls › every procedure that takes a run, a step, a question, a queued message or a file of one says who may use it", () => {
  const taking = procedurePaths(router).filter((path) => {
    const input = procedureOf(router, path)["~orpc"].inputSchema;
    return BY_ID.includes(path) || (!!input && OF_A_RUN.test(JSON.stringify(z.toJSONSchema(input, { io: "input", unrepresentable: "any" }))));
  });
  expect(taking.sort()).toEqual([...READS, ...WATCHES, ...AUDIT, ...STARTERS, ...ADDRESSEES, ...MANAGERS, ...JOB_FILES].sort());
  // A Job reads runs, and no tool of its gives it a control of one: not even in its own person's conversation.
  const tools = PLATFORM_TOOLS.map((t) => t.path);
  expect(tools.filter((path) => [...STARTERS, ...ADDRESSEES, ...MANAGERS].includes(path))).toEqual([]);
});

/**
 * Ana, a manager, in a conversation with Clerk, an agent Bo made: a turn under way, a message in her queue, a
 * Question with a proposal's items, a notice of Jobs at their limit, and files she sent, queued and still holds.
 * Clerk consulted Expert, an agent Mia made: that Job is in Ana's conversation. In her workspace, Bo, a member, Mia,
 * a manager, the owner, a Job of Bo's and a Job of Ana's in no conversation. Zoe is in another workspace of the
 * organization, with a Job of hers.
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
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: bo });
  const expert = await call(router.agents.create, { name: "Expert", harnessId: harness.id, systemPrompt: "" }, { context: mia });
  await db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, clerk.id));
  await db.insert(agentConsults).values({ agentId: clerk.id, consultedId: expert.id });
  const chat = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } },
    { context: bo },
  );
  const { runId } = await call(router.jobs.start, { triggerId: chat.id }, { context: ana });
  const step = await agentStep(db, runId);
  // Clerk asks Expert, as its session would: the engine opens the consulted Job.
  await engine.onHarnessEvent(
    step.sessionId!,
    { type: "question", questionId: "rq_consult", payload: { kind: "consult", agentId: expert.id, question: "Which plan?" } },
    { runnerId: step.runnerId!, seq: 1 },
  );
  const consultedId = await vi.waitFor(async () => {
    const [q] = await db.select({ consultRunId: questions.consultRunId }).from(questions).where(eq(questions.runnerQuestionId, "rq_consult"));
    if (!q?.consultRunId) throw new Error("no consulted Job yet");
    return q.consultRunId;
  });
  // Its start has gone: nothing writes to it on its own after that.
  await engine.idle();
  const of = { ownerId: "ana", runId, stepRunId: step.id };
  await db.update(stepRuns).set({ status: "running", turnId: "turn", turnStatus: "running", interruptible: true }).where(eq(stepRuns.id, step.id));
  const hold = async (name: string) => (await call(router.files.hold, { file: new File([name], name) }, { context: ana })).id;
  const files = { sent: await hold("sent.txt"), queued: await hold("queued.txt"), held: await hold("held.txt") };
  for (const id of [files.sent, files.queued]) await db.update(attachments).set({ jobId: runId }).where(eq(attachments.id, id));
  await db.insert(messages).values([
    { ...of, id: "msg_asked", role: "user", text: "Read this", files: [{ id: files.sent, name: "sent.txt" }] },
    { ...of, id: "msg_shown", role: "tool", text: "artifact_show" },
  ]);
  await db
    .insert(artifacts)
    .values({ id: "art", runId, stepRunId: step.id, messageId: "msg_shown", title: "Chart", format: "html", code: "<p>Chart</p>" } as never);
  await db.insert(chatQueue).values({ ...of, id: "queued", text: "An unsent draft", files: [{ id: files.queued, name: "queued.txt" }] });
  await db.insert(proposals).values({
    id: "prop",
    ownerId: "ana",
    runId,
    agentId: clerk.id,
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
  await db.insert(schema.setupSteps).values({ id: "setup_step", runId, title: "Add a sender", instructions: [], required: true });
  await db.insert(schema.spending).values({ id: "held", workspaceId, scope: "workspace" });
  await db.insert(questions).values({
    id: "notice",
    spendingId: "held",
    addresseeId: "ana",
    placement: "notifications",
    kind: "notice",
    status: "pending",
    payload: { kind: "notice", notice: "jobLimit", source: { kind: "workflowRun", runId }, agentName: "Clerk", openedAt: new Date(0).toISOString() },
  });
  const { a, b } = await secondWorkspace(owner);
  const zoe = { ...(await personContext(owner, "zoe", "member")), workspaceId: b.workspaceId };
  await db.update(workspaceMembers).set({ workspaceId: b.workspaceId }).where(eq(workspaceMembers.userId, "zoe"));
  const asJob = (person: string, at: string, id: string, agentId: string): Reader => ({
    ...owner,
    ownerId: person,
    workspaceId: at,
    headers: new Headers(),
    job: { runId: id, ownerId: person, workspaceId: at, agentId },
  });
  /** `person`'s own Job of another agent, in `at`, in no conversation. */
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
    return asJob(person, at, id, agentId);
  };
  return {
    owner: { ...a, engine },
    ana,
    bo,
    mia,
    zoe,
    job: await jobOf("bo", workspaceId),
    outside: await jobOf("ana", workspaceId),
    inside: asJob("ana", workspaceId, runId, clerk.id),
    /** Expert's Job, which Clerk consulted in Ana's conversation. */
    asked: asJob("ana", workspaceId, consultedId, expert.id),
    elsewhere: await jobOf("zoe", b.workspaceId),
    runId,
    consultedId,
    clerk,
    chat,
    files,
    harness,
    runnerId,
  };
}

/** What `as` gets of `path`: what it answers (a stream's first event), or its refusal's code and key. */
async function answered(path: string, input: object, as: Reader) {
  try {
    const out: unknown = await call(procedureOf(router, path) as never, input as never, { context: as as never });
    if (typeof (out as { next?: unknown } | undefined)?.next !== "function") return { out };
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
  const tables = [schema.runs, stepRuns, chatQueue, questions, messages, proposals, attachments, schema.setupSteps, schema.audit] as const;
  return Promise.all(tables.map(async (t) => (await db.select().from(t as typeof runs)).map((r) => JSON.stringify(r)).sort()));
}

const who = (as: Reader) => `${as.job ? `a Job ${as.job.runId} of ` : ""}${as.ownerId}`;

test(
  "run controls › a person's chat with an agent, and the Job it consulted, are read by that person and their Jobs of that agent alone",
  { timeout: 120_000 },
  async () => {
    const s = await conversation();
    // The consulted Job is Ana's, in her conversation.
    expect(await s.owner.db.select({ ownerId: runs.ownerId, conversationId: runs.conversationId }).from(runs).where(eq(runs.id, s.consultedId))).toEqual([
      { ownerId: "ana", conversationId: s.runId },
    ]);
    for (const runId of [s.runId, s.consultedId]) {
      const inputs: [string, object][] = [
        ["runs.get", { runId }],
        ["runs.stream", { runId }],
        ["runs.access", { runId }],
        ["runs.moved", { runId }],
        ["runs.agentUpdated", { runId }],
        ["runs.instructions", { runId }],
        ["jobs.get", { id: runId }],
        ["jobs.def", { runId }],
        ["jobs.consults", { runId }],
        ["jobs.helpers", { runId }],
        ["jobs.helper", { runId, helperId: "hlp_x" }],
        ["jobs.did", { runId }],
        ["spending.job", { runId }],
        ...(runId === s.runId ? ([["artifacts.get", { id: "art" }]] as [string, object][]) : []),
      ];
      for (const [path, input] of inputs) {
        // Expert's Job reads itself, never the conversation it was consulted from.
        for (const as of [s.ana, s.inside, ...(runId === s.consultedId ? [s.asked] : [])])
          expect(await answered(path, input, as), `${path} of ${runId} as ${who(as)}`).toHaveProperty("out");
        // The agent's creators included: Bo made Clerk, Mia made Expert.
        for (const as of [s.bo, s.mia, s.owner, s.outside, s.job, s.zoe, s.elsewhere, ...(runId === s.runId ? [s.asked] : [])])
          expect(await answered(path, input, as), `${path} of ${runId} as ${who(as)}`).toMatchObject({ refused: "NOT_FOUND" });
      }
    }
    const found = async (as: Reader) => (await call(router.runs.conversations, { runId: s.runId }, { context: as })).map((c) => c.id);
    expect(await found(s.ana)).toEqual([s.runId]);
    for (const as of [s.bo, s.mia, s.owner, s.zoe]) expect(await found(as), who(as)).toEqual([]);
    const opens = async (person: string, id: string) => {
      const file = await openAttachment(s.owner.db, s.owner.files, person, id);
      await file?.body.cancel();
      return !!file;
    };
    for (const id of Object.values(s.files)) {
      expect(await opens("ana", id)).toBe(true);
      for (const person of ["bo", "mia", "zoe", s.owner.ownerId]) expect(await opens(person, id), person).toBe(false);
    }
  },
);

test("run controls › only its person sends in a chat, changes its model or its queue, interrupts, stops, answers or sets it up: never a colleague, a manager, the owner or a Job", async () => {
  const s = await conversation();
  const { runId } = s;
  const reviewed = "a".repeat(64);
  // The skills a message box offers are Stem's: on her chat with it.
  const stem = await stemOf(s.ana, s.harness.id);
  const { runId: stemChat } = await call(router.jobs.start, { triggerId: stem.triggerId }, { context: s.ana });
  await s.owner.engine.idle();
  // In an order each of which still works after the ones before it, for Ana.
  const controls: [string, object][] = [
    ["assistantCommands", { agentId: stem.agentId, runId: stemChat }],
    ["tools.setupReadiness", { runId }],
    ["tools.tickSetupStep", { runId, stepId: "setup_step", state: "done" }],
    ["tools.postponeSetup", { runId }],
    ["tools.sendSetupStep", { runId, stepId: "setup_step", managerId: "mia" }],
    ["tools.authorize", { id: "tool_none", runId }],
    ["tools.connect", { id: "tool_none", account: "private", runId }],
    ["tools.fillSettings", { id: "tool_none", settings: {}, runId }],
    ["tools.connectMailbox", { id: "tool_none", settings: {}, runId }],
    ["plugins.setUp", { id: "plugin_none", pick: { agents: [], primitives: [], triggers: [] }, reviewed, runId }],
    ["harnesses.create", { name: "Another", kind: "claude-code", runnerId: s.runnerId, permissionMode: "default", runId }],
    ["runs.setChatSelection", { runId, chatSelection: { harnessId: s.harness.id, model: "opus", effort: null } }],
    ["runs.editQueued", { runId, queuedId: "queued", text: "Changed" }],
    ["runs.steerQueued", { runId, queuedId: "queued" }],
    ["runs.removeQueued", { runId, queuedId: "queued" }],
    ["runs.sendChat", { runId, text: "And this" }],
    ["runs.addContext", { runId, text: "And this" }],
    ["runs.interruptChat", { runId, turnId: "turn" }],
    ["jobs.continuePastPlanLimit", { runId }],
    ["jobs.continueOnSubscription", { runId }],
    ["runs.share", { runId, version: 0 }],
    ["runs.unshare", { runId, version: 1 }],
    ["questions.answerTogether", { questionIds: ["q"], decision: "allow" }],
    ["questions.receivers", { questionId: "q" }],
    ["questions.pass", { questionId: "q", to: "mia" }],
    ["questions.takeOver", { questionId: "q" }],
    ["questions.answer", { questionId: "q", answer: { kind: "permission", decision: "allow" } }],
    ["questions.consent", { questionId: "q" }],
    ["questions.mute", { questionId: "notice" }],
    ["questions.acknowledge", { questionId: "notice" }],
    ["questions.letGoOn", { questionId: "notice", runIds: [runId], cents: 100 }],
    ["questions.stopJobLimit", { questionId: "notice", runIds: [runId] }],
    ["runs.goOn", { runId, waitId: "wait_none" }],
    ["runs.changeDeadline", { runId, waitId: "wait_none", dueAt: "2099-01-01T00:00:00.000Z" }],
    ["runs.stop", { runId: s.consultedId }],
    ["runs.stop", { runId }],
    ["runs.stopHelper", { runId, helperId: "hlp_none" }],
  ];
  // Every one of the lists, but a top-up, which names a budget's item, and a stop of a page's requests, which names one of those:
  // never a run (`spending/budget-item.test.ts`, `pages/requests.test.ts`).
  const runless = ["spending.topUp", "questions.stopPageRequests"];
  const byName = (a: string, b: string) => a.localeCompare(b);
  expect([...new Set(controls.map(([path]) => path))].sort(byName)).toEqual(
    [...STARTERS, ...ADDRESSEES].filter((path) => !runless.includes(path)).sort(byName),
  );
  const before = await state(s.owner.db);
  const refusals = new Map<string, object>();
  for (const [path, input] of controls) {
    for (const as of [s.bo, s.mia, s.owner, s.zoe, s.job, s.elsewhere] as Reader[]) {
      const refusal = await answered(path, input, as);
      // A manager reads the notice, and can do no more to her run from it.
      const read = JSON.stringify(input).includes('"notice"') && [s.mia, s.owner].includes(as);
      expect(read ? ["BAD_REQUEST", "CONFLICT"] : ["NOT_FOUND", "FORBIDDEN"], `${path} as ${who(as)}: ${JSON.stringify(refusal)}`).toContain(
        (refusal as { refused?: string }).refused,
      );
      if (as === s.owner) refusals.set(`${path} ${JSON.stringify(input)}`, refusal);
    }
  }
  expect(await state(s.owner.db)).toEqual(before);
  // The same calls pass that check for Ana: what stops one then is the state it finds, never whose run it is.
  for (const [path, input] of controls.filter(([path, input]) => path !== "questions.consent" && !JSON.stringify(input).includes('"notice"')))
    expect(await answered(path, input, s.ana), path).not.toEqual(refusals.get(`${path} ${JSON.stringify(input)}`));
});

test("run controls › a manager, not a member, sees to a failure and stops a Job at a budget only in runs they read: never a colleague's conversation", async () => {
  const s = await conversation();
  const { db, workspaceId } = s.owner;
  const held = { kind: "start", paused: "budget", by: { scope: "workspace", period: "month" } } as never;
  await db.insert(schema.spendingLimits).values({ id: "lim", workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 0 });
  await db.update(stepRuns).set({ pendingAction: held }).where(eq(stepRuns.runId, s.consultedId));
  // A Job of Ana's in no conversation, as a schedule makes them.
  await db.insert(runs).values({
    id: "run_scheduled",
    ownerId: "ana",
    workspaceId,
    source: "agent",
    agentId: s.clerk.id,
    version: 1,
    status: "running",
    def: defaultWorkflowDef("start"),
  });
  await db
    .insert(stepRuns)
    .values({ id: "run_scheduled_step", runId: "run_scheduled", nodeId: "job", status: "running", harnessId: s.harness.id, pendingAction: held });
  // Her chat, ended in failure; the Job it consulted still going.
  await db
    .update(runs)
    .set({ status: "failed", error: "boom" as never, finishedAt: new Date() })
    .where(eq(runs.id, s.runId));
  await db.update(stepRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(stepRuns.runId, s.runId));
  const named = { subject: { scope: "workspace" }, runIds: [s.consultedId, "run_scheduled"] };
  const failure = { runId: s.runId };
  const before = await state(db);
  for (const as of [s.bo, s.mia, s.zoe]) {
    expect(await answered("runs.acknowledge", failure, as), who(as)).toMatchObject({ refused: "NOT_FOUND" });
    expect(await answered("jobs.rerun", failure, as), who(as)).toMatchObject({ refused: "NOT_FOUND" });
    expect(await answered("spending.stopJobs", { ...named, runIds: [s.consultedId] }, as), who(as)).toEqual({ out: { jobs: 0 } });
  }
  for (const path of MANAGERS)
    expect(await answered(path, { ...named, ...failure, pollItemIds: [], tableChangeIds: [] }, s.inside), path).toMatchObject({ refused: "FORBIDDEN" });
  expect(await state(db)).toEqual(before);
  // Mia stops the Job of Ana's in no conversation, as any agent's Job at a budget.
  expect(await answered("spending.stopJobs", named, s.mia)).toEqual({ out: { jobs: 1 } });
  expect(await answered("runs.acknowledge", failure, s.ana)).toEqual({ out: { acknowledged: true } });
  // Shared, its failure is seen to as any Job's the workspace reads: by a manager too, never a member.
  await db.update(runs).set({ sharedAt: new Date(), failureAcknowledgedAt: null, failureAcknowledgedBy: null }).where(eq(runs.id, s.runId));
  expect(await answered("runs.acknowledge", failure, s.bo)).toMatchObject({ refused: "NOT_FOUND" });
  expect(await answered("runs.acknowledge", failure, s.mia)).toEqual({ out: { acknowledged: true } });
  // Nor does sharing let a manager stop what it consulted.
  expect(await answered("spending.stopJobs", named, s.mia)).toEqual({ out: { jobs: 0 } });
  // Ana's own: the Job her conversation consulted, which no one else could stop.
  expect(await answered("spending.stopJobs", named, s.ana)).toEqual({ out: { jobs: 1 } });
});

test("run controls › everyone in the workspace reads a colleague's workflow run, and no one but them changes it: not a member, a manager or the owner", async () => {
  const s = await conversation();
  const { db, workspaceId } = s.owner;
  // Ana's, started by its form: one held at the workspace's budget and one failed, each with what a person could act on.
  const held = { kind: "start", paused: "budget", by: { scope: "workspace", period: "month" } } as never;
  await db.insert(schema.spendingLimits).values({ id: "lim", workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 0 });
  const flow = { ownerId: "ana", workspaceId, source: "workflow", version: 1, def: defaultWorkflowDef("start") } as const;
  await db.insert(runs).values([
    { ...flow, id: "flow", status: "running" },
    { ...flow, id: "flow_failed", status: "failed", error: "boom" as never, finishedAt: new Date() },
  ]);
  const of = { ownerId: "ana", runId: "flow", stepRunId: "flow_step" };
  await db.insert(stepRuns).values({ id: "flow_step", runId: "flow", nodeId: "n", status: "running", harnessId: s.harness.id, pendingAction: held });
  await db.insert(chatQueue).values({ ...of, id: "flow_queued", text: "An unsent draft" });
  await db.insert(schema.setupSteps).values({ id: "flow_setup_step", runId: "flow", title: "Add a sender", instructions: [], required: true });
  await db.insert(questions).values({
    ...of,
    id: "flow_q",
    addresseeId: "ana",
    placement: "notifications",
    kind: "approval",
    status: "pending",
    payload: { kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false },
  });
  const runId = "flow";
  const controls: [string, object][] = [
    ["assistantCommands", { agentId: s.clerk.id, runId }],
    ["tools.tickSetupStep", { runId, stepId: "flow_setup_step", state: "done" }],
    ["tools.postponeSetup", { runId }],
    ["tools.sendSetupStep", { runId, stepId: "flow_setup_step", managerId: "mia" }],
    ["tools.authorize", { id: "tool_none", runId }],
    ["tools.connect", { id: "tool_none", account: "private", runId }],
    ["tools.fillSettings", { id: "tool_none", settings: {}, runId }],
    ["tools.connectMailbox", { id: "tool_none", settings: {}, runId }],
    ["plugins.setUp", { id: "plugin_none", pick: { agents: [], primitives: [], triggers: [] }, reviewed: "a".repeat(64), runId }],
    ["harnesses.create", { name: "Another", kind: "claude-code", runnerId: s.runnerId, permissionMode: "default", runId }],
    ["runs.setChatSelection", { runId, chatSelection: { harnessId: s.harness.id, model: "opus", effort: null } }],
    ["runs.editQueued", { runId, queuedId: "flow_queued", text: "Changed" }],
    ["runs.steerQueued", { runId, queuedId: "flow_queued" }],
    ["runs.removeQueued", { runId, queuedId: "flow_queued" }],
    ["runs.sendChat", { runId, text: "And this" }],
    ["runs.addContext", { runId, text: "And this" }],
    ["runs.interruptChat", { runId, turnId: "turn" }],
    ["jobs.continuePastPlanLimit", { runId }],
    ["jobs.continueOnSubscription", { runId }],
    ["runs.goOn", { runId, waitId: "wait_none" }],
    ["runs.changeDeadline", { runId, waitId: "wait_none", dueAt: "2099-01-01T00:00:00.000Z" }],
    ["runs.stop", { runId }],
    ["runs.stopHelper", { runId, helperId: "hlp_none" }],
    ["runs.share", { runId, version: 0 }],
    ["runs.unshare", { runId, version: 0 }],
    ["questions.receivers", { questionId: "flow_q" }],
    ["questions.pass", { questionId: "flow_q", to: "mia" }],
    ["questions.answer", { questionId: "flow_q", answer: { kind: "permission", decision: "allow" } }],
    ["questions.answerTogether", { questionIds: ["flow_q"], decision: "allow" }],
    ["questions.consent", { questionId: "flow_q" }],
    ["runs.acknowledge", { runId: "flow_failed" }],
    ["runs.acknowledge", { runId: "flow_failed", earlier: true }],
    ["jobs.rerun", { runId: "flow_failed" }],
    ["runs.share", { runId, version: 0 }],
    ["runs.unshare", { runId, version: 0 }],
  ];
  // Every control that names a run or its question; from a notice, a manager can't stop it either (`spending/job-items.test.ts`).
  // Its setup card is read like the rest of it, and changes nothing.
  expect(STARTERS.filter((path) => !controls.some(([c]) => c === path))).toEqual(["tools.setupReadiness"]);
  const before = await state(db);
  for (const as of [s.bo, s.mia, s.owner, s.job, s.outside, s.inside] as Reader[]) {
    for (const id of ["flow", "flow_failed"]) expect(await answered("runs.get", { runId: id }, as), who(as)).toMatchObject({ out: { run: { id } } });
    // A Job acts as its person through no tool (the first test); through the API, `outside` and `inside` are Ana's own.
    if (as.ownerId === "ana") continue;
    expect(await answered("runs.get", { runId }, as), who(as)).toMatchObject({ out: { queue: [] } });
    expect(await answered("runs.access", { runId: "flow_failed" }, as), who(as)).toMatchObject({
      out: { canManage: false, startedBy: "ana", canAcknowledge: false },
    });
    for (const [path, input] of controls)
      expect(["NOT_FOUND", "FORBIDDEN"], `${path} as ${who(as)}`).toContain(((await answered(path, input, as)) as { refused?: string }).refused);
    if (!as.job) expect(await answered("spending.stopJobs", { subject: { scope: "workspace" }, runIds: [runId] }, as), who(as)).toEqual({ out: { jobs: 0 } });
  }
  expect(await state(db)).toEqual(before);
  // Ana sees to both.
  expect(await answered("runs.acknowledge", { runId: "flow_failed" }, s.ana)).toEqual({ out: { acknowledged: true } });
  expect(await answered("spending.stopJobs", { subject: { scope: "workspace" }, runIds: [runId] }, s.ana)).toEqual({ out: { jobs: 1 } });
});

test("run controls › each kind of run the engine makes points to its conversation: a chat and a workflow chat to themselves, a consult to its asker's, any other to none", async () => {
  const s = await conversation();
  const { db } = s.owner;
  const conversationOf = async (id: string) => (await db.select({ conversationId: runs.conversationId }).from(runs).where(eq(runs.id, id)))[0]!.conversationId;
  expect(await conversationOf(s.runId)).toBe(s.runId);
  expect(await conversationOf(s.consultedId)).toBe(s.runId);
  const button = await call(
    router.triggers.create,
    { agentId: s.clerk.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.ana },
  );
  expect(await conversationOf((await call(router.jobs.start, { triggerId: button.id }, { context: s.ana })).runId)).toBeNull();
  const schedule = await call(
    router.triggers.create,
    { agentId: s.clerk.id, name: "Daily", instructions: "Report.", config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" } },
    { context: s.ana },
  );
  const scheduledFor = new Date().toISOString();
  const scheduled = await db.transaction((tx) =>
    s.owner.engine.createJob(tx, {
      ownerId: "ana",
      agentId: s.clerk.id,
      triggerId: schedule.id,
      cause: { kind: "schedule", scheduledFor, depth: 0 },
      firing: { type: "schedule", scheduledFor },
    }),
  );
  expect(await conversationOf(scheduled)).toBeNull();
  const flow = await call(router.workflows.create, { name: "Brief" }, { context: s.owner });
  await call(
    router.workflows.update,
    {
      id: flow.id,
      name: "Brief",
      def: {
        trigger: { type: "manual", field: { id: s.chat.id, agentId: s.clerk.id, type: "chat", label: "Brief", key: "brief", prompt: "" } },
        steps: [],
        edges: [],
      },
    },
    { context: s.owner },
  );
  const { runId: flowRun } = await call(router.runs.start, { workflowId: flow.id }, { context: s.owner });
  expect(await conversationOf(flowRun)).toBe(flowRun);
});

test("run controls › a private conversation's ids reach nobody who can't open it: not in what it caused, the memory it wrote, the Inbox or a list", async () => {
  const s = await conversation();
  const { db, workspaceId } = s.owner;
  const { runId, consultedId } = s;
  const [{ rootId }] = (await db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, runId))) as [{ rootId: string }];
  // The consulted agent isn't told which conversation asks: it could write the id where others read.
  const [told] = await db
    .select({ trigger: runs.trigger, start: stepRuns.start })
    .from(runs)
    .innerJoin(stepRuns, and(eq(stepRuns.runId, runs.id), isNotNull(stepRuns.sessionId)))
    .where(eq(runs.id, consultedId));
  expect(told!.start?.prompt).toContain("An agent consults you.");
  expect(JSON.stringify(told)).not.toContain(runId);
  // Its write started a Job of Bo's agent; so did a Job of that chain, and Expert wrote a memory.
  const reaction = (id: string, jobId: string) => ({
    ...{ id, ownerId: "bo", workspaceId, agentId: "agent_bo", source: "agent" as const, version: 1, status: "succeeded" as const },
    cause: { kind: "event" as const, eventId: `evt_${id}`, jobId, rootJobId: runId, depth: 1 },
  });
  await db.insert(runs).values([reaction("reaction", runId), reaction("reaction_2", "reaction")]);
  const wrote = { type: "agent" as const, agentId: s.clerk.id, runId, configure: false };
  const entry = { path: "plan.md", name: "Plan", description: "Which plan", type: "fact" as const, body: "The yearly one." };
  await writeMemory(db, { ownerId: "ana", workspaceId, where: { scope: "workspace" }, entry, author: wrote, mode: "add" });
  // The checkpoint of its root cause went to Bo, and an agent answered another of his: items he keeps, of a run he can't open.
  const item = { runId, ownerId: "bo", addresseeId: "bo", placement: "notifications" as const, kind: "approval" as const, status: "answered" as const, rootId };
  const payload = { kind: "permission" as const, toolName: "checkpoint", input: {}, canAlwaysAllow: false };
  await db.insert(stepRuns).values({ id: "step_private", runId, nodeId: "n_later", status: "failed" });
  await db.insert(questions).values({
    ...{
      ...item,
      id: "checkpoint",
      stepRunId: "step_private",
      payload,
      answer: { kind: "permission", decision: "allow" },
      answeredAt: new Date(),
      consultRunId: consultedId,
    },
    answeredBy: { type: "agent", agentId: "agent_bo", runId: consultedId, name: "Expert" },
  });

  const lists: [string, object | undefined][] = [
    ["jobs.list", {}],
    ["jobs.list", { agentId: "agent_bo" }],
    ["jobs.get", { id: "reaction" }],
    ["jobs.get", { id: "reaction_2" }],
    ["jobs.consults", { runId: "reaction" }],
    ["runs.get", { runId: "reaction" }],
    ["runs.list", {}],
    ["runs.conversations", {}],
    ["runs.failures", undefined],
    ["memories.list", { scope: "workspace" }],
    ["questions.list", { status: "all" }],
    ["questions.list", { status: "all", agentId: "agent_bo" }],
    ["questions.notices", { status: "all" }],
    ["triggers.list", { agentId: "agent_bo" }],
    ["agents.list", undefined],
    ["workflows.list", undefined],
    ["search.resources", { query: "Clerk" }],
    ["runners.work", { runnerId: s.runnerId }],
  ];
  for (const as of [s.bo, s.mia, s.job])
    for (const [path, input] of lists) {
      const got = await answered(path, input as object, as);
      // A Job reads its person's own runs, and an approval's question goes to a person.
      if ("refused" in got) expect(got, `${path} as ${who(as)}`).toMatchObject({ refused: expect.stringMatching(/^(FORBIDDEN|NOT_FOUND)$/) });
      for (const id of [runId, consultedId, "step_private"]) expect(JSON.stringify(got), `${path} as ${who(as)}`).not.toContain(id);
    }
  // Bo still sees what happened, without where; Ana sees both.
  expect((await answered("jobs.get", { id: "reaction" }, s.bo)).out).toMatchObject({ cause: { kind: "event", eventId: "evt_reaction", depth: 1 } });
  expect((await answered("jobs.get", { id: "reaction_2" }, s.bo)).out).toMatchObject({ cause: { jobId: "reaction" } });
  expect((await answered("jobs.get", { id: "reaction" }, s.ana)).out).toMatchObject({ cause: { jobId: runId, rootJobId: runId } });
  const authorFor = async (as: Reader) =>
    ((await answered("memories.list", { scope: "workspace" }, as)).out as { entries: { author: object }[] }).entries[0]!.author;
  expect(await authorFor(s.bo)).toMatchObject({ agentId: s.clerk.id, name: "Clerk", runId: null });
  expect(await authorFor(s.ana)).toMatchObject({ runId });
  expect((await answered("questions.list", { status: "all" }, s.bo)).out).toContainEqual(
    expect.objectContaining({
      id: "checkpoint",
      runId: null,
      run: { id: null },
      agent: expect.objectContaining({ id: null }),
      trigger: null,
      consultRunId: null,
      answeredBy: expect.objectContaining({ name: "Expert", runId: null }),
    }),
  );
  // An agent reading that memory as Bo's Job isn't told either, and Clerk in Ana's conversation is.
  const read = (job: NonNullable<Reader["job"]>) =>
    readMemory(s.owner, job, { scope: "workspace", path: "plan.md" }, { bundles: [], tables: "all", selfLearning: [] } as never);
  expect(JSON.stringify(await read(s.job.job!))).not.toContain(runId);
  expect(await read(s.inside.job!)).toMatchObject({ ok: true, output: { author: { jobId: runId } } });
  // A manager keeps the ids in the Audit, told which of them open; a private one doesn't.
  const audited = async (as: Reader, resourceId: string) =>
    ((await answered("audit.list", { resourceType: "job", resourceId }, as)).out as { rows: { openable: string[]; inPrivate: string[] }[] }).rows;
  expect((await audited(s.mia, runId)).length).toBeGreaterThan(0);
  for (const row of await audited(s.mia, runId)) expect(row).toMatchObject({ openable: [], inPrivate: expect.arrayContaining([runId]) });
  expect((await audited(s.ana, runId)).every((row) => row.openable.includes(runId) && !row.inPrivate.length)).toBe(true);
});

test("run controls › a private chat that started a Job, or consulted one, before its id was kept from them is named only to who can open it", async () => {
  const s = await conversation();
  const { db, workspaceId } = s.owner;
  // As rows made then say it: in the trigger, in its step's copy and in the prompt it filled.
  const old = async (id: string, trigger: Extract<RunTrigger, { type: "event" | "consult" }>) => {
    await db.insert(runs).values({
      id,
      ownerId: "bo",
      workspaceId,
      agentId: "agent_bo",
      source: "agent",
      version: 1,
      status: "running",
      def: defaultWorkflowDef("start"),
      trigger,
    });
    await db.insert(stepRuns).values([
      { id: `${id}_trigger`, runId: id, nodeId: "trigger", status: "succeeded", outputs: trigger.outputs },
      {
        id: `${id}_step`,
        runId: id,
        nodeId: "job",
        status: "running",
        outputs: { result: `Read ${s.runId}.` },
        start: { prompt: `- Job: ${s.runId}, finished` } as never,
      },
    ]);
  };
  await old("after", {
    type: "event",
    eventId: "evt",
    outputs: { table_id: JOB, operation: "finished", job_id: s.runId, agent_id: s.clerk.id, agent: "Clerk", status: "succeeded" },
  });
  await old("consulted", { type: "consult", questionId: "q", outputs: { question: "Which?", asking_agent: "Clerk", asking_job_id: s.runId } });
  // A polled item's own field of that name is no Job's id: everyone keeps it.
  const item = { item_id: "1", item: "{}", job_id: "J-42" };
  await db.insert(runs).values({
    ...{ id: "polled", ownerId: "bo", workspaceId, agentId: "agent_bo", source: "agent", version: 1, status: "running" },
    trigger: { type: "poll", triggerId: "t", itemId: "1", toolId: "tool", action: "list", outputs: item },
  });

  /** All that a reader gets of a run: its snapshot, the stream's, and its rows as the engine publishes them and read again. */
  const reads = async (runId: string, as: Reader) => {
    const got = await call(router.runs.get, { runId }, { context: as });
    const abort = new AbortController();
    const stream = await call(router.runs.stream, { runId }, { context: as, signal: abort.signal });
    const next = async () => (await stream.next()).value;
    const streamed: unknown[] = [await next()];
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    const steps = await db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
    const events = s.owner.engine.events;
    events.publish(runId, { type: "run", run: runView(run!) });
    for (const step of steps) events.publish(runId, { type: "step", step: stepView(step) });
    events.publish(runId, { type: "changed", rows: [{ kind: "run", id: runId }, ...steps.map((step) => ({ kind: "step" as const, id: step.id }))] });
    for (let i = 0; i < 2 * (1 + steps.length); i++) streamed.push(await next());
    abort.abort();
    await stream.return?.(undefined);
    return [got, ...streamed];
  };
  for (const runId of ["after", "consulted"]) {
    for (const as of [s.bo, s.mia, s.job])
      for (const read of await reads(runId, as)) expect(JSON.stringify(read), `${runId} as ${who(as)}`).not.toContain(s.runId);
    for (const read of await reads(runId, s.ana)) expect(JSON.stringify(read), runId).toContain(s.runId);
  }
  // The rest of it stays.
  const { run, steps } = await call(router.runs.get, { runId: "after" }, { context: s.bo });
  const kept = { table_id: JOB, operation: "finished", job_id: "(private)", agent_id: s.clerk.id, agent: "Clerk", status: "succeeded" };
  expect(run.trigger).toEqual({ type: "event", eventId: "evt", outputs: kept });
  expect(steps.find((step) => step.id === "after_trigger")).toMatchObject({ outputs: kept });
  expect(steps.find((step) => step.id === "after_step")).toMatchObject({ prompt: "- Job: (private), finished", outputs: { result: "Read (private)." } });
  for (const as of [s.bo, s.job]) {
    const listed = await call(router.runs.list, {}, { context: as });
    expect(listed.map((r) => r.id)).toEqual(expect.arrayContaining(["after", "consulted", "polled"]));
    expect(JSON.stringify(listed), who(as)).not.toContain(s.runId);
    expect(listed.find((r) => r.id === "polled")!.trigger).toEqual({ type: "poll" });
    expect((await call(router.runs.get, { runId: "polled" }, { context: as })).run.trigger).toMatchObject({ outputs: item });
  }
});
