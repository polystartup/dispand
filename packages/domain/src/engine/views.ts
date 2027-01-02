import type { Answer, QuestionPayload } from "@dispand/runner-protocol";
import type { chatQueue, messages, QuestionKind, questions, Route, runs, stepRuns } from "../db/schema.ts";
import type { Paused } from "../runners/grants.ts";
import { deletedAgent } from "../jobs/agent-name.ts";
import { correcting } from "../jobs/check-proof.ts";
import { steering } from "./harness.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import type { Applying } from "../spending/scopes.ts";

export type RunRow = typeof runs.$inferSelect;
export type StepRow = typeof stepRuns.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
/** A question as stored: an Inbox item about spending has no run, and hangs on its spending row. */
export type StoredQuestion = typeof questions.$inferSelect;
/** A question asked in a run, of the columns `Q` has: its payload and answer are the runner protocol's, never a notice's. */
type InRun<Q> = Q & { runId: string; kind: Exclude<QuestionKind, "notice"> } & (Q extends { payload: unknown } ? { payload: QuestionPayload } : unknown) &
  (Q extends { answer: unknown } ? { answer: Answer | null } : unknown);
/** A question asked in a run: what the engine, a Job's pages and the Inbox read. */
export type QuestionRow = InRun<StoredQuestion>;

/** Whether `q` was asked in a run: for a list, which keeps only those. */
export function isRunBound<Q extends Pick<StoredQuestion, "runId" | "kind">>(q: Q): q is InRun<Q> {
  return q.runId !== null && q.kind !== "notice";
}

/** `q`, read where only a question asked in a run can be (by its run, its step or its session). */
export function runBound<Q extends Pick<StoredQuestion, "id" | "runId" | "kind">>(q: Q): InRun<Q> {
  if (!isRunBound(q)) throw new Error(`question ${q.id} has no run`);
  return q;
}

/** Who moved the item to whom it waits on, when a person did: passed it, or took it over (`QuestionFlow.reassign`). */
export const movedBy = (route: Route | null): string | null => (route?.reason === "passed" || route?.reason === "taken" ? (route.by ?? null) : null);

export type QueuedRow = typeof chatQueue.$inferSelect;

/**
 * The chat trigger an owner can continue after its run ended (failed, stopped or finished), even
 * if its first session never started. A workflow run keeps no def: pass its version's.
 */
export function continuationNode(run: RunRow, def: WorkflowDef | null = run.def) {
  if (def?.trigger.field.type !== "chat" || (run.status !== "failed" && run.status !== "succeeded")) return undefined;
  // Emptied by retention (`retention/runs.ts`): over for good.
  if (run.contentRemovedAt) return undefined;
  if (run.source === "agent" && !run.agentId) return undefined;
  return def.trigger.field.id;
}

export function runView(r: RunRow, def: WorkflowDef | null = r.def) {
  const { id, source, workflowId, version, agentId, triggerId, status, trigger, error, createdAt, finishedAt, contentRemovedAt } = r;
  // A Job whose agent was deleted names it as it kept it: "Order drafter (Deleted)".
  const deletedAgentName = agentId === null && r.agentName !== null ? deletedAgent(r.agentName) : null;
  const chatNode = continuationNode(r, def);
  // Only while it runs: a Job stopped during its correction corrects nothing.
  const fixing = status === "running" ? correcting(r.proof, trigger) : null;
  return {
    ...(chatNode ? { continuationNodeId: chatNode } : {}),
    // When retention removed its content (`retention/runs.ts`): what it holds now is its record.
    ...(contentRemovedAt ? { contentRemovedAt } : {}),
    id,
    source,
    workflowId,
    version,
    agentId,
    deletedAgentName,
    triggerId,
    status,
    trigger,
    error,
    createdAt,
    finishedAt,
    // What was checked of its result, and what its agent says (`jobs/proof.ts`).
    ...(r.proof?.length ? { proof: r.proof } : {}),
    // Its agent corrects a failed check: "Correcting (try 2 of 3)" (`jobs/check-proof.ts`).
    ...(fixing ? { correcting: fixing } : {}),
  };
}
/** A step not ended yet: only then can it, or its answers, wait for consent or recovery. */
const going = (s: Pick<StepRow, "status">) => s.status === "pending" || s.status === "running" || s.status === "waiting";

