import type { ChatSelection } from "../harnesses/model.ts";
import { checkChatSelection } from "./chat-selection.ts";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, notExists, or, type SQL, sql } from "drizzle-orm";
import { invokedAccess, invokedSnapshot } from "../assistant/invoke.ts";
import { recordAudit } from "../audit/record.ts";
import { takeChatFiles } from "../data/files.ts";
import type { Db, Tx } from "../db/client.ts";
import type { PendingAction } from "../db/jsonb.ts";
import { inRunScope, inScope, SYSTEM } from "../db/scope.ts";
import { attachments, chatQueue, harnesses, messages, type MessageFile, questions, runners, runs, skillPackages, stepRuns } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { errorKind, logError } from "../log.ts";
import { message } from "../messages/index.ts";
import { stepGrant } from "../runners/grants.ts";
import type { SecretBox } from "../secrets.ts";
import { budgetHolds, type StepHold } from "../spending/holds.ts";
import type { SetupEvent, SwitchRef, SwitchSide } from "../messages/record-result.ts";
import { hasRole } from "../workspace/authorize.ts";
import { notHeld } from "../workspace/gate.ts";
import { inJobTrace, inSpan, markSpan, meter, spanEvent, tracer } from "../telemetry/index.ts";
import { ACTIVE_RUN, idleChat } from "./discovery.ts";
import { EngineError } from "./errors.ts";
import { CLOUD_SOURCE, type HarnessAdapter, type InterruptOutcome } from "./harness.ts";
import { messageText } from "./message-parts.ts";
import { newRoot, rootGoing } from "./roots.ts";
import { REFUSES_NONE, refusedOf, take, type Refused } from "./slots.ts";
import { markSteered, runnerTakesSteering } from "./steering.ts";
import { ACTIVE_STEP, followHarness, movedRunner, OPEN_STEP, owesAnswer, reopen, replaceSession } from "./step-lifecycle.ts";
import { defOf, lockRun, oweSetupWake, personOf, pushStep, release, rootGoingLocked } from "./step-rows.ts";
import { continuationNode, messageView, type Out, queuedView, type QuestionRow, type StepRow, stepView } from "./views.ts";

const traces = tracer("engine");
const counts = meter("engine");

/**
 * What a woken session reads (`wakeChat`): a fixed sentence, never the tool's name or anything a person
 * wrote, saying it is Dispand's and not the person's.
 */
export const WAKE_TEXT =
  "[Dispand, not the person] A step of this conversation's setup was just completed: a tool signed in or its settings saved, a model or a runner connected, a drafted agent set up, every required step you asked the person to do ticked (their word that it is done: nothing checked it), or one they can't do. Read setup_readiness, then carry on with what the setup still needs, or tell the person it is ready.";

/** What a run's chat calls on the engine and its parts, looked up when called. */
type Host = {
  publish(out: Out[]): void;
  ask(stepId: string): void;
  resume(listed: StepRow): Promise<void>;
  stopSession(sessionId: string, source: string): void;
  advance(runId: string): Promise<void>;
  hold(tx: Tx, stepId: string, action: PendingAction, out: Out[], options?: { decided?: StepHold | null }): Promise<void>;
  complete(tx: Tx, step: StepRow, outputs: Record<string, string>, out: Out[]): Promise<boolean>;
  finishRun(tx: Tx, runId: string, status: "succeeded" | "failed", error: string | null, out: Out[]): Promise<void>;
  endSessions(sessions: StepRow[]): void;
  expire(tx: Tx, where: SQL, out: Out[], stop: "stopped"): Promise<void>;
  syncWaiting(tx: Tx, stepId: string, runId: string, out: Out[]): Promise<void>;
  reply(tx: Tx, stepId: string, ids: string[], userId: string, out: Out[]): Promise<QuestionRow[]>;
  replied(ended: QuestionRow[]): Promise<void>;
  endChatWait(tx: Tx, chat: StepRow, userId: string, out: Out[]): Promise<{ stepId: string; got: "working" | "queued" } | null>;
  handOver(stepId: string): Promise<void>;
};

/** A person's message to a chat, with the Approvals it answers. */
export type ChatMessage = { text: string; skillId?: string; attachmentIds: string[]; continueChat: boolean; answers?: string[] };

/** What the engine shares with its chats: its database, its harness adapter, its `SecretBox`, and its `keep`. */
type Shared = {
  db: Db;
  adapter: HarnessAdapter;
  secrets: SecretBox | undefined;
  keep: (work: Promise<void>) => void;
};

/**
 * The skill a chat message invokes (`/name`), put in the run's snapshot: whether the session must
 * start again to load it (`refresh`), and the message's text as the session reads it.
 */
async function selectSkill(
  tx: Tx,
  runId: string,
  chat: StepRow,
  { skillId, moved, previousStatus, text }: { skillId: string; moved: string | null; previousStatus: StepRow["status"]; text: string },
): Promise<{ refresh: boolean; text: string }> {
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
  if (!run?.snapshot || run.def?.trigger.field.type !== "chat") throw new EngineError("INVALID", message("engine.skillChatOnly"));
  const selected = await invokedSnapshot(
    tx,
    run.workspaceId,
    run.snapshot,
    skillId,
    moved ?? (chat.runnerId === CLOUD_SOURCE ? null : (chat.runnerId ?? undefined)),
  );
  await invokedAccess(tx, runId, selected.packageId);
  const adds = selected.snapshot.tools.some((t) => !run.snapshot!.tools.some((old) => old.toolId === t.toolId));
  const refresh = !run.snapshot.skills.some((s) => s.packageId === selected.packageId) || adds;
  // shortcut: Codex's `thread/resume` takes no dynamic tools, which a sandboxed session's are, so the thread this
  // chat resumes would never get the new ones (#244); lifted once it does (`apps/runner/src/codex/resume-tools.test.ts`).
  if (adds && !moved && chat.harness?.kind === "codex" && chat.cliSessionId && chat.runnerId) {
    const [runner] = await tx.select({ clis: runners.clis }).from(runners).where(eq(runners.id, chat.runnerId));
    if (runner?.clis.sandboxed) throw new EngineError("INVALID", message("engine.skillCodexTools"));
  }
  if (refresh && OPEN_STEP.includes(previousStatus) && chat.sessionId && (chat.working || !chat.cliSessionId))
    throw new EngineError("INVALID", message("engine.skillWait"));
  await tx.update(runs).set({ snapshot: selected.snapshot }).where(eq(runs.id, runId));
  // A community skill is outside text: the conversation is steered before its session can read it (`engine/steering.ts`).
  const [picked] = await tx.select({ community: skillPackages.community }).from(skillPackages).where(eq(skillPackages.id, selected.packageId));
  if (picked?.community) await markSteered(tx, runId, "community-skill");
  // CLI invocations retain their native name; cloud sessions use the skill loader.
  return { refresh, text: chat.runnerId === CLOUD_SOURCE ? `Use the ${selected.invocation} skill.${text.replace(/^\/\S+/, "")}` : text };
}

