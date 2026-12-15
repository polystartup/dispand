import { asData } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import type { Answer, HarnessEvent, QuestionPayload, ServerToRunner } from "@dispand/runner-protocol";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agentConsults, agents, audit, questions, roots, runs, stepRuns, workspaces } from "../db/schema.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { answerText, attributed } from "../engine/answers.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { pause } from "../engine/roots.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import type { Bundle, TableScope } from "../platform/bundles.ts";
import { callPlatformTool, toolsOf, type JobIdentity } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, ownerContext, personContext, recordingHub, stemOf, untagged } from "../runners/test-support.ts";

const SECRET = "Should the merger with the other firm go ahead?";
const choice: QuestionPayload = {
  kind: "choice",
  questions: [{ question: SECRET, header: "Merger", options: [{ label: "Yes, sign it" }, { label: "No" }], multiSelect: false }],
};
const yes: Answer = { kind: "choice", answers: { [SECRET]: "Yes, sign it" } };
const NOT_FOUND = { ok: false, error: "Not found" };
const CLOSED = { ok: false, error: "This Question is no longer waiting for an answer" };

/** Asker may consult Expert and Other, all on one runner harness; Clients is a table for the proposal tests. */
async function setup() {
  const owner = await ownerContext();
  const adapter = new FakeAdapter();
  const engine = new Engine(owner.db, adapter);
  onTestFinished(() => engine.stop());
  const context = { ...owner, engine };
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const clients = await call(router.tables.create, { name: "Clients" }, { context });
  const agent = (name: string, bundles: Bundle[] = [], dataTables: TableScope = "all") =>
    call(router.agents.create, { name, harnessId: harness.id, systemPrompt: "", bundles, dataTables, escalateMode: "auto" }, { context });
  const asker = await agent("Asker");
  const expert = await agent("Expert");
  const other = await agent("Other");
  const clerk = await agent("Clerk", ["data"], [clients.id]);
  await context.db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, asker.id));
  await context.db.insert(agentConsults).values([expert, other].map((a) => ({ agentId: asker.id, consultedId: a.id })));
  const set = (agentId: string, values: Partial<typeof agents.$inferInsert>) => context.db.update(agents).set(values).where(eq(agents.id, agentId));
  /** A Job of `a`, started by a button (by `as`), once its session started. */
  const jobOf = async (a: { id: string }, as = context): Promise<JobIdentity> => {
    const trigger = await call(
      router.triggers.create,
      { agentId: a.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
      { context },
    );
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: as });
    await sessionOf(runId);
    return { runId, ownerId: as.ownerId, workspaceId: context.workspaceId, agentId: a.id };
  };
  const stepOf = async (runId: string) =>
    (
      await context.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)))
    )[0]!;
  const sessionOf = (runId: string) =>
    vi.waitFor(async () => {
      const step = await stepOf(runId);
      if (!step.sessionId || !adapter.starts.some((s) => s.start.sessionId === step.sessionId)) throw new Error("not started");
      return step.sessionId;
    });
  let seq = 0;
  const emit = async (runId: string, event: HarnessEvent) => engine.onHarnessEvent(await sessionOf(runId), event, { runnerId, seq: ++seq });
  /** The Job's session asks: a person (a choice) or, with an agent, a consult of it. Returns the row. */
  const ask = async (runId: string, payload: QuestionPayload = choice) => {
    const questionId = `rq_${++seq}`;
    await emit(runId, { type: "question", questionId, payload });
    const [q] = await context.db
      .select()
      .from(questions)
      .where(and(eq(questions.runId, runId), eq(questions.runnerQuestionId, questionId)));
    return q!;
  };
  const consult = (runId: string, agentId: string, question = "Which plan?") => ask(runId, { kind: "consult", agentId, question });
  /** The Job a consult started, once made. */
  const consulted = (questionId: string) =>
    vi.waitFor(async () => {
      const id = (await questionOf(questionId)).consultRunId;
      if (!id) throw new Error("no consulted Job yet");
      return id;
    });
  const questionOf = async (id: string) => (await context.db.select().from(questions).where(eq(questions.id, id)))[0]!;
  const runOf = async (id: string) => (await context.db.select().from(runs).where(eq(runs.id, id)))[0]!;
  const answersTo = (runId: string) =>
    stepOf(runId).then((step) => adapter.answers.filter(([sessionId]) => sessionId === step.sessionId).map(([, , answer]) => answer));
  const tool = (job: JobIdentity, name: string, input: unknown = {}) => callPlatformTool(context, job, name, input);
  return {
    context,
    adapter,
    engine,
    clients,
    agent,
    asker,
    expert,
    other,
    clerk,
    set,
    jobOf,
    stepOf,
    emit,
    ask,
    consult,
    consulted,
    questionOf,
    runOf,
    answersTo,
    tool,
  };
}

