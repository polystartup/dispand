import { call } from "@orpc/server";
import { type Answer, type HarnessEvent, SESSION_NOT_RUNNING, consultAnswer } from "@dispand/runner-protocol";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  agentConsults,
  audit,
  agents,
  eventFires,
  events,
  questions,
  roots,
  runLimits,
  runs,
  stepRuns,
  user,
  workspaceMembers,
  workspaceSettings,
} from "../db/schema.ts";
import { takeApproval } from "../platform/approvals.ts";
import { message, rendered, storedSentence } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { forced, settled, waitingSessions } from "../db/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { runnerWithClis, asCli, ownerContext, personContext, inDataBlock, untagged } from "../runners/test-support.ts";
import { INTERACTION, JOB } from "../triggers/model.ts";
import { CONSULTED_STOPPED, CONSULTED_STOPPED_AT_CHECKPOINT, IN_CHAIN, MANAGERS_ONLY, NOT_LISTED } from "./consults.ts";
import { markManagersOnly } from "./managers-mark.ts";
import { Engine } from "./engine.ts";
import { answerText } from "./answers.ts";
import { runBound } from "./views.ts";
import { EngineError, STOPPED } from "./errors.ts";
import { FakeAdapter } from "./test-support.ts";
import { JOB_STEP } from "./job-def.ts";
import { CHECKPOINT, newRoot, pause, ROOT_STOPPED } from "./roots.ts";
import { Scheduler } from "./scheduler.ts";
import { callPlatformTool } from "../platform/call.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";

/** Three agents on one runner harness: Asker may consult Expert, Expert may consult Asker and Third. */
async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = (name: string, description = "") => call(router.agents.create, { name, description, harnessId: harness.id, systemPrompt: "" }, { context });
  const third = await agent("Third");
  const asker = await agent("Asker");
  const expert = await agent("Expert", "Knows the answers");
  /** What a person sets on the agent's page (the procedure is tested in `agents/consults.test.ts`): whitelist mode, these agents. */
  const list = async (agentId: string, entries: string[]) => {
    await context.db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, agentId));
    await context.db.delete(agentConsults).where(eq(agentConsults.agentId, agentId));
    if (entries.length) await context.db.insert(agentConsults).values(entries.map((id) => ({ agentId, consultedId: id })));
  };
  const set = (agentId: string, values: Partial<typeof agents.$inferInsert>) => context.db.update(agents).set(values).where(eq(agents.id, agentId));
  await list(asker.id, [expert.id]);
  await list(expert.id, [asker.id, third.id]);
  const trigger = await call(
    router.triggers.create,
    { agentId: asker.id, name: "Go", instructions: "Find out.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const adapter = new FakeAdapter();
  let engine = new Engine(context.db, adapter);
  onTestFinished(() => engine.stop());
  let seq = 0;
  /** An event of the session, from the runner it runs on. */
  const emit = async (sessionId: string, event: HarnessEvent) => {
    const [step] = await context.db.select({ runnerId: stepRuns.runnerId }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
    await engine.onHarnessEvent(sessionId, event, { runnerId: step!.runnerId!, seq: ++seq });
  };
  const stepOf = async (runId: string) =>
    (
      await context.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)))
    )[0]!;
  /** The run's session once it was started. */
  const sessionOf = (runId: string) =>
    vi.waitFor(async () => {
      const step = await stepOf(runId);
      if (!step.sessionId || !adapter.starts.some((s) => s.start.sessionId === step.sessionId)) throw new Error("not started");
      return step.sessionId;
    });
  const start = async () => {
    const runId = await engine.startJob(trigger.id, context.ownerId);
    return { runId, sessionId: await sessionOf(runId) };
  };
  let asked = 0;
  /** The session asks to consult `agentId`; returns the consult row. */
  const consult = async (sessionId: string, agentId: string, question = "What is the answer?") => {
    const questionId = `rq${++asked}`;
    await emit(sessionId, { type: "question", questionId, payload: { kind: "consult", agentId, question } });
    const [row] = await context.db.select().from(questions).where(eq(questions.runnerQuestionId, questionId));
    return row!;
  };
  /** The consulted run of a consult row, once made. */
  const consulted = (questionId: string) =>
    vi.waitFor(async () => {
      const [row] = await context.db.select().from(questions).where(eq(questions.id, questionId));
      if (!row?.consultRunId) throw new Error("no consulted run yet");
      return row.consultRunId;
    });
  const question = async (id: string) => (await context.db.select().from(questions).where(eq(questions.id, id)))[0]!;
  const run = async (id: string) => (await context.db.select().from(runs).where(eq(runs.id, id)))[0]!;
  /** What the session was answered, once it was. */
  const answered = (sessionId: string) =>
    vi.waitFor(() => {
      const got = adapter.answers.filter(([s]) => s === sessionId);
      if (got.length === 0) throw new Error("not answered yet");
      return got.map(([, , a]) => a);
    });
  /** A new engine on the same database: a restart. */
  const restart = async () => {
    await engine.stop();
    engine = new Engine(context.db, adapter);
    await engine.recover();
    return engine;
  };
  /** A person's change on the agent's page, through the procedure: what it takes back ends the consults in flight on it. */
  const edit = async (
    agentId: string,
    patch: { consults?: { agentId: string }[]; consultMode?: "disabled" | "auto" | "whitelist"; bundles?: ("data" | "configure")[]; description?: string },
  ) => {
    const [row] = await context.db.select().from(agents).where(eq(agents.id, agentId));
    await call(
      router.agents.update,
      { id: agentId, name: row!.name, harnessId: row!.harnessId, systemPrompt: row!.systemPrompt, ...patch },
      { context: { ...context, engine } },
    );
  };
  /** A consult's Audit rows, oldest first. */
  const consultRows = (id: string) => context.db.select().from(audit).where(eq(audit.resourceId, id)).orderBy(asc(audit.at), asc(audit.id));
  return {
    context,
    runnerId,
    harness,
    third,
    asker,
    expert,
    list,
    set,
    trigger,
    adapter,
    engine: () => engine,
    emit,
    start,
    consult,
    consulted,
    question,
    run,
    answered,
    stepOf,
    sessionOf,
    restart,
    edit,
    consultRows,
  };
}

test("a Job consults an agent: a Job of that agent answers, and the asker goes on with its answer", async () => {
  const s = await setup();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id, "Which plan?");
  expect(q).toMatchObject({ kind: "consult", status: "pending" });
  // The asker waits, holding no slot.
  expect(await s.stepOf(asker.runId)).toMatchObject({ status: "waiting", working: false });
  const consultedId = await s.consulted(q.id);
  const job = await s.run(consultedId);
  // A Job of the consulted agent, with no trigger: its firing is the consult, its cause the asker, in the asker's root.
  expect(job).toMatchObject({
    source: "agent",
    agentId: s.expert.id,
    triggerId: null,
    rootId: (await s.run(asker.runId)).rootId,
    trigger: { type: "consult", questionId: q.id },
  });
  expect(job.cause).toMatchObject({ kind: "consult", questionId: q.id, jobId: asker.runId, depth: 1 });
  // Its prompt holds the question and the asking agent, and nothing of the asker's work.
  const sessionId = await s.sessionOf(consultedId);
  const prompt = s.adapter.starts.find((x) => x.start.sessionId === sessionId)!.start.prompt;
  // The question and the asking agent's name are another agent's words: in data blocks.
  expect(prompt).toMatch(inDataBlock("Which plan?"));
  expect(prompt).toContain("An agent consults you.");
  expect(prompt).not.toContain(asker.runId);
  expect(prompt).toMatch(inDataBlock("Asker"));
  expect(prompt).not.toContain("Find out.");
  await s.emit(sessionId, { type: "result", text: "Plan B." });
  expect(await s.answered(asker.sessionId)).toEqual([{ kind: "consult", outcome: "answered", text: "Plan B." }]);
  // Recorded as the consulted agent's answer, by its Job; said so in words.
  const done = await s.question(q.id);
  expect(done).toMatchObject({ status: "answered", answeredBy: { type: "agent", agentId: s.expert.id, runId: consultedId, name: "Expert" } });
  expect(untagged(answerText(runBound(done)))).toBe(untagged(consultAnswer("Expert", "Plan B.")));
  expect(await s.stepOf(asker.runId)).toMatchObject({ status: "running" });
  // Audited on the asking Job: asked by it, ended by the consulted Job, never the question or the answer.
  const rows = await s.consultRows(q.id);
  expect(rows).toEqual([
    expect.objectContaining({
      action: "consult.asked",
      actor: { type: "job", runId: asker.runId },
      actorAgentId: s.asker.id,
      jobId: asker.runId,
      details: { agentId: s.expert.id },
    }),
    expect.objectContaining({
      action: "consult.ended",
      result: "ok",
      actor: { type: "job", runId: consultedId },
      actorAgentId: s.expert.id,
      jobId: asker.runId,
      details: { agentId: s.expert.id, consultedJobId: consultedId, outcome: "answered" },
    }),
  ]);
  expect(JSON.stringify(rows)).not.toMatch(/Which plan|Plan B/);
});