/** Why a personal action waits (`runners/grants.ts`), while it isn't ended, holds no slot and isn't queued for one. */
export function pausedFor(s: Pick<StepRow, "status" | "pendingAction" | "working" | "queuedAt">): Paused | undefined {
  return going(s) && s.pendingAction?.paused && !s.working && !s.queuedAt ? s.pendingAction.paused : undefined;
}

/**
 * Whether `userId` is the one to consent now to another person's answer to a personal action
 * (`Engine.consent`): it awaits, undelivered, its step's subscriber, under the same enrollment.
 */
export function awaitsConsentOf(
  q: Pick<QuestionRow, "consent" | "deliveredAt" | "stepRunId">,
  step: Pick<StepRow, "status" | "placement"> | null | undefined,
  userId: string,
): boolean {
  const placement = step?.placement;
  return (
    q.consent?.state === "awaiting" &&
    !q.deliveredAt &&
    !!q.stepRunId &&
    !!step &&
    going(step) &&
    placement?.kind === "personal" &&
    placement.actorId === userId &&
    placement.enrollmentId === q.consent.enrollmentId
  );
}

export function stepView(s: StepRow) {
  const { id, runId, nodeId, iteration, status, outputs, error, startedAt, finishedAt, queuedAt, turnStatus, turnId, interruptible } = s;
  // prompt: as the step got it, values filled in (for the owner to debug a run); null until started.
  // `credential`: the kind of its placement only, never whose subscription.
  // `usage`: its cloud session's model tokens (`cloud/runner.ts`); none for a runner session.
  const paused = pausedFor(s);
  // `runner`: its runner paused its turn as it stopped (protocol 63), until its resume is written on the next process.
  const shown: Paused | "runner" | undefined = paused ?? (going(s) && s.resumeAfterSession?.drained ? "runner" : undefined);
  // Held at an agent's budget: whose, by kind and period (an agent by its name then), for its words.
  // The workspace's own is told by `paused` alone, unless its call can never fit it: then, as any, by `never`.
  const mark = s.pendingAction?.by;
  const by =
    paused === "budget" && mark && (mark.scope !== "workspace" || mark.never)
      ? { scope: mark.scope, period: mark.period, name: mark.name, never: mark.never }
      : undefined;
  const plan = paused === "planLimit" ? s.pendingAction?.plan : undefined;
  // Waiting (`jobs_wait`), holding no place: for how many linked Jobs, an event or a row (none: a time), and until when; or queued once it is over.
  const wait = going(s) && !paused && !s.working && !s.queuedAt ? s.pendingAction?.wait : undefined;
  return {
    id,
    runId,
    nodeId,
    iteration,
    status,
    outputs,
    error,
    startedAt,
    finishedAt,
    queuedAt,
    turnStatus,
    turnId,
    interruptible,
    ...(s.chatSelection || (s.start?.interactive && s.harness)
      ? {
          chatSelection: s.chatSelection
            ? { harnessId: s.chatSelection.harnessId, model: s.chatSelection.model, effort: s.chatSelection.effort }
            : { harnessId: s.harness!.id, model: s.harness!.model ?? null, effort: s.harness!.effort ?? null },
        }
      : {}),
    interactive: s.start?.interactive ?? false,
    prompt: s.start?.prompt ?? null,
    ...(s.placement ? { credential: s.placement.kind } : {}),
    // On a personal subscription: its runner and CLI, so its subscriber's own card is found; never whose it is.
    ...(s.placement?.kind === "personal" && s.runnerId && (s.harness?.kind === "codex" || s.harness?.kind === "claude-code")
      ? { personal: { runnerId: s.runnerId, harness: s.harness.kind } }
      : {}),
    ...(s.nativePlugins?.length ? { nativePlugins: s.nativePlugins.map((p) => p.name) } : {}),
    ...(s.inputTokens !== null
      ? { usage: { input: s.inputTokens, output: s.outputTokens ?? 0, cacheRead: s.cacheReadTokens ?? 0, cacheWrite: s.cacheWriteTokens ?? 0 } }
      : {}),
    ...(shown ? { paused: shown } : {}),
    ...(wait
      ? {
          wait: {
            id: wait.id,
            ...(wait.jobs ? { jobs: wait.jobs } : {}),
            ...(wait.kind ? { kind: wait.kind } : {}),
            ...(wait.pullRequest ? { pullRequest: wait.pullRequest, on: wait.on } : {}),
            until: wait.until,
            ...(wait.made ? { made: wait.made } : {}),
          },
        }
      : {}),
    ...(s.pendingAction?.over && s.queuedAt ? { waitOver: s.pendingAction.over } : {}),
    // Held at its person's own plan limit: which window, and when it resets.
    ...(plan ? { plan: { harness: plan.harness, window: plan.window, until: plan.until } } : {}),
    ...(by ? { pausedBy: { scope: by.scope, period: by.period, ...(by.name ? { name: by.name } : {}), ...(by.never ? { never: by.never } : {}) } } : {}),
    ...(s.cliSessionId ? { resumable: true as const } : {}),
    ...(s.start?.interactive && s.harness ? { steering: steering(s.harness) } : {}),
  };
}
export function messageView(m: Pick<MessageRow, "id" | "runId" | "stepRunId" | "role" | "text" | "createdAt" | "files" | "result" | "args" | "endedAt">) {
  const { id, runId, stepRunId, role, text, createdAt, files, result, args, endedAt } = m;
  return {
    id,
    runId,
    stepRunId,
    role,
    text,
    createdAt,
    ...(files?.length ? { files } : {}),
    ...(result ? { result } : {}),
    ...(args?.length ? { args } : {}),
    ...(endedAt ? { endedAt } : {}),
  };
}
/** A queued chat message; `removed` and `dispatched` tell a client to drop it (a dispatched one is now the message of the same id). */
export function queuedView(q: QueuedRow) {
  const { id, runId, stepRunId, state, text, skillId, files, error, createdAt } = q;
  return { id, runId, stepRunId, state, text, skillId, error, createdAt, ...(files?.length ? { files } : {}) };
}
/**
 * `step`: its step's row, when the reader has it. `recovery`: its answer is recorded but its personal
 * action paused before taking it (`PersonalGrants.personalAnswer`), so it waits for that action's recovery.
 * `consent`: another person's answer to a personal action, awaiting its subscriber, then given;
 * `ended` once its step ended before they consented, so nothing continues with it.
 * Whom it waits for, who answered it and the Job a consult made go to `runQuestion`, which tells them to a person alone.
 */