test("an agent's tools list and answer only items addressed to its agent, never another agent's or a person's", async () => {
  const s = await setup();
  const asking = await s.jobOf(s.asker);
  const mine = await s.consult(asking.runId, s.expert.id);
  const others = await s.consult((await s.jobOf(s.asker)).runId, s.other.id);
  const persons = await s.ask((await s.jobOf(s.asker)).runId);
  expect(mine.addresseeAgentId).toBe(s.expert.id);
  expect(persons.addresseeAgentId).toBeNull();
  const consultedJob = await s.consulted(mine.id);
  const job = await s.jobOf(s.expert);
  // Every agent's Job has the tools, with no bundle.
  expect((await toolsOf(s.context.db, job)).map((t) => t.name)).toEqual(expect.arrayContaining(["questions_list", "questions_get", "questions_answer"]));
  const item = { id: mine.id, askedBy: { agent: { id: s.asker.id, name: "Asker" }, jobId: asking.runId }, question: "Which plan?" };
  expect(await s.tool(job, "questions_list")).toMatchObject({ ok: true, output: [item] });
  expect(await s.tool(job, "questions_get", { questionId: mine.id })).toMatchObject({ ok: true, output: item });
  for (const q of [others, persons, { id: "q_nothing" }]) {
    expect(await s.tool(job, "questions_get", { questionId: q.id })).toEqual(NOT_FOUND);
    expect(await s.tool(job, "questions_answer", { questionId: q.id, text: "Plan A." })).toEqual(NOT_FOUND);
  }

  expect(await s.tool(job, "questions_answer", { questionId: mine.id, text: "Plan B." })).toEqual({ ok: true, output: { answered: mine.id } });
  expect(await s.questionOf(mine.id)).toMatchObject({
    status: "answered",
    answer: { kind: "consult", outcome: "answered", text: "Plan B." },
    answeredBy: { type: "agent", agentId: s.expert.id, runId: job.runId, name: "Expert" },
  });
  await vi.waitFor(async () => expect(await s.answersTo(asking.runId)).toEqual([{ kind: "consult", outcome: "answered", text: "Plan B." }]));
  // The Job started for it is stopped: its answer is given.
  await vi.waitFor(async () => expect((await s.runOf(consultedJob)).status).not.toMatch(/running|waiting/));
  // Audited as the answering Job's end of the consult.
  const ended = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.resourceId, mine.id), eq(audit.action, "consult.ended")));
  expect(ended).toEqual([expect.objectContaining({ actor: { type: "job", runId: job.runId }, details: expect.objectContaining({ outcome: "answered" }) })]);
  for (const q of [others, persons]) expect((await s.questionOf(q.id)).status).toBe("pending");
  // Answered, it is gone; answering again is told so.
  expect(await s.tool(job, "questions_list")).toEqual({ ok: true, output: [] });
  expect(await s.tool(job, "questions_answer", { questionId: mine.id, text: "Plan C." })).toEqual(NOT_FOUND);
});

test("a colleague's Job of the same agent reads the workspace's Jobs, but neither finds nor answers in its inbox what another person's ask", async () => {
  const s = await setup();
  await s.set(s.expert.id, { bundles: ["configure"] });
  await s.set(s.asker.id, { bundles: ["configure"] });
  const asking = await s.jobOf(s.asker);
  const item = await s.consult(asking.runId, s.expert.id);
  await s.consulted(item.id);
  const bob = await personContext(s.context, "bob", "member");
  const bobs = await s.jobOf(s.expert, bob);
  expect(await s.tool(bobs, "jobs_get", { id: asking.runId })).toMatchObject({ ok: true });
  expect(await s.tool(bobs, "questions_list")).toMatchObject({ ok: true, output: [] });
  expect(await s.tool(bobs, "questions_get", { questionId: item.id })).toEqual(NOT_FOUND);
  expect(await s.tool(bobs, "questions_answer", { questionId: item.id, text: "Plan B." })).toEqual(NOT_FOUND);
  expect(await s.questionOf(item.id)).toMatchObject({ status: "pending" });
  // Its own person's Job does.
  expect(await s.tool(await s.jobOf(s.expert), "questions_answer", { questionId: item.id, text: "Plan B." })).toMatchObject({ ok: true });
});

