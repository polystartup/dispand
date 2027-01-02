import { call } from "@orpc/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { agentConsults, agents, audit, events, type JobCheckProof, questions, runners, runs, spendingCalls, stepRuns, triggers } from "../db/schema.ts";
import { callPlatformTool } from "../platform/call.ts";
import { asked as pushable } from "../push/items.ts";
import { removeRunContent } from "../retention/runs.ts";
import { ownInbox } from "../questions/own-inbox.ts";
import { router } from "../rpc/router.ts";
import { asCli, launchedStep, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { decide, jobLimitOf, jobSpent } from "../spending/reservations.ts";
import { callHeld, heldBy } from "../spending/holds.ts";
import { members } from "../spending/job-items.ts";
import { type DoneWhen, withoutDecider } from "../triggers/model.ts";
import { proofWord } from "../jobs/proof.ts";
import { DECISION_LINES, DECISION_MINUTES, DECISION_REFUSALS, decisionText, withLine } from "./check-decider.ts";
import { TRIES_OPTIONS } from "./check-tries.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";

const passes = { command: "pnpm test", repository: "https://github.com/acme/shop", branch: "fix/login", minutes: 20, tries: 1 };

/** Clerk works on a runner, its trigger checked by `pnpm test`; Reviewer, which Clerk may consult, decides first when tries run out. */
async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  await context.db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, runnerId));
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = (name: string) => call(router.agents.create, { name, harnessId: harness.id, systemPrompt: "" }, { context });
  const clerk = await agent("Clerk");
  const reviewer = await agent("Reviewer");
  await context.db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, clerk.id));
  await context.db.insert(agentConsults).values({ agentId: clerk.id, consultedId: reviewer.id });
  const adapter = new FakeAdapter(["runCheck", "stopCheck"]);
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  let seq = 0;
  const trigger = (doneWhen: DoneWhen, agentId = clerk.id, ctx = context) =>
    call(router.triggers.create, { agentId, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" }, doneWhen }, { context: ctx });
  const runOf = async (runId: string) => (await context.db.select().from(runs).where(eq(runs.id, runId)))[0]!;
  const end = async (runId: string) => {
    const { sessionId } = await launchedStep(context.db, runId);
    await engine.onHarnessEvent(sessionId, { type: "result", text: "Done." }, { runnerId, seq: ++seq });
  };
  const emit = (sessionId: string, event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  /** A Job of `go` whose check failed and whose one try is used: its Question waits. */
  const outOfTries = async (triggerId: string) => {
    const runId = (await call(router.jobs.start, { triggerId }, { context })).runId;
    await emit((await launchedStep(context.db, runId)).sessionId, { type: "cli-session", cliSessionId: `cli_${runId}` });
    await end(runId);
    await vi.waitFor(async () => expect((await runOf(runId)).status).toBe("waiting"));
    const [q] = await context.db
      .select()
      .from(questions)
      .where(and(eq(questions.runId, runId), eq(questions.kind, "question")));
    const decision = async () =>
      (
        await context.db
          .select()
          .from(questions)
          .where(and(eq(questions.runId, runId), isNotNull(questions.decides)))
      )[0];
    // Its decision Job starts after the Question commits.
    if (await decision()) await vi.waitFor(async () => expect((await decision())?.consultRunId).toBeTruthy());
    return { runId, q: q!, consult: await decision() };
  };
  const text = async (id: string) =>
    ((await context.db.select({ payload: questions.payload }).from(questions).where(eq(questions.id, id)))[0]!.payload as { questions: { question: string }[] })
      .questions[0]!.question;
  const decideCheck = (runId: string, input: unknown, agentId = reviewer.id) =>
    callPlatformTool({ ...context, engine }, { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId }, "decide_check", input);
  /** Whether a push or an e-mail may tell of the Question now. */
  const told = async (id: string) =>
    (
      await context.db
        .select({ id: questions.id })
        .from(questions)
        .where(and(eq(questions.id, id), pushable))
    ).length > 0;
  return { context, runnerId, harness, clerk, reviewer, engine, adapter, trigger, runOf, end, emit, outOfTries, text, decideCheck, told };
}

test("out of tries, the trigger's decider looks first, without a push; sent back with guidance, the Job corrects, and passes", async () => {
  const s = await setup();
  const go = await s.trigger({ passes: { ...passes, decider: s.reviewer.id } });
  s.adapter.checkReply = async () => ({ sha: "b".repeat(40), exitCode: 1, output: "1 failed", durationMs: 9 });
  const { runId, q, consult } = await s.outOfTries(go.id);
  // Its person's Question is there as ever, says who looks at it, and tells nobody yet.
  expect(await s.text(q.id)).toContain(DECISION_LINES.looking("Reviewer"));
  expect(await s.told(q.id)).toBe(false);
  // A consult to Reviewer, from the Job, in Dispand's words: the check's output as data. Its Job starts steered.
  expect(consult).toMatchObject({ kind: "consult", status: "pending", decides: q.id, payload: { agentId: s.reviewer.id } });
  expect((consult!.payload as { question: string }).question).toContain("1 failed");
  expect(consult!.answerBy!.getTime() - consult!.createdAt.getTime()).toBeGreaterThanOrEqual(DECISION_MINUTES * 60_000 - 1000);
  const decider = consult!.consultRunId!;
  await vi.waitFor(async () => expect((await s.runOf(decider)).steeredAt).not.toBeNull());
  // Only that Job sees it: never another Job of Reviewer, through its inbox.
  const own = await call(
    router.triggers.create,
    { agentId: s.reviewer.id, name: "Own", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const other = (await call(router.jobs.start, { triggerId: own.id }, { context: s.context })).runId;
  expect(await ownInbox(s.context.db, other)).toEqual([]);
  // Only that Job decides it, and only send back or leave: no accept, no other Job.
  expect(await s.decideCheck(runId, { decision: "sendBack", text: "x" }, s.clerk.id)).toMatchObject({ ok: false });
  expect(await s.decideCheck(decider, { decision: "accept" })).toMatchObject({ ok: false });
  expect(await s.decideCheck(decider, { decision: "sendBack", text: "The fixture is stale: regenerate it." })).toMatchObject({ ok: true });
  // Its Job ends as it decides: it never spends the Job's limit while the Job corrects.
  await vi.waitFor(async () => expect((await s.runOf(decider)).status).toBe("succeeded"));
  // Answered as the agent's, two more tries, and the guidance on the check: never a person's decision.
  const [answered] = await s.context.db.select().from(questions).where(eq(questions.id, q.id));
  expect(answered).toMatchObject({ status: "answered", answeredBy: { type: "agent", agentId: s.reviewer.id, runId: decider, name: "Reviewer" } });
  await vi.waitFor(async () => expect((await s.runOf(runId)).proof).toMatchObject([{ kind: "check", more: 1, corrected: true }]));
  const [check] = (await s.runOf(runId)).proof!;
  expect(check).toMatchObject({
    sentBack: [{ agentId: s.reviewer.id, runId: decider, sha: "b".repeat(40), exitCode: 1, guidance: "The fixture is stale: regenerate it." }],
  });
  expect(check).not.toHaveProperty("decided");
  const [row] = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, runId), eq(audit.action, "job.checkSentBack")));
  expect(row).toMatchObject({ actor: { type: "job", runId: decider }, details: { questionId: q.id } });
  expect(JSON.stringify(row!.details)).not.toContain("fixture");
  // Its consult is answered; a second decision finds nothing to decide.
  expect((await s.context.db.select().from(questions).where(eq(questions.id, consult!.id)))[0]).toMatchObject({ status: "answered" });
  expect(await s.decideCheck(decider, { decision: "leave", text: "x" })).toMatchObject({ ok: false });
  // The correction carries the guidance, as the agent's words.
  const { sessionId } = await launchedStep(s.context.db, runId);
  await s.emit(sessionId, { type: "session-ended" });
  await vi.waitFor(() => expect(s.adapter.starts.at(-1)!.start.prompt).toContain("Try 2 of 3."));
  expect(s.adapter.starts.at(-1)!.start.prompt).toContain("The agent Reviewer sent it back with this guidance");
  expect(s.adapter.starts.at(-1)!.start.prompt).toContain("The fixture is stale: regenerate it.");
  // It passes: checked by the command, never by the agent's word.
  s.adapter.checkReply = async () => ({ sha: "c".repeat(40), exitCode: 0, durationMs: 9 });
  await s.end(runId);
  await vi.waitFor(async () => expect((await s.runOf(runId)).status).toBe("succeeded"));
  expect(proofWord((await s.runOf(runId)).proof)).not.toBeNull();
  // Retention takes its guidance, and keeps who sent it back and when.
  expect(await removeRunContent(s.context.db, runId, new Date(Date.now() + 400 * 86_400_000))).toBe(true);
  expect((await s.runOf(runId)).proof![0]).toMatchObject({ sentBack: [{ agentId: s.reviewer.id, guidance: "" }] });
});

test("left to its person, the Question says why and is pushed to them; a person deciding first stops the decider", async () => {
  const s = await setup();
  const go = await s.trigger({ passes: { ...passes, decider: s.reviewer.id } });
  s.adapter.checkReply = async () => ({ sha: "b".repeat(40), exitCode: 1, durationMs: 9 });
  const left = await s.outOfTries(go.id);
  expect(await s.decideCheck(left.consult!.consultRunId!, { decision: "leave", text: "The spec changed: the person should decide." })).toMatchObject({
    ok: true,
  });
  expect(await s.text(left.q.id)).toContain(DECISION_LINES.left("Reviewer", "The spec changed: the person should decide."));
  expect(await s.text(left.q.id)).not.toContain(DECISION_LINES.looking("Reviewer"));
  expect((await s.context.db.select().from(questions).where(eq(questions.id, left.q.id)))[0]!.status).toBe("pending");
  expect(await s.told(left.q.id)).toBe(true);
  const [row] = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, left.runId), eq(audit.action, "job.decisionLeft")));
  expect(row).toMatchObject({ actor: { type: "job", runId: left.consult!.consultRunId }, details: { reason: "left" } });

  const first = await s.outOfTries(go.id);
  await s.engine.answer(
    first.q.id,
    { kind: "choice", answers: { [await s.text(first.q.id)]: TRIES_OPTIONS.accepted } },
    { type: "user", userId: s.context.ownerId },
  );
  expect((await s.context.db.select().from(questions).where(eq(questions.id, first.consult!.id)))[0]!.status).toBe("expired");
  await vi.waitFor(async () => expect((await s.runOf(first.consult!.consultRunId!)).status).toBe("failed"));
  expect(await s.decideCheck(first.consult!.consultRunId!, { decision: "sendBack", text: "x" })).toMatchObject({ ok: false });
  await vi.waitFor(async () => expect((await s.runOf(first.runId)).status).toBe("succeeded"));
});

