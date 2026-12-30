import type { HarnessEvent } from "@dispand/runner-protocol";
import { and, asc, eq, exists, gte, inArray, isNotNull, isNull, lte, notExists, or, sql } from "drizzle-orm";
import { toolAnswerPermission } from "../agents/remember.ts";
import type { Db, Tx } from "../db/client.ts";
import type { PendingAction } from "../db/jsonb.ts";
import { chatQueue, messages, questions, runs, stepRuns, type TurnStatus } from "../db/schema.ts";
import { inRunScope, inScope, SYSTEM } from "../db/scope.ts";
import { errorKind, logError } from "../log.ts";
import { runnerGrantCurrent } from "../platform/exposed.ts";
import { stepGrant } from "../runners/grants.ts";
import { inJobTrace, meter, recordError, spanEvent, tracer, withJob } from "../telemetry/index.ts";
import { answerWords } from "./answers.ts";
import { takeBackAnswer } from "./consulting.ts";
import { deliveryProblem, failed } from "./consults.ts";
import { type HarnessAdapter, steering } from "./harness.ts";
import { admitted, type PlaceGate, type PlaceWork } from "./places.ts";
import { rootGoing } from "./roots.ts";
import { owesSteeredStart } from "./steering.ts";
import { refusedOf, type Refused } from "./slots.ts";
import { helpersStopped } from "./helpers.ts";
import { undeliveredMessages } from "./step-rows.ts";
import { ACTIVE_STEP, holdsSlot } from "./step-status.ts";
import { noteMayHaveRun, warnedAnswers } from "./may-have-run.ts";
import { isRunBound, type MessageRow, type Out, type QuestionRow, runBound, type StepRow } from "./views.ts";

const traces = tracer("engine");
const counts = meter("engine");

/** What a step's sender calls on the engine and its parts, looked up when called. */
type Host = {
  holdNow(stepId: string, action: PendingAction): Promise<void>;
  personalAnswer(q: QuestionRow): Promise<boolean>;
  personalUse(stepId: string): Promise<boolean>;
  /** Whether the session's harness and runner serve its run now (`serveProblem`); not, the step is failed and its session told to end. */
  served(step: StepRow): Promise<boolean>;
  publish(out: Out[]): void;
  turn(tx: Tx, step: StepRow, status: TurnStatus, out: Out[]): Promise<void>;
  steerSession(step: StepRow): Promise<void>;
  resume(step: StepRow): Promise<void>;
};

/** What the engine shares with its sender: its database, harness adapter and gate, and its `keep`. */
type Shared = {
  db: Db;
  adapter: HarnessAdapter;
  gate: PlaceGate | undefined;
  keep: (work: Promise<void>) => void;
};

/**
 * A step's sender while it runs (`Engine.deliver`, `Engine.ask`): whether a call came meanwhile (`again`), the
 * holder's work that call asked for (`head`, run first), and what its caller awaits: the next pass (`next`).
 */
type Sender = { again: boolean; head: (() => Promise<boolean>) | null; next: { done: Promise<void>; settle(): void; fail(err: unknown): void } | null };

/**
 * A pass of a sender to come, and what settles it: rejected when that pass fails, so a caller waiting for it
 * (`deliver`) learns it and can call again. Handled here too: a caller that doesn't wait leaves no unhandled rejection.
 */
function nextPass(): NonNullable<Sender["next"]> {
  let settle!: () => void;
  let fail!: (err: unknown) => void;
  const done = new Promise<void>((resolve, reject) => ((settle = resolve), (fail = reject)));
  done.catch(() => undefined);
  return { done, settle: () => settle(), fail: (err) => fail(err) };
}

/**
 * A step's sender: the one path that sends its session's chat messages, steers and answers, one pass at a time
 * per step (`sender`, `ask`), each row read anew and written in its session's write turn (`inTurn`). Every
 * start, stop and input of a session goes through that turn, so the wire carries them in the order they were
 * decided.
 */
export class Delivery {
  /** Per step, its sender's passes under way (`deliver`, `ask`): one at a time, and one asked for meanwhile runs after. */
  private readonly senders = new Map<string, Sender>();
  /**
   * Per session, its last write asked for (`inTurn`): its starts and its inputs, each numbered and written once
   * the one before it settled, so the wire carries them in the order they were decided. Every start of it is
   * decided there too, on its step read again (`launch`, `resume`, `reconcile`).
   */
  private readonly writes = new Map<string, Promise<unknown>>();
  /** Per session, how many times this process found it lost (`unconfirm`): a write begun before a loss marks nothing delivered. */
  private readonly losses = new Map<string, number>();
  /** By step, what its sender waits for to go again (`later`): a runner's catch-up. One wait each. */
  private readonly waitingOn = new Map<string, Promise<unknown>>();
  private readonly db: Db;
  /** The engine's harness adapter: the same instance, so a test's spy on it sees the sender's calls. */
  private readonly adapter: HarnessAdapter;
  /** Asked before work on a step's place (`PlaceGate`); without one, nothing is asked. */
  private readonly gate: PlaceGate | undefined;
  /** The engine's `keep`: `stop()` waits for what it keeps. */
  private readonly keep: (work: Promise<void>) => void;

