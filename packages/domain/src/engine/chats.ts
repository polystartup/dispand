import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { invokedSnapshot } from "../assistant/invoke.ts";
import { recordAudit } from "../audit/record.ts";
import { takeChatFiles } from "../data/files.ts";
import type { Db, Tx } from "../db/client.ts";
import type { PendingAction } from "../db/jsonb.ts";
import { attachments, chatQueue, harnesses, messages, type MessageFile, runners, runs, stepRuns } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { logError } from "../log.ts";
import { message } from "../messages/index.ts";
import { stepGrant } from "../runners/grants.ts";
import type { SecretBox } from "../secrets.ts";
import { spanEvent } from "../telemetry/index.ts";
import { ACTIVE_RUN } from "./discovery.ts";
import { EngineError } from "./errors.ts";
import { CLOUD_SOURCE } from "./harness.ts";
import { newRoot, rootGoing } from "./roots.ts";
import { refusedOf, take, type Refused } from "./slots.ts";
import { ACTIVE_STEP, followHarness, movedRunner, OPEN_STEP, reopen, replaceSession } from "./step-lifecycle.ts";
import { defOf, lockRun, personOf, pushStep, rootGoingLocked } from "./step-rows.ts";
import { continuationNode, messageView, type Out, queuedView, type StepRow } from "./views.ts";

/** What the chat queue calls on the engine and its parts, looked up when called. */
type Host = {
  publish(out: Out[]): void;
  ask(stepId: string): void;
  resume(listed: StepRow): Promise<void>;
  stopSession(sessionId: string, source: string): void;
  advance(runId: string): Promise<void>;
  hold(tx: Tx, stepId: string, action: PendingAction, out: Out[]): Promise<void>;
};

/** What the engine shares with its chats: its database, its `SecretBox`, and its `keep`. */
type Shared = {
  db: Db;
  secrets: SecretBox | undefined;
  keep: (work: Promise<void>) => void;
};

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
 * takes (`takeChatSlot`).
 */
export class Chats {
  private readonly db: Db;
  /** Seals each Job's token; without one, Jobs get no token (and no Job endpoint). */
  private readonly secrets: SecretBox | undefined;
  /** The engine's `keep`: `stop()` waits for what it keeps. */
  private readonly keep: (work: Promise<void>) => void;

  constructor(
    { db, secrets, keep }: Shared,
    private readonly host: Host,
  ) {
    this.db = db;
    this.secrets = secrets;
    this.keep = keep;
  }

  /** Whether the install refuses an organization now, read at each use (`refusedOf`). */
  private get refused(): Refused {
    return refusedOf(this.db);
  }

  /**
   * The owner's next chat message to the run's chat session. While the chat is busy (a turn under
   * way or about to start, or messages queued before it) it is queued instead (`chat_queue`), and
   * sent once the chat is idle (`drainQueue`); returns its id then.
   */
  async sendChat(runId: string, text: string, skillId?: string, attachmentIds: string[] = [], continueChat = false): Promise<{ queuedId?: string }> {
    return this.chatInput(runId, { text, skillId, attachmentIds, continueChat });
  }