test("past its time, the decider's Job stops and the Question is its person's, pushed; clearing the decider does the same at once", async () => {
  const s = await setup();
  const go = await s.trigger({ passes: { ...passes, decider: s.reviewer.id } });
  s.adapter.checkReply = async () => ({ sha: "b".repeat(40), exitCode: 1, durationMs: 9 });
  const late = await s.outOfTries(go.id);
  // Past its time, a decision is refused before the sweep comes; renamed meanwhile, its line still ends.
  await s.context.db
    .update(questions)
    .set({ answerBy: new Date(Date.now() - 1000) })
    .where(eq(questions.id, late.consult!.id));
  expect(await s.decideCheck(late.consult!.consultRunId!, { decision: "sendBack", text: "x" })).toMatchObject({ ok: false });
  await s.context.db.update(agents).set({ name: "Critic" }).where(eq(agents.id, s.reviewer.id));
  await s.engine.sweepEscalations(new Date(Date.now() + (DECISION_MINUTES + 1) * 60_000));
  expect(await s.text(late.q.id)).toContain(DECISION_LINES.late("Reviewer"));
  expect(await s.text(late.q.id)).not.toContain("is looking at this");
  await s.context.db.update(agents).set({ name: "Reviewer" }).where(eq(agents.id, s.reviewer.id));
  expect((await s.context.db.select().from(questions).where(eq(questions.id, late.consult!.id)))[0]!.status).toBe("expired");
  expect(await s.told(late.q.id)).toBe(true);

  const open = await s.outOfTries(go.id);
  await call(router.triggers.update, { id: go.id, doneWhen: { passes } }, { context: s.context });
  expect(await s.text(open.q.id)).toContain(DECISION_LINES.takenBack("Reviewer"));
  expect((await s.context.db.select().from(questions).where(eq(questions.id, open.consult!.id)))[0]!.status).toBe("expired");
  expect(await s.decideCheck(open.consult!.consultRunId!, { decision: "sendBack", text: "x" })).toMatchObject({ ok: false });
  // Deleting the trigger does the same.
  const other = await s.trigger({ passes: { ...passes, decider: s.reviewer.id } });
  const gone = await s.outOfTries(other.id);
  await call(router.triggers.delete, { id: other.id }, { context: s.context });
  expect(await s.text(gone.q.id)).toContain(DECISION_LINES.takenBack("Reviewer"));
  expect(await s.told(gone.q.id)).toBe(true);
  // Cleared, the next Job's Question goes to its person at once.
  const after = await s.outOfTries(go.id);
  expect(after.consult).toBeUndefined();
  expect(await s.told(after.q.id)).toBe(true);
});

