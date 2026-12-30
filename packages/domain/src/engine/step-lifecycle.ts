import { TURN_LIMIT } from "../cloud/builtins.ts";
import type { ChatSelection } from "../harnesses/model.ts";
import { endStepGrants } from "../runners/grants.ts";
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { harnesses, messages, questions, runners, runs, stepRuns, workflows } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { message, storedText } from "../messages/index.ts";
import { issueJobToken } from "../platform/token.ts";
import type { SecretBox } from "../secrets.ts";
import { spanEvent } from "../telemetry/index.ts";
import { nodesOf } from "../workflows/model.ts";
import { recordRunner } from "../workspace/private-reads.ts";
import { EngineError } from "./errors.ts";
import { foldParts } from "./message-parts.ts";
import { CLOUD_SOURCE, isCloud, type StartParams } from "./harness.ts";
import { hasAgents, privateTo, runRefusal } from "./problems.ts";
import { newRoot } from "./roots.ts";
import { sessionHarness } from "./session-harness.ts";
import type { Refused } from "./slots.ts";
import { defOf, expectRunLocked, noHold, release } from "./step-rows.ts";
import { continuationNode, messageView, type Out, runView, type StepRow, stepView } from "./views.ts";
import { ACTIVE_STEP, OPEN_STEP } from "./step-status.ts";
import { helpersStopped } from "./helpers.ts";
import { wokenFromWait } from "./waits.ts";

// A step's life where several columns move together under one rule: its session replaced, its
// chat continued after it ended, its end. Each transition holds its own guard; continuing a chat
// also writes its Audit row, span and stream events. Slots and what waits for one are `slots.ts`'s.

export { ACTIVE_STEP, OPEN_STEP };

/** No turn under way, none to interrupt, no input a turn start would confirm. */
const NO_TURN = { turnId: null, interruptible: false, interruptAfterPosition: null, codexInputId: null };

/** Nothing of the former session carries over: its start, its events and its slot are the new one's to get. */
const NEW_SESSION = {
  ...NO_TURN,
  turnStatus: "unknown" as const,
  startDeliveredAt: null,
  startConnection: null,
  lastActivityAt: null,
  idleSince: null,
  eventSeq: 0,
  // A new session id numbers its inputs from 1 again (protocol 43).
  inputsNumbered: 0,
  inputsReceived: 0,
  startInput: null,
  carryFrom: null,
  transcriptLost: false,
  // A new session's workers start for what it owes, never against what a former one's left owed.
  workerStartedFor: null,
  // So do its permissions: its start sets them again.
  narrowed: null,
  working: false,
  queuedAt: null,
  queueClass: null,
  candidates: null,
};

/**
 * The step leaves its session: its chat messages keep no input number of it (protocol 43), numbers belonging to a session id,
 * and its helpers still running went with it.
 */
async function forgetInputs(tx: Tx, step: { id: string; runId: string }) {
  await helpersStopped(tx, step);
  const stepId = step.id;
  await tx
    .update(messages)
    // What an old session's turns answered, under its numbers: a new session's same numbers aren't those.
    .set({ input: null, carriedIn: null, transcriptInput: null })
    .where(and(eq(messages.stepRunId, stepId), or(isNotNull(messages.input), isNotNull(messages.carriedIn), isNotNull(messages.transcriptInput))));
}

/** Session `sessionId` takes over from `former`, resuming its transcript once that one has ended. */
const replacement = (former: string, start: StartParams, sessionId: string) => ({
  ...NEW_SESSION,
  sessionId,
  start: { ...start, sessionId },
  pendingAction: { kind: "resume" as const },
  resumeAfterSession: { sessionId: former, ended: false },
});

/** A live chat gets a new session (its run's skills or tools changed), which resumes its transcript. */
export async function replaceSession(tx: Tx, step: StepRow & { sessionId: string; start: StartParams }): Promise<StepRow> {
  await forgetInputs(tx, step);
  const [row] = await tx
    .update(stepRuns)
    .set(replacement(step.sessionId, step.start, newId("ses")))
    .where(eq(stepRuns.id, step.id))
    .returning();
  return row!;
}