test("an agent's inbox gives a Job a consult asked from a person's conversation only when that one is theirs with the same agent", async () => {
  const s = await setup();
  const [bob, max] = await Promise.all([personContext(s.context, "user_bob", "member"), personContext(s.context, "user_max", "manager")]);
  // A conversation of its own: the pointer is what makes one.
  const conversation = async (job: JobIdentity) => {
    await s.context.db.update(runs).set({ conversationId: job.runId }).where(eq(runs.id, job.runId));
    return job;
  };
  const asking = await conversation(await s.jobOf(s.asker));
  const q = await s.consult(asking.runId, s.expert.id);
  expect((await s.runOf(await s.consulted(q.id))).conversationId).toBe(asking.runId);
  // The same person's Job in their conversation with Expert and in none, a colleague's and a manager's in theirs.
  const inside = await conversation(await s.jobOf(s.expert));
  const others = [inside, await s.jobOf(s.expert), await conversation(await s.jobOf(s.expert, bob)), await conversation(await s.jobOf(s.expert, max))];
  for (const job of others) {
    expect(await s.tool(job, "questions_list")).toEqual({ ok: true, output: [] });
    expect(await s.tool(job, "questions_answer", { questionId: q.id, text: "Plan B." })).toEqual(NOT_FOUND);
  }
  expect((await s.questionOf(q.id)).status).toBe("pending");
  // Asked from their conversation with Expert itself.
  await s.context.db.update(runs).set({ agentId: s.expert.id }).where(eq(runs.id, asking.runId));
  expect(await s.tool(inside, "questions_list")).toMatchObject({ ok: true, output: [{ id: q.id }] });
});

test("an item answered by a running Job stops the Job started for it, raced against that Job finishing", async () => {
  const s = await setup();
  const asking = await s.jobOf(s.asker);
  const q = await s.consult(asking.runId, s.expert.id);
  const consultedJob = await s.consulted(q.id);
  const job = await s.jobOf(s.expert);
  const [byTool] = await Promise.all([
    s.tool(job, "questions_answer", { questionId: q.id, text: "From the tool." }),
    s.emit(consultedJob, { type: "result", text: "From its own Job." }),
  ]);
  const row = await s.questionOf(q.id);
  expect(row.status).toBe("answered");
  const toolWon = (byTool as { ok: boolean }).ok;
  if (!toolWon) expect(byTool).toEqual(CLOSED);
  expect(row.answer).toEqual({ kind: "consult", outcome: "answered", text: toolWon ? "From the tool." : "From its own Job." });
  expect(row.answeredBy).toMatchObject({ runId: toolWon ? job.runId : consultedJob });
  // The asker gets one answer.
  await vi.waitFor(async () => expect(await s.answersTo(asking.runId)).toHaveLength(1));
  await new Promise((r) => setTimeout(r, 50));
  expect(await s.answersTo(asking.runId)).toHaveLength(1);
  await vi.waitFor(async () => expect((await s.runOf(consultedJob)).status).not.toMatch(/running|waiting/));
});

test("the Job started for an item doesn't see it in its own inbox: its end is its answer", async () => {
  const s = await setup();
  const asking = await s.jobOf(s.asker);
  const q = await s.consult(asking.runId, s.expert.id);
  const consultedJob = { runId: await s.consulted(q.id), ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.expert.id };
  expect(await s.tool(consultedJob, "questions_list")).toEqual({ ok: true, output: [] });
  expect(await s.tool(consultedJob, "questions_answer", { questionId: q.id, text: "Me." })).toEqual(NOT_FOUND);
});

test("an item held at a checkpoint is invisible", async () => {
  const s = await setup();
  const asking = await s.jobOf(s.asker);
  const job = await s.jobOf(s.expert);
  const [root] = await s.context.db
    .select()
    .from(roots)
    .where(eq(roots.id, (await s.runOf(asking.runId)).rootId!));
  await s.context.db.transaction((tx) => pause(tx, root!, asking.runId));
  const q = await s.consult(asking.runId, s.expert.id);
  // Not addressed until its root goes on and it opens: consent and rights are checked again then.
  expect(await s.questionOf(q.id)).toMatchObject({ status: "pending", consultRunId: null, addresseeAgentId: null });
  // One addressed already (by an older engine) stays hidden while its root is paused.
  await s.context.db.update(questions).set({ addresseeAgentId: s.expert.id }).where(eq(questions.id, q.id));
  expect(await s.tool(job, "questions_list")).toEqual({ ok: true, output: [] });
  expect(await s.tool(job, "questions_get", { questionId: q.id })).toEqual(NOT_FOUND);
  expect(await s.tool(job, "questions_answer", { questionId: q.id, text: "Early." })).toEqual(NOT_FOUND);
  expect((await s.questionOf(q.id)).status).toBe("pending");
});