test("a consult waiting on a consulted Job's escalation is answered once the escalation settles", async () => {
  const s = await setup();
  await s.set(s.expert.id, { escalateMode: "auto" });
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id, "Which plan?");
  const consultedId = await s.consulted(q.id);
  const sessionId = await s.sessionOf(consultedId);
  // The consulted Job asks a person: no person started it, so it escalates to its agent's creator.
  await s.emit(sessionId, {
    type: "question",
    questionId: "rq_person",
    payload: { kind: "choice", questions: [{ question: "Which region?", header: "Region", options: [{ label: "EU" }], multiSelect: false }] },
  });
  const [escalation] = await s.context.db.select().from(questions).where(eq(questions.runnerQuestionId, "rq_person"));
  expect(escalation).toMatchObject({ status: "pending", addresseeId: s.context.ownerId, route: { hop: 2 } });
  // Meanwhile the consult waits, and so does its asker.
  expect(await s.question(q.id)).toMatchObject({ status: "pending" });
  expect(await s.stepOf(asker.runId)).toMatchObject({ status: "waiting" });
  expect(s.adapter.answers.filter(([id]) => id === asker.sessionId)).toEqual([]);
  // The person it reached answers: the consulted Job goes on, and its result answers the consult.
  await call(
    router.questions.answer,
    { questionId: escalation!.id, answer: { kind: "choice", answers: { "Which region?": "EU" } } },
    { context: { ...s.context, engine: s.engine() } },
  );
  expect(await s.answered(sessionId)).toEqual([{ kind: "choice", answers: { "Which region?": "EU" } }]);
  await s.emit(sessionId, { type: "result", text: "Plan B, in the EU." });
  expect(await s.answered(asker.sessionId)).toEqual([{ kind: "consult", outcome: "answered", text: "Plan B, in the EU." }]);
  expect(await s.question(q.id)).toMatchObject({ status: "answered", answeredBy: { type: "agent", agentId: s.expert.id, runId: consultedId } });
});

test("a Job consults an agent another member of the workspace made: a Job of that agent answers", async () => {
  const s = await setup();
  await s.context.db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  await s.context.db.update(agents).set({ ownerId: "user_bo" }).where(eq(agents.id, s.expert.id));
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id, "Which plan?");
  const job = await s.run(await s.consulted(q.id));
  expect(job).toMatchObject({ source: "agent", agentId: s.expert.id, trigger: { type: "consult", questionId: q.id } });
});

test("each refusal at the call answers the consult with its reason and makes no Job", async () => {
  const s = await setup();
  const refused = async (agentId: string) => {
    const asker = await s.start();
    const q = await s.consult(asker.sessionId, agentId);
    const [answer] = await s.answered(asker.sessionId);
    expect((await s.question(q.id)).consultRunId).toBeNull();
    await s.engine().stopRun(asker.runId);
    return (answer as Extract<Answer, { kind: "consult" }>).text;
  };
  // Not on the list.
  expect(await refused(s.third.id)).toBe(NOT_LISTED);
  const [notListed] = await s.context.db.select().from(questions).where(eq(questions.kind, "consult"));
  expect((await s.consultRows(notListed!.id)).map((r) => [r.action, r.details])).toEqual([
    ["consult.asked", { agentId: s.third.id }],
    ["consult.ended", { agentId: s.third.id, outcome: "refused" }],
  ]);
  expect((await s.consultRows(notListed!.id)).map((r) => r.result)).toEqual(["ok", "refused"]);
  // An agent id the asking agent made up is no agent's: the rows don't carry it.
  expect(await refused("sentinel id, made up!")).toBe(NOT_LISTED);
  const [madeUp] = await s.context.db
    .select()
    .from(questions)
    .where(eq(questions.payload, { kind: "consult", agentId: "sentinel id, made up!", question: "What is the answer?" }));
  const madeUpRows = await s.consultRows(madeUp!.id);
  expect(madeUpRows.map((r) => [r.action, r.details])).toEqual([
    ["consult.asked", {}],
    ["consult.ended", { outcome: "refused" }],
  ]);
  expect(JSON.stringify(madeUpRows)).not.toContain("sentinel");
  // Itself.
  expect(await refused(s.asker.id)).toBe(NOT_LISTED);
  // Taken off the agent since its Job started: the snapshot isn't enough.
  await s.list(s.asker.id, [s.expert.id]);
  const asker = await s.start();
  await s.list(s.asker.id, []);
  await s.consult(asker.sessionId, s.expert.id);
  expect(await s.answered(asker.sessionId)).toEqual([{ kind: "consult", outcome: "failed", text: NOT_LISTED }]);
  // The other has `configure` since the Job started: the pair no longer passes. (A Job started after it isn't offered the agent.)
  await s.list(s.asker.id, [s.expert.id]);
  const across = await s.start();
  await s.set(s.expert.id, { bundles: ["configure"] });
  await s.consult(across.sessionId, s.expert.id);
  expect((await s.answered(across.sessionId))[0]).toMatchObject({ outcome: "failed", text: expect.stringContaining("can't consult one that does") });
  await s.engine().stopRun(across.runId);
  // A root stopped meanwhile.
  await s.set(s.expert.id, { bundles: [] });
  const late = await s.start();
  await s.context.db
    .update(roots)
    .set({ state: "stopped" })
    .where(eq(roots.id, (await s.run(late.runId)).rootId!));
  // (Nothing of a stopped root works again: the answer is recorded, never sent.)
  const stopped = await s.consult(late.sessionId, s.expert.id);
  expect((await s.question(stopped.id)).answer).toEqual({ kind: "consult", outcome: "failed", text: storedSentence(ROOT_STOPPED) });
  // No Job was ever made of the agents consulted.
  expect(await s.context.db.select().from(runs).where(eq(runs.agentId, s.expert.id))).toEqual([]);
});

test("a Job stays on the side of `configure` its snapshot took: agents crossing it after the Job started don't let it consult", async () => {
  const s = await setup();
  // Started with neither agent configuring; both take `configure` afterwards, one save each (nothing is in flight to end).
  const before = await s.start();
  await s.edit(s.asker.id, { bundles: ["configure"] });
  await s.edit(s.expert.id, { bundles: ["configure"] });
  const q = await s.consult(before.sessionId, s.expert.id);
  expect((await s.question(q.id)).consultRunId).toBeNull();
  expect(await s.answered(before.sessionId)).toEqual([{ kind: "consult", outcome: "failed", text: NOT_LISTED }]);
  await s.engine().stopRun(before.runId);
  // And back: a Job started with `configure`, on a runner that takes no steered start, doesn't consult once both agents dropped it.
  const configuring = await s.start();
  await s.edit(s.asker.id, { bundles: [] });
  await s.edit(s.expert.id, { bundles: [] });
  const q2 = await s.consult(configuring.sessionId, s.expert.id);
  expect((await s.question(q2.id)).consultRunId).toBeNull();
  expect(await s.answered(configuring.sessionId)).toEqual([{ kind: "consult", outcome: "failed", text: NOT_LISTED }]);
});

test("an agent higher in the chain of consults can't be consulted: A asks B, B asks A is refused", async () => {
  const s = await setup();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const expertSession = await s.sessionOf(await s.consulted(q.id));
  await s.consult(expertSession, s.asker.id);
  expect(await s.answered(expertSession)).toEqual([{ kind: "consult", outcome: "failed", text: IN_CHAIN }]);
});