/**
 * Its next session starts fresh, on `runnerId`, told the conversation so far (`openSession`): it is
 * pending again, with nothing of its former session, transcript or harness.
 */
const freshSession = (runnerId: string | null) => ({
  ...NEW_SESSION,
  status: "pending" as const,
  sessionId: null,
  harness: null,
  start: null,
  runnerId,
  cliSessionId: null,
  pendingAction: null,
  resumeAfterSession: null,
});

/**
 * A fresh session is told the conversation through the agent's last answer (`deliveredTranscript`):
 * the owner's messages written to the old session before that answer began count as delivered, even
 * those a lost session's resume would have carried again (`unconfirm`). Any other goes to the new
 * session as a message again, with its files: one written later, or never (held while the session
 * started), though it sits before the answer, which it never had.
 */
async function retell(tx: Tx, stepId: string) {
  const [answer] = await tx
    .select({ position: messages.position, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.stepRunId, stepId), eq(messages.role, "assistant")))
    .orderBy(desc(messages.position))
    .limit(1);
  if (answer)
    await tx
      .update(messages)
      .set({ deliveredAt: new Date() })
      .where(
        and(
          eq(messages.stepRunId, stepId),
          eq(messages.role, "user"),
          isNull(messages.deliveredAt),
          sql`${messages.position} < ${answer.position}`,
          lt(messages.writtenAt, answer.createdAt),
        ),
      );
  // A message delivered (not forgotten) yet written after the answer began is not one it answered either.
  if (answer)
    await tx
      .update(messages)
      .set({ deliveredAt: null })
      .where(and(eq(messages.stepRunId, stepId), eq(messages.role, "user"), isNotNull(messages.deliveredAt), gte(messages.writtenAt, answer.createdAt)));
  await tx
    .update(messages)
    .set({ deliveredAt: null })
    .where(
      and(
        eq(messages.stepRunId, stepId),
        eq(messages.role, "user"),
        isNotNull(messages.deliveredAt),
        answer ? sql`${messages.position} > ${answer.position}` : undefined,
      ),
    );
}

/**
 * The runner the step's own harness names now, when its session ran on another (the harness was
 * moved since): a chat's next session starts there, fresh, rather than resume where it ran. Null for
 * a cloud harness, or one still on the step's runner. A personal step's credential is its subscriber's
 * enrollment on the runner it ran on and is never switched (`runners/grants.ts`): it follows only once
 * its owner continues it and its credential is chosen again (`reopen` with `continueChat`).
 */
export async function movedRunner(tx: Tx, step: StepRow): Promise<string | null> {
  if (!step.harness || isCloud(step.harness) || !step.runnerId || step.placement?.kind === "personal") return null;
  const [h] = await tx.select({ runnerId: harnesses.runnerId }).from(harnesses).where(eq(harnesses.id, step.harness.id));
  return h?.runnerId && h.runnerId !== step.runnerId ? h.runnerId : null;
}

/**
 * Whether the step's session still owes what only its transcript can take: a pending question, or an answer given after the agent's last message.
 * Not a Stop at the bound of model calls (`TURN_LIMIT`): it ends the turn, and the session has nothing left to do with it.
 */
export async function owesAnswer(tx: Tx, step: StepRow): Promise<boolean> {
  const [last] = await tx
    .select({ at: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.stepRunId, step.id), eq(messages.role, "assistant")))
    .orderBy(desc(messages.position))
    .limit(1);
  const [owed] = await tx
    .select({ id: questions.id })
    .from(questions)
    .where(
      and(
        eq(questions.sessionId, step.sessionId!),
        or(
          eq(questions.status, "pending"),
          and(
            eq(questions.status, "answered"),
            isNull(questions.deliveredAt),
            last ? gt(questions.answeredAt, last.at) : undefined,
            // A choice's or a consult's answer has neither field: only a turn limit's Stop is no answer owed.
            sql`(${questions.payload}->>'toolName' = ${TURN_LIMIT} and ${questions.answer}->>'decision' = 'deny') is not true`,
          ),
        ),
      ),
    )
    .limit(1);
  return !!owed;
}