/** A setup's wake, audited by ids and kinds: the tool's, harness's or agent's id and the event's kind, never its name. */
async function recordWake(tx: Tx, runId: string, stepId: string, wake: { wake: SetupEvent; actorId: string }): Promise<void> {
  const { kind: _kind, event, name: _name, ...ids } = wake.wake;
  const [run] = await tx.select({ workspaceId: runs.workspaceId, ownerId: runs.ownerId, agentId: runs.agentId }).from(runs).where(eq(runs.id, runId));
  await recordAudit(tx, {
    workspaceId: run!.workspaceId,
    ownerId: run!.ownerId,
    actor: { type: "user", userId: wake.actorId },
    agentId: run!.agentId,
    jobId: runId,
    action: "job.woken",
    resource: { type: "job", id: runId },
    details: { ...ids, operation: event },
  });
  spanEvent("engine.chat.woken", { "dispand.run.id": runId, "dispand.step.id": stepId });
}

/** Whether the chat `stepId` shows a setup card: only such a conversation is woken by a setup step. */
async function hasSetupCard(tx: Tx, stepId: string): Promise<boolean> {
  const [card] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.stepRunId, stepId), eq(messages.role, "tool"), sql`${messages.result}->>'kind' = 'setup'`))
    .limit(1);
  return !!card;
}

/** Whether the newest input of the chat `stepId` is a wake its agent hasn't answered yet: two steps done at once don't give two turns at once. */
async function wakeUnanswered(tx: Tx, stepId: string): Promise<boolean> {
  const [last] = await tx
    .select({ role: messages.role, result: messages.result })
    .from(messages)
    .where(and(eq(messages.stepRunId, stepId), inArray(messages.role, ["user", "assistant"])))
    .orderBy(desc(messages.position))
    .limit(1);
  return last?.role === "user" && !!last.result && "kind" in last.result && last.result.kind === "event";
}

/** Who a chat message is from: the run's person, until a message names its sender. A run with none takes no message yet. */
async function senderOf(tx: Tx, runId: string): Promise<string> {
  const person = await personOf(tx, runId);
  if (!person) throw new EngineError("CLOSED", message("auth.ownerOnly"));
  return person;
}

/**
 * A run's chat: the owner's messages, each sent to its session (`chatInput`) or queued while the
 * chat is busy (`chat_queue`), the queue's dispatch once it is idle (`drainQueue`), a queued
 * message steered into the turn under way, edited or taken back, and the slot a chat's next turn
 * takes (`takeChatSlot`, `claimCloudTurn`); its turns, interrupted (`interruptChat`, `withdrawTurn`)
 * or, once quiet long enough, completed (`settleIdleChats`).
 */
export class Chats {
  private readonly db: Db;
  /** The engine's harness adapter: an interrupt goes through it. */
  private readonly adapter: HarnessAdapter;
  /** Seals each Job's token; without one, Jobs get no token (and no Job endpoint). */
  private readonly secrets: SecretBox | undefined;
  /** The engine's `keep`: `stop()` waits for what it keeps. */
  private readonly keep: (work: Promise<void>) => void;

  constructor(
    { db, adapter, secrets, keep }: Shared,
    private readonly host: Host,
  ) {
    this.db = db;
    this.adapter = adapter;
    this.secrets = secrets;
    this.keep = keep;
  }

  /** Whether the install refuses an organization now, read at each use (`refusedOf`). */
  private get refused(): Refused {
    return refusedOf(this.db);
  }