export function questionView(q: QuestionRow, step?: Pick<StepRow, "status" | "pendingAction" | "working" | "queuedAt"> | null) {
  // `rootId`: a checkpoint's Approval (`roots.ts`), told apart by it and never by its tool name.
  const { id, runId, stepRunId, placement, payload, status, createdAt, about, proposalId, rootId } = q;
  // Answered by a message of the conversation: the words kept with it are Dispand's, for the agent alone.
  const replied = q.answeredBy?.type === "user" && q.answeredBy.replied && q.answer?.kind === "permission";
  const answer: QuestionRow["answer"] = replied ? { kind: "permission", decision: "deny" } : q.answer;
  // A session's answer only: one with no session (a plugin update's) is never delivered, and nothing waits to recover.
  const recovery = status === "answered" && q.sessionId !== null && !q.deliveredAt && !!step && pausedFor(step) !== undefined;
  const moved = movedBy(q.route);
  return {
    id,
    runId,
    stepRunId,
    placement,
    payload,
    status,
    answer,
    createdAt,
    about,
    proposalId,
    rootId,
    // About its person's own account, told to them alone; nothing of the run waits for it.
    ...(q.apart ? { apart: true as const } : {}),
    ...(replied ? { replied } : {}),
    // A runner's prompt a limit answered (`Engine.refusedByLimit`): nobody was asked, and the step's own line says it (`LimitNote`).
    ...(q.answeredBy?.type === "nobody" && payload.kind === "permission" ? { refusedByLimit: true as const } : {}),
    ...(recovery ? { recovery } : {}),
    ...(q.consent ? { consent: q.consent.state === "awaiting" && step && !going(step) ? ("ended" as const) : q.consent.state } : {}),
    // Who may answer it now (null: no person, as a consult).
    ...(status === "pending" ? { addresseeId: q.addresseeId } : {}),
    answeredBy: q.answeredBy,
    consultRunId: q.consultRunId,
    ...(q.route && q.addresseeId
      ? { escalation: { addresseeId: q.addresseeId, hop: q.route.hop, ...(moved ? { reason: q.route.reason, by: moved } : {}) } }
      : {}),
    // A steered Job's offer has no scope (`offerForQuestion`): nothing to choose, so none is shown.
    // Nor on one a person moved: only the run's person may have an answer remembered (`agents/remember.ts`), so the choice is said to be withheld.
    ...(q.remember?.scopes.length && moved ? { cannotRemember: true as const } : {}),
    ...(q.remember?.scopes.length && !moved
      ? {
          remember: {
            scopes: q.remember.scopes,
            ...(q.remember.decisions ? { decisions: q.remember.decisions } : {}),
            label:
              q.remember.subject.kind === "cli"
                ? q.remember.subject.rule
                : about
                  ? `${about.tool}: ${about.action}`
                  : payload.kind === "permission"
                    ? payload.toolName
                    : "",
          },
        }
      : {}),
  };
}

