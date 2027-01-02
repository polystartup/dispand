import { type Answer, storable, TEXT } from "@dispand/runner-protocol";
import { and, asc, desc, eq, inArray, isNull, type SQL } from "drizzle-orm";
import { mayNotChange, remember } from "../agents/remember.ts";
import type { AuditActor } from "../audit/model.ts";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import type { PendingAction } from "../db/jsonb.ts";
import { inRunScope } from "../db/scope.ts";
import { agents, type AnsweredBy, type EventActor, questions, roots, type Route, runs, stepRuns, toolSignIns } from "../db/schema.ts";
import { logError } from "../log.ts";
import { message } from "../messages/index.ts";
import { settleProposal } from "../platform/proposals.ts";
import { PLUGIN_UPDATE } from "../plugins/conflicts.ts";
import { TURN_LIMIT } from "../cloud/builtins.ts";
import { answerWithoutWords } from "../retention/words.ts";
import type { SecretBox } from "../secrets.ts";
import { meter } from "../telemetry/index.ts";
import { mayReceive, reachedAt, staysPut, takeOverAfter } from "../questions/receive.ts";
import { can } from "../workspace/permissions.ts";
import { keepAskedApart } from "../tools/ask-later.ts";
import { asksTries, settleTries } from "./check-tries.ts";
import { privateCallAsked, type Settled, settleFromAnswer } from "../tools/effect-settling.ts";
import { addresseeOf } from "./addressee.ts";
import { answerText, REPLIED } from "./answers.ts";
import type { Checkpoints } from "./checkpoints.ts";
import { lapsedEscalation, leftRoot } from "./discovery.ts";
import { EngineError } from "./errors.ts";
import { recordInteraction } from "./interactions.ts";
import { admitted, type PlaceGate, type PlaceWork } from "./places.ts";
import { rootGoing } from "./roots.ts";
import { answerBy, HOP_MS, nextMove, NOBODY_TEXT, qualifies } from "./routing.ts";
import { refusedOf, take, type Refused } from "./slots.ts";
import { lockAgents, lockRun, pushStep } from "./step-rows.ts";
import { isRunBound, type Out, type QuestionRow, questionView, runBound, type StepRow } from "./views.ts";

const counts = meter("engine");

/** What a run's questions call on the engine and its parts, looked up when called. */
/** A check an answer needs beyond the engine's own, read at use (`QuestionFlow.answer`): it refuses by throwing, which records nothing. */
export type AnswerCheck = (tx: Tx, q: QuestionRow) => Promise<void>;

type Host = {
  publish(out: Out[]): void;
  settled(out: Out[]): void;
  runTx(runId: string, work: (tx: Tx) => Promise<void>): Promise<void>;
  ask(stepId: string): void;
  endSessions(sessions: StepRow[]): void;
  goOn(rootId: string): Promise<void>;
  narrowSessions(agentId: string, db: Db, runId?: string): Promise<void>;
  syncWaiting(tx: Tx, stepId: string, runId: string, out: Out[]): Promise<void>;
  hold(tx: Tx, stepId: string, action: PendingAction, out: Out[]): Promise<void>;
  settleRoot: Checkpoints["settleRoot"];
  stopIn(tx: Tx, runId: string, out: Out[]): Promise<StepRow[]>;
  toolSettled(tx: Tx, stepId: string, state: Settled, byNobody: boolean, out: Out[]): Promise<boolean>;
  advance(runId: string): Promise<void>;
  endDecisions(tx: Tx, where: SQL, how: "late" | "ended" | "passed", out: Out[]): Promise<void>;
};

/** What the engine shares with its questions: its database and its gate. */
type Shared = {
  db: Db;
  gate: PlaceGate | undefined;
  secrets: SecretBox | undefined;
};

/**
 * A run's questions: an escalation checked at use and moved on past an addressee who may no
 * longer answer it (`checkEscalation`, `sweepEscalations`, `moveOn`), and an answer recorded once
 * and sent to its session (`answer`, `toSession`).
 */
export class QuestionFlow {
  private readonly db: Db;
  /** Asked before work on a step's place (`PlaceGate`); without one, nothing is asked. */
  private readonly gate: PlaceGate | undefined;
  private readonly secrets: SecretBox | undefined;

