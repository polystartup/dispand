import { STOPPED } from "../engine/errors.ts";
import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { account, organizationMembers, messages, questions, runs as runsTable, user, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, jobStepOf, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import type { TriggerConfig } from "../triggers/model.ts";
import { consultMarks } from "./consults.ts";

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
  const trigger = (config: TriggerConfig) =>
    call(router.triggers.create, { agentId: agent.id, name: "Mail", instructions: "Sort the mail.", config }, { context });
  return { context, harness, agent, trigger };
}

test("starts a Job from a button trigger", async () => {
  const { context, agent, trigger } = await setup();
  const button = await trigger({ kind: "manual", placement: "button" });
  const started = await call(router.jobs.start, { triggerId: button.id }, { context });
  expect(started).toEqual({ runId: expect.stringMatching(/^run_/) });
  const { run } = await call(router.runs.get, { runId: started.runId }, { context });
  expect(run).toMatchObject({ source: "agent", workflowId: null, agentId: agent.id, triggerId: button.id, status: "running" });
  // A Job's definition is its own (a workflow run's is its workflow version's).
  expect(await call(router.jobs.def, { runId: started.runId }, { context })).toMatchObject({ steps: [{ id: "job", name: "Clerk", prompt: "Sort the mail." }] });
  await expect(call(router.jobs.def, { runId: "run_nobody" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("starts a chat Job and gives its session", async () => {
  const { context, trigger } = await setup();
  const chat = await trigger({ kind: "manual", placement: "chat" });
  const started = await call(router.jobs.start, { triggerId: chat.id }, { context });
  expect(started).toEqual({ runId: expect.stringMatching(/^run_/), chatSessionId: expect.stringMatching(/^ses_/) });
});

test("refuses a disabled trigger and a schedule trigger; another person of the workspace starts a button as themselves", async () => {
  const { context, trigger } = await setup();
  const button = await trigger({ kind: "manual", placement: "button" });
  const schedule = await trigger({ kind: "schedule", cron: "0 9 * * *", timezone: "Europe/Paris" });
  await expect(call(router.jobs.start, { triggerId: schedule.id }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await call(router.triggers.update, { id: button.id, enabled: false }, { context });
  await expect(call(router.jobs.start, { triggerId: button.id }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await call(router.triggers.update, { id: button.id, enabled: true }, { context });

  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizationMembers).values({ organizationId: context.organizationId, userId: "user_other", role: "member" });
  await context.db.insert(workspaceMembers).values({ workspaceId: context.workspaceId, userId: "user_other", role: "member" });
  // Eve signs in on the same app.
  const ctx = await context.auth.$context;
  await context.db.insert(account).values({
    id: "acct_other",
    accountId: "user_other",
    providerId: "credential",
    userId: "user_other",
    password: await ctx.password.hash("eve's password"),
  });
  const res = await context.auth.api.signInEmail({ body: { email: "eve@example.com", password: "eve's password" }, returnHeaders: true });
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const other = { ...context, headers: new Headers({ cookie }) };
  const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context: other });
  // Eve's Job, among her own runs, not the trigger author's, who reads it as hers.
  const list = async (as: typeof context, mine?: boolean) => (await call(router.runs.list, { mine }, { context: as })).map((r) => [r.id, r.startedBy]);
  expect(await list(context, true)).toEqual([]);
  expect(await list(context)).toEqual([[runId, "Eve"]]);
  for (const mine of [true, false]) expect(await list(other, mine)).toEqual([[runId, null]]);
});

test("runs.list filters by agentId and by workflowId", async () => {
  const { context, agent, trigger } = await setup();
  const button = await trigger({ kind: "manual", placement: "button" });
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(
    router.workflows.update,
    {
      id: workflow.id,
      name: "Ship",
      def: {
        trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
        steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: agent.id, prompt: "Write a note." }],
        edges: [{ from: "n_go", to: "n_note" }],
      },
    },
    { context },
  );
  const job = await call(router.jobs.start, { triggerId: button.id }, { context });
  const run = await call(router.runs.start, { workflowId: workflow.id }, { context });

  const ids = async (input: { agentId?: string; workflowId?: string; triggerId?: string }) =>
    (await call(router.runs.list, input, { context })).map((r) => r.id);
  expect(await ids({ agentId: agent.id })).toEqual([job.runId]);
  // By trigger: another trigger of the same agent has its own Jobs.
  const other = await trigger({ kind: "manual", placement: "button" });
  const second = await call(router.jobs.start, { triggerId: other.id }, { context });
  expect(await ids({ triggerId: button.id })).toEqual([job.runId]);
  expect(await ids({ triggerId: other.id })).toEqual([second.runId]);
  await expect(ids({ triggerId: "trigger_nobody" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await call(router.triggers.delete, { id: other.id }, { context });
  await context.db.delete(runsTable).where(eq(runsTable.id, second.runId));
  expect(await ids({ workflowId: workflow.id })).toEqual([run.runId]);
  expect((await ids({})).sort()).toEqual([job.runId, run.runId].sort());
  await expect(ids({ agentId: "agent_nobody" })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("deleting an agent stops its Job still going, as a person's stop, and keeps it", async () => {
  const { context, agent, trigger } = await setup();
  const chat = await trigger({ kind: "manual", placement: "chat" });
  const { runId } = await call(router.jobs.start, { triggerId: chat.id }, { context });
  await call(router.agents.delete, { id: agent.id }, { context });
  const { run } = await call(router.runs.get, { runId }, { context });
  expect(run).toMatchObject({ id: runId, status: "failed", error: STOPPED, agentId: null, deletedAgentName: "Clerk (Deleted)" });
  // Stopped once: it never runs again.
  await expect(call(router.runs.stop, { runId }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
});

test("deleting an agent keeps its Jobs, their transcripts and Questions, named after it as deleted", async () => {
  const { context, agent, trigger } = await setup();
  const button = await trigger({ kind: "manual", placement: "button" });
  const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context });
  const step = await jobStepOf(context.db, runId);
  await context.db.insert(messages).values({ id: "msg_1", ownerId: context.ownerId, runId, stepRunId: step.id, role: "assistant", text: "Drafted the order." });
  await context.db.insert(questions).values({
    id: "q_1",
    ownerId: context.ownerId,
    addresseeId: context.ownerId,
    runId,
    stepRunId: step.id,
    placement: "notifications",
    kind: "question",
    payload: {
      kind: "choice",
      questions: [{ question: "Which supplier?", header: "Supplier", options: [{ label: "A" }, { label: "B" }], multiSelect: false }],
    },
    status: "answered",
    answer: { kind: "choice", answers: { "Which supplier?": ["A"] } },
    answeredAt: new Date(),
  });
  await call(router.runs.stop, { runId }, { context });
  // Renamed since the Job: it keeps the name the agent had when deleted.
  await call(router.agents.update, { id: agent.id, name: "Order drafter", harnessId: agent.harnessId, systemPrompt: "" }, { context });
  await call(router.agents.delete, { id: agent.id }, { context });

  expect(await call(router.agents.list, undefined, { context })).toEqual([]);
  expect(await call(router.jobs.list, {}, { context })).toMatchObject([{ id: runId, agentId: null, agentName: "Order drafter (Deleted)", triggerId: null }]);
  const job = await call(router.jobs.get, { id: runId }, { context });
  expect(job).toMatchObject({
    agentId: null,
    agentName: "Order drafter (Deleted)",
    totalMessages: 1,
    messages: [{ text: "Drafted the order." }],
    questions: [{ id: "q_1", status: "answered" }],
  });
  expect((await call(router.runs.list, {}, { context })).map((r) => [r.id, r.deletedAgentName])).toEqual([[runId, "Order drafter (Deleted)"]]);
  // The Inbox item it raised names it too.
  expect(await call(router.questions.list, { status: "all" }, { context })).toMatchObject([
    { id: "q_1", agent: { id: null, name: "Order drafter (Deleted)" } },
  ]);
});

test("runs.stop ends a Job", async () => {
  const { context, trigger } = await setup();
  const chat = await trigger({ kind: "manual", placement: "chat" });
  const { runId } = await call(router.jobs.start, { triggerId: chat.id }, { context });
  await call(router.runs.stop, { runId }, { context });
  expect((await call(router.runs.get, { runId }, { context })).run).toMatchObject({ status: "failed", error: STOPPED });
  // Stopped once: a second stop says the run is over; someone else's run isn't found.
  await expect(call(router.runs.stop, { runId }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(call(router.runs.stop, { runId: "run_nobody" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("runs.stop: a manager stops a colleague's Job, never their conversation or workflow run, and only from a person's request in its workspace", async () => {
  const { context, trigger } = await setup();
  const button = await trigger({ kind: "manual", placement: "button" });
  const chat = await trigger({ kind: "manual", placement: "chat" });
  const ana = await personContext(context, "ana", "member");
  const bo = await personContext(context, "bo", "member");
  const mia = await personContext(context, "mia", "manager");
  const press = async (as: typeof ana, triggerId: string) => (await call(router.jobs.start, { triggerId }, { context: as })).runId;
  const stop = (as: object, runId: string) => call(router.runs.stop, { runId }, { context: as as typeof ana });
  const canStop = async (as: typeof ana, runId: string) => (await call(router.runs.access, { runId }, { context: as })).canStop;
  const status = async (runId: string) => (await context.db.select({ status: runsTable.status }).from(runsTable).where(eq(runsTable.id, runId)))[0]!.status;

  const job = await press(ana, button.id);
  // A member stops their own Job alone.
  expect(await canStop(bo, job)).toBe(false);
  await expect(stop(bo, job)).rejects.toMatchObject({ code: "NOT_FOUND" });
  // A Job of a manager's acts for no manager.
  const miaJob = await press(mia, button.id);
  const asJob = {
    ...context,
    ownerId: "mia",
    headers: new Headers(),
    job: {
      runId: miaJob,
      ownerId: "mia",
      workspaceId: context.workspaceId,
      agentId: (await call(router.runs.get, { runId: miaJob }, { context: mia })).run.agentId!,
    },
  };
  await expect(stop(asJob, job)).rejects.toMatchObject({ code: "NOT_FOUND" });
  // The organization's owner, from a tab on another workspace, manages none of this one's Jobs there.
  const { b } = await secondWorkspace(context);
  await expect(stop(b, job)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await status(job)).toBe("running");
  // A manager stops it from its page, as its person would.
  expect(await canStop(mia, job)).toBe(true);
  await stop(mia, job);
  expect(await status(job)).toBe("failed");

  // Another person's conversation stays theirs to stop, and so does their workflow run.
  const conversation = await press(ana, chat.id);
  await expect(stop(mia, conversation)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context: ana });
  const { runId: flow } = await call(router.runs.start, { workflowId: workflow.id }, { context: ana });
  expect(await canStop(mia, flow)).toBe(false);
  await expect(stop(mia, flow)).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Its person still stops their own.
  expect(await canStop(ana, conversation)).toBe(true);
  await stop(ana, conversation);
  expect(await status(conversation)).toBe("failed");
});

test("runs.stop: a manager stops the workflow run of someone who left the workspace or was deleted, never one of their conversations", async () => {
  const { context } = await setup();
  const ana = await personContext(context, "ana", "member");
  const bo = await personContext(context, "bo", "member");
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context: ana });
  const run = async (id: string, over: Partial<typeof runsTable.$inferInsert> = {}) => {
    await context.db
      .insert(runsTable)
      .values({ id, workspaceId: context.workspaceId, ownerId: "ana", source: "workflow", workflowId: workflow.id, version: 1, status: "running", ...over });
    return id;
  };
  const canStop = async (runId: string) => (await call(router.runs.access, { runId }, { context })).canStop;
  const left = await run("run_left");
  expect(await canStop(left)).toBe(false);
  await call(router.workspace.removePerson, { organizationId: context.organizationId, workspaceId: context.workspaceId, userId: "ana" }, { context });
  await expect(call(router.runs.stop, { runId: left }, { context: bo })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await canStop(left)).toBe(true);
  await call(router.runs.stop, { runId: left }, { context });
  const deleted = await run("run_deleted", { ownerId: null });
  await expect(call(router.runs.stop, { runId: deleted }, { context: bo })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await call(router.runs.stop, { runId: deleted }, { context });
  const stopped = await context.db.select({ status: runsTable.status }).from(runsTable).where(eq(runsTable.workflowId, workflow.id));
  expect(stopped).toEqual([{ status: "failed" }, { status: "failed" }]);
  // One opened from a conversation stays out of a manager's reach.
  const talk = await run("run_talk", { source: "agent", workflowId: null, conversationId: "run_talk" });
  await expect(call(router.runs.stop, { runId: await run("run_in_talk", { conversationId: talk }) }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Nothing of it is going any more: its workflow can be deleted.
  await context.db.delete(runsTable).where(eq(runsTable.id, "run_in_talk"));
  await call(router.workflows.delete, { id: workflow.id }, { context });
});

test("runs.list keeps the chat Jobs of a trigger, each titled by its first message", async () => {
  const { context, trigger } = await setup();
  const chat = await trigger({ kind: "manual", placement: "chat" });
  const button = await trigger({ kind: "manual", placement: "button" });
  const first = (await call(router.jobs.start, { triggerId: chat.id }, { context })).runId;
  const second = (await call(router.jobs.start, { triggerId: chat.id }, { context })).runId;
  const third = (await call(router.jobs.start, { triggerId: chat.id }, { context })).runId;
  const press = (await call(router.jobs.start, { triggerId: button.id }, { context })).runId;
  await call(router.runs.sendChat, { runId: first, text: "Which agents touch Matters?" }, { context });
  await call(router.runs.sendChat, { runId: first, text: "And when?" }, { context });
  // Cut at 80 characters, its whitespace folded.
  const long = `Set up\n\n${"my practice ".repeat(20)}`;
  await call(router.runs.sendChat, { runId: second, text: long }, { context });

  const list = await call(router.runs.list, { kind: "chat" }, { context });
  // Newest first; the button's Job is no conversation; a conversation with no message has no title yet.
  expect(list.map((r) => [r.id, r.title])).toEqual([
    [third, null],
    [second, long.slice(0, 80).replace(/\s+/g, " ").trim()],
    [first, "Which agents touch Matters?"],
  ]);
  expect(list[1]!.title!.length).toBeLessThanOrEqual(80);
  expect((await call(router.runs.list, { triggerId: chat.id }, { context })).map((r) => r.id)).toEqual([third, second, first]);
  expect((await call(router.runs.list, {}, { context })).map((r) => r.id)).toContain(press);
  await expect(call(router.runs.list, { kind: "button" as never }, { context })).rejects.toBeDefined();
});

/**
 * Mia's chat with the Clerk, which consulted the Clerk (its question `SECRET`), her button Job (in no
 * conversation) and another chat of hers; a colleague, a manager and the organization's owner.
 */
async function privateChat() {
  const s = await setup();
  const { context, agent } = s;
  const [mia, bob, max] = await Promise.all([
    personContext(context, "user_mia", "member"),
    personContext(context, "user_bob", "member"),
    personContext(context, "user_max", "manager"),
  ]);
  const chat = await s.trigger({ kind: "manual", placement: "chat" });
  const button = await s.trigger({ kind: "manual", placement: "button" });
  const start = async (triggerId: string) => (await call(router.jobs.start, { triggerId }, { context: mia })).runId;
  const chatId = await start(chat.id);
  const consulted = await consult(context.db, chatId, agent.id, chatId);
  const asJob = (runId: string) => ({ ...mia, job: { runId, ownerId: "user_mia", workspaceId: context.workspaceId, agentId: agent.id } });
  return { ...s, mia, bob, max, chatId, consulted, outside: asJob(await start(button.id)), inside: asJob(await start(chat.id)) };
}

const SECRET = "Should the merger go ahead?";

/** `askerId` consulted the Clerk, asking `SECRET`: its question and the consulted Job, in `conversationId`. */
async function consult(db: Awaited<ReturnType<typeof ownerContext>>["db"], askerId: string, agentId: string, conversationId: string | null) {
  const [asker] = await db.select().from(runsTable).where(eq(runsTable.id, askerId));
  const consulted = `${askerId}_consulted`;
  await db.insert(runsTable).values({
    id: consulted,
    workspaceId: asker!.workspaceId,
    ownerId: asker!.ownerId,
    source: "agent",
    agentId,
    version: 0,
    status: "running",
    cause: { kind: "consult", questionId: `q_${askerId}`, jobId: askerId, depth: 1 },
    conversationId,
  });
  await db.insert(questions).values({
    id: `q_${askerId}`,
    ownerId: asker!.ownerId,
    runId: askerId,
    placement: "chat",
    kind: "consult",
    payload: { kind: "consult", agentId, question: SECRET },
    status: "pending",
    consultRunId: consulted,
    addresseeAgentId: agentId,
  });
  return consulted;
}

test("a person's chat and what it consulted are listed, and their consults read, only by that person and their Jobs of that agent in a conversation", async () => {
  const s = await privateChat();
  const listed = async (as: typeof s.mia) => (await call(router.jobs.list, {}, { context: as })).map((j) => j.id);
  const consults = (as: typeof s.mia, runId: string) => call(router.jobs.consults, { runId }, { context: as });
  for (const as of [s.mia, s.inside]) {
    expect(await listed(as)).toEqual(expect.arrayContaining([s.chatId, s.consulted]));
    expect((await consults(as, s.chatId)).asked).toMatchObject([{ runId: s.consulted, question: SECRET }]);
    expect((await consults(as, s.consulted)).answering).toMatchObject({ runId: s.chatId, question: SECRET });
  }
  for (const as of [s.bob, s.max, s.context, s.outside]) {
    expect(await listed(as)).not.toEqual(expect.arrayContaining([s.chatId]));
    expect(await listed(as)).not.toEqual(expect.arrayContaining([s.consulted]));
    for (const runId of [s.chatId, s.consulted]) await expect(consults(as, runId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  // Mia's Jobs in no conversation stay the workspace's.
  expect(await listed(s.bob)).toContain(s.outside.job.runId);
});

test("a consult says what it knows of its asker only to a reader of that asker", async () => {
  const s = await privateChat();
  const marks = async (as: typeof s.mia & { job?: typeof s.inside.job }) => {
    const [row] = await s.context.db.select().from(runsTable).where(eq(runsTable.id, s.consulted));
    return (await consultMarks({ db: s.context.db, ownerId: as.ownerId, job: as.job }, [row!])).get(s.consulted);
  };
  // The consulted Job reads itself, and not the chat that asked it: its answer goes to another agent.
  const itself = { ...s.mia, job: { ...s.inside.job, runId: s.consulted } };
  expect(await marks(s.mia)).toEqual({ waitingOn: null, consultedBy: s.agent.name });
  expect(await marks(itself)).toEqual({ waitingOn: null, consultedBy: null });
  const answering = async (as: typeof s.mia) => (await call(router.jobs.consults, { runId: s.consulted }, { context: as })).answering;
  expect(await answering(s.mia)).toMatchObject({ runId: s.chatId, question: SECRET });
  expect(await answering(itself)).toBeNull();
});
