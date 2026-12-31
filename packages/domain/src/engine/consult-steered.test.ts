import { call } from "@orpc/server";
import { type HarnessEvent, STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agentConsults, agents, audit, questions, roots, runners, runs, stepRuns } from "../db/schema.ts";
import { ownInbox } from "../questions/own-inbox.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { CONSULTED_FAILED, consultProblem, STEERED } from "./consults.ts";
import { STEERED_ON_CLI } from "./errors.ts";
import { Engine } from "./engine.ts";
import { JOB_STEP } from "./job-def.ts";
import { markSteered, type SteerKind } from "./steering.ts";
import { FakeAdapter } from "./test-support.ts";

// A steered Job consults nobody, unless only consults steered it and its agent keeps its own settings (`consultProblem`):
// its question is outside text for the Job made for it, which starts steered unless its own agent meets the same rule
// (`Consulting.openConsult`), and only that Job answers it (`ownInbox`).

/** A → B → C → D, each with `configure` and allowed to consult the next, on one runner harness. */
async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  await context.db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, runnerId));
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = (name: string) => call(router.agents.create, { name, harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context });
  const chain = [await agent("A"), await agent("B"), await agent("C"), await agent("D")];
  for (const [i, a] of chain.slice(0, -1).entries()) {
    await context.db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, a.id));
    await context.db.insert(agentConsults).values({ agentId: a.id, consultedId: chain[i + 1]!.id });
  }
  /** What a person sets on the agent's page (`agents.setConsultSteering`, tested in `steering.test.ts`). */
  const keeps = (agentId: string, keepsOwnSettings: boolean) => context.db.update(agents).set({ keepsOwnSettings }).where(eq(agents.id, agentId));
  const button = async (agentId: string) =>
    (await call(router.triggers.create, { agentId, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } }, { context })).id;
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter);
  onTestFinished(() => engine.stop());
  let seq = 0;
  const emit = async (sessionId: string, event: HarnessEvent) => {
    const [step] = await context.db.select({ runnerId: stepRuns.runnerId }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
    await engine.onHarnessEvent(sessionId, event, { runnerId: step!.runnerId!, seq: ++seq });
  };
  /** The run's session once started, and the start it was sent. */
  const started = (runId: string) =>
    vi.waitFor(async () => {
      const [step] = await context.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)));
      const sent = adapter.starts.find((s) => s.start.sessionId === step?.sessionId);
      if (!sent) throw new Error("not started");
      return { sessionId: step!.sessionId!, steered: !!sent.start.steered };
    });
  const start = async (agentId: string) => {
    const runId = await engine.startJob(await button(agentId), context.ownerId);
    return { runId, ...(await started(runId)) };
  };
  let asked = 0;
  const consult = async (sessionId: string, agentId: string) => {
    const questionId = `rq${++asked}`;
    await emit(sessionId, { type: "question", questionId, payload: { kind: "consult", agentId, question: "Which plan?" } });
    return (await context.db.select().from(questions).where(eq(questions.runnerQuestionId, questionId)))[0]!;
  };
  const consulted = (questionId: string) =>
    vi.waitFor(async () => {
      const [row] = await context.db.select().from(questions).where(eq(questions.id, questionId));
      if (!row?.consultRunId) throw new Error("no consulted run yet");
      return row.consultRunId;
    });
  const question = async (id: string) => (await context.db.select().from(questions).where(eq(questions.id, id)))[0]!;
  const run = async (id: string) => (await context.db.select().from(runs).where(eq(runs.id, id)))[0]!;
  const steer = (runId: string, kind: SteerKind = "consult-answer", byConsult = kind === "consult-answer") =>
    context.db.transaction((tx) => markSteered(tx, runId, kind, {}, byConsult));
  /** A consult's answer once settled, whichever session of its asker it then goes to. */
  const settled = (questionId: string) =>
    vi.waitFor(async () => {
      const row = await question(questionId);
      if (row.status !== "answered") throw new Error("not answered yet");
      return row.answer;
    });
  const answered = (sessionId: string) =>
    vi.waitFor(() => {
      const got = adapter.answers.filter(([s]) => s === sessionId);
      if (!got.length) throw new Error("not answered yet");
      return got.map(([, , a]) => a);
    });
  return { context, runnerId, chain, keeps, settled, engine, emit, start, started, consult, consulted, question, run, steer, answered };
}