test("a consulted Job that fails or is stopped gives the asker that error", async () => {
  const s = await setup();
  const first = await s.start();
  const q1 = await s.consult(first.sessionId, s.expert.id);
  await s.emit(await s.sessionOf(await s.consulted(q1.id)), { type: "error", message: "the model is gone" });
  expect(await s.answered(first.sessionId)).toEqual([{ kind: "consult", outcome: "failed", text: "The consulted Job failed: the model is gone" }]);

  const second = await s.start();
  const q2 = await s.consult(second.sessionId, s.expert.id);
  await s.engine().stopRun(await s.consulted(q2.id));
  expect(await s.answered(second.sessionId)).toEqual([{ kind: "consult", outcome: "failed", text: CONSULTED_STOPPED }]);
});

test("stopping the asker stops its consulted Job and the one that one consults, and their sessions", async () => {
  const s = await setup();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const expertRun = await s.consulted(q.id);
  const expertSession = await s.sessionOf(expertRun);
  const q2 = await s.consult(expertSession, s.third.id);
  const thirdRun = await s.consulted(q2.id);
  const thirdSession = await s.sessionOf(thirdRun);
  await s.engine().stopRun(asker.runId);
  for (const id of [asker.runId, expertRun, thirdRun]) expect(await s.run(id)).toMatchObject({ status: "failed", error: STOPPED });
  expect((await s.question(q.id)).status).toBe("expired");
  expect((await s.question(q2.id)).status).toBe("expired");
  await vi.waitFor(() => expect(s.adapter.stops).toEqual(expect.arrayContaining([asker.sessionId, expertSession, thirdSession])));
  // Nothing of the chain answered anyone.
  expect(s.adapter.answers).toEqual([]);
});

test("a resumed session that asks again ends the consult of the session it replaced: its consulted Job stops", async () => {
  const s = await setup();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const expertRun = await s.consulted(q.id);
  // The runner lost the session: it resumes, and its consult is orphaned (its answer would go as words).
  await s.emit(asker.sessionId, SESSION_NOT_RUNNING);
  await s.engine().idle();
  expect((await s.question(q.id)).orphaned).toBe(true);
  // The resumed session asks again: the first consult ends, and its Job with it.
  const again = await s.consult(asker.sessionId, s.expert.id);
  await s.engine().idle();
  expect((await s.question(q.id)).status).toBe("expired");
  expect(await s.run(expertRun)).toMatchObject({ status: "failed", error: STOPPED });
  expect(await s.consulted(again.id)).not.toBe(expertRun);
});

test("a session lost while it waits on a consult gets the answer as words in its resume", async () => {
  const s = await setup();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const expertSession = await s.sessionOf(await s.consulted(q.id));
  await s.emit(asker.sessionId, SESSION_NOT_RUNNING);
  await vi.waitFor(async () => expect((await s.question(q.id)).orphaned).toBe(true));
  // Its resume is written by then: no other start follows the answer.
  await s.engine().idle();
  const resumes = s.adapter.starts.length;
  await s.emit(expertSession, { type: "result", text: "Plan C." });
  // Orphaned: it goes as a message, and says who answered.
  await vi.waitFor(() =>
    expect(s.adapter.sent.map(([id, text]) => [id, untagged(text)])).toContainEqual([asker.sessionId, untagged(consultAnswer("Expert", "Plan C."))]),
  );
  expect(s.adapter.starts.length).toBe(resumes);
});

test("a right taken back after the answer was recorded and before it reached the asker: the asker gets the reason", async () => {
  const s = await setup();
  // The asker's harness is full when the answer comes: it queues to get it.
  const other = await s.start();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const expertRun = await s.consulted(q.id);
  const expertSession = await s.sessionOf(expertRun);
  await s.engine().setLimit(s.harness.id, 1);
  await s.emit(expertSession, { type: "result", text: "Plan D." });
  await vi.waitFor(async () => expect((await s.question(q.id)).status).toBe("answered"));
  expect(await s.stepOf(asker.runId)).toMatchObject({ queuedAt: expect.any(Date) });
  // The entry is taken off the asker's agent, then the slot frees.
  await s.list(s.asker.id, []);
  await s.engine().stopRun(other.runId);
  expect(await s.answered(asker.sessionId)).toEqual([{ kind: "consult", outcome: "failed", text: NOT_LISTED }]);
  expect((await s.question(q.id)).answer).toEqual({ kind: "consult", outcome: "failed", text: NOT_LISTED });
  // Audited as its end, by its asker; ids and kinds only.
  expect((await s.consultRows(q.id)).at(-1)).toMatchObject({
    action: "consult.ended",
    result: "failed",
    actor: { type: "job", runId: asker.runId },
    details: { agentId: s.expert.id, consultedJobId: expertRun, outcome: "stopped" },
  });
});

test("a failure recorded before a right was taken back reaches the asker as the reason, not the consulted Job's error", async () => {
  const s = await setup();
  const other = await s.start();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const expertSession = await s.sessionOf(await s.consulted(q.id));
  await s.engine().setLimit(s.harness.id, 1);
  await s.emit(expertSession, { type: "error", message: "what the expert read" });
  await vi.waitFor(async () => expect((await s.question(q.id)).status).toBe("answered"));
  await s.list(s.asker.id, []);
  await s.engine().stopRun(other.runId);
  expect(await s.answered(asker.sessionId)).toEqual([{ kind: "consult", outcome: "failed", text: NOT_LISTED }]);
  // The failure ended it with its row: the reason replacing it writes none.
  expect((await s.consultRows(q.id)).map((r) => r.action)).toEqual(["consult.asked", "consult.ended"]);
});