/**
 * An open chat whose session is gone (lost, or about to be replaced) and whose harness has moved
 * (`movedRunner`): its next session starts fresh on the harness's runner, its slot given back, and a
 * Job's token replaced, so the runner it leaves holds none that still works. Not while that session
 * still owes something: a pending question, or an answer the owner gave after the agent's last
 * message, which only that transcript can take (`owesAnswer`); it resumes where it ran then, as before. Undefined
 * when it doesn't follow. `renew`: fresh even where it ran, since the conversation was shared or stopped since it began.
 */
export async function followHarness(
  tx: Tx,
  step: StepRow,
  out: Out[],
  { refused, secrets, selection, renew = false }: { refused: Refused; secrets?: SecretBox | undefined; selection?: ChatSelection; renew?: boolean },
): Promise<StepRow | undefined> {
  expectRunLocked(tx, step.runId);
  if (!step.start?.interactive || !step.sessionId || !ACTIVE_STEP.includes(step.status)) return undefined;
  const [run] = await tx.select({ source: runs.source, tokenSealed: runs.tokenSealed }).from(runs).where(eq(runs.id, step.runId));
  // Without the workspace's secrets its token can't be replaced: it stays where it ran, as `reopen` refuses.
  if (!run || (run.tokenSealed && !secrets)) return undefined;
  let runnerId: string | null;
  if (selection) {
    const [target] = await tx.select({ runnerId: harnesses.runnerId }).from(harnesses).where(eq(harnesses.id, selection.harnessId));
    if (!target) throw new EngineError("NOT_FOUND", message("agent.harnessNotFound"));
    runnerId = target.runnerId ?? CLOUD_SOURCE;
  } else runnerId = (await movedRunner(tx, step)) ?? (renew ? step.runnerId : null);
  if (!runnerId || (await owesAnswer(tx, step))) return undefined;
  const token = run.source === "agent" && secrets ? issueJobToken(secrets, step.runId) : null;
  if (token) await tx.update(runs).set({ tokenHash: token.hash, tokenSealed: token.sealed }).where(eq(runs.id, step.runId));
  await recordRunner(tx, step);
  await release(tx, step, out, refused);
  await retell(tx, step.id);
  await forgetInputs(tx, step);
  if ((selection || renew) && step.placement?.kind === "personal") await endStepGrants(tx, step.id, "ended");
  const [row] = await tx
    .update(stepRuns)
    .set({
      ...freshSession(runnerId),
      ...(selection ? { placement: selection.harnessId === step.harness?.id ? step.placement : null, nativePlugins: null } : {}),
    })
    .where(eq(stepRuns.id, step.id))
    .returning();
  out.push({ type: "step", step: stepView(row!) });
  spanEvent("engine.follow", { "dispand.job.id": step.runId, "dispand.step.id": step.id, "dispand.runner.id": runnerId });
  return row;
}

/** A session whose runner never got its start: none was written, and no event of it came (`reconcile` takes one that came as written). */
export const startUnseen = and(isNull(stepRuns.startDeliveredAt), isNull(stepRuns.cliSessionId), isNull(stepRuns.lastActivityAt))!;

/**
 * A session its runner never got the start of (`startUnseen`), whose harness has moved since
 * (`movedRunner`): it is opened again on `runnerId`, pending with nothing of that session, and keeps
 * its slot, its place in the queue and what it waits to do, so it starts there as soon as it is
 * opened (`take`), or when it is handed a slot, as it would have where it was. A Job's token is
 * replaced, as a chat's that follows its harness is: a start written just before a crash may have
 * reached the runner it leaves.
 */
