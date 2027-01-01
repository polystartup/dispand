import { addresseeOf } from "./addressee.ts";
import { inheritLimits } from "../access/limit-writes.ts";
import { type Answer, TEXT } from "@dispand/runner-protocol";
import { and, eq, inArray, isNotNull, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, type AnsweredBy, type JobCause, questions, runs, type RunTrigger, stepRuns } from "../db/schema.ts";
import { withdrawProposal } from "../platform/proposals.ts";
import { ownInbox } from "../questions/own-inbox.ts";
import { meter, spanEvent } from "../telemetry/index.ts";
import { storableText } from "../text.ts";
import { agentName, CONSULTED_FAILED, consultEnd, consultProblem, deliveryProblem, failed, lockConsults, STEERING_ON_CLI } from "./consults.ts";
import { ACTIVE_RUN, waitingConsult } from "./discovery.ts";
import { EngineError, stoppedByHand } from "./errors.ts";
import { recordInteractions } from "./interactions.ts";
import { consultOutputs } from "./job-def.ts";
import { refusedRun } from "./roots.ts";
import { type firstHop, REFUSED_TEXT } from "./routing.ts";
import { REFUSES_NONE, refusedOf, type Refused } from "./slots.ts";
import { isManagersOnly, markManagersOnly } from "./managers-mark.ts";
import { markSteered, takesSteering } from "./steering.ts";
import { lockAgents, lockRoot, lockRun, lockRuns, rootGoingLocked } from "./step-rows.ts";
import {
  DECISION_LINES,
  DECISION_MINUTES,
  DECISION_REFUSALS,
  type DecideCheck,
  deciderFor,
  deciderProblem,
  decisionQuestion,
  withLine,
} from "./check-decider.ts";
import { sendBack } from "./check-tries.ts";
import { newId } from "../ids.ts";
import { isRunBound, type Out, type QuestionRow, questionView, runBound, type RunRow, type StepRow } from "./views.ts";

const counts = meter("engine");

/** Why a Job was stopped, as its `job.failed` Audit row says: a person, a declined checkpoint, a consult taken back, its conversation's person gone, its workspace moved. */
/** Why a Job ended failed, in its Audit row; `result-missing`: it ended without what its trigger's check asks for (`done-when.ts`); `case-change`: a case run at its first proposed change or question; `decided`: a decider's Job that decided, which ends succeeded instead. */
export type StopReason = "case-change" | "stopped" | "stopped-checkpoint" | "consult-revoked" | "stopped-left" | "stopped-move" | "result-missing" | "decided";

/** What consults call on the engine and its parts, looked up when called. */
type Host = {
  publish(out: Out[]): void;
  settled(out: Out[]): void;
  createJob(
    tx: Tx,
    input: { ownerId: string | null; agentId: string; cause: JobCause; firing: RunTrigger; rootId?: string; startedBy?: string },
  ): Promise<string>;
  announceCheckpoints(): Promise<void>;
  toSession(tx: Tx, q: QuestionRow, out: Out[]): Promise<StepRow | null>;
  stopIn(tx: Tx, runId: string, out: Out[], reason?: StopReason): Promise<StepRow[]>;
};

/**
 * The consulted agent of a consult row, for its Audit rows: its id only when it names an agent of
 * the asking run's workspace, since the asking agent wrote it.
 */
async function consultedAgent(tx: Tx, q: QuestionRow): Promise<{ agentId?: string }> {
  if (q.payload.kind !== "consult") return {};
  const [row] = await tx
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(runs, and(eq(runs.id, q.runId), eq(runs.workspaceId, agents.workspaceId)))
    .where(eq(agents.id, q.payload.agentId));
  return row ? { agentId: row.id } : {};
}

/** Why an agent's answer to consult `q` can't reach its asker: its delivery's refusal, or steering a Job whose CLI can't take it. */
async function answerProblem(tx: Tx, q: QuestionRow, answeredBy: AnsweredBy, steering: boolean): Promise<string | null> {
  return (await deliveryProblem(tx, { ...q, answeredBy })) ?? (steering && !(await takesSteering(tx, q.runId)) ? STEERING_ON_CLI : null);
}
/** A consult was asked, in `tx`: its Audit row (the consulted agent, never its question) and its metric. */
async function consultAsked(tx: Tx, row: QuestionRow) {
  await recordAudit(tx, {
    ownerId: row.ownerId,
    actor: { type: "job", runId: row.runId },
    jobId: row.runId,
    action: "consult.asked",
    resource: { type: "consult", id: row.id },
    details: await consultedAgent(tx, row),
  });
  counts.counter("dispand.consults.asked").add(1);
}