test.each([1, 2, 3])("a consulted Job whose agent keeps asking starts steered, at level %i of a chain whose askers keep their own settings", async (level) => {
  const s = await setup();
  for (const [i, a] of s.chain.entries()) await s.keeps(a.id, i < level);
  const a = await s.start(s.chain[0]!.id);
  await s.steer(a.runId);
  let asker = a;
  for (let i = 1; i <= level; i++) {
    const q = await s.consult(asker.sessionId, s.chain[i]!.id);
    const runId = await s.consulted(q.id);
    const job = await s.run(runId);
    // Steered before it started, by the question, with the asker's consult-only flag: its own Audit row says so.
    expect(job, `level ${i}`).toMatchObject({ steeredByConsult: true });
    expect(job.steeredAt, `level ${i}`).not.toBeNull();
    const [row] = await s.context.db
      .select({ details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, "job.steered"), eq(audit.jobId, runId)));
    expect(row?.details).toEqual({ reason: "consult-question", questionId: q.id });
    const session = await s.started(runId);
    // Only the agent that keeps asking starts steered; one that keeps its own settings starts as its harness says.
    expect(session.steered, `level ${i}`).toBe(i === level);
    asker = { runId, ...session };
  }
  // And it consults nobody.
  if (level < 3) expect(await consultProblem(s.context.db, asker.runId, s.chain[level + 1]!.id)).toBe(STEERED);
});

test.each(["trial", "plugins-discover", "skill-search", "community-skill", "check-output", "release-notes"] as const)(
  "a Job steered by %s consults nobody, even if its agent keeps its own settings",
  async (kind) => {
    const s = await setup();
    await s.keeps(s.chain[0]!.id, true);
    const a = await s.start(s.chain[0]!.id);
    await s.steer(a.runId, kind);
    const q = await s.consult(a.sessionId, s.chain[1]!.id);
    expect(await s.settled(q.id)).toEqual({ kind: "consult", outcome: "failed", text: STEERED });
    expect((await s.question(q.id)).consultRunId).toBeNull();
    // Consult-only first, then other outside text: the same.
    const b = await s.start(s.chain[0]!.id);
    await s.steer(b.runId);
    await s.steer(b.runId, kind);
    expect(await consultProblem(s.context.db, b.runId, s.chain[1]!.id)).toBe(STEERED);
  },
);

test("a Job steered by consults alone consults nobody when its agent keeps asking, or keeps its own settings without configure", async () => {
  const s = await setup();
  const a = await s.start(s.chain[0]!.id);
  await s.steer(a.runId);
  const q = await s.consult(a.sessionId, s.chain[1]!.id);
  expect(await s.settled(q.id)).toEqual({ kind: "consult", outcome: "failed", text: STEERED });
  expect((await s.question(q.id)).consultRunId).toBeNull();
  // Read at the ask: kept, it may; kept on an agent that lost `configure`, it may not.
  await s.keeps(s.chain[0]!.id, true);
  expect(await consultProblem(s.context.db, a.runId, s.chain[1]!.id)).toBeNull();
  await s.context.db
    .update(agents)
    .set({ bundles: ["data"] })
    .where(eq(agents.id, s.chain[0]!.id));
  expect(await consultProblem(s.context.db, a.runId, s.chain[1]!.id)).toBe(STEERED);
});