  constructor(
    { db, gate, secrets }: Shared,
    private readonly host: Host,
  ) {
    this.db = db;
    this.gate = gate;
    this.secrets = secrets;
  }

  /**
   * Whether the gate admits `work` on the step's place, counting a refusal. Called only when there
   * is a gate (`this.gate && ...`): without one, no path awaits anything more than before.
   */
  private admits(work: PlaceWork, step: { id: string; sessionId: string | null }): Promise<boolean> {
    return admitted(this.gate!, work, step);
  }

  /** Whether the install refuses an organization now, read at each use (`refusedOf`). */
  private get refused(): Refused {
    return refusedOf(this.db);
  }

  /**
   * Check at use (`engine/routing.ts`), in its own transaction: whether a pending escalation may
   * still go to its addressee. When not, it moves to its next hop (`question.rerouted`), or, with
   * escalation now disabled or no hop left, it is settled with a text in each question's slot
   * (`question.unanswered`) and the Job goes on. Gives the addressee it has now: null once it no
   * longer waits. Every use of an escalation (listing, answering, notifying) calls it first.
   */
  async checkEscalation(questionId: string, actor: AuditActor): Promise<string | null> {
    const out: Out[] = [];
    const addressee = await this.db.transaction(async (tx) => {
      await this.lockAsker(tx, questionId);
      const [q] = await tx
        .select()
        .from(questions)
        .where(and(eq(questions.id, questionId), eq(questions.status, "pending")))
        .for("update");
      return q ? this.checkLocked(tx, runBound(q), actor, out) : null;
    });
    this.host.settled(out);
    return addressee;
  }

  /**
   * The deadline sweep (a use, as listing, answering and notifying are): every routed question
   * whose hop lapsed by `now` moves on past its addressee (`moveOn`, `left: "timeout"`), each in
   * its own run's scope and transaction, read again once locked, so a question answered or moved
   * meanwhile is left as it is and a lapsed hop moves once. Called by the scheduler in each
   * workspace with one due (`escalationScopes`).
   */
  async sweepEscalations(now: Date): Promise<number> {
    let moved = 0;
    const due = (
      await this.db.select({ id: questions.id, runId: questions.runId, kind: questions.kind }).from(questions).where(lapsedEscalation(this.db, now))
    ).filter(isRunBound);
    for (const { id, runId } of due) {
      await inRunScope(this.db, runId, async () => {
        const out: Out[] = [];
        await this.host.runTx(runId, async (tx) => {
          const [row] = await tx
            .select()
            .from(questions)
            .where(and(eq(questions.id, id), lapsedEscalation(tx, now)))
            .for("update");
          if (!row) return;
          const q = runBound(row);
          // A decider's time is up: its Job stops, and the Question it looked at is its person's alone (`check-decider.ts`).
          if (q.decides) {
            await this.host.endDecisions(tx, eq(questions.id, q.id), "late", out);
            moved++;
            return;
          }
          const lapsed = q.answerBy !== null && q.answerBy <= now;
          if (q.route && q.kind !== "approval")
            await this.moveOn(tx, { ...q, route: q.route }, { actor: { type: "scheduler" }, left: lapsed ? "timeout" : "notAllowed" }, out, now);
          // Its addressee is gone: to whom the Job's questions go now, if anyone is left.
          else {
            const to = await this.readdress(tx, q, { type: "scheduler" }, out);
            if (!to || (to === q.addresseeId && !q.route)) return;
          }
          moved++;
        });
        this.host.settled(out);
      });
    }
    return moved;
  }

