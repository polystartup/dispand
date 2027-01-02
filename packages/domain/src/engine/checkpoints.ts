import type { Answer } from "@dispand/runner-protocol";
import { and, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { AuditActor } from "../audit/model.ts";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { eventFires, events, questions, roots, runs, stepRuns } from "../db/schema.ts";
import { inRunScope, inScope, SYSTEM } from "../db/scope.ts";
import { logError } from "../log.ts";
import { meter, spanEvent } from "../telemetry/index.ts";
import { ACTIVE_RUN, leftRoot, unaskedRoot } from "./discovery.ts";
import { askCheckpoint, pausedGauge, ROOT_STOPPED } from "./roots.ts";
import { lockFires, lockRoot, lockRuns } from "./step-rows.ts";
import { recordInteractions } from "./interactions.ts";
import { isRunBound, type Out, type QuestionRow, questionView, runBound, type StepRow } from "./views.ts";

const counts = meter("engine");

/** What checkpoints call on the engine, looked up when called. */
type Host = {
  publish(out: Out[]): void;
  stopIn(tx: Tx, runId: string, out: Out[], reason: "stopped-checkpoint"): Promise<StepRow[]>;
};

/**
 * A root's checkpoints: the Approval `createJob` asks once its Jobs reach the workspace's checkpoint
 * (`note`), published once its transaction committed (`announceCheckpoints`), and a person's answer
 * to it (`settleRoot`, from `QuestionFlow.answer`).
 */
export class Checkpoints {
  /** Checkpoint Approvals asked in transactions not known to have committed, with when: `announceCheckpoints` publishes those that did. */
  private readonly checkpointed = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly host: Host,
  ) {}

  /** A checkpoint Approval `createJob` asked in its transaction: announced once that transaction committed. */
  note(questionId: string): void {
    this.checkpointed.set(questionId, Date.now());
  }

  /**
   * Publishes the checkpoint Approvals `createJob` asked whose transaction committed. One not
   * found yet may be another transaction's, still under way: it is looked for again next time,
   * for a minute (a rolled-back one never shows up).
   */
  async announceCheckpoints(): Promise<void> {
    const ids = [...this.checkpointed.keys()];
    if (ids.length === 0) return;
    // The committed ones, by id under SYSTEM; then each read in its own run's scope: the caller
    // may be another workspace's Job or the scheduler.
    const committed = await inScope(SYSTEM, () =>
      this.db.select({ id: questions.id, runId: questions.runId, kind: questions.kind }).from(questions).where(inArray(questions.id, ids)),
    );
    for (const { id, runId } of committed.filter(isRunBound)) {
      const [q] = await inRunScope(this.db, runId, () => this.db.select().from(questions).where(eq(questions.id, id)));
      // Announced once: a call running alongside (a Job's start, a scheduler's walk) may have taken it meanwhile.
      if (!q || !this.checkpointed.delete(q.id)) continue;
      this.host.publish([{ type: "question", question: questionView(runBound(q)) }]);
    }
    for (const [id, at] of this.checkpointed) if (Date.now() - at > 60_000) this.checkpointed.delete(id);
  }

  /**
   * Each paused root with no Approval pending (the run it was asked on is gone, and the Approval with it) is
   * asked about again, of whoever its questions go to now, on its latest Job; with no Job left, it ends as a
   * decline ends it: what it held would wait for good. One of an erased conversation ends with it (`leftRoot`). Called by the scheduler.
   */
  async askAgain(): Promise<void> {
    const unasked = await this.db.select({ id: roots.id }).from(roots).where(unaskedRoot(this.db));
    for (const { id } of unasked)
      await this.db.transaction((tx) => this.askRootAgain(tx, id)).catch((err: unknown) => logError("checkpoint.askAgain failed", err, { ref: id }));
  }

  private async askRootAgain(tx: Tx, rootId: string): Promise<void> {
    const root = await lockRoot(tx, rootId);
    // Read under the lock: another scheduler's pass asked, or ended it.
    const [unasked] = await tx
      .select({ id: roots.id })
      .from(roots)
      .where(and(eq(roots.id, rootId), unaskedRoot(tx)));
    if (!root || !unasked) return;
    const [job] = await tx.select({ id: runs.id }).from(runs).where(eq(runs.rootId, rootId)).orderBy(desc(runs.createdAt), desc(runs.id)).limit(1);
    spanEvent("engine.checkpoint.unasked", { "dispand.root.id": rootId, "dispand.root.kind": root.kind, "dispand.checkpoint.ended": !job });
    if (job) return this.note(await askCheckpoint(tx, root, job.id));
    await this.stopRoot(tx, root, (counted) =>
      recordAudit(tx, {
        workspaceId: root.workspaceId,
        ownerId: root.ownerId,
        actor: { type: "scheduler" },
        action: "checkpoint.answered",
        resource: { type: "root", id: rootId },
        details: { decision: "no-jobs", ...counted },
      }),
    );
  }

  /**
   * A person answered a root's checkpoint, in `tx` with the root locked: approved, it goes on to
   * the next checkpoint; "don't ask again" (`allow-always`), it goes on with no more checkpoints;
   * declined, it stops for good (`stopRoot`).
   */
  async settleRoot(
    tx: Tx,
    q: QuestionRow,
    answer: Answer,
    actor: AuditActor,
  ): Promise<{ stopped?: { outs: Map<string, Out[]>; sessions: StepRow[] }; goOn?: string }> {
    const rootId = q.rootId!;
    const decision = answer.kind === "permission" ? answer.decision : "deny";
    const answered = decision === "allow-always" ? "dont-ask" : decision === "allow" ? "approve" : "decline";
    counts.counter("dispand.checkpoints.answered").add(1, { "dispand.checkpoint.answer": answered });
    // `lockRoot`'s `NO KEY UPDATE`: a Job ending meanwhile (its run locked) still writes events referencing the root, so the decline's wait on its runs can't deadlock with it.
    const root = await lockRoot(tx, rootId);
    if (!root || root.state !== "paused") return {};
    // The root's row, besides its Approval's `question.answered`: on a decline, with what it stopped.
    const audited = (details: { events?: number; jobs?: number } = {}) =>
      recordAudit(tx, {
        workspaceId: root.workspaceId,
        ownerId: root.ownerId,
        actor,
        jobId: q.runId,
        action: "checkpoint.answered",
        resource: { type: "root", id: rootId },
        details: { questionId: q.id, decision: answered, ...details },
      });
    if (decision !== "deny") {
      await audited();
      await tx
        .update(roots)
        .set({ state: "going", countedFrom: root.jobs, ...(decision === "allow-always" ? { dontAsk: true } : {}) })
        .where(eq(roots.id, rootId));
      // Chats paused at the checkpoint get a full idle period after its approval.
      const affected = tx.select({ id: runs.id }).from(runs).where(eq(runs.rootId, rootId));
      await tx
        .update(stepRuns)
        .set({ idleSince: new Date() })
        .where(and(inArray(stepRuns.runId, affected), eq(stepRuns.status, "running"), isNotNull(stepRuns.idleSince)));
      await pausedGauge(tx);
      return { goOn: rootId };
    }
    await tx.update(roots).set({ declinedJobId: q.runId }).where(eq(roots.id, rootId));
    return { stopped: await this.stopRoot(tx, root, audited) };
  }

  /**
   * A paused root set off in a conversation whose person left (`leftRoot`), in `tx`, locked first: its pending Approval is withdrawn,
   * answered by nobody, and the root stops as a decline stops it. Gives the sessions to end once it commits.
   */
  async withdraw(tx: Tx, rootId: string, out: Out[]): Promise<StepRow[]> {
    const root = await lockRoot(tx, rootId);
    // Read again under its lock: its person may be back, or it was answered meanwhile.
    const [still] = await tx
      .select({ id: roots.id })
      .from(roots)
      .where(and(eq(roots.id, rootId), leftRoot(tx)));
    if (!root || !still) return [];
    const withdrawn = (
      await tx
        .update(questions)
        .set({ status: "expired" })
        .where(and(eq(questions.rootId, rootId), eq(questions.status, "pending")))
        .returning()
    ).filter(isRunBound);
    await recordInteractions(tx, withdrawn, "expired");
    for (const q of withdrawn) out.push({ type: "question", question: questionView(runBound(q)) });
    const { outs, sessions } = await this.stopRoot(tx, root, (counted) =>
      recordAudit(tx, {
        workspaceId: root.workspaceId,
        ownerId: root.ownerId,
        actor: { type: "scheduler" },
        action: "checkpoint.answered",
        resource: { type: "root", id: rootId },
        details: { decision: "withdrawn", ...counted },
      }),
    );
    for (const o of outs.values()) out.push(...o);
    return sessions;
  }

  /**
   * Stops a root for good, in `tx` with it locked: its held events are processed with no Job, its
   * deferred fires close as `stopped`, and its unfinished Jobs stop as a person's stop does, all in
   * `tx`, so nothing of it is left going if the process stops right after (their sessions are told to
   * end once it commits, or by the next reconcile). A stopped root makes no Job (`createJob`), and none
   * of its sessions works again (`rootGoing`), so nothing of it is replayed after a reconnect or a
   * restart. `audited` writes its row, with what it stops.
   */
  private async stopRoot(
    tx: Tx,
    { id: rootId }: typeof roots.$inferSelect,
    audited: (counted: { events: number; jobs: number }) => Promise<void>,
  ): Promise<{ outs: Map<string, Out[]>; sessions: StepRow[] }> {
    await tx.update(roots).set({ state: "stopped" }).where(eq(roots.id, rootId));
    await pausedGauge(tx);
    const now = new Date();
    const held = tx.select({ id: events.id }).from(events).where(eq(events.rootId, rootId));
    const dropped = await tx
      .update(events)
      .set({ processedAt: now })
      .where(and(eq(events.rootId, rootId), isNull(events.processedAt)))
      .returning({ id: events.id });
    const going = await lockRuns(
      tx,
      (
        await tx
          .select({ id: runs.id })
          .from(runs)
          .where(and(eq(runs.rootId, rootId), inArray(runs.status, ACTIVE_RUN)))
      ).map((r) => r.id),
    );
    // Its deferred fires after its runs, as a trigger's deletion takes them (`lockFires`).
    const deferred = and(eq(eventFires.status, "deferred"), inArray(eventFires.eventId, held));
    await lockFires(tx, { fires: deferred }, "no key update");
    await tx.update(eventFires).set({ status: "stopped", message: ROOT_STOPPED }).where(deferred);
    await audited({ events: dropped.length, jobs: going.length });
    const outs = new Map<string, Out[]>();
    const sessions: StepRow[] = [];
    for (const id of going) {
      const out: Out[] = [];
      sessions.push(...(await this.host.stopIn(tx, id, out, "stopped-checkpoint")));
      outs.set(id, out);
    }
    return { outs, sessions };
  }
}