  /**
   * Sends one message to the run's chat: the owner's (`text`), or a queued one (`queuedId`), which
   * goes only while it is still pending and the chat is idle: its claim and its message are one
   * transaction, under the chat step's lock, so an edit or removal and this dispatch have one
   * winner, and a dispatched item is written once.
   */
  private async chatInput(
    runId: string,
    input: { text: string; skillId?: string; attachmentIds: string[]; continueChat: boolean } | { queuedId: string },
  ): Promise<{ queuedId?: string; sent?: boolean; skipped?: "busy" | "gone" }> {
    const steps = await this.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
    const candidate =
      steps.find((s) => s.start?.interactive && s.sessionId) ?? (await this.unstartedChat(runId, steps, "continueChat" in input && input.continueChat));
    if (!candidate) throw new EngineError("CLOSED", message("engine.chatOver"));
    const out: Out[] = [];
    const result = await this.db.transaction(async (tx) => {
      // Lock the root before the chat step, as checkpoint answers do. Completion and this
      // message serialize on the step: a message racing completion either sends or reopens.
      let going = await rootGoingLocked(tx, runId, this.refused, candidate.id);
      // Emptied by retention (`retention/runs.ts`, under this lock): nothing more goes into it.
      if ((await lockRun(tx, runId))?.contentRemovedAt) throw new EngineError("CLOSED", message("engine.chatRemoved"));
      let [chat] = await tx.select().from(stepRuns).where(eq(stepRuns.id, candidate.id)).for("update");
      if (!chat) throw new EngineError("CLOSED", message("engine.chatOver"));
      let text: string, skillId: string | undefined, files: MessageFile[] | undefined, id: string | undefined;
      if ("queuedId" in input) {
        if (await this.chatBusy(tx, chat, false)) return { skipped: "busy" as const };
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
      } else {
        ({ text, skillId } = input);
        if (await this.chatBusy(tx, chat, true)) {
          const sender = await senderOf(tx, runId);
          const taken = await takeChatFiles(tx, sender, runId, input.attachmentIds);
          const [item] = await tx
            .insert(chatQueue)
            .values({ id: newId("msg"), ownerId: sender, runId, stepRunId: chat.id, text, skillId: skillId ?? null, ...(taken.length ? { files: taken } : {}) })
            .returning();
          out.push({ type: "queued", queued: queuedView(item!) });
          spanEvent("engine.queue", { "dispand.queue.action": "enqueue", "dispand.step.id": chat.id });
          return { queuedId: item!.id };
        }
      }
      if (chat.idleSince) await tx.update(stepRuns).set({ idleSince: null }).where(eq(stepRuns.id, chat.id));
      const previous = chat;
      if (!OPEN_STEP.includes(chat.status)) {
        chat = await reopen(tx, chat, out, { continueChat: "continueChat" in input && input.continueChat, secrets: this.secrets });
        going = true;
      } else if (going) {
        const [run] = await tx.select({ workspaceId: runs.workspaceId, ownerId: runs.ownerId }).from(runs).where(eq(runs.id, runId));
        await tx
          .update(runs)
          .set({ rootId: await newRoot(tx, run!.ownerId, run!.workspaceId, "chat", runId) })
          .where(eq(runs.id, runId));
      }
      let refresh = false;
      // A live chat whose harness was moved: a skill's new session starts fresh there (`followHarness`), judged for that runner.
      const moved = skillId && OPEN_STEP.includes(chat.status) && chat.sessionId ? await movedRunner(tx, chat) : null;
      if (skillId) {
        const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
        if (!run?.snapshot || run.def?.trigger.field.type !== "chat") throw new EngineError("INVALID", message("engine.skillChatOnly"));
        const selected = await invokedSnapshot(
          tx,
          run.workspaceId,
          run.snapshot,
          skillId,
          moved ?? (chat.runnerId === CLOUD_SOURCE ? null : (chat.runnerId ?? undefined)),
        );
        const adds = selected.snapshot.tools.some((t) => !run.snapshot!.tools.some((old) => old.toolId === t.toolId));
        refresh = !run.snapshot.skills.some((s) => s.packageId === selected.packageId) || adds;
        // shortcut: Codex's `thread/resume` takes no dynamic tools, which a sandboxed session's are, so the thread this
        // chat resumes would never get the new ones (#244); lifted once it does (`apps/runner/src/codex/resume-tools.test.ts`).
        if (adds && !moved && chat.harness?.kind === "codex" && chat.cliSessionId && chat.runnerId) {
          const [runner] = await tx.select({ clis: runners.clis }).from(runners).where(eq(runners.id, chat.runnerId));
          if (runner?.clis.sandboxed) throw new EngineError("INVALID", message("engine.skillCodexTools"));
        }
        if (refresh && OPEN_STEP.includes(previous.status) && chat.sessionId && (chat.working || !chat.cliSessionId))
          throw new EngineError("INVALID", message("engine.skillWait"));
        await tx.update(runs).set({ snapshot: selected.snapshot }).where(eq(runs.id, runId));
        // CLI invocations retain their native name; cloud sessions use the skill loader.
        const args = text.replace(/^\/\S+/, "");
        if (chat.runnerId === CLOUD_SOURCE) text = `Use the ${selected.invocation} skill.${args}`;
      }
      let followed = false;
      if (refresh && chat.sessionId && !chat.resumeAfterSession && chat.cliSessionId && chat.start) {
        // Moved: the old session is told to end and the new one starts elsewhere at once, with nothing to wait for.
        const fresh = moved ? await followHarness(tx, chat, out, { refused: this.refused, secrets: this.secrets }) : undefined;
        followed = !!fresh;
        chat = fresh ?? (await replaceSession(tx, { ...chat, sessionId: chat.sessionId, start: chat.start }));
      }
      // Files held for the owner become the Job's with the message that carries them.
      const sender = await senderOf(tx, runId);
      files ??= await takeChatFiles(tx, sender, runId, "attachmentIds" in input ? input.attachmentIds : []);
      const [row] = await tx
        .insert(messages)
        .values({ id: id ?? newId("msg"), ownerId: sender, runId, stepRunId: chat.id, role: "user", text, ...(files.length ? { files } : {}) })
        .returning();
      out.push({ type: "message", message: messageView(row!) });
      // Her new input: a personal chat starts a worker again, whatever its last one left owed (`workerSpent`).
      if (chat.workerStartedFor) await tx.update(stepRuns).set({ workerStartedFor: null }).where(eq(stepRuns.id, chat.id));
      if (chat.resumeAfterSession) return { row: row!, working: false, chat };
      // A personal chat's grant ended with its last turn: its worker is gone or going, so the message starts a
      // fresh one on a grant of its own (`resume`), never reaching the old session.
      if (chat.placement?.kind === "personal" && chat.sessionId && !(await stepGrant(tx, chat.id))) return { row: row!, working: false, chat, fresh: true };
      if (!chat.sessionId) return { row: row!, working: true, chat, restart: followed || !OPEN_STEP.includes(previous.status), previous };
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
    if ("skipped" in result) return { skipped: result.skipped };
    if ("queuedId" in result) return result;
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
      const [chat] = candidate ? await tx.select().from(stepRuns).where(eq(stepRuns.id, candidate.id)).for("update") : [];
      const [item] = await tx
        .select()
        .from(chatQueue)
        .where(and(eq(chatQueue.id, queuedId), eq(chatQueue.runId, runId), eq(chatQueue.state, "pending")))
        .for("update");
      if (!item || !chat || item.stepRunId !== chat.id) throw new EngineError("NOT_PENDING", message("engine.queuedGone"));
      // Only into a turn under way that the harness can take it in; a skill may replace the session, so it waits.
      const live =
        going &&
        OPEN_STEP.includes(chat.status) &&
        chat.turnStatus === "running" &&
        chat.turnId &&
        !chat.resumeAfterSession &&
        chat.interruptAfterPosition === null;
      if (!live || !chat.harness || item.skillId) throw new EngineError("CLOSED", message("engine.steerUnavailable"));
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
          ownerId: await personOf(tx, runId),
          runId,
          stepRunId: chat.id,
          role: "user",
          text: item.text,
          ...(item.files?.length ? { files: item.files } : {}),
        })
        .returning();
      out.push({ type: "message", message: messageView(row!) });
      if (chat.workerStartedFor) await tx.update(stepRuns).set({ workerStartedFor: null }).where(eq(stepRuns.id, chat.id));
      spanEvent("engine.queue", { "dispand.queue.action": "steer", "dispand.step.id": chat.id });
      return chat;
    });
    this.host.publish(out);
    this.host.ask(chat.id);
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