  /**
   * A pending question with no chain (no route, or an Approval a person moved) whose addressee is gone, manages the
   * workspace no more while its run is a managers' record, or no longer holds
   * it, locked in `tx`: to whom its run's questions go (`addresseeOf`), given back; null when there is no one.
   */
  private async readdress(tx: Tx, q: QuestionRow, actor: AuditActor, out: Out[]): Promise<string | null> {
    if (await leftCheckpoint(tx, q)) return null;
    // An organization whose owner was deleted has no one to ask: the question waits, and the tick goes on.
    const decides = await asksTries(tx, q);
    const to = await addresseeOf(tx, q.runId, { checkpoint: q.rootId !== null, decides }).catch(
      (err: unknown) => void logError("question.readdress failed", err, { ref: q.id }),
    );
    if (!to) return null;
    // Nobody nearer than whom it waits on (the organization's owner, who may not open all its run used): it stays theirs, unmoved.
    if (to === q.addresseeId && !q.route) return to;
    const [moved] = await tx.update(questions).set({ ownerId: to, addresseeId: to, route: null }).where(eq(questions.id, q.id)).returning();
    await recordAudit(tx, {
      ownerId: to,
      actor,
      jobId: q.runId,
      action: "question.rerouted",
      resource: { type: "question", id: q.id },
      details: { to, reason: "not_allowed" },
    });
    counts.counter("dispand.questions.rerouted").add(1, { "dispand.question.reroute": "not_allowed" });
    out.push({ type: "question", question: questionView(runBound(moved!)) });
    // Someone else's now: a decider looking for the Job's person stops (`check-decider.ts`), as on a pass.
    if (decides) await this.host.endDecisions(tx, eq(questions.decides, q.id), "passed", out);
    return to;
  }

  /**
   * A person moves a waiting item (`questions/receive.ts` says which, and to whom): its addressee passes it to `to`, or a
   * manager takes over (`to` themselves) one that waited `takeOverAfter` for the same person. All of it is read in the
   * transaction that writes, once a passed item is checked at use as an answer checks it (a take over needs no such check, and
   * one refused changes nothing). Its new addressee has it as their own: a Question for a fresh 72 h, then on along its chain past everyone
   * it asked; an Approval with no deadline.
   */
  async reassign(questionId: string, { by, to, reason }: { by: string; to: string; reason: "passed" | "taken" }): Promise<void> {
    const out: Out[] = [];
    const refused = await this.db.transaction(async (tx): Promise<EngineError | undefined> => {
      await this.lockAsker(tx, questionId);
      const [row] = await tx.select().from(questions).where(eq(questions.id, questionId)).for("update");
      if (!row || !isRunBound(row)) return new EngineError("NOT_FOUND", message("questions.notFound"));
      const q = runBound(row);
      const notPending = new EngineError("NOT_PENDING", message("questions.answer.notPending"));
      if (q.status !== "pending") return notPending;
      const [run] = await tx.select({ workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, q.runId));
      // Who sets budgets first: why an item stays put tells a reader of the run what it uses.
      if (reason === "taken" && !(await can(tx, run!.workspaceId, by, "budgets"))) return new EngineError("FORBIDDEN", message("workspace.managerOnly"));
      const kept = await staysPut(tx, q);
      if (kept) return new EngineError("INVALID", message(kept.key, kept.values));
      if (reason === "passed" && (await this.checkLocked(tx, q, { type: "user", userId: by }, out)) !== by)
        return new EngineError("NOT_FOUND", message("questions.notFound"));
      if (q.addresseeId === to) return new EngineError("INVALID", message("questions.move.already"));
      if (reason === "taken") {
        // Also from an addressee who may no longer be asked: an Approval of theirs has no deadline, so it would wait forever.
        if (Date.now() - (await reachedAt(tx, run!.workspaceId, q)).getTime() < takeOverAfter.ms)
          return new EngineError("INVALID", message("questions.move.tooSoon"));
      }
      if (!(await mayReceive(tx, to, q))) return new EngineError("INVALID", message("questions.move.receiver"));
      const passed = [...(q.addresseeId ? [q.addresseeId] : []), to];
      const route: Route = { hop: q.route?.hop ?? 0, reason, by, tried: [...(q.route?.tried ?? []).filter((id) => !passed.includes(id)), ...passed] };
      const [moved] = await tx
        .update(questions)
        .set({ ownerId: to, addresseeId: to, route, answerBy: q.kind === "approval" ? null : new Date(Date.now() + HOP_MS) })
        .where(eq(questions.id, q.id))
        .returning();
      await recordAudit(tx, {
        ownerId: to,
        actor: { type: "user", userId: by },
        jobId: q.runId,
        action: "question.rerouted",
        resource: { type: "question", id: q.id },
        details: { ...(q.addresseeId ? { from: q.addresseeId } : {}), to, ...(q.kind === "approval" ? {} : { hop: route.hop }), reason },
      });
      counts.counter("dispand.questions.rerouted").add(1, { "dispand.question.reroute": reason });
      out.push({ type: "question", question: questionView(runBound(moved!)) });
      // Its new addressee decides: an agent looking at it first stops (`check-decider.ts`).
      await this.host.endDecisions(tx, eq(questions.decides, q.id), "passed", out);
      return undefined;
    });
    // A refused pass keeps what the check at use did, as a refused answer does.
    this.host.settled(out);
    if (refused) throw refused;
  }