test("a decider is named with the check command, by whoever sets it: never the trigger's own agent, a private one, nor across deciders", async () => {
  const s = await setup();
  const refused = (doneWhen: DoneWhen, agentId?: string, ctx?: typeof s.context) => expect(s.trigger(doneWhen, agentId, ctx)).rejects.toThrow();
  await refused({ passes: { ...passes, decider: s.clerk.id } });
  const mine = await call(router.agents.create, { name: "Mine", harnessId: s.harness.id, systemPrompt: "", access: "private" }, { context: s.context });
  await refused({ passes: { ...passes, decider: mine.id } });
  // A member sets no check command, so no decider.
  const member = await personContext(s.context, "user_member", "member");
  await refused({ passes: { ...passes, decider: s.reviewer.id } }, s.clerk.id, member);
  // Deciders are leaves: Reviewer decides for Clerk, so Reviewer's triggers name no decider, and Clerk decides for nobody.
  await s.trigger({ passes: { ...passes, decider: s.reviewer.id } });
  await refused({ passes: { ...passes, decider: s.clerk.id } }, s.reviewer.id);
  const third = await call(router.agents.create, { name: "Third", harnessId: s.harness.id, systemPrompt: "" }, { context: s.context });
  await refused({ passes: { ...passes, decider: s.clerk.id } }, third.id);
});