  constructor(
    { db, adapter, gate, keep }: Shared,
    private readonly host: Host,
  ) {
    this.db = db;
    this.adapter = adapter;
    this.gate = gate;
    this.keep = keep;
  }

  /** Whether the gate admits `work` on the step's place, counting a refusal (`admitted`). Called only when there is a gate. */
  private admits(work: PlaceWork, step: { id: string; sessionId: string | null }): Promise<boolean> {
    return admitted(this.gate!, work, step);
  }

  /** Whether the install refuses an organization now, read at each use (`refusedOf`). */
  private get refused(): Refused {
    return refusedOf(this.db);
  }

  /** Asks the step's sender for a pass of its input section (`inputs`), without waiting for it. */
  ask(stepId: string): void {
    void this.sender(stepId, null);
  }

  /** Runs a pass of the step's sender, `head` first if given, or has the pass under way run once more. */
  sender(stepId: string, head: (() => Promise<boolean>) | null): Promise<void> {
    const running = this.senders.get(stepId);
    if (running) {
      running.again = true;
      running.head ??= head;
      return head ? (running.next ??= nextPass()).done : Promise.resolve();
    }
    const sender: Sender = { again: false, head, next: head ? nextPass() : null };
    const first = sender.next?.done ?? Promise.resolve();
    this.senders.set(stepId, sender);
    this.keep(this.passes(stepId, sender));
    return first;
  }

  /** The sender's passes, one after the other while calls come; a pass never waits for its own sender. */
  private async passes(stepId: string, sender: Sender): Promise<void> {
    try {
      do {
        const { head, next } = sender;
        sender.again = false;
        sender.head = sender.next = null;
        try {
          await this.pass(stepId, head);
          next?.settle();
        } catch (err) {
          logError("delivery failed", err, { ref: stepId });
          next?.fail(err);
        }
      } while (sender.again);
    } finally {
      this.senders.delete(stepId);
    }
  }

  /** One pass, in its run's scope and trace, whoever asked: the holder's work first when asked for, then the input section. */
  private async pass(stepId: string, head: (() => Promise<boolean>) | null): Promise<void> {
    const [run] = await inScope(SYSTEM, () =>
      this.db
        .select({ id: runs.id, source: runs.source, traceId: runs.traceId, spanId: runs.spanId })
        .from(stepRuns)
        .innerJoin(runs, eq(runs.id, stepRuns.runId))
        .where(eq(stepRuns.id, stepId)),
    );
    if (!run) return;
    const traced = () =>
      traces.startActiveSpan("engine.deliver", { attributes: { "dispand.step.id": stepId, "dispand.run.id": run.id } }, async (span) => {
        try {
          if (!head || (await head())) await this.inputs(stepId);
        } catch (err) {
          recordError(span, errorKind(err));
          throw err;
        } finally {
          span.end();
        }
      });
    await inRunScope(this.db, run.id, () => (run.source === "agent" ? inJobTrace(run, () => withJob(run.id, traced)) : traced()));
  }