  /** `checkEscalation` on a pending question already locked in `tx`: its addressee now, or null once it no longer waits. */
  private async checkLocked(tx: Tx, q: QuestionRow, actor: AuditActor, out: Out[]): Promise<string | null> {
    if (await leftCheckpoint(tx, q)) return null;
    if (await qualifies(tx, q)) return q.addresseeId;
    // About a call made with a person's private account: theirs alone, never given to anyone else. Ends unanswered instead.
    if (await privateCallAsked(tx, q)) return this.closeUnanswered(tx, q, actor, out);
    if (!q.route || q.kind === "approval") return this.readdress(tx, q, actor, out);
    return this.moveOn(tx, { ...q, route: q.route }, { actor, left: "notAllowed" }, out);
  }

  /**
   * A routed question locked in `tx` whose addressee is passed (`left`: no longer allowed, or no
   * answer in 72 h): to its next hop (`question.rerouted`, a new 72 h), or, with escalation now
   * disabled or no hop left, settled with a text in each question's slot, answered by nobody
   * (`question.unanswered`), and the Job goes on. Gives the addressee it has now: null once settled.
   */
  private async moveOn(
    tx: Tx,
    q: QuestionRow & { route: Route },
    { actor, left }: { actor: AuditActor; left: NonNullable<Route["left"]> },
    out: Out[],
    now = new Date(),
  ): Promise<string | null> {
    const move = await nextMove(tx, q);
    const details = { ...(q.addresseeId ? { from: q.addresseeId } : {}), hop: q.route.hop, reason: left === "timeout" ? "timeout" : "not_allowed" };
    if ("addresseeId" in move) {
      const route: Route = { ...move.route, left };
      const [moved] = await tx
        .update(questions)
        .set({ ownerId: move.addresseeId, addresseeId: move.addresseeId, route, answerBy: answerBy(route.hop, now) })
        .where(eq(questions.id, q.id))
        .returning();
      await recordAudit(tx, {
        ownerId: moved!.ownerId,
        actor,
        jobId: q.runId,
        action: "question.rerouted",
        resource: { type: "question", id: q.id },
        details: { ...details, to: move.addresseeId },
      });
      counts.counter("dispand.questions.rerouted").add(1, { "dispand.question.reroute": details.reason });
      out.push({ type: "question", question: questionView(runBound(moved!)) });
      return move.addresseeId;
    }
    if (q.payload.kind !== "choice") return null;
    const answer: Answer = { kind: "choice", answers: Object.fromEntries(q.payload.questions.map((x) => [x.question, move.settle])) };
    // Closed, it stays only with an addressee who may still be asked: one who failed the check, or whose hop no longer
    // holds (escalation now disabled), no longer lists it.
    const keeps = left === "timeout" && (await qualifies(tx, q));
    const [settled] = await tx
      .update(questions)
      .set({ status: "answered", answer, answeredAt: new Date(), answeredBy: { type: "nobody" }, answerBy: null, ...(keeps ? {} : { addresseeId: null }) })
      .where(eq(questions.id, q.id))
      .returning();
    await recordAudit(tx, {
      ownerId: settled!.ownerId,
      actor,
      jobId: q.runId,
      action: "question.unanswered",
      resource: { type: "question", id: q.id },
      result: "failed",
      details: { ...details, hops: q.route.tried.length },
    });
    counts.counter("dispand.questions.rerouted").add(1, { "dispand.question.reroute": "unanswered" });
    // Whether a call whose answer was lost happened, asked of nobody now: it isn't made again (`tools/effect-settling.ts`).
    await this.settleEffect(tx, runBound(settled!), answer, { type: "nobody" }, out);
    if (!settled!.stepRunId) {
      out.push({ type: "question", question: questionView(runBound(settled!)) });
      return null;
    }
    const step = await this.toSession(tx, runBound(settled!), out);
    if (step) {
      await tx
        .update(stepRuns)
        .set({ pendingAction: { kind: "deliver" } })
        .where(eq(stepRuns.id, step.id));
      out.push({ type: "slot", runId: step.runId, stepId: step.id });
    }
    return null;
  }

