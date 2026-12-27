import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { AuditActor, AuditDetails } from "../audit/model.ts";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import type { PendingAction } from "../db/jsonb.ts";
import { audit, questions, runs, stepRuns } from "../db/schema.ts";
import { issueJobToken } from "../platform/token.ts";
import { checkGrant, checkPlacement, endStepGrants, type Paused, stepGrant } from "../runners/grants.ts";
import type { SecretBox } from "../secrets.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import { answererHolds } from "./routing.ts";
import { refusedOf, type Refused } from "./slots.ts";
import { lockRun, release } from "./step-rows.ts";
import { awaitsConsentOf, isRunBound, type Out, type QuestionRow, questionView, runBound, type StepRow, stepView } from "./views.ts";

const counts = meter("engine");

/** What personal grants call on the engine and its parts, looked up when called. */
type Host = {
  hold(tx: Tx, stepId: string, action: PendingAction, out: Out[], options: { decided: null }): Promise<void>;
  publish(out: Out[]): void;
  ask(stepId: string): void;
};

/**
 * A personal action's grants: its pause when it can't spend its subscription now (`pausePersonal`),
 * the checks before it takes an input or an answer (`personalUse`, `personalAnswer`), another
 * person's answer waiting for its subscriber's consent (`consent`), and its Audit rows
 * (`auditPersonal`).
 */
export class PersonalGrants {
  constructor(
    private readonly db: Db,
    /** Seals each Job's token; without one, Jobs get no token (and no Job endpoint). */
    private readonly secrets: SecretBox | undefined,
    private readonly host: Host,
  ) {}

  /** Whether the install refuses an organization now, read at each use (`refusedOf`). */
  private get refused(): Refused {
    return refusedOf(this.db);
  }

  /**
   * A personal action can't spend its subscription now (`runners/grants.ts`): its grants end and
   * what it was about to do waits, holding no slot, as a held step does. It never moves to another credential.
   */
  async pausePersonal(stepId: string, action: PendingAction, reason: Paused) {
    const out: Out[] = [];
    await this.db.transaction(async (tx) => {
      // Its run first, as every path that changes a run's row and its steps (the token below; `lockRun`).
      const [step] = await tx.select({ runId: stepRuns.runId }).from(stepRuns).where(eq(stepRuns.id, stepId));
      if (!step) return;
      await lockRun(tx, step.runId);
      await this.pauseIn(tx, stepId, action, reason, out);
    });
    this.host.publish(out);
  }

  /** `pausePersonal` inside `tx`, its run locked, what it tells left in `out`. */
  async pauseIn(tx: Tx, stepId: string, action: PendingAction, reason: Paused, out: Out[]) {
    // The step's row first, then its grants, as a turn's end does.
    const [step] = await tx.select().from(stepRuns).where(eq(stepRuns.id, stepId)).for("update");
    if (!step) return;
    // Its slot goes back even mid-turn: nothing it waits for was sent.
    await release(tx, step, out, this.refused);
    await endStepGrants(tx, stepId, "paused");
    // The Job's token its stopped worker held dies with the pause: a resume's start reads the new one (`jobTokenOf`), as a reopened chat's does.
    const [run] = await tx.select({ tokenHash: runs.tokenHash, workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, step.runId));
    if (this.secrets && run?.tokenHash) {
      const token = issueJobToken(this.secrets, step.runId);
      await tx.update(runs).set({ tokenHash: token.hash, tokenSealed: token.sealed }).where(eq(runs.id, step.runId));
    }
    // For its own reason, below: no limit is asked, nor told.
    await this.host.hold(tx, stepId, action, out, { decided: null });
    // Why, for its view, on what it waits to do: whatever next sets or clears that clears the reason.
    const [held] = await tx
      .update(stepRuns)
      .set({ pendingAction: sql`${stepRuns.pendingAction} || ${JSON.stringify({ paused: reason } satisfies Partial<PendingAction>)}::jsonb` })
      .where(and(eq(stepRuns.id, stepId), isNotNull(stepRuns.pendingAction)))
      .returning();
    if (held) {
      out.push({ type: "step", step: stepView(held) });
      // Answers it had taken in but not yet delivered now wait for its recovery.
      const recorded = await tx
        .select()
        .from(questions)
        .where(and(eq(questions.stepRunId, stepId), eq(questions.status, "answered"), isNull(questions.deliveredAt)));
      for (const q of recorded.filter(isRunBound)) out.push({ type: "question", question: questionView(q, held) });
    }
    // Told once per pause: a re-check (each reconnect resumes it) that finds it paused for the same reason since
    // its last grant, or its reopening (a new action), pauses nothing new. Read from its trail, not its row, whose
    // reason outlives a resume. By id: assigned once the step's row is locked, as those rows' are.
    const [last] = run
      ? await tx
          .select({ action: audit.action, details: audit.details })
          .from(audit)
          .where(
            and(eq(audit.workspaceId, run.workspaceId), eq(audit.jobId, step.runId), inArray(audit.action, ["job.paused", "job.grantIssued", "job.reopened"])),
          )
          .orderBy(desc(audit.id))
          .limit(1)
      : [];
    if (last?.action === "job.paused" && last.details?.reason === reason) return;
    await this.auditPersonal(tx, stepId, "job.paused", { reason });
    counts.counter("dispand.personal.pauses").add(1, { "dispand.pause.reason": reason });
    emitLog("engine", "info", "personal action paused", { "dispand.step.id": stepId, "dispand.pause.reason": reason });
  }