/** A consult ended, in `tx`: how, and how long its asker waited (never its question or its answer). `by`: the consulted Job that answered. */
async function consultEnded(tx: Tx, q: QuestionRow, outcome: "answered" | "refused" | "failed" | "stopped", by?: AnsweredBy | null) {
  await recordAudit(tx, {
    ownerId: q.ownerId,
    actor: { type: "job", runId: by?.type === "agent" ? by.runId : q.runId },
    jobId: q.runId,
    action: "consult.ended",
    resource: { type: "consult", id: q.id },
    result: outcome === "answered" ? "ok" : outcome === "refused" ? "refused" : "failed",
    details: {
      ...(await consultedAgent(tx, q)),
      ...(q.consultRunId ? { consultedJobId: q.consultRunId } : {}),
      outcome,
    },
  });
  counts.counter("dispand.consults.ended").add(1, { "dispand.consult.outcome": outcome });
  counts
    .histogram("dispand.consult.wait", { unit: "ms", description: "From a consult to its answer, or its end" })
    .record(Date.now() - q.createdAt.getTime(), { "dispand.consult.outcome": outcome });
}

/**
 * A consult's answer recorded and not delivered yet, whose right was taken back since: replaced by
 * the reason, for good, in `tx`; a consulted Job's answer is audited as its end (`consult.ended`,
 * stopped), while a failure or refusal ended it with its own row already. Null when nothing
 * changed: not answered, delivered meanwhile, or the reason is already its answer.
 */
export async function takeBackAnswer(tx: Tx, questionId: string, problem: string): Promise<QuestionRow | null> {
  const reason = failed(problem);
  const [before] = await tx.select({ answer: questions.answer }).from(questions).where(eq(questions.id, questionId)).for("update");
  // Compared in the update, on the row as it is once locked: of two that take one answer back, only the first writes.
  const [replaced] = await tx
    .update(questions)
    .set({ answer: reason })
    .where(and(eq(questions.id, questionId), eq(questions.status, "answered"), isNull(questions.deliveredAt), ne(questions.answer, reason)))
    .returning();
  if (!replaced) return null;
  const q = runBound(replaced);
  if (before?.answer?.kind === "consult" && before.answer.outcome === "answered") await consultEnded(tx, q, "stopped");
  return q;
}

/**
 * Whether an answer of the Job `by` steers the Job that asked: an answer from a Job whose snapshot
 * lacks `configure` reaching one whose snapshot has it, or any answer of a steered Job. On one side
 * of `configure` an answer steers nobody: that is the rule ordinary agents keep.
 */
async function steers(tx: Tx, askerRunId: string, by: Pick<RunRow, "snapshot" | "steeredAt">): Promise<boolean> {
  if (by.steeredAt) return true;
  const [asker] = await tx.select({ snapshot: runs.snapshot }).from(runs).where(eq(runs.id, askerRunId));
  const configures = (snapshot: RunRow["snapshot"]) => (snapshot?.bundles ?? []).includes("configure");
  return configures(asker?.snapshot ?? null) && !configures(by.snapshot);
}

/**
 * A run's consults: an ask to another agent opened as a Job of that agent (`recordAsk`,
 * `openConsult`, and `openWaitingConsults` once its root goes on), answered by that Job's end or
 * from its inbox (`answerConsult`, `answerFromInbox`, `settleConsult`), expired with its asker's
 * questions (`expire`), or ended when a right is taken back (`endConsults`).
 */
export class Consulting {
  constructor(
    private readonly db: Db,
    private readonly host: Host,
  ) {}

  /** Whether the install refuses an organization now, read at each use (`refusedOf`). */
  private get refused(): Refused {
    return refusedOf(this.db);
  }