test("a Job on the other side of configure can't see an item; two Jobs of one agent started before and after its configure change see only the items on their own side", async () => {
  const s = await setup();
  const before = await s.jobOf(s.expert);
  const asking = await s.jobOf(s.asker);
  const q = await s.consult(asking.runId, s.expert.id);
  // Set under the procedure, which would end the consult: the Jobs' snapshots decide, not the agent's settings.
  await s.set(s.expert.id, { bundles: ["configure"] });
  const after = await s.jobOf(s.expert);
  expect(await s.tool(before, "questions_list")).toMatchObject({ ok: true, output: [{ id: q.id }] });
  expect(await s.tool(after, "questions_list")).toEqual({ ok: true, output: [] });
  expect(await s.tool(after, "questions_answer", { questionId: q.id, text: "Plan B." })).toEqual(NOT_FOUND);
  // An asker on the configure side, in turn, is seen only by the Job on its side.
  await s.set(s.asker.id, { bundles: ["configure"] });
  const configuring = await s.jobOf(s.asker);
  const q2 = await s.consult(configuring.runId, s.expert.id);
  expect(await s.tool(before, "questions_get", { questionId: q2.id })).toEqual(NOT_FOUND);
  expect(await s.tool(after, "questions_list")).toMatchObject({ ok: true, output: [{ id: q2.id }] });
});

test("an agent's Job cannot discover or answer an item asked in a sibling workspace", async () => {
  const s = await setup();
  const asking = await s.jobOf(s.asker);
  const q = await s.consult(asking.runId, s.expert.id);
  const job = await s.jobOf(s.expert);
  const [workspace] = await s.context.db.select().from(workspaces);
  // Inconsistent on purpose: a database whose keys don't carry the workspace lets the asking run leave
  // its consult behind, and only the inbox's workspace check hides it then.
  await s.context.db.insert(workspaces).values({ id: "sibling", organizationId: workspace!.organizationId });
  await s.context.db.update(runs).set({ workspaceId: "sibling" }).where(eq(runs.id, asking.runId));
  expect(await s.tool(job, "questions_list")).toEqual({ ok: true, output: [] });
  expect(await s.tool(job, "questions_get", { questionId: q.id })).toEqual(NOT_FOUND);
  expect(await s.tool(job, "questions_answer", { questionId: q.id, text: "Plan B." })).toEqual(NOT_FOUND);
  expect((await s.questionOf(q.id)).status).toBe("pending");
});

test("an agent's Job that is over reads nothing", async () => {
  const s = await setup();
  const asking = await s.jobOf(s.asker);
  await s.consult(asking.runId, s.expert.id);
  const job = await s.jobOf(s.expert);
  await s.engine.stopRun(job.runId);
  expect(await s.tool(job, "questions_list")).toEqual({ ok: false, error: "This Job is over" });
});

test("an agent's answer in words says which agent gave it", () => {
  const by = { type: "agent" as const, agentId: "agent_1", runId: "run_1", name: "Answerer" };
  // An agent's answer is its words: in a data block.
  expect(untagged(answerText({ payload: choice, answer: yes, answeredBy: by }))).toBe(
    untagged(`Answered by the agent Answerer:\n\n${asData(`“${SECRET}”: Yes, sign it`)}`),
  );
  expect(answerText({ payload: choice, answer: yes, answeredBy: { type: "user", userId: "u" } })).toBe(`The owner answered: “${SECRET}”: Yes, sign it.`);
  // As a CLI session gets it, with the answer itself: each question's answer names the agent.
  expect(attributed({ kind: "choice", answers: { [SECRET]: "No", Which: ["A", "B"] } }, "Answerer")).toEqual({
    kind: "choice",
    answers: { [SECRET]: "No (Answered by the agent Answerer, not by the owner)", Which: ["A", "B (Answered by the agent Answerer, not by the owner)"] },
  });
});

