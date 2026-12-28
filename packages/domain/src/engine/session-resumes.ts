import { and, asc, eq, gt, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import { recordAuditAfter } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import type { PendingAction } from "../db/jsonb.ts";
import { harnesses, messages, questions, runners, runs, stepRuns } from "../db/schema.ts";
import { inRunScope } from "../db/scope.ts";
import { logError } from "../log.ts";
import type { HeldSession } from "../runners/hub.ts";
import type { SecretBox } from "../secrets.ts";
import type { Hold } from "../spending/holds.ts";
import { DRAINED_PROMPT, recapPrompt, resumePrompt, withRecap } from "./answers.ts";
import { wokenFromWait } from "./waits.ts";
import type { Delivery } from "./delivery.ts";
import { ACTIVE_RUN, idleChat } from "./discovery.ts";
import { RUN_ENDED, RUNNER_REVOKED } from "./errors.ts";
import { CLOUD_SOURCE, type HarnessAdapter, isCloud, type StartParams } from "./harness.ts";
import { admitted, type PlaceGate, type PlaceWork } from "./places.ts";
import { rootGoing } from "./roots.ts";
import { runnerForRun, sessionSource } from "./session-harness.ts";
import type { SessionStarts } from "./session-starts.ts";
import { refusedOf, take, type Refused } from "./slots.ts";
import { followHarness, followUnseen, movedRunner, startUnseen } from "./step-lifecycle.ts";
import { noteMayHaveRun, withWarnings } from "./may-have-run.ts";
import { lockRun, noHold, pushStep, release, undeliveredMessages } from "./step-rows.ts";
import { ACTIVE_STEP, atRest, endingHeld, heldAtLimit, holdsSlot, turnUnderWay } from "./step-status.ts";
import { isRunBound, type MessageRow, type Out, type QuestionRow, questionView, type StepRow, stepView } from "./views.ts";

/** What session resumes call on the engine and its parts, looked up when called. */
type Host = {
  failNow(step: StepRow, error: string): Promise<void>;
  stopSession(sessionId: string, source: string): void;
  sendHold(stepId: string, sessionId: string, runnerId: string, reason: Hold): void;
  advance(runId: string): Promise<void>;
  wake(step: StepRow): Promise<void>;
  hold(tx: Tx, stepId: string, action: PendingAction, out: Out[]): Promise<void>;
  holdNow(stepId: string, action: PendingAction): Promise<void>;
  workerSpent(step: StepRow): Promise<boolean>;
  ask(stepId: string): void;
  publish(out: Out[]): void;
  personalUse(stepId: string, answers?: QuestionRow[], action?: PendingAction): Promise<boolean>;
};

/** What the engine shares with its session resumes: its database, harness adapter, gate and `SecretBox`, its `keep`, its step sender and its session starts. */
type Shared = {
  db: Db;
  adapter: HarnessAdapter;
  gate: PlaceGate | undefined;
  secrets: SecretBox | undefined;
  keep: (work: Promise<void>) => void;
  delivery: Delivery;
  starts: SessionStarts;
};

/** What a decision made in a session's write turn leaves to do once out of it: work that may enter that turn again. */
type After = (() => Promise<void>) | void;

/** A slot handed to resume the step's session (`pending_action`), not a pause's. */
const resumeHanded = () => sql`${stepRuns.pendingAction}->>'kind' = 'resume' and ${stepRuns.pendingAction}->'paused' is null`;

/**
 * A step's session resumed: once a session it replaces has ended (`retired`), or once it was lost (`resume`),
 * decided in its write turn (`Delivery.inTurn`) on its step read again there (`resumeHere`), with the answers
 * and messages it missed (`toCarry`) in its start's prompt, and its `job.started` row (`auditResume`). A runner
 * back decides each session still open on it (`reconcile`), and a start its runner never got follows its moved
 * harness (`followMoved`).
 */
export class SessionResumes {
  private readonly db: Db;
  /** The engine's harness adapter: the same instance, so a test's spy on it sees the reconciles. */
  private readonly adapter: HarnessAdapter;
  /** Asked before work on a step's place (`PlaceGate`); without one, nothing is asked. */
  private readonly gate: PlaceGate | undefined;
  /** Seals each Job's token; without one, Jobs get no token (and no Job endpoint). */
  private readonly secrets: SecretBox | undefined;
  /** The engine's `keep`: `stop()` waits for what it keeps. */
  private readonly keep: (work: Promise<void>) => void;
  /** The engine's step sender, whose write turn (`inTurn`) every resume is decided in. */
  private readonly delivery: Delivery;
  /** The engine's session starts, which send a resume's start (`launchHere`). */
  private readonly starts: SessionStarts;

  constructor(
    { db, adapter, gate, secrets, keep, delivery, starts }: Shared,
    private readonly host: Host,
  ) {
    this.db = db;
    this.adapter = adapter;
    this.gate = gate;
    this.secrets = secrets;
    this.keep = keep;
    this.delivery = delivery;
    this.starts = starts;
  }

  /** Whether the gate admits `work` on the step's place, counting a refusal (`admitted`). Called only when there is a gate. */
  private admits(work: PlaceWork, step: { id: string; sessionId: string | null }): Promise<boolean> {
    return admitted(this.gate!, work, step);
  }

  /** Whether the install refuses an organization now, read at each use (`refusedOf`). */
  private get refused(): Refused {
    return refusedOf(this.db);
  }

  /**
   * The sessions on `runnerId` whose start it never got (`startUnseen`) and whose harness has moved
   * since (`runners.move`): each is opened again on its harness's runner, keeping its slot or its
   * place in the queue (`followUnseen`), so it no longer holds anything of the runner it left. Decided
   * in the session's write turn, on its row as it is then (locked): a start under way is recorded first,
   * and one that reached the runner meanwhile stays there. Returns their runs, which start there once the
   * caller goes on with them (`continueRun`).
   */
  async followMoved(runnerId: string): Promise<string[]> {
    const listed = await this.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runnerId, runnerId), inArray(stepRuns.status, ACTIVE_STEP), isNotNull(stepRuns.sessionId), startUnseen));
    const followed: string[] = [];
    for (const step of listed)
      await inRunScope(this.db, step.runId, async () => {
        if (this.gate && !(await this.admits("reconcile", step))) return;
        const out: Out[] = [];
        const row = await this.delivery.inTurn(step.sessionId!, () =>
          this.db.transaction(async (tx) => {
            // A run that ended closes its steps its own way (`closeEnded`): none is opened again.
            const run = await lockRun(tx, step.runId);
            if (!run || !ACTIVE_RUN.includes(run.status)) return undefined;
            const [now] = await tx
              .select()
              .from(stepRuns)
              .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, step.sessionId!), inArray(stepRuns.status, ACTIVE_STEP), startUnseen))
              .for("update");
            const to = now && (await movedRunner(tx, now));
            return to ? followUnseen(tx, now, to, out, this.secrets) : undefined;
          }),
        );
        if (row) followed.push(row.runId);
        this.host.publish(out);
      });
    return followed;
  }

  /**
   * A runner is back and its earlier events are handled (the hub calls this on every `hello`,
   * once caught up), so a session that ended meanwhile is already closed here. For each session
   * still open on this runner: live → what didn't reach it goes now; lost after its start was
   * written → it resumes from its CLI session, told what it missed; start never written → sent
   * once. Throws on failure: the hub then drops the connection and the next `hello` retries.
   * `connection`: the one `liveSessions` came on (the hub calls this as it turns ready). Every start
   * written on it came after that report; one written on an earlier connection came before it.
   *
   * A runner (protocol 43) lists the sessions it is starting or running, each with the highest input
   * number it took: recorded first, as its receipts would be. A session its adapter numbered is then
   * decided from receipts and that list alone: listed, what it lacks goes again in order; absent with
   * its start received, it was lost and resumes; absent with its start never received, the start goes
   * again under its number. The rules below that read a start's write (its connection, its events) are
   * for the others: cloud sessions, and starts from before the bump.
   */
  async reconcile(runnerId: string, listed: readonly (string | HeldSession)[], connection?: string, among?: SQL): Promise<void> {
    const liveSessions = listed.map((s) => (typeof s === "string" ? s : s.id));
    const received = new Map(listed.flatMap((s) => (typeof s === "string" ? [] : [[s.id, s.received] as const])));
    const steps = await this.db
      .select({ step: stepRuns, run: runs.status, placed: runnerId === CLOUD_SOURCE ? sql<boolean>`true` : runnerForRun(this.db, runnerId) })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(and(among, eq(stepRuns.runnerId, runnerId), inArray(stepRuns.status, ACTIVE_STEP)));
    // The sessions of runs that ended, each decided below and never ended again after.
    const decided = new Set<string>();
    for (const { step: listed, run, placed } of steps) {
      try {
        // Another process's session (the gate refuses): left as it is, neither failed nor found lost.
        if (this.gate && !(await this.admits("reconcile", listed))) continue;
        if (!placed) {
          await this.host.failNow(listed, RUNNER_REVOKED);
          continue;
        }
        const sessionId = listed.sessionId!;
        const took = received.get(sessionId);
        if (took !== undefined) await this.delivery.receivedAtHello(listed, took);
        const live = liveSessions.includes(sessionId);
        if (!ACTIVE_RUN.includes(run)) decided.add(sessionId);
        // Decided in the session's write turn, on the step as it is there: after a start of it under way, whose
        // record it then sees, and before any start decided after it. A start written on the connection that
        // reported came after its report: absent from it, the session isn't lost. One written on an earlier
        // connection (or on none known) and absent was. What may enter that turn again goes once out of it.
        const then = await this.delivery.inTurn(sessionId, async (): Promise<After> => {
          let [step] = await this.db
            .select()
            .from(stepRuns)
            .where(and(eq(stepRuns.id, listed.id), eq(stepRuns.sessionId, sessionId), inArray(stepRuns.status, ACTIVE_STEP)));
          if (!step) return;
          // Its run has ended (`closeEnded`): it goes on while its turn is under way on its live session, or while
          // its start may still be on its way (written on this connection); otherwise it closes, and its live
          // session is told to end (a sibling's close may have closed it, its session told to end then).
          if (!ACTIVE_RUN.includes(run)) {
            // Going on, under its permissions narrowed, with what it missed: an answer given before its run ended.
            if (live && turnUnderWay(step)) {
              await this.adapter.narrowPermissions?.(sessionId);
              this.host.ask(step.id);
              return;
            }
            if (!live && step.startInput === null && step.startDeliveredAt && connection !== undefined && step.startConnection === connection) return;
            await this.host.failNow(step, RUN_ENDED);
            if (live) this.host.stopSession(sessionId, runnerId);
            return;
          }
          // Numbered by its adapter: decided from receipts and the runner's list alone (see above).
          const numbered = step.startInput !== null;
          if (!numbered && !live && step.startDeliveredAt && connection !== undefined && step.startConnection === connection) return;
          // A session held at a limit, still live: told again (it may have missed it), it ends held again once nothing
          // of it runs (a subagent's last calls reported), and that end stops it (`heldTurnEnded`). Let go meanwhile
          // (`letGoCli`), it is told to end, as the release did.
          if (endingHeld(step) && live) {
            // Narrowed first, as every live session is: it may still call tools while its cut turns drain.
            await this.adapter.narrowPermissions?.(sessionId);
            if (heldAtLimit(step)) this.host.sendHold(step.id, sessionId, runnerId, step.pendingAction!.paused as Hold);
            else this.host.stopSession(sessionId, runnerId);
            return;
          }
          if (step.resumeAfterSession) {
            if (live) {
              // Listed, a numbered start was received: its receipt from the list above says so.
              await this.db
                .update(stepRuns)
                .set({ resumeAfterSession: null, pendingAction: null, ...(numbered ? {} : { startDeliveredAt: new Date(), startConnection: null }) })
                .where(eq(stepRuns.id, step.id));
              await this.adapter.narrowPermissions?.(sessionId);
              // Nothing goes to a run that may not work now (`rootGoing`): it waits, held.
              if (holdsSlot(step)) {
                if (await rootGoing(this.db, step.runId, this.refused, step.id)) this.host.ask(step.id);
                else await this.host.holdNow(step.id, { kind: "deliver" });
              }
            } else if (!liveSessions.includes(step.resumeAfterSession.sessionId)) {
              if (step.resumeAfterSession.ended) return this.resumeHere(step);
              // It resumes the step in this turn, once this decision is over.
              await this.retired(step.resumeAfterSession.sessionId, runnerId);
            } else this.host.stopSession(step.resumeAfterSession.sessionId, runnerId);
            return;
          }
          if (live) await this.adapter.narrowPermissions?.(sessionId);
          // Its events came (its CLI session id among them): the start reached the runner, though the
          // server stopped before recording its write. Resending it would hit the folder it made, or give a
          // cloud session its prompt twice. A numbered start's receipt says so instead: a resume's start has
          // its CLI session id and events of the session it replaced.
          if (!numbered && !step.startDeliveredAt && (step.cliSessionId || step.lastActivityAt)) {
            const startDeliveredAt = step.startedAt ?? new Date(0);
            await this.db.update(stepRuns).set({ startDeliveredAt }).where(eq(stepRuns.id, step.id));
            step = { ...step, startDeliveredAt };
          }
          // An idle CLI chat has no work to replay. Its next input can recover a missing process
          // through the runner's not-running reply, preserving the original idle deadline meanwhile.
          if (runnerId !== CLOUD_SOURCE && !live && step.turnStatus === "idle") {
            const [idle] = await this.db
              .select({ id: stepRuns.id })
              .from(stepRuns)
              .where(and(eq(stepRuns.id, step.id), idleChat));
            if (idle) return;
          }
          // A personal worker whose turn left owed the input it was started for, gone since: recorded lost, it would be
          // resumed past the check (`workerSpent`, which counts an ended turn only). Her next message starts one.
          if (!live && (await this.host.workerSpent(step))) return;
          // Its root paused at a checkpoint, or its organization refused: nothing goes to it (a turn
          // under way finishes); what it would do now waits, held, for the root to go on (`goOn`) or
          // the organization to be allowed (`redrain`), a lost session's resume included.
          if (!(await rootGoing(this.db, step.runId, this.refused, step.id))) {
            const lost = !!step.startDeliveredAt && !live;
            if (lost) await this.delivery.unconfirmNow(step);
            if (!step.startDeliveredAt || lost) {
              await this.host.holdNow(step.id, { kind: lost ? "resume" : "start" });
            } else if (
              !step.pendingAction &&
              (holdsSlot(step) || (step.start?.interactive && step.turnStatus === "idle" && (await undeliveredMessages(this.db, step.id)).length))
            ) {
              // Once: held again, a turn still running would give its slot back (`hold`); an idle chat owing input is held for it.
              await this.host.holdNow(step.id, { kind: "deliver" });
            }
            return;
          }
          if (!step.startDeliveredAt) {
            // Queued again after its root was paused: it goes when handed a slot (`handOver`).
            if (!holdsSlot(step)) return;
            if (await this.starts.refusedForScope(step)) return;
            // A numbered one goes again under its number, as it was (`launchHere`, `startAgain`).
            await this.starts.launchHere(step.harness!, step.start!, step);
            // Chat messages sent before the start ever reached the runner go right after it; numbered ones in their order.
            this.host.ask(step.id);
          } else if (!live) {
            // Lost, and resumed in the turn it was found lost in: no other start of it goes between the two.
            await this.delivery.unconfirmNow(step);
            return this.resumeHere(step, true);
          }
          // Live: what it missed goes now, if it holds a slot; otherwise once it is handed one.
          else if (holdsSlot(step)) this.host.ask(step.id);
          // An idle chat holding no slot takes one again for what it owes (`holderWork`), once this decision is over.
          else if (step.start?.interactive && step.turnStatus === "idle") {
            const idle = step;
            return () => this.host.wake(idle);
          }
        });
        await then?.();
      } finally {
        // Decided, whatever came of it: its inputs may go on this connection from now on (`RunnerHub.decided`).
        if (connection !== undefined) this.adapter.decide?.(runnerId, connection, listed.sessionId!);
      }
    }
    // Sessions it still runs that no step still going is waiting on are ended: a stop that
    // never reached it, or a run deleted since (with its workflow or its agent). Decided from
    // the steps as they are now, not from the rows of the finished ones, which may be gone. One
    // of them a start is under way for here is ended after that start (`stopSession`, in its turn).
    const going = new Set(steps.filter(({ placed, run }) => placed && ACTIVE_RUN.includes(run)).map(({ step }) => step.sessionId));
    for (const sessionId of liveSessions) {
      if (!going.has(sessionId) && !decided.has(sessionId)) this.host.stopSession(sessionId, runnerId);
    }
  }

  /** Whether a step at rest without a session (`atRest`) is owed a turn: a message, or, idle, an answer. One that still waits has its answers once none is pending. */
  private async owedTurn(step: StepRow, db: Db | Tx = this.db): Promise<boolean> {
    if ((await undeliveredMessages(db, step.id)).length) return true;
    return step.status === "running" && (await this.delivery.undeliveredAnswers(step.sessionId!, db)).length > 0;
  }

  /**
   * A resume's start is written: the step has replaced its session, and the hold it waited under is over, as its pause
   * shown (`runner`, `stepView`). Its sender is asked what waited for the start.
   */
  private async replaced(stepId: string, sessionId: string): Promise<void> {
    const [row] = await this.db
      .update(stepRuns)
      .set({ resumeAfterSession: null, pendingAction: sql`case when ${resumeHanded()} then null else ${stepRuns.pendingAction} end` })
      .where(and(eq(stepRuns.id, stepId), eq(stepRuns.sessionId, sessionId)))
      .returning();
    if (row) this.host.publish([{ type: "step", step: stepView(row) }]);
    this.host.ask(stepId);
  }

  /**
   * A process-ended acknowledgement, or a hello without that process, releases its resume. A session ended at rest to move its
   * workspace (`Engine.endAtRest`) resumes only once its step is owed a turn.
   */
  async retired(sessionId: string, runnerId: string) {
    const rows = await this.db.transaction(async (tx) => {
      const ended = await tx
        .update(stepRuns)
        // Its other marks kept (`drained`).
        .set({ resumeAfterSession: sql`jsonb_set(${stepRuns.resumeAfterSession}, '{ended}', 'true')` })
        .where(
          and(
            sessionSource(tx, runnerId),
            inArray(stepRuns.status, ACTIVE_STEP),
            sql`${stepRuns.resumeAfterSession}->>'sessionId' = ${sessionId}`,
            sql`${stepRuns.resumeAfterSession}->>'ended' = 'false'`,
          ),
        )
        .returning();
      // A held CLI session waits for itself (`holdCli`): whatever ended it, what it may not have read goes in its
      // resume, given back with its end (a replay finds both or neither).
      for (const step of ended) if (step.sessionId === sessionId) await this.delivery.heldInputsBack(tx, step);
      const resuming: StepRow[] = [];
      for (const step of ended) {
        if (!atRest(step) || (await this.owedTurn(step, tx))) resuming.push(step);
      }
      return resuming;
    });
    // Kept, as an event's resume is (`applyEvent`): a session's end comes as its event.
    for (const step of rows) this.keep(this.resume(step));
  }

  /**
   * The runner lost the session after its start was written: it starts again from its CLI
   * session, told what it missed. Its pending questions are orphaned first (their answer now
   * goes as a message), then the answers and messages it missed are read: an answer racing this
   * lands in one or the other. Decided in the session's write turn (`resumeHere`), after what is
   * already there: settles once that is done, and never rejects. A caller reached from a session's
   * event keeps it rather than awaits it (the cloud runner hands its events over under the session's
   * lock, which a start written in that turn needs). `lost`: its caller found the session lost.
   */
  async resume(listed: StepRow, lost = false): Promise<void> {
    try {
      if (this.gate && !(await this.admits("resume", listed))) return;
      if (listed.resumeAfterSession && !listed.resumeAfterSession.ended) {
        this.host.stopSession(listed.resumeAfterSession.sessionId, listed.runnerId!);
        return;
      }
      const then = await this.delivery.inTurn(listed.sessionId!, () => this.resumeHere(listed, lost));
      await then?.();
    } catch (err) {
      logError("session resume failed", err, { ref: listed.id });
    }
  }

  /**
   * `resume` in the session's write turn. Its callers decided on rows read earlier (`listed`): it goes on
   * with the step as it is now (`still`), or not at all. A session found lost still owes its resume (`lost`:
   * `carry_from` set), a replacement still waits for it (`resume_after_session`). Never while a runner
   * session's start is numbered and on its way (its catch-up sends it again if it is lost), nor before an
   * unnumbered session's start was written. Returns what is left to do once out of the turn.
   */
  async resumeHere(listed: StepRow, lost = false): Promise<After> {
    const step = await this.starts.still(listed);
    if (!step || (listed.resumeAfterSession && !step.resumeAfterSession)) return;
    if (atRest(step) && !(await this.owedTurn(step))) return;
    // A replacement whose start was numbered and never received (its write failed, or the server stopped first):
    // that start goes again under its number, as it was (below), never numbered anew.
    const stranded = !!step.resumeAfterSession && step.startInput !== null && !step.startDeliveredAt && step.carryFrom === null;
    // A runner session's resume is owed while its loss is recorded, or, its start received, for another reason; an
    // unnumbered session's once its start was written, or when it starts a replacement.
    const owed =
      step.startInput !== null
        ? stranded || step.carryFrom !== null || (!lost && !!step.startDeliveredAt)
        : !!step.startDeliveredAt || !!step.resumeAfterSession;
    if (!owed) return;
    const sessionId = step.sessionId!;
    const out: Out[] = [];
    // Its run has ended: a lost session of it never resumes (`closeEnded`).
    const [run] = await this.db.select({ status: runs.status }).from(runs).where(eq(runs.id, step.runId));
    if (run && !ACTIVE_RUN.includes(run.status)) return this.host.failNow(step, RUN_ENDED);
    // A chat whose harness was moved since starts fresh on the harness's runner instead (`followHarness`); so does one shared,
    // or no longer, since its session began, decided here under its run's lock, where every resume is: its transcript may hold
    // what the conversation's readers may not see (as `Chats.chatInput` checks for a message).
    if (step.start?.interactive) {
      const moved: Out[] = [];
      const followed = await this.db.transaction(async (tx) => {
        const run = await lockRun(tx, step.runId);
        const [now] = await tx
          .select()
          .from(stepRuns)
          .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, sessionId)))
          .for("update");
        const renew = !!run && !!now && now.shareVersion !== run.shareVersion;
        return now && followHarness(tx, now, moved, { refused: this.refused, secrets: this.secrets, renew });
      });
      this.host.publish(moved);
      if (followed) return () => this.host.advance(step.runId);
    }
    // Still on a stopping runner (one moved went above), which takes no session (protocol 63): its next process's hello
    // resumes it (`reconcile`), recorded then, once.
    if (step.runnerId && (await this.adapter.runnerDraining?.(step.runnerId))) return;
    // Its root paused at a checkpoint: it resumes once the root goes on (`goOn`). A resume is a new turn, whatever its lost worker left.
    if (!(await rootGoing(this.db, step.runId, this.refused, step.id, true))) {
      await this.db.transaction((tx) => this.host.hold(tx, step.id, { kind: "resume" }, out));
      return this.host.publish(out);
    }
    // A personal worker's turn left owed the input it was started for: no other starts for it, and a slot handed for one goes back.
    if (await this.host.workerSpent(step)) {
      await this.db.transaction((tx) => release(tx, step, out, this.refused));
      return this.host.publish(out);
    }
    // A resume is a turn: it takes a slot first, or queues and resumes once handed one.
    if (step.harnessId) {
      const harnessId = step.harnessId;
      const got = await this.db.transaction(async (tx) => {
        const got = await take(tx, { id: step.id, harnessId }, "resume", this.refused, { kind: "resume" });
        if (got === "queued") await pushStep(tx, step.id, out);
        return got;
      });
      if (got === "queued") return this.host.publish(out);
    }
    if (stranded) {
      if (await this.starts.refusedForScope(step)) return;
      // What held it, or its slot, is over: left on a working step, the next delivery would read it as another resume.
      await this.db
        .update(stepRuns)
        .set({ pendingAction: null })
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, sessionId), eq(stepRuns.working, true)));
      // Once written, the step has replaced its session: the hold it waited under is over, as after any resume.
      await this.starts.launchHere(step.harness!, step.start!, step, {
        written: () => this.replaced(step.id, sessionId),
      });
      return;
    }
    const waiting = (
      await this.db
        .update(questions)
        .set({ orphaned: true })
        .where(and(eq(questions.sessionId, sessionId), eq(questions.status, "pending")))
        .returning()
    ).filter(isRunBound);
    for (const q of waiting) out.push({ type: "question", question: questionView(q) });
    const answered = await this.toCarry(questions, step);
    // A resume carries its answers in its prompt: one a personal action's subscriber didn't give holds it, as its delivery
    // would. Her own goes as words, as a workspace step's does: the request it answers is gone with the lost worker.
    if (step.placement?.kind === "personal" && !(await this.host.personalUse(step.id, answered, { kind: "resume" }))) return this.host.publish(out);
    // A chat an earlier version paused for its lost worker goes on with her message: that pause is over (`recoverHere` for a Job's).
    await this.db
      .update(stepRuns)
      .set({ pendingAction: noHold })
      .where(and(eq(stepRuns.id, step.id), sql`${stepRuns.pendingAction}->>'paused' = 'worker'`));
    // An answer a numbered session was given (written, or carried in its start) and which goes again: the lost session may
    // have acted on it, so its words carry Dispand's that it may already have run (`answerWords`). An unnumbered session's: `unconfirm`.
    await noteMayHaveRun(
      this.db,
      step,
      answered.filter((q) => q.input !== null || q.carriedIn !== null),
      out,
    );
    this.host.publish(out);
    // In the session's write turn: its sender sends nothing the prompt carries meanwhile, and reads its rows
    // again once the start is written.
    let laterAnswers: QuestionRow[];
    let laterMessages: MessageRow[];
    {
      // Read through `checkedAnswer` (`toCarry`): a consult taken back since it was answered goes as its refusal.
      const owed = await this.toCarry(messages, step);
      // One turn: up to a slash command, which goes as its own input after it (`withRecap`); one first is the prompt's own.
      const unsent = owed[0]?.text.startsWith("/") ? owed : withRecap(owed);
      // Received by the CLI session it resumes, and answered by none of its finished turns: maybe in its transcript.
      const doubtful = step.cliSessionId ? unsent.map((m) => (m.deliveredAt ? { ...m, doubtful: true } : m)) : unsent;
      // Woken from a planned wait, with nothing lost: no interruption to tell of, the wait's own line comes first.
      const woken = !!step.cliSessionId && !lost && (await wokenFromWait(this.db, step.id));
      const built = resumePrompt(
        // Told why, unless a native command goes first: it must be the first text the CLI sees (`resumePrompt`).
        step.cliSessionId
          ? woken
            ? ""
            : step.resumeAfterSession?.drained && !owed[0]?.text.startsWith("/")
              ? DRAINED_PROMPT
              : null
          : step.start!.recap
            ? recapPrompt(step.start!.prompt, answered.length + unsent.length > 0, undefined)
            : step.start!.prompt,
        await withWarnings(this.db, step.id, answered),
        doubtful,
        waiting,
        // A cloud session's start takes the prompt's words only: its files follow, as messages.
        !isCloud(step.harness!),
      );
      ({ laterAnswers, laterMessages } = built);
      laterMessages.push(...owed.slice(unsent.length));
      // A start takes every message owed in one turn, Codex's too (its receipt delivers them); the first stands for
      // that turn as Codex's admitted input (`toCarry`).
      if (step.harness?.kind === "codex") {
        await this.db
          .update(stepRuns)
          .set({ codexInputId: built.messages[0]?.id ?? null })
          .where(eq(stepRuns.id, step.id));
      }
      // What doesn't fit, received by the lost session or not, is owed again: it follows the start, numbered anew.
      await this.delivery.oweAgain(
        { id: step.id, sessionId },
        laterAnswers.map((q) => q.id),
        laterMessages.map((m) => m.id),
      );
      // A runner's start (protocol 43) is numbered anew, in the transaction that retires what the lost
      // session never received, while its start is still the one read here: what its prompt carries is
      // delivered once that start is received. This is the resume a slot was handed for, if one was: a
      // hand-over reading after it finds it done. A personal step's pause stays (`apply` ignores its old
      // worker's errors by it).
      const carriedAnswers = built.answers.map((q) => q.id);
      const carriedMessages = built.messages.map((m) => m.id);
      // A personal worker records the owed input its start carries as it starts: its turn's end checks it was taken
      // (`workerSpent`). One that follows the start was never this worker's, unless the start carries nothing: then
      // the oldest owed follows it, and is the one it was started for.
      const owedIn = built.messages.find((m) => !m.deliveredAt)?.id ?? (built.messages.length ? null : (unsent.find((m) => !m.deliveredAt)?.id ?? null));
      const files = built.files.length ? { files: built.files } : {};
      let start: StartParams;
      if (step.cliSessionId) start = { ...step.start!, prompt: built.prompt, resumeCliSessionId: step.cliSessionId, ...files };
      else {
        // Nothing to resume (the CLI never reported its session): start afresh, in a new folder,
        // since the runner may have created the first one before it stopped.
        const runKey = `${step.runId}-${step.id}-${Date.now().toString(36)}`;
        await this.db
          .update(stepRuns)
          .set({ start: { ...step.start!, runKey } })
          .where(eq(stepRuns.id, step.id));
        start = { ...step.start!, runKey, prompt: built.prompt, ...files };
      }
      // Its run may have been stopped since the step was read: a stopped run never starts again.
      // Read right before the launch, so a stop is either seen here or sent after this start.
      const [now] = await this.db.select({ status: stepRuns.status }).from(stepRuns).where(eq(stepRuns.id, step.id));
      if (!now || !ACTIVE_STEP.includes(now.status)) return;
      if (await this.starts.refusedForScope(step)) return;
      await this.auditResume(step);
      const { renumber, recorded } = this.starts.carrying(step, carriedAnswers, carriedMessages, owedIn);
      const written = async () => {
        await recorded();
        if (step.resumeAfterSession) await this.replaced(step.id, sessionId);
      };
      await this.starts.launchHere(step.harness!, start, step, { written, renumber });
    }
    // What didn't fit follows, owed again (`oweAgain`), once the start is written: the resumed session doesn't
    // know the old question ids, so those answers go as words (orphaned).
    if (laterAnswers.length || laterMessages.length) this.host.ask(step.id);
  }

  /** A Job's session resumed: its `job.started` row, `resumed`, with the harness and runner it runs on. */
  private async auditResume(step: StepRow) {
    const [run] = await this.db
      .select({ workspaceId: runs.workspaceId, ownerId: runs.ownerId, source: runs.source, agentId: runs.agentId })
      .from(runs)
      .where(eq(runs.id, step.runId));
    if (run?.source !== "agent") return;
    const harnessId = step.harness?.id ?? step.harnessId;
    const [h] = harnessId ? await this.db.select({ name: harnesses.name }).from(harnesses).where(eq(harnesses.id, harnessId)) : [];
    const runnerId = step.harness && !isCloud(step.harness) ? step.harness.runnerId : null;
    const [runner] = runnerId ? await this.db.select({ name: runners.name }).from(runners).where(eq(runners.id, runnerId)) : [];
    await recordAuditAfter(this.db, {
      workspaceId: run.workspaceId,
      ownerId: run.ownerId,
      actor: { type: "job", runId: step.runId },
      agentId: run.agentId,
      jobId: step.runId,
      action: "job.started",
      resource: { type: "job", id: step.runId },
      details: {
        status: "resumed",
        ...(harnessId ? { harnessId } : {}),
        ...(h ? { harnessName: h.name } : {}),
        ...(runnerId ? { runnerId } : {}),
        ...(runner ? { runnerName: runner.name } : {}),
      },
    });
  }

  /**
   * The answers or chat messages a resume carries, in their order: those owed (never received); for a
   * runner session lost after its start was numbered (`carryFrom`, protocol 43), also what that start
   * carried and every one numbered after it, taken or not: the gone CLI may have lost any of them
   * (a Codex session's messages: only its turn in flight's, never a completed turn's).
   * Answers are read through `checkedAnswer`.
   */
  private async toCarry(table: typeof questions, step: StepRow): Promise<QuestionRow[]>;
  private async toCarry(table: typeof messages, step: StepRow): Promise<MessageRow[]>;
  private async toCarry(table: typeof messages | typeof questions, step: StepRow): Promise<QuestionRow[] | MessageRow[]> {
    // As the step is now: its loss may have been recorded since its caller read it (`unconfirm`).
    const [now] = await this.db
      .select({ from: stepRuns.carryFrom, admitted: stepRuns.codexInputId, cli: stepRuns.cliSessionId })
      .from(stepRuns)
      .where(eq(stepRuns.id, step.id));
    // Resuming its CLI session, which has its transcript: what a turn of it that finished answered, under the number it
    // still has, is there and goes no more (protocol 62). A fresh session (no CLI session, or `cannot-resume`) gets all.
    const owed = <T extends Pick<MessageRow, "input" | "carriedIn" | "transcriptInput">>(rows: T[]) =>
      now?.cli ? rows.filter((r) => r.transcriptInput === null || (r.transcriptInput !== r.input && r.transcriptInput !== r.carriedIn)) : rows;
    const from = now?.from ?? null;
    const admitted = now?.admitted ? eq(table.id, now.admitted) : undefined;
    // A Codex session's completed turns never go again: only its turn in flight, its admitted input, or every
    // message of the start that turn is (a start carries them all in one turn).
    const startTurn =
      table === messages && from !== null && now?.admitted
        ? (
            await this.db
              .select({ id: messages.id })
              .from(messages)
              .where(and(eq(messages.id, now.admitted), eq(messages.carriedIn, from)))
          ).length > 0
        : false;
    const codexMessages = table === messages && step.harness?.kind === "codex";
    const again =
      from === null
        ? undefined
        : or(codexMessages ? (startTurn ? eq(table.carriedIn, from) : undefined) : or(eq(table.carriedIn, from), gt(table.input, from)), admitted);
    if (table === messages)
      return owed(
        await this.db
          .select()
          .from(messages)
          .where(and(eq(messages.stepRunId, step.id), eq(messages.role, "user"), or(isNull(messages.deliveredAt), again)))
          .orderBy(asc(messages.position)),
      );
    // For update: a revocation rewriting one (`endConsults`) is waited for, then checked.
    const rows = await this.db
      .select()
      .from(questions)
      .where(and(eq(questions.sessionId, step.sessionId!), eq(questions.status, "answered"), or(isNull(questions.deliveredAt), again)))
      .orderBy(asc(questions.answeredAt))
      .for("update");
    return Promise.all(owed(rows.filter(isRunBound)).map((q) => this.delivery.checkedAnswer(q)));
  }
}