  /**
   * The one place a recorded ask branches on whom it is to, in the transaction that recorded it:
   * an agent (a consult, opened or refused, `openConsult`), or a person outside a chat whose agent
   * may not ask one (`routed` null), answered at once with `REFUSED_TEXT`, notifying nobody.
   */
  async recordAsk(tx: Tx, row: QuestionRow, routed: Awaited<ReturnType<typeof firstHop>> | undefined, out: Out[]): Promise<void> {
    if (row.kind === "consult") {
      await consultAsked(tx, row);
      await this.openConsult(tx, row, out);
      return;
    }
    if (routed !== null || row.payload.kind !== "choice") return;
    const answer: Answer = { kind: "choice", answers: Object.fromEntries(row.payload.questions.map((q) => [q.question, REFUSED_TEXT])) };
    const [refused] = await tx
      .update(questions)
      .set({ status: "answered", answer, answeredAt: new Date(), answeredBy: { type: "nobody" } })
      .where(and(eq(questions.id, row.id), eq(questions.status, "pending")))
      .returning();
    if (!refused) return;
    const q = runBound(refused);
    await recordAudit(tx, {
      ownerId: q.ownerId,
      actor: { type: "job", runId: q.runId },
      jobId: q.runId,
      action: "question.refused",
      resource: { type: "question", id: q.id },
      result: "refused",
      details: { reason: "escalation_disabled" },
    });
    await this.sendAnswer(tx, q, out);
  }

  /** A question answered by nobody in the transaction that recorded it, told its session. */
  async sendAnswer(tx: Tx, q: QuestionRow, out: Out[]): Promise<void> {
    const step = await this.host.toSession(tx, q, out);
    // It holds a slot: its answer goes once `tx` commits, as a refused consult's does (`settleConsult`).
    if (step) {
      await tx
        .update(stepRuns)
        .set({ pendingAction: { kind: "deliver" } })
        .where(eq(stepRuns.id, step.id));
      out.push({ type: "slot", runId: step.runId, stepId: step.id });
    }
  }

  /**
   * A consult was asked, in the transaction that recorded its row: refused (answered `failed` at
   * once, with no Job), left pending while its root is paused (`goOn` opens it) or its organization
   * refused (`redrain`), or its consulted Job is made, in the asking Job's root, and starts once `tx` commits.
   */
  private async openConsult(tx: Tx, q: QuestionRow, out: Out[]): Promise<void> {
    if (q.payload.kind !== "consult") return;
    const consultedId = q.payload.agentId;
    const problem =
      q.decides !== null && (await deciderFor(tx, q.runId))?.agentId !== consultedId
        ? "the trigger no longer names it."
        : q.decides !== null && q.answerBy && q.answerBy <= new Date()
          ? "its time to decide ran out first."
          : await consultProblem(tx, q.runId, consultedId, { decision: q.decides !== null });
    if (problem) {
      await this.settleConsult(tx, q.id, failed(problem), out, { by: null, outcome: "refused" });
      return;
    }
    const [asker] = await tx.select().from(runs).where(eq(runs.id, q.runId));
    const root = await lockRoot(tx, asker!.rootId!);
    // Its organization refused: it waits as for a paused root, opened once allowed (`redrain`), and checked again then.
    if (root?.state !== "going" || (await refusedRun(tx, q.runId, this.refused))) return;
    // Allowed and opened: it is in the consulted agent's inbox from now on (`questions/inbox.ts`), which is told.
    const [addressed] = await tx.update(questions).set({ addresseeAgentId: consultedId }).where(eq(questions.id, q.id)).returning();
    out.push({ type: "question", question: questionView(runBound(addressed!)) });
    const askingAgent = asker!.snapshot?.name ?? (await agentName(tx, asker!.agentId!));
    let runId: string;
    try {
      runId = await this.host.createJob(tx, {
        ownerId: q.ownerId,
        agentId: consultedId,
        cause: { kind: "consult", questionId: q.id, jobId: q.runId, depth: (asker!.cause?.depth ?? 0) + 1 },
        firing: {
          type: "consult",
          questionId: q.id,
          outputs: consultOutputs({ question: q.payload.question, askingAgent }),
          ...(q.decides ? { decides: true as const } : {}),
        },
        rootId: asker!.rootId!,
        startedBy: q.runId,
      });
    } catch (err) {
      if (!(err instanceof EngineError)) throw err;
      await this.settleConsult(tx, q.id, failed(`The consulted Job couldn't be created: ${err.message}`), out, { by: null, outcome: "failed" });
      return;
    }
    await tx.update(questions).set({ consultRunId: runId }).where(eq(questions.id, q.id));
    // A decision's question carries the check's output, the repository's words; a steered asker's question is outside text for the
    // Job made for it. Either is marked before it starts, as an answer passes it on.
    if (q.decides) await markSteered(tx, runId, "check-output", { questionId: q.id });
    else if (asker!.steeredAt) await markSteered(tx, runId, "consult-question", { questionId: q.id }, asker!.steeredByConsult);
    out.push({ type: "job", runId });
  }