test("a CLI session's runner gets an agent's answer with who gave it, a person's as given", async () => {
  const s = await setup();
  const session = (await s.stepOf((await s.jobOf(s.clerk)).runId)).sessionId!;
  const sent: ServerToRunner[] = [];
  const cli = new CliHarnessAdapter(s.context.db, recordingHub(sent));
  // Its session's start numbered first: answers follow it.
  await s.context.db.update(stepRuns).set({ startInput: 1, inputsNumbered: 1 }).where(eq(stepRuns.sessionId, session));
  const asked = async (runnerQuestionId: string) => {
    const [step] = await s.context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, session));
    const id = `q_${runnerQuestionId}`;
    await s.context.db.insert(questions).values({
      id,
      runId: step!.runId,
      stepRunId: step!.id,
      sessionId: session,
      runnerQuestionId,
      placement: "notifications",
      kind: "question",
      status: "answered",
      payload: choice,
      answer: yes,
    });
    return { table: "questions" as const, id, orphaned: false };
  };
  const by = { type: "agent" as const, agentId: s.expert.id, runId: "run_1", name: "Answerer" };
  await cli.answer(session, "rq_1", yes, by, await asked("rq_1"));
  await cli.answer(session, "rq_2", yes, undefined, await asked("rq_2"));
  expect(sent).toEqual([
    { type: "session.answer", sessionId: session, n: 2, questionId: "rq_1", answer: attributed(yes, "Answerer") },
    { type: "session.answer", sessionId: session, n: 3, questionId: "rq_2", answer: yes },
  ]);
});

test("a run shows a pending proposal Approval with its items, in its snapshot and its stream; retaining them once answered", async () => {
  const s = await setup();
  const builder = await s.agent("Builder", ["configure"], "all");
  const job = await s.jobOf(builder);
  const input = {
    id: s.clerk.id,
    name: "Clerk",
    harnessId: (await s.context.db.select().from(agents).where(eq(agents.id, s.clerk.id)))[0]!.harnessId,
    systemPrompt: "",
    skillPackageIds: [],
    toolIds: [],
    bundles: ["data", "configure"],
    dataTables: [s.clients.id],
  };
  const made = await s.tool(job, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [{ tool: "agents_update", input }] });
  const proposal = (made as { output: { proposalId: string } }).output.proposalId;
  const abort = new AbortController();
  onTestFinished(() => abort.abort());
  const stream = await call(router.runs.stream, { runId: job.runId }, { context: s.context, signal: abort.signal });
  expect((await stream.next()).value).toMatchObject({ type: "snapshot" });
  const approval = await s.ask(job.runId, {
    kind: "permission",
    toolName: "request_approval",
    input: { message: "Let Clerk configure", proposal },
    canAlwaysAllow: false,
  });
  const shown = {
    id: proposal,
    status: "asked",
    items: [{ tool: "agents_update", input, used: false }],
    names: { [s.clerk.id]: { kind: "agent", name: "Clerk" } },
  };
  let event = (await stream.next()).value as { type: string; question?: unknown };
  while (event.type !== "question") event = (await stream.next()).value as typeof event;
  expect(event.question).toMatchObject({ id: approval.id, proposalId: proposal, proposal: shown });
  expect((await call(router.runs.get, { runId: job.runId }, { context: s.context })).questions).toMatchObject([{ id: approval.id, proposal: shown }]);
  await call(
    router.questions.answer,
    { questionId: approval.id, answer: { kind: "permission", decision: "deny", message: "Only Clients, not Notes" } },
    { context: s.context },
  );
  const answered = { id: approval.id, status: "answered", proposal: { ...shown, status: "declined" } };
  expect((await call(router.runs.get, { runId: job.runId }, { context: s.context })).questions).toMatchObject([answered]);
  event = (await stream.next()).value as typeof event;
  while (event.type !== "question") event = (await stream.next()).value as typeof event;
  expect(event.question).toMatchObject(answered);
});