test("a consult is no person's Inbox item: no list, count, answer, approval or interaction event reaches it, and only its agent's tools do", async () => {
  const s = await setup();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const context = s.context;
  expect(await call(router.questions.list, { status: "all" }, { context })).toEqual([]);
  expect(await call(router.questions.count, undefined, { context })).toEqual({ count: 0 });
  await expect(
    call(router.questions.answer, { questionId: q.id, answer: { kind: "consult", outcome: "answered", text: "Me" } } as never, { context }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(s.engine().answer(q.id, { kind: "consult", outcome: "answered", text: "Me" }, { type: "user", userId: context.ownerId })).rejects.toBeInstanceOf(
    EngineError,
  );
  // Another agent's Job can't reach it; a Job of the agent it asks can.
  const jobOf = async (agentId: string) => {
    const trigger = await call(
      router.triggers.create,
      { agentId, name: "Go", instructions: "Read.", config: { kind: "manual", placement: "button" } },
      { context },
    );
    return { runId: await s.engine().startJob(trigger.id, context.ownerId), ownerId: context.ownerId, workspaceId: context.workspaceId, agentId };
  };
  expect(await callPlatformTool({ ...context, engine: s.engine() }, await jobOf(s.third.id), "questions_get", { questionId: q.id })).toEqual({
    ok: false,
    error: "Not found",
  });
  expect(await callPlatformTool({ ...context, engine: s.engine() }, await jobOf(s.expert.id), "questions_get", { questionId: q.id })).toMatchObject({
    ok: true,
    output: { id: q.id },
  });
  // No server-side call takes it as an approval, even with the mark of a tool.
  const subject = { kind: "tool" as const, agentId: s.asker.id, toolId: "tool_x", action: "consult", target: "" };
  await context.db
    .update(questions)
    .set({ remember: { scopes: [], subject, mark: "m" } })
    .where(eq(questions.id, q.id));
  const job = { runId: asker.runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: s.asker.id };
  expect(await takeApproval(context.db, job, "consult", { agentId: s.expert.id }, { mark: "m" })).toBeNull();
  // Asked, answered or expired: no interaction event.
  await s.emit(await s.sessionOf(await s.consulted(q.id)), { type: "result", text: "Done." });
  await s.answered(asker.sessionId);
  const second = await s.consult(asker.sessionId, s.expert.id);
  await s.engine().stopRun(asker.runId);
  expect((await s.question(second.id)).status).toBe("expired");
  const interactions = await context.db.select().from(events).where(eq(events.tableId, INTERACTION));
  expect(interactions.filter((e) => e.rowId === q.id || e.rowId === second.id)).toEqual([]);
  // Still none listed, with every state.
  expect(await call(router.questions.list, { status: "all" }, { context })).toEqual([]);
});

test("two Jobs consult one agent whose harness runs one at a time: two Jobs of it, each answer to its own asker", async () => {
  const s = await setup();
  const { runnerId } = await runnerWithClis(s.context, "Other");
  const single = asCli(
    await call(router.harnesses.create, { name: "Single", runnerId, kind: "claude-code", permissionMode: "default" }, { context: s.context }),
  );
  await s.engine().setLimit(single.id, 1);
  await s.set(s.expert.id, { harnessId: single.id });
  const one = await s.start();
  const two = await s.start();
  const q1 = await s.consult(one.sessionId, s.expert.id, "First?");
  const q2 = await s.consult(two.sessionId, s.expert.id, "Second?");
  const r1 = await s.consulted(q1.id);
  const r2 = await s.consulted(q2.id);
  expect(r1).not.toBe(r2);
  // One works, the other is queued (whichever started first).
  const queued = await vi.waitFor(async () => {
    const steps = [await s.stepOf(r1), await s.stepOf(r2)];
    const waiting = steps.filter((x) => x.queuedAt);
    if (waiting.length !== 1) throw new Error("not one queued yet");
    return waiting[0]!.runId;
  });
  const [first, then] = queued === r2 ? [r1, r2] : [r2, r1];
  expect(await s.stepOf(then)).toMatchObject({ sessionId: null });
  await s.emit(await s.sessionOf(first), { type: "result", text: first === r1 ? "One." : "Two." });
  await s.emit(await s.sessionOf(then), { type: "result", text: then === r1 ? "One." : "Two." });
  expect(await s.answered(one.sessionId)).toEqual([{ kind: "consult", outcome: "answered", text: "One." }]);
  expect(await s.answered(two.sessionId)).toEqual([{ kind: "consult", outcome: "answered", text: "Two." }]);
});

test("restarts: a consult with no Job yet is opened, one whose Job ended is answered, once", async () => {
  const s = await setup();
  // Asked while its root was paused: pending with no Job; the root went on before the process could open it.
  const asker = await s.start();
  const rootId = (await s.run(asker.runId)).rootId!;
  await s.context.db.update(roots).set({ state: "paused" }).where(eq(roots.id, rootId));
  const q = await s.consult(asker.sessionId, s.expert.id);
  expect(await s.question(q.id)).toMatchObject({ status: "pending", consultRunId: null });
  await s.context.db.update(roots).set({ state: "going" }).where(eq(roots.id, rootId));
  await s.restart();
  const consultedId = await s.consulted(q.id);
  // The consulted Job ended, and the process stopped before the consult was answered.
  const sessionId = await s.sessionOf(consultedId);
  await s.emit(sessionId, { type: "result", text: "Plan E." });
  await s.answered(asker.sessionId);
  // Its delivery still marks the answer delivered after the adapter has it: that mark must land before the reset below, or it outlives it.
  await s.engine().idle();
  await s.context.db
    .update(questions)
    .set({ status: "pending", answer: null, answeredAt: null, answeredBy: null, deliveredAt: null })
    .where(eq(questions.id, q.id));
  s.adapter.answers = [];
  await s.restart();
  expect(await s.answered(asker.sessionId)).toEqual([{ kind: "consult", outcome: "answered", text: "Plan E." }]);
  await s.restart();
  // One consulted Job, one answer.
  expect(
    await s.context.db
      .select()
      .from(runs)
      .where(and(eq(runs.agentId, s.expert.id))),
  ).toHaveLength(1);
  expect(s.adapter.answers).toHaveLength(1);
  expect(await s.context.db.select().from(agentConsults)).toHaveLength(3);
});

test.each(["restart", "tick"] as const)(
  "a consult an older build held behind an Approval that is gone is refused at the next %s, and its Job goes on",
  async (by) => {
    const s = await setup();
    const asker = await s.start();
    const { rootId, snapshot } = await s.run(asker.runId);
    // Held as it was then: pending, with no Job and in no inbox.
    await s.context.db.update(roots).set({ state: "paused" }).where(eq(roots.id, rootId!));
    const q = await s.consult(asker.sessionId, s.expert.id);
    await s.context.db.update(roots).set({ state: "going" }).where(eq(roots.id, rootId!));
    // What migration 0182 leaves such a Job: nobody to consult.
    await s.context.db
      .update(runs)
      .set({ snapshot: { ...snapshot!, consults: [] } })
      .where(eq(runs.id, asker.runId));
    if (by === "restart") await s.restart();
    else await s.engine().redrain();
    expect(await s.answered(asker.sessionId)).toEqual([{ kind: "consult", outcome: "failed", text: NOT_LISTED }]);
    expect(await s.question(q.id)).toMatchObject({ status: "answered", consultRunId: null, addresseeAgentId: null });
    expect(await s.context.db.select().from(runs).where(eq(runs.agentId, s.expert.id))).toEqual([]);
    expect((await s.run(asker.runId)).status).toBe("running");
    // Asked again, it is refused at once.
    const again = await s.consult(asker.sessionId, s.expert.id);
    expect(await s.question(again.id)).toMatchObject({ status: "answered", consultRunId: null });
  },
);

test('a former "ask before use" entry consults without an Approval', async () => {
  const s = await setup();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  await s.consulted(q.id);
  expect(await s.context.db.select().from(questions).where(eq(questions.kind, "approval"))).toEqual([]);
});

test("a consult taken back stops the chain below it, each Job audited as consult-revoked", async () => {
  const s = await setup();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const expertRun = await s.consulted(q.id);
  const q2 = await s.consult(await s.sessionOf(expertRun), s.third.id);
  const thirdRun = await s.consulted(q2.id);
  await s.sessionOf(thirdRun);
  await s.edit(s.asker.id, { consults: [] });
  for (const id of [expertRun, thirdRun]) {
    const [failed] = await s.context.db
      .select()
      .from(audit)
      .where(and(eq(audit.jobId, id), eq(audit.action, "job.failed")));
    expect(failed).toMatchObject({ result: "failed", details: { reason: "consult-revoked" } });
  }
  // Each consult in the chain ended stopped, once, its consulted Job named.
  expect((await s.consultRows(q.id)).map((r) => r.action)).toEqual(["consult.asked", "consult.ended"]);
  expect((await s.consultRows(q.id)).at(-1)).toMatchObject({
    action: "consult.ended",
    result: "failed",
    details: { consultedJobId: expertRun, outcome: "stopped" },
  });
  expect((await s.consultRows(q2.id)).at(-1)).toMatchObject({
    action: "consult.ended",
    jobId: expertRun,
    details: { consultedJobId: thirdRun, outcome: "stopped" },
  });
  // The asker goes on: it was told why, not stopped.
  expect((await s.run(asker.runId)).status).not.toBe("failed");
});

test("each right taken back while a consult is in flight stops its consulted Job, and the asker gets why", async () => {
  const s = await setup();
  const inFlight = async () => {
    const asker = await s.start();
    const q = await s.consult(asker.sessionId, s.expert.id);
    const consultedId = await s.consulted(q.id);
    return { asker, consultedId, session: await s.sessionOf(consultedId) };
  };
  const ended = async ({ asker, consultedId, session }: Awaited<ReturnType<typeof inFlight>>) => {
    expect(await s.run(consultedId)).toMatchObject({ status: "failed", error: STOPPED });
    await vi.waitFor(() => expect(s.adapter.stops).toContain(session));
    const [answer] = await s.answered(asker.sessionId);
    await s.engine().stopRun(asker.runId);
    return (answer as Extract<Answer, { kind: "consult" }>).text;
  };
  // The entry removed.
  let c = await inFlight();
  await s.edit(s.asker.id, { consults: [] });
  expect(await ended(c)).toBe(NOT_LISTED);
  // A bundle change that puts the pair on two sides of `configure`.
  await s.edit(s.asker.id, { consults: [{ agentId: s.expert.id }] });
  c = await inFlight();
  await s.edit(s.expert.id, { bundles: ["configure"] });
  expect(await ended(c)).toContain("can't consult one that does");
});

test("deleting the consulted agent while its Job runs ends the consult once, and the asker gets why", async () => {
  const s = await setup();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const expertRun = await s.consulted(q.id);
  await s.sessionOf(expertRun);
  await call(router.agents.delete, { id: s.expert.id }, { context: { ...s.context, engine: s.engine() } });
  // The Job's stop ended the consult; the deletion's reason replaces its words and writes no second row.
  const notFound = { kind: "consult", outcome: "failed", text: message("agent.notFound").message };
  expect((await s.question(q.id)).answer).toEqual(notFound);
  expect(await s.answered(asker.sessionId)).toEqual([notFound]);
  expect((await s.consultRows(q.id)).map((r) => [r.action, r.actor, r.details])).toEqual([
    ["consult.asked", { type: "job", runId: asker.runId }, { agentId: s.expert.id }],
    ["consult.ended", { type: "job", runId: expertRun }, { agentId: s.expert.id, consultedJobId: expertRun, outcome: "stopped" }],
  ]);
});

test("a change that takes nothing back leaves consults in flight alone", async () => {
  const s = await setup();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const consultedId = await s.consulted(q.id);
  await s.edit(s.asker.id, { description: "Asks." });
  await s.edit(s.expert.id, { description: "Answers." });
  expect(await s.run(consultedId)).toMatchObject({ status: "running" });
  await s.emit(await s.sessionOf(consultedId), { type: "result", text: "Plan F." });
  expect(await s.answered(asker.sessionId)).toEqual([{ kind: "consult", outcome: "answered", text: "Plan F." }]);
});

test("an answer recorded while the asker is held, then taken back before delivery, reaches it as the reason, after a restart too", async () => {
  const s = await setup();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const expertRun = await s.consulted(q.id);
  const expertSession = await s.sessionOf(expertRun);
  // The asker's root pauses: the answer is recorded and held.
  const rootId = (await s.run(asker.runId)).rootId!;
  await s.context.db.update(roots).set({ state: "paused" }).where(eq(roots.id, rootId));
  await s.emit(expertSession, { type: "result", text: "Plan G." });
  await vi.waitFor(async () => expect((await s.question(q.id)).status).toBe("answered"));
  // Taken back, then given again: the consult ended there, for good.
  await s.edit(s.asker.id, { consults: [] });
  expect((await s.question(q.id)).answer).toEqual({ kind: "consult", outcome: "failed", text: NOT_LISTED });
  // Audited: ended answered, then stopped by its asker once taken back; ids and kinds only.
  const ended = [
    ["consult.asked", "ok", { agentId: s.expert.id }],
    ["consult.ended", "ok", { agentId: s.expert.id, consultedJobId: expertRun, outcome: "answered" }],
    ["consult.ended", "failed", { agentId: s.expert.id, consultedJobId: expertRun, outcome: "stopped" }],
  ];
  expect((await s.consultRows(q.id)).map((r) => [r.action, r.result, r.details])).toEqual(ended);
  expect((await s.consultRows(q.id)).at(-1)!.actor).toEqual({ type: "job", runId: asker.runId });
  // A later save that takes nothing more back writes nothing more.
  await s.edit(s.asker.id, { description: "Asks." });
  expect((await s.consultRows(q.id)).map((r) => [r.action, r.result, r.details])).toEqual(ended);
  await s.edit(s.asker.id, { consults: [{ agentId: s.expert.id }] });
  await s.context.db.update(roots).set({ state: "going" }).where(eq(roots.id, rootId));
  await s.restart();
  expect(await s.answered(asker.sessionId)).toEqual([{ kind: "consult", outcome: "failed", text: NOT_LISTED }]);
});

// On PostgreSQL behind a pool only: the two transactions interleave.
test.skipIf(!onPostgres)("an answer recorded while a right is being taken back is replaced by the reason in that transaction, for good", async () => {
  const s = await setup();
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const expertSession = await s.sessionOf(await s.consulted(q.id));
  // The asker's root pauses: the answer is recorded and held, not delivered.
  const rootId = (await s.run(asker.runId)).rootId!;
  await s.context.db.update(roots).set({ state: "paused" }).where(eq(roots.id, rootId));
  const askerStep = await s.stepOf(asker.runId);
  // The expert's end takes the asker's run, records the answer and waits on the asker's step before it commits; the
  // edit reads the consult as it was before that answer, then waits for the asker's run.
  const results = await forced(
    s.context.db,
    (tx) => tx.select().from(stepRuns).where(eq(stepRuns.id, askerStep.id)).for("update"),
    () => s.emit(expertSession, { type: "result", text: "Plan X." }),
    () => s.edit(s.asker.id, { consults: [] }),
  );
  expect(results).toEqual([null, null]);
  expect((await s.question(q.id)).answer).toEqual({ kind: "consult", outcome: "failed", text: NOT_LISTED });
  // Given again before delivery: the consult stays ended.
  await s.edit(s.asker.id, { consults: [{ agentId: s.expert.id }] });
  await s.context.db.update(roots).set({ state: "going" }).where(eq(roots.id, rootId));
  await s.restart();
  expect(await s.answered(asker.sessionId)).toEqual([{ kind: "consult", outcome: "failed", text: NOT_LISTED }]);
});

test("a chain of consults reaches its root's checkpoint like any Jobs, and the consulted Job is held there", async () => {
  const s = await setup();
  await s.context.db.insert(workspaceSettings).values({ workspaceId: s.context.workspaceId, checkpoint: 2 });
  // The asker's start counts 1, its consulted Job 2: that one reaches the checkpoint, made and held.
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const expertRun = await s.consulted(q.id);
  const rootId = (await s.run(asker.runId)).rootId!;
  expect((await s.context.db.select().from(roots).where(eq(roots.id, rootId)))[0]).toMatchObject({ state: "paused", jobs: 2 });
  expect(await s.stepOf(expertRun)).toMatchObject({ sessionId: null });
  const [checkpoint] = await s.context.db
    .select()
    .from(questions)
    .where(and(eq(questions.rootId, rootId), eq(questions.status, "pending")));
  expect(checkpoint!.payload).toMatchObject({ toolName: CHECKPOINT });
  await s.engine().answer(checkpoint!.id, { kind: "permission", decision: "allow" }, { type: "user", userId: s.context.ownerId });
  await s.emit(await s.sessionOf(expertRun), { type: "result", text: "Plan H." });
  expect(await s.answered(asker.sessionId)).toEqual([{ kind: "consult", outcome: "answered", text: "Plan H." }]);
});

test("a consult asked by a turn in progress while its root is paused makes no Job until the root goes on; declined, it ends with the root", async () => {
  const s = await setup();
  /** The asker consults the expert, whose turn is in progress when the root pauses; it consults the third agent then. */
  const pausedConsult = async () => {
    const asker = await s.start();
    const expertRun = await s.consulted((await s.consult(asker.sessionId, s.expert.id)).id);
    const expertSession = await s.sessionOf(expertRun);
    const [root] = await s.context.db
      .select()
      .from(roots)
      .where(eq(roots.id, (await s.run(asker.runId)).rootId!));
    const checkpoint = await s.context.db.transaction((tx) => pause(tx, root!, expertRun));
    const q = await s.consult(expertSession, s.third.id);
    expect(await s.question(q.id)).toMatchObject({ status: "pending", consultRunId: null });
    return { asker, expertRun, q, checkpoint };
  };
  const answer = (id: string, decision: "allow" | "deny") =>
    s.engine().answer(id, { kind: "permission", decision }, { type: "user", userId: s.context.ownerId });
  const approved = await pausedConsult();
  await answer(approved.checkpoint, "allow");
  expect(await s.run(await s.consulted(approved.q.id))).toMatchObject({ agentId: s.third.id, status: "running" });

  const declined = await pausedConsult();
  await answer(declined.checkpoint, "deny");
  for (const id of [declined.asker.runId, declined.expertRun]) expect(await s.run(id)).toMatchObject({ status: "failed", error: STOPPED });
  expect((await s.question(declined.q.id)).consultRunId).toBeNull();
  expect((await s.question(declined.q.id)).status).not.toBe("pending");
  // Nothing of it comes back: no Job of the third agent for it, after a restart too.
  await s.restart();
  expect(await s.context.db.select().from(runs).where(eq(runs.agentId, s.third.id))).toHaveLength(1);
});

test("a decline at a checkpoint stops the chain below, and an asker in another root's chat gets why", async () => {
  const s = await setup();
  await s.context.db.insert(workspaceSettings).values({ workspaceId: s.context.workspaceId, checkpoint: 2 });
  const chat = await call(
    router.triggers.create,
    { agentId: s.asker.id, name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } },
    { context: s.context },
  );
  const chatRun = await s.engine().startJob(chat.id, s.context.ownerId);
  const chatSession = await vi.waitFor(async () => {
    const [step] = await s.context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, chatRun), isNotNull(stepRuns.sessionId)));
    if (!step || !s.adapter.starts.some((x) => x.start.sessionId === step.sessionId)) throw new Error("not started");
    return step.sessionId!;
  });
  // A message: a root of its own, where the chat consults the expert (its first Job).
  await s.engine().sendChat(chatRun, "Ask the expert.");
  const asked = (await s.run(chatRun)).rootId!;
  const q = await s.consult(chatSession, s.expert.id);
  const expertRun = await s.consulted(q.id);
  // The owner writes again: the chat moves on to a new root while it waits.
  await s.engine().sendChat(chatRun, "And then?");
  expect((await s.run(chatRun)).rootId).not.toBe(asked);
  // The expert consults the third agent: the second Job of the first message reaches its checkpoint.
  const q2 = await s.consult(await s.sessionOf(expertRun), s.third.id);
  const thirdRun = await s.consulted(q2.id);
  const [approval] = await s.context.db
    .select()
    .from(questions)
    .where(and(eq(questions.rootId, asked), eq(questions.status, "pending")));
  await s.engine().answer(approval!.id, { kind: "permission", decision: "deny" }, { type: "user", userId: s.context.ownerId });
  for (const id of [expertRun, thirdRun]) expect(await s.run(id)).toMatchObject({ status: "failed", error: STOPPED });
  expect(await s.run(chatRun)).toMatchObject({ status: "running" });
  expect(await s.answered(chatSession)).toEqual([{ kind: "consult", outcome: "failed", text: CONSULTED_STOPPED_AT_CHECKPOINT }]);
});