  /**
   * The sender's input section (`deliver`, `ask`): the answers and chat messages the step's session is owed
   * go now, decided as things are then. Only once its runner's catch-up has decided the session (it may be
   * lost), on a slot, once its start is written; for each kind owed, once its gate admits it (refused, it
   * writes nothing, not even a hold). Then in its runner's order: the rows its adapter numbered first, in their
   * numbers' order (a runner takes them so, and refuses a gap), then the others, answers first but for a message that
   * joins the turn beside its tools. Each goes in the
   * session's write turn (`inTurn`), where every start of it is decided and written, before it or after it (a
   * resume may carry it): once its root goes on and its organization may be used (`going`), read again and written.
   */
  private async inputs(stepId: string): Promise<void> {
    const [step] = await this.db.select().from(stepRuns).where(eq(stepRuns.id, stepId));
    if (!step?.sessionId || this.later(step)) return;
    const sessionId = step.sessionId;
    const numbered = step.startInput !== null;
    // A numbered start is written once it has its number, unless a resume of its session is owed (`carry_from`).
    if (!ACTIVE_STEP.includes(step.status) || !holdsSlot(step) || (numbered ? step.carryFrom !== null : !step.startDeliveredAt)) return;
    // Its session ended, or is ending, to resume: nothing goes to it, and its resume carries what it is owed.
    if (step.resumeAfterSession?.sessionId === sessionId) {
      if (step.resumeAfterSession.ended) this.keep(this.host.resume(step));
      return;
    }
    const answers = await this.undeliveredAnswers(sessionId);
    const owed = await undeliveredMessages(this.db, stepId);
    if (!answers.length && !owed.length) return;
    const place = { id: stepId, sessionId };
    // A message joining the turn goes before the answers where it cuts no tool: the turn they let go on has it at its next call.
    const beside =
      answers.length && owed.length && step.harness && !steering(step.harness).interruptsTools ? await this.steeringNow(stepId) : new Set<string>();
    const rows = [
      ...(answers.length && (!this.gate || (await this.admits("answer", place))) ? answers.map((q) => ({ n: q.input, first: false, q })) : []),
      ...(owed.length && (!this.gate || (await this.admits("message", place))) ? owed.map((m) => ({ n: m.input, first: beside.has(m.id), m })) : []),
    ];
    const order = (n: number | null) => n ?? Number.MAX_SAFE_INTEGER;
    // A row that failed (a database error) is logged, the rest tried, then the pass fails with it: a caller waiting for
    // the pass (`deliver`) learns the work isn't done, and calls again.
    let failed: { error: unknown } | undefined;
    for (const row of rows.sort((a, b) => order(a.n) - order(b.n) || Number(b.first) - Number(a.first))) {
      // A numbered row not written stops the pass: the runner takes them in order. An unnumbered one's next goes on.
      // Each goes only while its root goes on: a refusal that comes while one is written holds the rest.
      const goOn = await this.inTurn(
        sessionId,
        // Its place was asked once per kind, above: one ask per pass, whatever the rows. A process that loses the place
        // has lost its runner's connection with it, so a row it still writes fails, and the new holder's pass sends it.
        async () => !this.later(step) && (await this.going(step)) && ("q" in row ? this.writeAnswer(step, row.q) : this.writeMessage(step, row.m)),
      ).catch((err: unknown) => {
        logError("q" in row ? "answer delivery failed" : "chat message delivery failed", err, { ref: "q" in row ? row.q.id : row.m.id });
        failed ??= { error: err };
        return row.n === null;
      });
      if (!goOn) break;
    }
    if (failed) throw failed.error;
  }