export async function followUnseen(tx: Tx, step: StepRow, runnerId: string, out: Out[], secrets?: SecretBox): Promise<StepRow> {
  expectRunLocked(tx, step.runId);
  const [run] = await tx.select({ tokenHash: runs.tokenHash }).from(runs).where(eq(runs.id, step.runId));
  if (secrets && run?.tokenHash) {
    const token = issueJobToken(secrets, step.runId);
    await tx.update(runs).set({ tokenHash: token.hash, tokenSealed: token.sealed }).where(eq(runs.id, step.runId));
  }
  const { working, queuedAt, queueClass, pendingAction } = step;
  // Written just before a crash, its start may have reached it. A workflow's other steps aren't the conversation.
  if (step.start?.interactive) await recordRunner(tx, step);
  await forgetInputs(tx, step);
  const [row] = await tx
    .update(stepRuns)
    .set({ ...freshSession(runnerId), working, queuedAt, queueClass, pendingAction })
    .where(eq(stepRuns.id, step.id))
    .returning();
  out.push({ type: "step", step: stepView(row!) });
  spanEvent("engine.follow", { "dispand.job.id": step.runId, "dispand.step.id": step.id, "dispand.runner.id": runnerId });
  return row!;
}

const FRESH_AFTER_WAKE = "[Dispand, not the person] The earlier session was gone when the wait ended: this one was told the conversation so far.";

/**
 * A step woken from a wait whose transcript is gone (`wokenFromWait`): its next session starts fresh where it ran, told the
 * conversation so far and the wake, as a chat's reopen is (`openSession`), rather than failing. False for any other step.
 */
export async function freshAfterWake(tx: Tx, step: StepRow, out: Out[], refused: Refused): Promise<boolean> {
  expectRunLocked(tx, step.runId);
  // Only a wake, which may come weeks later: any other resume whose transcript is gone fails as before.
  if (!(await wokenFromWait(tx, step.id))) return false;
  await release(tx, step, out, refused);
  await retell(tx, step.id);
  await forgetInputs(tx, step);
  const [row] = await tx.update(stepRuns).set(freshSession(step.runnerId)).where(eq(stepRuns.id, step.id)).returning();
  out.push({ type: "step", step: stepView(row!) });
  // The transcript's line of it (delivered: the new session is told it with the conversation).
  const [note] = await tx
    .insert(messages)
    .values({
      id: newId("msg"),
      ownerId: null,
      runId: step.runId,
      stepRunId: step.id,
      role: "user",
      text: FRESH_AFTER_WAKE,
      deliveredAt: new Date(),
      result: { kind: "event", event: "fresh-session" },
    })
    .returning();
  out.push({ type: "message", message: messageView(note!) });
  spanEvent("engine.transcript", { "dispand.transcript.action": "fresh", "dispand.step.id": step.id });
  return true;
}

/** The harness said the step's transcript can't resume: its next session starts fresh (`reopen`). */
export async function transcriptGone(tx: Tx, step: StepRow) {
  await tx.update(stepRuns).set({ cliSessionId: null, transcriptLost: true }).where(eq(stepRuns.id, step.id));
  spanEvent("engine.transcript", { "dispand.transcript.action": "gone", "dispand.step.id": step.id });
}

/** Ends an open step, succeeded with its outputs or failed with its error; undefined if it had ended already. */
export async function endStep(
  tx: Tx,
  step: StepRow,
  end: { status: "succeeded"; outputs: Record<string, string> } | { status: "failed"; error: string },
  out: Out[],
): Promise<StepRow | undefined> {
  expectRunLocked(tx, step.runId);
  const [row] = await tx
    .update(stepRuns)
    .set({ ...NO_TURN, ...end, turnStatus: "idle", finishedAt: new Date(), pendingAction: noHold })
    .where(and(eq(stepRuns.id, step.id), inArray(stepRuns.status, OPEN_STEP)))
    .returning();
  if (row) out.push({ type: "step", step: stepView(row) });
  // Its messages end with it, whichever path ends it.
  if (row) await foldParts(tx, row.id);
  if (row?.placement?.kind === "personal") await endStepGrants(tx, row.id, "ended");
  return row;
}