test("a proposal declined with words in the chat: the agent is told them, the items stay refused, and a click after it is told it is answered", async () => {
  const s = await setup();
  const builder = await s.agent("Builder", ["configure"], "all");
  const job = await s.jobOf(builder);
  const input = {
    id: s.clerk.id,
    name: "Clerk",
    harnessId: (await s.context.db.select().from(agents).where(eq(agents.id, s.clerk.id)))[0]!.harnessId,
    systemPrompt: "",
    skillPackageIds: [],
    toolIds: [],
    bundles: ["data", "configure"],
    dataTables: [s.clients.id],
  };
  const made = await s.tool(job, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [{ tool: "agents_update", input }] });
  const proposal = (made as { output: { proposalId: string } }).output.proposalId;
  const approval = await s.ask(job.runId, {
    kind: "permission",
    toolName: "request_approval",
    input: { message: "Let Clerk configure", proposal },
    canAlwaysAllow: false,
  });
  const typed: Answer = { kind: "permission", decision: "deny", message: "Approve this, and give it Notes too" };
  const allow: Answer = { kind: "permission", decision: "allow" };
  const [words, click] = await Promise.allSettled([
    call(router.questions.answer, { questionId: approval.id, answer: typed }, { context: s.context }),
    call(router.questions.answer, { questionId: approval.id, answer: allow }, { context: s.context }),
  ]);
  // Whichever came first is the answer; the other is told the item was answered.
  const wordsWon = words.status === "fulfilled";
  expect([words.status, click.status].sort()).toEqual(["fulfilled", "rejected"]);
  expect((wordsWon ? click : words) as PromiseRejectedResult).toMatchObject({ reason: { code: "CONFLICT" } });
  const session = (await s.stepOf(job.runId)).sessionId!;
  await vi.waitFor(() =>
    expect(s.adapter.answers.filter(([sessionId]) => sessionId === session).map(([, , answer]) => answer)).toEqual([wordsWon ? typed : allow]),
  );
  if (!wordsWon) return;
  // Words never approve, whatever they say.
  expect(await s.tool(job, "agents_update", input)).toMatchObject({ ok: false, error: expect.stringMatching(/needs the owner's approval/) });
  await expect(call(router.questions.answer, { questionId: approval.id, answer: allow }, { context: s.context })).rejects.toMatchObject({ code: "CONFLICT" });
});

test("a question that waits carries the consults its Job works on, any depth up; a Job's own, none", async () => {
  const s = await setup();
  await s.set(s.expert.id, { consultMode: "whitelist" });
  await s.context.db.insert(agentConsults).values({ agentId: s.expert.id, consultedId: s.other.id });
  const asking = await s.jobOf(s.asker);
  const first = await s.consult(asking.runId, s.expert.id);
  const expertRun = await s.consulted(first.id);
  const second = await s.consult(expertRun, s.other.id);
  const own = await s.ask(asking.runId);
  const below = await s.ask(expertRun);
  const deepest = await s.ask(await s.consulted(second.id));
  const items = await call(router.questions.list, { status: "pending" }, { context: s.context });
  expect(new Map(items.map((i) => [i.id, i.consults]))).toEqual(
    new Map([
      [own.id, []],
      [below.id, [first.id]],
      [deepest.id, [second.id, first.id]],
    ]),
  );
  // Asked by a Job its reader can't open (another person's Stem's, on a schedule): that consult's id isn't given.
  const pat = await personContext(s.context, "pat", "member");
  const stem = await stemOf(pat, s.expert.harnessId);
  await s.context.db.update(runs).set({ ownerId: pat.ownerId, agentId: stem.agentId }).where(eq(runs.id, asking.runId));
  const given = new Map((await call(router.questions.list, { status: "pending" }, { context: s.context })).map((i) => [i.id, i.consults]));
  expect([given.get(below.id), given.get(deepest.id)]).toEqual([[], [second.id]]);
});

test("a person reads an agent's inbox: its consults, read-only, with the Job answering each; an agent that isn't there is not found", async () => {
  const s = await setup();
  const asking = await s.jobOf(s.asker);
  const q = await s.consult(asking.runId, s.expert.id);
  const consultedJob = await s.consulted(q.id);
  await s.ask((await s.jobOf(s.asker)).runId);
  const list = (agentId?: string) => call(router.questions.list, { status: "all", ...(agentId ? { agentId } : {}) }, { context: s.context });
  expect(await list(s.expert.id)).toEqual([
    expect.objectContaining({ id: q.id, kind: "consult", status: "pending", consultRunId: consultedJob, agent: expect.objectContaining({ id: s.asker.id }) }),
  ]);
  expect(await list(s.other.id)).toEqual([]);
  // A person's own inbox still holds no consult.
  expect((await list()).map((i) => i.kind)).toEqual(["question"]);
  await s.emit(consultedJob, { type: "result", text: "Plan B." });
  await vi.waitFor(async () =>
    expect(await list(s.expert.id)).toEqual([
      expect.objectContaining({ id: q.id, status: "answered", answeredBy: expect.objectContaining({ type: "agent", runId: consultedJob }) }),
    ]),
  );
  await expect(list("agent_nothing")).rejects.toMatchObject({ code: "NOT_FOUND" });
});