  /** Whether `answeredBy` is someone other than a personal action's subscriber (an agent included): their answer doesn't continue her subscription. */
  private otherAnswerer(actorId: string, q: QuestionRow): boolean {
    const by = q.kind === "consult" ? undefined : q.answeredBy;
    return !!by && (by.type === "agent" || (by.type === "user" && by.userId !== actorId));
  }

  /** Whether a personal step may take this input now (its actor and enrollment checked again); it pauses when not. */
  async personalUse(stepId: string, answers: QuestionRow[] = [], action: PendingAction = { kind: "deliver" }): Promise<boolean> {
    const checked = await checkPlacement(this.db, stepId);
    if (checked.kind === "workspace") return true;
    // Another person's (or an agent's) answer waits for the subscriber.
    if (checked.kind === "personal" && !answers.some((q) => this.otherAnswerer(checked.actorId, q))) return true;
    await this.pausePersonal(stepId, action, checked.kind === "paused" ? checked.reason : "actor");
    return false;
  }

  /**
   * Whether a personal step's answer may go to its session now: whoever gave it, to the worker that asked,
   * while its grant holds (renewed by the placement's checks). The subscriber's own answer to a request a
   * lost worker held goes as words to the current one, or in the next resume, as a workspace step's does. Another person's
   * also waits, its worker kept, for the subscriber's own consent (`consent`), and goes only while
   * that person may still answer it; an agent's never goes.
   */
  async personalAnswer(q: QuestionRow): Promise<boolean> {
    const stepId = q.stepRunId!;
    const checked = await checkPlacement(this.db, stepId);
    if (checked.kind === "workspace") return true;
    if (checked.kind === "paused") return this.pauseDelivery(stepId, checked.reason);
    if (!this.otherAnswerer(checked.actorId, q)) {
      const [own] = await this.db.select().from(questions).where(eq(questions.id, q.id));
      if (!own) return false;
      // One whose request the worker no longer holds goes to the step's current worker as words, while its grant holds;
      // with no live worker for it, it waits for the next resume, which carries it (`resumeHere`): nothing pauses for it.
      const grantId = own.orphaned ? await stepGrant(this.db, stepId) : own.grantId;
      return !!grantId && !!(await checkGrant(this.db, checked.runnerId, grantId));
    }
    if (q.answeredBy?.type !== "user") return this.pauseDelivery(stepId, "actor");
    const [current] = await this.db.select().from(questions).where(eq(questions.id, q.id));
    const now = current && runBound(current);
    if (!now || !(await answererHolds(this.db as unknown as Tx, now))) return this.pauseDelivery(stepId, "approver");
    if (now.orphaned || !now.grantId) return this.pauseDelivery(stepId, "worker");
    if (now.consent?.state !== "given") {
      if (!now.consent) await this.awaitConsent(now, checked.enrollmentId);
      return false;
    }
    if (now.consent.enrollmentId !== checked.enrollmentId || now.consent.userId !== checked.actorId) return this.pauseDelivery(stepId, "enrollment");
    if (!(await checkGrant(this.db, checked.runnerId, now.grantId))) return this.pauseDelivery(stepId, "worker");
    return true;
  }

  private async pauseDelivery(stepId: string, reason: Paused): Promise<false> {
    await this.pausePersonal(stepId, { kind: "deliver" }, reason);
    return false;
  }