  /**
   * A Question about a private account's call whose person may no longer be asked, locked in `tx`: answered by nobody, listed by
   * no one, and its call settled as not made again (`settleEffect`), which the agent can still lift once it checked. Gives null.
   */
  private async closeUnanswered(tx: Tx, q: QuestionRow, actor: AuditActor, out: Out[]): Promise<null> {
    if (q.payload.kind !== "choice") return null;
    const answer: Answer = { kind: "choice", answers: Object.fromEntries(q.payload.questions.map((x) => [x.question, NOBODY_TEXT])) };
    const [settled] = await tx
      .update(questions)
      .set({ status: "answered", answer, answeredAt: new Date(), answeredBy: { type: "nobody" }, answerBy: null, addresseeId: null })
      .where(eq(questions.id, q.id))
      .returning();
    await recordAudit(tx, {
      ownerId: settled!.ownerId,
      actor,
      jobId: q.runId,
      action: "question.unanswered",
      resource: { type: "question", id: q.id },
      result: "failed",
      details: { ...(q.addresseeId ? { from: q.addresseeId } : {}), reason: "not_allowed" },
    });
    await this.settleEffect(tx, runBound(settled!), answer, { type: "nobody" }, out);
    out.push({ type: "question", question: questionView(runBound(settled!)) });
    return null;
  }