/** A new turn in the same run, keeping its transcript but replacing its session (and a Job's token). */
export async function reopen(
  tx: Tx,
  step: StepRow,
  out: Out[],
  { continueChat, secrets, forceFresh = false }: { continueChat: boolean; secrets?: SecretBox | undefined; forceFresh?: boolean },
): Promise<StepRow> {
  expectRunLocked(tx, step.runId);
  const [run] = await tx.select().from(runs).where(eq(runs.id, step.runId));
  const def = run && (await defOf(run, tx));
  // Retention emptied it (`retention/runs.ts`, under this run's lock): it stays over for good.
  if (run?.contentRemovedAt) throw new EngineError("CLOSED", message("engine.chatRemoved"));
  if (!run || !def || continuationNode(run, def) !== step.nodeId || step.status !== run.status || (run.tokenSealed && !secrets))
    throw new EngineError("CLOSED", message("engine.chatOver"));
  // Retain automatic continuation for a successful chat with history. A failure racing an
  // initial send needs a new submission from the owner before starting work again.
  if (!continueChat && !(run.status === "succeeded" && step.cliSessionId)) throw new EngineError("CLOSED", message("engine.chatOver"));
  // Another step that failed after it started never waits again (only those that never started
  // do, below): the run could never finish, so it stays over (`canReopen` in the web app agrees).
  const [started] = await tx
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, run.id), ne(stepRuns.id, step.id), eq(stepRuns.status, "failed"), isNotNull(stepRuns.startedAt)))
    .limit(1);
  if (started) throw new EngineError("CLOSED", message("engine.chatOver"));
  let harness = step.harness;
  let sameHarness = true;
  let placement = step.placement;
  let matched = step.matched;
  let moved: string | null = null;
  if (continueChat || forceFresh) {
    const node = nodesOf(def).find((n) => n.id === step.nodeId)!;
    // The owner's new message authorizes it afresh: its credential is chosen again.
    const keepPlacement = forceFresh && step.chatSelection?.harnessId === step.harness?.id;
    const current = await sessionHarness(tx, run, node, { ...step, placement: keepPlacement ? step.placement : null });
    if ("problem" in current) {
      const reason = storedText(current.problem);
      if ("key" in reason) throw new EngineError("CLOSED", message(reason.key, reason.values));
      throw new EngineError("CLOSED", message("engine.chatRunnerGone"));
    }
    if ("waiting" in current) {
      // A rule step never pinned, everything it matches taken now: its fresh start waits on them all (`openSession`).
      placement = null;
      sameHarness = false;
    } else {
      harness = current.harness;
      placement = current.placement;
      // A rule's first choice is kept with the placement it says (`models/resolve.ts`).
      matched = current.matched ?? matched;
      sameHarness = harness.id === step.harness?.id && harness.kind === step.harness.kind && (isCloud(harness) || harness.runnerId === step.runnerId);
    }
  } else {
    // Its harness was moved to another runner: it continues there, fresh, whatever became of the old one.
    moved = await movedRunner(tx, step);
    if (moved) sameHarness = false;
  }
  if (forceFresh) sameHarness = false;
  if (sameHarness && step.runnerId && step.runnerId !== CLOUD_SOURCE) {
    const [runner] = await tx
      .select({ revokedAt: runners.revokedAt })
      .from(runners)
      .where(and(eq(runners.id, step.runnerId), eq(runners.workspaceId, run.workspaceId)))
      .for("share");
    if (!runner || runner.revokedAt) throw new EngineError("CLOSED", message("engine.chatRunnerGone"));
  }
  const job = run.source === "agent";
  const token = job && secrets ? issueJobToken(secrets, run.id) : null;
  const [reopened] = await tx
    .update(runs)
    .set({
      status: "running",
      error: null,
      finishedAt: null,
      // Going again: a later failure needs its person anew (`jobs/failures.ts`).
      failureAcknowledgedAt: null,
      failureAcknowledgedBy: null,
      ...(job ? { rootId: await newRoot(tx, run.ownerId, run.workspaceId, "chat", run.id) } : {}),
      ...(token ? { tokenHash: token.hash, tokenSealed: token.sealed } : {}),
    })
    .where(and(eq(runs.id, run.id), eq(runs.status, run.status)))
    .returning();
  if (!reopened) throw new EngineError("CLOSED", message("engine.chatOver"));
  const sessionId = newId("ses");
  // A resume the harness said it couldn't take (`cannot-resume` cleared the transcript's id):
  // the next send starts fresh, told the conversation so far (`openSession`).
  const missingTranscript = (step.start?.resumeCliSessionId && !step.cliSessionId) || step.transcriptLost;
  const next =
    sameHarness && !missingTranscript && harness && step.sessionId && step.start
      ? {
          ...replacement(step.sessionId, { ...step.start, ...(step.cliSessionId ? { resumeCliSessionId: step.cliSessionId } : {}) }, sessionId),
          status: "running" as const,
          harness,
        }
      : freshSession(moved ?? (harness ? (isCloud(harness) ? CLOUD_SOURCE : harness.runnerId) : null));
  if (!next.sessionId) {
    if (step.sessionId) await recordRunner(tx, step);
    await retell(tx, step.id);
  }
  await forgetInputs(tx, step);
  const [chat] = await tx
    .update(stepRuns)
    .set({ ...NEW_SESSION, ...next, placement, matched, ...(forceFresh ? { nativePlugins: null } : {}), error: null, outputs: null, finishedAt: null })
    .where(eq(stepRuns.id, step.id))
    .returning();
  // A failed workflow's steps after the chat that never started (closed by the stop or failure)
  // wait for it again; a finished one's stay as they ended (a skipped branch is not reconsidered).
  const waiting =
    job || run.status !== "failed"
      ? []
      : await tx
          .update(stepRuns)
          .set({ status: "pending", error: null, finishedAt: null, queuedAt: null, queueClass: null, pendingAction: null, candidates: null })
          .where(and(eq(stepRuns.runId, run.id), ne(stepRuns.id, step.id), isNull(stepRuns.startedAt), inArray(stepRuns.status, ["failed", "skipped"])))
          .returning();
  // They run on what is there now, checked as a start checks it: what they use may have been deleted once the run was over.
  if (waiting.length) {
    const ids = new Set(waiting.map((row) => row.nodeId));
    const later = nodesOf(def).filter((n) => ids.has(n.id) || (n.loopId && ids.has(n.loopId)));
    const agentIds = [...new Set(later.flatMap((n) => n.agentId ?? []))];
    const [workflow] = run.workflowId
      ? await tx.select({ access: workflows.access, ownerId: workflows.ownerId }).from(workflows).where(eq(workflows.id, run.workflowId))
      : [];
    const owner = workflow ? privateTo(workflow) : null;
    if (!(await hasAgents(tx, run.workspaceId, agentIds, owner))) throw new EngineError("INVALID", message("engine.laterAgentGone"));
    const refusal = await runRefusal(tx, run.workspaceId, def, owner, (i) => later.some((n) => n.id === i.nodeId));
    if (refusal) throw new EngineError("INVALID", message(refusal.key, refusal.values));
  }
  for (const row of waiting) out.push({ type: "step", step: stepView(row) });
  if (job)
    await recordAudit(tx, {
      ownerId: run.ownerId,
      actor: run.ownerId ? { type: "user", userId: run.ownerId } : { type: "job", runId: run.id },
      agentId: run.agentId,
      jobId: run.id,
      action: "job.reopened",
      resource: { type: "job", id: run.id },
    });
  spanEvent("engine.reopen", { "dispand.job.id": run.id, "dispand.step.id": step.id, ...(next.sessionId ? { "dispand.session.id": next.sessionId } : {}) });
  out.push({ type: "run", run: runView(reopened, def) }, { type: "step", step: stepView(chat!) });
  // A failed run reopened no longer needs its person: every tab of theirs counts it no more.
  const failedFor = run.status === "failed" ? run.ownerId : null;
  if (failedFor) out.push({ type: "attention", workspaceId: run.workspaceId, ownerId: failedFor });
  return chat!;
}