  /**
   * The consulted run ended, in the transaction that ended it: its consult is answered with its
   * result, or with why it has none; or with why the asker may no longer have it, when a right
   * was taken back since.
   */
  async answerConsult(tx: Tx, run: RunRow, out: Out[]): Promise<void> {
    if (run.trigger.type !== "consult") return;
    const [q] = await tx
      .select()
      .from(questions)
      .where(and(eq(questions.id, run.trigger.questionId), eq(questions.status, "pending")));
    if (!q) return;
    const end = await consultEnd(tx, run);
    await this.deliverConsult(tx, runBound(q), end, out, {
      by: run,
      outcome: end.outcome === "answered" ? "answered" : stoppedByHand(run) ? "stopped" : "failed",
    });
  }

  /**
   * The one way a consult is answered by a Job of the consulted agent, its own Job's end
   * (`answerConsult`) or another Job's `questions_answer`: with why the asker may no longer have
   * it when a right was taken back since, else `answer`, as that Job's. An answer that steers the
   * asker (`steers`) marks it steered as it is recorded, or is refused where its session can't run
   * steered (`takesSteering`). An answer of a managers' record makes its asker one (`markManagersOnly`). False when it no longer waited.
   */
  private async deliverConsult(
    tx: Tx,
    q: QuestionRow,
    answer: Extract<Answer, { kind: "consult" }>,
    out: Out[],
    { by, outcome }: { by: Pick<RunRow, "id" | "agentId" | "snapshot" | "steeredAt" | "steeredByConsult">; outcome: "answered" | "failed" | "stopped" },
  ): Promise<boolean> {
    const across = await steers(tx, q.runId, by);
    // Across the line only an answer carries the consulted Job's words: a failure's reason may be its runner's, so it is told in Dispand's.
    const given = across && outcome === "failed" ? failed(CONSULTED_FAILED) : answer;
    const steering = across && given.outcome === "answered";
    const answeredBy: AnsweredBy = { type: "agent", agentId: by.agentId!, runId: by.id, name: by.snapshot?.name ?? (await agentName(tx, by.agentId!)) };
    const problem = await answerProblem(tx, q, answeredBy, steering);
    // What a managers' record says may hold what it read: its asker becomes one before it is told.
    if (!problem && (await isManagersOnly(tx, by.id))) await markManagersOnly(tx, q.runId, { questionId: q.id, consultedJobId: by.id });
    // And what it used: whoever reads the asker then needs access to each.
    if (!problem) await inheritLimits(tx, q.runId, by.id);
    return this.settleConsult(tx, q.id, problem ? failed(problem) : given, out, {
      by: answeredBy,
      outcome: problem && outcome === "answered" ? "failed" : outcome,
      // Only a consulted agent's words, unless the answering Job read other outside text: then it steers as that text did.
      ...(steering && !problem ? { steered: { jobId: by.id, byConsult: !by.steeredAt || by.steeredByConsult } } : {}),
    });
  }

  /**
   * A Job of the consulted agent answers an item of its own inbox (`questions_answer`): the
   * consult is answered as that Job's, then the Job started for it, still going, stops, all in one
   * transaction. Of this and that Job's own end, the first settles it and the second finds nothing
   * waiting. False when the item isn't in the Job's inbox (`ownInbox`) or no longer waits.
   */
  async answerFromInbox(runId: string, questionId: string, text: string): Promise<boolean> {
    const out: Out[] = [];
    const done = await this.db.transaction(async (tx) => {
      const [seen] = (await ownInbox(tx, runId, questionId)) ?? [];
      if (!seen) return false;
      // Its asker, then the Job started for it (`lockRun`), then the consult: the order that Job's end takes them in
      // (`answerConsult`). Checked again under the asker's lock: a checkpoint reached, or a Job attached to it
      // meanwhile (`openWaitingConsults`), is seen.
      await lockRun(tx, seen.q.runId);
      const [item] = (await ownInbox(tx, runId, questionId)) ?? [];
      if (!item) return false;
      const locked = item.q.consultRunId ? await lockRun(tx, item.q.consultRunId) : undefined;
      const going = locked && ACTIVE_RUN.includes(locked.status) ? locked : undefined;
      const [answering] = await tx.select().from(runs).where(eq(runs.id, runId));
      if (
        !(await this.deliverConsult(tx, item.q, { kind: "consult", outcome: "answered", text: storableText(text.slice(0, TEXT)) }, out, {
          by: answering!,
          outcome: "answered",
        }))
      )
        return false;
      if (going) out.push({ type: "end", steps: await this.host.stopIn(tx, going.id, out) });
      return true;
    });
    this.host.settled(out);
    return done;
  }