// On PostgreSQL behind a pool only: PGlite's one connection never interleaves two transactions.
test.skipIf(!onPostgres)("stopping a chat that moved to a new root, while the Job it consulted asks a consult of its own, never deadlocks", async () => {
  const s = await setup();
  const chat = await call(
    router.triggers.create,
    { agentId: s.asker.id, name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } },
    { context: s.context },
  );
  const chatRun = await s.engine().startJob(chat.id, s.context.ownerId);
  const chatSession = await vi.waitFor(async () => {
    const [step] = await s.context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, chatRun), isNotNull(stepRuns.sessionId)));
    if (!step || !s.adapter.starts.some((x) => x.start.sessionId === step.sessionId)) throw new Error("not started");
    return step.sessionId!;
  });
  await s.engine().sendChat(chatRun, "Ask the expert.");
  const expertRun = await s.consulted((await s.consult(chatSession, s.expert.id)).id);
  const expertSession = await s.sessionOf(expertRun);
  // The chat moves on to a new root while its consulted Job still runs in the first one.
  await s.engine().sendChat(chatRun, "And then?");
  expect((await s.run(chatRun)).rootId).not.toBe((await s.run(expertRun)).rootId);
  // The message's delivery mark locks the step too: done before it is held, so only the stop and the consult wait.
  await s.engine().idle();
  // The order that deadlocked: the stop holds the chat's run and waits for its step's row, held
  // here; the expert's consult holds its root, then waits for the chat's run (its asker); once the
  // row is let go, the stop reaches the expert's run through the chat's consult, and its root.
  const wait = { timeout: 10_000 };
  let held!: () => void;
  let release!: () => void;
  const locked = new Promise<void>((resolve) => (held = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const holder = s.context.db.transaction(async (tx) => {
    await tx.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.runId, chatRun)).for("no key update");
    held();
    await gate;
  });
  await locked;
  let results: unknown[];
  try {
    const stop = settled(s.engine().stopRun(chatRun));
    await vi.waitFor(async () => expect(await waitingSessions(s.context.db)).toBe(1), wait);
    const nested = settled(s.consult(expertSession, s.third.id));
    await vi.waitFor(async () => expect(await waitingSessions(s.context.db)).toBe(2), wait);
    release();
    results = await Promise.all([stop, nested]);
  } finally {
    release();
    await holder;
  }
  expect(results.filter((r) => r !== null && !(r instanceof EngineError && r.code === "CLOSED"))).toEqual([]);
  for (const id of [chatRun, expertRun]) expect(await s.run(id)).toMatchObject({ status: "failed", error: STOPPED });
});