test("an agent that took part in the work doesn't decide on it: its person is asked at once, told why", async () => {
  const s = await setup();
  const go = await s.trigger({ passes: { ...passes, decider: s.reviewer.id } });
  s.adapter.checkReply = async () => ({ sha: "b".repeat(40), exitCode: 1, durationMs: 9 });
  const runId = (await call(router.jobs.start, { triggerId: go.id }, { context: s.context })).runId;
  // Clerk's Job consulted Reviewer as it worked.
  await s.context.db.insert(questions).values({
    id: "q_asked",
    ownerId: s.context.ownerId,
    runId,
    placement: "notifications",
    kind: "consult",
    payload: { kind: "consult", agentId: s.reviewer.id, question: "Which fixture?" },
    status: "answered",
  });
  await s.emit((await launchedStep(s.context.db, runId)).sessionId, { type: "cli-session", cliSessionId: "cli_x" });
  await s.end(runId);
  await vi.waitFor(async () => expect((await s.runOf(runId)).status).toBe("waiting"));
  const [q] = await s.context.db
    .select()
    .from(questions)
    .where(and(eq(questions.runId, runId), eq(questions.kind, "question")));
  expect(await s.text(q!.id)).toContain(DECISION_LINES.tookPart("Reviewer"));
  expect(await s.context.db.select().from(questions).where(eq(questions.decides, q!.id))).toEqual([]);
  expect(await s.told(q!.id)).toBe(true);
});