  /**
   * Records a consult's answer (once: a row no longer pending is left as it is) and sends it on, like `answer` does in its
   * transaction. `steered`: the Job whose answer steers the asker, marked so before the answer can reach it, and whether only
   * consults' answers reached that Job (`markSteered`).
   */
  private async settleConsult(
    tx: Tx,
    questionId: string,
    answer: Answer,
    out: Out[],
    {
      by,
      outcome,
      steered,
    }: { by: AnsweredBy | null; outcome: "answered" | "refused" | "failed" | "stopped"; steered?: { jobId: string; byConsult: boolean } },
  ): Promise<boolean> {
    const [settled] = await tx
      .update(questions)
      .set({ status: "answered", answer, answeredAt: new Date(), answeredBy: by })
      .where(and(eq(questions.id, questionId), eq(questions.status, "pending")))
      .returning();
    if (!settled) return false;
    const q = runBound(settled);
    await consultEnded(tx, q, outcome, by);
    // A decision that ended with no decide_check: its person's Question says so, and is theirs alone now.
    if (q.decides)
      await this.decisionEnded(tx, q, outcome === "refused" && answer.kind === "consult" ? { kind: "refused", reason: answer.text } : { kind: "ended" }, out);
    if (steered) await markSteered(tx, q.runId, "consult-answer", { questionId: q.id, consultedJobId: steered.jobId }, steered.byConsult);
    const step = await this.host.toSession(tx, q, out);
    // It holds a slot: its answers go once `tx` commits, as a step handed one does (`handOver`).
    if (step) {
      await tx
        .update(stepRuns)
        .set({ pendingAction: { kind: "deliver" } })
        .where(eq(stepRuns.id, step.id));
      out.push({ type: "slot", runId: step.runId, stepId: step.id });
    }
    return true;
  }

  /**
   * Expires the pending questions `where` selects (a checkpoint's Approval excepted, which is its
   * root's), in `tx`. A consult that ends so, with no answer, stops its consulted run, and so on
   * down its chain of consults.
   */
  async expire(tx: Tx, where: SQL, out: Out[], stop?: StopReason): Promise<QuestionRow[]> {
    // The consulted runs first (after their askers, `lockRun`), then the consults: the order a consulted run's end takes them in (`answerConsult`).
    const consulted = await tx
      .select({ id: questions.consultRunId })
      .from(questions)
      .where(and(where, eq(questions.status, "pending"), isNull(questions.rootId)));
    const going = await lockRuns(
      tx,
      consulted.flatMap((q) => (q.id ? [q.id] : [])),
    );
    const expired = (
      await tx
        .update(questions)
        .set({ status: "expired" })
        .where(and(where, eq(questions.status, "pending"), isNull(questions.rootId)))
        .returning()
    ).filter(isRunBound);
    await recordInteractions(
      tx,
      expired.filter((q) => q.kind !== "consult"),
      "expired",
    );
    for (const q of expired) {
      if (q.proposalId) await withdrawProposal(tx, q.id);
      out.push({ type: "question", question: questionView(q) });
      // A Question about a call whose answer was lost: its Job's page stops saying a person is asked (`uncertainOf`).
      if (q.kind === "question" && q.about?.toolId) out.push({ type: "effects", runId: q.runId });
    }
    for (const q of expired) {
      if (q.kind !== "consult") continue;
      await consultEnded(tx, q, "stopped");
      if (q.decides) await this.decisionEnded(tx, q, { kind: "ended" }, out);
      // Stopped for the reason its asker was, if any (a declined checkpoint, a consult taken back).
      if (q.consultRunId && going.includes(q.consultRunId)) out.push({ type: "end", steps: await this.host.stopIn(tx, q.consultRunId, out, stop) });
    }
    return expired;
  }