test("an event a consulted Job writes fires the asking agent's trigger, in the same root", async () => {
  const s = await setup();
  await s.set(s.asker.id, { bundles: ["data"] });
  await s.set(s.expert.id, { bundles: ["data"] });
  const backlog = await call(router.tables.create, { name: "Backlog" }, { context: s.context });
  const title = (await call(router.tables.get, { id: backlog.id }, { context: s.context })).fields[0]!;
  await call(router.tables.setPrimitive, { id: backlog.id, primitive: true }, { context: s.context });
  const next = await call(
    router.triggers.create,
    { agentId: s.asker.id, name: "Next task", instructions: "Take it.", config: { kind: "primitive", tableId: backlog.id, operations: ["created"] } },
    { context: s.context },
  );
  const asker = await s.start();
  const q = await s.consult(asker.sessionId, s.expert.id);
  const expertRun = await s.consulted(q.id);
  // Its start has gone: the consulted Job works when it writes the row.
  await s.engine().idle();
  expect(
    await callPlatformTool(
      s.context,
      { runId: expertRun, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.expert.id },
      "rows_create",
      { tableId: backlog.id, values: { [title.id]: "Do it first" } },
    ),
  ).toMatchObject({ ok: true });
  await new Scheduler(s.context.db, s.engine()).tick();
  const [job] = await s.context.db.select().from(runs).where(eq(runs.triggerId, next.id));
  expect(job).toMatchObject({ agentId: s.asker.id, rootId: (await s.run(asker.runId)).rootId });
  expect(job!.cause).toMatchObject({ kind: "event", jobId: expertRun });
});

test("each Job's page tells its consults: the asker's pending and answered ones, the consulted Job's origin", async () => {
  const s = await setup();
  const asker = await s.start();
  const mine = { context: s.context };
  // Nothing asked yet: no consult on either side.
  expect(await call(router.jobs.consults, { runId: asker.runId }, mine)).toEqual({ asked: [], answering: null });
  const q = await s.consult(asker.sessionId, s.expert.id, "Which plan?");
  const expertRun = await s.consulted(q.id);
  // While the consulted Job works: the asker waits on it, and the consulted Job says who asks.
  expect((await call(router.jobs.consults, { runId: asker.runId }, mine)).asked).toEqual([
    {
      questionId: q.id,
      agentId: s.expert.id,
      agent: "Expert",
      runId: expertRun,
      state: "waiting",
      question: "Which plan?",
      answer: null,
      createdAt: expect.any(Date),
    },
  ]);
  expect(await call(router.jobs.consults, { runId: expertRun }, mine)).toEqual({
    asked: [],
    answering: { runId: asker.runId, agentId: s.asker.id, agent: "Asker", question: "Which plan?" },
  });
  const [listed] = (await call(router.runs.list, { agentId: s.asker.id }, mine)).filter((r) => r.id === asker.runId);
  expect(listed).toMatchObject({ waitingOn: "Expert", consultedBy: null });
  expect((await call(router.runs.list, { agentId: s.expert.id }, mine)).find((r) => r.id === expertRun)).toMatchObject({
    waitingOn: null,
    consultedBy: "Asker",
  });
  // Answered: the answer is on the asker's page, and it waits on no one.
  await s.emit(await s.sessionOf(expertRun), { type: "result", text: "Plan B." });
  await s.answered(asker.sessionId);
  expect((await call(router.jobs.consults, { runId: asker.runId }, mine)).asked).toMatchObject([{ state: "answered", answer: "Plan B." }]);
  expect((await call(router.runs.list, { agentId: s.asker.id }, mine)).find((r) => r.id === asker.runId)).toMatchObject({ waitingOn: null });
});