  /** The step's messages on their way into its running turn (`Chats.steer`). */
  private async steeringNow(stepId: string): Promise<Set<string>> {
    const rows = await this.db
      .select({ id: chatQueue.id })
      .from(chatQueue)
      .where(and(eq(chatQueue.stepRunId, stepId), eq(chatQueue.state, "steering")));
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Whether the step's root goes on and its organization may be used (`rootGoing`). When not, its step waits,
   * holding no slot: held once, as a second hold would take for a handed slot the one a turn under way keeps.
   */
  private async going(step: StepRow): Promise<boolean> {
    if (await rootGoing(this.db, step.runId, this.refused, step.id)) return true;
    const [now] = await this.db.select({ pendingAction: stepRuns.pendingAction }).from(stepRuns).where(eq(stepRuns.id, step.id));
    if (now && !now.pendingAction) await this.host.holdNow(step.id, { kind: "deliver" });
    return false;
  }

  /**
   * Whether the step's inputs wait, the sender asked again once they may go: while its runner's catch-up hasn't
   * decided the session (it may be lost). Never awaited: a decider may be waiting for this sender. A start of
   * the session is decided and written in its write turn (`inTurn`), before or after them, never between.
   */
  private later(step: StepRow): boolean {
    const until = step.runnerId ? this.adapter.undecided?.(step.runnerId, step.sessionId!) : null;
    if (!until) return false;
    if (this.waitingOn.get(step.id) !== until) {
      this.waitingOn.set(step.id, until);
      this.keep(
        until.then(() => {
          if (this.waitingOn.get(step.id) === until) this.waitingOn.delete(step.id);
          this.ask(step.id);
        }),
      );
    }
    return true;
  }

  /** After a row its checks held before it was written: the next one goes, unless it holds a number (the runner takes them in order). */
  private held(step: StepRow, input: number | null): boolean {
    return input === null || this.unwritten(step);
  }

  /** After a row that wasn't written: an unnumbered session's next one goes; a numbered session's wait (`later`), as its runner takes them in order. */
  private unwritten(step: StepRow): boolean {
    if (step.startInput === null) return true;
    // A catch-up deciding on the session meanwhile asks for the pass again, and so does a resume's start once written (a
    // resume owed refused it: `numberInput`).
    this.later(step);
    return false;
  }

  /**
   * Runs `write` once the session's writes asked for before it have settled: its starts (`dispatch`) and the
   * rows of its inputs (`inputs`), each numbered and written in its turn, so the wire carries them in the
   * order they were decided. Every start of it is decided in the turn too (`launch`, `resume`, `reconcile`).
   */
  inTurn<T>(sessionId: string, write: () => Promise<T>): Promise<T> {
    const before = this.writes.get(sessionId);
    const done = before ? before.then(write) : write();
    const settled = done.catch(() => undefined);
    this.writes.set(sessionId, settled);
    void settled.then(() => {
      if (this.writes.get(sessionId) === settled) this.writes.delete(sessionId);
    });
    return done;
  }

  /**
   * One answer the session is owed, in its write turn (`inputs`): read as it is now, then checked
   * (`checkedAnswer`) and written as an answer, or as words for a question its lost session asked.
   * False stops the pass.
   */
  private async writeAnswer(step: StepRow, listed: QuestionRow): Promise<boolean> {
    const sessionId = step.sessionId!;
    // A catch-up deciding the session meanwhile goes first.
    if (this.later(step)) return false;
    const [row] = await this.owedAnswer(listed.id, sessionId);
    // In a resume's prompt (`carried_in`), it goes with that start, never as itself; on its runner's connection
    // already, nothing is checked again, rewritten or sent. Either way its receipt says when it arrived.
    if (!row || row.carriedIn !== null || (row.input !== null && (await this.adapter.onItsWay?.(sessionId, row.input)))) return true;
    if (await this.steeredFirst(step)) return false;
    if (!(await this.host.served(step))) return false;
    const checked = await this.checkedAnswer(runBound(row));
    // A personal step's checks its actor and enrollment again before it goes.
    if (step.placement?.kind === "personal" && checked.stepRunId && !(await this.host.personalAnswer(checked))) return this.held(step, checked.input);
    if (checked.orphaned && !(await this.admitCodexInput(sessionId, checked.id))) return this.held(step, checked.input);
    // Numbered only while it is still owed as decided here: as words or not (`numberInput`).
    const input = { table: "questions", id: checked.id, orphaned: checked.orphaned } as const;
    const lost = this.lostCount(sessionId);
    // Who answered goes with the answer itself: an agent's is never shown as the owner's.
    const written = checked.orphaned
      ? await this.adapter.send(sessionId, answerWords(checked, (await warnedAnswers(this.db, step.id, [checked.id])).has(checked.id)), [], input)
      : await this.adapter.answer(
          sessionId,
          checked.runnerQuestionId!,
          checked.answer!,
          checked.answeredBy?.type === "agent" ? checked.answeredBy : undefined,
          input,
        );
    if (!written) return this.unwritten(step);
    await this.delivered(questions, [checked.id], sessionId, lost);
    return true;
  }

  /**
   * Whether the session may receive nothing now (`owesSteeredStart`): its Job is steered, and it wasn't started steered.
   * Read after the row it would write, so the mark written with that row is seen. The engine then ends the session and
   * resumes the conversation in a steered start, which carries what it is owed; the pass stops.
   */
  private async steeredFirst(step: StepRow): Promise<boolean> {
    if (!(await owesSteeredStart(this.db, step))) return false;
    this.keep(this.host.steerSession(step));
    return true;
  }

  /**
   * One chat message the session is owed, in its write turn (`inputs`): read as it is now, then written as a
   * steer while the turn it was queued for runs (`steerQueued`), else as any message. False stops the pass.
   */
  private async writeMessage(step: StepRow, listed: MessageRow): Promise<boolean> {
    const sessionId = step.sessionId!;
    if (this.later(step)) return false;
    const [row] = await this.owedMessage(listed.id, sessionId);
    // As an answer is (`writeAnswer`): carried, or on its way already.
    if (!row || row.carriedIn !== null || (row.input !== null && (await this.adapter.onItsWay?.(sessionId, row.input)))) return true;
    if (await this.steeredFirst(step)) return false;
    // A steer joins the turn it was sent into (`steerQueued`) while that is the session's turn (its end may not be
    // applied yet: the harness then takes it as the next message, and says so); otherwise it goes as any message.
    const [steering] = await this.db
      .select({ turnId: chatQueue.steerTurn })
      .from(chatQueue)
      .innerJoin(stepRuns, eq(stepRuns.id, chatQueue.stepRunId))
      .where(and(eq(chatQueue.id, row.id), eq(chatQueue.state, "steering"), eq(stepRuns.turnId, chatQueue.steerTurn)));
    const steer = steering?.turnId ?? undefined;
    const files = row.files ?? [];
    // Its checks first: held by them, it isn't written, and an unnumbered one lets the next go (`held`).
    const admitted =
      (await this.host.served(step)) &&
      (step.placement?.kind !== "personal" ||
        ((await this.host.personalUse(step.id)) && (!!steer || step.harness?.kind === "codex" || (await this.personalTakes(step.id))))) &&
      (!!steer || step.harness?.kind !== "codex" || (await this.admitCodexInput(sessionId, row.id)));
    const lost = this.lostCount(sessionId);
    const written =
      admitted &&
      (steer && this.adapter.steer
        ? await this.adapter.steer(sessionId, steer, row.id, row.text, files)
        : await this.adapter.send(sessionId, row.text, files, { table: "messages", id: row.id }));
    if (written) await this.delivered(messages, [row.id], sessionId, lost);
    // Sent as any message, or a steer that never reached the harness (it goes again as any message once its turn
    // is over): no steer-result will settle it. A Codex steer numbered but not written stays one: its resend joins
    // its turn while that runs (Codex takes no message of another turn meanwhile).
    if (!steer || !written)
      await this.db
        .update(chatQueue)
        .set({ state: "dispatched", updatedAt: new Date() })
        .where(
          and(
            eq(chatQueue.id, row.id),
            eq(chatQueue.state, "steering"),
            steer && step.harness?.kind === "codex"
              ? notExists(
                  this.db
                    .select()
                    .from(messages)
                    .where(and(eq(messages.id, row.id), isNotNull(messages.input))),
                )
              : undefined,
          ),
        );
    return written || (admitted ? this.unwritten(step) : this.held(step, row.input));
  }

  /** An answer as it is now, while it is owed to `sessionId`; for update: a revocation rewriting it (`endConsults`) is waited for, then checked. */
  private owedAnswer(id: string, sessionId: string) {
    return this.db
      .select()
      .from(questions)
      .where(and(eq(questions.id, id), isNull(questions.deliveredAt), eq(questions.sessionId, sessionId)))
      .for("update");
  }

  /** A chat message as it is now, while it is owed to `sessionId`: undelivered, its step still running that session. */
  private owedMessage(id: string, sessionId: string) {
    const still = this.db
      .select({ id: stepRuns.id })
      .from(stepRuns)
      .where(and(eq(stepRuns.sessionId, sessionId), inArray(stepRuns.status, ACTIVE_STEP)));
    return this.db
      .select()
      .from(messages)
      .where(and(eq(messages.id, id), isNull(messages.deliveredAt), inArray(messages.stepRunId, still)));
  }

  /**
   * Rows that reached `sessionId` through an adapter that numbers nothing (the cloud runner's, which
   * took them): delivered now. A session whose start its runner's adapter numbered (protocol 43) waits
   * for its receipt (`receipt`), whatever its rows say since: a row owed again has no number either.
   * `lost` is `lostCount` from before the write: a session found lost since gets nothing marked, its
   * resume carries the rows. Checked under the step's lock, which `unconfirm` takes before it counts.
   */
  async delivered(table: typeof messages | typeof questions, ids: string[], sessionId: string, lost: number) {
    if (!ids.length) return;
    await this.db.transaction(async (tx) => {
      const unnumbered = tx
        .select({ id: stepRuns.id })
        .from(stepRuns)
        .where(and(eq(stepRuns.sessionId, sessionId), isNull(stepRuns.startInput)));
      // A numbered session's rows wait for its receipt: nothing to lock.
      const locked = await tx
        .select({ id: stepRuns.id })
        .from(stepRuns)
        .where(and(eq(stepRuns.sessionId, sessionId), isNull(stepRuns.startInput)))
        .for("no key update");
      if (!locked.length || this.lostCount(sessionId) !== lost) return;
      const at = new Date();
      if (table === questions) {
        await tx
          .update(questions)
          .set({ deliveredAt: at })
          .where(and(inArray(questions.id, ids), isNull(questions.deliveredAt), eq(questions.sessionId, sessionId), exists(unnumbered)));
        return;
      }
      // A chat message also keeps its first write: a resume carrying it again doesn't make it newer than an answer it had.
      await tx
        .update(messages)
        .set({ deliveredAt: at, writtenAt: sql`coalesce(${messages.writtenAt}, ${at})` })
        .where(and(inArray(messages.id, ids), isNull(messages.deliveredAt), inArray(messages.stepRunId, unnumbered)));
    });
  }

  /** How many times the session was found lost: read before a write whose `delivered` follows it. */
  lostCount(sessionId: string): number {
    return this.losses.get(sessionId) ?? 0;
  }

  /** Only one native input is admitted per turn, including the gap before turn-start arrives. */
  /**
   * Whether a personal worker may still take a chat message: its grant holds, so its one turn hasn't ended. Past it,
   * the message waits for the next worker, whose start carries it. Read as it is now: a Codex chat's is decided under
   * the row lock its turn's end takes (`admitCodexInput`).
   */
  private async personalTakes(stepId: string): Promise<boolean> {
    return !!(await stepGrant(this.db, stepId));
  }

  private async admitCodexInput(sessionId: string, inputId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [step] = await tx.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId)).for("update");
      if (step?.harness?.kind !== "codex" || !step.start?.interactive) return true;
      if (!step.working || !ACTIVE_STEP.includes(step.status) || !(await rootGoing(tx, step.runId, this.refused, step.id))) return false;
      // A personal worker's turn ended with its grant (under this row's lock): what is owed waits for the next worker.
      if (step.placement?.kind === "personal" && !(await stepGrant(tx, step.id))) return false;
      // The admitted input passes as itself, a resend of it too (written, not received yet): nothing goes before it.
      if (step.codexInputId) return step.codexInputId === inputId;
      const [answer] = await tx
        .select()
        .from(questions)
        .where(and(eq(questions.sessionId, sessionId), eq(questions.status, "answered"), eq(questions.orphaned, true), isNull(questions.deliveredAt)))
        .orderBy(asc(questions.answeredAt))
        .limit(1);
      const first = answer ?? (await undeliveredMessages(tx, step.id))[0];
      if (first?.id !== inputId) return false;
      if (step.turnStatus !== "idle") return false;
      await tx.update(stepRuns).set({ codexInputId: inputId }).where(eq(stepRuns.id, step.id));
      return true;
    });
  }

  /** The session's answers not received yet, as recorded: each write checks its own again (`writeAnswer`), after its own place's gate. */
  async undeliveredAnswers(sessionId: string, db: Db | Tx = this.db) {
    const rows = await db
      .select()
      .from(questions)
      .where(and(eq(questions.sessionId, sessionId), eq(questions.status, "answered"), isNull(questions.deliveredAt)))
      .orderBy(asc(questions.answeredAt));
    return rows.filter(isRunBound);
  }

  /**
   * A consult's answer, as its asker may get it now: when a right was taken back since it was
   * recorded, its recorded answer is replaced by the reason, for good (`takeBackAnswer`), and never sent. Every
   * path that sends answers reads them through here: each write's (`writeAnswer`), a resume's carriage (`toCarry`, `startAgain`).
   */
  async checkedAnswer(q: QuestionRow): Promise<QuestionRow> {
    if (q.remember && q.answer?.kind === "permission" && q.answer.decision === "allow") {
      const current = await toolAnswerPermission(this.db, q);
      if (current === "deny")
        return { ...q, answer: { kind: "permission", decision: "deny", message: "This tool permission changed before the answer was delivered." } };
      if (q.answer.remember && current === "once") {
        const { remember: _scope, ...answer } = q.answer;
        void _scope;
        return { ...q, answer };
      }
    }
    // Only an "always allow" stored before `recordAnswer` refused it on these questions gets here.
    if (
      q.about?.toolId &&
      q.payload.kind === "permission" &&
      q.answer?.kind === "permission" &&
      q.answer.decision === "allow-always" &&
      !(await runnerGrantCurrent(this.db, q.runId, q.payload.toolName, q.about))
    )
      return { ...q, answer: { ...q.answer, decision: "allow" } };
    if (q.kind !== "consult" || q.answer?.kind !== "consult") return q;
    // A failure too: its reason may quote the consulted Job's error.
    const problem = await deliveryProblem(this.db, q);
    if (!problem || (q.answer.outcome === "failed" && q.answer.text === failed(problem).text)) return q;
    const replaced = await this.db.transaction((tx) => takeBackAnswer(tx, q.id, problem));
    // One its session received before, which a resume carries again, keeps its record and goes as the refusal.
    return replaced ?? { ...q, answer: failed(problem) };
  }

  /**
   * The session is gone. A write to the socket isn't a delivery to the session, and no event
   * proves which writes it read (one received after a write may have been sent before it): every
   * answer and chat message written since its start (or last resume) was written is marked
   * undelivered (answers orphaned, so they go as words), and the resume carries them again, even
   * those it saw: a duplicate beats a loss. Every path that resumes a lost session goes through
   * here first.
   */
  async unconfirmNow(step: StepRow) {
    const out: Out[] = [];
    await this.db.transaction((tx) => this.unconfirm(tx, step, out));
    this.host.publish(out);
  }

  /**
   * Steers whose session is gone, so no `steer-result` will settle them: ordinary messages now, in
   * flight until a turn ends after them. Codex may not have taken one: it is sent again.
   */
  async dropSteers(tx: Tx, step: StepRow) {
    const dropped = await tx
      .update(chatQueue)
      .set({ state: "dispatched", updatedAt: new Date() })
      .where(and(eq(chatQueue.stepRunId, step.id), eq(chatQueue.state, "steering")))
      .returning({ id: chatQueue.id });
    if (dropped.length && step.harness?.kind === "codex")
      await tx
        .update(messages)
        .set({ deliveredAt: null, input: null, carriedIn: null })
        .where(
          inArray(
            messages.id,
            dropped.map((d) => d.id),
          ),
        );
  }

  async unconfirm(tx: Tx, step: StepRow, out: Out[]) {
    await this.host.turn(tx, step, "unknown", out);
    // An unnumbered session's step before its rows, as `delivered` takes them: a Job's step isn't locked by `turn`.
    if (step.startInput === null) await tx.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.id, step.id)).for("no key update");
    await this.dropSteers(tx, step);
    // Its helpers went with it: its resume knows nothing of them.
    await helpersStopped(tx, step);
    // A runner session numbered by its adapter (protocol 43): delivered stays received. Its resume carries
    // again what its start carried and every input numbered after it (`toCarry`).
    if (step.startInput !== null) {
      await tx
        .update(stepRuns)
        .set({ carryFrom: step.startInput })
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.startInput, step.startInput)));
      return;
    }
    // Counted under the step's lock (`delivered`).
    this.losses.set(step.sessionId!, this.lostCount(step.sessionId!) + 1);
    // The new session of a reopened chat has not received any old transcript messages.
    if (step.resumeAfterSession && !step.startDeliveredAt) return;
    const since = step.startDeliveredAt ?? new Date(0);
    // Codex admits one input at a time: completed turns must not be replayed on reconnect.
    await tx
      .update(messages)
      .set({ deliveredAt: null })
      .where(
        and(
          eq(messages.stepRunId, step.id),
          eq(messages.role, "user"),
          gte(messages.deliveredAt, since),
          step.harness?.kind === "codex" ? eq(messages.id, step.codexInputId ?? "") : undefined,
        ),
      );
    const unconfirmed = await tx
      .update(questions)
      .set({ deliveredAt: null, orphaned: true })
      .where(and(eq(questions.sessionId, step.sessionId!), eq(questions.status, "answered"), gte(questions.deliveredAt, since)))
      .returning();
    // Written to the lost session: it may have acted on them before it was lost.
    await noteMayHaveRun(tx, step, unconfirmed.filter(isRunBound), out);
  }

  /**
   * What a resume's start doesn't carry, received by a lost session or not, is owed again (protocol 43):
   * numbered anew after that start, an answer as words (`orphaned`), and no longer Codex's admitted input,
   * which the turn's start would mark delivered. Both resume paths go through here (`resumeHere`,
   * `startAgain`). The step first, as every path takes it before its rows, and only while it still runs
   * `sessionId` (a continued chat's new session numbers its own); with `start`, only while that start is
   * the step's and not received (a receipt meanwhile delivered what it carried).
   */
  async oweAgain(step: { id: string; sessionId: string }, answers: string[], owed: string[], start?: number): Promise<void> {
    if (!answers.length && !owed.length) return;
    await this.db.transaction(async (tx) => {
      const [now] = await tx
        .select({ startInput: stepRuns.startInput, startDeliveredAt: stepRuns.startDeliveredAt, codexInputId: stepRuns.codexInputId })
        .from(stepRuns)
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, step.sessionId)))
        .for("update");
      if (!now || (start !== undefined && (now.startInput !== start || now.startDeliveredAt))) return;
      if (answers.length)
        await tx.update(questions).set({ deliveredAt: null, input: null, carriedIn: null, orphaned: true }).where(inArray(questions.id, answers));
      if (owed.length) await tx.update(messages).set({ deliveredAt: null, input: null, carriedIn: null }).where(inArray(messages.id, owed));
      if (now.codexInputId && [...answers, ...owed].includes(now.codexInputId))
        await tx.update(stepRuns).set({ codexInputId: null }).where(eq(stepRuns.id, step.id));
    });
  }

  /**
   * What a runner session reports of its inputs: their receipt (`receipt`), or what a finished turn
   * answered (protocol 62), kept for a resume of its CLI session (`toCarry`).
   */
  async reported(tx: Tx, step: StepRow, event: Extract<HarnessEvent, { type: "received" | "answered" }>): Promise<null> {
    if (event.type === "received") await this.receipt(tx, step, event.n, "receipt");
    else {
      // Under the number it was answered by, which a later numbering leaves behind (`toCarry` checks it at use).
      const answered = (table: typeof messages | typeof questions) => ({
        set: { transcriptInput: sql`case when ${inArray(table.input, event.n)} then ${table.input} else ${table.carriedIn} end` },
        where: and(isNotNull(table.deliveredAt), or(inArray(table.input, event.n), inArray(table.carriedIn, event.n))),
      });
      const m = answered(messages);
      await tx
        .update(messages)
        .set(m.set)
        .where(and(eq(messages.stepRunId, step.id), m.where));
      const q = answered(questions);
      await tx
        .update(questions)
        .set(q.set)
        .where(and(eq(questions.sessionId, step.sessionId!), q.where));
      spanEvent("engine.answered", { "dispand.step.id": step.id, "dispand.session.id": step.sessionId!, "dispand.count": event.n.length });
    }
    return null;
  }

  /**
   * A runner's receipt of the session's inputs up to `n` (protocol 43), in an event's transaction or
   * from its `hello` (`source`): its start is delivered once `n` reaches its number, and so is what
   * that start carries; so is every input numbered up to `n`.
   */
  async receipt(tx: Tx, step: StepRow, n: number, source: "receipt" | "hello") {
    // Past what was numbered for the session, no runner took it: kept, it would make every later receipt look old.
    const ahead = n > step.inputsNumbered;
    counts.counter("dispand.engine.receipts").add(1, { "dispand.receipt.source": source, ...(ahead ? { "dispand.result": "ahead" } : {}) });
    if (ahead) return;
    const start = step.startInput !== null && n >= step.startInput && !step.startDeliveredAt;
    if (n <= step.inputsReceived && !start) return;
    const at = new Date();
    await tx
      .update(stepRuns)
      .set({ inputsReceived: sql`greatest(${stepRuns.inputsReceived}, ${n})`, ...(start ? { startDeliveredAt: at } : {}) })
      .where(eq(stepRuns.id, step.id));
    const upTo = (table: typeof messages | typeof questions) => and(isNull(table.deliveredAt), or(lte(table.input, n), lte(table.carriedIn, n)));
    await tx
      .update(messages)
      .set({ deliveredAt: at, writtenAt: sql`coalesce(${messages.writtenAt}, ${at.toISOString()}::timestamptz)` })
      .where(and(eq(messages.stepRunId, step.id), upTo(messages)));
    await tx
      .update(questions)
      .set({ deliveredAt: at })
      .where(and(eq(questions.sessionId, step.sessionId!), upTo(questions)));
    spanEvent("engine.receipt", { "dispand.step.id": step.id, "dispand.session.id": step.sessionId!, "dispand.receipt.source": source });
  }

  /** What the runner listed in its `hello` as taken (`received`) is recorded as its receipts would be. */
  async receivedAtHello(step: StepRow, n: number) {
    await this.db.transaction(async (tx) => {
      const [now] = await tx
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, step.sessionId!)))
        .for("update");
      if (now) await this.receipt(tx, now, n, "hello");
    });
  }

  /**
   * What a held CLI session (`holdCli`) may not have read, given back at its held turn-end and again at
   * its end, which may come without one (its CLI exited, a release or a reconnect stopped it): a chat's
   * message, a steer the hold cut on its way, a Codex input. Each goes again in the resume's prompt; one
   * it ran is in its transcript too, which the agent then sees twice. Given back once: its queue rows are
   * acknowledged, so a second call, or a later hold of the resumed turn, finds nothing.
   */
  async heldInputsBack(tx: Tx, step: StepRow, started = false) {
    const codex = step.harness?.kind === "codex";
    // A steer aimed at the turn still running when it was cut, its input Codex's for the next turn (a steer on its way, or one
    // that went as the next message): that turn never started, so it goes again.
    const [steer] = step.codexInputId
      ? await tx.select({ state: chatQueue.state, turn: chatQueue.steerTurn }).from(chatQueue).where(eq(chatQueue.id, step.codexInputId))
      : [];
    const next = steer && (steer.state === "steering" || (steer.turn !== null && steer.turn === step.turnId)) ? step.codexInputId : null;
    const cut = or(eq(chatQueue.state, "steering"), and(eq(chatQueue.state, "dispatched"), isNull(chatQueue.ackedAt)));
    const open = await tx
      .select({ id: chatQueue.id, state: chatQueue.state, turn: chatQueue.steerTurn })
      .from(chatQueue)
      .where(and(eq(chatQueue.stepRunId, step.id), cut))
      .for("update");
    // A steer's result, if one still comes, then matches nothing.
    if (open.length)
      await tx
        .update(chatQueue)
        .set({ state: "dispatched", ackedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(chatQueue.stepRunId, step.id), cut));
    // Owed again: a write still settling marks nothing delivered (a runner's waits for its receipt, and this numbers it anew),
    // but the input a Codex turn that had started when its runner paused it (protocol 63) started on: it is in its transcript.
    // Not a steer that went as a next message: which of those started a turn isn't recorded, so each goes again (one that ran
    // is then read twice, none is lost).
    const kept = (m: (typeof open)[number]) => codex && started && m.state === "dispatched" && m.turn === null;
    const back = open.filter((m) => !kept(m)).map((m) => m.id);
    if (back.length)
      await tx
        .update(messages)
        .set({ deliveredAt: null, input: null, carriedIn: null })
        .where(and(eq(messages.stepRunId, step.id), inArray(messages.id, back)));
    if (codex && step.codexInputId && (!started || step.codexInputId === next)) {
      await tx
        .update(messages)
        .set({ deliveredAt: null, input: null, carriedIn: null })
        .where(and(eq(messages.id, step.codexInputId), eq(messages.stepRunId, step.id)));
      await tx
        .update(questions)
        .set({ deliveredAt: null, input: null, carriedIn: null })
        .where(and(eq(questions.id, step.codexInputId), eq(questions.stepRunId, step.id)));
    }
    await tx.update(stepRuns).set({ codexInputId: null, turnId: null }).where(eq(stepRuns.id, step.id));
  }
}