  /**
   * A right was taken back from these agents (an entry removed, a mode narrowed, a bundle change
   * that breaks the `configure` rule), in the transaction that took it: every consult with one of
   * them on either side that the pair no longer allows (`deliveryProblem`), pending or answered
   * and not delivered yet, ends now with the reason. Its consulted run still going stops (and so
   * on down its chain), and an answer recorded and not delivered is replaced by the reason. What
   * it returns goes once `tx` commits (`settled`). The caller took the owner's consult lock
   * (`lockConsults`) first in `tx`.
   */
  async endConsults(tx: Tx, workspaceId: string, agentIds: string[]): Promise<Out[]> {
    const out: Out[] = [];
    const asking = tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.agentId, agentIds)));
    const ofWorkspace = tx.select({ id: runs.id }).from(runs).where(eq(runs.workspaceId, workspaceId));
    const inFlight = (
      await tx
        .select()
        .from(questions)
        .where(
          and(
            inArray(questions.runId, ofWorkspace),
            eq(questions.kind, "consult"),
            or(eq(questions.status, "pending"), and(eq(questions.status, "answered"), isNull(questions.deliveredAt))),
            or(inArray(questions.runId, asking), inArray(sql`${questions.payload}->>'agentId'`, agentIds)),
          ),
        )
    ).filter(isRunBound);
    const ended: { q: QuestionRow; problem: string }[] = [];
    for (const q of inFlight) {
      const problem = await deliveryProblem(tx, q);
      if (problem) ended.push({ q, problem });
    }
    // The askers and the runs consulted for them (`lockRuns`), then the consults: the order a consulted run's end takes them in (`answerConsult`).
    const pending = ended.flatMap(({ q }) => (q.status === "pending" ? [q] : []));
    const going = new Set(
      await lockRuns(
        tx,
        pending.flatMap((q) => [q.runId, ...(q.consultRunId ? [q.consultRunId] : [])]),
      ),
    );
    // Each stops as a person's stop does; its end answers its consult with the reason (`answerConsult`).
    for (const { consultRunId: id } of pending)
      if (id && going.has(id)) out.push({ type: "end", steps: await this.host.stopIn(tx, id, out, "consult-revoked") });
    for (const { q, problem } of ended) {
      // Decided on the row as it is now, under the run locks: one answered since the read above is replaced like one read answered.
      if (q.status === "pending" && (await this.settleConsult(tx, q.id, failed(problem), out, { by: null, outcome: "stopped" }))) continue;
      const replaced = await takeBackAnswer(tx, q.id, problem);
      if (replaced) out.push({ type: "question", question: questionView(replaced) });
    }
    if (ended.length) spanEvent("engine.consults.ended", { "dispand.consults.count": ended.length });
    return out;
  }

  /**
   * Opens the consult that lets the trigger's decider `agentId` decide the end-of-tries Question `q` first, in the transaction that
   * asked it (`RunnerChecks.ask`), and opened once that commits: its question is Dispand's (`decisionQuestion`), and it ends
   * `DECISION_MINUTES` from now (`QuestionFlow.sweepEscalations`). Refused as any consult is (`openConsult`), its person's Question says why.
   */
  async openDecision(tx: Tx, q: QuestionRow, agentId: string, out: Out[]): Promise<void> {
    const [row] = await tx
      .insert(questions)
      .values({
        id: newId("q"),
        // Whom its Job works for, as any consult of that Job: never the fallback manager its Question may go to.
        ownerId: await addresseeOf(tx, q.runId, { consult: true }),
        runId: q.runId,
        placement: "notifications",
        kind: "consult",
        route: null,
        answerBy: new Date(Date.now() + DECISION_MINUTES * 60_000),
        payload: { kind: "consult", agentId, question: await decisionQuestion(tx, q.runId, q.id) },
        status: "pending",
        decides: q.id,
      })
      .returning();
    await consultAsked(tx, runBound(row!));
    // Its run is locked, and a consult's Job is made in its root, locked first: opened once this commits (`openWaitingConsults`).
    out.push({ type: "consults", runId: q.runId });
  }

  /**
   * The deciding Job `runId` decides (`decide_check`): it sends the Job back with guidance, or leaves it to its person with a
   * reason. Read again as it lands, the Job's run locked: its Question still waiting, and its trigger still naming this agent,
   * allowed to decide. Its consult is answered as this Job's. `advance`: the Job sent back, to advance once committed.
   */
  async decide(runId: string, input: DecideCheck): Promise<{ ok: true; advance?: string } | { ok: false; error: string }> {
    const out: Out[] = [];
    const result = await this.db.transaction(async (tx): Promise<{ ok: true; advance?: string } | { ok: false; error: string }> => {
      const [me] = await tx.select().from(runs).where(eq(runs.id, runId));
      const consultId = me?.trigger.type === "consult" ? me.trigger.questionId : undefined;
      const [asked] = consultId
        ? await tx.select({ runId: questions.runId, decides: questions.decides }).from(questions).where(eq(questions.id, consultId))
        : [];
      if (!me?.agentId || !asked?.decides || !asked.runId) return { ok: false, error: DECISION_REFUSALS.notDeciding };
      // The Job decided for, then this one, then the rows: the order its end takes them in (`answerConsult`).
      await lockRun(tx, asked.runId);
      await lockRun(tx, runId);
      const [consult] = await tx
        .select()
        .from(questions)
        .where(and(eq(questions.id, consultId!), eq(questions.status, "pending")))
        .for("update");
      const [tries] = await tx
        .select()
        .from(questions)
        .where(and(eq(questions.id, asked.decides), eq(questions.status, "pending")))
        .for("update");
      // Past its time, it is the person's, whenever the sweep ends it (`QuestionFlow.sweepEscalations`).
      // Only the Job made for it decides it.
      if (!consult || consult.consultRunId !== runId || !tries || (consult.answerBy && consult.answerBy <= new Date()))
        return { ok: false, error: DECISION_REFUSALS.decided };
      const decider = await deciderFor(tx, asked.runId);
      if (decider?.agentId !== me.agentId || (await deciderProblem(tx, asked.runId, me.agentId))) return { ok: false, error: DECISION_REFUSALS.takenBack };
      const name = me.snapshot?.name ?? decider.name;
      // Refused as its delivery would refuse it (`deliverConsult`), before either outcome writes a word: its consult fails, and its person is told why.
      const problem = await answerProblem(tx, runBound(consult), { type: "agent", agentId: me.agentId, runId, name }, await steers(tx, asked.runId, me));
      if (problem) {
        await this.settleConsult(tx, consult.id, failed(problem), out, { by: null, outcome: "refused" });
        // Nothing left for it to decide: it ends here too, and spends no more of the Job's limit.
        out.push({ type: "end", steps: await this.host.stopIn(tx, runId, out) });
        return { ok: false, error: problem };
      }
      const q = runBound(tries);
      if (input.decision === "sendBack") {
        const sent = await sendBack(tx, q, { agentId: me.agentId, runId, name }, input.text);
        if (!sent) return { ok: false, error: DECISION_REFUSALS.noMore };
        out.push({ type: "question", question: questionView(sent) });
      } else await this.decisionEnded(tx, runBound(consult), { kind: "left", reason: input.text, name }, out);
      await this.deliverConsult(tx, runBound(consult), { kind: "consult", outcome: "answered", text: storableText(input.text) }, out, {
        by: me,
        outcome: "answered",
      });
      // Decided, its Job ends here (succeeded), before the Job it sent back goes on: the two never spend that Job's limit at once (`payingJob`).
      out.push({ type: "end", steps: await this.host.stopIn(tx, runId, out, "decided") });
      return input.decision === "sendBack" ? { ok: true, advance: asked.runId } : { ok: true };
    });
    this.host.settled(out);
    return result;
  }

  /**
   * A decision consult ended or is ending (`consult` is its row), in `tx`: its person's Question, still waiting, drops the line that
   * said its decider was looking for one that says why it isn't, and is theirs alone now, pushed to them (`push/items.ts`). Left
   * or late, its Audit row says so (`job.decisionLeft`), never the reason.
   */
  private async decisionEnded(
    tx: Tx,
    consult: QuestionRow,
    how: { kind: "left"; reason: string; name?: string } | { kind: "refused"; reason: string } | { kind: "late" | "ended" | "takenBack" | "passed" },
    out: Out[],
  ): Promise<void> {
    if (!consult.decides || consult.payload.kind !== "consult") return;
    const [tries] = await tx
      .select()
      .from(questions)
      .where(and(eq(questions.id, consult.decides), eq(questions.status, "pending")))
      .for("update");
    if (!tries) return;
    // The name its line was written with: its Job's, taken as it opened, when the agent was renamed since.
    const [ran] = consult.consultRunId ? await tx.select({ snapshot: runs.snapshot }).from(runs).where(eq(runs.id, consult.consultRunId)) : [];
    const current = await agentName(tx, consult.payload.agentId);
    const name = [ran?.snapshot?.name, current].find((n) => n && withLine(runBound(tries), DECISION_LINES.looking(n), "")) ?? current;
    const to =
      how.kind === "left"
        ? DECISION_LINES.left(how.name ?? name, how.reason)
        : how.kind === "refused"
          ? DECISION_LINES.refused(name, how.reason)
          : how.kind === "passed"
            ? null
            : how.kind === "late"
              ? DECISION_LINES.late(name)
              : how.kind === "ended"
                ? DECISION_LINES.ended(name)
                : DECISION_LINES.takenBack(name);
    const payload = withLine(runBound(tries), DECISION_LINES.looking(name), to);
    if (payload) {
      const [changed] = await tx.update(questions).set({ payload }).where(eq(questions.id, tries.id)).returning();
      out.push({ type: "question", question: questionView(runBound(changed!)) });
    }
    if (how.kind === "left" || how.kind === "late")
      await recordAudit(tx, {
        ownerId: tries.ownerId,
        actor: how.kind === "left" && consult.consultRunId ? { type: "job", runId: consult.consultRunId } : { type: "scheduler" },
        jobId: consult.runId,
        action: "job.decisionLeft",
        resource: { type: "job", id: consult.runId },
        details: { questionId: tries.id, reason: how.kind },
      });
  }

  /**
   * Ends the decision consults `where` selects, still waiting, in `tx`: their person's Questions say why (`decisionEnded`), and each
   * consulted Job stops (`expire`). On a person's answer, a Question passed on, a decider taken back, or its time up.
   */
  async endDecisions(tx: Tx, where: SQL, how: "late" | "ended" | "takenBack" | "passed", out: Out[]): Promise<void> {
    const open = (
      await tx
        .select()
        .from(questions)
        .where(and(where, isNotNull(questions.decides), eq(questions.status, "pending")))
    ).filter(isRunBound);
    if (!open.length) return;
    // The Jobs decided for first, then the consulted ones (`expire`): the order a consulted Job's end takes them in.
    await lockRuns(
      tx,
      open.map((q) => q.runId),
    );
    for (const q of open) await this.decisionEnded(tx, q, { kind: how }, out);
    await this.expire(tx, and(where, isNotNull(questions.decides))!, out);
  }

  /**
   * The consults of these runs asked while their root was paused, which have no Job yet: each is
   * opened now (`openConsult`), unless its root is paused again. Also on boot, for a root that
   * went on before the process could open them.
   */
  async openWaitingConsults(runIds: string[]) {
    if (runIds.length === 0) return;
    const waiting = await this.db
      .select({ id: questions.id, workspaceId: runs.workspaceId })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .where(and(inArray(questions.runId, runIds), waitingConsult));
    for (const { id, workspaceId } of waiting) {
      const out: Out[] = [];
      await this.db.transaction(async (tx) => {
        await lockConsults(tx, workspaceId);
        // The asking root (`lockRoot`) before its run: opening the consult makes a Job in it (`openConsult`). The
        // consulted agent between them (`lockAgents`), as an agent's edit or deletion takes an agent before its runs.
        const [asked] = await tx
          .select({ id: questions.id, runId: questions.runId, kind: questions.kind, payload: questions.payload })
          .from(questions)
          .where(eq(questions.id, id));
        if (asked) {
          const { runId } = runBound(asked);
          await rootGoingLocked(tx, runId, REFUSES_NONE);
          if (asked.payload.kind === "consult") await lockAgents(tx, and(eq(agents.id, asked.payload.agentId), eq(agents.workspaceId, workspaceId)), "share");
          await lockRun(tx, runId);
        }
        const [q] = await tx
          .select()
          .from(questions)
          .where(and(eq(questions.id, id), eq(questions.status, "pending"), isNull(questions.consultRunId)))
          .for("update");
        if (q) await this.openConsult(tx, runBound(q), out);
      });
      this.host.publish(out);
    }
    await this.host.announceCheckpoints();
  }
}