  /**
   * Another person's answer to a personal action waits for its subscriber: marked once, for them to
   * see. Its worker stays live, holding its slot, as it would while its question was pending.
   */
  private async awaitConsent(q: QuestionRow, enrollmentId: string) {
    const out: Out[] = [];
    const row = await this.db.transaction(async (tx) => {
      // The step's row first, as a pause does.
      const [step] = await tx.select().from(stepRuns).where(eq(stepRuns.id, q.stepRunId!)).for("update");
      const [row] = await tx
        .update(questions)
        .set({ consent: { state: "awaiting", enrollmentId } })
        .where(and(eq(questions.id, q.id), isNull(questions.consent)))
        .returning();
      if (!step || !row) return null;
      await this.auditPersonal(tx, step.id, "question.awaitingConsent", { enrollmentId }, { questionId: row.id });
      // With the step as locked: one that ended meanwhile is told as ended, as `consentsEnded` would.
      out.push({ type: "question", question: questionView(runBound(row), step) });
      return row;
    });
    this.host.publish(out);
    if (!row) return;
    counts.counter("dispand.personal.consents").add(1, { "dispand.result": "awaiting" });
    emitLog("engine", "info", "personal answer awaits consent", { "dispand.question.id": row.id, "dispand.step.id": row.stepRunId ?? "" });
  }

  /**
   * A personal action's subscriber consents to continue it with another person's answer: recorded
   * once, for that one answer awaiting them under that enrollment, and by that subscriber only. The
   * answer then goes as `personalAnswer` allows, every check run again. False, recording nothing,
   * when there is no such answer of theirs.
   */
  async consent(questionId: string, userId: string, workspaceId: string): Promise<boolean> {
    const given = await this.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(questions).where(eq(questions.id, questionId)).for("update");
      const awaiting = locked?.consent;
      if (!locked?.stepRunId || awaiting?.state !== "awaiting") return null;
      const [step] = await tx
        .select({ status: stepRuns.status, placement: stepRuns.placement })
        .from(stepRuns)
        .innerJoin(runs, eq(runs.id, stepRuns.runId))
        .where(and(eq(stepRuns.id, locked.stepRunId), eq(runs.workspaceId, workspaceId)));
      if (!step || !awaitsConsentOf(locked, step, userId)) return null;
      const [q] = await tx
        .update(questions)
        .set({ consent: { state: "given", enrollmentId: awaiting.enrollmentId, userId, at: new Date().toISOString() } })
        .where(eq(questions.id, questionId))
        .returning();
      await this.auditPersonal(
        tx,
        locked.stepRunId,
        "question.consented",
        { enrollmentId: awaiting.enrollmentId },
        { by: { type: "user", userId }, questionId },
      );
      return runBound(q!);
    });
    counts.counter("dispand.personal.consents").add(1, { "dispand.result": given ? "given" : "refused" });
    if (!given) return false;
    emitLog("engine", "info", "personal answer consented", { "dispand.question.id": questionId, "dispand.step.id": given.stepRunId ?? "" });
    this.host.publish([{ type: "question", question: questionView(given) }]);
    this.host.ask(given.stepRunId!);
    return true;
  }

  /** A personal action's Audit row (`job.grantIssued`, `job.paused`): ids and kinds only. */
  /** `by`: who acted, the Job unless named; `on`: a question's row, the Job's unless named. */
  async auditPersonal(
    tx: Tx,
    stepId: string,
    action: "job.grantIssued" | "job.paused" | "question.awaitingConsent" | "question.consented",
    details: AuditDetails,
    { by, questionId }: { by?: AuditActor; questionId?: string } = {},
  ) {
    const [run] = await tx
      .select({ id: runs.id, workspaceId: runs.workspaceId, ownerId: runs.ownerId, agentId: runs.agentId })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(eq(stepRuns.id, stepId));
    if (!run) return;
    await recordAudit(tx, {
      workspaceId: run.workspaceId,
      ownerId: run.ownerId,
      actor: by ?? { type: "job", runId: run.id },
      agentId: run.agentId,
      jobId: run.id,
      action,
      resource: questionId ? { type: "question", id: questionId } : { type: "job", id: run.id },
      details,
    });
  }

  /**
   * A personal step ended with answers still awaiting its subscriber's consent: each is told again
   * with the step ended (`questionView`), so nobody reads it as waiting any more, and the
   * subscriber's Inbox count drops (`questions.stream`).
   */
  async consentsEnded(tx: Tx, step: StepRow, out: Out[]) {
    if (step.placement?.kind !== "personal") return;
    const awaiting = await tx
      .select()
      .from(questions)
      .where(and(eq(questions.stepRunId, step.id), sql`${questions.consent}->>'state' = 'awaiting'`, isNull(questions.deliveredAt)));
    for (const q of awaiting.filter(isRunBound)) out.push({ type: "question", question: questionView(q, step) });
  }
}