test("what the decider's Job spends counts toward the Job's limit per Job", async () => {
  const s = await setup();
  const go = await s.trigger({ passes: { ...passes, decider: s.reviewer.id } });
  s.adapter.checkReply = async () => ({ sha: "b".repeat(40), exitCode: 1, durationMs: 9 });
  const { runId, consult } = await s.outOfTries(go.id);
  const spend = (id: string, run: string, costMicros: number) =>
    s.context.db.insert(spendingCalls).values({
      ...{ id, runId: run, stepRunId: "step_x", harnessId: s.harness.id, model: "m", workspaceId: s.context.workspaceId, at: new Date() },
      ...{ agentId: s.clerk.id, agentName: "Clerk", costMicros },
      ...{ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 1 },
    });
  await spend("call_job", runId, 3_000);
  await spend("call_decider", consult!.consultRunId!, 2_000);
  await spend("call_other", "run_other", 9_000);
  expect(await jobSpent(s.context.db, { runId, source: "agent" }, "step_x")).toBe(5_000);
  // Once the Job's limit has no room, the decider's calls are held too, whatever its own limit.
  const { id: stepId } = await launchedStep(s.context.db, consult!.consultRunId!);
  const gate = () => s.context.db.transaction((tx) => decide(tx, stepId, { tokens: 0, cap: 1, model: "m", keyTag: "none:workspace" }, "cloud_1"));
  expect((await gate()).kind).toBe("go");
  // While the Job has no limit per Job (on its person's subscription), the decision Job keeps its own.
  const { id: jobStep } = await launchedStep(s.context.db, runId);
  const placement = (await s.context.db.select({ p: stepRuns.placement }).from(stepRuns).where(eq(stepRuns.id, jobStep)))[0]!.p;
  await s.context.db
    .update(stepRuns)
    .set({ placement: { kind: "personal", enrollmentId: "enr_x", actorId: s.context.ownerId } })
    .where(eq(stepRuns.id, jobStep));
  await s.context.db.update(runs).set({ jobLimitCents: 0 }).where(eq(runs.id, consult!.consultRunId!));
  expect(await gate()).toMatchObject({ kind: "held", hold: "jobLimit" });
  expect(await jobLimitOf(s.context.db, stepId)).toEqual({ limitMicros: 0, spentMicros: 2_000 });
  await s.context.db.update(runs).set({ jobLimitCents: null }).where(eq(runs.id, consult!.consultRunId!));
  await s.context.db.update(stepRuns).set({ placement }).where(eq(stepRuns.id, jobStep));
  await s.context.db.update(runs).set({ jobLimitCents: 0 }).where(eq(runs.id, runId));
  expect(await gate()).toMatchObject({ kind: "held", hold: "jobLimit" });
  // And a CLI session's report, and a release, read it the same way.
  expect(await callHeld(s.context.db, stepId, 1)).toMatchObject({ hold: "jobLimit" });
  // The limit its pause names is that Job's, the one to raise.
  expect(await jobLimitOf(s.context.db, stepId)).toEqual({ limitMicros: 0, spentMicros: 5_000 });
  // Held there, it is offered in the Inbox as that Job's trigger reaching its limit: the one to raise, also when only that trigger's items are read.
  await s.context.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "resume", paused: "jobLimit" } })
    .where(eq(stepRuns.id, stepId));
  const held = [
    expect.objectContaining({ stepId, runId, source: expect.objectContaining({ kind: "trigger", triggerId: go.id }), limitCents: 0, spentMicros: 5_000 }),
  ];
  expect(await heldBy(s.context.db, stepId)).toMatchObject({ hold: "jobLimit" });
  expect(await members(s.context.db, s.context.workspaceId)).toEqual(held);
  expect(await members(s.context.db, s.context.workspaceId, new Date(), { kind: "trigger", triggerId: go.id })).toEqual(held);
  // Its Job is told to decide with its tool, outside the question's data.
  expect(JSON.stringify((await s.runOf(consult!.consultRunId!)).def)).toContain("Only decide_check decides");
});

test("one place says which Job pays and holds for a decision Job: spending reads nothing else of decisions", async () => {
  // Every limit, spend, hold, release and Inbox read takes its step from `stepsWhere`, which names the paying Job (`payingJob`);
  // only the spend that Job counts and the Inbox's filter by trigger read decisions besides.
  const { readdirSync, readFileSync } = await import("node:fs");
  const dir = new URL("../spending/", import.meta.url);
  const reading = readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && readFileSync(new URL(f, dir), "utf8").includes("decides"))
    .sort();
  expect(reading).toEqual(["job-items.ts", "reservations.ts", "scopes.ts"]);
});