  /** Records the owner's answer (once) and sends it to the session. */
  /**
   * `atUse`: what else this answer needs, read in its transaction with the question locked and still the answerer's
   * (`questions/answer.ts`): what it throws refuses the answer, before anything is recorded.
   * `batch`: the id its Audit row shares with the others answered in the same go.
   */
  async answer(questionId: string, answer: Answer, by?: AnsweredBy, atUse?: AnswerCheck, batch?: string): Promise<void> {
    await this.answerable(questionId, answer, by);
    const out: Out[] = [];
    const settled = await this.db.transaction(async (tx) => {
      // Its run before the question: the order a stop takes them in (`lockRun`).
      await this.lockAsker(tx, questionId, answer.kind === "permission" && !!answer.remember);
      // Check at use, in the transaction that records the answer: a person answers a question only
      // while it is theirs, and an escalation only while they may also still be asked (otherwise it
      // moves on); any other answer is refused.
      if (by?.type === "user") {
        const [locked] = await tx
          .select()
          .from(questions)
          .where(and(eq(questions.id, questionId), eq(questions.status, "pending")))
          .for("update");
        if (locked && (await this.checkLocked(tx, runBound(locked), { type: "user", userId: by.userId }, out)) !== by.userId) return { refused: true as const };
        if (locked && atUse) await atUse(tx, runBound(locked));
      }
      const recorded = await this.recordAnswer(tx, questionId, answer, by, batch);
      if (!recorded) return undefined;
      const { q, actor } = recorded;
      // A checkpoint's Approval: no session waits on it, its root does.
      if (q.rootId) {
        out.push({ type: "question", question: questionView(q) });
        return { q, step: null, root: await this.host.settleRoot(tx, q, answer, actor) };
      }
      await this.grantFromAnswer(tx, q, answer, by);
      // What came of a call whose answer was lost: a Tool step waiting on it is done again, or fails.
      const again = await this.settleEffect(tx, q, answer, by, out);
      if (again) return { q, step: null, again };
      // An Approval no session asked (a manager's step sent, `platform/manager-steps.ts`), or a check's end of tries (`settleTries`):
      // nothing to deliver; its run waits no more for it, and goes on with that check's decision.
      if (!q.stepRunId) {
        const tries = await settleTries(tx, q, answer, by);
        // A person decided first: the agent looking at it stops (`check-decider.ts`).
        if (tries) await this.host.endDecisions(tx, eq(questions.decides, q.id), "ended", out);
        out.push({ type: "question", question: questionView(q) });
        const [last] = await tx.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.runId, q.runId)).orderBy(desc(stepRuns.startedAt)).limit(1);
        if (last) await this.host.syncWaiting(tx, last.id, q.runId, out);
        return { q, step: null, ...(tries ? { tries } : {}) };
      }
      // Stop on a Job's Approval at the bound of model calls stops the whole Job, as its page's Stop does: every branch,
      // in this transaction, so neither the session's own end nor a restart leaves one going.
      if (q.payload.kind === "permission" && q.payload.toolName === TURN_LIMIT && answer.kind === "permission" && answer.decision === "deny") {
        if (!(q.payload.input as { chat?: boolean }).chat) return { q, step: null, stopped: await this.host.stopIn(tx, q.runId, out) };
      }
      return { q, step: await this.toSession(tx, q, out) };
    });
    if (settled && "refused" in settled) {
      this.host.settled(out);
      throw new EngineError("NOT_FOUND", message("questions.notFound"));
    }
    const { q, step } = settled ?? {};
    const root = settled && "root" in settled ? settled.root : undefined;
    if (!q) throw new EngineError("NOT_PENDING", message("questions.answer.notPending"));
    await this.answered(q);
    this.host.publish(out);
    if (step && (!this.gate || (await this.admits("flush", step)))) this.host.ask(step.id);
    if (settled && "stopped" in settled && settled.stopped) this.host.endSessions(settled.stopped);
    if (root?.stopped) {
      for (const events of root.stopped.outs.values()) this.host.publish(events);
      this.host.endSessions(root.stopped.sessions);
    }
    if (root?.goOn) await this.host.goOn(root.goOn);
    if (settled && ("again" in settled || "tries" in settled)) await this.host.advance(q.runId);
  }

  /**
   * An answer to a Question about a call whose answer was lost (`askAboutEffect`), in its transaction: the call's outcome, and its
   * Tool step's, if it is one's. True when that step goes again: its run advances once committed.
   */
  private async settleEffect(tx: Tx, q: QuestionRow, answer: Answer, by: AnsweredBy | undefined, out: Out[]): Promise<boolean> {
    const row = await settleFromAnswer(tx, q, answer, by);
    if (!row) return false;
    // Asked again (their answer was words of their own): the new Question shows where the old one did, its step still waiting.
    if ("again" in row) {
      out.push({ type: "question", question: questionView(runBound(row.again)) }, { type: "effects", runId: q.runId });
      return false;
    }
    out.push({ type: "effects", runId: row.runId });
    if (!row.stepRunId) return false;
    const again = await this.host.toolSettled(tx, row.stepRunId, row.state as Settled, row.settledBy === "nobody", out);
    if (again) {
      // Its run waits no more on this Question.
      out.push({ type: "question", question: questionView(q) });
      await this.host.syncWaiting(tx, row.stepRunId, q.runId, out);
    }
    return again;
  }

  /**
   * The person wrote in the conversation while these Approvals of its chat step waited (`ids`, those its page
   * showed): each of theirs still pending ends as not approved, in `tx` (its run locked), and their message, which
   * goes to the agent as any other, is the answer. Never an approval. One answered meanwhile is left as it was
   * answered. Returns those it ended, for `replied` once `tx` commits.
   */
  async reply(tx: Tx, stepId: string, ids: string[], userId: string, out: Out[]): Promise<QuestionRow[]> {
    if (!ids.length) return [];
    const waiting = await tx
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(
          inArray(questions.id, ids),
          eq(questions.stepRunId, stepId),
          eq(questions.addresseeId, userId),
          eq(questions.status, "pending"),
          eq(questions.kind, "approval"),
          // A checkpoint's decides whether its root's work goes on, which no message says.
          isNull(questions.rootId),
        ),
      )
      .orderBy(asc(questions.createdAt), asc(questions.id));
    const ended: QuestionRow[] = [];
    const answer: Answer = { kind: "permission", decision: "deny", message: REPLIED };
    for (const { id } of waiting) {
      const recorded = await this.recordAnswer(tx, id, answer, { type: "user", userId, replied: true });
      if (!recorded) continue;
      await this.grantFromAnswer(tx, recorded.q, answer);
      await this.toSession(tx, recorded.q, out);
      ended.push(recorded.q);
    }
    return ended;
  }

  /** Once the message that ended these (`reply`) committed: their metrics. */
  async replied(ended: QuestionRow[]): Promise<void> {
    for (const q of ended) await this.answered(q);
  }

  /** What `answer` refuses before its transaction; the question as it was read, if any. */
  private async answerable(questionId: string, answer: Answer, by?: AnsweredBy) {
    // Any answer may have to go as words (its session lost and resumed): those must fit a message.
    const [asked] = await this.db
      .select({ payload: questions.payload, kind: questions.kind, ownerId: questions.ownerId, runId: questions.runId })
      .from(questions)
      .where(eq(questions.id, questionId));
    // Nothing answers in a consulted agent's place: only its Job does (`answerConsult`). A notice is
    // no run's: it is acknowledged, never answered here (`spending/items.ts`).
    if (asked?.kind === "consult" || (asked && !isRunBound(asked))) throw new EngineError("NOT_FOUND", message("questions.notFound"));
    // A plugin update's Approval is answered item by item (`plugins.resolveConflict`), never whole.
    if (asked?.payload.kind === "permission" && asked.payload.toolName === PLUGIN_UPDATE)
      throw new EngineError("INVALID", message("questions.answer.itemByItem"));
    if (asked) {
      const words = answerText({ payload: asked.payload, answer, answeredBy: by ?? null });
      if (words.length > TEXT || !storable(words)) throw new EngineError("INVALID", message("questions.answer.tooLong", { max: TEXT - 100 }));
    }
    return asked;
  }

  /** In `tx`, the question locked: the answer recorded once, with what it remembers; undefined when it is no longer pending. */
  private async recordAnswer(tx: Tx, questionId: string, answer: Answer, by?: AnsweredBy, batch?: string) {
    const [row] = await tx
      .select()
      .from(questions)
      .where(and(eq(questions.id, questionId), eq(questions.status, "pending")))
      .for("update");
    if (!row) return undefined;
    const pending = runBound(row);
    // Its run's content retention removed (a checkpoint's Approval outlives its run): its decision, no words.
    const [run] = await tx.select({ removed: runs.contentRemovedAt, workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, pending.runId));
    if (run?.removed) answer = answerWithoutWords(answer);
    if (
      answer.kind === "permission" &&
      answer.decision === "allow-always" &&
      (pending.remember || (pending.payload.kind === "permission" && pending.payload.toolName.startsWith("mcp__")))
    )
      throw new EngineError("INVALID", message("questions.answer.chooseScope"));
    if (answer.kind === "permission" && answer.remember) {
      const { decision, remember: scope } = answer;
      const kept = async (scope: "run" | "always") =>
        decision !== "allow-always" && !!by && (await remember(tx, { questionId, decision, scope, by, secrets: this.secrets }));
      if (!(await kept(scope))) {
        // An agent only a manager may change saves nothing from anyone else's answer: it holds for this run alone.
        const subject = pending.remember?.subject;
        const managers = scope === "always" && run && subject && by?.type === "user" && (await mayNotChange(tx, run.workspaceId, by.userId, subject.agentId));
        if (!managers || !(await kept("run"))) throw new EngineError("INVALID", message("questions.answer.cannotRemember"));
        answer = { ...answer, remember: "run" };
      }
    }
    const [answered] = await tx
      .update(questions)
      .set({
        status: "answered",
        answer,
        answeredAt: new Date(),
        answeredBy: by ?? null,
        ...(answer.kind === "permission" && answer.remember && answer.decision === "allow" ? { consumedAt: new Date() } : {}),
      })
      .where(and(eq(questions.id, questionId), eq(questions.status, "pending")))
      .returning();
    if (!answered) return undefined;
    const q = runBound(answered);
    // An agent's answer is its Job's write; one given for a deleted addressee, too.
    const actor: Exclude<EventActor, { type: "step" }> =
      by?.type === "agent"
        ? { type: "job", runId: by.runId }
        : by?.type === "user"
          ? { type: "user", userId: by.userId }
          : q.ownerId
            ? { type: "user", userId: q.ownerId }
            : { type: "job", runId: q.runId };
    await recordInteraction(tx, q, "answered", actor, batch);
    return { q, actor };
  }

  /** What a session's answer grants, in `tx`, before it goes to the session: a proposal's items. One asked apart: the use of an account. */
  private async grantFromAnswer(tx: Tx, q: QuestionRow, answer: Answer, by?: AnsweredBy) {
    await keepAskedApart(tx, q, by);
    // The Approval of a proposal: a person's yes approves its items, a no declines it, once.
    if (q.proposalId && answer.kind === "permission" && (answer.decision === "deny" || by?.type === "user")) {
      await settleProposal(tx, q.id, answer.decision !== "deny");
    }
  }

  /** Once an answer committed: its metrics, and the sessions a remembered denial narrows. */
  private async answered(q: QuestionRow) {
    const decision = q.answer?.kind === "permission" ? q.answer.decision : (q.answer?.kind ?? "none");
    counts
      .counter("dispand.questions.answered")
      .add(1, { "dispand.question.kind": q.kind, "dispand.answer.decision": decision, "dispand.answer.by": q.answeredBy?.type ?? "user" });
    counts
      .histogram("dispand.question.wait", { unit: "ms", description: "From a question to its answer" })
      .record(q.answeredAt!.getTime() - q.createdAt.getTime(), { "dispand.question.kind": q.kind });
    if (q.remember?.subject.kind === "tool" && q.answer?.kind === "permission" && q.answer.remember && q.answer.decision === "deny")
      await this.host.narrowSessions(q.remember.subject.agentId, this.db, q.answer.remember === "run" ? q.runId : undefined);
  }

  /**
   * An answer was recorded, in `tx`: the step stops waiting when nothing else of it is pending, and
   * its session goes back to work once it holds a slot. Until then, and while another question is
   * pending, the answers given stay undelivered. Returns the step when it holds one now: its
   * answers go once `tx` commits.
   */
  async toSession(tx: Tx, q: QuestionRow, out: Out[]): Promise<StepRow | null> {
    out.push({ type: "question", question: questionView(q) });
    await this.host.syncWaiting(tx, q.stepRunId!, q.runId, out);
    const [step] = await tx.select().from(stepRuns).where(eq(stepRuns.id, q.stepRunId!));
    if (step?.status !== "running" || !step.sessionId) return null;
    // Its root paused at a checkpoint: the answer is kept, and goes once the root goes on.
    if (!(await rootGoing(tx, step.runId, this.refused, step.id))) {
      await this.host.hold(tx, step.id, { kind: "deliver" }, out);
      return null;
    }
    if (step.harnessId && (await take(tx, { id: step.id, harnessId: step.harnessId }, "resume", this.refused, { kind: "deliver" })) === "queued") {
      await pushStep(tx, step.id, out);
      return null;
    }
    return step;
  }

  /**
   * Locks the run a question is asked in (`lockRun`), before the question: the order a stop takes
   * them in. An answer that `remembers` locks its subject's agent before the run (`lockAgents`, the
   * order an agent's delete takes them in): a CLI rule is written on the agent (`agents/remember.ts`),
   * a tool's on its entries (`agents/tool-ask.ts`). One asked apart, about a person's sign-in, locks its agent and that sign-in before both.
   */
  private async lockAsker(tx: Tx, questionId: string, remembers = false) {
    const [asked] = await tx
      .select({ runId: questions.runId, rootId: questions.rootId, remember: questions.remember, apart: questions.apart })
      .from(questions)
      .where(eq(questions.id, questionId));
    // A checkpoint's Approval is its root's: only `settleRoot` writes its runs, all locked at once (`lockRuns`). An item with no run has none to lock.
    if (!asked?.runId || asked.rootId) return;
    if (remembers && asked.remember)
      await lockAgents(tx, eq(agents.id, asked.remember.subject.agentId), asked.remember.subject.kind === "cli" ? "update" : "share");
    // Its answer names the agent, then the sign-in (`keepAskedApart`), whose end takes it before what was asked about it (`endOwn`).
    if (asked.apart && asked.remember) {
      const { subject } = asked.remember;
      await lockAgents(tx, eq(agents.id, subject.agentId), "key share");
      if (subject.kind === "tool" && subject.signIn)
        await tx.select({ id: toolSignIns.id }).from(toolSignIns).where(eq(toolSignIns.id, subject.signIn)).for("key share");
    }
    await lockRun(tx, asked.runId);
  }
}

/** A conversation ends when its person leaves, and its open Approvals with it (`Engine.endLeft`): its checkpoint is answered by nobody else, whoever it waits on. */
const leftCheckpoint = async (tx: Tx, q: QuestionRow) =>
  q.rootId !== null &&
  (
    await tx
      .select({ id: roots.id })
      .from(roots)
      .where(and(eq(roots.id, q.rootId), leftRoot(tx)))
  ).length > 0;