/** What `runs.stream` forwards: each carries the whole row as it is now (upserts by id). */
export type RowEvent =
  | { type: "run"; run: ReturnType<typeof runView> }
  | { type: "step"; step: ReturnType<typeof stepView> }
  | { type: "message"; message: ReturnType<typeof messageView> }
  | { type: "question"; question: ReturnType<typeof questionView> }
  | { type: "queued"; queued: ReturnType<typeof queuedView> };

/**
 * What `Engine.events` carries per run: row events, and `changed`, which names rows of the run by
 * kind and id. `runs.stream` reads each named row again, as its reader may see it, and forwards
 * its row event: `changed` itself never reaches a client. Dispand never publishes it (`Out` has
 * none); a process that embeds Dispand publishes it for changes it learns of another way.
 */
export type RunEvent = RowEvent | EffectsEvent | { type: "changed"; rows: { kind: RowEvent["type"]; id: string }[] };
/** A call of the run whose outcome is unknown was recorded or settled (`tool_effects`): `runs.stream` reads its line again for its reader. */
export type EffectsEvent = { type: "effects"; runId: string };

/**
 * What a transaction leaves to do once it commits: its runs' events, the steps it handed a slot
 * to (`slots.ts`), the Jobs it made (a consult's: they start), the case run `runId` of `agentId` it
 * ended (the agent's next one starts), the sessions of the steps it
 * stopped (told to end), the checks it stopped (their runners told), the budgets that newly held a step of `runId` (told reached, in a
 * transaction of their own: `BudgetHolds.hold`), and the person whose attention changed with no question
 * changing (a failed run of theirs reopened: their bell and Inbox count it no more).
 */
export type Out =
  | RowEvent
  | EffectsEvent
  | { type: "slot"; runId: string; stepId: string }
  | { type: "job"; runId: string }
  | { type: "nextCase"; runId: string; agentId: string }
  | { type: "end"; steps: StepRow[] }
  | { type: "reached"; runId: string; workspaceId: string; budgets: Applying[]; need?: number }
  | { type: "attention"; workspaceId: string; ownerId: string }
  /** A run ended: the open waits of other Jobs on it may be met (`Engine.settleLinked`). */
  | { type: "linked"; runId: string }
  /** Consults of this run asked with its run locked (a decision's, `Consulting.openDecision`): opened once committed, root first. */
  | { type: "consults"; runId: string }
  /** A check its Job's stop ended: its runner is told to remove it (`check.stop`). */
  | { type: "checkStop"; runnerId: string; requestId: string }
  /** A runner revoked in the transaction: its connection closes, and its open sessions fail (`Engine.runnerRevoked`). */
  | { type: "runnerRevoked"; runnerId: string; scope: { organizationId: string; workspaceId: string } };