test("a decider whose own triggers name a decider doesn't look: its person is asked at once, told why", async () => {
  const s = await setup();
  const go = await s.trigger({ passes: { ...passes, decider: s.reviewer.id } });
  // Saved before the leaves rule refused it: checked again at use.
  const own = await s.trigger({ passes }, s.reviewer.id);
  await s.context.db
    .update(triggers)
    .set({ doneWhen: { passes: { ...passes, decider: s.clerk.id } } })
    .where(eq(triggers.id, own.id));
  s.adapter.checkReply = async () => ({ sha: "b".repeat(40), exitCode: 1, durationMs: 9 });
  const { q, consult } = await s.outOfTries(go.id);
  expect(consult).toBeUndefined();
  expect(await s.text(q.id)).toContain(DECISION_LINES.refused("Reviewer", "Its own Jobs hand their decisions to an agent."));
  expect(await s.told(q.id)).toBe(true);
});

test("a decider gone private decides nothing, and the next Job's Question names no decider", async () => {
  const s = await setup();
  const go = await s.trigger({ passes: { ...passes, decider: s.reviewer.id } });
  s.adapter.checkReply = async () => ({ sha: "b".repeat(40), exitCode: 1, durationMs: 9 });
  const open = await s.outOfTries(go.id);
  await s.context.db.update(agents).set({ access: "private" }).where(eq(agents.id, s.reviewer.id));
  expect(await s.decideCheck(open.consult!.consultRunId!, { decision: "sendBack", text: "x" })).toEqual({ ok: false, error: DECISION_REFUSALS.takenBack });
  expect((await s.context.db.select().from(questions).where(eq(questions.id, open.q.id)))[0]!.status).toBe("pending");
  const next = await s.outOfTries(go.id);
  expect(next.consult).toBeUndefined();
  expect(await s.text(next.q.id)).not.toContain("Reviewer");
});

test("a decision its consult may no longer deliver is refused before it writes: the Question is its person's, told why", async () => {
  const s = await setup();
  const go = await s.trigger({ passes: { ...passes, decider: s.reviewer.id } });
  s.adapter.checkReply = async () => ({ sha: "b".repeat(40), exitCode: 1, durationMs: 9 });
  const { runId, q, consult } = await s.outOfTries(go.id);
  // Clerk may no longer consult Reviewer.
  await s.context.db.delete(agentConsults).where(eq(agentConsults.agentId, s.clerk.id));
  expect(await s.decideCheck(consult!.consultRunId!, { decision: "sendBack", text: "The fixture is stale." })).toMatchObject({ ok: false });
  expect((await s.context.db.select().from(questions).where(eq(questions.id, q.id)))[0]!.status).toBe("pending");
  expect(await s.text(q.id)).toContain("Reviewer couldn't look at this: ");
  expect((await s.runOf(runId)).proof).not.toMatchObject([{ sentBack: expect.anything() }]);
  // Its Job ends there: nothing left for it to decide.
  await vi.waitFor(async () => expect(["running", "waiting", "queued"]).not.toContain((await s.runOf(consult!.consultRunId!)).status));
  expect(await s.told(q.id)).toBe(true);
});