// On PostgreSQL behind a pool only, as above.
test.skipIf(!onPostgres)(
  "deleting an agent a paused root's Job consults, while the root is declined, never deadlocks: its consult's runs before the fires",
  async () => {
    const s = await setup();
    const asker = await s.start();
    const expertRun = await s.consulted((await s.consult(asker.sessionId, s.expert.id)).id);
    const expertSession = await s.sessionOf(expertRun);
    const [root] = await s.context.db
      .select()
      .from(roots)
      .where(eq(roots.id, (await s.run(asker.runId)).rootId!));
    const checkpoint = await s.context.db.transaction((tx) => pause(tx, root!, expertRun));
    // Asked while the root is paused: no Job of the third agent yet, the expert's run its only one.
    const q = await s.consult(expertSession, s.third.id);
    expect(await s.question(q.id)).toMatchObject({ status: "pending", consultRunId: null });
    // A fire of the third agent's trigger for an event of the root, waiting.
    const trigger = await call(
      router.triggers.create,
      { agentId: s.third.id, name: "On it", instructions: "Look.", config: { kind: "manual", placement: "button" } },
      { context: s.context },
    );
    await s.context.db.insert(events).values({
      id: "evt_root",
      workspaceId: s.context.workspaceId,
      rootId: root!.id,
      tableId: JOB,
      rowId: asker.runId,
      operation: "created",
      changedFieldIds: [],
      before: {},
      after: {},
      actor: { type: "user", userId: s.context.ownerId },
    });
    await s.context.db.insert(eventFires).values({ id: "fire_root", triggerId: trigger.id, eventId: "evt_root", status: "deferred", createdAt: new Date() });
    // The order that deadlocked: held on the fire, the deletion waits for it; the decline, holding the root's runs, waits for it
    // too; once it is let go, the deletion's end of the consult would wait for the expert's run, held by the decline.
    const results = await forced(
      s.context.db,
      (tx) => tx.select({ id: eventFires.id }).from(eventFires).where(eq(eventFires.id, "fire_root")).for("update"),
      () => call(router.agents.delete, { id: s.third.id }, { context: s.context }),
      () => s.engine().answer(checkpoint, { kind: "permission", decision: "deny" }, { type: "user", userId: s.context.ownerId }),
    );
    expect(results).toEqual([null, null]);
    for (const id of [asker.runId, expertRun]) expect(await s.run(id)).toMatchObject({ status: "failed", error: STOPPED });
    expect(await s.context.db.select().from(agents).where(eq(agents.id, s.third.id))).toEqual([]);
    expect((await s.question(q.id)).status).not.toBe("pending");
  },
);

// On PostgreSQL behind a pool only, as above.
test.skipIf(!onPostgres)(
  "a tick, an agent's edit and its paused root's decline never deadlock: the tick shares its trigger's agent before its fires",
  async () => {
    const s = await setup();
    const asker = await s.start();
    const expertRun = await s.consulted((await s.consult(asker.sessionId, s.expert.id)).id);
    const [root] = await s.context.db
      .select()
      .from(roots)
      .where(eq(roots.id, (await s.run(asker.runId)).rootId!));
    const checkpoint = await s.context.db.transaction((tx) => pause(tx, root!, expertRun));
    // The asker's trigger on Jobs, with fires waiting: two for events of the paused root, the second naming a
    // budget that no longer holds it (the tick's `markWaiting` clears it), and one for an event of a going root.
    const watcher = await call(
      router.triggers.create,
      {
        agentId: s.asker.id,
        name: "On Jobs",
        instructions: "Look.",
        concurrency: "parallel",
        rateCap: 100,
        config: { kind: "primitive", tableId: JOB, operations: ["created"] },
      },
      { context: s.context },
    );
    const going = await newRoot(s.context.db, s.context.ownerId, s.context.workspaceId, "event", null);
    const event = (id: string, rootId: string) => ({
      id,
      workspaceId: s.context.workspaceId,
      rootId,
      tableId: JOB,
      rowId: asker.runId,
      operation: "created" as const,
      changedFieldIds: [],
      before: {},
      after: {},
      actor: { type: "user" as const, userId: s.context.ownerId },
      processedAt: new Date(),
    });
    await s.context.db.insert(events).values([event("evt_paused_a", root!.id), event("evt_paused_b", root!.id), event("evt_going", going)]);
    const fire = (id: string, eventId: string) => ({ id, triggerId: watcher.id, eventId, status: "deferred" as const, createdAt: new Date() });
    await s.context.db
      .insert(eventFires)
      .values([
        fire("fire_a", "evt_paused_a"),
        { ...fire("fire_b", "evt_paused_b"), heldBy: { scope: "workspace", period: "month" } as const },
        fire("fire_c", "evt_going"),
      ]);
    const scheduler = new Scheduler(s.context.db, s.engine(), {});
    const t = await captureTelemetry();
    onTestFinished(() => stopTelemetry());
    // The order that deadlocked: held on the first fire, the decline (holding the root's runs) waits for it; the edit, which
    // takes the expert off the asker's list, holds the asker and waits for the asking run; the tick cleared the second fire's
    // holder and waited for the asker to start the third's Job. Let go, the decline would wait for the second fire.
    const results = await forced(
      s.context.db,
      (tx) => tx.select({ id: eventFires.id }).from(eventFires).where(eq(eventFires.id, "fire_a")).for("update"),
      () => s.engine().answer(checkpoint, { kind: "permission", decision: "deny" }, { type: "user", userId: s.context.ownerId }),
      () => s.edit(s.asker.id, { consults: [] }),
      () => scheduler.claim(),
    );
    expect(results).toEqual([null, null, null]);
    expect(t.logs().filter((r) => r.attributes["db.response.status_code"] === "40P01")).toEqual([]);
    for (const id of [asker.runId, expertRun]) expect(await s.run(id)).toMatchObject({ status: "failed", error: STOPPED });
    // The going root's fire starts its Job, at this tick or the next.
    await scheduler.claim();
    expect((await s.context.db.select({ status: eventFires.status }).from(eventFires).where(eq(eventFires.id, "fire_c")))[0]).toMatchObject({
      status: "started",
    });
  },
);

test("a consult that got no answer says why, and a consult that made no Job has no link", async () => {
  const s = await setup();
  const asker = await s.start();
  const refused = await s.consult(asker.sessionId, s.third.id);
  await s.answered(asker.sessionId);
  expect((await call(router.jobs.consults, { runId: asker.runId }, { context: s.context })).asked).toEqual([
    expect.objectContaining({ questionId: refused.id, state: "failed", runId: null, answer: NOT_LISTED }),
  ]);
});