  /** Save a person's choice without starting a turn. Its next message replaces the idle session. */
  async setChatSelection(runId: string, choice: ChatSelection, actorId: string) {
    const out: Out[] = [];
    await this.db.transaction(async (tx) => {
      const run = await lockRun(tx, runId);
      if (!run || run.ownerId !== actorId || run.contentRemovedAt) throw new EngineError("NOT_FOUND", message("workflows.runNotFound"));
      const def = await defOf(run, tx);
      const [step] = await tx
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, run.id), eq(stepRuns.nodeId, def.trigger.field.id)))
        .for("update");
      if (!step || (run.source === "agent" && !run.agentId)) throw new EngineError("CLOSED", message("engine.chatOver"));
      // A steered conversation goes on only where a session can start steered (`launchHere`): never on an older runner,
      // refused here, before the choice is kept.
      if (run.steeredAt) {
        const [h] = await tx
          .select({ runnerId: harnesses.runnerId })
          .from(harnesses)
          .where(and(eq(harnesses.id, choice.harnessId), eq(harnesses.workspaceId, run.workspaceId)));
        if (h?.runnerId && !(await runnerTakesSteering(tx, h.runnerId))) throw new EngineError("INVALID", message("engine.selectionSteered"));
      }
      await checkChatSelection(tx, run.workspaceId, def, choice, run.snapshot);
      if (step.chatSelection?.harnessId === choice.harnessId && step.chatSelection.model === choice.model && step.chatSelection.effort === choice.effort)
        return;
      if (
        OPEN_STEP.includes(step.status) &&
        (step.status !== "running" ||
          step.turnStatus !== "idle" ||
          step.working ||
          step.pendingAction ||
          (step.resumeAfterSession && !step.resumeAfterSession.ended) ||
          step.codexInputId ||
          (await this.chatBusy(tx, step, true)))
      )
        throw new EngineError("CLOSED", message("engine.selectionWait"));
      if (step.sessionId && OPEN_STEP.includes(step.status)) {
        const [awaiting] = await tx
          .select({ id: questions.id })
          .from(questions)
          .where(
            and(
              eq(questions.sessionId, step.sessionId),
              or(eq(questions.status, "pending"), and(eq(questions.status, "answered"), isNull(questions.deliveredAt))),
            ),
          )
          .limit(1);
        if (awaiting) throw new EngineError("CLOSED", message("engine.selectionWait"));
      }
      const switched = await this.switchLine(tx, run, step, choice);
      const [row] = await tx
        .update(stepRuns)
        .set({ chatSelection: { ...choice, pending: true } })
        .where(eq(stepRuns.id, step.id))
        .returning();
      if (switched) out.push({ type: "message", message: messageView(switched) });
      // Moved off the harness it runs on, its credential is chosen again and may be their own subscription: a turn owed
      // before, maybe to a runner connecting, isn't given there. Their message, which applies the choice, is its next
      // turn. One owed while a choice already moved it is theirs (`takeWake`), and stays.
      const runsOn = step.harness?.id;
      if (choice.harnessId !== runsOn && (!step.chatSelection?.pending || step.chatSelection.harnessId === runsOn)) await oweSetupWake(tx, run.id, null);
      if (run.snapshot) {
        const { model: _model, effort: _effort, ...snapshot } = run.snapshot;
        await tx
          .update(runs)
          .set({
            snapshot: {
              ...snapshot,
              harnessId: choice.harnessId,
              ...(choice.model ? { model: choice.model } : {}),
              ...(choice.effort ? { effort: choice.effort } : {}),
            },
          })
          .where(eq(runs.id, run.id));
      }
      out.push({ type: "step", step: stepView(row!) });
      spanEvent("engine.chat.selection", { "dispand.run.id": run.id, "dispand.step.id": step.id });
      if (run.source === "agent")
        await recordAudit(tx, {
          workspaceId: run.workspaceId,
          ownerId: actorId,
          actor: { type: "user", userId: actorId },
          agentId: run.agentId,
          jobId: run.id,
          action: "job.chatSelection",
          resource: { type: "job", id: run.id },
          details: { harnessId: choice.harnessId },
        });
    });
    this.host.publish(out);
  }

  /**
   * The line a chat shows where its person picked another harness or model: what it ran on (its last choice, else the
   * harness its step resolved to, else what its agent was set to) and what it runs on next, each by its harness's name and its model, or the harness's own.
   * None when neither changes (only its effort did).
   */
  private async switchLine(
    tx: Tx,
    run: { id: string; ownerId: string | null; snapshot: { harnessId: string; model?: string } | null },
    step: StepRow,
    choice: ChatSelection,
  ) {
    // As its step says it runs (`stepView`): its harness as resolved, a "Match tags" rule's pick included.
    const was =
      step.chatSelection ??
      (step.harness
        ? { harnessId: step.harness.id, model: step.harness.model ?? null }
        : run.snapshot && { harnessId: run.snapshot.harnessId, model: run.snapshot.model });
    if (!was) return undefined;
    const named = await tx
      .select({ id: harnesses.id, name: harnesses.name, model: harnesses.model })
      .from(harnesses)
      .where(inArray(harnesses.id, [was.harnessId, choice.harnessId]));
    const side = (pick: { harnessId: string; model?: string | null | undefined }): SwitchSide | undefined => {
      const h = named.find((n) => n.id === pick.harnessId);
      return h && { harness: h.name, model: pick.model ?? h.model ?? null };
    };
    const from = side(was);
    const to = side(choice);
    if (!from || !to || (was.harnessId === choice.harnessId && from.model === to.model)) return undefined;
    const result: SwitchRef = { kind: "switch", from, to };
    const [line] = await tx
      .insert(messages)
      .values({ id: newId("msg"), ownerId: run.ownerId, runId: run.id, stepRunId: step.id, role: "tool", text: "switch", result })
      .returning();
    return line;
  }

  /** Complete a quiet chat and retire its harness while the transcript is still resumable. */
  async settleIdleChats(): Promise<void> {
    const cutoff = new Date(Date.now() - 30 * 60_000);
    const due = and(eq(stepRuns.status, "running"), lte(stepRuns.idleSince, cutoff));
    // A manager's answer starts no turn, and the items it approves are made after it (`platform/manager-steps.ts`): it counts as activity.
    const answered = this.db
      .select({ id: questions.id })
      .from(questions)
      .where(and(eq(questions.runId, stepRuns.runId), gt(questions.answeredAt, cutoff)));
    const candidates = await inScope(SYSTEM, () =>
      this.db
        .select({ id: stepRuns.id, runId: stepRuns.runId })
        .from(stepRuns)
        .innerJoin(runs, eq(runs.id, stepRuns.runId))
        .where(and(due, notHeld(runs.workspaceId))),
    );
    for (const { id, runId } of candidates)
      await inRunScope(this.db, runId, async () => {
        const out: Out[] = [];
        const eligible = and(eq(stepRuns.id, id), due, idleChat, notExists(answered));
        const [candidate] = await this.db.select({ id: stepRuns.id }).from(stepRuns).where(eligible);
        if (!candidate) return;
        const settled = await this.db.transaction(async (tx) => {
          // The organization gate doesn't hold it: settling an idle chat ends work, it starts none.
          if (!(await rootGoingLocked(tx, runId, REFUSES_NONE))) return;
          const run = await lockRun(tx, runId, { skipLocked: true });
          if (run?.status !== "running") return;
          // A concurrent input or harness event wins. Read the blockers again under the step lock.
          const [locked] = await tx.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.id, id)).for("update", { skipLocked: true });
          if (!locked) return;
          const [step] = await tx.select().from(stepRuns).where(eligible);
          if (!step) return;
          const [reply] = await tx
            .select({ text: messageText })
            .from(messages)
            .where(and(eq(messages.stepRunId, id), eq(messages.role, "assistant")))
            .orderBy(desc(messages.position))
            .limit(1);
          await this.host.complete(tx, step, { result: reply?.text ?? "" }, out);
          await this.host.finishRun(tx, runId, "succeeded", null, out);
          return { step, run };
        });
        if (settled) {
          inJobTrace(settled.run, () => markSpan(traces, "engine.chat.idle-completed", { "dispand.run.id": runId, "dispand.step.id": id }));
          this.host.publish(out);
          this.host.endSessions([settled.step]);
        }
      });
  }

  /** Stops the reported turn, without ending its Job or treating a pending question as approved. */
  async interruptChat(runId: string, turnId: string): Promise<{ outcome: InterruptOutcome }> {
    return traces.startActiveSpan(
      "engine.interrupt",
      { attributes: { "dispand.run.id": runId, "dispand.turn.id": turnId } },
      async (span): Promise<{ outcome: InterruptOutcome }> => {
        try {
          const [run] = await this.db.select().from(runs).where(eq(runs.id, runId));
          if (!run) throw new EngineError("NOT_FOUND", message("workflows.runNotFound"));
          const [step] = await this.db
            .select()
            .from(stepRuns)
            .where(
              and(
                eq(stepRuns.runId, runId),
                eq(stepRuns.turnId, turnId),
                eq(stepRuns.turnStatus, "running"),
                eq(stepRuns.interruptible, true),
                inArray(stepRuns.status, ACTIVE_STEP),
              ),
            );
          if (!ACTIVE_RUN.includes(run.status) || !step?.start?.interactive || !step.sessionId) return { outcome: "stale" };
          const [lastInput] = await this.db
            .select({ position: messages.position })
            .from(messages)
            .where(and(eq(messages.stepRunId, step.id), eq(messages.role, "user")))
            .orderBy(desc(messages.position))
            .limit(1);
          const [target] = await this.db
            .update(stepRuns)
            .set({ interruptAfterPosition: lastInput?.position ?? -1 })
            .where(
              and(
                eq(stepRuns.id, step.id),
                eq(stepRuns.sessionId, step.sessionId),
                eq(stepRuns.turnId, turnId),
                eq(stepRuns.interruptible, true),
                eq(stepRuns.turnStatus, "running"),
                inArray(stepRuns.status, ACTIVE_STEP),
              ),
            )
            .returning();
          if (!target) return { outcome: "stale" };
          let outcome: InterruptOutcome;
          try {
            outcome = (await this.adapter.interrupt?.(step.sessionId, turnId)) ?? "failed";
          } catch {
            outcome = "failed";
          }
          span.setAttribute("dispand.result", outcome);
          const out: Out[] = [];
          await this.db.transaction(async (tx) => {
            await lockRun(tx, runId);
            if (run.source === "agent")
              await recordAudit(tx, {
                workspaceId: run.workspaceId,
                ownerId: run.ownerId,
                actor: run.ownerId ? { type: "user", userId: run.ownerId } : { type: "job", runId },
                agentId: run.agentId,
                jobId: runId,
                action: "job.turnInterrupt",
                resource: { type: "job", id: runId },
                details: { status: outcome },
              });
            if (outcome !== "requested") return;
            await this.withdrawTurn(tx, step, turnId, out);
          });
          this.host.publish(out);
          await this.drainQueue(step.id);
          return { outcome };
        } finally {
          span.end();
        }
      },
    );
  }

  async withdrawTurn(tx: Tx, step: StepRow, turnId: string, out: Out[]) {
    const [current] = await tx
      .update(stepRuns)
      .set({ interruptible: false })
      .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, step.sessionId!), eq(stepRuns.turnId, turnId), inArray(stepRuns.status, ACTIVE_STEP)))
      .returning();
    if (!current) return;
    out.push({ type: "step", step: stepView(current) });
    await this.host.expire(tx, eq(questions.stepRunId, step.id), out, "stopped");
    await this.host.syncWaiting(tx, step.id, step.runId, out);
    if (current.turnStatus === "idle" && (await this.interruptedInputFinished(tx, current))) {
      // Consume the cleanup boundary before a continuation can claim another slot or queue position.
      await tx.update(stepRuns).set({ interruptAfterPosition: null }).where(eq(stepRuns.id, current.id));
      await release(tx, current, out, this.refused);
    }
  }

  private async interruptedInputFinished(tx: Tx, step: StepRow): Promise<boolean> {
    if (step.interruptAfterPosition === null) return false;
    if (step.harness?.kind === "codex") return true;
    const [newer] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.stepRunId, step.id), eq(messages.role, "user"), sql`${messages.position} > ${step.interruptAfterPosition}`))
      .limit(1);
    return !newer;
  }

  /**
   * The owner's next chat message to the run's chat session. While the chat is busy (a turn under
   * way or about to start, or messages queued before it) it is queued instead (`chat_queue`), and
   * sent once the chat is idle (`drainQueue`); returns its id then. `answers`: the Approvals waiting
   * above it, which it ends as not approved (`QuestionFlow.reply`): it then joins the turn they held,
   * as a message sent now does (`steer`).
   */
  async sendChat(runId: string, input: ChatMessage): Promise<{ queuedId?: string }> {
    return this.chatInput(runId, input);
  }

  /**
   * Wakes the run's chat without a message from its person, once a step of its setup is done (a tool
   * signed in, its settings saved): an input row of Dispand's (`SetupEvent`, no sender) gives its agent
   * a turn, as a message would, under the same locks, root and slot. Only a conversation with a setup
   * card wakes, once its chat is quiet (no turn under way, nothing queued or unanswered, its last input not a wake
   * still unanswered) and its root goes on (not paused, not over budget); until then the turn is owed (`oweSetupWake`)
   * and `wakeOwed` gives it, unless its person moves the chat to another harness meanwhile (`setChatSelection`). A chat
   * completed after a quiet while is taken up again, as by a message. True when it woke.
   */
  wakeChat(runId: string, event: SetupEvent, actorId: string): Promise<boolean> {
    return inSpan(traces, "engine.chat.wake", { "dispand.run.id": runId }, errorKind, async (span) => {
      const result = await this.chatInput(runId, { wake: event, actorId }).catch(async (err: unknown) => {
        if (!(err instanceof EngineError)) throw err;
        // Over for good, its runner gone or its content removed: nothing can take that turn.
        await oweSetupWake(this.db, runId, null);
        return { skipped: "gone" as const };
      });
      const woken = !("skipped" in result) || result.skipped === undefined;
      span.setAttribute("dispand.result", woken ? "woken" : "skipped");
      counts.counter("dispand.setup.wakes").add(1, { "dispand.result": woken ? "woken" : "skipped" });
      return woken;
    });
  }

  /** Gives the run's chat the turn a setup step done meanwhile owes it (`oweSetupWake`), if it can take it now; otherwise it stays owed. */
  async wakeOwed(runId: string): Promise<void> {
    const [run] = await this.db
      .select({ ownerId: runs.ownerId })
      .from(runs)
      .where(and(eq(runs.id, runId), isNotNull(runs.setupWakeAt)));
    if (run?.ownerId)
      await this.wakeChat(runId, { kind: "event", event: "steps-changed" }, run.ownerId).catch((err: unknown) =>
        logError("setup wake failed", err, { ref: runId }),
      );
  }

  /** `wakeOwed` for every chat between turns that owes one: what held it (a pause, a budget, a Question, a restart) may be over. */
  async wakeAllOwed(): Promise<void> {
    const owed = await inScope(SYSTEM, () =>
      this.db
        .selectDistinct({ id: runs.id })
        .from(runs)
        .innerJoin(stepRuns, eq(stepRuns.runId, runs.id))
        .where(
          and(
            notHeld(runs.workspaceId),
            isNotNull(runs.setupWakeAt),
            inArray(runs.status, ["running", "succeeded"]),
            isNotNull(stepRuns.sessionId),
            or(eq(stepRuns.status, "succeeded"), and(eq(stepRuns.status, "running"), isNotNull(stepRuns.idleSince))),
          ),
        ),
    );
    for (const { id } of owed) await inRunScope(this.db, id, () => this.wakeOwed(id));
  }

  /**
   * In `tx`, the chat locked: ends the Approvals the message answers, then keeps it (`queuedId`) while the chat is
   * busy, or sends it into the turn those Approvals held.
   */
  private async answerFirst(
    tx: Tx,
    chat: StepRow,
    input: ChatMessage,
    now: { waits: boolean; going: boolean; shareVersion: number | undefined; woke: boolean },
    out: Out[],
  ): Promise<{ ended: QuestionRow[]; chat: StepRow; queuedId?: string }> {
    const ended = input.answers?.length ? await this.host.reply(tx, chat.id, input.answers, await senderOf(tx, chat.runId), out) : [];
    // The answers took the step back to work.
    const [after] = ended.length ? await tx.select().from(stepRuns).where(eq(stepRuns.id, chat.id)) : [chat];
    // A message that just ended the chat's wait goes with its wake, after those queued before it (`sendQueued`): a cloud turn
    // held by `jobs_wait` still reads as running. One a queued skill still stands before waits behind it in the queue.
    if (now.woke ? await this.sendQueued(tx, chat, out) : !now.waits && !(await this.chatBusy(tx, after!, true))) return { ended, chat: after! };
    const item = await this.enqueue(tx, chat.runId, chat.id, input, out);
    // Not while another question still holds the turn: then the message waits for the turn's end.
    if (ended.length && now.going && !item.skillId && this.takesNow(after!, now.shareVersion) && !(await this.asks(tx, chat.id)))
      await this.steer(tx, after!, item, out);
    return { ended, chat: after!, queuedId: item.id };
  }

  /**
   * The chat's queued messages, oldest first, made its messages now, as a dispatch makes each (`chatInput`), so a wake carries
   * them in order: up to a skill's, which goes as its own turn. True when none is left before a message sent now.
   */
  private async sendQueued(tx: Tx, chat: StepRow, out: Out[]): Promise<boolean> {
    const pending = await tx
      .select()
      .from(chatQueue)
      .where(and(eq(chatQueue.stepRunId, chat.id), eq(chatQueue.state, "pending")))
      .orderBy(asc(chatQueue.position))
      .for("update");
    for (const item of pending) {
      if (item.skillId) return false;
      const [dispatched] = await tx
        .update(chatQueue)
        .set({ state: "dispatched", text: "", files: null, updatedAt: new Date() })
        .where(eq(chatQueue.id, item.id))
        .returning();
      spanEvent("engine.queue", { "dispand.queue.action": "dispatch", "dispand.step.id": chat.id });
      out.push({ type: "queued", queued: queuedView(dispatched!) });
      const [row] = await tx
        .insert(messages)
        .values({
          id: item.id,
          ownerId: item.ownerId,
          runId: chat.runId,
          stepRunId: chat.id,
          role: "user",
          text: item.text,
          ...(item.files?.length ? { files: item.files } : {}),
        })
        .returning();
      out.push({ type: "message", message: messageView(row!) });
    }
    return true;
  }

  /** Keeps a message until its chat can take it: after the turn under way, or once its session owes no answer. */
  private async enqueue(tx: Tx, runId: string, chatStepId: string, input: { text: string; skillId?: string; attachmentIds: string[] }, out: Out[]) {
    const sender = await senderOf(tx, runId);
    const taken = await takeChatFiles(tx, sender, runId, input.attachmentIds);
    const [item] = await tx
      .insert(chatQueue)
      .values({
        id: newId("msg"),
        ownerId: sender,
        runId,
        stepRunId: chatStepId,
        text: input.text,
        skillId: input.skillId ?? null,
        ...(taken.length ? { files: taken } : {}),
      })
      .returning();
    out.push({ type: "queued", queued: queuedView(item!) });
    spanEvent("engine.queue", { "dispand.queue.action": "enqueue", "dispand.step.id": chatStepId });
    return item!;
  }

  /** The chat about to start a new session: on the harness and model chosen since (`setChatSelection`), or as it was, its conversation being shared, or no longer. */
  private async startedAnew(tx: Tx, chat: StepRow, previous: StepRow, out: Out[]): Promise<StepRow> {
    const options = { refused: this.refused, secrets: this.secrets };
    if (!previous.chatSelection?.pending) {
      if (!chat.sessionId) return chat;
      const fresh = await followHarness(tx, chat, out, { ...options, renew: true });
      if (!fresh) throw new EngineError("CLOSED", message("engine.chatOver"));
      return fresh;
    }
    const { pending: _pending, ...choice } = previous.chatSelection;
    if (OPEN_STEP.includes(previous.status) && chat.sessionId) {
      const fresh = await followHarness(tx, chat, out, { ...options, selection: choice });
      if (!fresh) throw new EngineError("CLOSED", message("engine.selectionWait"));
      chat = fresh;
    }
    const [configured] = await tx.update(stepRuns).set({ chatSelection: choice, harnessId: choice.harnessId }).where(eq(stepRuns.id, chat.id)).returning();
    return configured!;
  }

  /** Whether the chat takes this wake now, its turn no longer owed; otherwise why not, and while it is only busy the turn stays owed. */
  private async takeWake(
    tx: Tx,
    chat: StepRow,
    input: { wake: SetupEvent; actorId: string },
    on: { going: boolean; waits: boolean; owed: boolean },
  ): Promise<"busy" | "gone" | null> {
    // Read by its agent, or unticked, since it was found owed.
    if (input.wake.event === "steps-changed" && !on.owed) return "gone";
    // Its person left the workspace since: no turn under their name.
    const [theirs] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, chat.runId), hasRole(tx, input.actorId, runs.workspaceId)));
    if (!theirs) throw new EngineError("CLOSED", message("engine.chatOver"));
    // Under the chat step's lock, so of two wakes at once the second finds the first's row unanswered.
    // Running, never waiting: a Question or an Approval still open is the person's to answer first. Or completed
    // (`settleIdleChats`): a step can take them longer than a chat stays open.
    const ready = on.going && (chat.status === "succeeded" || (chat.status === "running" && !on.waits));
    const card = await hasSetupCard(tx, chat.id);
    // A model just chosen is applied by its person's next message, never by a wake: it may spend their own subscription.
    const chosen = !!chat.chatSelection?.pending;
    if (!card || !ready || chosen || (await this.chatBusy(tx, chat, true)) || (await wakeUnanswered(tx, chat.id))) {
      // Nor owed for a runner connecting, which isn't the person's doing: it would run on that subscription after their message.
      if (card && !(chosen && input.wake.event === "runner-connected")) await oweSetupWake(tx, chat.runId, new Date());
      return "busy";
    }
    await oweSetupWake(tx, chat.runId, null);
    return null;
  }

  /**
   * Sends one message to the run's chat: the owner's (`text`), or a queued one (`queuedId`), which
   * goes only while it is still pending and the chat is idle: its claim and its message are one
   * transaction, under the chat step's lock, so an edit or removal and this dispatch have one
   * winner, and a dispatched item is written once.
   */
  private async chatInput(
    runId: string,
    input: ChatMessage | { queuedId: string } | { wake: SetupEvent; actorId: string },
  ): Promise<{ queuedId?: string; sent?: boolean; skipped?: "busy" | "gone" }> {
    const steps = await this.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
    const wake = "wake" in input ? input : null;
    // A wake goes only to a chat whose session started: it never starts or reopens one.
    const candidate =
      steps.find((s) => s.start?.interactive && s.sessionId) ??
      (wake ? undefined : await this.unstartedChat(runId, steps, "continueChat" in input && input.continueChat));
    if (!candidate) throw new EngineError("CLOSED", message("engine.chatOver"));
    const out: Out[] = [];
    let ended: QuestionRow[] = [];
    let woke = null as { stepId: string; got: "working" | "queued" } | null;
    const result = await this.db.transaction(async (tx) => {
      // Lock the root before the chat step, as checkpoint answers do. Completion and this
      // message serialize on the step: a message racing completion either sends or reopens.
      let going = await rootGoingLocked(tx, runId, this.refused, candidate.id);
      // Emptied by retention (`retention/runs.ts`, under this lock): nothing more goes into it.
      const locked = await lockRun(tx, runId);
      if (locked?.contentRemovedAt) throw new EngineError("CLOSED", message("engine.chatRemoved"));
      let [chat] = await tx.select().from(stepRuns).where(eq(stepRuns.id, candidate.id)).for("update");
      if (!chat) throw new EngineError("CLOSED", message("engine.chatOver"));
      // The person's message ends the chat's open wait (`jobs_wait`): its agent is told why, then reads the message. A setup's wake
      // doesn't; a queued message does once it is claimed, below.
      const over = wake || "queuedId" in input ? null : await this.endWait(tx, chat, out);
      if (over) ({ woke, going, chat } = over);
      // Shared, or no longer, since its session began: this message starts a new one, told only what the conversation shows.
      const renewed = chat.sessionId !== null && chat.shareVersion !== locked?.shareVersion;
      // Not while the old one owes an answer, which only it can take: the message waits for it, as for a turn.
      const waits = renewed && OPEN_STEP.includes(chat.status) && (await owesAnswer(tx, chat));
      let text: string, skillId: string | undefined, files: MessageFile[] | undefined, id: string | undefined;
      if ("wake" in input) {
        const skipped = await this.takeWake(tx, chat, input, { going, waits, owed: !!locked?.setupWakeAt });
        if (skipped) return { skipped };
        text = WAKE_TEXT;
        files = [];
      } else if ("queuedId" in input) {
        if (waits || (await this.chatBusy(tx, chat, false))) return { skipped: "busy" as const };
        // Locked, read as an edit committed it: an edit or removal still to come finds it dispatched.
        const [item] = await tx
          .select()
          .from(chatQueue)
          .where(and(eq(chatQueue.id, input.queuedId), eq(chatQueue.stepRunId, chat.id), eq(chatQueue.state, "pending")))
          .for("update");
        if (!item) return { skipped: "gone" as const };
        // Its words and files are the message's now.
        const [dispatched] = await tx
          .update(chatQueue)
          .set({ state: "dispatched", text: "", files: null, updatedAt: new Date() })
          .where(eq(chatQueue.id, item.id))
          .returning();
        out.push({ type: "queued", queued: queuedView(dispatched!) });
        spanEvent("engine.queue", { "dispand.queue.action": "dispatch", "dispand.step.id": chat.id });
        ({ id, text } = item);
        skillId = item.skillId ?? undefined;
        files = item.files ?? [];
        // Claimed in this transaction: one removed meanwhile, or a busy chat, leaves the wait open.
        ({ woke, going, chat } = (await this.endWait(tx, chat, out)) ?? { woke, going, chat });
      } else {
        ({ text, skillId } = input);
        const answered = await this.answerFirst(tx, chat, input, { waits, going, shareVersion: locked?.shareVersion, woke: !!woke }, out);
        ({ ended, chat } = answered);
        if (answered.queuedId) return { queuedId: answered.queuedId };
      }
      if (chat.idleSince) await tx.update(stepRuns).set({ idleSince: null }).where(eq(stepRuns.id, chat.id));
      const previous = chat;
      const changed = chat.chatSelection?.pending === true;
      if (!OPEN_STEP.includes(chat.status)) {
        chat = await reopen(tx, chat, out, {
          continueChat: "continueChat" in input && input.continueChat,
          secrets: this.secrets,
          forceFresh: changed || renewed,
        });
        going = true;
      } else if (going) {
        const [run] = await tx.select({ workspaceId: runs.workspaceId, ownerId: runs.ownerId }).from(runs).where(eq(runs.id, runId));
        await tx
          .update(runs)
          .set({ rootId: await newRoot(tx, run!.ownerId, run!.workspaceId, "chat", runId) })
          .where(eq(runs.id, runId));
      }
      if (changed || renewed) chat = await this.startedAnew(tx, chat, previous, out);
      let refresh = false;
      // A live chat whose harness was moved: a skill's new session starts fresh there (`followHarness`), judged for that runner.
      const moved = skillId && OPEN_STEP.includes(chat.status) && chat.sessionId ? await movedRunner(tx, chat) : null;
      if (skillId) ({ refresh, text } = await selectSkill(tx, runId, chat, { skillId, moved, previousStatus: previous.status, text }));
      let followed = false;
      if (refresh && chat.sessionId && !chat.resumeAfterSession && chat.cliSessionId && chat.start) {
        // Moved: the old session is told to end and the new one starts elsewhere at once, with nothing to wait for.
        const fresh = moved ? await followHarness(tx, chat, out, { refused: this.refused, secrets: this.secrets }) : undefined;
        followed = !!fresh;
        chat = fresh ?? (await replaceSession(tx, { ...chat, sessionId: chat.sessionId, start: chat.start }));
      }
      // Files held for the owner become the Job's with the message that carries them. A wake has no sender.
      const sender = wake ? null : await senderOf(tx, runId);
      if (sender) files ??= await takeChatFiles(tx, sender, runId, "attachmentIds" in input ? input.attachmentIds : []);
      files ??= [];
      const [row] = await tx
        .insert(messages)
        .values({
          id: id ?? newId("msg"),
          ownerId: sender,
          runId,
          stepRunId: chat.id,
          role: "user",
          text,
          ...(files.length ? { files } : {}),
          ...(wake ? { result: wake.wake } : {}),
        })
        .returning();
      if (wake) await recordWake(tx, runId, chat.id, wake);
      out.push({ type: "message", message: messageView(row!) });
      // Her new input: a personal chat starts a worker again, whatever its last one left owed (`workerSpent`).
      if (chat.workerStartedFor) await tx.update(stepRuns).set({ workerStartedFor: null }).where(eq(stepRuns.id, chat.id));
      // Its wait just ended: its resume, handed once this commits, carries the message; started anew, it goes as any message.
      if (woke && chat.sessionId) return { row: row!, working: false, chat };
      if (chat.resumeAfterSession) return { row: row!, working: false, chat };
      // A personal chat's grant ended with its last turn: its worker is gone or going, so the message starts a
      // fresh one on a grant of its own (`resume`), never reaching the old session.
      if (chat.placement?.kind === "personal" && chat.sessionId && !(await stepGrant(tx, chat.id))) return { row: row!, working: false, chat, fresh: true };
      if (!chat.sessionId) return { row: row!, working: true, chat, restart: changed || renewed || followed || !OPEN_STEP.includes(previous.status), previous };
      // Codex followups stay in the database until the current turn gives its slot back.
      if (chat.harness?.kind === "codex" && (chat.turnStatus !== "idle" || chat.codexInputId)) return { row: row!, working: false, chat };
      if (!going) {
        await this.host.hold(tx, chat.id, { kind: "deliver" }, out);
        return { row: row!, working: false, chat };
      }
      if (!chat.harnessId) return { row: row!, working: true, chat };
      const got = await this.takeChatSlot(tx, chat, out);
      return { row: row!, working: got === "working", chat };
    });
    this.host.publish(out);
    if (ended.length) {
      await this.host.replied(ended);
      this.host.ask(candidate.id);
    }
    if (woke?.got === "working") await this.host.handOver(woke.stepId);
    if ("skipped" in result) return { skipped: result.skipped };
    if ("queuedId" in result) return result;
    if (woke && !("restart" in result)) return { sent: true };
    const { working, chat } = result;
    if (chat.resumeAfterSession || ("fresh" in result && result.fresh)) {
      // Kept, as an event's resume is (`applyEvent`): a queued message is sent from a session's event (`drainQueue`).
      this.keep(this.host.resume(chat));
      return { sent: true };
    }
    if (chat.sessionId) {
      if (working) this.host.ask(chat.id);
      return { sent: true };
    }
    if (result.restart) {
      if (result.previous.sessionId && result.previous.runnerId) this.host.stopSession(result.previous.sessionId, result.previous.runnerId);
      await this.host.advance(runId);
      return { sent: true };
    }
    // Queued for its start: the start sends what is stored by then. If it was written meanwhile,
    // this one goes as any message to a started chat (its first turn may be over by now), unless
    // the sender asked after the start sent it already.
    const [now] = await this.db.select().from(stepRuns).where(eq(stepRuns.id, chat.id));
    if (!now?.sessionId || !now.startDeliveredAt) return { sent: true };
    const late: Out[] = [];
    const going = await this.db.transaction(async (tx) => {
      if (!(await rootGoing(tx, runId, this.refused, now.id))) {
        await this.host.hold(tx, now.id, { kind: "deliver" }, late);
        return false;
      }
      return (await this.takeChatSlot(tx, now, late)) === "working";
    });
    this.host.publish(late);
    if (going) this.host.ask(now.id);
    return { sent: true };
  }

  /** Ends the chat's open wait for its person's message (`Engine.endChatWait`), its run and step locked: the chat as it is then. */
  private async endWait(tx: Tx, chat: StepRow, out: Out[]) {
    const woke = await this.host.endChatWait(tx, chat, await senderOf(tx, chat.runId), out);
    if (!woke) return null;
    return {
      woke,
      going: await rootGoing(tx, chat.runId, this.refused, chat.id),
      chat: (await tx.select().from(stepRuns).where(eq(stepRuns.id, chat.id)))[0]!,
    };
  }

  /**
   * Whether a message to the chat waits: its turn is under way, or a message sent to it hasn't seen
   * a turn end since (not acknowledged); for the owner's new one, also when others are queued
   * before it. A closed chat is no turn: what goes to it reopens it, or fails saying why.
   */
  private async chatBusy(tx: Tx, chat: StepRow, owner: boolean): Promise<boolean> {
    const open = OPEN_STEP.includes(chat.status);
    if (open && chat.turnStatus === "running") return true;
    if (!open && !owner) return false;
    const inFlight = or(eq(chatQueue.state, "steering"), and(eq(chatQueue.state, "dispatched"), isNull(chatQueue.ackedAt)));
    const waiting = open && owner ? or(eq(chatQueue.state, "pending"), inFlight) : open ? inFlight : eq(chatQueue.state, "pending");
    const [row] = await tx
      .select({ id: chatQueue.id })
      .from(chatQueue)
      .where(and(eq(chatQueue.stepRunId, chat.id), waiting))
      .limit(1);
    return !!row;
  }

  /**
   * Sends the chat's oldest queued message once it is idle: one per turn, the next at that turn's
   * end. One it can't send (the chat is over, its skill can't be used) fails, and the next one is
   * tried. Called wherever a chat may have become idle; a dispatch that finds it busy changes nothing.
   */
  async drainQueue(stepId: string): Promise<void> {
    const tried = new Set<string>();
    for (;;) {
      const [item] = await this.db
        .select({ id: chatQueue.id, runId: chatQueue.runId })
        .from(chatQueue)
        .where(and(eq(chatQueue.stepRunId, stepId), eq(chatQueue.state, "pending")))
        .orderBy(asc(chatQueue.position))
        .limit(1);
      if (!item || tried.has(item.id)) return;
      tried.add(item.id);
      try {
        // Removed meanwhile: the next one is tried.
        if ((await this.chatInput(item.runId, { queuedId: item.id })).skipped !== "gone") return;
      } catch (err) {
        if (!(err instanceof EngineError)) return logError("queued chat message dispatch failed", err, { ref: item.id });
        const [failed] = await this.db
          .update(chatQueue)
          .set({ state: "failed", error: JSON.stringify(err.data), updatedAt: new Date() })
          .where(and(eq(chatQueue.id, item.id), eq(chatQueue.state, "pending")))
          .returning();
        if (failed) {
          spanEvent("engine.queue", { "dispand.queue.action": "fail", "dispand.step.id": stepId });
          this.host.publish([{ type: "queued", queued: queuedView(failed) }]);
        }
      }
    }
  }

  /**
   * Sends a pending queued message now, into the turn running (`HarnessAdapter.steer`). Its claim
   * is the dispatch's (one transaction under the chat step's lock, the item locked while pending),
   * so it, an edit, a removal and the normal dispatch have one winner. The harness delivers it once
   * either way: joined to the turn, or as the next message when the turn ended first; the item stays
   * `steering` (in flight) until its `steer-result` or the turn's end says which.
   */
  async steerQueued(runId: string, queuedId: string): Promise<void> {
    const steps = await this.db
      .select({ id: stepRuns.id, start: stepRuns.start, sessionId: stepRuns.sessionId })
      .from(stepRuns)
      .where(eq(stepRuns.runId, runId));
    const candidate = steps.find((s) => s.start?.interactive && s.sessionId);
    const out: Out[] = [];
    const chat = await this.db.transaction(async (tx) => {
      const going = await rootGoingLocked(tx, runId, this.refused, candidate?.id);
      // Locked as sharing locks it, before the step as everywhere: no share lands between the check and the send.
      const run = await lockRun(tx, runId);
      const [chat] = candidate ? await tx.select().from(stepRuns).where(eq(stepRuns.id, candidate.id)).for("update") : [];
      const [item] = await tx
        .select()
        .from(chatQueue)
        .where(and(eq(chatQueue.id, queuedId), eq(chatQueue.runId, runId), eq(chatQueue.state, "pending")))
        .for("update");
      if (!item || !chat || item.stepRunId !== chat.id) throw new EngineError("NOT_PENDING", message("engine.queuedGone"));
      // A skill may replace the session, so it waits.
      if (!going || !this.takesNow(chat, run?.shareVersion) || item.skillId) throw new EngineError("CLOSED", message("engine.steerUnavailable"));
      await this.steer(tx, chat, item, out);
      return chat;
    });
    this.host.publish(out);
    this.host.ask(chat.id);
  }

  /** Whether a turn of the chat is under way that its harness can take a message in. */
  private takesNow(chat: StepRow, shareVersion: number | undefined): boolean {
    return (
      OPEN_STEP.includes(chat.status) &&
      chat.turnStatus === "running" &&
      !!chat.turnId &&
      !chat.resumeAfterSession &&
      chat.interruptAfterPosition === null &&
      // Shared, or no longer, since its session began: the message goes after the turn, to a new one (`chatInput`).
      chat.shareVersion === shareVersion &&
      !!chat.harness
    );
  }

  /** Whether the chat still waits for an answer. */
  private async asks(tx: Tx, stepId: string): Promise<boolean> {
    const [row] = await tx
      .select({ id: questions.id })
      .from(questions)
      .where(and(eq(questions.stepRunId, stepId), eq(questions.status, "pending")))
      .limit(1);
    return !!row;
  }

  /** In `tx`, the chat and the pending item locked: the item is the conversation's now, sent into the turn under way once `tx` commits. */
  private async steer(tx: Tx, chat: StepRow, item: typeof chatQueue.$inferSelect, out: Out[]): Promise<void> {
    const [steered] = await tx
      .update(chatQueue)
      .set({ state: "steering", text: "", files: null, steerTurn: chat.turnId, updatedAt: new Date() })
      .where(eq(chatQueue.id, item.id))
      .returning();
    out.push({ type: "queued", queued: queuedView(steered!) });
    const [row] = await tx
      .insert(messages)
      .values({
        id: item.id,
        ownerId: await personOf(tx, chat.runId),
        runId: chat.runId,
        stepRunId: chat.id,
        role: "user",
        text: item.text,
        ...(item.files?.length ? { files: item.files } : {}),
      })
      .returning();
    out.push({ type: "message", message: messageView(row!) });
    if (chat.workerStartedFor) await tx.update(stepRuns).set({ workerStartedFor: null }).where(eq(stepRuns.id, chat.id));
    spanEvent("engine.queue", { "dispand.queue.action": "steer", "dispand.step.id": chat.id });
  }

  /** Changes a queued message's words, only while it is pending: once dispatched, it is the conversation's. */
  async editQueued(runId: string, queuedId: string, text: string): Promise<void> {
    const [item] = await this.db
      .update(chatQueue)
      .set({ text, updatedAt: new Date() })
      .where(and(eq(chatQueue.id, queuedId), eq(chatQueue.runId, runId), eq(chatQueue.state, "pending")))
      .returning();
    if (!item) throw new EngineError("NOT_PENDING", message("engine.queuedGone"));
    spanEvent("engine.queue", { "dispand.queue.action": "edit", "dispand.step.id": item.stepRunId });
    this.host.publish([{ type: "queued", queued: queuedView(item) }]);
  }

  /**
   * Takes a queued message back, pending or failed; its words are not kept, and its files are the
   * Job's no more: held again, the sweep removes them as it does a message's never sent.
   */
  async removeQueued(runId: string, queuedId: string): Promise<void> {
    const item = await this.db.transaction(async (tx) => {
      const [before] = await tx
        .select({ files: chatQueue.files })
        .from(chatQueue)
        .where(and(eq(chatQueue.id, queuedId), eq(chatQueue.runId, runId), inArray(chatQueue.state, ["pending", "failed"])))
        .for("update");
      if (!before) return undefined;
      const ids = (before.files ?? []).map((f) => f.id);
      if (ids.length)
        await tx
          .update(attachments)
          .set({ jobId: null })
          .where(and(inArray(attachments.id, ids), eq(attachments.jobId, runId), isNull(attachments.tableId)));
      const [removed] = await tx
        .update(chatQueue)
        .set({ state: "removed", text: "", files: null, updatedAt: new Date() })
        .where(eq(chatQueue.id, queuedId))
        .returning();
      return removed;
    });
    if (!item) throw new EngineError("NOT_PENDING", message("engine.queuedGone"));
    spanEvent("engine.queue", { "dispand.queue.action": "remove", "dispand.step.id": item.stepRunId });
    this.host.publish([{ type: "queued", queued: queuedView(item) }]);
  }

  /** Cloud input may already be delivered when an approval releases its slot. Its next turn still waits its place. */
  async claimCloudTurn(sessionId: string): Promise<boolean> {
    const [step] = await this.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.sessionId, sessionId), eq(stepRuns.runnerId, CLOUD_SOURCE)));
    if (!step?.harnessId) return false;
    const out: Out[] = [];
    const working = await this.db.transaction(async (tx) => {
      const rootGoes = await rootGoingLocked(tx, step.runId, this.refused);
      const [current] = await tx
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, sessionId)))
        .for("update");
      if (!current || !ACTIVE_STEP.includes(current.status)) return false;
      // Decided under the step's lock, and the hold marks what was decided.
      const budget = await budgetHolds(tx, step.id);
      if (!rootGoes || budget) {
        // Held at a budget, its turn hasn't begun: the slot a message took goes back with it.
        if (budget) await release(tx, current, out, this.refused);
        await this.host.hold(tx, step.id, { kind: "deliver" }, out, { decided: budget });
        return false;
      }
      const got = await this.takeChatSlot(tx, current, out);
      return got === "working";
    });
    this.host.publish(out);
    return working;
  }

  /** Cloud and native followups join the person's queue; audit only a new queue entry. */
  async takeChatSlot(tx: Tx, step: StepRow, out: Out[]): Promise<"working" | "queued"> {
    const [current] = await tx.select().from(stepRuns).where(eq(stepRuns.id, step.id)).for("update");
    if (!current || !ACTIVE_STEP.includes(current.status)) return "queued";
    if (!current.harnessId) return "working";
    const got = await take(tx, { id: current.id, harnessId: current.harnessId }, "person", this.refused, { kind: "deliver" });
    if (got === "queued" && !current.queuedAt) {
      await pushStep(tx, current.id, out);
      const [job] = await tx
        .select({ workspaceId: runs.workspaceId, agentId: runs.agentId, ownerId: runs.ownerId, harnessName: harnesses.name })
        .from(runs)
        .innerJoin(harnesses, eq(harnesses.id, current.harnessId))
        .where(and(eq(runs.id, current.runId), eq(runs.source, "agent")));
      if (job)
        await recordAudit(tx, {
          workspaceId: job.workspaceId,
          ownerId: job.ownerId,
          actor: { type: "job", runId: current.runId },
          agentId: job.agentId,
          jobId: current.runId,
          resource: { type: "job", id: current.runId },
          action: "job.queued",
          details: { harnessId: current.harnessId, harnessName: job.harnessName },
        });
    }
    return got;
  }

  /** The run's chat step queued for a slot of its harness, or handed one (or held) and not started yet. */
  private async unstartedChat(runId: string, steps: StepRow[], continueChat: boolean): Promise<StepRow | undefined> {
    const [run] = await this.db.select().from(runs).where(eq(runs.id, runId));
    if (!run) return undefined;
    const def = await defOf(run, this.db);
    if (!ACTIVE_RUN.includes(run.status)) return continueChat ? steps.find((s) => s.nodeId === continuationNode(run, def)) : undefined;
    const { field } = def.trigger;
    if (field.type !== "chat") return undefined;
    // Held, too, while its root is paused at a checkpoint (`hold`).
    return steps.find((s) => s.nodeId === field.id && s.status === "pending" && (s.queuedAt || s.working || s.pendingAction || continueChat));
  }
}