test("an agent whose Job wrote the event that started the work doesn't decide on it", async () => {
  const s = await setup();
  const go = await s.trigger({ passes: { ...passes, decider: s.reviewer.id } });
  const own = await call(
    router.triggers.create,
    { agentId: s.reviewer.id, name: "Own", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const writer = (await call(router.jobs.start, { triggerId: own.id }, { context: s.context })).runId;
  await s.context.db.insert(events).values({
    id: "evt_write",
    workspaceId: s.context.workspaceId,
    tableId: "tbl_1",
    rowId: "row_1",
    operation: "updated",
    changedFieldIds: [],
    before: {},
    after: {},
    actor: { type: "job", runId: writer },
    processedAt: new Date(),
  });
  s.adapter.checkReply = async () => ({ sha: "b".repeat(40), exitCode: 1, durationMs: 9 });
  const runId = (await call(router.jobs.start, { triggerId: go.id }, { context: s.context })).runId;
  await s.context.db
    .update(runs)
    .set({ cause: { kind: "event", eventId: "evt_write", depth: 1 } })
    .where(eq(runs.id, runId));
  await s.emit((await launchedStep(s.context.db, runId)).sessionId, { type: "cli-session", cliSessionId: "cli_x" });
  await s.end(runId);
  await vi.waitFor(async () => expect((await s.runOf(runId)).status).toBe("waiting"));
  const [q] = await s.context.db
    .select()
    .from(questions)
    .where(and(eq(questions.runId, runId), eq(questions.kind, "question")));
  expect(await s.text(q!.id)).toContain(DECISION_LINES.tookPart("Reviewer"));
});

test("a trigger's decider changed is checked again, and the one it replaced stops deciding", async () => {
  const s = await setup();
  const go = await s.trigger({ passes: { ...passes, decider: s.reviewer.id } });
  s.adapter.checkReply = async () => ({ sha: "b".repeat(40), exitCode: 1, durationMs: 9 });
  const open = await s.outOfTries(go.id);
  // Never the trigger's own agent.
  await expect(call(router.triggers.update, { id: go.id, doneWhen: { passes: { ...passes, decider: s.clerk.id } } }, { context: s.context })).rejects.toThrow();
  const third = await call(router.agents.create, { name: "Third", harnessId: s.harness.id, systemPrompt: "" }, { context: s.context });
  await call(router.triggers.update, { id: go.id, doneWhen: { passes: { ...passes, decider: third.id } } }, { context: s.context });
  expect(await s.text(open.q.id)).toContain(DECISION_LINES.takenBack("Reviewer"));
  expect(await s.decideCheck(open.consult!.consultRunId!, { decision: "leave", text: "x" })).toMatchObject({ ok: false });
  // Made private, it keeps no decider: its person clears it first.
  await expect(call(router.triggers.update, { id: go.id, access: "private" }, { context: s.context })).rejects.toMatchObject({
    data: { key: "triggers.invalid.deciderPrivate" },
  });
  expect((await s.context.db.select().from(triggers).where(eq(triggers.id, go.id)))[0]!.access).toBe("workspace");
});

test("the decider's question says what failed, and its line changes only in a choice that still says it; an archive never carries it", () => {
  const check: JobCheckProof = {
    kind: "check",
    requestId: "r",
    runnerId: null,
    repository: passes.repository,
    branch: passes.branch,
    sha: null,
    passed: false,
    startedAt: "",
    at: null,
  };
  const ask = (c: Partial<JobCheckProof>, claims: string[] = []) =>
    decisionText({ passes, check: { ...check, ...c }, used: 2, agent: "Clerk", claims }, "run_1", 2);
  expect(ask({})).toContain("failed (exit code 0) on commit unknown of fix/login after 2 tries");
  expect(ask({ timedOut: true })).toContain("went past its time limit (20 min)");
  const github = ask({ github: { until: "" }, output: "build", sha: "c".repeat(40) }, ["I ran the tests."]);
  expect(github).toContain("passed, but GitHub's checks on it failed on commit ccccccc");
  expect(github).toContain("The checks that failed:");
  expect(github).toContain("What Clerk says it checked");
  expect(ask({ output: "boom" })).toContain("The end of its output:");

  const choice = {
    payload: {
      kind: "choice" as const,
      questions: [{ header: "h", question: "Its check fails. Reviewer is looking at this.", options: [], multiSelect: false }],
    },
  };
  expect(withLine(choice, "Reviewer is looking at this.", null)).toMatchObject({ questions: [{ question: "Its check fails." }] });
  expect(withLine(choice, "Critic is looking at this.", "x")).toBeNull();
  expect(withLine({ payload: { kind: "consult", agentId: "a", question: "q" } }, "Reviewer is looking at this.", null)).toBeNull();

  expect(withoutDecider({ ...passes, decider: "agent_x" })).toEqual(passes);
});