test("a steered Job's question is in no inbox but its own Job's; an unsteered one's is in its agent's other Jobs'", async () => {
  const s = await setup();
  await s.keeps(s.chain[0]!.id, true);
  const steered = await s.start(s.chain[0]!.id);
  await s.steer(steered.runId);
  const plain = await s.start(s.chain[0]!.id);
  const fromSteered = await s.consult(steered.sessionId, s.chain[1]!.id);
  const fromPlain = await s.consult(plain.sessionId, s.chain[1]!.id);
  await s.consulted(fromSteered.id);
  await s.consulted(fromPlain.id);
  const other = await s.start(s.chain[1]!.id);
  expect((await ownInbox(s.context.db, other.runId))!.map((i) => i.q.id)).toEqual([fromPlain.id]);
  expect(await ownInbox(s.context.db, other.runId, fromSteered.id)).toEqual([]);
});

test("the answer of a steered consulted Job steers its asker as now: consult-only stays so, other outside text widens it", async () => {
  const s = await setup();
  for (const a of s.chain) await s.keeps(a.id, true);
  const a = await s.start(s.chain[0]!.id);
  await s.steer(a.runId);
  const q = await s.consult(a.sessionId, s.chain[1]!.id);
  const b = await s.started(await s.consulted(q.id));
  await s.emit(b.sessionId, { type: "result", text: "Plan B." });
  expect(await s.answered(a.sessionId)).toEqual([{ kind: "consult", outcome: "answered", text: "Plan B." }]);
  expect(await s.run(a.runId)).toMatchObject({ steeredByConsult: true });
  // A consulted Job that read other outside text passes that on.
  const again = await s.consult(a.sessionId, s.chain[1]!.id);
  const bId = await s.consulted(again.id);
  const b2 = await s.started(bId);
  await s.steer(bId, "plugins-discover");
  await s.emit(b2.sessionId, { type: "result", text: "Plan C." });
  await vi.waitFor(async () => expect((await s.question(again.id)).status).toBe("answered"));
  expect(await s.run(a.runId)).toMatchObject({ steeredByConsult: false });
  const reasons = await s.context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "job.steered"), eq(audit.jobId, a.runId)));
  expect(reasons.map((r) => (r.details as { reason: string }).reason)).toEqual(["consult-answer", "consult-answer"]);
});

test.each([true, false])("a held consult of a steered Job is checked again as it opens: its agent keeps its own settings, %s", async (kept) => {
  const s = await setup();
  await s.keeps(s.chain[0]!.id, true);
  const a = await s.start(s.chain[0]!.id);
  await s.steer(a.runId);
  const { rootId } = await s.run(a.runId);
  await s.context.db.update(roots).set({ state: "paused" }).where(eq(roots.id, rootId!));
  const q = await s.consult(a.sessionId, s.chain[1]!.id);
  expect(await s.question(q.id)).toMatchObject({ status: "pending", consultRunId: null });
  await s.keeps(s.chain[0]!.id, kept);
  await s.context.db.update(roots).set({ state: "going" }).where(eq(roots.id, rootId!));
  await s.engine.redrain();
  if (!kept) {
    expect(await s.settled(q.id)).toEqual({ kind: "consult", outcome: "failed", text: STEERED });
    expect((await s.question(q.id)).consultRunId).toBeNull();
    return;
  }
  const runId = await s.consulted(q.id);
  expect((await s.run(runId)).steeredAt).not.toBeNull();
  expect((await s.started(runId)).steered).toBe(true);
});

test("a consulted agent that keeps asking, on a runner too old for steered starts, fails at its start as a trial does", async () => {
  const s = await setup();
  await s.keeps(s.chain[0]!.id, true);
  const a = await s.start(s.chain[0]!.id);
  await s.steer(a.runId);
  await s.context.db
    .update(runners)
    .set({ protocolVersion: STEERED_START_PROTOCOL - 1 })
    .where(eq(runners.id, s.runnerId));
  const q = await s.consult(a.sessionId, s.chain[1]!.id);
  const runId = await s.consulted(q.id);
  await vi.waitFor(async () => expect(await s.run(runId)).toMatchObject({ status: "failed", error: STEERED_ON_CLI }));
  expect(await s.settled(q.id)).toEqual({ kind: "consult", outcome: "failed", text: CONSULTED_FAILED });
});