test("a Job that is not there has no consult page", async () => {
  const s = await setup();
  await expect(call(router.jobs.consults, { runId: "run_nobody" }, { context: s.context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("an engine refusal carries its key: English for the logs and agents, French for the person", async () => {
  const s = await setup();
  const refused = await s
    .engine()
    .startJob("trigger_missing", s.context.ownerId)
    .catch((err: unknown) => err);
  expect(refused).toBeInstanceOf(EngineError);
  const { message: english, data } = refused as EngineError;
  expect([english, data]).toEqual(["This trigger doesn't exist.", { key: "triggers.notFound" }]);
  expect(rendered("fr", data.key)).toBe("Ce déclencheur n’existe pas.");
  expect(message("engine.runOver").message).toBe("This run is over.");
});

describe("consult modes", () => {
  test("auto honours pairProblem and IN_CHAIN: Third, across configure, is not offered", async () => {
    const s = await setup();
    await s.set(s.asker.id, { consultMode: "auto" });
    await s.set(s.expert.id, { consultMode: "auto" });
    await s.set(s.third.id, { bundles: ["configure"] });
    const asker = await s.start();
    expect(s.adapter.starts.find((x) => x.start.sessionId === asker.sessionId)!.start.askTargets).toEqual([
      { kind: "agent", id: s.expert.id, name: "Expert", description: "Knows the answers" },
    ]);
    const q = await s.consult(asker.sessionId, s.expert.id);
    const expertSession = await s.sessionOf(await s.consulted(q.id));
    await s.consult(expertSession, s.asker.id);
    expect(await s.answered(expertSession)).toEqual([{ kind: "consult", outcome: "failed", text: IN_CHAIN }]);
  });

  test("disabled offers no target", async () => {
    const s = await setup();
    await s.set(s.asker.id, { consultMode: "disabled" });
    const asker = await s.start();
    expect(s.adapter.starts.find((x) => x.start.sessionId === asker.sessionId)!.start.askTargets).toBeUndefined();
  });

  test("narrowing auto to whitelist, or any mode to disabled, ends consults in flight that lost their right", async () => {
    const s = await setup();
    const inFlight = async () => {
      const asker = await s.start();
      const q = await s.consult(asker.sessionId, s.expert.id);
      return { asker, consultedId: await s.consulted(q.id) };
    };
    const ended = async ({ asker, consultedId }: Awaited<ReturnType<typeof inFlight>>) => {
      expect(await s.run(consultedId)).toMatchObject({ status: "failed", error: STOPPED });
      const [answer] = await s.answered(asker.sessionId);
      await s.engine().stopRun(asker.runId);
      return (answer as Extract<Answer, { kind: "consult" }>).text;
    };
    // Auto to a whitelist that doesn't list the agent.
    await s.edit(s.asker.id, { consultMode: "auto", consults: [] });
    let c = await inFlight();
    await s.edit(s.asker.id, { consultMode: "whitelist" });
    expect(await ended(c)).toBe(NOT_LISTED);
    // Whitelist to disabled: the pick stays, the right goes.
    await s.edit(s.asker.id, { consults: [{ agentId: s.expert.id }] });
    c = await inFlight();
    await s.edit(s.asker.id, { consultMode: "disabled" });
    expect(await ended(c)).toBe(NOT_LISTED);
    expect(await s.context.db.select().from(agentConsults).where(eq(agentConsults.agentId, s.asker.id))).toHaveLength(1);
  });
});

test("a consult works in its asker's conversation, any depth down; a button's Job, and an event's Job set off by a row a chat's consult wrote, in none", async () => {
  const s = await setup();
  await s.set(s.asker.id, { bundles: ["data"] });
  await s.set(s.expert.id, { bundles: ["data"] });
  const backlog = await call(router.tables.create, { name: "Backlog" }, { context: s.context });
  const title = (await call(router.tables.get, { id: backlog.id }, { context: s.context })).fields[0]!;
  await call(router.tables.setPrimitive, { id: backlog.id, primitive: true }, { context: s.context });
  const next = await call(
    router.triggers.create,
    { agentId: s.asker.id, name: "Next task", instructions: "Take it.", config: { kind: "primitive", tableId: backlog.id, operations: ["created"] } },
    { context: s.context },
  );
  const chat = await call(
    router.triggers.create,
    { agentId: s.asker.id, name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } },
    { context: s.context },
  );
  const chatRun = await s.engine().startJob(chat.id, s.context.ownerId);
  const chatSession = await vi.waitFor(async () => {
    const [step] = await s.context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, chatRun), isNotNull(stepRuns.sessionId)));
    if (!step || !s.adapter.starts.some((x) => x.start.sessionId === step.sessionId)) throw new Error("not started");
    return step.sessionId!;
  });
  await s.engine().sendChat(chatRun, "Ask the expert.");
  const expertRun = await s.consulted((await s.consult(chatSession, s.expert.id)).id);
  const thirdRun = await s.consulted((await s.consult(await s.sessionOf(expertRun), s.third.id)).id);
  for (const id of [chatRun, expertRun, thirdRun]) expect((await s.run(id)).conversationId, id).toBe(chatRun);
  // A button's Job is in no conversation, nor is what it consults.
  const button = await s.start();
  const buttonExpert = await s.consulted((await s.consult(button.sessionId, s.expert.id)).id);
  for (const id of [button.runId, buttonExpert]) expect((await s.run(id)).conversationId, id).toBeNull();
  await s.engine().idle();
  expect(
    await callPlatformTool(
      s.context,
      { runId: expertRun, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.expert.id },
      "rows_create",
      { tableId: backlog.id, values: { [title.id]: "Do it first" } },
    ),
  ).toMatchObject({ ok: true });
  await new Scheduler(s.context.db, s.engine()).tick();
  const [job] = await s.context.db.select().from(runs).where(eq(runs.triggerId, next.id));
  expect(job).toMatchObject({ cause: { kind: "event", jobId: expertRun }, conversationId: null });
});

test("run limits › a consulted Job starts with what its asker used, and what it used comes back with its answer", async () => {
  const s = await setup();
  const limitsOf = async (runId: string) =>
    (await s.context.db.select().from(runLimits).where(eq(runLimits.runId, runId))).map((l) => `${l.itemType}:${l.itemId}`).sort();
  const runId = await s.engine().startJob(s.trigger.id, s.context.ownerId);
  await s.context.db.insert(runLimits).values({ runId, itemType: "agent", itemId: "agent_gone" });
  const asker = { runId, sessionId: await s.sessionOf(runId) };
  const q = await s.consult(asker.sessionId, s.expert.id);
  const consultedId = await s.consulted(q.id);
  expect(await limitsOf(consultedId)).toContain("agent:agent_gone");
  await s.context.db.insert(runLimits).values({ runId: consultedId, itemType: "trigger", itemId: "trigger_gone" });
  await s.emit(await s.sessionOf(consultedId), { type: "result", text: "Plan A." });
  expect(await s.answered(asker.sessionId)).toEqual([{ kind: "consult", outcome: "answered", text: "Plan A." }]);
  expect(await limitsOf(runId)).toEqual(expect.arrayContaining(["agent:agent_gone", "trigger:trigger_gone"]));
});

test("managers only › an answer from a managers' record makes its asker one, and isn't told to a person who no longer manages the workspace", async () => {
  const s = await setup();
  await personContext(s.context, "man", "manager");
  const ask = async () => {
    const runId = await s.engine().startJob(s.trigger.id, "man");
    const asker = { runId, sessionId: await s.sessionOf(runId) };
    const q = await s.consult(asker.sessionId, s.expert.id);
    const consultedId = await s.consulted(q.id);
    expect((await s.run(consultedId)).ownerId).toBe("man");
    return { asker, q, consultedId, sessionId: await s.sessionOf(consultedId) };
  };
  // One that used no such table marks nobody.
  const plain = await ask();
  await s.emit(plain.sessionId, { type: "result", text: "Plan A." });
  await s.answered(plain.asker.sessionId);
  expect((await s.run(plain.asker.runId)).managersOnly).toBe(false);

  const used = await ask();
  await markManagersOnly(s.context.db, used.consultedId, { tableId: "tbl_pay" });
  await s.emit(used.sessionId, { type: "result", text: "Boss earns 9." });
  expect(await s.answered(used.asker.sessionId)).toEqual([{ kind: "consult", outcome: "answered", text: "Boss earns 9." }]);
  expect((await s.run(used.asker.runId)).managersOnly).toBe(true);
  const [row] = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "job.managersOnly"), eq(audit.jobId, used.asker.runId)));
  expect(row!.details).toEqual({ questionId: used.q.id, consultedJobId: used.consultedId });

  const late = await ask();
  await markManagersOnly(s.context.db, late.consultedId, { tableId: "tbl_pay" });
  await s.context.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "man"));
  await s.emit(late.sessionId, { type: "result", text: "Boss earns 9." });
  expect(await s.answered(late.asker.sessionId)).toEqual([{ kind: "consult", outcome: "failed", text: MANAGERS_ONLY }]);
  expect((await s.run(late.asker.runId)).managersOnly).toBe(false);
  // What it then asks another agent is still for that person, never for a manager its own questions would go to.
  await markManagersOnly(s.context.db, late.asker.runId, { tableId: "tbl_pay" });
  const again = await s.consult(late.asker.sessionId, s.expert.id);
  expect((await s.run(await s.consulted(again.id))).ownerId).toBe("man");
});

test("managers only › a managers' record's consult is one from its creation: a member reads neither, and what it asks goes to a manager", async () => {
  const s = await setup();
  const member = await personContext(s.context, "mem", "member");
  const readable = async (runId: string) =>
    call(router.runs.get, { runId }, { context: member }).then(
      () => true,
      (e: Error & { code?: string }) => (e.code === "NOT_FOUND" ? false : Promise.reject(e)),
    );
  /** A member's Job consults Expert, whose Job asks a person; `marked` first or not. */
  const ask = async (marked: boolean) => {
    const runId = await s.engine().startJob(s.trigger.id, "mem");
    const sessionId = await s.sessionOf(runId);
    if (marked) await markManagersOnly(s.context.db, runId, { tableId: "tbl_pay" });
    const q = await s.consult(sessionId, s.expert.id, "Boss earns 9: is it right?");
    const consultedId = await s.consulted(q.id);
    const payload = { kind: "choice" as const, questions: [{ question: "Which year?", header: "Year", options: [{ label: "2026" }], multiSelect: false }] };
    await s.emit(await s.sessionOf(consultedId), { type: "question", questionId: `rq_year_${marked}`, payload });
    const [asked] = await s.context.db.select().from(questions).where(eq(questions.runId, consultedId));
    return { runId, q, consultedId, addresseeId: asked!.addresseeId };
  };
  const plain = await ask(false);
  expect(plain.addresseeId).toBe("mem");
  expect([await readable(plain.runId), await readable(plain.consultedId)]).toEqual([true, true]);

  const used = await ask(true);
  expect((await s.run(used.consultedId)).managersOnly).toBe(true);
  expect([await readable(used.runId), await readable(used.consultedId)]).toEqual([false, false]);
  expect(used.addresseeId).toBe(s.context.ownerId);
  const rows = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "job.managersOnly"), eq(audit.jobId, used.consultedId)));
  expect(rows.map((r) => r.details)).toEqual([{ questionId: used.q.id }]);
});
