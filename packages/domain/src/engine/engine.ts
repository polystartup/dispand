import { CLOUD_KINDS, type ChatSelection } from "../harnesses/model.ts";
import { checkResult } from "./done-when.ts";
import { checkChatSelection } from "./chat-selection.ts";
import { invokedAccess, invokedSnapshot } from "../assistant/invoke.ts";
import type { CloudEvent, SetupEvent } from "../messages/record-result.ts";
import { offerForQuestion } from "../agents/remember.ts";
import { EventPublisher } from "@orpc/server";
import { type Answer, cutToolArgs, GRANT_ENDED, type HarnessEvent, MODEL_KEY_REFUSED, type QuestionPayload, toolArgs } from "@dispand/runner-protocol";
import { and, type Column, count, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { DecideCheck } from "./check-decider.ts";
import type { Db, Tx } from "../db/client.ts";
import { prepared } from "../db/prepared.ts";
import { begun, READY_MS, readying, readyingLapsed, stopReadying, waitsToStart } from "../workspace/readying.ts";
import { liveSessions } from "../workspace/at-work.ts";
import { closeSession, leftRunning } from "../workspace/open-sessions.ts";
import { heldRefusal, notHeld } from "../workspace/gate.ts";
import { lookPull, PULL_REFUSALS, type PullMemo, type PullSeen, pullToken } from "../git/pull-wait.ts";
import { repositoryKey } from "../git/open.ts";
import { GITHUB } from "../git/publish.ts";
import { eachScope, inRunScope, inScope, refusalOf, refuses, SYSTEM } from "../db/scope.ts";
import {
  ACTIVE_RUN,
  activeRun,
  activeStep,
  asksInRun,
  handedStep,
  leftConversation,
  leftPrivateRun,
  leftRoot,
  consultToOpen,
  heldStep,
  heldWork,
  pendingChat,
  queuedStep,
  queuedWithRoom,
  recoverScopes,
  consultScopes,
  redrainScopes,
  released,
  readyingScopes,
  releasedScopes,
  liveAtRest,
  sessionlessEnded,
  unansweredConsult,
} from "./discovery.ts";
import {
  accessGrants,
  agents,
  chatQueue,
  eventFires,
  events,
  harnesses,
  memories,
  messages,
  pollItems,
  questions,
  roots,
  runners,
  runs,
  schedules,
  spendingLimits,
  stepRuns,
  tables,
  toolEffects,
  toolSignInAgents,
  type TriggerAccess,
  triggers,
  waits,
  workflows,
  workflowVersions,
  workspaces,
  type AgentSnapshot,
  type AnsweredBy,
  type JobCause,
  type RootKind,
  type RunTrigger,
  type TurnStatus,
  type WouldHave,
} from "../db/schema.ts";
import { PendingAction } from "../db/jsonb.ts";
import { newId } from "../ids.ts";
import { helperEvent, helpersStopped, stopHelper } from "./helpers.ts";
import { errorKind, logError } from "../log.ts";
import type { DataEvents } from "../data/events.ts";
import { uncertainCalls } from "../tools/effects.ts";
import type { Settled } from "../tools/effect-settling.ts";
import { OPEN_CALL_MS } from "../workspace/open-calls.ts";
import { callsUnderWay, countLimit, cutCallsUnderWay, heldSettles, noToolSteps, type ToolExecutor } from "../tools/executor.ts";
import { agentIdsOf, loopOf, nodesOf, type WaitStep, type WorkflowDef } from "../workflows/model.ts";
import { CLOUD_SOURCE, type HarnessAdapter, type InterruptOutcome, isCloud } from "./harness.ts";
import type { HeldSession } from "../runners/hub.ts";
import { admitted, type PlaceGate, type PlaceWork } from "./places.ts";
import { runDataStep } from "./data-step.ts";
import { sessionTooling, type Tooling } from "./tooling.ts";
import { traceName } from "../platform/exposed.ts";
import { annotate, currentTraceId, emitLog, inJobTrace, inSpan, markSpan, meter, recordError, spanEvent, tracer, withJob } from "../telemetry/index.ts";
import { REQUEST_APPROVAL } from "../cloud/builtins.ts";
import { attachProposal } from "../platform/proposals.ts";
import { scopeOf, tableScope } from "../platform/rights.ts";
import { JOB } from "../triggers/model.ts";
import { issueJobToken } from "../platform/token.ts";
import type { SecretBox } from "../secrets.ts";
import { JOB_STEP, jobDef, NOTES_PROPOSE_NAME } from "./job-def.ts";
import { MAX_UNREAD_CONTEXT_BYTES, takesContext, unreadBytes, unreadSize } from "../jobs/context.ts";
import { caseOf, currentCaseRun, type KeptInput, startOf } from "./kept-input.ts";
import { inheritFromRow, inheritMark, markManagersOnly } from "./managers-mark.ts";
import { hasLevel } from "../access/items.ts";
import { closedSkills } from "../skills/access.ts";
import { isRestricted, ownersAlone } from "../access/kinds.ts";
import { inheritLimits, limitJobsOf, limitStart, limitWorkflowRun } from "../access/limit-writes.ts";
import { inScope as tableInScope, markOf, mayOpenTable, tableMark } from "../data/table-access.ts";
import { markSteered } from "./steering.ts";
import { closeStemJob } from "../plugins/resolve.ts";
import { closeNotesJob } from "../plugins/readings.ts";
import { consultProblem, lockConsults } from "./consults.ts";
import { nextActions, outputsFor } from "./next-actions.ts";
import { consultRights } from "../agents/consults.ts";
import { escalationRights } from "../agents/escalations.ts";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import { next, refusedOf, seesRunners, take, type Refused } from "./slots.ts";
import { BudgetHolds } from "./budget-holds.ts";
import { type ChatMessage, Chats } from "./chats.ts";
import { type AnswerCheck, QuestionFlow } from "./question-flow.ts";
import { Checkpoints } from "./checkpoints.ts";
import { Consulting, type StopReason } from "./consulting.ts";
import { Delivery } from "./delivery.ts";
import { PersonalGrants } from "./personal-grants.ts";
import { reEnroll } from "./re-enroll.ts";
import { SessionResumes } from "./session-resumes.ts";
import { SessionStarts } from "./session-starts.ts";
import { ToolCalls } from "./tool-calls.ts";
import { checkOutcome, type CorrectionTurn, RunnerChecks } from "./runner-check.ts";
import { endChecks } from "../jobs/check-proof.ts";
import { checkpointOf, newRoot, pause, refusedRun, rootGoing } from "./roots.ts";
import { recordInteraction } from "./interactions.ts";
import { recordJobEvent } from "./jobs-events.ts";
import { type calledBy, recordAudit } from "../audit/record.ts";
import { recordToolCall } from "../audit/tool-call.ts";
import { refusedText } from "../agents/limits.ts";
import { addLimitNote } from "./limit-notes.ts";
import { checkPlacement, endStepGrants, stepGrant } from "../runners/grants.ts";
import type { AuditActor } from "../audit/model.ts";
import { message, plainText, stored } from "../messages/index.ts";
import { serveProblem } from "../runners/serves.ts";
import {
  messageView,
  type EffectsEvent,
  type Out,
  questionView,
  runBound,
  type RowEvent,
  type RunEvent,
  type RunRow,
  runView,
  type StepRow,
  stepView,
} from "./views.ts";
import {
  EngineError,
  RUN_ENDED,
  RUNNER_REVOKED,
  STATE_UNREADABLE,
  STOPPED,
  STOPPED_BY_MOVE,
  stoppedByHand,
  TOOL_DECLINED,
  TOOL_HAPPENED,
  TOOL_NOBODY,
} from "./errors.ts";
import { attentionKey } from "../jobs/failures.ts";
import { addProof } from "../jobs/proof.ts";
import { privateTo, runRefusal } from "./problems.ts";
import { retryPollItem } from "./poll-retry.ts";
import {
  agentHarnesses,
  defOf,
  expectRunLocked,
  lockRoot,
  lockAgents,
  lockFires,
  lockRootOf,
  lockRun,
  lockRuns,
  lockSignInAgents,
  lockTriggers,
  noHold,
  openIteration,
  personOf,
  pushStep,
  release,
  skip,
  startLoop,
  undeliveredMessages,
} from "./step-rows.ts";
import { sessionSource } from "./session-harness.ts";
import { addresseeOf } from "./addressee.ts";
import { answerBy, firstHop, startedByHand } from "./routing.ts";
import { ACTIVE_STEP, endStep, followHarness, freshAfterWake, OPEN_STEP, transcriptGone } from "./step-lifecycle.ts";
import { type Condition, verdict } from "./conditions.ts";
import { floorNow, type Found } from "./source-waits.ts";
import { stepCondition, type StepOutcome, stepOutputs, waitStepOf } from "./wait-step.ts";
import {
  cutByWait,
  DAY_MS,
  dueWaits,
  endWaits,
  MAX_OPEN_WAITS,
  MAX_WAIT_DAYS,
  openGauge,
  openWait,
  recordWait,
  settledCount,
  waitOpen,
  waitEndedText,
  waitOverText,
  waitsOn,
  writeWaitOver,
} from "./waits.ts";
import { atRest, endingAtRest, endingHeld, heldAtLimit, holdsSlot, turnUnderWay } from "./step-status.ts";
import { addPart, foldParts, lastOfStep, MAX_MESSAGE_TEXT, StreamedCopies, turnEndShown, wholeText } from "./message-parts.ts";
import { budgetHolds, callHeld, type Hold } from "../spending/holds.ts";
import { type CliStep, countHold, recordReport } from "../spending/cli.ts";
import { recordReached, recordRunnerPaused, recordStepPaused, type ResumedWhy } from "../spending/audit.ts";
import type { Gate, HeldCall } from "../spending/reservations.ts";
import type { Applying } from "../spending/scopes.ts";
import { CATALOG } from "../models/catalog.ts";
import { endAskedApart } from "../tools/ask-later.ts";
import { openAgent, recordedAgentName, recordedAgentNameSql, recordedName, stands } from "../triggers/access.ts";
import { withAdditional } from "../agents/template.ts";

/** Who ended a wait before it settled, and how: Go on now, or a message in its chat. */
type EndedBy = { userId: string; why: "goOn" | "message" };

const traces = tracer("engine");
/** The most pull request waits one tick looks at, how many at once, and the longest one look lasts (`lookPullRequests`). */
const PULL_LOOKS = 40;
const PULL_LOOKS_AT_ONCE = 8;
const PULL_LOOK_MS = 2 * 60_000;
/** The most waits whose GitHub requirements this process remembers (`pullMemos`): past it the oldest go, which costs only a full read. */
const PULL_MEMOS = 1000;
const counts = meter("engine");

/**
 * Every Job of a private agent is its owner's, and of a Custom one its list's, in a conversation of theirs: whatever still names one
 * closed to its person since (a colleague's trigger, a workflow, a page) is refused, saying why and nothing of it. A private trigger's
 * Jobs are its owner's, a Custom one's its list's: closed since its caller looked, it starts none for anyone else, nor once they
 * left, nor from a page.
 */
async function refuseClosed(
  tx: Tx,
  agent: { id: string; workspaceId: string; access: string },
  trigger: { id: string; access: TriggerAccess; ownerId: string | null } | undefined,
  cause: JobCause,
  ownerId: string | null | undefined,
): Promise<void> {
  const opens = (item: { kind: "agent" | "trigger"; id: string }) => !!ownerId && hasLevel({ db: tx, ownerId }, agent.workspaceId, item, "view");
  if (isRestricted(agent) && !(await opens({ kind: "agent", id: agent.id }))) throw new EngineError("NOT_FOUND", message("agent.closed"));
  if (!trigger || !isRestricted(trigger)) return;
  const theirs = (ownersAlone(trigger) ? ownerId === trigger.ownerId : await opens({ kind: "trigger", id: trigger.id })) && (await stands(tx, trigger));
  if (cause.kind === "page" || !theirs) throw new EngineError("NOT_FOUND", message("triggers.notFound"));
}

/**
 * The conversation a new Job is in (`workspace/access.ts`): a chat is its own, and so is a Job of a private trigger, its owner's
 * alone to read (`openTrigger`); a consulted Job works in its asker's, any depth down, or in none when its asker is in none; any
 * other Job is the workspace's. The consults, never the root:
 * an event's Job set off by a row a chat wrote is in no conversation.
 */
async function conversationOf(
  tx: Tx,
  runId: string,
  def: WorkflowDef,
  cause: JobCause,
  access: TriggerAccess = "workspace",
): Promise<{ id: string | null; shareVersion: number }> {
  if (cause.kind === "consult") {
    // With what its asker's session began under: the question may hold what that session does (`writePrivacyOf`).
    const [asker] = await tx
      // A conversation held in an AI app has no step: its calls are read as it is now.
      .select({ id: runs.conversationId, shareVersion: sql<number>`coalesce(${stepRuns.shareVersion}, ${runs.shareVersion})` })
      .from(runs)
      .leftJoin(stepRuns, eq(stepRuns.runId, runs.id))
      .where(eq(runs.id, cause.jobId))
      .limit(1);
    if (asker) return asker;
  }
  // A Custom trigger's Jobs, like a Workspace one's, are no person's own: their run limits say who reads them (`readableRun`).
  return { id: def.trigger.field.type === "chat" || ownersAlone({ access }) ? runId : null, shareVersion: 0 };
}

/**
 * Who made a Job, for its `job.created` row: the person who started it, from a page or as a trial too, the asking Job of a
 * consult, else its agent, fired unattended.
 */
/**
 * What a Job a consult or a change starts carries from its start: its starter's mark and limits (`inheritMark`), and, given a
 * change's row, the mark and limits of each Job whose values it held then, whoever made the change (`inheritFromRow`).
 */
async function inheritAtStart(tx: Tx, runId: string, { startedBy, cause, rowNow }: JobInput): Promise<void> {
  if (startedBy && (cause.kind === "consult" || cause.kind === "event"))
    await inheritMark(tx, runId, startedBy, cause.kind === "consult" ? { questionId: cause.questionId } : { eventId: cause.eventId });
  if (cause.kind === "event" && !rowNow) await inheritFromRow(tx, runId, cause.eventId);
}

function creatorOf(ownerId: string | null, agentId: string, cause: JobCause, firing: RunTrigger): AuditActor {
  if (cause.kind === "consult") return { type: "job", runId: cause.jobId };
  if ((startedByHand(cause) || cause.kind === "page" || ("trial" in firing && firing.trial)) && ownerId) return { type: "user", userId: ownerId };
  return { type: "agent", agentId };
}

/**
 * A runner's event on its step's session, but an error or the session's end: the step takes its
 * seq and its time, once both rows are the event's source's (`sessionSource`) and the event is new.
 */
const activeEvent = prepared("engine.active_event", (db) =>
  db
    .update(stepRuns)
    .set({ eventSeq: sql`${sql.placeholder("seq")}`, lastActivityAt: sql`${sql.placeholder("at")}` })
    .where(
      and(eq(stepRuns.sessionId, sql.placeholder("sessionId")), sessionSource(db, sql.placeholder("runnerId")), lt(stepRuns.eventSeq, sql.placeholder("seq"))),
    )
    .returning(),
);
/** How long a drain past its deadline waits for the calls it cut to be answered and recorded (`Engine.drain`). */
const CUT_CALLS_MS = 3_000;
/** Events after which a chat may be idle, its queue to drain. */
const SETTLING = new Set<HarnessEvent["type"]>(["turn-end", "steer-result", "interrupt-result", "session-ended", "result", "outputs-accepted", "error"]);

/** The run an event is about, which `publish` sends it to. */
function runOf(e: RowEvent | EffectsEvent): string {
  if (e.type === "effects") return e.runId;
  if (e.type === "run") return e.run.id;
  if (e.type === "step") return e.step.runId;
  if (e.type === "message") return e.message.runId;
  if (e.type === "queued") return e.queued.runId;
  return e.question.runId;
}

/** What a case run asked its person, kept in place of the Approval or the Question (`WouldHave`). */
function wouldHaveOf(payload: Exclude<QuestionPayload, { kind: "consult" }>, about?: { tool: string; action: string } | null): WouldHave {
  if (payload.kind === "choice") return { kind: "question", questions: payload.questions.map((q) => q.question) };
  if (payload.kind === "confirm-outputs") return { kind: "change", items: [{ tool: "submit_outputs", input: payload.values }] };
  return { kind: "change", items: [{ ...(about ? { tool: about.tool, action: about.action } : { tool: payload.toolName }), input: payload.input }] };
}

/** Keeps on a case run what it is stopped at, in the transaction that stops it. */
async function keepWould(tx: Tx, runId: string, would: WouldHave) {
  await tx.update(runs).set({ wouldHave: would }).where(eq(runs.id, runId));
  spanEvent("engine.case.stopped", { "dispand.job.id": runId, "dispand.case.at": would.kind });
}

/** A step of a run that had ended closed, as nothing would let it go on (`closeEnded`): counted, with its ids on the span. */
function endedStep(runId: string, stepId: string) {
  spanEvent("engine.ended", { "dispand.run.id": runId, "dispand.step.id": stepId });
  counts.counter("dispand.engine.ended_steps").add(1);
}

/**
 * A runner's "not running" reply to an input of a numbered session written before its current start (that start not
 * received yet, or a resume of it owed): that start decides what the session gets, so the reply is counted and
 * resumes nothing. An unnumbered session's reply always counts.
 */
function staleNotRunning(step: StepRow): boolean {
  const stale = step.startInput !== null && (!step.startDeliveredAt || step.carryFrom !== null);
  if (stale) counts.counter("dispand.engine.stale_not_running").add(1);
  return stale;
}

/**
 * A CLI's turn goes on after its outputs (`submit_outputs`: a chat, or a step that expects outputs) ended the step: the
 * words it writes then are its answer (its result, which repeats them, is not stored). A step that ended any other way
 * takes none.
 */
function lateAnswer(step: StepRow, event: CloudEvent): boolean {
  return event.type === "text" && step.status === "succeeded" && !!(step.start?.interactive || step.start?.expectedOutputs.length);
}

/** A question as it is stored: an ask's `to` is the Job's input to routing, never kept (`ask.ts`). */
function withoutTo(payload: QuestionPayload): QuestionPayload {
  return payload.kind === "choice" && payload.to !== undefined ? { kind: "choice", questions: payload.questions } : payload;
}

/** The key of `Engine.questionChanges` that hears every workspace's changes: no workspace id can equal it. */
export const ANY_WORKSPACE: unique symbol = Symbol("any workspace");

/** A skill made private since is its owner's alone: an agent that carries it starts no Job for anyone else, saying why and nothing of it. */
async function openSkillsAndTools(tx: Tx, agentId: string, ownerId: string | null) {
  const held = await skillsAndTools(tx, agentId);
  const ids = held.skills.map((s) => s.packageId);
  if ((await closedSkills(tx, ownerId, ids)).length) throw new EngineError("NOT_FOUND", message("skills.closed"));
  return held;
}

/** What a Job is made from (`Engine.createJob`); `ownerId`: the person it is started for, null when its trigger's creator was deleted. */
export type JobInput = {
  ownerId: string | null;
  agentId: string;
  triggerId?: string;
  cause: JobCause;
  firing: RunTrigger;
  rootId?: string;
  chatSelection?: ChatSelection;
  /** The run that started it, by a consult or a write: the Job is a managers' record if that one is (`inheritMark`). */
  startedBy?: string;
  /** Given the row as it is now (a Take next pick), not as it was at its change: its picker carries what that holds. */
  rowNow?: true;
  /**
   * What the Job carries from its start that its caller knows (a table's mark, what its source used), written once its row is
   * and before anything of it is asked, a checkpoint's Approval included.
   */
  carry?: (tx: Tx, runId: string) => Promise<void>;
};

/**
 * Runs workflows. Runs, step runs, transcripts and questions are rows, so a run
 * survives restarts and can wait days. Harness events arrive through `onHarnessEvent`, which only
 * writes and returns: nothing in it waits on a runner or on the owner.
 *
 * Idempotency: the hub delivers each runner event at least once. Every step run records the
 * highest runner seq it handled (`event_seq`), raised in the same transaction as the event's
 * effects, so a replayed event changes nothing.
 */
export class Engine {
  /** Changes per run id, for `runs.stream`. */
  readonly events = new EventPublisher<Record<string, RunEvent>>({ maxBufferedEvents: 1000 });
  /**
   * Pings whenever a question is asked, answered or moves on, published only by `questionChanged`:
   * under its workspace's id for that workspace's `questions.stream`, and under `ANY_WORKSPACE` for
   * the push sender, whose flush spans every workspace. `attentionChanged` pings one person's
   * streams alone, under `attentionKey`, when a failure of theirs comes or is acknowledged, and the push sender.
   */
  readonly questionChanges = new EventPublisher<Record<string | typeof ANY_WORKSPACE, true>>({ maxBufferedEvents: 1 });
  /** Starts and deliveries running without being awaited, until they settle: `stop()` waits for them. */
  private readonly background = new Set<Promise<void>>();
  /** Aborted by `stop()`: tool calls under way are cut, and their steps left for `recover` to fail. */
  private readonly stopping = new AbortController();
  /** The round of pull request looks under way in this process (`lookPullRequests`). */
  private looking: Promise<void> | null = null;
  /** What each pull request wait's last look left for its next (`GithubMemo`), so a look reads the requirements again only when due. */
  private readonly pullMemos = new Map<string, PullMemo>();
  /** A root's checkpoints: the Approvals `createJob` asks, and the answers to them. */
  private readonly checkpoints: Checkpoints;
  /** What budgets and limits per Job hold, and their release. */
  private readonly budgets: BudgetHolds;
  /** A personal action's grants: its pauses, its checks before an input or an answer, and its subscriber's consents. */
  private readonly personal: PersonalGrants;
  /** A run's Tool step calls under way. */
  private readonly tools: ToolCalls;
  private readonly checks: RunnerChecks;
  /** A run's chat: the owner's messages, sent or queued while it is busy, its queue's dispatch, and its turns. */
  private readonly chats: Chats;
  /** A run's questions: escalations checked at use and moved on, and answers recorded and sent. */
  private readonly questions: QuestionFlow;
  /** A run's consults: asks to other agents, opened as their Jobs, answered, expired or ended. */
  private readonly consults: Consulting;
  /** A step's sender, and each session's write turn, which every start, stop and input of it goes through (`inTurn`). */
  private readonly delivery: Delivery;
  /** A step's session starts, each decided in its session's write turn on its step read again there. */
  private readonly starts: SessionStarts;
  /** A step's session resumes, each decided in its session's write turn on its step read again there. */
  private readonly resumes: SessionResumes;
  /**
   * By step, the whole text of its message streaming here, with the latest part this engine added:
   * the message's live events carry its whole text without reading its parts back. A copy whose part
   * isn't the message's latest any more (another engine added or folded parts, or its transaction
   * rolled back) is read again (`wholeText`). A fold of the step's parts, or its end, drops it, and
   * so do the bounds on what it keeps (`StreamedCopies`).
   */
  private readonly streamed = new StreamedCopies();

  constructor(
    readonly db: Db,
    private readonly adapter: HarnessAdapter,
    /** Sessions run in this process (`CloudRunner`), reconciled on `recover()` under `CLOUD_SOURCE`. */
    private readonly cloud?: {
      recover(going: (runId: string) => Promise<boolean>, among?: SQL): Promise<string[]>;
      resumeQueued?(sessionId: string): void;
      drain?(): Promise<void>;
      close?(): Promise<void>;
      connection?: string;
    },
    /** Where data steps publish the rows they write (`rows.stream`). */
    private readonly dataEvents?: DataEvents,
    /** Runs Tool steps (`connectorToolExecutor`); without one, they fail. */
    toolSteps: ToolExecutor = noToolSteps,
    /** Seals each Job's token; without one, Jobs get no token (and no Job endpoint). */
    private readonly secrets?: SecretBox,
    /** Asked before work on a step's place (`PlaceGate`); without one, nothing is asked. */
    private readonly gate?: PlaceGate,
  ) {
    // A rule step is handed a harness only on a runner this process sees connected (`slots.ts`).
    seesRunners(db, (runnerId) => this.adapter.runnerOnline?.(runnerId) ?? true);
    this.checkpoints = new Checkpoints(db, { publish: (out) => this.publish(out), stopIn: (tx, runId, out, reason) => this.stopIn(tx, runId, out, reason) });
    this.budgets = new BudgetHolds(db, {
      publish: (out) => this.publish(out),
      wake: (step) => this.wake(step),
      advance: (runId) => this.advance(runId),
      questionChanged: (workspaceId) => this.questionChanged(workspaceId),
    });
    this.personal = new PersonalGrants(db, secrets, {
      hold: (tx, stepId, action, out, options) => this.budgets.hold(tx, stepId, action, out, options),
      publish: (out) => this.publish(out),
      ask: (stepId) => this.ask(stepId),
    });
    const keep = (work: Promise<void>) => this.keep(work);
    this.tools = new ToolCalls(
      { db, gate, toolSteps, stopping: this.stopping.signal, keep },
      {
        advance: (runId) => this.advance(runId),
        complete: (tx, step, outputs, out) => this.complete(tx, step, outputs, out),
        fail: (tx, step, error, out) => this.fail(tx, step, error, out),
        runTx: (runId, work) => this.runTx(runId, work),
        publish: (out) => this.publish(out),
        syncWaiting: (tx, stepId, runId, out) => this.syncWaiting(tx, stepId, runId, out),
      },
    );
    this.checks = new RunnerChecks(
      { db, adapter, keep, secrets, stopping: this.stopping.signal },
      {
        advance: (runId) => this.advance(runId),
        runTx: (runId, work) => this.runTx(runId, work),
        publish: (out) => this.publish(out),
        refused: (tx, runId) => refusedRun(tx, runId, this.refused),
        correct: (tx, runId, text, out) => this.correct(tx, runId, text, out),
        openDecision: (tx, q, agentId, out) => this.consults.openDecision(tx, q, agentId, out),
        corrected: (turn) => this.corrected(turn),
        syncWaiting: async (tx, runId, out) => {
          const [last] = await tx.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.runId, runId)).orderBy(desc(stepRuns.startedAt)).limit(1);
          if (last) await this.syncWaiting(tx, last.id, runId, out);
        },
        ask: (stepId) => this.ask(stepId),
      },
    );
    this.chats = new Chats(
      { db, adapter, secrets, keep },
      {
        publish: (out) => this.publish(out),
        ask: (stepId) => this.ask(stepId),
        resume: (step) => this.resumes.resume(step),
        stopSession: (sessionId, source) => this.stopSession(sessionId, source),
        advance: (runId) => this.advance(runId),
        hold: (tx, stepId, action, out, options) => this.budgets.hold(tx, stepId, action, out, options),
        complete: (tx, step, outputs, out) => this.complete(tx, step, outputs, out),
        finishRun: (tx, runId, status, error, out) => this.finishRun(tx, runId, status, error, out),
        endSessions: (sessions) => this.endSessions(sessions),
        expire: async (tx, where, out, stop) => void (await this.consults.expire(tx, where, out, stop)),
        syncWaiting: (tx, stepId, runId, out) => this.syncWaiting(tx, stepId, runId, out),
        reply: (tx, stepId, ids, userId, out) => this.questions.reply(tx, stepId, ids, userId, out),
        replied: (ended) => this.questions.replied(ended),
        endChatWait: (tx, chat, userId, out) => this.endChatWait(tx, chat, userId, out),
        handOver: (stepId) => this.handOver(stepId),
      },
    );
    this.questions = new QuestionFlow(
      { db, gate, secrets },
      {
        publish: (out) => this.publish(out),
        settled: (out) => this.settled(out),
        runTx: (runId, work) => this.runTx(runId, work),
        ask: (stepId) => this.ask(stepId),
        endSessions: (sessions) => this.endSessions(sessions),
        goOn: (rootId) => this.goOn(rootId),
        narrowSessions: (agentId, db, runId) => this.narrowSessions(agentId, db, runId),
        syncWaiting: (tx, stepId, runId, out) => this.syncWaiting(tx, stepId, runId, out),
        hold: (tx, stepId, action, out) => this.budgets.hold(tx, stepId, action, out),
        settleRoot: (tx, q, answer, actor) => this.checkpoints.settleRoot(tx, q, answer, actor),
        stopIn: (tx, runId, out) => this.stopIn(tx, runId, out),
        toolSettled: (tx, stepId, state, byNobody, out) => this.toolSettled(tx, stepId, state, byNobody, out),
        advance: (runId) => this.advance(runId),
        endDecisions: (tx, where, how, out) => this.consults.endDecisions(tx, where, how, out),
      },
    );
    this.consults = new Consulting(db, {
      publish: (out) => this.publish(out),
      settled: (out) => this.settled(out),
      createJob: (tx, input) => this.createJob(tx, input),
      announceCheckpoints: () => this.announceCheckpoints(),
      toSession: (tx, q, out) => this.questions.toSession(tx, q, out),
      stopIn: (tx, runId, out, reason) => this.stopIn(tx, runId, out, reason),
    });
    this.delivery = new Delivery(
      { db, adapter, gate, keep },
      {
        holdNow: (stepId, action) => this.holdNow(stepId, action),
        personalAnswer: (q) => this.personal.personalAnswer(q),
        personalUse: (stepId) => this.personal.personalUse(stepId),
        served: (step) => this.stillServed(step, step.harness),
        publish: (out) => this.publish(out),
        turn: (tx, step, status, out) => this.turn(tx, step, status, out),
        steerSession: (step) => this.steerSession(step),
        resume: (step) => this.resumes.resume(step),
      },
    );
    this.starts = new SessionStarts(
      { db, adapter, gate, keep, delivery: this.delivery },
      {
        hold: (tx, stepId, action, out) => this.budgets.hold(tx, stepId, action, out),
        holdNow: (stepId, action) => this.holdNow(stepId, action),
        ask: (stepId) => this.ask(stepId),
        publish: (out) => this.publish(out),
        fail: (tx, step, error, out) => this.fail(tx, step, error, out),
        failNow: (step, error) => this.failNow(step, error),
        stillServed: (step, harness) => this.stillServed(step, harness),
        runTx: (runId, work) => this.runTx(runId, work),
        pausePersonal: (stepId, action, reason) => this.personal.pausePersonal(stepId, action, reason),
        auditPersonal: (tx, stepId, action, details) => this.personal.auditPersonal(tx, stepId, action, details),
      },
    );
    this.resumes = new SessionResumes(
      { db, adapter, gate, secrets, keep, delivery: this.delivery, starts: this.starts },
      {
        failNow: (step, error) => this.failNow(step, error),
        stopSession: (sessionId, source) => this.stopSession(sessionId, source),
        sendHold: (stepId, sessionId, runnerId, reason) => this.sendHold(stepId, sessionId, runnerId, reason),
        advance: (runId) => this.advance(runId),
        wake: (step) => this.wake(step),
        hold: (tx, stepId, action, out) => this.budgets.hold(tx, stepId, action, out),
        holdNow: (stepId, action) => this.holdNow(stepId, action),
        workerSpent: (step) => this.workerSpent(step),
        ask: (stepId) => this.ask(stepId),
        publish: (out) => this.publish(out),
        personalUse: (stepId, answers, action) => this.personal.personalUse(stepId, answers, action),
      },
    );
  }

  /**
   * Whether the gate admits `work` on the step's place, counting a refusal. Called only when there
   * is a gate (`this.gate && ...`): without one, no path awaits anything more than before.
   */
  private admits(work: PlaceWork, step: { id: string; sessionId: string | null }): Promise<boolean> {
    return admitted(this.gate!, work, step);
  }

  /** Whether the install refuses an organization now, counted (`organizationRefusal`); null when it refuses none. */
  private get refused(): Refused {
    return refusedOf(this.db);
  }

  /** Revoke grants in every live session of this agent, including workflow steps. */
  async narrowSessions(agentId: string, db: Db = this.db, runId?: string): Promise<void> {
    await this.narrowAgents([agentId], db, runId);
  }

  /** Workspace changes revoke grants for explicit and conversation-only tool holders alike. */
  async narrowWorkspaceSessions(workspaceId: string, db: Db = this.db): Promise<void> {
    const held = await db.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId));
    await this.narrowAgents(
      held.map((a) => a.id),
      db,
    );
  }

  /**
   * Narrows every live runner session of these agents (of run `runId` only, if given), a step of an ended run whose
   * turn goes on included (`closeEnded`). Each session's grants are read after the change committed, before any turn is
   * waited for: a change undone while one waits never reaches what goes, and one undone before the read narrows nothing
   * (the session keeps what the settings give again). A cloud session reads its tools at each call: it has nothing to narrow.
   */
  private async narrowAgents(agentIds: string[], db: Db, runId?: string): Promise<void> {
    const steps = await db
      .select({ id: stepRuns.id, sessionId: stepRuns.sessionId })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(
        and(inArray(stepRuns.status, ACTIVE_STEP), isNotNull(stepRuns.sessionId), ne(stepRuns.runnerId, CLOUD_SOURCE), runId ? eq(runs.id, runId) : undefined),
      );
    const read: [{ id: string; sessionId: string }, Tooling, string | null][] = [];
    for (const step of steps) {
      // The connection first: one that drops before the grants are read takes no update of them (`narrowPermissions`).
      const on = (await this.adapter.connectionFor?.(step.sessionId!)) ?? null;
      const tooling = await sessionTooling(db, step.sessionId!);
      if (tooling.agentId && agentIds.includes(tooling.agentId)) read.push([{ id: step.id, sessionId: step.sessionId! }, tooling, on]);
    }
    // One session's failure leaves the others narrowed all the same.
    for (const [step, tooling, on] of read)
      await this.narrow(step, tooling, db, on).catch((err: unknown) => logError("session narrowing failed", err, { ref: step.sessionId }));
    for (const agentId of agentIds) spanEvent("session.permissions.narrowed", { "agent.id": agentId });
  }

  /**
   * Narrows one session to `read`, its grants read before: written in its write turn, after a start under way, which
   * it then narrows. Where the gate refuses, it is only stored, and its place's holder sends it (`holderWork`).
   */
  private async narrow(step: { id: string; sessionId: string }, read: Tooling, db: Db, on: string | null): Promise<void> {
    if (this.gate && !(await this.admits("narrow", step))) return void (await this.adapter.narrowPermissions?.(step.sessionId, db, read, false, on));
    await this.delivery.inTurn(step.sessionId, async () => this.adapter.narrowPermissions?.(step.sessionId, db, read, true, on));
  }

  /** The sessions on `runnerId` whose start it never got, their harness moved since: opened again there; returns their runs (`SessionResumes.followMoved`). */
  followMoved(runnerId: string): Promise<string[]> {
    return this.resumes.followMoved(runnerId);
  }

  /**
   * Starts a run of the workflow's current version, as `startedBy` (the workflow's creator by default), and returns its id.
   * From a page, `auditCall` writes its `page.used` row in the run's transaction. `by`: its person started it themselves or from a page (`own`), or the Job `job` did.
   */
  async startRun(
    workflowId: string,
    startedBy?: string,
    chatSelection?: ChatSelection,
    auditCall?: (tx: Tx, runId: string) => Promise<void>,
    by: { own: true } | { job: string } | Record<string, never> = {},
  ): Promise<string> {
    const runId = await this.db.transaction(async (tx) => {
      const id = await this.createRun(tx, workflowId, { type: "manual", ...by }, startedBy, chatSelection);
      await auditCall?.(tx, id);
      return id;
    });
    await this.continueRun(runId);
    return runId;
  }

  /**
   * Inserts a run of the workflow's current version and its steps, in `tx`, without starting
   * anything: `continueRun` does once `tx` commits (or `recover`, after a restart). The run is
   * `startedBy`'s, or, started by its schedule, the schedule's owner's.
   */
  async createRun(tx: Tx, workflowId: string, trigger: RunTrigger, startedBy?: string, chatSelection?: ChatSelection): Promise<string> {
    // Shared with other starts, exclusive with a delete: the run never outlives its workflow.
    const [workflow] = await tx.select().from(workflows).where(eq(workflows.id, workflowId)).for("share");
    // A deleted workflow (archived) never runs again.
    if (!workflow || workflow.archivedAt) throw new EngineError("NOT_FOUND", message("workflows.notFound"));
    const [version] = await tx
      .select({ def: workflowVersions.def })
      .from(workflowVersions)
      .where(and(eq(workflowVersions.workflowId, workflowId), eq(workflowVersions.version, workflow.currentVersion)));
    const def = version!.def;
    if (chatSelection) await checkChatSelection(tx, workflow.workspaceId, def, chatSelection);
    const runId = newId("run");
    // Its schedule's run is the schedule's owner's, whoever edited it since (`runners/grants.ts`, `ownershipAfter`).
    const [schedule] =
      !startedBy && trigger.type === "schedule"
        ? await tx.select({ ownerId: schedules.ownerId }).from(schedules).where(eq(schedules.workflowId, workflowId))
        : [];
    const ownerId = startedBy ?? (schedule ? schedule.ownerId : workflow.ownerId);
    // Whoever it runs for must open it, read now: anyone else is told what a workflow not there tells, naming nobody.
    const item = { kind: "workflow" as const, id: workflowId };
    if (isRestricted(workflow) && !(ownerId && (await hasLevel({ db: tx, ownerId }, workflow.workspaceId, item, "view"))))
      throw new EngineError("NOT_FOUND", message("workflows.notFound"));
    const refusal = await runRefusal(tx, workflow.workspaceId, def, privateTo(workflow));
    if (refusal) throw new EngineError("INVALID", message(refusal.key, refusal.values));
    await tx.insert(runs).values({
      id: runId,
      workspaceId: workflow.workspaceId,
      ownerId,
      // A workflow opened by its chat is a conversation, its later steps included; one started otherwise is in none.
      conversationId: def.trigger.field.type === "chat" ? runId : null,
      workflowId,
      version: workflow.currentVersion,
      status: "running",
      trigger,
      traceId: currentTraceId() ?? null,
    });
    await limitWorkflowRun(tx, runId, workflowId, agentIdsOf(def));
    counts.counter("dispand.runs.created").add(1, { "dispand.run.source": "workflow", "dispand.run.trigger": trigger.type });
    // A loop's body gets its rows when each iteration opens.
    const top = nodesOf(def).filter((n) => n.loopId === undefined);
    const harnessOf = await agentHarnesses(tx, workflow.workspaceId, top);
    await tx.insert(stepRuns).values(
      top.map((n) => ({
        id: newId("step"),
        runId,
        nodeId: n.id,
        harnessId: harnessOf(n),
        ...(chatSelection && n.id === def.trigger.field.id ? { chatSelection, harnessId: chatSelection.harnessId } : {}),
        status: "pending" as const,
      })),
    );
    return runId;
  }

  /**
   * Starts a Job of the owner's trigger (a manual start, or the code of the page `fromPage`) and returns its id. From a page,
   * `auditCall` writes its `page.used` row in the Job's transaction.
   */
  async startJob(
    triggerId: string,
    ownerId: string,
    timezone?: string,
    skillId?: string,
    chatSelection?: ChatSelection,
    fromPage?: string,
    auditCall?: (tx: Tx, runId: string) => Promise<void>,
  ): Promise<string> {
    const runId = await this.db.transaction(async (tx) => {
      const [trigger] = await tx
        .select({ agentId: triggers.agentId })
        .from(triggers)
        // Its caller checked the trigger is of a workspace the person may start it in; the Job is theirs.
        .where(eq(triggers.id, triggerId));
      if (!trigger) throw new EngineError("NOT_FOUND", message("triggers.notFound"));
      const id = await this.createJob(tx, {
        ownerId,
        agentId: trigger.agentId,
        triggerId,
        cause: fromPage ? { kind: "page", pageId: fromPage, depth: 0 } : { kind: "user", depth: 0 },
        ...(chatSelection ? { chatSelection } : {}),
        firing: { type: "manual", ...(timezone ? { timezone } : {}) },
      });
      if (skillId) {
        const [run] = await tx.select().from(runs).where(eq(runs.id, id));
        if (!run?.snapshot || run.def?.trigger.field.type !== "chat") throw new EngineError("INVALID", message("engine.skillChatOnly"));
        const selected = await invokedSnapshot(tx, run.workspaceId, run.snapshot, skillId);
        await invokedAccess(tx, id, selected.packageId);
        await tx.update(runs).set({ snapshot: selected.snapshot }).where(eq(runs.id, id));
      }
      await auditCall?.(tx, id);
      return id;
    });
    await this.announceCheckpoints();
    await this.continueRun(runId);
    return runId;
  }

  /**
   * Runs saved cases of `agentId` as trials (`jobs/case-runs.ts`), one at a time: every Job is made now, in one transaction,
   * steered, with the agent as it is, and each starts once the one before is over (`advance`, `publish`). `choose` says
   * which, under the agent's lock, and writes what goes with them. Returns their ids, in order.
   */
  async startCases(
    agentId: string,
    ownerId: string,
    choose: (tx: Tx) => Promise<{ caseId: string; triggerId: string; input: KeptInput; marked?: boolean; sourceRunId?: string }[]>,
  ): Promise<string[]> {
    const ids = await this.db.transaction(async (tx) => {
      // Two presses at once: the second finds the first's Jobs.
      const [agent] = await lockAgents(tx, eq(agents.id, agentId), "no key update");
      if (!agent) throw new EngineError("NOT_FOUND", message("agent.notFound"));
      if (await currentCaseRun(tx, agentId)) throw new EngineError("INVALID", message("cases.going"));
      const made: string[] = [];
      for (const { caseId, triggerId, input, marked, sourceRunId } of await choose(tx)) {
        const id = await this.createFromInput(tx, triggerId, ownerId, input, {
          trial: true,
          caseId,
          carry: async (t, runId) => {
            // A managers' record's case replays as one: what marked it (a managers-only Job's value in the row a list took) isn't all read again from its change.
            if (marked && input.kind === "event") await markManagersOnly(t, runId, { eventId: input.eventId });
            // What its source Job used, as its input may hold it.
            if (sourceRunId) await inheritLimits(t, runId, sourceRunId);
          },
        });
        // Their order: a transaction's `now()` is one time for them all.
        await tx
          .update(runs)
          .set({ createdAt: sql`clock_timestamp()` })
          .where(eq(runs.id, id));
        made.push(id);
      }
      return made;
    });
    spanEvent("engine.cases", { "dispand.agent.id": agentId, "dispand.jobs.count": ids.length });
    if (ids[0]) await this.continueRun(ids[0]);
    return ids;
  }

  /** The Job of a trigger from `input`, in `tx`, not started; a trial steered from its start. */
  private async createFromInput(
    tx: Tx,
    triggerId: string,
    ownerId: string,
    input: KeptInput,
    { trial, byOther = false, caseId, carry }: { trial: boolean; byOther?: boolean; caseId?: string; carry?: JobInput["carry"] },
  ): Promise<string> {
    const [trigger] = await tx.select({ id: triggers.id, agentId: triggers.agentId, config: triggers.config }).from(triggers).where(eq(triggers.id, triggerId));
    const start = trigger && startOf(trigger, input, trial, byOther, caseId);
    if (!start) throw new EngineError("NOT_FOUND", message("triggers.notFound"));
    const id = await this.createJob(tx, {
      ownerId,
      agentId: trigger.agentId,
      triggerId,
      ...start,
      carry: async (t, runId) => {
        if (input.kind === "event") await this.checkEventInput(t, runId, input.eventId, trigger.agentId, ownerId);
        await carry?.(t, runId);
      },
    });
    if (trial) await markSteered(tx, id, "trial");
    return id;
  }

  /**
   * A trial, a run again or a case on a recorded change, as its fire was (`Scheduler`): the row its definition holds
   * is read only as a fire would read it now, for whom the Job works, and the Job is a managers' record when the
   * table is managers only or a managers' record wrote the change.
   */
  private async checkEventInput(tx: Tx, runId: string, eventId: string, agentId: string, ownerId: string): Promise<void> {
    const [event] = await tx
      .select({ tableId: events.tableId, workspaceId: events.workspaceId, actor: events.actor })
      .from(events)
      .where(eq(events.id, eventId));
    if (!event || event.tableId === JOB) return;
    if (event.actor.type !== "user") await inheritMark(tx, runId, event.actor.runId, { eventId });
    await inheritFromRow(tx, runId, eventId);
    const [agent] = await tx
      .select({ dataTables: tableScope, table: tableMark })
      .from(agents)
      .leftJoin(tables, eq(tables.id, event.tableId))
      .where(eq(agents.id, agentId));
    const table = markOf(event.tableId, agent?.table);
    if (!table.managersOnly) return;
    const worksFor = { type: "agent" as const, agentId, personId: ownerId, workspaceId: event.workspaceId };
    if (!agent || !tableInScope(agent.dataTables, table) || !(await mayOpenTable(tx, worksFor, table)))
      throw new EngineError("FORBIDDEN", message("engine.fail.scope.tableNow"));
    await markManagersOnly(tx, runId, { tableId: event.tableId });
  }

  /**
   * Stops a case run at its first proposed change or question (`would`), kept on it: nobody is asked, and nothing it
   * wanted is made. Nothing when it is over already.
   */
  stopCase(runId: string, would: WouldHave): Promise<void> {
    return this.stopAll(async (tx, out) => {
      const run = await lockRun(tx, runId);
      if (!run || caseOf(run.trigger) === undefined || !ACTIVE_RUN.includes(run.status)) return [];
      await keepWould(tx, runId, would);
      return this.stopIn(tx, runId, out, "case-change");
    });
  }

  /**
   * Starts one Job of a trigger from `input` (`kept-input.ts`), for `ownerId`: no fire, item or event is recorded or
   * changed, and neither the hour's cap nor "one at a time" holds it (a failed Job run again counts toward the cap
   * after, `rerunsSince`; its caller checks both). A `trial` may start while its trigger is off; it is
   * marked steered as it is made, so every change it wants waits for its person, and it runs on that person's own
   * subscription where the agent would use it for their work, else on the workspace's credential (`ownActor`). Its caller checked who may start it. `inTx` runs in the transaction that makes it, the trigger held.
   */
  async startFromInput(
    triggerId: string,
    ownerId: string,
    input: KeptInput,
    {
      trial,
      byOther = false,
      before,
      carry,
      inTx,
    }: {
      trial: boolean;
      byOther?: boolean;
      before?: (tx: Tx) => Promise<void>;
      carry?: JobInput["carry"];
      inTx?: (tx: Tx, runId: string) => Promise<void>;
    },
  ): Promise<string> {
    const runId = await this.db.transaction(async (tx) => {
      // What its caller checks first, in its transaction (`jobs/rerun.ts`).
      await before?.(tx);
      const id = await this.createFromInput(tx, triggerId, ownerId, input, { trial, byOther, ...(carry ? { carry } : {}) });
      // What its caller writes with the Job, in its transaction (`jobs/rerun.ts`).
      await inTx?.(tx, id);
      return id;
    });
    await this.announceCheckpoints();
    await this.continueRun(runId);
    return runId;
  }

  /** Asks again about each checkpoint nobody is asked about (`Checkpoints.askAgain`). */
  askCheckpointsAgain(): Promise<void> {
    return this.checkpoints.askAgain();
  }

  /** Publishes the checkpoint Approvals whose transaction committed (`Checkpoints.announceCheckpoints`). */
  announceCheckpoints(): Promise<void> {
    return this.checkpoints.announceCheckpoints();
  }

  /**
   * Inserts a Job (a run of the agent, for one firing of its trigger) and its steps, in `tx`,
   * without starting anything, like `createRun`. The Job keeps the agent and the trigger as
   * they are now: later edits don't change it. Every Job is made here, and counted against its
   * root cause (`rootId`, or a new root of its own): the root's row stays locked until `tx`
   * commits, so Jobs of one root are counted one after the other, and the Job that reaches the
   * workspace's checkpoint pauses the root and asks a person (`roots.ts`). A paused root still
   * gets the Jobs of a claim already under way; a stopped one gets none.
   */
  async createJob(tx: Tx, input: JobInput): Promise<string> {
    const { ownerId, agentId, triggerId, cause, firing, chatSelection } = input;
    const runId = newId("run");
    // An existing root first, then the agent and the trigger (`roots.ts`); a new one is no one else's yet.
    const lockJobRoot = async (rootId: string) => {
      const root = await lockRoot(tx, rootId);
      if (!root) throw new EngineError("NOT_FOUND", message("engine.rootNotFound"));
      if (root.state === "stopped") throw new EngineError("STOPPED", message("engine.stoppedAtCheckpoint"));
      return root;
    };
    const given = input.rootId ? await lockJobRoot(input.rootId) : undefined;
    // Shared with other starts, exclusive with a delete: a delete sees this Job and stops it, or
    // this start finds no agent. The agent first, then the trigger: the order a claim, a consult and
    // a delete take them in (`lockAgents`); a claim or a consult already holds the agent.
    const [agent] = await tx.select().from(agents).where(eq(agents.id, agentId)).for("share");
    // A consulted Job has no trigger: its firing is the consult, and its root the asking Job's.
    const [trigger] = triggerId
      ? await tx
          .select()
          .from(triggers)
          .where(and(eq(triggers.id, triggerId), eq(triggers.agentId, agentId)))
          .for("share")
      : [];
    // A given root (a consult's, a Stem hand-off's) is of the agent's workspace, whoever's agent it is.
    if (!agent || (given && given.workspaceId !== agent.workspaceId)) throw new EngineError("NOT_FOUND", message("agent.notFound"));
    // A consult's and a Stem Job's firing is no trigger: the consult's root is the asking Job's; a Stem Job's, the owner's hand-off.
    // A Stem Job (a hand-off, or a plugin's release notes) has none either; a connector conversation is Stem's chat, from its chat trigger.
    // A trial of a trigger that is off is how a person tries it before turning it on.
    const trial = "trial" in firing && firing.trial === true;
    const stem = firing.type === "stem" || firing.type === "notes";
    if (firing.type === "consult" ? triggerId || !given : stem ? !!triggerId : !trigger || (!trigger.enabled && firing.type !== "connector" && !trial))
      throw new EngineError("NOT_FOUND", message("triggers.notFound"));
    await refuseClosed(tx, agent, trigger, cause, ownerId);
    const root =
      given ??
      (await lockJobRoot(
        await newRoot(
          tx,
          ownerId,
          agent.workspaceId,
          cause.kind === "stem" || cause.kind === "page" || cause.kind === "notes" ? "user" : (cause.kind as RootKind),
          runId,
        ),
      ));
    const rootId = root.id;
    // A Stem Job decides the fields handed to it, or drafts fixes from release notes, and nothing else: no skill, tool,
    // bundle, memory or consult, and one tool of Dispand's.
    const { skills, tools } = stem ? { skills: [], tools: [] } : await openSkillsAndTools(tx, agentId, ownerId);
    const model = chatSelection ? chatSelection.model : agent.model;
    const effort = chatSelection ? chatSelection.effort : agent.effort;
    const snapshot: AgentSnapshot = {
      id: agent.id,
      name: agent.name,
      harnessId: chatSelection?.harnessId ?? agent.harnessId,
      systemPrompt: withAdditional(agent.systemPrompt, agent.extraInstructions),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      // A person's choice for this conversation is a Fixed one.
      // Release notes are read on the agent's own harness, checked below: a rule could pick a runner's CLI.
      ...(agent.modelRule && !chatSelection && firing.type !== "notes" ? { modelRule: agent.modelRule, catalog: CATALOG.version } : {}),
      skills,
      tools: tools.map(({ toolId, name }) => ({ toolId, name })),
      bundles: stem ? [] : agent.bundles,
      // Read after the agent's lock: a save it waited for is seen whole.
      tables: stem ? [] : await scopeOf(tx, agentId),
      selfLearning: stem ? [] : agent.selfLearning,
      consults: [],
      escalations: stem ? [] : (await escalationRights(tx, agentId)).map((p) => ({ userId: p.id })),
      ...(stem ? { only: [firing.type === "notes" ? NOTES_PROPOSE_NAME : "plugin_decide"] } : {}),
      revision: agent.revision,
    };
    if (firing.type === "notes") {
      // A stranger's text never reaches a CLI with its own shell and web tools: a cloud harness only.
      const [h] = await tx.select({ kind: harnesses.kind, name: harnesses.name }).from(harnesses).where(eq(harnesses.id, snapshot.harnessId));
      if (!h || !(CLOUD_KINDS as readonly string[]).includes(h.kind))
        throw new EngineError("INVALID", message("plugins.notes.cloudOnly", { harness: h?.name ?? "" }));
    }
    const def = jobDef({ agent: snapshot, trigger: trigger ?? null, stem: stem ? firing.type : undefined, decides: "decides" in firing });
    const conversation = await conversationOf(tx, runId, def, cause, trigger?.access);
    // A private agent's Jobs are their person's own conversation; a Custom one's are read by who may open it, by their run limits.
    if (ownersAlone(agent) && !conversation.id) throw new EngineError("NOT_FOUND", message("agent.notFound"));
    // Its person's private agents are for their own conversation alone, as at each ask (`rightsProblem`).
    const consults = openAgent({ db: tx, ownerId: conversation.id === runId && ownerId ? ownerId : "" });
    snapshot.consults = stem ? [] : (await consultRights(tx, agentId, undefined, false, consults)).map((a) => ({ agentId: a.id }));
    if (chatSelection) await checkChatSelection(tx, agent.workspaceId, def, chatSelection, snapshot);
    const token = this.secrets ? issueJobToken(this.secrets, runId) : undefined;
    // The Job's own span, in the trigger's or the request's trace: all its later work hangs under it (`inJobTrace`).
    // Under its own id: a consulted Job is made inside its asking Job's work.
    const span = withJob(runId, () =>
      markSpan(traces, "engine.job", { "dispand.job.id": runId, "dispand.agent.id": agentId, "dispand.run.trigger": firing.type }),
    );
    await tx.insert(runs).values({
      id: runId,
      workspaceId: agent.workspaceId,
      ownerId,
      conversationId: conversation.id,
      source: "agent",
      ...(token ? { tokenHash: token.hash, tokenSealed: token.sealed } : {}),
      version: 0,
      agentId,
      triggerId: triggerId ?? null,
      // Kept once the trigger is deleted: its calls still count toward its budget.
      jobTriggerId: trigger?.id ?? null,
      jobTriggerName: trigger ? recordedName(trigger) : null,
      def,
      snapshot,
      cause,
      rootId,
      status: "running",
      // A Job keeps the check its trigger had when it started (`done-when.ts`).
      trigger: trigger?.doneWhen ? { ...firing, doneWhen: trigger.doneWhen } : firing,
      traceId: span?.traceId ?? null,
      spanId: span?.spanId ?? null,
    });
    counts.counter("dispand.runs.created").add(1, { "dispand.run.source": "agent", "dispand.run.trigger": firing.type });
    await recordJobEvent(
      tx,
      { id: runId, workspaceId: agent.workspaceId, ownerId, agentId, triggerId: triggerId ?? null, cause, status: "running", rootId },
      "created",
    );
    const creator = creatorOf(ownerId, agentId, cause, firing);
    // In the Job's trace, which is a new one when nothing was traced around its creation (a recovery).
    await inJobTrace(span ?? {}, () =>
      recordAudit(tx, {
        workspaceId: agent.workspaceId,
        ownerId,
        actor: creator,
        // A consult's row is its asking Job's; any other is filed under the Job's agent.
        ...(creator.type === "job" ? {} : { agentId }),
        jobId: runId,
        action: "job.created",
        resource: { type: "job", id: runId },
        details: {
          agentId,
          agentName: recordedAgentName(agent),
          ...(trigger ? { triggerId: trigger.id, triggerName: recordedName(trigger) } : {}),
          rootId,
          // A trial is a person's start, though its cause is its trigger's (`startOf`).
          causeKind: "trial" in firing && firing.trial ? "trial" : cause.kind,
          firing: firing.type,
          ...(cause.kind === "event" ? { eventId: cause.eventId } : {}),
          ...(firing.type === "connector" ? { grantId: firing.grantId } : {}),
        },
      }),
    );
    await limitStart(tx, runId, agentId, trigger ? trigger.id : null, { toolId: firing.type === "poll" ? firing.toolId : null, skills });
    await inheritAtStart(tx, runId, input);
    await input.carry?.(tx, runId);
    // A connector conversation has no step: no session ever starts for it.
    if (firing.type !== "connector")
      await tx.insert(stepRuns).values(
        nodesOf(def).map((n) => ({
          id: newId("step"),
          runId,
          nodeId: n.id,
          harnessId: n.agentId ? snapshot.harnessId : null,
          ...(chatSelection ? { chatSelection } : {}),
          shareVersion: conversation.shareVersion,
          status: "pending" as const,
        })),
      );
    const jobs = root.jobs + 1;
    const [counted] = await tx
      .update(roots)
      .set({ jobs, runId: root.runId ?? runId })
      .where(eq(roots.id, rootId))
      .returning();
    // A case run asks nobody anything, and makes no other Job: it is no chain to ask about.
    if (caseOf(firing) === undefined && root.state === "going" && !root.dontAsk && jobs - root.countedFrom >= (await checkpointOf(tx, agent.workspaceId))) {
      this.checkpoints.note(await pause(tx, counted!, runId));
    }
    return runId;
  }

  /**
   * Stops a run by hand: every step still open fails with `STOPPED` (a step that never started
   * too, so nothing of the run is left open), its pending questions expire, the run fails, and
   * its sessions are told to end. A stop that doesn't reach a runner is sent again when the
   * runner is back with the session (`reconcile`). `why`: `stopped-move`, the owner who moves its workspace stops it, which it says.
   */
  stopRun(runId: string, why: "stopped" | "stopped-move" = "stopped"): Promise<void> {
    return this.stopAll(async (tx, out) => {
      const run = await lockRun(tx, runId);
      if (!run) throw new EngineError("NOT_FOUND", message("workflows.runNotFound"));
      if (!ACTIVE_RUN.includes(run.status)) throw new EngineError("CLOSED", message("engine.runOver"));
      return this.stopIn(tx, runId, out, why);
    });
  }

  /**
   * Ends a connector conversation (`connector/conversations.ts`) as a stop does, the proposals and Approvals that wait in it
   * expired. One already over, or a run of another kind, is left as it is.
   */
  endConnectorConversation(runId: string): Promise<void> {
    return this.stopAll(async (tx, out) => {
      const run = await lockRun(tx, runId);
      if (!run || run.trigger.type !== "connector" || !ACTIVE_RUN.includes(run.status)) return [];
      return this.stopIn(tx, runId, out);
    });
  }

  /**
   * Stops, as a person's stop does, the conversations of people who may no longer open their
   * workspace (`leftConversation`), with the agents each consulted and the questions, proposals and
   * queued messages that wait there, and the runs of their Private workflows (`leftPrivateRun`). Membership is read here and
   * nothing is kept: someone back writes in their chat and it goes on. What a conversation set off outside it is the workspace's
   * and goes on.
   */
  async endLeft(): Promise<void> {
    const inLeft = leftConversation(this.db);
    const going = await this.db.selectDistinct({ id: runs.conversationId }).from(runs).where(and(activeRun, inLeft));
    const working = await this.db
      .selectDistinct({ id: runs.conversationId })
      .from(runs)
      .innerJoin(stepRuns, eq(stepRuns.runId, runs.id))
      .where(and(activeStep, inLeft));
    const asking = await this.db
      .selectDistinct({ id: runs.conversationId })
      .from(runs)
      .innerJoin(questions, eq(questions.runId, runs.id))
      .where(and(asksInRun, inLeft));
    for (const id of new Set([...going, ...working, ...asking].map((r) => r.id!)))
      await inRunScope(this.db, id, () => this.endConversation(id)).catch((err: unknown) => logError("engine.endLeft failed", err, { ref: id }));
    // A checkpoint such a conversation set off goes with it, asked of nobody else; in its own transaction, as a root is locked before any run.
    for (const { id } of await this.db.select({ id: roots.id }).from(roots).where(leftRoot(this.db)))
      await this.stopAll((tx, out) => this.checkpoints.withdraw(tx, id, out)).catch((err: unknown) => logError("engine.endLeft failed", err, { ref: id }));
    // Their Private workflows' runs too: nobody else may open them, and their private agents work for nobody now.
    const flows = await this.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(activeRun, leftPrivateRun(this.db)));
    for (const { id } of flows)
      await inRunScope(this.db, id, () =>
        this.stopAll(async (tx, out) => {
          // Read again under its lock: its person may be back.
          if (!(await lockRun(tx, id))) return [];
          const [still] = await tx
            .select({ id: runs.id })
            .from(runs)
            .where(and(eq(runs.id, id), activeRun, leftPrivateRun(tx)));
          return still ? this.stopIn(tx, id, out, "stopped-left") : [];
        }),
      ).catch((err: unknown) => logError("engine.endLeft failed", err, { ref: id }));
  }

  private endConversation(id: string): Promise<void> {
    return this.stopAll(async (tx, out) => {
      // First: a consult opens under its asker's lock, so nothing joins the conversation from here on.
      await lockRun(tx, id);
      // Read under that lock: its person may be back. Once they are gone, all its runs, those over too (none once another pass ended them).
      const all = (
        await tx
          .select({ id: runs.id })
          .from(runs)
          .where(and(eq(runs.conversationId, id), leftConversation(tx)))
      ).map((r) => r.id);
      if (!all.length) return [];
      const going = await lockRuns(tx, all);
      spanEvent("engine.conversation.left", { "dispand.run.id": id, "dispand.jobs.count": going.length });
      const ended: StepRow[] = [];
      // An asker before whom it consulted, as they were locked, or the consult would read as answered. Then those over: a branch of one may still be at work.
      for (const runId of new Set([...going, ...all])) ended.push(...(await this.stopIn(tx, runId, out, "stopped-left")));
      // What waits in a run that was over.
      await this.consults.expire(tx, inArray(questions.runId, all), out, "stopped-left");
      return ended;
    });
  }

  /** Runs the stop `work` makes in its transaction, then ends the sessions of the steps it returns. */
  private async stopAll(work: (tx: Tx, out: Out[]) => Promise<StepRow[]>): Promise<void> {
    const out: Out[] = [];
    const sessions = await this.db.transaction((tx) => work(tx, out));
    this.publish(out);
    this.endSessions(sessions);
    // Its queued messages can't go any more: they fail, saying so.
    for (const step of sessions) if (step.start?.interactive) await this.chats.drainQueue(step.id);
  }

  /**
   * Ends the sessions in no turn of each workspace that gets ready to move (`workspace/readying.ts`), with what they left running
   * in the background, which would go on in a held one. Each step stays as it is, its question pending, and goes on in a new session
   * that resumes its transcript once it is owed a turn. On every tick; a session in its turn is ended as that turn ends
   * (`turnOver`). One told before, or whose step is over, is told again while it is listed: its runner may have missed it.
   * One whose step succeeded may still be in its last turn, whose result gets it told: only past `READY_MS`, or `atOnce`. In
   * `only`, now, whether it gets ready or not. Never by the hold itself, which only waits for them.
   */
  async endAtRest(now: Date, only?: string, atOnce = false): Promise<void> {
    const here = (workspaceId: SQLWrapper) => (only ? sql`${workspaceId} = ${only}` : readying(workspaceId, now));
    const work = async () => {
      const spaces = await this.db
        .select({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
        .from(workspaces)
        .where(here(workspaces.id));
      for (const space of spaces)
        await inScope(space, () =>
          this.endAtRestIn(space.workspaceId, and(liveAtRest, here(runs.workspaceId)), atOnce ? null : new Date(now.getTime() - READY_MS)),
        );
    };
    await eachScope(this.db, (db) => readyingScopes(db, now, only), work);
  }

  /** `lastTurns`: a session whose step succeeded since then is left to its last turn; null, none is. */
  private async endAtRestIn(workspaceId: string, due: SQL | undefined, lastTurns: Date | null): Promise<void> {
    for (const s of await liveSessions(this.db, workspaceId))
      if ((!s.active || s.ending) && !(lastTurns && s.succeededAt && s.succeededAt > lastTurns)) this.stopSession(s.sessionId, s.runnerId);
    const listed = await this.db
      .select({ id: stepRuns.id, runId: stepRuns.runId })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(and(due, eq(runs.workspaceId, workspaceId)));
    for (const { id, runId } of listed)
      await inRunScope(this.db, runId, async () => {
        const out: Out[] = [];
        const ending = await this.runTx(runId, (tx) => this.endStepAtRest(tx, id, due, out));
        this.publish(out);
        if (ending) this.stopSession(ending.sessionId!, ending.runnerId!);
      }).catch((err: unknown) => void (heldRefusal(err) ?? logError("engine.endAtRest failed", err, { ref: id })));
  }

  /** In `tx`, its run locked: marks the step's session as ending, if `due` still finds it so. Its caller tells it to. */
  private async endStepAtRest(tx: Tx, stepId: string, due: SQL | undefined, out: Out[]): Promise<StepRow | undefined> {
    // A message or an event that came meanwhile wins: read again under the step's lock.
    await tx.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.id, stepId)).for("update");
    const [found] = await tx
      .select({ step: stepRuns })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(and(eq(stepRuns.id, stepId), due));
    if (!found) return undefined;
    const { step } = found;
    // Nothing goes to it from here on: what it is owed waits for its end, then starts the next one (`retired`).
    await tx
      .update(stepRuns)
      .set({ resumeAfterSession: { sessionId: step.sessionId!, ended: false } })
      .where(eq(stepRuns.id, stepId));
    if (step.start?.interactive) {
      const [said] = await tx
        .insert(messages)
        .values({
          ...{ id: newId("msg"), ownerId: await personOf(tx, step.runId), runId: step.runId, stepRunId: stepId, role: "tool", text: "", doneAt: new Date() },
          result: { kind: "event", event: "session-ended" },
        })
        .returning();
      out.push({ type: "message", message: messageView(said!) });
    }
    await recordStepPaused(tx, stepId, { reason: "move" });
    counts.counter("dispand.sessions.ended_to_move").add(1);
    spanEvent("engine.cli", { "dispand.cli.action": "end-at-rest", "dispand.step.id": stepId });
    return step;
  }

  /** Completes a quiet chat and retires its harness while the transcript is still resumable (`Chats.settleIdleChats`). */
  settleIdleChats(): Promise<void> {
    return this.chats.settleIdleChats();
  }

  /** Stops one helper of a Job, whose session goes on (`helpers.ts`). */
  stopHelper(input: { runId: string; helperId: string; userId: string }) {
    return stopHelper(this.db, this.adapter, input, (tx, runId) => refusedRun(tx, runId, this.refused));
  }

  /** Stops the reported turn, without ending its Job or treating a pending question as approved (`Chats.interruptChat`). */
  interruptChat(runId: string, turnId: string): Promise<{ outcome: InterruptOutcome }> {
    return this.chats.interruptChat(runId, turnId);
  }

  /** Fails every open step of the run, and the run, in `tx`; returns the steps, whose sessions end once it commits (`endSessions`). */
  private async stopIn(tx: Tx, runId: string, out: Out[], reason: StopReason = "stopped"): Promise<StepRow[]> {
    // Its caller locked it already, but a consult's, a root's or an agent's stop may not have its asker yet.
    const run = await lockRun(tx, runId);
    // A connector conversation's questions wait in the run itself, as it has no step: they expire with it.
    if (run?.trigger.type === "connector") await this.consults.expire(tx, eq(questions.runId, runId), out, reason);
    const open = await tx
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), inArray(stepRuns.status, OPEN_STEP)));
    // A decider that decided (`decide`) is cut as a stop's turn is, but its Job did its work: it ends well.
    const decided = reason === "decided";
    const error = decided ? null : reason === "stopped-move" ? STOPPED_BY_MOVE : STOPPED;
    const ended: StepRow[] = [];
    for (const step of open) {
      if (!decided) await this.fail(tx, step, error!, out, reason);
      else {
        const row = await endStep(tx, step, { status: "succeeded", outputs: step.outputs ?? {} }, out);
        if (row) await this.personal.consentsEnded(tx, row, out);
        if (row) ended.push(row);
      }
    }
    // Between two steps, as a check's Question waits (`check-tries.ts`), its questions expire as a failed step's would.
    await this.consults.expire(tx, and(eq(questions.runId, runId), eq(questions.apart, false))!, out, decided ? "stopped" : reason);
    await this.checks.stopped(tx, runId, out);
    // A run with no step open (between two steps) is closed here.
    await this.finishRun(tx, runId, decided ? "succeeded" : "failed", error, out, reason);
    // Last, once its run is over, as `fail` does: none of its steps is handed the slot.
    for (const row of ended) await release(tx, row, out, this.refused);
    return open;
  }

  /**
   * The sessions of steps just stopped are told to end. One the process doesn't reach (it stops
   * first) is ended by its runner's next reconcile: no step still going waits on it.
   */
  private endSessions(sessions: StepRow[]) {
    for (const step of sessions) {
      // A Tool step's call under way is cut: it must not act after the stop.
      this.tools.cut(step.id);
      if (ACTIVE_STEP.includes(step.status)) this.stopSessionsOf(step);
    }
  }

  /**
   * Whether the harness `harness` a step's session runs on, and its runner, serve its run now (`serveProblem`), read
   * at each use of the session: the one way a step is refused for it. Refused, the step fails and its session is told to
   * end, a turn under way included, so nothing more of it runs where it may no longer.
   */
  private async stillServed(step: StepRow, harness: { id: string; runnerId?: string } | null): Promise<boolean> {
    const unserved = await serveProblem(this.db, step.runId, harness);
    if (!unserved) return true;
    await this.failNow(step, unserved);
    this.stopSessionsOf(step);
    return false;
  }

  /**
   * Tells a step's session to end, and the one it was replacing if that one is still owed its end
   * (a held CLI turn drains in the step's own session: that one is told once).
   */
  private stopSessionsOf(step: StepRow) {
    if (!step.runnerId) return;
    if (step.sessionId) this.stopSession(step.sessionId, step.runnerId);
    const replaced = step.resumeAfterSession;
    if (replaced && !replaced.ended && replaced.sessionId !== step.sessionId) this.stopSession(replaced.sessionId, step.runnerId);
  }

  /** Tells the harness to end a session, without waiting for it. */
  private stopSession(sessionId: string, source: string) {
    // In the session's write turn: after a start of it under way, so it never goes before that start.
    this.keep(
      this.delivery
        .inTurn(sessionId, () => this.adapter.stop(sessionId, source))
        .then(() => undefined)
        .catch((err: unknown) => logError("session stop failed", err, { ref: sessionId })),
    );
  }

  /** Runs what is ready in the run (the trigger completes, first steps start). */
  async continueRun(runId: string): Promise<void> {
    await this.advance(runId);
  }

  setChatSelection(runId: string, choice: ChatSelection, actorId: string): Promise<void> {
    return this.chats.setChatSelection(runId, choice, actorId);
  }

  /**
   * The owner's next chat message to the run's chat session, queued while the chat is busy (`Chats.sendChat`); returns its id then.
   */
  sendChat(runId: string, text: string, skillId?: string, attachmentIds: string[] = [], continueChat = false): Promise<{ queuedId?: string }> {
    return this.replyChat(runId, { text, skillId, attachmentIds, continueChat });
  }

  /**
   * A person's words for a running or waiting Job that runs for them (`runs.addContext` checked so): kept on its agent step as
   * their message, then sent to its session once it may go (`Delivery`), which takes it at its next turn. Nothing else changes:
   * an Approval still waits for its answer, a checkpoint, a hold or a budget still holds the step, and an open wait still waits:
   * the session resumed once it ends carries the message.
   */
  async addContext(runId: string, userId: string, text: string): Promise<{ messageId: string }> {
    const out: Out[] = [];
    const kept = await this.runTx(runId, async (tx) => {
      const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
      if (run?.ownerId !== userId || !takesContext(run)) return null;
      const [step] = await tx
        .select({ id: stepRuns.id })
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP), inArray(stepRuns.status, OPEN_STEP)))
        .for("update");
      if (!step) return null;
      // Theirs its agent hasn't read yet, never what it has: the row lock above keeps two at once from passing it.
      if ((await unreadBytes(tx, runId, userId)) + unreadSize(text) > MAX_UNREAD_CONTEXT_BYTES) throw new EngineError("INVALID", message("engine.contextFull"));
      const [said] = await tx
        .insert(messages)
        .values({ id: newId("msg"), ownerId: userId, runId, stepRunId: step.id, role: "user", text })
        .returning();
      out.push({ type: "message", message: messageView(said!) });
      // Who added to the Job and which message, in its transaction: never its words, which stay with the Job.
      await recordAudit(tx, {
        workspaceId: run.workspaceId,
        ownerId: userId,
        actor: { type: "user", userId },
        agentId: run.agentId,
        jobId: runId,
        action: "job.contextAdded",
        resource: { type: "job", id: runId },
        details: { messageId: said!.id },
      });
      const [open] = await tx
        .select({ id: waits.id })
        .from(waits)
        .where(and(eq(waits.stepRunId, step.id), eq(waits.state, "waiting")));
      return { messageId: said!.id, stepId: step.id, waits: !!open };
    });
    if (!kept) throw new EngineError("CLOSED", message("engine.runOver"));
    this.publish(out);
    if (!kept.waits) this.ask(kept.stepId);
    return { messageId: kept.messageId };
  }

  /** `sendChat`, with the Approvals the message answers (`answers`), none of them approved. */
  replyChat(runId: string, input: ChatMessage): Promise<{ queuedId?: string }> {
    return this.chats.sendChat(runId, input);
  }

  /** Wakes the run's chat once a step of its setup is done, with no message from its person (`Chats.wakeChat`); true when it woke. */
  wakeChat(runId: string, event: SetupEvent, actorId: string): Promise<boolean> {
    // Done whether it wakes or not: their Inbox counts their setups.
    this.keep(this.tellPerson(runId));
    return this.chats.wakeChat(runId, event, actorId);
  }

  /** Wakes the run's chat if it owes its agent a turn for a setup step done meanwhile (`Chats.wakeOwed`). */
  wakeOwed(runId: string): Promise<void> {
    return this.chats.wakeOwed(runId);
  }

  /** `wakeOwed` for every chat that could take that turn now (`Chats.wakeAllOwed`). */
  wakeAllOwed(): Promise<void> {
    return this.chats.wakeAllOwed();
  }

  /** Sends a pending queued message now, into the turn running (`Chats.steerQueued`). */
  steerQueued(runId: string, queuedId: string): Promise<void> {
    return this.chats.steerQueued(runId, queuedId);
  }

  /** Changes a queued message's words while it is pending (`Chats.editQueued`). */
  editQueued(runId: string, queuedId: string, text: string): Promise<void> {
    return this.chats.editQueued(runId, queuedId, text);
  }

  /** Takes a queued message back, pending or failed (`Chats.removeQueued`). */
  removeQueued(runId: string, queuedId: string): Promise<void> {
    return this.chats.removeQueued(runId, queuedId);
  }

  /** A cloud session's next turn takes its place once an approval releases its slot (`Chats.claimCloudTurn`). */
  claimCloudTurn(sessionId: string): Promise<boolean> {
    return this.chats.claimCloudTurn(sessionId);
  }

  /**
   * A step handed a slot does what it waited to do (`pending_action`): its start goes as its run
   * advances; its waiting answers and messages go, or its lost session resumes. Cleared as it goes:
   * the rows it sends stay undelivered until they reach the session, and every reconcile of a
   * step holding a slot sends those again.
   */
  private async handOver(stepId: string) {
    const [step] = await this.db.select().from(stepRuns).where(eq(stepRuns.id, stepId));
    // Sent back to match its rule again (`slots.ts` `rematch`): its run starts it as any pending step.
    if (step && !step.working && !step.queuedAt && !step.matched && step.status === "pending" && !step.candidates) return this.advance(step.runId);
    if (!step?.working || !step.pendingAction) return;
    if (step.resumeAfterSession) return this.resumes.resume(step);
    // Refused, it stays handed: `pending_action` waits for the place's holder.
    if (this.gate && !(await this.admits("handOver", step))) return;
    // A pending action no writer makes (a bug, a migration) fails the step rather than run on a guess.
    if (!PendingAction.safeParse(step.pendingAction).success) return this.failNow(step, STATE_UNREADABLE);
    // Its root paused at a checkpoint meanwhile: the slot goes back, what it waited to do waits on.
    if (!(await rootGoing(this.db, step.runId, this.refused, step.id))) {
      return this.holdNow(stepId, step.pendingAction);
    }
    // What the slot was handed for is taken here (`pending_action`, cleared once), then decided in the session's
    // write turn: a start or a resume another path wrote meanwhile did it, and this one sends nothing.
    if (step.pendingAction.kind === "start") {
      // A session whose start was never written (its runner was away): it goes again.
      if (step.sessionId && !step.startDeliveredAt && ACTIVE_STEP.includes(step.status)) {
        const [claimed] = await this.db
          .update(stepRuns)
          .set({ pendingAction: null })
          .where(and(eq(stepRuns.id, stepId), isNotNull(stepRuns.pendingAction)))
          .returning();
        if (!claimed || (await this.starts.refusedForScope(claimed))) return;
        await this.starts.launch(claimed.harness!, claimed.start!, claimed, undefined, true);
        this.ask(claimed.id);
        return;
      }
      return this.advance(step.runId);
    }
    if (!step.sessionId) return;
    // A personal step whose grant ended with its turn has no worker to take what waits: it starts a fresh one.
    const resumes = step.pendingAction.kind === "resume" || (step.placement?.kind === "personal" && !(await stepGrant(this.db, step.id)));
    if (!resumes && step.runnerId !== CLOUD_SOURCE && (await this.nothingToDeliver(step.id))) return;
    // A cloud chat's held turn woken goes on in its session: decided there, against the sharing boundary (`claimWake`).
    const [claimed] =
      !resumes && step.runnerId === CLOUD_SOURCE && step.pendingAction.over
        ? await this.claimWake(stepId)
        : await this.db
            .update(stepRuns)
            .set({ pendingAction: null })
            .where(and(eq(stepRuns.id, stepId), isNotNull(stepRuns.pendingAction), inArray(stepRuns.status, ACTIVE_STEP)))
            .returning();
    if (!claimed?.sessionId) return;
    if (resumes) {
      const then = await this.delivery.inTurn(claimed.sessionId, () => this.resumes.resumeHere(claimed));
      await then?.();
    } else if (claimed.runnerId === CLOUD_SOURCE && step.pendingAction.over) {
      // A wake: its line is queued before the turn goes on, so the next model call reads it.
      await this.delivery.sender(claimed.id, async () => true);
      this.cloud?.resumeQueued?.(claimed.sessionId);
    } else {
      this.ask(claimed.id);
      if (claimed.runnerId === CLOUD_SOURCE) this.cloud?.resumeQueued?.(claimed.sessionId);
    }
  }

  /**
   * A cloud session's held turn taken to go on from its wait, under its run's lock, where the sharing boundary is checked as a
   * resume checks it (`SessionResumes.resumeHere`): a chat shared, or no longer, since its session began starts a fresh session
   * told the conversation (`followHarness`) instead, and nothing is claimed. Empty when it renewed or nothing waits.
   */
  private async claimWake(stepId: string): Promise<StepRow[]> {
    const out: Out[] = [];
    const [runId] = (await this.db.select({ runId: stepRuns.runId }).from(stepRuns).where(eq(stepRuns.id, stepId))).map((r) => r.runId);
    if (!runId) return [];
    const result = await this.db.transaction(async (tx) => {
      const run = await lockRun(tx, runId);
      const [now] = await tx.select().from(stepRuns).where(eq(stepRuns.id, stepId)).for("update");
      if (!run || !now?.working || !now.pendingAction || !ACTIVE_STEP.includes(now.status)) return { claimed: [] };
      // shortcut: a chat that can't follow (no secrets to replace its token) goes on as before; only a test engine has none.
      if (now.start?.interactive && now.sessionId && now.shareVersion !== run.shareVersion) {
        const fresh = await followHarness(tx, now, out, { refused: this.refused, secrets: this.secrets, renew: true });
        if (fresh) return { claimed: [], left: now.sessionId };
      }
      return { claimed: await tx.update(stepRuns).set({ pendingAction: null }).where(eq(stepRuns.id, stepId)).returning() };
    });
    this.publish(out);
    if (result.left) {
      // Its held turn is still under way: it ends, and the fresh session starts.
      this.stopSession(result.left, CLOUD_SOURCE);
      await this.advance(runId);
    }
    return result.claimed;
  }

  /**
   * A runner session's slot handed to deliver what a turn already answered (it went meanwhile, and its turn ran
   * without one): nothing will use it, so it goes back with its hand-over, rather than held by an idle chat no turn
   * releases. Evidence the turn ran: the chat went idle (`idle_since`) after every input and answer it was owed was
   * received. Input still owed, or received after that (its turn not run yet), keeps it. Decided in one transaction
   * under the step's row lock, which a new message takes too (`Chats.chatInput`).
   */
  private async nothingToDeliver(stepId: string): Promise<boolean> {
    const out: Out[] = [];
    const released = await this.db.transaction(async (tx) => {
      const [now] = await tx.select().from(stepRuns).where(eq(stepRuns.id, stepId)).for("update");
      if (!now?.working || now.pendingAction?.kind !== "deliver" || now.turnStatus !== "idle" || !now.idleSince || !now.sessionId) return false;
      if ((await undeliveredMessages(tx, stepId)).length || (await this.delivery.undeliveredAnswers(now.sessionId, tx)).length) return false;
      // Received as it went idle counts as after: only a receipt strictly before shows that turn answered it.
      const after = gte(messages.deliveredAt, now.idleSince);
      const [message] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.stepRunId, stepId), eq(messages.role, "user"), after))
        .limit(1);
      const [answer] = await tx
        .select({ id: questions.id })
        .from(questions)
        .where(and(eq(questions.sessionId, now.sessionId), gte(questions.deliveredAt, now.idleSince)))
        .limit(1);
      if (message || answer) return false;
      await release(tx, now, out, this.refused);
      const [left] = await tx.select().from(stepRuns).where(eq(stepRuns.id, stepId));
      if (left) out.push({ type: "step", step: stepView(left) });
      return true;
    });
    this.publish(out);
    return released;
  }

  /** An escalation checked at use: its addressee now, or null once it no longer waits (`QuestionFlow.checkEscalation`). */
  checkEscalation(questionId: string, actor: AuditActor): Promise<string | null> {
    return this.questions.checkEscalation(questionId, actor);
  }

  /** A person passes a waiting item to a colleague, or a manager takes it over (`QuestionFlow.reassign`). */
  reassign(questionId: string, move: Parameters<QuestionFlow["reassign"]>[1]): Promise<void> {
    return this.questions.reassign(questionId, move);
  }

  /** The deadline sweep: every routed question whose hop lapsed by `now` moves on (`QuestionFlow.sweepEscalations`). */
  sweepEscalations(now: Date): Promise<number> {
    return this.questions.sweepEscalations(now);
  }

  /** Records the owner's answer (once) and sends it to the session (`QuestionFlow.answer`). */
  answer(questionId: string, answer: Answer, by?: AnsweredBy, atUse?: AnswerCheck, batch?: string): Promise<void> {
    return this.questions.answer(questionId, answer, by, atUse, batch);
  }

  /** A Job of the consulted agent answers an item of its own inbox (`Consulting.answerFromInbox`). */
  answerFromInbox(runId: string, questionId: string, text: string): Promise<boolean> {
    return this.consults.answerFromInbox(runId, questionId, text);
  }

  /**
   * The deciding Job `runId` decides its check (`decide_check`, `Consulting.decide`): a Job sent back goes on once committed.
   */
  async decideCheck(runId: string, input: DecideCheck): Promise<{ ok: true } | { ok: false; error: string }> {
    const decided = await this.consults.decide(runId, input);
    if (decided.ok && decided.advance) await this.advance(decided.advance);
    return decided.ok ? { ok: true } : decided;
  }

  /**
   * These triggers' deciders were cleared or changed (`triggers/procedures.ts`), in `tx`: the decisions still open for their Jobs
   * end, and their Questions are their people's alone. What it returns goes once `tx` commits (`settled`).
   */
  async takeBackDecisions(tx: Tx, triggerIds: string[]): Promise<Out[]> {
    const out: Out[] = [];
    if (!triggerIds.length) return out;
    const jobs = tx.select({ id: runs.id }).from(runs).where(inArray(runs.triggerId, triggerIds));
    await this.consults.endDecisions(tx, inArray(questions.runId, jobs), "takenBack", out);
    return out;
  }

  /** A right was taken back from these agents: the consults they no longer allow end now, in `tx` (`Consulting.endConsults`). */
  endConsults(tx: Tx, workspaceId: string, agentIds: string[]): Promise<Out[]> {
    return this.consults.endConsults(tx, workspaceId, agentIds);
  }

  /**
   * Deletes these agents of the owner in `tx`, and keeps their Jobs. The agents, then their
   * triggers, are locked (the order the scheduler and a Job's creation take them in), so a Job or a
   * trigger being created is seen here or then finds no agent. Each of their Jobs still going stops as a person's
   * stop does; every Job of theirs keeps the agent's name as it is now (`runs.agent_name`) as its
   * link is cleared, and never runs again. Their triggers and entries (skills, tools, consults)
   * go with them, and each consult in flight that loses its entry ends with the reason
   * (`endConsults`). So does their memory, people's private entries with them too: each deletion's Audit
   * row, by `by`, says how many of each, never whose. What it returns goes once `tx` commits (`settled`).
   */
  async deleteAgents(tx: Tx, by: ReturnType<typeof calledBy>, agentIds: string[], alsoTriggers: string[] = []): Promise<Out[]> {
    if (agentIds.length === 0) return [];
    const { workspaceId } = by;
    // First, as for any change of an agent's consults: a consult opened meanwhile is either seen by `endConsults` or sees this change.
    await lockConsults(tx, workspaceId);
    // The agents, then their triggers and `alsoTriggers` (another agent's, deleted in the same transaction:
    // `deleteTriggers`) in one sorted pass, then every run of both in one sorted pass, then their fires, which the
    // deletions cascade over (`lockAgents`): a stop or a decline locking some of them waits instead of deadlocking.
    // Held, the agents take no new trigger or Job meanwhile: their inserts wait for this deletion.
    const ids = (await lockAgents(tx, and(eq(agents.workspaceId, workspaceId), inArray(agents.id, agentIds)))).map((a) => a.id);
    if (ids.length === 0) return [];
    const also = alsoTriggers.length ? alsoTriggers : undefined;
    const locked = await lockTriggers(tx, or(inArray(triggers.agentId, ids), also && inArray(triggers.id, also)));
    await lockSignInAgents(tx, inArray(toolSignInAgents.agentId, ids));
    // Of those it locked, the agents' own (the others are `alsoTriggers`).
    const theirTriggers = locked.length
      ? await tx
          .select({ id: triggers.id })
          .from(triggers)
          .where(
            and(
              inArray(
                triggers.id,
                locked.map((t) => t.id),
              ),
              inArray(triggers.agentId, ids),
            ),
          )
      : [];
    const deleted = await tx.select({ id: agents.id, name: recordedAgentNameSql, access: agents.access }).from(agents).where(inArray(agents.id, ids));
    const out: Out[] = [];
    const active = (
      await tx
        .select({ id: runs.id })
        .from(runs)
        .where(and(inArray(runs.agentId, ids), inArray(runs.status, ACTIVE_RUN)))
    ).map((r) => r.id);
    // The runs of their pending consults too (the askers of consults to them, and the Jobs consulted for theirs), which
    // `endConsults` locks once they are gone: in the same sorted pass, before the fires. The consult lock keeps them as read.
    const theirs = tx.select({ id: runs.id }).from(runs).where(inArray(runs.agentId, ids));
    const consults = await tx
      .select({ asker: questions.runId, consulted: questions.consultRunId })
      .from(questions)
      .where(
        and(
          eq(questions.kind, "consult"),
          eq(questions.status, "pending"),
          or(inArray(questions.runId, theirs), inArray(sql`${questions.payload}->>'agentId'`, ids)),
        ),
      );
    const consultRuns = consults.flatMap((c) => [c.asker, c.consulted].filter((id): id is string => !!id));
    const going = (await lockRuns(tx, [...active, ...consultRuns], or(inArray(runs.agentId, ids), also && inArray(runs.triggerId, also)))).filter((id) =>
      active.includes(id),
    );
    if (locked.length) {
      const lockedIds = locked.map((t) => t.id);
      await lockFires(tx, { items: inArray(pollItems.triggerId, lockedIds), fires: inArray(eventFires.triggerId, lockedIds) }, "update");
    }
    // Once their runs are held, before their link is cleared: whoever reads one of their Jobs still needs access to each restricted one.
    await limitJobsOf(tx, { agent: ids, trigger: theirTriggers.map((t) => t.id) });
    for (const id of going) out.push({ type: "end", steps: await this.stopIn(tx, id, out) });
    for (const a of deleted) await tx.update(runs).set({ agentName: a.name }).where(eq(runs.agentId, a.id));
    // Their Jobs stay, their link cleared (`runs.agent_id` sets null). Their budgets go: theirs with
    // them (a key), their triggers' here (no key: a deleted trigger's own outlives it), and their spend stays.
    if (theirTriggers.length > 0)
      await tx.delete(spendingLimits).where(
        and(
          eq(spendingLimits.scope, "trigger"),
          inArray(
            spendingLimits.triggerId,
            theirTriggers.map((t) => t.id),
          ),
        ),
      );
    const kept = await tx
      .select({ agentId: memories.agentId, scope: memories.scope, n: count() })
      .from(memories)
      .where(inArray(memories.agentId, ids))
      .groupBy(memories.agentId, memories.scope);
    const erased = (agentId: string, scope: "agent" | "person") => kept.find((m) => m.agentId === agentId && m.scope === scope)?.n ?? 0;
    for (const { id, name: agentName, access } of deleted)
      await recordAudit(tx, {
        ...by,
        action: "agent.deleted",
        resource: { type: "agent", id },
        details: { agentName, access, memories: erased(id, "agent"), privateMemories: erased(id, "person") },
      });
    // Before their entries go with them: a tool's change of address ends what was asked, then writes those.
    await endAskedApart(tx, { agents: ids });
    await tx.delete(agents).where(inArray(agents.id, ids));
    // Their lists go with them, and their triggers': nothing else holds a grant to their ids, and a team they name may be deleted then.
    await tx.delete(accessGrants).where(
      and(
        eq(accessGrants.workspaceId, workspaceId),
        or(
          and(eq(accessGrants.itemType, "agent"), inArray(accessGrants.itemId, ids)),
          and(
            eq(accessGrants.itemType, "trigger"),
            inArray(
              accessGrants.itemId,
              theirTriggers.map((t) => t.id),
            ),
          ),
        ),
      ),
    );
    out.push(...(await this.consults.endConsults(tx, workspaceId, ids)));
    spanEvent("engine.agents.deleted", { "dispand.agents.count": ids.length, "dispand.jobs.count": going.length });
    return out;
  }

  /** `check_now`: its agent runs its trigger's check while it works (`RunnerChecks.checkNow`). */
  checkNow(runId: string) {
    return this.checks.checkNow(runId);
  }

  /** Tells the run's streams that a call of it whose outcome is unknown was recorded or settled (`tool_effects`). */
  effectsChanged(runId: string): void {
    this.events.publish(runId, { type: "effects", runId });
  }

  /** Tells the streams of `workspaceId` and the push sender that its questions changed. */
  questionChanged(workspaceId: string): void {
    this.questionChanges.publish(workspaceId, true);
    this.questionChanges.publish(ANY_WORKSPACE, true);
  }

  /**
   * Tells `userId`'s streams of `workspaceId`, and theirs only, that what needs them changed with no
   * question changing (a run of theirs failed, or its failure was acknowledged, or a setup of theirs changed): another member
   * learns nothing of it (`jobs/failures.ts`). The push sender, which only ever hears that something changed, flushes: a failure is pushed.
   */
  attentionChanged(workspaceId: string, userId: string): void {
    this.questionChanges.publish(attentionKey(workspaceId, userId), true);
    this.pushChanged();
  }

  /** Wakes the push sender alone (`push/sender.ts`): it only ever hears that something may be sent, never what nor to whom. */
  pushChanged(): void {
    this.questionChanges.publish(ANY_WORKSPACE, true);
  }

  /**
   * Stops in `tx`, as a person's stop does (`stopRun`), those of these runs still going that `still`
   * keeps once they are locked: a person stopping what a reached budget holds (`spending/waits.ts`),
   * checked again under the locks. Returns the runs stopped, and what goes once `tx` commits (`settled`).
   */
  async stopRuns(tx: Tx, runIds: string[], still: (locked: string[]) => Promise<string[]>): Promise<{ stopped: string[]; out: Out[] }> {
    const out: Out[] = [];
    const locked = await lockRuns(tx, runIds);
    const stopped = locked.length ? await still(locked) : [];
    for (const id of stopped) out.push({ type: "end", steps: await this.stopIn(tx, id, out) });
    return { stopped, out };
  }

  /** Sends on what a transaction that ended consults or Jobs left to do (`endConsults`, `deleteAgents`), once it committed. */
  settled(out: Out[]): void {
    this.publish(out);
    // The queued messages of a chat that ended can't go any more: they fail, saying so.
    const chats = out.flatMap((e) => (e.type === "end" ? e.steps.filter((step) => step.start?.interactive) : []));
    for (const { id, runId } of chats) this.keep(inRunScope(this.db, runId, () => this.chats.drainQueue(id)));
  }

  /**
   * A root went on after its checkpoint: what its Jobs held while it was paused goes now, in the
   * order the slots allow. Each held step takes a slot (or queues) for what it waits to do (its
   * start, its answers and messages, its resume); steps not started yet start as their runs advance.
   */
  private async goOn(rootId: string) {
    const going = await this.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.rootId, rootId), inArray(runs.status, ACTIVE_RUN)));
    await this.consults.openWaitingConsults(going.map((r) => r.id));
    for (const { id } of going) {
      const steps = await this.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, id), inArray(stepRuns.status, ACTIVE_STEP), isNotNull(stepRuns.sessionId)));
      for (const step of steps) await this.wake(step);
      await this.advance(id);
    }
  }

  /** A held step takes a slot for what it waits to do, and does it once it holds one (`handOver`). */
  private async wake(woken: StepRow) {
    // A CLI session held at a limit, not ended yet (`holdCli`): it stays as it is while a limit holds it; let go, it is told to end.
    const step = endingHeld(woken) && heldAtLimit(woken) ? await this.letGoCli(woken) : woken;
    if (!step) return;
    if (step.resumeAfterSession) return this.resumes.resume(step);
    if (this.gate && !(await this.admits("wake", step))) return;
    const undelivered = async () =>
      (await this.delivery.undeliveredAnswers(step.sessionId!)).length > 0 || (await undeliveredMessages(this.db, step.id)).length > 0;
    // A start held already keeps its mark: a limit that still holds it is not told again.
    const action: PendingAction | null = !step.startDeliveredAt
      ? step.pendingAction?.kind === "start"
        ? step.pendingAction
        : { kind: "start" }
      : (step.pendingAction ?? (step.status === "running" && (await undelivered()) ? { kind: "deliver" } : null));
    // An answer waits until no question of the step is pending; a resume carries what the session missed.
    if (!action || (action.kind === "deliver" && step.status !== "running")) return;
    // A personal chat whose last worker left owed the input it was started for takes no slot for another (`workerSpent`).
    if (action.kind === "deliver" && (await this.workerSpent(step))) {
      // Nor waits for a limit: its mark goes, or every release would find it again.
      if (action.paused !== "planLimit") return;
      // Only the mark it read: a message sent meanwhile keeps its own.
      const [idle] = await this.db
        .update(stepRuns)
        .set({ pendingAction: null })
        .where(and(eq(stepRuns.id, step.id), sql`${stepRuns.pendingAction}->>'paused' = 'planLimit'`))
        .returning();
      if (idle) this.publish([{ type: "step", step: stepView(idle) }]);
      return;
    }
    // Held at a limit that still holds it: it stays held, whoever woke it.
    const limited = action.paused === "budget" || action.paused === "jobLimit" || action.paused === "planLimit";
    if (limited && (await budgetHolds(this.db, step.id))) return;
    const out: Out[] = [];
    const got = await this.db.transaction(async (tx) => {
      const got =
        action.kind === "deliver"
          ? await this.chats.takeChatSlot(tx, step, out)
          : step.harnessId
            ? await take(tx, { id: step.id, harnessId: step.harnessId }, "resume", this.refused, action)
            : "working";
      if (got === "working")
        await tx
          .update(stepRuns)
          .set({ pendingAction: action })
          .where(and(eq(stepRuns.id, step.id), inArray(stepRuns.status, ACTIVE_STEP)));
      else if (action.kind !== "deliver") await pushStep(tx, step.id, out);
      // Going on, with its slot or in the queue: no limit, nor its subscription's sign-in, holds it any more.
      if (limited || action.paused === "signin") {
        const [going] = await tx.update(stepRuns).set({ pendingAction: noHold }).where(eq(stepRuns.id, step.id)).returning();
        if (going) out.push({ type: "step", step: stepView(going) });
      }
      return got;
    });
    this.publish(out);
    if (got === "working") await this.handOver(step.id);
  }

  /** Before a cloud session's model call: its worst case reserved, or its step held (`BudgetHolds.reserveCall`). */
  async reserveCall(sessionId: string, call: HeldCall, connection: string): Promise<Gate> {
    // Its step waits (`waitFor`): its turn lets go before its next call, and goes on once the wait settles (`settleWait`).
    if (await this.waiting(sessionId)) return { kind: "paused" };
    return this.budgets.reserveCall(sessionId, call, connection);
  }

  /** Whether the step of the session `sessionId` has an open wait (`waitOpen`): its cloud loop runs no more calls. */
  async waiting(sessionId: string): Promise<boolean> {
    const [step] = await this.db.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
    return !!step && (await waitOpen(this.db, step.id));
  }

  /** What budgets held goes on once none holds it (`BudgetHolds.releaseBudgets`). */
  async releaseBudgets(workspaceId?: string, why?: ResumedWhy): Promise<number> {
    const resumed = await this.budgets.releaseBudgets(workspaceId, why);
    // A rule step waiting on harnesses some of whose connections a budget held.
    await this.wakeWaiting(workspaceId ? { workspaceId } : {});
    return resumed;
  }

  /**
   * The Job `runId`'s agent waits for `condition` (`jobs_wait`): in one transaction, its step's earlier open wait is
   * cancelled and the new one made, its place given back, and its step and run wait, holding nothing. A runner session is
   * told to end once this commits, its transcript kept for the resume (`resumeAfterSession`); a cloud one lets go before its
   * next call (`reserveCall`). "met": the condition holds already, and nothing waits; "full": the workspace has
   * `MAX_OPEN_WAITS` open; "none": no step of the Job may wait (over, or with no session). A chat waits too: its person's next
   * message ends the wait (`endChatWait`).
   */
  waitFor(runId: string, condition: Condition): Promise<Waited> {
    return traces.startActiveSpan("engine.wait", { attributes: { "dispand.job.id": runId, "dispand.wait.kind": condition.kind } }, async (span) => {
      try {
        const out: Out[] = [];
        const made = await this.runTx(
          runId,
          async (tx): Promise<"none" | "met" | "full" | { id: string; step?: typeof stepRuns.$inferSelect; text?: string }> => {
            const [run] = await tx.select({ workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, runId));
            const [step] = await tx
              .select()
              .from(stepRuns)
              .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId), inArray(stepRuns.status, ACTIVE_STEP)))
              .for("update");
            if (!run || !step?.sessionId) return "none" as const;
            const now = new Date();
            // An event's floor before its first check; a row's first check reads it with none, the version it read its floor after.
            const floor = await floorNow(tx, condition);
            const checked = condition.kind === "event" ? { ...condition, ...floor } : condition;
            const found = await verdict(tx, checked, now, runId);
            if (!found.why) {
              // Only a wait naming an earlier one (`since`) can be: kept, met, so the next can name it and never count that change again.
              if (condition.kind === "event") {
                const id = newId("wait");
                await tx.insert(waits).values({
                  id,
                  stepRunId: step.id,
                  runId,
                  workspaceId: run.workspaceId,
                  ...checked,
                  state: "met",
                  metBy: found.by,
                  checkedAt: now,
                  settledAt: now,
                });
                await recordWait(tx, { id, kind: condition.kind, runId, filters: condition.filters }, "job.waitMet", {
                  type: "job",
                  runId,
                });
                // Told what met it as this reading found it, under the access it was checked with.
                return {
                  id,
                  text: await waitOverText(tx, { ...checked, id, metBy: found.by, found: found.found }, "met", runId, "[Dispand] Already happened."),
                };
              }
              return "met" as const;
            }
            const cloud = step.runnerId === CLOUD_SOURCE;
            // The CLI session cut here: what it hands back after is ignored (`cutByWait`); a cloud session goes on, uncut.
            const id = await openWait(
              tx,
              { stepRunId: step.id, runId, workspaceId: run.workspaceId, ...condition, ...floor, sessionId: cloud ? null : step.sessionId },
              { type: "job", runId },
              now,
            );
            if (!id) return "full" as const;
            await release(tx, step, out, this.refused);
            await tx
              .update(stepRuns)
              .set({
                // A cloud session's turn goes on where it let go, told by its delivery; a runner session's resumes its transcript.
                pendingAction: {
                  kind: cloud ? "deliver" : "resume",
                  wait: {
                    id,
                    ...(condition.runIds ? { jobs: condition.runIds.length } : {}),
                    ...(condition.kind === "event" || condition.kind === "row" ? { kind: condition.kind } : {}),
                    ...(condition.kind === "pull_request" && condition.pullRequest && condition.until
                      ? { kind: condition.kind, pullRequest: condition.pullRequest, on: condition.until }
                      : {}),
                    until: condition.dueAt.toISOString(),
                    made: now.toISOString(),
                  },
                },
                ...(cloud ? {} : { resumeAfterSession: { sessionId: step.sessionId, ended: false } }),
              })
              .where(eq(stepRuns.id, step.id));
            await this.syncWaiting(tx, step.id, runId, out);
            return { step, id };
          },
        );
        const outcome: Waited["outcome"] = typeof made === "object" ? (made.step ? "waiting" : "met") : (made ?? "none");
        span.setAttribute("dispand.wait.outcome", outcome);
        this.publish(out);
        const step = typeof made === "object" ? made.step : undefined;
        if (step?.runnerId && step.runnerId !== CLOUD_SOURCE) this.stopSession(step.sessionId!, step.runnerId);
        if (outcome === "waiting") await openGauge(this.db);
        return typeof made === "object" ? { outcome, id: made.id, ...(made.text ? { text: made.text } : {}) } : { outcome };
      } catch (err) {
        recordError(span, errorKind(err));
        throw err;
      } finally {
        span.end();
      }
    });
  }

  /**
   * Settles the wait `waitId` of the run `runId` if it is met, or past its deadline, now, or at once when a person ends it (`by`):
   * under its run's lock and its own, only while it is still `waiting` (the step's one, `waits_open_step_idx`): a replaced wait
   * is `cancelled`, so a stale or second settle changes nothing. True when this settled it.
   */
  private async settleWait(waitId: string, runId: string, now: Date, by?: EndedBy): Promise<boolean> {
    const out: Out[] = [];
    const settled = await this.runTx(runId, async (tx) => {
      // A person's end waits for a tick holding it, rather than telling them it just ended when it may not have.
      const [wait] = await tx
        .select()
        .from(waits)
        .where(and(eq(waits.id, waitId), eq(waits.runId, runId)))
        .for("update", by ? undefined : { skipLocked: true });
      if (wait?.state !== "waiting") return null;
      const [step] = await tx.select().from(stepRuns).where(eq(stepRuns.id, wait.stepRunId)).for("update");
      return step ? this.settleHere(tx, wait, step, now, out, by) : null;
    });
    this.publish(out);
    if (settled?.got === "working") await this.handOver(settled.stepId);
    else if (settled?.got === "advance") await this.advance(runId);
    return !!settled;
  }

  /**
   * `settleWait` with the wait and its step locked: its agent is told (`waitOverText`, or `waitEndedText` when a person ended it),
   * and its step takes a place to go on, or queues as a resume, whatever its `pending_action` held then. Null: not settled yet.
   */
  private async settleHere(tx: Tx, wait: typeof waits.$inferSelect, step: StepRow, now: Date, out: Out[], by?: EndedBy) {
    const runId = wait.runId;
    let state: "met" | "timedOut" | "unmet" | "ended" = "ended";
    let metBy: string | null = null;
    let found: Found | undefined;
    let gone = false;
    if (!by) {
      // Nothing settles a wait by itself while its workspace gets ready to move (`dueWaits`): a linked Job's end, nor a tick's pick from before.
      const [moving] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(and(eq(workspaces.id, wait.workspaceId), readying(workspaces.id, now)));
      if (moving) return null;
      const { why, by: met, found: what } = await verdict(tx, wait, now, runId);
      if (why === "notYet" && wait.dueAt > now) {
        await tx.update(waits).set({ checkedAt: now }).where(eq(waits.id, wait.id));
        return null;
      }
      // A linked Job or a source it may no longer read can't meet it, whenever it ends: told as hidden and missing ones are, and as
      // a source gone. A watched row deleted meets it, told so.
      state = why === null || why === "gone" ? "met" : why === "notYet" ? "timedOut" : "unmet";
      metBy = met;
      found = what;
      gone = why === "gone";
    }
    await tx.update(waits).set({ state, metBy, checkedAt: now, settledAt: now }).where(eq(waits.id, wait.id));
    const kind = state === "met" ? "job.waitMet" : state === "unmet" ? "job.waitUnmet" : state === "ended" ? "job.waitEnded" : "job.waitTimedOut";
    await recordWait(tx, wait, kind, by ? { type: "user", userId: by.userId } : { type: "scheduler" });
    settledCount(wait, state);
    spanEvent("engine.wait", { "dispand.wait.id": wait.id, "dispand.wait.kind": wait.kind, "dispand.wait.outcome": state });
    // A workflow's wait step completes, its outputs taking Then or Else, and its run goes on (`advance`, once this commits).
    if (await waitStepOf(tx, runId, step.id)) {
      const outcome: StepOutcome = gone ? "deleted" : state;
      await this.complete(tx, step, await stepOutputs(tx, wait, outcome, found), out);
      return { stepId: step.id, got: "advance" as const };
    }
    await writeWaitOver(tx, step, state === "ended" ? waitEndedText(wait, by!.why) : await waitOverText(tx, { ...wait, metBy, found }, state, runId), out);
    await this.syncWaiting(tx, step.id, runId, out);
    const action: PendingAction = { kind: step.runnerId === CLOUD_SOURCE ? "deliver" : "resume", over: state === "timedOut" ? "timedOut" : true };
    const got = step.harnessId ? await take(tx, { id: step.id, harnessId: step.harnessId }, "resume", this.refused, action) : "working";
    if (got === "working") {
      // Its page drops the wait's line now, not once the resume writes.
      const [row] = await tx.update(stepRuns).set({ pendingAction: action }).where(eq(stepRuns.id, step.id)).returning();
      out.push({ type: "step", step: stepView(row!) });
    } else await pushStep(tx, step.id, out);
    return { stepId: step.id, got };
  }

  /**
   * A person ends the wait `waitId` of the run `runId` now (Go on now; `runs.goOn` checked they may stop the Job): its agent is
   * told a person had it go on. False when it settled or was replaced meanwhile: nothing changed.
   */
  endWait(waitId: string, runId: string, userId: string): Promise<boolean> {
    return this.settleWait(waitId, runId, new Date(), { userId, why: "goOn" });
  }

  /**
   * In a chat's message transaction, its run and step locked: the person's message ends the chat's open wait, if it has one, and
   * the step takes a place to go on (`settleHere`). The chat's own path then sends the message; `handOver` once it committed.
   */
  private async endChatWait(tx: Tx, chat: StepRow, userId: string, out: Out[]): Promise<{ stepId: string; got: "working" | "queued" } | null> {
    const [wait] = await tx
      .select()
      .from(waits)
      .where(and(eq(waits.stepRunId, chat.id), eq(waits.state, "waiting")))
      .for("update");
    const settled = wait ? await this.settleHere(tx, wait, chat, new Date(), out, { userId, why: "message" }) : null;
    // A chat is no workflow's wait step: its settle hands it a place.
    return settled?.got === "advance" ? null : settled;
  }

  /**
   * A person moves the deadline of the wait `waitId` of the run `runId` (`runs.changeDeadline` checked they may stop the Job): to
   * after now and at most `MAX_WAIT_DAYS` after the wait was made. The tick reads `due_at`, so it settles then. "gone": it settled
   * or was replaced meanwhile; "invalid": out of those limits.
   */
  moveDeadline(waitId: string, runId: string, dueAt: Date, userId: string): Promise<"moved" | "gone" | "invalid"> {
    return inSpan(traces, "engine.wait.deadline", { "dispand.job.id": runId }, errorKind, async (span) => {
      const out: Out[] = [];
      const moved = await this.runTx(runId, async (tx) => {
        const [wait] = await tx
          .select()
          .from(waits)
          .where(and(eq(waits.id, waitId), eq(waits.runId, runId)))
          .for("update");
        if (wait?.state !== "waiting") return "gone" as const;
        if (dueAt.getTime() <= Date.now() || dueAt.getTime() > wait.createdAt.getTime() + MAX_WAIT_DAYS * DAY_MS) return "invalid" as const;
        await tx.update(waits).set({ dueAt }).where(eq(waits.id, wait.id));
        // The Job page's line, while it still shows this wait.
        const [step] = await tx
          .update(stepRuns)
          .set({ pendingAction: sql`jsonb_set(${stepRuns.pendingAction}, '{wait,until}', to_jsonb(${dueAt.toISOString()}::text))` })
          .where(and(eq(stepRuns.id, wait.stepRunId), sql`${stepRuns.pendingAction}->'wait'->>'id' = ${wait.id}`))
          .returning();
        if (step) out.push({ type: "step", step: stepView(step) });
        await recordWait(tx, wait, "job.waitDeadline", { type: "user", userId });
        return "moved" as const;
      });
      span.setAttribute("dispand.result", moved ?? "gone");
      this.publish(out);
      return moved ?? "gone";
    });
  }

  /** The scheduler's tick: every wait whose time or deadline came, or one of whose linked Jobs ended, is settled if it may be. */
  async settleWaits(now: Date): Promise<void> {
    for (const { id, runId } of await dueWaits(this.db, now))
      await inRunScope(this.db, runId, () => this.settleWait(id, runId, now)).catch((err: unknown) => logError("wait settle failed", err, { ref: id }));
    await openGauge(this.db);
  }

  /**
   * The scheduler's tick: the open pull request waits whose next look is due (`git/pull-wait.ts`), claimed by moving it on (sooner at
   * first, then every 10 minutes), so another server or the next tick doesn't look at them too; a held workspace's, or one getting
   * ready to move, wait as `dueWaits` leaves them. GitHub is read outside any transaction, a few at once, with the grant of the
   * repository the Job opened, else anonymously, read again before each request (`pullToken`); what it saw is written on the wait, which settles from it.
   * Kept in the background, never holding the tick, one round at a time in this process: one under way is what a call returns.
   */
  lookPullRequests(now: Date): Promise<void> {
    if (this.looking) return this.looking;
    const work = this.lookDue(now).finally(() => (this.looking = null));
    this.looking = work;
    this.keep(work);
    return work;
  }

  /**
   * A pull request look's round (`lookPullRequests`): the due waits' ids read under SYSTEM, then each claimed in its run's scope by
   * moving its next look on, only while it is due, so another server's round finds it claimed.
   */
  private async lookDue(now: Date): Promise<void> {
    const due = await inScope(SYSTEM, () =>
      this.db
        .select({ id: waits.id, runId: waits.runId })
        .from(waits)
        .where(
          and(
            eq(waits.kind, "pull_request"),
            eq(waits.state, "waiting"),
            lte(waits.lookAt, now),
            notHeld(waits.workspaceId),
            sql`not ${readying(waits.workspaceId, now)}`,
          ),
        )
        .orderBy(waits.lookAt)
        .limit(PULL_LOOKS),
    );
    const claim = (w: { id: string; runId: string }) =>
      inRunScope(this.db, w.runId, async () => {
        const [claimed] = await this.db
          .update(waits)
          // From the claim's own time, not the round's: a slow batch before it doesn't shorten its lease.
          .set({ lookAt: sql`now() + least(interval '10 minutes', greatest(interval '2 minutes', now() - ${waits.createdAt}))` })
          .where(and(eq(waits.id, w.id), eq(waits.state, "waiting"), lte(waits.lookAt, now)))
          .returning();
        if (claimed) await this.lookPull(claimed);
      }).catch((err: unknown) => logError("pull request look failed", err, { ref: w.id }));
    // A few at once: each read may wait on GitHub for its timeouts.
    for (let i = 0; i < due.length; i += PULL_LOOKS_AT_ONCE) await Promise.all(due.slice(i, i + PULL_LOOKS_AT_ONCE).map(claim));
  }

  /** One look at a pull request wait's GitHub (`lookPull`), then what it saw written on the wait, and its settle when that decides it. */
  private async lookPull(wait: typeof waits.$inferSelect): Promise<void> {
    const repo = wait.repository ? repositoryKey(wait.repository) : null;
    const seen: PullSeen = await inSpan(traces, "git.pull.look", { "dispand.job.id": wait.runId }, errorKind, async () => {
      if (!repo || !wait.pullRequest || !wait.until || !this.secrets) return { state: "refused", error: PULL_REFUSALS.access };
      const memo = this.pullMemos.get(wait.id) ?? {};
      this.pullMemos.delete(wait.id);
      this.pullMemos.set(wait.id, memo);
      for (const old of this.pullMemos.keys()) if (this.pullMemos.size > PULL_MEMOS) this.pullMemos.delete(old);
      return lookPull(
        GITHUB.api,
        // Read again before each request: its organization refused, or the Job's access gone, stops the look there.
        pullToken({ db: this.db, secrets: this.secrets }, wait.runId, repo, () => refusedRun(this.db, wait.runId, this.refused)),
        { repo, number: wait.pullRequest, until: wait.until, since: wait.createdAt, memo },
        AbortSignal.any([AbortSignal.timeout(PULL_LOOK_MS), this.stopping.signal]),
      );
    });
    counts.counter("dispand.git.pull_looks", { description: "Looks at a pull request a Job waits for" }).add(1, { "dispand.result": seen.state });
    await this.db
      .update(waits)
      .set({ seen })
      .where(and(eq(waits.id, wait.id), eq(waits.state, "waiting")));
    if (seen.state === "waiting") return;
    this.pullMemos.delete(wait.id);
    await this.settleWait(wait.id, wait.runId, new Date());
  }

  /** The run `endedId` ended: the open linked waits that name it are settled if they may be now (the tick's sweep catches one missed). */
  private async settleLinked(endedId: string): Promise<void> {
    // Read in the ended run's scope: a wait names only Jobs its own Job may read, of its workspace.
    const on = await inRunScope(this.db, endedId, () => waitsOn(this.db, endedId));
    for (const { id, runId } of on) await inRunScope(this.db, runId, () => this.settleWait(id, runId, new Date()));
  }

  /** Its person lets a run they started by hand go on past their own plan limit (`BudgetHolds.continuePastPlanLimit`). */
  continuePastPlanLimit(runId: string, userId: string): Promise<boolean> {
    return this.budgets.continuePastPlanLimit(runId, userId);
  }

  /** A budget of `workspaceId` changed in `tx`: returns what releases its work once `tx` commits (`BudgetHolds.budgetChanged`). */
  async budgetChanged(tx: Tx, workspaceId: string, why?: Exclude<ResumedWhy, "reset">): Promise<() => Promise<void>> {
    const release = await this.budgets.budgetChanged(tx, workspaceId, why);
    // And the rule steps waiting on harnesses some of whose connections a budget held.
    return async () => {
      await release();
      await this.wakeWaiting({ workspaceId });
    };
  }

  /** One event of a session, from the runner `from.runnerId` (events for another runner's session are ignored). */
  async onHarnessEvent(sessionId: string, event: HarnessEvent, from: { runnerId: string; seq: number }): Promise<void> {
    await this.handleEvent(sessionId, event, from);
    // The chat may be idle now (a replay too, if the process stopped before): its next queued message goes.
    if (SETTLING.has(event.type)) {
      const [step] = await this.db
        .select({ id: stepRuns.id, runId: stepRuns.runId, setupWakeAt: runs.setupWakeAt })
        .from(stepRuns)
        .innerJoin(runs, eq(runs.id, stepRuns.runId))
        .where(and(eq(stepRuns.sessionId, sessionId), sessionSource(this.db, from.runnerId)));
      if (step) await this.chats.drainQueue(step.id);
      // Its person's own message goes first. A setup step done during the turn is told now.
      if (step?.setupWakeAt) await this.chats.wakeOwed(step.runId);
    }
  }

  /** Only the in-process cloud runner can supply authorized record snapshots. */
  async onCloudEvent(sessionId: string, event: CloudEvent, seq: number): Promise<void> {
    const from = { runnerId: CLOUD_SOURCE, seq };
    if (event.type === "record-start" || event.type === "record-result" || event.type === "limit") return this.handleEvent(sessionId, event, from);
    return this.onHarnessEvent(sessionId, event, from);
  }

  private async handleEvent(sessionId: string, event: CloudEvent, from: { runnerId: string; seq: number }): Promise<void> {
    counts.counter("dispand.harness.events").add(1, { "dispand.event.type": event.type });
    // Words stream as many small events: those are counted, the others traced one by one.
    if (event.type === "text") return this.applyEvent(sessionId, event, from);
    // In its Job's trace: the runner message's own span is linked from it.
    const [job] = await this.db
      .select({ traceId: runs.traceId, spanId: runs.spanId })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(eq(stepRuns.sessionId, sessionId));
    return inJobTrace(job ?? {}, () =>
      traces.startActiveSpan(
        "engine.event",
        { attributes: { "dispand.event.type": event.type, "dispand.session.id": sessionId, "dispand.runner.id": from.runnerId } },
        async (span) => {
          try {
            await this.applyEvent(sessionId, event, from);
          } catch (err) {
            recordError(span, errorKind(err));
            throw err;
          } finally {
            span.end();
          }
        },
      ),
    );
  }

  private async applyEvent(sessionId: string, event: CloudEvent, from: { runnerId: string; seq: number }): Promise<void> {
    if (event.type === "session-ended") await this.resumes.retired(sessionId, from.runnerId);
    const out: Out[] = [];
    let tell = false;
    const result = await this.db.transaction(async (tx) => {
      // A consult makes a Job in the asking Job's root: that root is locked first, as a
      // checkpoint's answer locks it before the runs and steps it stops.
      if (event.type === "question" && event.payload.kind === "consult") {
        const [asking] = await tx
          .select({ workspaceId: runs.workspaceId })
          .from(stepRuns)
          .innerJoin(runs, eq(runs.id, stepRuns.runId))
          .where(eq(stepRuns.sessionId, sessionId));
        if (asking) await lockConsults(tx, asking.workspaceId);
        const [asker] = await tx
          .select({ runId: stepRuns.runId })
          .from(stepRuns)
          .where(and(eq(stepRuns.sessionId, sessionId), sessionSource(tx, from.runnerId)));
        if (asker) await lockRootOf(tx, asker.runId);
        // The consulted agent before the asking run (`lockAgents`), as an agent's edit or deletion takes an agent before
        // its runs: its Job is made below. Only one of the asking Job's workspace it may consult (`openConsult` checks again).
        if (asking && asker && !(await consultProblem(tx, asker.runId, event.payload.agentId)))
          await lockAgents(tx, and(eq(agents.id, event.payload.agentId), eq(agents.workspaceId, asking.workspaceId)), "share");
      }
      // The run before its step (`lockRun`). Words, which come many at a time, write only the step and its transcript.
      if (event.type !== "text") {
        const [session] = await tx
          .select({ runId: stepRuns.runId })
          .from(stepRuns)
          .where(and(eq(stepRuns.sessionId, sessionId), sessionSource(tx, from.runnerId)));
        if (session) await lockRun(tx, session.runId);
      }
      const active = event.type !== "error" && event.type !== "session-ended";
      const [step] =
        active && from.runnerId !== CLOUD_SOURCE
          ? await activeEvent(tx, { sessionId, runnerId: from.runnerId, seq: from.seq, at: new Date().toISOString() })
          : await tx
              .update(stepRuns)
              .set({ eventSeq: from.seq, ...(active ? { lastActivityAt: new Date() } : {}) })
              .where(and(eq(stepRuns.sessionId, sessionId), sessionSource(tx, from.runnerId), lt(stepRuns.eventSeq, from.seq)))
              .returning();
      if (from.runnerId !== CLOUD_SOURCE && event.type === "session-ended") await this.sessionGone(tx, sessionId, from.runnerId, step);
      if (!step) {
        tell = await this.toldToEnd(tx, sessionId, from.runnerId, event);
        return null;
      }
      annotate({ "dispand.job.id": step.runId, "dispand.step.id": step.id });
      // Any event but words (and receipts and helpers' reports, which say nothing of the reply) ends the step's messages: their parts fold into their text, under the step's row written above.
      if (event.type !== "text" && event.type !== "received" && event.type !== "helper" && event.type !== "helper-text") {
        await foldParts(tx, step.id);
        this.streamed.delete(step.id);
      }
      // Its helpers end with the session, whatever became of its step (`helpers.ts`).
      if (event.type === "session-ended") await helpersStopped(tx, step);
      const next = await this.apply(tx, step, event, out, from.runnerId === CLOUD_SOURCE);
      tell = await this.toldToEnd(tx, sessionId, from.runnerId, event);
      return { step, next };
    });
    if (tell) this.stopSession(sessionId, from.runnerId);
    if (!result) {
      // A replay of an event already applied: what it started may not have finished (advance
      // failed after the commit, and the hub didn't ack), so advancing again is the retry.
      await this.retryAdvance(sessionId, from.runnerId, event);
      return;
    }
    this.publish(out);
    if (result.next === "advance") await this.advance(result.step.runId);
    if (result.next === "wake") {
      const [step] = await this.db.select().from(stepRuns).where(eq(stepRuns.id, result.step.id));
      if (step) await this.wake(step);
    }
    // Kept, never awaited: the resume is decided in the session's write turn, which a start of it under way may hold
    // while the event's sender waits for this (the cloud runner's lock). Decided there, it finds whether it is still owed.
    if (result.next === "resume") this.keep(this.resumes.resume(result.step, true));
    if (result.next === "limits") await this.enforceCli(result.step.id, sessionId, from.runnerId);
    if (result.next === "stop") {
      spanEvent("engine.cli", { "dispand.cli.action": "stop", "dispand.step.id": result.step.id });
      this.stopSession(sessionId, from.runnerId);
    }
  }

  /**
   * The runner says that a session is gone, with all it ran: it leaves its runner's list (`workspace/open-sessions.ts`). Not one whose
   * next start is on its way, which this end came before, nor again at a replay, as it may have started since. Nor a personal one with a
   * slot: its next start doesn't wait for its former worker's end, which a runner from before `Sessions` kept it to itself says after receiving that start.
   */
  private async sessionGone(tx: Tx, sessionId: string, runnerId: string, step: StepRow | undefined): Promise<void> {
    if (
      step
        ? startOnItsWay(step) || (step.placement?.kind === "personal" && step.working)
        : (await tx.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId))).length
    )
      return;
    await closeSession(tx, runnerId, sessionId);
  }

  /**
   * Whether a runner's session is told to end after this event: its result or its error, no step going on with it any more. Neither
   * says that it is gone, but its answer to that does. Nor does the error of one held at a limit, whose step waits for its end.
   */
  private async toldToEnd(tx: Tx, sessionId: string, runnerId: string, event: CloudEvent): Promise<boolean> {
    if (runnerId === CLOUD_SOURCE || (event.type !== "result" && event.type !== "error")) return false;
    const [step] = await tx
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.sessionId, sessionId), inArray(stepRuns.status, ACTIVE_STEP)));
    return !step || (event.type === "error" && !event.kind && endingHeld(step) && heldAtLimit(step));
  }

  private async retryAdvance(sessionId: string, runnerId: string, event: CloudEvent) {
    const [row] = await this.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.sessionId, sessionId), sessionSource(this.db, runnerId)));
    if (row?.status === "succeeded") await this.advance(row.runId);
    // A turn's end applied before a stop or a crash kept its wake from running: an idle chat takes a slot again for what it owes.
    else if (row?.start?.interactive && row.startDeliveredAt && row.turnStatus === "idle" && !row.codexInputId) await this.wakeIdle(row);
    // A CLI report or turn start whose limits weren't asked after its commit (`enforceCli`) has them asked now.
    if (row && (event.type === "usage" || event.type === "turn-start") && cliStep(row) && row.placement?.kind !== "personal")
      await this.enforceCli(row.id, sessionId, runnerId);
  }

  /**
   * What the process driving a cloud session runs for an interrupt or a stop that another process's
   * gate refused and carried here (`PlaceGate.carry`): the session's own entry, alone. The caller
   * did the rest (the interrupt's Audit row and its turn's withdrawal, the stop's step rows), so
   * nothing here writes them again. Its caller enters the session's run scope first, as for
   * `deliver`. Public Dispand never calls it: one process drives every session.
   */
  readonly carried = {
    interrupt: async (sessionId: string, turnId: string): Promise<InterruptOutcome> => {
      spanEvent("engine.carried", { "dispand.carried.kind": "interrupt", "dispand.session.id": sessionId, "dispand.turn.id": turnId });
      try {
        return (await this.adapter.interrupt?.(sessionId, turnId)) ?? "failed";
      } catch {
        return "failed";
      }
    },
    stop: (sessionId: string): Promise<boolean> => {
      spanEvent("engine.carried", { "dispand.carried.kind": "stop", "dispand.session.id": sessionId });
      // In the session's write turn, as every stop: after a start of it under way.
      return this.delivery.inTurn(sessionId, () => this.adapter.stop(sessionId, CLOUD_SOURCE));
    },
  };

  /**
   * The step's sender: the one path that sends its session's chat messages, steers and answers (`inputs`).
   * One pass of it runs at a time; a call made while one runs makes it run once more, and its promise
   * settles once that next pass has (a caller waits for at most the pass under way and one more), or rejects when
   * that pass failed: a later call runs it again.
   *
   * For a process that holds the step's place and learns it may owe the step work (written by another
   * process, whose gate refused to send it), a pass first does what `reconcile` does for a session that
   * is live (`holderWork`): a step that failed or was stopped has its session, and one it was replacing,
   * told to end and its Tool call cut (one that succeeded ends its session itself); a slot handed for work, or held work whose root goes on, is handed over or woken; a start never
   * written, on a slot, is sent; a started session holding a slot gets its permissions narrowed, then
   * its undelivered answers and chat messages. Each goes under the engine's own guards (the session's write turn,
   * input numbers), so a row is sent once however often this runs. Public Dispand never calls it: one
   * process holds every place, and its own paths ask for the input section alone (`ask`).
   */
  deliver(stepId: string): Promise<void> {
    return this.delivery.sender(stepId, () => this.holderWork(stepId));
  }

  /** Asks the step's sender for a pass of its input section (`inputs`), without waiting for it. */
  private ask(stepId: string): void {
    this.delivery.ask(stepId);
  }

  /** `deliver`'s head, for the place's holder (see there): whether the input section goes on after it. */
  private async holderWork(stepId: string): Promise<boolean> {
    const [step] = await this.db.select().from(stepRuns).where(eq(stepRuns.id, stepId));
    if (!step) return false;
    if (!OPEN_STEP.includes(step.status)) {
      this.tools.cut(step.id);
      // A step that succeeded ends its session itself: a stop now would cut its last turn, and its usage.
      if (step.status !== "succeeded") this.stopSessionsOf(step);
      return false;
    }
    // A started session's permissions first, as a reconcile narrows every live one: whatever it does next, it does under
    // them. From its start's number on (the start may be on its way), and in its turn, after a start under way.
    const sessionId = step.sessionId;
    if (sessionId && step.runnerId !== CLOUD_SOURCE && (step.startInput !== null || step.startDeliveredAt) && ACTIVE_STEP.includes(step.status))
      await this.delivery.inTurn(sessionId, async () => this.adapter.narrowPermissions?.(sessionId));
    // A session replacing another: the old one is told to end, or, once it has, the new one starts.
    if (step.resumeAfterSession) {
      await this.resumes.resume(step);
      return false;
    }
    if (step.pendingAction) {
      if (step.working) await this.handOver(step.id);
      // Held while its root was paused or its organization refused: it takes a slot once that is over.
      else if (!step.queuedAt && (await rootGoing(this.db, step.runId, this.refused, step.id))) await this.wake(step);
      return false;
    }
    if (!step.sessionId || !ACTIVE_STEP.includes(step.status)) return false;
    // An idle chat may hold no slot with input owed (a Codex or personal one between inputs, another whose turn's end
    // gave its slot back with no wake after it): it takes a slot again (`wake` checks what is owed, and may it).
    if (!holdsSlot(step)) {
      if (step.start?.interactive && step.startDeliveredAt && step.turnStatus === "idle") await this.wakeIdle(step);
      return false;
    }
    // A start never written: a runner's numbered one counts as written once it has its number (its catch-up sends it again).
    const unstarted = !step.startDeliveredAt && step.startInput === null;
    // A personal chat's grant ended with its last turn: what it owes starts a fresh worker, as `chatInput` does.
    const fresh = !unstarted && step.placement?.kind === "personal" && !(await stepGrant(this.db, step.id));
    if (!unstarted && !fresh) return true;
    // Its root paused or its organization refused: what it waits for was held where it was written, and goes on with the root.
    if (!(await rootGoing(this.db, step.runId, this.refused, step.id))) return false;
    if (unstarted) {
      // Chat messages sent before the start was written go once it is.
      if (!(await this.starts.refusedForScope(step)))
        await this.starts.launch(step.harness!, step.start!, step, step.start!.interactive ? async () => this.ask(step.id) : undefined);
    } else if ((await undeliveredMessages(this.db, step.id)).length) await this.resumes.resume(step);
    return false;
  }

  /** A runner was revoked: its open sessions never come back, so their steps (and runs) fail. */
  async runnerRevoked(runnerId: string): Promise<void> {
    const open = await this.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runnerId, runnerId), inArray(stepRuns.status, ACTIVE_STEP)));
    for (const step of open) {
      await this.failNow(step, RUNNER_REVOKED);
    }
  }

  /**
   * On boot: active runs continue (steps whose predecessors are done start). A Tool step left
   * running was calling its tool when Dispand stopped: it fails, and is never called again.
   * Sessions are reconciled per runner.
   */
  /** This process's connection (`CloudRunner.connection`): what its Jobs' tool calls are recorded under (`tool_effects`). */
  get connection(): string | null {
    return this.cloud?.connection ?? null;
  }

  async recover(): Promise<void> {
    // Per workspace with work to recover (`eachScope`); once, as is, on a single-tenant database.
    // A held workspace's waits for its release (`redrainReleased`).
    await eachScope(this.db, recoverScopes, () => this.recoverHere(notHeld));
  }

  /**
   * What waited while a workspace was held or got ready to be, and what the hold cut, once it is released: as a restart cuts it, since nothing could be written of it any more
   * (`recoverHere`), then each session on a runner that stayed connected is sent what it is owed (`deliver`); one that
   * reconnects is reconciled as ever. On every tick for a minute, so that work whose last write met the hold as it ended
   * isn't left there; then the release is forgotten. Kept on the workspace, so a restart in between loses none of it.
   */
  async redrainReleased(now: Date): Promise<void> {
    const scopes = await releasedScopes(this.db, now);
    if (!scopes.length) return;
    const work = async () => {
      // Those that got ready for longer than anyone waits (`READYING_MS`): their new Jobs start again.
      for (const { id } of await this.db.select({ id: workspaces.id }).from(workspaces).where(readyingLapsed(now)))
        await this.db.transaction((tx) => stopReadying(tx, { workspaceId: id, ownerId: null, now }));
      const ids = (await this.db.select({ id: workspaces.id }).from(workspaces).where(released)).map((w) => w.id);
      if (!ids.length) return;
      const inside = (of: SQLWrapper) => and(notHeld(of), sql`${of} in ${ids}`)!;
      await this.recoverHere(inside);
      const open = await this.db
        .select({ id: stepRuns.id, runId: stepRuns.runId, sessionId: stepRuns.sessionId })
        .from(stepRuns)
        .innerJoin(runs, eq(runs.id, stepRuns.runId))
        .where(and(inside(runs.workspaceId), inArray(stepRuns.status, ACTIVE_STEP), isNotNull(stepRuns.sessionId), ne(stepRuns.runnerId, CLOUD_SOURCE)));
      for (const { id, runId, sessionId } of open)
        // Another process's, when they share the database, is delivered there.
        await inRunScope(this.db, runId, async () => {
          if (!this.gate || (await this.admits("reconcile", { id, sessionId }))) await this.deliver(id);
        }).catch((err: unknown) => logError("engine.deliver failed", err, { ref: id }));
      // The phone notices that waited too.
      for (const id of ids) this.questionChanged(id);
      await this.db
        .update(workspaces)
        .set({ releasedAt: null })
        .where(and(inArray(workspaces.id, ids), released, lte(workspaces.releasedAt, new Date(now.getTime() - 60_000))));
    };
    await eachScope(this.db, async () => scopes, work);
  }

  /** `inside`: whether what it goes on with is in one of the workspaces it is for, given the workspace. */
  private async recoverHere(inside: (workspaceId: SQLWrapper) => SQL): Promise<void> {
    const ofRun = (runId: Column) => inside(sql`(select w.workspace_id from ${runs} w where w.id = ${runId})`);
    const here = inside(runs.workspaceId);
    // A call still under way when an earlier process stopped got no answer: its outcome is unknown (`tool_effects`). Not this
    // process's own, which may be under way now: a released workspace is recovered again (`redrainReleased`). With a gate,
    // other processes share the database and may be calling now: their embedder marks a gone process's (`uncertainCallsOf`).
    // This process's own whose answer its workspace's hold refused are under way no more (`heldSettles`); nor, with a gate, a
    // call older than any call lasts (`OPEN_CALL_MS`): its process died while the workspace was held, and wasn't marked then.
    const refused = [...heldSettles];
    const mine = refused.length ? inArray(toolEffects.id, refused) : undefined;
    const stale = lt(toolEffects.startedAt, new Date(Date.now() - OPEN_CALL_MS));
    const which = this.gate
      ? or(mine, stale)
      : this.connection
        ? or(isNull(toolEffects.connection), ne(toolEffects.connection, this.connection), mine)
        : sql`true`;
    await uncertainCalls(this.db, and(inside(toolEffects.workspaceId), which), (runId) => this.effectsChanged(runId));
    // Forgotten once seen settled: another workspace's, out of this scope, aren't seen at all.
    if (mine)
      for (const { id } of await this.db
        .select({ id: toolEffects.id })
        .from(toolEffects)
        .where(and(mine, ne(toolEffects.state, "calling"))))
        heldSettles.delete(id);
    // Queued messages whose chat went idle before the process could send them: sent last, below.
    const queued = await this.db
      .selectDistinct({ stepRunId: chatQueue.stepRunId, runId: chatQueue.runId })
      .from(chatQueue)
      .where(and(ofRun(chatQueue.runId), pendingChat));
    // Free slots go to the queued steps first, in the queue's order. The steps handed one, now or
    // just before the process stopped (`pending_action`), start as their runs advance below.
    const queuedOn = await this.db
      .selectDistinct({ harnessId: stepRuns.harnessId })
      .from(stepRuns)
      .where(and(ofRun(stepRuns.runId), queuedStep));
    for (const { harnessId } of queuedOn) if (harnessId) await this.db.transaction((tx) => next(tx, harnessId, this.refused));
    // And the other harnesses rule steps wait on (`SessionStarts.wait`).
    await this.wakeWaiting();
    const active = await this.db.select({ id: runs.id }).from(runs).where(and(here, activeRun));
    // Each run's work in its own scope (`inRunScope`).
    for (const { id } of active) {
      await inRunScope(this.db, id, async () => {
        await this.tools.failInterruptedTools(id);
        await this.advance(id);
      });
    }
    // Runs that ended with a step left open and no session to close it: a Tool step a restart cut
    // fails as above, and what else can't go on closes (`closeEnded`).
    const ended = await this.db.selectDistinct({ id: runs.id }).from(runs).innerJoin(stepRuns, eq(stepRuns.runId, runs.id)).where(and(here, sessionlessEnded));
    for (const { id } of ended)
      await inRunScope(this.db, id, async () => {
        await this.tools.failInterruptedTools(id);
        const out: Out[] = [];
        await this.runTx(id, (tx) => this.closeEnded(tx, id, out));
        this.publish(out);
      });
    // Steps handed a slot to deliver answers and messages, or to resume, before the process stopped.
    const handed = await this.db
      .select({ id: stepRuns.id, runId: stepRuns.runId })
      .from(stepRuns)
      .where(and(ofRun(stepRuns.runId), handedStep));
    for (const { id, runId } of handed) await inRunScope(this.db, runId, () => this.handOver(id));
    // Steps held while their root was paused, whose root went on before the process could hand
    // them back (`goOn`): they take a slot now. Those of a root still paused stay held.
    const held = await this.db
      .select({ step: stepRuns })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .innerJoin(roots, eq(roots.id, runs.rootId))
      .where(and(here, heldStep));
    for (const { step } of held) await inRunScope(this.db, step.runId, () => this.wake(step));
    // Personal steps an earlier version paused for their lost worker: a new worker resumes them, carrying their subscriber's
    // answers as words (`resumeHere`).
    const lostWorker = await this.db
      .update(stepRuns)
      .set({ pendingAction: sql`jsonb_strip_nulls(jsonb_build_object('kind', 'resume', 'wait', ${stepRuns.pendingAction}->'wait'))` })
      .where(and(eq(stepRuns.pendingPaused, "worker"), eq(stepRuns.working, false), inArray(stepRuns.status, ACTIVE_STEP)))
      .returning();
    for (const step of lostWorker) await inRunScope(this.db, step.runId, () => this.wake(step));
    // Consults whose consulted run ended before the process could answer them, and consults of a
    // root that went on before the process could open them.
    const unanswered = await this.db
      .select({ run: runs })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.consultRunId))
      .where(and(here, unansweredConsult));
    for (const { run } of unanswered) {
      const out: Out[] = [];
      await inRunScope(this.db, run.id, () => this.runTx(run.id, (tx) => this.consults.answerConsult(tx, run, out)));
      this.publish(out);
    }
    for (const { id } of active) await inRunScope(this.db, id, () => this.consults.openWaitingConsults([id]));
    // A cloud session of a paused root isn't run again here: reconciled as lost, it is held to resume.
    // Its starts are written on this process's cloud runner (`connection`): those written meanwhile aren't lost.
    if (this.cloud) {
      const live = await this.cloud.recover((runId) => rootGoing(this.db, runId, this.refused), here);
      await this.resumes.reconcile(CLOUD_SOURCE, live, this.cloud.connection, here);
    }
    for (const { stepRunId, runId } of queued) await inRunScope(this.db, runId, () => this.chats.drainQueue(stepRunId));
  }

  /**
   * Sets a harness's limit and, in the same transaction, gives its queued steps the slots that
   * frees, in the queue's order (no start in between takes one first); they start once it commits.
   * `record` runs in that transaction with the harness as it was, so a row of the change can't outlive it nor it the row.
   */
  async setLimit(harnessId: string, maxWorking: number, record?: (tx: Tx, was: { kind: string; maxWorking: number }) => Promise<void>): Promise<void> {
    const handed = await this.db.transaction(async (tx) => {
      const [was] = await tx
        .select({ kind: harnesses.kind, maxWorking: harnesses.maxWorking })
        .from(harnesses)
        .where(eq(harnesses.id, harnessId))
        .for("update");
      await tx.update(harnesses).set({ maxWorking }).where(eq(harnesses.id, harnessId));
      if (record && was) await record(tx, was);
      return next(tx, harnessId, this.refused);
    });
    await this.handedOn(handed);
  }

  /**
   * Rule steps waiting on several harnesses (`SessionStarts.wait`) are offered those harnesses' free slots again, after
   * what may have made one of their connections available: their runner back (`reconcile`), an enrollment made or
   * signed in again (`runners/subscriptions.ts`), budgets released. Only that runner's harnesses, or that workspace's.
   */
  async wakeWaiting(only: { runnerId?: string; workspaceId?: string } = {}): Promise<void> {
    // A runner's own harnesses only: what waits elsewhere is never read for it.
    if (only.runnerId) {
      const own = await this.db.select({ id: harnesses.id }).from(harnesses).where(eq(harnesses.runnerId, only.runnerId));
      for (const { id } of own) await this.handedOn(await this.db.transaction((tx) => next(tx, id, this.refused)));
      return;
    }
    const waiting = await this.db
      .select({ candidates: stepRuns.candidates })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(
        and(
          notHeld(runs.workspaceId),
          isNotNull(stepRuns.candidates),
          isNotNull(stepRuns.queuedAt),
          only.workspaceId ? eq(runs.workspaceId, only.workspaceId) : undefined,
        ),
      );
    const ids = [...new Set(waiting.flatMap((w) => (w.candidates ?? []).map((c) => c.harnessId)))];
    if (!ids.length) return;
    // Those of a runner this process doesn't see are passed over there (`slots.ts`).
    const rooms = await this.db.select({ id: harnesses.id }).from(harnesses).where(inArray(harnesses.id, ids));
    for (const { id } of rooms) await this.handedOn(await this.db.transaction((tx) => next(tx, id, this.refused)));
  }

  /**
   * A subscription on `runnerId` was enrolled or signed in again: the steps whose enrollment ended for a new sign-in move
   * to their subscriber's new one (`reEnroll`), and what paused for its sign-in goes on, every check run again as it
   * takes its slot (`issueGrant`), and rule steps waiting on the runner's harnesses may take it.
   */
  async subscribed(runnerId: string): Promise<void> {
    const moved = (await reEnroll(this.db, { runnerId })).map((m) => m.id);
    await this.wakePaused(
      and(eq(stepRuns.runnerId, runnerId), or(eq(stepRuns.pendingPaused, "signin"), moved.length ? inArray(stepRuns.id, moved) : undefined)),
    );
    await this.wakeWaiting({ runnerId });
  }

  /** Its subscriber continues a run paused on an enrollment they ended, once they enrolled again: its steps move to the new one and go on. */
  async continueOnSubscription(runId: string, userId: string): Promise<boolean> {
    const moved = (await reEnroll(this.db, { runId, userId })).map((m) => m.id);
    if (moved.length) await this.wakePaused(inArray(stepRuns.id, moved));
    return moved.length > 0;
  }

  /** Wakes the paused personal steps `where` names, between turns: each re-checks its placement as it goes on. */
  private async wakePaused(where: SQL | undefined): Promise<void> {
    const paused = await this.db
      .select({ id: stepRuns.id, runId: stepRuns.runId })
      .from(stepRuns)
      .where(and(where, inArray(stepRuns.status, ACTIVE_STEP), isNotNull(stepRuns.pendingPaused), eq(stepRuns.working, false)));
    for (const { id, runId } of paused)
      await inRunScope(this.db, runId, async () => {
        const [step] = await this.db.select().from(stepRuns).where(eq(stepRuns.id, id));
        if (step) await this.wake(step);
      });
  }

  /** Steps just handed a slot do what they waited to do (`handOver`). */
  private async handedOn(handed: string[]) {
    if (handed.length === 0) return;
    const rows = await this.db.select({ id: stepRuns.id, runId: stepRuns.runId }).from(stepRuns).where(inArray(stepRuns.id, handed));
    for (const r of rows) this.publish([{ type: "slot", runId: r.runId, stepId: r.id }]);
  }

  /**
   * What the organization gate held, once the install lets its organization be used again: its
   * queued steps are handed the free places, in their queue's order, then its held steps go on
   * and its waiting consults open.
   * Called by the scheduler's tick. When the install refuses none, only the consults to open: one whose
   * opening failed after its root went on (`goOn`).
   */
  async redrain(): Promise<void> {
    const allowed = (organizationId: string) => !refusalOf(this.db, organizationId);
    if (!refuses(this.db)) {
      await eachScope(this.db, consultScopes, async () => {
        const consults = await this.openConsultsHere(allowed);
        if (consults) spanEvent("engine.redrain", { "dispand.redrain.consults": consults });
      });
      return;
    }
    await eachScope(
      this.db,
      async (db) => (await redrainScopes(db)).filter((s) => allowed(s.organizationId!)),
      () => this.redrainHere(allowed),
    );
  }

  private async redrainHere(allowed: (organizationId: string) => boolean): Promise<void> {
    // The queues first: a held step takes a free place directly (`wake`), ahead of them.
    const rooms = await this.db
      .selectDistinct({ harnessId: harnesses.id, organizationId: workspaces.organizationId })
      .from(harnesses)
      .innerJoin(workspaces, eq(workspaces.id, harnesses.workspaceId))
      .innerJoin(stepRuns, eq(stepRuns.harnessId, harnesses.id))
      .where(queuedWithRoom);
    let handed = 0;
    for (const { harnessId, organizationId } of rooms) {
      if (!allowed(organizationId)) continue;
      const ids = await this.db.transaction((tx) => next(tx, harnessId, this.refused));
      if (ids.length === 0) continue;
      handed += ids.length;
      const rows = await this.db.select({ id: stepRuns.id, runId: stepRuns.runId }).from(stepRuns).where(inArray(stepRuns.id, ids));
      for (const r of rows) this.publish([{ type: "slot", runId: r.runId, stepId: r.id }]);
    }
    // Ids only here; each step is read again in its run's scope. One that kept its slot is handed
    // over, one not started yet starts as its run advances.
    const held = await this.db
      .select({ id: stepRuns.id, runId: stepRuns.runId, sessionId: stepRuns.sessionId, working: stepRuns.working, organizationId: workspaces.organizationId })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .leftJoin(roots, eq(roots.id, runs.rootId))
      .where(heldWork);
    const advanced = new Set<string>();
    for (const { id, runId, sessionId, working, organizationId } of held) {
      if (!allowed(organizationId) || (!sessionId && advanced.has(runId))) continue;
      await inRunScope(this.db, runId, async () => {
        if (working) return this.handOver(id);
        if (!sessionId) {
          advanced.add(runId);
          return this.advance(runId);
        }
        const [step] = await this.db.select().from(stepRuns).where(eq(stepRuns.id, id));
        if (step) await this.wake(step);
      });
    }
    // Then the consults asked while refused, which have no Job yet.
    const consults = await this.openConsultsHere(allowed);
    if (handed || held.length || consults)
      spanEvent("engine.redrain", { "dispand.redrain.handed": handed, "dispand.redrain.held": held.length, "dispand.redrain.consults": consults });
  }

  /** The consults to open (`consultToOpen`) of allowed organizations, each run on its own: one failing leaves the others to open. How many runs had some. */
  private async openConsultsHere(allowed: (organizationId: string) => boolean): Promise<number> {
    const consults = await this.db
      .selectDistinct({ runId: runs.id, organizationId: workspaces.organizationId })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .innerJoin(roots, eq(roots.id, runs.rootId))
      .where(consultToOpen);
    for (const { runId, organizationId } of consults)
      if (allowed(organizationId))
        await inRunScope(this.db, runId, () => this.consults.openWaitingConsults([runId])).catch((err: unknown) =>
          logError("waiting consults failed", err, { ref: runId }),
        );
    return consults.length;
  }

  /**
   * Server shutdown (SIGTERM), before `stop`: no Tool step's call or cloud turn starts any more, and each cloud session lets go
   * before its next model or tool call (a model call under way is cut: only tokens, already recorded). Outside calls under way
   * here may finish until `until`. Runner sessions go on: their runner keeps its backlog and reconnects. After the restart,
   * `recover` takes up what was let go.
   */
  async drain(until: Date, { last = false }: { last?: boolean } = {}): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, until.getTime() - Date.now()))));
    // Then every tool call under way in this process, last: its CLI sessions' too (`platform/tools-mcp.ts`), which go on and
    // may start more meanwhile.
    const drained = Promise.all([this.tools.drain(), this.cloud?.drain?.()]).then(() => callsUnderWay());
    if ((await Promise.race([drained.then(() => true), late.then(() => false)])) === false) {
      // Past it, a call still under way is answered as one whose outcome is unknown: told so, and recorded, before the server closes.
      cutCallsUnderWay();
      // Up to a while past the deadline, however many passes: a later one waits only for what is left of it.
      const left = Math.max(0, until.getTime() + CUT_CALLS_MS - Date.now());
      await Promise.race([callsUnderWay(), new Promise((resolve) => setTimeout(resolve, left).unref())]);
    } else if (last) cutCallsUnderWay(); // Nothing under way: no call starts any more, as the server closes now.
    clearTimeout(timer);
  }

  /**
   * On shutdown, once nothing starts new work (the hub and the scheduler are stopped): cuts its
   * cloud sessions' turns (`CloudRunner.close`) and waits for the starts and deliveries under way,
   * so the database can close after them.
   */
  async stop(): Promise<void> {
    this.stopping.abort();
    // Its cloud sessions' turns too: none writes once the database closes.
    await this.cloud?.close?.();
    await this.idle();
  }

  /** Once the starts and deliveries under way have settled, and those they started in turn. */
  async idle(): Promise<void> {
    // Work that settles can start more: a sender's wait settles, then its next pass starts.
    while (this.background.size) await Promise.allSettled(this.background);
  }

  /** A runner is back, its earlier events handled: each session still open on it is decided; throws on failure (`SessionResumes.reconcile`). */
  async reconcile(runnerId: string, listed: readonly (string | HeldSession)[], connection?: string): Promise<void> {
    await this.resumes.reconcile(runnerId, listed, connection);
    // Its harnesses' free slots, for the rule steps waiting on them: it reported its subscriptions just before.
    if (runnerId !== CLOUD_SOURCE) await this.wakeWaiting({ runnerId });
  }

  /** Execution reports own activity; receiving work or holding a slot does not prove a turn started. */
  private async turn(tx: Tx, step: StepRow, status: TurnStatus, out: Out[], activity?: { turnId: string; interruptible: boolean }) {
    if (!step.start?.interactive || !step.sessionId) return;
    const turnId = activity?.turnId ?? (status === "unknown" ? null : step.turnId);
    const interruptible = activity?.interruptible ?? false;
    const [changed] = await tx
      .update(stepRuns)
      .set({
        turnStatus: status,
        turnId,
        interruptible,
        ...(status === "running" ? { idleSince: null } : {}),
        ...(status === "unknown" || (activity && activity.turnId !== step.turnId) ? { interruptAfterPosition: null } : {}),
      })
      .where(
        and(
          eq(stepRuns.id, step.id),
          eq(stepRuns.sessionId, step.sessionId),
          inArray(stepRuns.status, OPEN_STEP),
          or(sql`${stepRuns.turnStatus} <> ${status}`, sql`${stepRuns.turnId} IS DISTINCT FROM ${turnId}`, sql`${stepRuns.interruptible} <> ${interruptible}`),
        ),
      )
      .returning();
    if (!changed) return;
    out.push({ type: "step", step: stepView(changed) });
    spanEvent("engine.turn", { "dispand.step.id": step.id, "dispand.run.id": step.runId, "dispand.turn.status": status });
    const [run] = await tx
      .select({ workspaceId: runs.workspaceId, source: runs.source, agentId: runs.agentId, ownerId: runs.ownerId })
      .from(runs)
      .where(eq(runs.id, step.runId));
    if (run?.source === "agent")
      await recordAudit(tx, {
        workspaceId: run.workspaceId,
        ownerId: run.ownerId,
        actor: { type: "job", runId: step.runId },
        agentId: run.agentId,
        jobId: step.runId,
        action: "job.turn",
        resource: { type: "job", id: step.runId },
        details: { status },
      });
  }

  /** Words: a part of the step's message under way, or the first of a new message (the ones before it ended). */
  private async text(tx: Tx, step: StepRow, event: Extract<CloudEvent, { type: "text" }>, out: Out[]): Promise<void> {
    const [last] = await lastOfStep(tx, { stepId: step.id });
    // Words of the message under way are one more part of it: a part writes only its delta.
    if (last?.role === "assistant" && !event.newMessage) {
      const held = this.streamed.get(step.id);
      const before = held?.messageId === last.id && held.part === last.latestPart ? held.text : await wholeText(tx, last.id);
      // Once at its bound, a message takes no more: what it holds stays one contiguous prefix of the reply.
      if (before.length >= MAX_MESSAGE_TEXT) return;
      const [part] = await addPart(tx, { messageId: last.id, text: event.delta });
      const text = before + event.delta;
      this.streamed.set(step.id, { messageId: last.id, text, part: part!.id });
      out.push({ type: "message", message: messageView({ ...last, text }) });
      return;
    }
    // A message the harness says is new gets its own row: rows alone can't show where the reply to a message
    // taken mid-turn begins (that message's row may precede the reply before it). The step's messages before it ended.
    await foldParts(tx, step.id);
    this.streamed.delete(step.id);
    const [row] = await tx
      .insert(messages)
      .values({
        id: newId("msg"),
        ownerId: await personOf(tx, step.runId),
        runId: step.runId,
        stepRunId: step.id,
        role: "assistant",
        text: event.delta,
      })
      .returning();
    out.push({ type: "message", message: messageView(row!) });
  }

  /**
   * A CLI session's usage report (protocol 42): recorded in the ledger as it arrives
   * (`spending/cli.ts`), then its step's limits are asked on the committed total (`enforceCli`).
   */
  private async meterUsage(tx: Tx, step: StepRow, report: Extract<HarnessEvent, { type: "usage" }>): Promise<"limits" | null> {
    const cli = cliStep(step);
    if (!cli) return null;
    await recordReport(tx, cli, report, new Date());
    return OPEN_STEP.includes(step.status) && !cli.personal ? "limits" : null;
  }

  /**
   * After a CLI session's report or turn start, once committed: with no room left for its step under
   * a limit, on the period's total as every session's reports moved it, the step is held
   * (`holdCli`) and its session told; held already, it is told again, as a runner may have missed it.
   */
  private async enforceCli(stepId: string, sessionId: string, runnerId: string) {
    const out: Out[] = [];
    const reason = await this.db.transaction(async (tx): Promise<Hold | null> => {
      const [row] = await tx.select({ runId: stepRuns.runId }).from(stepRuns).where(eq(stepRuns.id, stepId));
      if (!row) return null;
      await lockRun(tx, row.runId);
      const [step] = await tx.select().from(stepRuns).where(eq(stepRuns.id, stepId)).for("update");
      if (!step || !OPEN_STEP.includes(step.status) || step.sessionId !== sessionId) return null;
      // Room for nothing more, by what was settled: what every release asks too (`budgetHolds`, need 1), so a step
      // released is one this wouldn't hold again. A cloud call's reservation doesn't hold it: it reserves nothing itself.
      const held = await callHeld(tx, step.id, 1);
      // Held already for that reason, or for none now until a release lets it go: told again. Held for another (its
      // Job's limit spent while held at a budget), it is marked so, or a release of the budget would let it go.
      if (heldAtLimit(step) && (!held || held.hold === step.pendingAction!.paused)) return step.pendingAction!.paused as Hold;
      if (held) await this.holdCli(tx, step, held, out);
      return held?.hold ?? null;
    });
    this.publish(out);
    if (reason) this.sendHold(stepId, sessionId, runnerId, reason);
  }

  /**
   * Holds a CLI session's step at a limit, as `reserveCall` holds a cloud one's: its slot given back,
   * its pause told once, marked as having no room left (`need`). Its session, told to hold
   * (`sendHold`), ends once its cut turn has (`heldTurnEnded`), and its transcript resumes in a new
   * turn when the limit lets it: the step waits to resume after that session (`retired`, `resume`).
   */
  private async holdCli(tx: Tx, step: StepRow, { hold, by }: { hold: Hold; by?: Applying }, out: Out[]) {
    await this.budgets.hold(tx, step.id, { kind: "resume" }, out, { decided: hold, need: 1, ...(by ? { by } : {}) });
    await tx
      .update(stepRuns)
      .set({ resumeAfterSession: { sessionId: step.sessionId!, ended: false } })
      .where(and(eq(stepRuns.id, step.id), isNull(stepRuns.resumeAfterSession)));
  }

  /**
   * Lets a CLI step held at a limit go before its session ended, unless a limit holds it now: its mark
   * goes, so a release finds it once, and the caller tells its session to end (`resume`), which a held
   * runner does quietly and one whose CLI is gone answers with its end. Asked under its run's lock, as
   * `enforceCli` holds it: a report that holds it again meanwhile is seen. The step as locked, which the
   * caller goes on with (a resume under way meanwhile reused its session id), or null while it stays held.
   */
  private async letGoCli(step: StepRow): Promise<StepRow | null> {
    const out: Out[] = [];
    const fresh = await this.db.transaction(async (tx) => {
      await lockRun(tx, step.runId);
      const [row] = await tx.select().from(stepRuns).where(eq(stepRuns.id, step.id)).for("update");
      if (!row || !endingHeld(row) || !heldAtLimit(row)) return row ?? null;
      if (await budgetHolds(tx, row.id)) return null;
      const [cleared] = await tx.update(stepRuns).set({ pendingAction: noHold }).where(eq(stepRuns.id, row.id)).returning();
      if (cleared) out.push({ type: "step", step: stepView(cleared) });
      return cleared ?? null;
    });
    this.publish(out);
    return fresh;
  }

  /**
   * A CLI session's turn ended held (protocol 42): no call of its turns is in flight and it starts no
   * other turn. Its session is ended (`stopSession`, which a held runner takes quietly) and resumes
   * its transcript in a new turn once the limit lets it. A later held end (a turn its CLI started by
   * itself, cut as it started) ends it again.
   */
  private async heldTurnEnded(tx: Tx, step: StepRow, out: Out[]): Promise<"stop"> {
    // Held by no limit nor steer of the server's: its runner paused it as it stops (protocol 63), which the resume's prompt says.
    const drained = !step.resumeAfterSession;
    await this.turn(tx, step, "idle", out);
    await turnEndShown(tx, step, out);
    // A Codex turn that had started has its input in its transcript, as a finished one does: the resume doesn't carry it again.
    await this.delivery.heldInputsBack(tx, step, drained && step.turnStatus === "running");
    if (drained) {
      const [marked] = await tx
        .update(stepRuns)
        .set({ resumeAfterSession: { sessionId: step.sessionId!, ended: false, drained: true } })
        .where(eq(stepRuns.id, step.id))
        .returning();
      // The Job page says it is paused while its runner restarts (`stepView`), and its Audit by what.
      if (marked) out.push({ type: "step", step: stepView(marked) });
      if (marked?.runnerId) await recordRunnerPaused(tx, marked.id, marked.runnerId);
    }
    return "stop";
  }

  /**
   * A steered Job's runner session that wasn't started steered (`owesSteeredStart`): it receives nothing more. Its step
   * waits for it to end, as a held one waits for itself (`endingHeld`), keeping its slot; it is told to end (`resume`), and
   * once it has (`retired`) the conversation resumes in a steered start (`launchHere`) carrying what it was owed: a
   * consult's answer its `ask` call waited for goes there as words, as a lost session's answers do (`resumeHere`). Nothing
   * granted to it for the session outlives it. Never rejects.
   */
  private async steerSession(listed: StepRow): Promise<void> {
    try {
      const step = await this.db.transaction(async (tx) => {
        await lockRun(tx, listed.runId);
        const [now] = await tx
          .update(stepRuns)
          .set({ resumeAfterSession: { sessionId: listed.sessionId!, ended: false } })
          .where(
            and(
              eq(stepRuns.id, listed.id),
              eq(stepRuns.sessionId, listed.sessionId!),
              inArray(stepRuns.status, ACTIVE_STEP),
              // Already waiting for a session to end (held, or replaced): the resume that follows starts steered too.
              isNull(stepRuns.resumeAfterSession),
            ),
          )
          .returning();
        return now;
      });
      if (!step) return;
      counts.counter("dispand.sessions.steered").add(1);
      spanEvent("engine.cli", { "dispand.cli.action": "steer", "dispand.step.id": step.id });
      await this.resumes.resume(step);
    } catch (err) {
      logError("steered session switch failed", err, { ref: listed.id });
    }
  }

  /** Tells a CLI session its step is held at a limit (`holdCli`), without waiting for it. */
  /** Has a stopped Job's runner remove its check's worker (`RunnerChecks.stopped`), once that stop commits. */
  /** A runner revoked in a committed transaction: its connection closes, and its open sessions fail in its workspace, as a revoke from its page does. */
  private revokedRunner(runnerId: string, scope: { organizationId: string; workspaceId: string }) {
    this.adapter.disconnect?.(runnerId);
    this.keep(inScope(scope, () => this.runnerRevoked(runnerId)).catch((err: unknown) => logError("revoked runner's sessions failed", err, { ref: runnerId })));
  }

  private stopCheck(runnerId: string, requestId: string) {
    if (!this.adapter.stopCheck) return;
    this.keep(
      this.adapter
        .stopCheck(runnerId, requestId)
        .then(() => undefined)
        .catch((err: unknown) => logError("check stop failed", err, { ref: requestId })),
    );
  }

  private sendHold(stepId: string, sessionId: string, runnerId: string, reason: Hold) {
    if (!this.adapter.holdSession) return;
    countHold(reason);
    spanEvent("engine.cli", { "dispand.cli.action": "hold", "dispand.step.id": stepId, "dispand.pause.reason": reason });
    this.keep(
      this.adapter
        .holdSession(sessionId, runnerId, reason)
        .then(() => undefined)
        .catch((err: unknown) => logError("session hold failed", err, { ref: sessionId })),
    );
  }

  /**
   * Applies one new event inside its transaction. "advance": a step completed (the run may go
   * on); "resume": the runner lost its session; "wake": a native chat turn released its slot, or a chat that holds
   * none ended a turn and may still owe input;
   * "limits": a CLI session's limits are asked once it commits (`enforceCli`); "stop": a held CLI
   * session's turn ended (`heldTurnEnded`), or one's whose workspace gets ready to move (`endStepAtRest`).
   */
  /**
   * A call the session reports ended: its oldest open line of that name is done, and denied when an Approval for it was
   * refused since it started (a CLI reports a refused call's end too). Calls carry no id: same-named calls end in turn.
   */
  private async toolDone(tx: Tx, step: StepRow, name: string): Promise<null> {
    const text = step.sessionId ? await traceName(tx, step.sessionId, step.harness?.kind, name) : name;
    const [open] = await tx
      .select({ id: messages.id, createdAt: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.stepRunId, step.id), eq(messages.role, "tool"), eq(messages.text, text), isNull(messages.doneAt), isNull(messages.result)))
      .orderBy(messages.position)
      .limit(1);
    if (!open) return null;
    const [refused] = await tx
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(
          eq(questions.stepRunId, step.id),
          eq(questions.status, "answered"),
          gte(questions.answeredAt, open.createdAt),
          sql`${questions.payload}->>'toolName' = ${name} and ${questions.answer}->>'decision' = 'deny'`,
        ),
      )
      .limit(1);
    await tx.update(messages).set({ doneAt: new Date(), denied: !!refused }).where(eq(messages.id, open.id));
    return null;
  }

  /** `own`: the event is Dispand's own (the cloud runner's), so its error message may be a stored one; a runner's words are stored as they came. */
  private async apply(tx: Tx, step: StepRow, event: CloudEvent, out: Out[], own = false): Promise<"advance" | "resume" | "wake" | "limits" | "stop" | null> {
    // What a session's calls used counts whatever became of its step: its outputs may have completed it first.
    if (event.type === "usage") return this.meterUsage(tx, step, event);
    // A helper's report, whatever became of its step: its end may come after it.
    if (event.type === "helper" || event.type === "helper-text") return helperEvent(tx, step, event);
    // A closed step keeps its transcript and questions, but for a CLI's words after its outputs (`lateAnswer`); a turn a wait cut too.
    if ((!OPEN_STEP.includes(step.status) && !lateAnswer(step, event)) || (await cutByWait(tx, step, event))) return null;
    switch (event.type) {
      case "record-start": {
        if (!own || (step.start?.interactive && step.turnId !== event.turnId)) return null;
        const { toolCallId, turnId, args } = event;
        const [row] = await tx
          .insert(messages)
          .values({
            id: newId("msg"),
            ownerId: await personOf(tx, step.runId),
            runId: step.runId,
            stepRunId: step.id,
            role: "tool",
            text: "rows_get",
            toolCall: { toolCallId, turnId, args },
            args: cutToolArgs(toolArgs(args)),
          })
          .returning();
        out.push({ type: "message", message: messageView(row!) });
        return null;
      }
      case "record-result": {
        if (!own || (step.start?.interactive && step.turnId !== event.turnId)) return null;
        const { toolCallId, turnId, args, record } = event;
        const [row] = await tx
          .update(messages)
          .set({ result: { toolCallId, turnId, args, record }, doneAt: new Date() })
          .where(
            and(
              eq(messages.stepRunId, step.id),
              eq(messages.role, "tool"),
              sql`${messages.toolCall}->>'toolCallId' = ${toolCallId}`,
              sql`${messages.toolCall}->>'turnId' = ${turnId}`,
            ),
          )
          .returning();
        if (row) out.push({ type: "message", message: messageView(row) });
        return null;
      }
      case "session-ended":
        return this.sessionEnded(tx, step, out);
      case "turn-start":
        // One its CLI began by itself before its end landed (`endAtRest`): cut with the session, whose line in its chat says so.
        if (endingAtRest(step)) return null;
        // Provider activity proves the admitted input arrived, even if its socket write is still settling.
        if (step.harness?.kind === "codex" && step.codexInputId) {
          await tx
            .update(messages)
            .set({ deliveredAt: new Date(), writtenAt: sql`coalesce(${messages.writtenAt}, now())` })
            .where(eq(messages.id, step.codexInputId));
          await tx.update(questions).set({ deliveredAt: new Date() }).where(eq(questions.id, step.codexInputId));
        }
        if (step.turnId && step.turnId !== event.turnId) {
          await this.consults.expire(tx, eq(questions.stepRunId, step.id), out, "stopped");
          await this.syncWaiting(tx, step.id, step.runId, out);
        }
        await this.turn(tx, step, "running", out, event);
        // A CLI turn starting with no room left, or while held, is cut at once (`enforceCli`).
        return cliStep(step) && step.placement?.kind !== "personal" ? "limits" : null;
      case "steer-result": {
        // It joined the turn: acknowledged (that turn's end may have come first). Went as the next
        // message instead: in flight until the end of the turn it starts (the harness reports no end
        // of the turn it missed while it waits), Codex's input of that turn like an admitted one.
        const steered = event.outcome === "steered";
        const [item] = await tx
          .update(chatQueue)
          .set({ state: "dispatched", ...(steered ? { ackedAt: new Date() } : {}), updatedAt: new Date() })
          .where(
            and(
              eq(chatQueue.id, event.requestId),
              eq(chatQueue.stepRunId, step.id),
              steered
                ? or(eq(chatQueue.state, "steering"), and(eq(chatQueue.state, "dispatched"), isNull(chatQueue.ackedAt)))
                : eq(chatQueue.state, "steering"),
            ),
          )
          .returning({ id: chatQueue.id });
        if (item && !steered && step.harness?.kind === "codex") await tx.update(stepRuns).set({ codexInputId: item.id }).where(eq(stepRuns.id, step.id));
        spanEvent("engine.queue", { "dispand.queue.action": event.outcome === "steered" ? "steered" : "steer-queued", "dispand.step.id": step.id });
        return null;
      }
      case "interrupt-result":
        if (event.outcome === "requested" && event.turnId === step.turnId) await this.chats.withdrawTurn(tx, step, event.turnId, out);
        return null;
      case "cli-session":
        await tx.update(stepRuns).set({ cliSessionId: event.cliSessionId }).where(eq(stepRuns.id, step.id));
        return null;
      case "received":
      case "answered":
        return this.delivery.reported(tx, step, event);
      case "text":
        await this.text(tx, step, event, out);
        return null;
      case "tool": {
        // Its own end is told at once: what it started goes on.
        if (step.runnerId && inBackground(event)) await leftRunning(tx, step.runnerId, step.sessionId!);
        if (event.status === "done") return this.toolDone(tx, step, event.name);
        // What the call was given (protocol 48), kept storable whatever its runner sent.
        const args = event.args?.length ? cutToolArgs(event.args) : null;
        const [row] = await tx
          .insert(messages)
          .values({
            id: newId("msg"),
            ownerId: await personOf(tx, step.runId),
            runId: step.runId,
            stepRunId: step.id,
            role: "tool",
            // A CLI's name for one of its agent's tools reads as in the cloud: the tool and its action.
            text: step.sessionId ? await traceName(tx, step.sessionId, step.harness?.kind, event.name) : event.name,
            args,
          })
          .returning();
        out.push({ type: "message", message: messageView(row!) });
        return null;
      }
      case "limit":
        // The cloud runner's word on a call of its own; never a runner's.
        if (own) out.push(await addLimitNote(tx, step.runId, event.name, event.note, step.id));
        return null;
      case "question":
        return endingAtRest(step) ? null : this.asked(tx, step, event, out); // Its next session asks again.
      case "turn-end":
        return this.turnOver(tx, step, event, out);
      case "outputs-accepted":
        // Outside a chat, without expected outputs, the `result` that follows completes the step with
        // the agent's last message: a runner's `submit_outputs` called with nothing to hand back changes nothing.
        if (!step.start?.interactive && !step.start?.expectedOutputs.length) return null;
        return (await this.complete(tx, step, event.values, out)) ? "advance" : null;
      case "result":
        return this.resulted(tx, step, event.text, out);
      case "error":
        // Its runner stopped this personal worker because its grant ended (`GRANT_ENDED`, whatever kind marks it):
        // its enrollment ended, a check denied it, or its deadline passed while Dispand couldn't renew it. The
        // engine's own pause ended it, or it was between turns: nothing more, as at its retirement. Mid-turn,
        // its session is lost and it pauses for why; when its checks still pass, until its worker is gone
        // (`grant`, `session-ended`). It goes on only on a fresh grant, every check run again.
        if (step.placement?.kind === "personal" && event.message === GRANT_ENDED && ACTIVE_STEP.includes(step.status)) {
          if (!step.working && (step.pendingAction?.paused || step.turnStatus === "idle")) return null;
          const checked = await checkPlacement(tx, step.id);
          await this.delivery.unconfirm(tx, step, out);
          await this.personal.pauseIn(tx, step.id, { kind: "resume" }, checked.kind === "paused" ? checked.reason : "grant", out);
          return null;
        }
        // A personal step this engine paused had its grant, and so its worker, ended by that pause: whatever that
        // worker reports fails nothing and resumes nothing; the step waits for its recovery. A replacement holds a
        // grant of its own, and its errors count.
        if (step.placement?.kind === "personal" && (step.pendingAction as { paused?: unknown } | null)?.paused && !(await stepGrant(tx, step.id))) return null;
        // A session being ended to resume (held at a limit, `holdCli`, or switching to a steered start, `steerSession`): its
        // end fails nothing, and it resumes once the limit lets it, or at once.
        if (!event.kind && endingHeld(step)) return null;
        // A start resent to a session the runner still has: it is live, nothing failed. Its receipt came first.
        if (event.kind === "already-running") return null;
        if (event.kind === "not-running") {
          if (staleNotRunning(step)) return null;
          await this.delivery.unconfirm(tx, step, out);
          return "resume";
        }
        // Its transcript is gone: the next session of this step starts fresh (`reopen`).
        if (event.kind === "cannot-resume") {
          await transcriptGone(tx, step);
          if (await freshAfterWake(tx, step, out, this.refused)) return "advance";
          if (await this.correctionGone(tx, step, out)) return "advance";
        }
        await this.fail(tx, step, own ? event.message : ((await keyRefused(tx, step, event.message)) ?? plainText(event.message)), out);
        return null;
    }
  }

  /** A question its session asks: opened for whoever its routing says, unless its run has ended, or a limit refuses the call it is for. */
  private async asked(tx: Tx, step: StepRow, event: Extract<CloudEvent, { type: "question" }>, out: Out[]): Promise<null> {
    // Its run has ended: nobody is asked, and no slot would take the answer to it (`closeEnded`).
    const [run] = await tx.select({ status: runs.status, trigger: runs.trigger }).from(runs).where(eq(runs.id, step.runId));
    if (run && !ACTIVE_RUN.includes(run.status)) {
      await this.fail(tx, step, RUN_ENDED, out);
      out.push({ type: "end", steps: [step] });
      return null;
    }
    // A call of one of the Job's exposed tools is asked under a short name, a runner tool's
    // under its session server's: say which tool and action it is.
    const offer = await offerForQuestion(tx, {
      sessionId: step.sessionId!,
      questionId: event.questionId,
      payload: event.payload,
      harness: step.harness?.kind,
      secrets: this.secrets,
    });
    if (offer?.refused) {
      await this.refusedByLimit(tx, step, event, offer.refused, out);
      return null;
    }
    // A case run stops here, and nobody is asked; a consult goes on to its refusal (`Consulting.recordAsk`), as any steered Job's.
    if (run && caseOf(run.trigger) !== undefined && event.payload.kind !== "consult") {
      await keepWould(tx, step.runId, wouldHaveOf(event.payload, offer?.about));
      await this.fail(tx, step, STOPPED, out, "case-change");
      out.push({ type: "end", steps: [step] });
      return null;
    }
    // A call its "run when" lets run: allowed at once, and the tools endpoint judges it again on what it sends.
    if (offer?.allowed) {
      await this.answeredByLimit(tx, step, event, { kind: "permission", decision: "allow" }, out);
      return null;
    }
    // A question to a person outside a chat is an escalation: it goes where its hops say
    // (`firstHop`), or nowhere (null) when its agent may not ask a person. In a chat, the
    // person talking is asked, whatever the mode and whatever `to` names.
    const routed = event.payload.kind === "choice" && !step.start?.interactive ? await firstHop(tx, step.runId, event.payload.to) : undefined;
    const addressee = routed?.addresseeId ?? (await addresseeOf(tx, step.runId, { consult: event.payload.kind === "consult" }));
    const [made] = await tx
      .insert(questions)
      .values({
        id: newId("q"),
        ownerId: addressee,
        addresseeId: event.payload.kind === "consult" ? null : addressee,
        route: routed?.route ?? null,
        // A routed question's first hop has 72 h (`sweepEscalations`).
        answerBy: routed ? answerBy(routed.route.hop) : null,
        // A personal action's: the worker that asks it, by its grant (`personalAnswer`).
        grantId: step.placement?.kind === "personal" ? await stepGrant(tx, step.id) : null,
        runId: step.runId,
        stepRunId: step.id,
        sessionId: step.sessionId!,
        runnerQuestionId: event.questionId,
        placement: step.start?.interactive ? "chat" : "notifications",
        kind: event.payload.kind === "permission" ? "approval" : event.payload.kind === "consult" ? "consult" : "question",
        about: offer?.about ?? null,
        remember: offer?.remember ?? null,
        payload:
          event.payload.kind === "permission" && (offer || event.payload.toolName.startsWith("mcp__"))
            ? { ...event.payload, canAlwaysAllow: false }
            : withoutTo(event.payload),
        status: "pending",
      })
      .onConflictDoNothing()
      .returning();
    const row = made && runBound(made);
    if (row) {
      counts.counter("dispand.questions.opened").add(1, { "dispand.question.kind": row.kind });
      if (offer?.about?.limit) countLimit("asked");
      // A consult asks nothing of a person: it is no interaction, and no Inbox item; nor is a refused escalation.
      if (row.kind !== "consult" && routed !== null) await recordInteraction(tx, row, "created");
      // A request for approval that names a proposal of this run: the question is for that proposal.
      if (event.payload.kind === "permission" && event.payload.toolName === REQUEST_APPROVAL) {
        row.proposalId = await attachProposal(tx, step.runId, row.id, event.payload.input);
        if (row.proposalId) await tx.update(questions).set({ proposalId: row.proposalId }).where(eq(questions.id, row.id));
      }
      out.push({ type: "question", question: questionView(row) });
      // The resumed session asks for itself now: requests of the session it replaced expire. A consult's answer still
      // comes, unless it consults again (`resumePrompt` tells it to wait for that answer).
      const replaced = and(eq(questions.stepRunId, step.id), eq(questions.orphaned, true));
      await this.consults.expire(tx, (row.kind === "consult" ? replaced : and(replaced, ne(questions.kind, "consult")))!, out);
      await this.consults.recordAsk(tx, row, routed, out);
    }
    await this.syncWaiting(tx, step.id, step.runId, out);
    return null;
  }

  /** A session ended without its turn's end: what becomes of its step. */
  private async sessionEnded(tx: Tx, step: StepRow, out: Out[]): Promise<"resume" | null> {
    // The worker its grant's end stopped mid-turn is gone: its action goes on, every check run again (`resumeHere`).
    // Not a chat whose resumed turn has ended since (idle): the reason stays on its row after a resume, as every pause's does.
    if (step.placement?.kind === "personal" && step.pendingAction?.paused === "grant" && !step.working && step.turnStatus !== "idle") return "resume";
    // A personal chat's worker retired between turns (its grant ended with the turn): it stays idle, and its
    // next input starts a fresh worker (`chatInput`).
    if (step.placement?.kind === "personal" && step.turnStatus === "idle" && !(await stepGrant(tx, step.id))) return null;
    // Ended at rest to move its workspace (`endAtRest`): its step stays as it is. Or one before its start, still on its way.
    if (atRest(step) || startOnItsWay(step)) return null;
    await this.turn(tx, step, "unknown", out);
    await this.delivery.dropSteers(tx, step);
    return null;
  }

  /** `turnEnded`. While its workspace gets ready to move, its session then ends with its turn, so that its CLI starts no other by itself. */
  private async turnOver(tx: Tx, step: StepRow, event: Extract<CloudEvent, { type: "turn-end" }>, out: Out[]) {
    const next = await this.turnEnded(tx, step, event, out);
    return (await this.endStepAtRest(tx, step.id, and(liveAtRest, readying(runs.workspaceId)), out)) ? "stop" : next;
  }

  /** A runner's prompt for a call that a limit refuses: answered at once (`answeredByLimit`), with its Audit row and its step. */
  private async refusedByLimit(
    tx: Tx,
    step: StepRow,
    event: Extract<CloudEvent, { type: "question" }>,
    { index, rule, tool, action }: NonNullable<NonNullable<Awaited<ReturnType<typeof offerForQuestion>>>["refused"]>,
    out: Out[],
  ): Promise<void> {
    const made = await this.answeredByLimit(tx, step, event, { kind: "permission", decision: "deny", message: refusedText(rule) }, out);
    if (!made) return;
    await recordToolCall(tx, { ownerId: made.ownerId, runId: step.runId }, tool, action, { refusedBy: index });
    countLimit("refused");
    out.push(await addLimitNote(tx, step.runId, `${tool.name} ${action}`, { kind: "limit", outcome: "refused", rule }, step.id));
  }

  /**
   * A runner's prompt that a limit answers: at once, by nobody and to nobody's Inbox. Its row is what carries the answer to
   * the session, sent again until it is received, as any answer. An allow carries no mark (`remember`), so no call takes it as
   * an approval (`takeApproval`): the tools endpoint runs the call on its own judgment of what it sends.
   */
  private async answeredByLimit(
    tx: Tx,
    step: StepRow,
    event: Extract<CloudEvent, { type: "question" }>,
    answer: Extract<Answer, { kind: "permission" }>,
    out: Out[],
  ): Promise<typeof questions.$inferSelect | null> {
    const ownerId = await personOf(tx, step.runId);
    const [made] = await tx
      .insert(questions)
      .values({
        id: newId("q"),
        ownerId,
        runId: step.runId,
        stepRunId: step.id,
        sessionId: step.sessionId!,
        runnerQuestionId: event.questionId,
        // As any prompt of a personal action: its answer goes only to the worker that asks (`personalAnswer`).
        grantId: step.placement?.kind === "personal" ? await stepGrant(tx, step.id) : null,
        placement: step.start?.interactive ? "chat" : "notifications",
        kind: "approval",
        payload: event.payload,
        status: "answered",
        answer,
        answeredAt: new Date(),
        answeredBy: { type: "nobody" },
      })
      .onConflictDoNothing()
      .returning();
    if (!made) return null;
    await this.consults.expire(tx, and(eq(questions.stepRunId, step.id), eq(questions.orphaned, true), ne(questions.kind, "consult"))!, out);
    await this.consults.sendAnswer(tx, runBound(made), out);
    return made;
  }

  /** A session's result, for `apply`: it completes its step, its last turn ended, so what reached it is read (`unreadContext`). */
  private async resulted(tx: Tx, step: StepRow, text: string, out: Out[]): Promise<"advance" | null> {
    // With expected outputs, only `outputs-accepted` completes a step.
    if (step.start?.expectedOutputs.length) {
      await this.fail(tx, step, stored("engine.fail.noOutputs"), out);
      return null;
    }
    await turnEndShown(tx, step, out);
    return (await this.complete(tx, step, { result: text }, out)) ? "advance" : null;
  }

  /**
   * The end of a session's turn, for `apply`: "stop" when its session is held (`heldTurnEnded`); "wake" when a chat gave
   * its slot back, or holds none, and may still owe input.
   */
  private async turnEnded(tx: Tx, step: StepRow, event: Extract<CloudEvent, { type: "turn-end" }>, out: Out[]): Promise<"stop" | "wake" | null> {
    if (event.held) return this.heldTurnEnded(tx, step, out);
    if (event.turnId ? event.turnId !== step.turnId : step.turnId !== null) return null;
    await this.turn(tx, step, "idle", out);
    await turnEndShown(tx, step, out);
    // A personal turn is one action: its grant ends with it, and the next message starts again with its own.
    if (step.placement?.kind === "personal") await endStepGrants(tx, step.id, "turn-end");
    if (step.start?.interactive && !step.idleSince) await tx.update(stepRuns).set({ idleSince: new Date() }).where(eq(stepRuns.id, step.id));
    // The messages sent before it are acknowledged: the next queued one may go.
    await tx
      .update(chatQueue)
      .set({ ackedAt: new Date() })
      .where(and(eq(chatQueue.stepRunId, step.id), eq(chatQueue.state, "dispatched"), isNull(chatQueue.ackedAt)));
    // A Codex chat gives its slot back between inputs. So does a personal worker after its one turn, as its grant
    // ends: what is owed waits for the next worker (`personalTakes`), which `wake` starts.
    if (step.start?.interactive && (step.harness?.kind === "codex" || step.placement?.kind === "personal")) {
      if (step.turnId && step.interruptAfterPosition !== null) await this.chats.withdrawTurn(tx, step, step.turnId, out);
      else await release(tx, step, out, this.refused);
      await tx.update(stepRuns).set({ codexInputId: null, turnId: null }).where(eq(stepRuns.id, step.id));
      return "wake";
    }
    // The durable boundary also covers a crash after the harness stopped but before its acknowledgment.
    // A chat that holds no slot (its turn waited on a question) may still owe it a steer: `wake` takes one to send it.
    if (step.turnId && step.interruptAfterPosition !== null) {
      await this.chats.withdrawTurn(tx, step, step.turnId, out);
      return this.wakeForOwed(tx, step, out);
    }
    // A chat between turns waits for the owner's next message: it holds no slot meanwhile. A
    // message sent before this was applied (the last of the transcript) started its next turn
    // on the slot it holds: that turn's end gives it back.
    if (!step.start?.interactive || !step.working) return step.start?.interactive ? "wake" : null;
    const [last] = await tx.select({ role: messages.role }).from(messages).where(eq(messages.stepRunId, step.id)).orderBy(desc(messages.position)).limit(1);
    // A message held by a paused root (`hold`) started no turn: the slot goes back too.
    if (last?.role !== "user" || !(await rootGoing(tx, step.runId, this.refused, step.id))) await release(tx, step, out, this.refused);
    return this.wakeForOwed(tx, step, out);
  }

  /**
   * A message still owed when a chat's turn ends (a steer written into that turn that no pass sent before it
   * ended, `steerQueued`): `wake` takes a slot again to send it, as for any input a chat holding no slot owes.
   * While its root may not go on (paused, refused, held at a limit), it is held for that delivery, as a message
   * the person sends then is (`Chats.chatInput`): `goOn`, `redrain` and `releaseBudgets` wake it. Only once its
   * start is written (a cloud chat's empty one waits for this very end: that start's write sends it, `dispatch`).
   */
  private async wakeForOwed(tx: Tx, step: StepRow, out: Out[]): Promise<"wake" | null> {
    if (!step.startDeliveredAt || !(await undeliveredMessages(tx, step.id)).length) return null;
    if (await rootGoing(tx, step.runId, this.refused, step.id)) return "wake";
    await this.budgets.hold(tx, step.id, { kind: "deliver" }, out);
    return null;
  }

  /** Applies `nextActions` (starts, completes, skips, fails, loop iterations, finish) until nothing changes. */
  private async advance(runId: string): Promise<void> {
    for (;;) {
      const [run] = await this.db.select().from(runs).where(eq(runs.id, runId));
      // A connector conversation has no step to advance: it ends only through `endConnectorConversation`.
      if (!run || !ACTIVE_RUN.includes(run.status) || run.trigger.type === "connector") return;
      // An agent's case runs go one at a time: the end of the one before starts this one (`publish`).
      if (caseOf(run.trigger) !== undefined && run.agentId && (await currentCaseRun(this.db, run.agentId)) !== runId) return;
      const def = await defOf(run, this.db);
      const steps = await this.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
      // A new one, while its workspace gets ready to be held: it starts once that ends (`redrainReleased`).
      if (
        !steps.some(begun) &&
        (
          await this.db
            .select({ id: runs.id })
            .from(runs)
            .where(and(eq(runs.id, runId), waitsToStart()))
        ).length
      )
        return;
      const nodes = new Map(nodesOf(def).map((n) => [n.id, n]));
      let changed = false;
      const scheduledFor = run.trigger.type === "schedule" ? new Date(run.trigger.scheduledFor) : run.createdAt;
      const outputs =
        run.trigger.type === "event" ||
        run.trigger.type === "poll" ||
        run.trigger.type === "webhook" ||
        run.trigger.type === "consult" ||
        run.trigger.type === "stem" ||
        run.trigger.type === "notes"
          ? run.trigger.outputs
          : undefined;
      for (const [i, action] of nextActions(def, steps, { scheduledFor, ...(outputs ? { outputs } : {}) }).entries()) {
        // An action before it may have failed the run (a start's `failNow`, or a Tool's call already settled): nothing more of the batch applies.
        if (i > 0 && !ACTIVE_RUN.includes((await this.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status)) return;
        const out: Out[] = [];
        if (action.type === "finish") {
          // A Job that ended well waits for its runner's check on its commit, if its trigger asks for one (`runner-check.ts`).
          if (action.status === "succeeded" && (await this.checks.waits(runId))) return;
          await this.runTx(runId, (tx) => this.finishRun(tx, runId, action.status, null, out));
          this.publish(out);
          return;
        }
        if (action.type === "open-iteration") {
          changed = (await openIteration(this.db, run, def, action.loopId, action.iteration, out)) || changed;
          this.publish(out);
          continue;
        }
        const step = steps.find((s) => s.nodeId === action.nodeId && s.iteration === action.iteration)!;
        // A Tool or Data step runs here, with no slot: held while its organization is refused (`redrain`).
        if ((action.type === "data" || action.type === "tool") && (await refusedRun(this.db, runId, this.refused))) {
          await this.holdNow(step.id, { kind: "start" });
          continue;
        }
        if (action.type === "complete") changed = (await this.runTx(runId, (tx) => this.complete(tx, step, action.outputs, out))) || changed;
        else if (action.type === "skip") changed = (await skip(this.db, step, out)) || changed;
        else if (action.type === "data") {
          const ran = await this.runData(run, def, steps, step, out);
          this.publish(out);
          if (ran === "failed") return;
          changed = ran === "succeeded" || changed;
          continue;
        } else if (action.type === "tool") await this.tools.startTool(run, def, steps, step, out);
        else if (action.type === "wait") {
          const waited = await this.startWait(run, def, steps, step, out);
          this.publish(out);
          if (waited === "failed") return;
          changed = waited === "succeeded" || changed;
          continue;
        } else if (action.type === "fail") {
          // The run fails with the step: nothing else of it starts.
          await this.runTx(runId, (tx) => this.fail(tx, step, action.error, out));
          this.publish(out);
          return;
        } else if (nodes.get(action.nodeId)!.type === "loop") changed = (await startLoop(this.db, step, out)) || changed;
        else await this.starts.startSession(run, def, steps, nodes.get(action.nodeId)!, step);
        this.publish(out);
      }
      if (!changed) return;
    }
  }

  /**
   * Runs a ready data step in one transaction: claimed (pending → running, so a retried or
   * concurrent advance finds nothing to do), run, then completed or failed with the run. The rows
   * it wrote are published once that commits. Nothing to claim: null.
   */
  private async runData(run: RunRow, def: WorkflowDef, steps: StepRow[], step: StepRow, out: Out[]): Promise<"succeeded" | "failed" | null> {
    const node = def.steps.find((s) => s.id === step.nodeId);
    if (node?.type !== "data") return null;
    // Each succeeded node's outputs it sees, by node id: what the step's sources read.
    const values = outputsFor(def, steps, step.nodeId, step.iteration);
    const result = await this.runTx(run.id, async (tx) => {
      const [claimed] = await tx
        .update(stepRuns)
        .set({ status: "running", startedAt: new Date(), pendingAction: null })
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.status, "pending")))
        .returning();
      if (!claimed) return null;
      // A workflow run (the only one with data steps) records its workflow's creator, or none once they're deleted.
      const ran = await runDataStep(tx, {
        ownerId: run.ownerId,
        workspaceId: run.workspaceId,
        step: node,
        values,
        actor: { type: "step", runId: run.id, stepId: step.id },
      });
      if ("error" in ran) await this.fail(tx, claimed, ran.error, out);
      else await this.complete(tx, claimed, ran.outputs, out);
      return ran;
    });
    if (!result) return null;
    if ("error" in result) return "failed";
    if (result.changed) this.dataEvents?.publish({ type: "rows", ...result.changed });
    return "succeeded";
  }

  /**
   * Starts a ready wait step in one transaction, as `runData` does a data step: claimed, what it waits for filled in and checked
   * once (`stepCondition`, `verdict`); met already (or unmet: its row deleted), it completes and the run goes on; else a wait is
   * made on it (`openWait`), its step and run waiting, holding nothing. The tick, a claim or a person then settles it
   * (`settleHere`), on the same path as a Job's. Nothing to claim: null.
   */
  private async startWait(run: RunRow, def: WorkflowDef, steps: StepRow[], step: StepRow, out: Out[]): Promise<"succeeded" | "failed" | "waiting" | null> {
    const node = def.steps.find((s): s is WaitStep => s.id === step.nodeId && s.type === "wait");
    if (!node) return null;
    const values = outputsFor(def, steps, step.nodeId, step.iteration);
    return inSpan(traces, "engine.wait", { "dispand.job.id": run.id }, errorKind, async (span) => {
      span.setAttribute("dispand.wait.outcome", "none");
      const result = await this.runTx(run.id, async (tx) => {
        const [claimed] = await tx
          .update(stepRuns)
          .set({ status: "running", startedAt: new Date(), pendingAction: null })
          .where(and(eq(stepRuns.id, step.id), eq(stepRuns.status, "pending")))
          .returning();
        if (!claimed) return null;
        const now = new Date();
        const made = await stepCondition(tx, { id: run.id, workspaceId: run.workspaceId, stepRunId: claimed.id }, node, values, now);
        if ("error" in made) {
          await this.fail(tx, claimed, made.error, out);
          span.setAttribute("dispand.wait.outcome", "failed");
          return "failed" as const;
        }
        const condition = made.condition;
        span.setAttribute("dispand.wait.kind", condition.kind);
        const floor = await floorNow(tx, condition);
        const found = await verdict(tx, { ...condition, ...(condition.kind === "event" ? floor : {}), stepRunId: claimed.id }, now, run.id);
        if (found.why !== "notYet") {
          const outcome = found.why === null ? "met" : found.why === "gone" ? "deleted" : "unmet";
          span.setAttribute("dispand.wait.outcome", outcome);
          await this.complete(tx, claimed, await stepOutputs(tx, { ...condition, workspaceId: run.workspaceId }, outcome, found.found), out);
          return "succeeded" as const;
        }
        const id = await openWait(
          tx,
          { stepRunId: claimed.id, runId: run.id, workspaceId: run.workspaceId, ...condition, ...floor },
          { type: "scheduler" },
          now,
        );
        if (!id) {
          await this.fail(tx, claimed, stored("engine.fail.waitsFull", { max: MAX_OPEN_WAITS }), out);
          span.setAttribute("dispand.wait.outcome", "failed");
          return "failed" as const;
        }
        await tx
          .update(stepRuns)
          .set({
            pendingAction: {
              kind: "resume",
              wait: {
                id,
                ...(condition.kind === "event" || condition.kind === "row" ? { kind: condition.kind } : {}),
                until: condition.dueAt.toISOString(),
                made: now.toISOString(),
              },
            },
          })
          .where(eq(stepRuns.id, claimed.id));
        await this.syncWaiting(tx, claimed.id, run.id, out);
        span.setAttribute("dispand.wait.outcome", "waiting");
        return "waiting" as const;
      });
      if (result === "waiting") await openGauge(this.db);
      return result ?? null;
    });
  }

  /**
   * A personal chat whose last worker's turn has ended (idle, its grant gone) leaving the input it was started for
   * (`worker_started_for`) the oldest owed: no other worker starts for that input, or each would run the same turn
   * again on her subscription. Her next message lifts it (`chatInput`). A worker lost or stopped before its turn
   * ended (its turn `unknown`: `unconfirm`, a `GRANT_ENDED` pause), or still holding its grant, is never held.
   */
  private async workerSpent(step: StepRow): Promise<boolean> {
    const spent =
      step.placement?.kind === "personal" &&
      step.workerStartedFor !== null &&
      step.turnStatus === "idle" &&
      !(await stepGrant(this.db, step.id)) &&
      (await undeliveredMessages(this.db, step.id))[0]?.id === step.workerStartedFor;
    if (spent) {
      counts.counter("dispand.personal.workers_held").add(1);
      emitLog("engine", "info", "personal worker held back", { "dispand.step.id": step.id });
    }
    return spent;
  }

  /** A personal action's subscriber consents to continue it with another person's answer (`PersonalGrants.consent`). */
  consent(questionId: string, userId: string, workspaceId: string): Promise<boolean> {
    return this.personal.consent(questionId, userId, workspaceId);
  }

  /**
   * Keeps `work`, which nobody waits for, in `background` until it settles. One that fails is logged: rejected with nobody
   * to hear it, it would end the process, and every workspace's work with it. A held workspace's goes on once it is released.
   */
  private keep(work: Promise<void>): void {
    this.background.add(work);
    void work.catch((err: unknown) => void (heldRefusal(err) ?? logError("engine.background failed", err))).finally(() => this.background.delete(work));
  }

  /** Completes the step; its questions still pending (orphaned ones included) expire. */
  private async complete(tx: Tx, step: StepRow, outputs: Record<string, string>, out: Out[]): Promise<boolean> {
    const row = await endStep(tx, step, { status: "succeeded", outputs }, out);
    if (!row) return false;
    await this.personal.consentsEnded(tx, row, out);
    await release(tx, row, out, this.refused);
    // A checkpoint's Approval asked in a chat is the root's, not the step's: it stays.
    await this.consults.expire(tx, eq(questions.stepRunId, step.id), out);
    await this.syncWaiting(tx, step.id, step.runId, out);
    return true;
  }

  /** `work` in a transaction that locks the run first (`lockRun`); nothing to do once the run is gone. */
  private runTx<T>(runId: string, work: (tx: Tx) => Promise<T>): Promise<T | undefined> {
    return this.db.transaction(async (tx) => ((await lockRun(tx, runId)) ? work(tx) : undefined));
  }

  /** `fail` in a transaction of its own, then its events. */
  private async failNow(step: StepRow, error: string) {
    const out: Out[] = [];
    await this.runTx(step.runId, (tx) => this.fail(tx, step, error, out));
    this.publish(out);
  }

  /** `hold` in a transaction of its own, then its events. */
  /**
   * An idle chat a recovery path finds (a hint, a replay), which may owe input: it takes a slot again while its root
   * goes on, or hands over the one it holds (`wake` decides what is owed); otherwise it is held for that delivery,
   * taking no slot, as at its turn's end (`wakeForOwed`): `goOn`, `redrain` and `releaseBudgets` wake it.
   */
  private async wakeIdle(step: StepRow) {
    if (step.working || (await rootGoing(this.db, step.runId, this.refused, step.id))) return this.wake(step);
    if (!step.pendingAction && (await undeliveredMessages(this.db, step.id)).length && !(await this.workerSpent(step)))
      await this.holdNow(step.id, { kind: "deliver" });
  }

  private async holdNow(stepId: string, action: PendingAction) {
    const out: Out[] = [];
    await this.db.transaction((tx) => this.budgets.hold(tx, stepId, action, out));
    this.publish(out);
  }

  /**
   * A Tool step waiting for a person to say what came of its call (`ToolCalls.waitFor`), in their answer's transaction: done
   * again (back to pending: true, for its run to `advance` once committed), or failed, saying why. Nothing for a step that no longer waits.
   */
  private async toolSettled(tx: Tx, stepId: string, state: Settled, byNobody: boolean, out: Out[]): Promise<boolean> {
    const [step] = await tx
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.id, stepId), eq(stepRuns.status, "waiting")))
      .for("update");
    if (!step) return false;
    if (state !== "notHappened") {
      await this.fail(tx, step, state === "happened" ? TOOL_HAPPENED : byNobody ? TOOL_NOBODY : TOOL_DECLINED, out);
      return false;
    }
    const [again] = await tx.update(stepRuns).set({ status: "pending", startedAt: null }).where(eq(stepRuns.id, stepId)).returning();
    out.push({ type: "step", step: stepView(again!) });
    return true;
  }

  /** Fails the step and its run; the run's pending questions expire. */
  private async fail(tx: Tx, step: StepRow, error: string, out: Out[], stop?: StopReason) {
    const row = await endStep(tx, step, { status: "failed", error }, out);
    if (!row) return;
    if (error === RUN_ENDED) endedStep(row.runId, row.id);
    await this.personal.consentsEnded(tx, row, out);
    // A failed iteration fails its loop too: nothing else would close the loop's row.
    if (step.iteration > 0) {
      const [run] = await tx.select({ workflowId: runs.workflowId, version: runs.version, def: runs.def }).from(runs).where(eq(runs.id, step.runId));
      const loopId = run && loopOf(await defOf(run, tx), step.nodeId);
      const [loop] = loopId
        ? await tx
            .update(stepRuns)
            .set({ status: "failed", error, finishedAt: new Date() })
            .where(and(eq(stepRuns.runId, step.runId), eq(stepRuns.nodeId, loopId), eq(stepRuns.iteration, 0), inArray(stepRuns.status, OPEN_STEP)))
            .returning()
        : [];
      if (loop) out.push({ type: "step", step: stepView(loop) });
    }
    // A checkpoint's Approval asked on this run is its root's: it stays, and so does what its person is asked apart, about their account.
    await this.consults.expire(tx, and(eq(questions.runId, step.runId), eq(questions.apart, false))!, out, stop);
    // An early check it still runs (`check_now`) ends with it, as on a stop.
    await this.checks.stopped(tx, step.runId, out);
    await this.finishRun(tx, step.runId, "failed", error, out, stop);
    // Nothing more of the run starts or resumes: its steps queued (to start, for an answer or a
    // message, or to resume) or handed a slot leave the queue, and one still holding a slot gives it back.
    const waiting = await tx
      .select()
      .from(stepRuns)
      .where(
        and(
          eq(stepRuns.runId, step.runId),
          inArray(stepRuns.status, OPEN_STEP),
          or(isNotNull(stepRuns.queuedAt), and(inArray(stepRuns.status, ["pending", "waiting"]), eq(stepRuns.working, true))),
        ),
      );
    for (const s of waiting) await release(tx, s, out, this.refused);
    // Those that can't go on close now; a stop fails every step itself (`stopIn`).
    if (!stop) await this.closeEnded(tx, step.runId, out);
    // Last, once its run is over: none of the run's steps is handed the slot.
    await release(tx, row, out, this.refused);
  }

  /**
   * The run has ended, and nothing hands its steps a slot again (`slots.ts`): a step of it goes on
   * only while its turn is under way, a session's on its slot (`turnUnderWay`) or a Tool step's
   * call. Every other step still running or waiting fails with `RUN_ENDED` (a waiting one's
   * questions expired with the run), gives back what it held, and its session is told to end once
   * `tx` commits. A step left pending never starts. A Job has one step, so this closes none of a
   * Job's but in the transaction that records its end; a workflow's steps write no Audit row.
   */
  private async closeEnded(tx: Tx, runId: string, out: Out[]) {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (!run || ACTIVE_RUN.includes(run.status)) return;
    const def = await defOf(run, tx);
    const open = await tx
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), inArray(stepRuns.status, ACTIVE_STEP)));
    const closed: StepRow[] = [];
    for (const s of open) {
      if (turnUnderWay(s) || (s.status === "running" && def.steps.find((n) => n.id === s.nodeId)?.type === "tool")) continue;
      const row = await endStep(tx, s, { status: "failed", error: RUN_ENDED }, out);
      if (!row) continue;
      await this.personal.consentsEnded(tx, row, out);
      await release(tx, s, out, this.refused);
      endedStep(runId, s.id);
      closed.push(s);
    }
    if (closed.length) out.push({ type: "end", steps: closed });
  }

  /**
   * Its Done when's check failed: the Job's last step, which succeeded, goes on in its CLI session with `text` as a new turn, the
   * way a wait's wake-up resumes it (`settleHere`). Its ended session is stopped once this commits (`corrected`), which
   * releases the resume. Null when no runner session can take one (a cloud one, a personal worker's, a transcript gone).
   */
  private async correct(tx: Tx, runId: string, text: string, out: Out[]): Promise<CorrectionTurn | null> {
    expectRunLocked(tx, runId);
    // The step its check ran for, as `RunnerChecks.waits` found it: the last one on a runner.
    const [step] = await tx
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.runnerId)))
      .orderBy(desc(stepRuns.startedAt))
      .limit(1)
      .for("update");
    if (step?.status !== "succeeded" || !step.sessionId || !step.cliSessionId || !step.harnessId || !step.runnerId || step.runnerId === CLOUD_SOURCE)
      return null;
    if (step.placement?.kind === "personal") return null;
    const action: PendingAction = { kind: "resume" };
    await tx
      .update(stepRuns)
      .set({ status: "running", finishedAt: null, pendingAction: action, resumeAfterSession: { sessionId: step.sessionId, ended: false } })
      .where(eq(stepRuns.id, step.id));
    await writeWaitOver(tx, step, text, out);
    const got = await take(tx, { id: step.id, harnessId: step.harnessId }, "resume", this.refused, action);
    if (got === "queued") await pushStep(tx, step.id, out);
    const [row] = await tx.select().from(stepRuns).where(eq(stepRuns.id, step.id));
    out.push({ type: "step", step: stepView(row!) });
    return { stepId: step.id, sessionId: step.sessionId, runnerId: step.runnerId, got };
  }

  /** A correction turn whose transcript is gone: the step ends as it had, and its person decides on its check rather than the Job failing. */
  private async correctionGone(tx: Tx, step: StepRow, out: Out[]): Promise<boolean> {
    if (!(await this.checks.uncorrected(tx, step.runId))) return false;
    await release(tx, step, out, this.refused);
    await endStep(tx, step, { status: "succeeded", outputs: step.outputs ?? {} }, out);
    return true;
  }

  /** Once its correction committed (`correct`): its old session is told to end (a runner says so even of one it no longer has). */
  private async corrected(turn: CorrectionTurn) {
    this.stopSession(turn.sessionId, turn.runnerId);
    if (turn.got === "working") await this.handOver(turn.stepId);
  }

  /**
   * Ends the run, in `tx`; a consulted run's consult is answered with it (`answerConsult`). A
   * Job's end is audited with why it failed (`stop`, else `failed`), never its error's words.
   */
  private async finishRun(tx: Tx, runId: string, status: "succeeded" | "failed", error: string | null, out: Out[], stop?: StopReason) {
    expectRunLocked(tx, runId);
    // A Job that ended well without leaving what its trigger's check asks for is failed, with why.
    if (status === "succeeded") {
      // Only while it runs, as its end below: a run ended already keeps its proof as it was.
      const [run] = await tx
        .select({ id: runs.id, workspaceId: runs.workspaceId, trigger: runs.trigger, proof: runs.proof })
        .from(runs)
        .where(and(eq(runs.id, runId), inArray(runs.status, ACTIVE_RUN)));
      const checked = run && (await checkResult(tx, run));
      if (checked) await addProof(tx, runId, checked.proof);
      if (checked?.missed) {
        status = "failed";
        error = checked.missed;
        stop = "result-missing";
      }
    }
    const [row] = await tx
      .update(runs)
      .set({ status, error, finishedAt: new Date() })
      .where(and(eq(runs.id, runId), inArray(runs.status, ACTIVE_RUN)))
      .returning();
    if (row) {
      // A workflow run keeps no def: its version's says whether its chat can continue.
      out.push({ type: "run", run: runView(row, await defOf(row, tx)) });
      const attributes = { "dispand.run.source": row.source, "dispand.run.status": status };
      counts.counter("dispand.runs.finished").add(1, attributes);
      counts
        .histogram("dispand.run.duration", { unit: "ms", description: "From a run's creation to its end" })
        .record(row.finishedAt!.getTime() - row.createdAt.getTime(), attributes);
      if (row.source === "agent") {
        await recordJobEvent(tx, row, status === "succeeded" ? "finished" : "failed");
        // Its runner check, run or not, and by which runner, in its last Audit row: it may have run on past a stop. GitHub's checks
        // read after it, how they ended too.
        const checks = endChecks(row.proof);
        const github = checks.at(-1)?.github ? checks.at(-1) : undefined;
        const check = github ? checks.at(-2) : checks.at(-1);
        await inJobTrace(row, () =>
          recordAudit(tx, {
            workspaceId: row.workspaceId,
            ownerId: row.ownerId,
            actor: { type: "job", runId: row.id },
            agentId: row.agentId,
            jobId: row.id,
            action: status === "succeeded" ? "job.finished" : "job.failed",
            resource: { type: "job", id: row.id },
            result: status === "succeeded" ? "ok" : "failed",
            ...((status === "failed" || check || github) && {
              details: {
                ...(status === "failed" ? { reason: stop ?? (stoppedByHand({ error }) ? "stopped" : "failed") } : {}),
                ...(check ? { check: checkOutcome(check), ...(check.runnerId ? { runnerId: check.runnerId } : {}) } : {}),
                ...(github ? { githubCheck: checkOutcome(github) } : {}),
              },
            }),
          }),
        );
        if (status === "failed") await retryPollItem(tx, row);
        // Which case run is next is read once this commits (`publish`): another one ending now isn't seen as over from here.
        if (caseOf(row.trigger) !== undefined && row.agentId) out.push({ type: "nextCase", runId: row.id, agentId: row.agentId });
      }
      await this.consults.answerConsult(tx, row, out);
      await endWaits(tx, row.id);
      // The waits of other Jobs on this one are settled once this commits, each under its own run's lock (`settleLinked`).
      out.push({ type: "linked", runId: row.id });
      // A Stem Job's conflicts it didn't decide are the owner's again, however it ended; its merged values wait in one Inbox Approval.
      const approval = row.trigger.type === "stem" ? await closeStemJob(tx, row.id) : null;
      // A reading of release notes says what it found, however it ended.
      if (row.trigger.type === "notes")
        for (const q of await closeNotesJob(tx, row.id, row.trigger.readingId, status, stop)) out.push({ type: "question", question: questionView(q) });
      if (approval) out.push({ type: "question", question: questionView(approval) });
    }
  }

  /**
   * A step, and its run, wait while one of their questions is pending (a checkpoint's is its root's, and one asked apart holds
   * nothing, `tools/ask-later.ts`) or while it has an open wait (`engine/waits.ts`); a step waiting holds no slot.
   */
  private async syncWaiting(tx: Tx, stepId: string, runId: string, out: Out[]) {
    expectRunLocked(tx, runId);
    const pending = async (column: typeof questions.stepRunId | typeof questions.runId, id: string) => {
      const [row] = await tx
        .select({ n: count() })
        .from(questions)
        .where(and(eq(column, id), eq(questions.status, "pending"), isNull(questions.rootId), eq(questions.apart, false)));
      const [open] = await tx
        .select({ id: waits.id })
        .from(waits)
        .where(and(eq(column === questions.stepRunId ? waits.stepRunId : waits.runId, id), eq(waits.state, "waiting")))
        .limit(1);
      return (row?.n ?? 0) > 0 || !!open;
    };
    const stepStatus = (await pending(questions.stepRunId, stepId)) ? "waiting" : "running";
    const [step] = await tx
      .update(stepRuns)
      .set({ status: stepStatus, idleSince: stepStatus === "running" ? sql`case when ${stepRuns.turnStatus} = 'idle' then now() end` : null })
      .where(and(eq(stepRuns.id, stepId), inArray(stepRuns.status, ACTIVE_STEP), sql`${stepRuns.status} <> ${stepStatus}`))
      .returning();
    if (step) out.push({ type: "step", step: stepView(step) });
    if (stepStatus === "waiting") {
      const [held] = await tx
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.id, stepId), eq(stepRuns.status, "waiting"), eq(stepRuns.working, true)));
      if (held) await release(tx, held, out, this.refused);
    }
    const runStatus = (await pending(questions.runId, runId)) ? "waiting" : "running";
    const [run] = await tx
      .update(runs)
      .set({ status: runStatus })
      .where(and(eq(runs.id, runId), inArray(runs.status, ACTIVE_RUN), sql`${runs.status} <> ${runStatus}`))
      .returning();
    if (run) out.push({ type: "run", run: runView(run) });
    // A Job's run turning `waiting` (not each question: those have rows of their own). A wait writes its own as it is made (`waitFor`).
    if (run?.status === "waiting" && run.source === "agent") {
      const [asked] = await tx
        .select({ id: questions.id })
        .from(questions)
        .where(and(eq(questions.runId, runId), eq(questions.status, "pending"), isNull(questions.rootId), eq(questions.apart, false)))
        .orderBy(desc(questions.createdAt))
        .limit(1);
      const [wait] = asked
        ? []
        : await tx
            .select({ id: waits.id })
            .from(waits)
            .where(and(eq(waits.runId, runId), eq(waits.state, "waiting")));
      if (!wait)
        await recordAudit(tx, {
          workspaceId: run.workspaceId,
          ownerId: run.ownerId,
          actor: { type: "job", runId },
          agentId: run.agentId,
          jobId: runId,
          action: "job.waiting",
          resource: { type: "job", id: runId },
          details: asked ? { questionId: asked.id } : {},
        });
    }
  }

  /** `attentionChanged` for the person of the run `runId`. */
  private tellPerson(runId: string): Promise<void> {
    return inRunScope(this.db, runId, () => this.db.select({ workspaceId: runs.workspaceId, ownerId: runs.ownerId }).from(runs).where(eq(runs.id, runId)))
      .then(([row]) => {
        if (row?.ownerId) this.attentionChanged(row.workspaceId, row.ownerId);
      })
      .catch((err: unknown) => logError("attention change lost", err, { ref: runId }));
  }

  private publish(out: Out[]) {
    // An ended step streams no more: its copy of the text goes.
    for (const e of out) if (e.type === "step" && !OPEN_STEP.includes(e.step.status)) this.streamed.delete(e.step.id);
    for (const e of out) {
      // A step handed a slot does what it waited to do (`handOver`).
      // In the scope of the run that goes on, not of whatever finished (`inRunScope`).
      if (e.type === "slot")
        this.keep(
          inRunScope(this.db, e.runId, () => this.handOver(e.stepId)).catch((err: unknown) => logError("slot hand-over failed", err, { ref: e.stepId })),
        );
      else if (e.type === "job") {
        const started = this.announceCheckpoints().then(() => inRunScope(this.db, e.runId, () => this.continueRun(e.runId)));
        this.keep(started.catch((err: unknown) => logError("consulted Job start failed", err, { ref: e.runId })));
      } else if (e.type === "nextCase") {
        const { runId, agentId } = e;
        // Two that ended at once may both find the same one: it starts once (`openSession`).
        const next = inRunScope(this.db, runId, () => currentCaseRun(this.db, agentId)).then((id) => id && this.publish([{ type: "job", runId: id }]));
        this.keep(next.then(() => undefined).catch((err: unknown) => logError("next case start failed", err, { ref: runId })));
      } else if (e.type === "end") this.endSessions(e.steps);
      else if (e.type === "linked") this.keep(this.settleLinked(e.runId).catch((err: unknown) => logError("linked waits failed", err, { ref: e.runId })));
      else if (e.type === "reached") {
        const { runId, workspaceId, budgets, need } = e;
        const told = inRunScope(this.db, runId, () =>
          this.db.transaction(async (tx) => {
            for (const b of budgets) await recordReached(tx, workspaceId, b, need, { runId });
          }),
        ).then(() => this.questionChanged(workspaceId));
        this.keep(told.catch((err: unknown) => logError("budget.reached failed", err, { ref: runId })));
      } else if (e.type === "attention") this.attentionChanged(e.workspaceId, e.ownerId);
      else if (e.type === "checkStop") this.stopCheck(e.runnerId, e.requestId);
      else if (e.type === "runnerRevoked") this.revokedRunner(e.runnerId, e.scope);
      else if (e.type === "consults")
        this.keep(
          inRunScope(this.db, e.runId, () => this.consults.openWaitingConsults([e.runId])).catch((err: unknown) =>
            logError("waiting consults failed", err, { ref: e.runId }),
          ),
        );
      else this.events.publish(runOf(e), e);
    }
    // A run that failed by itself needs its person: their streams, read in the run's own scope.
    for (const e of out)
      if (e.type === "run" && e.run.status === "failed" && !stoppedByHand(e.run)) {
        this.keep(this.tellPerson(e.run.id));
      }
    // Each question's workspace, read by its run under SYSTEM: the caller may be another workspace's Job or the scheduler.
    const runIds = [...new Set(out.flatMap((e) => (e.type === "question" ? [e.question.runId] : [])))];
    if (runIds.length === 0) return;
    const told = inScope(SYSTEM, () => this.db.selectDistinct({ id: runs.workspaceId }).from(runs).where(inArray(runs.id, runIds)))
      .then((rows) => rows.forEach((w) => this.questionChanged(w.id)))
      .catch((err: unknown) => logError("question change lost", err));
    this.keep(told);
  }
}

/** What a runner's `MODEL_KEY_REFUSED` says to people, with the runner's name; null for any other error. */
async function keyRefused(tx: Tx, step: StepRow, said: string): Promise<string | null> {
  const provider = (["anthropic", "openai"] as const).find((p) => MODEL_KEY_REFUSED[p] === said);
  if (!provider || !step.runnerId) return null;
  const [runner] = await tx.select({ name: runners.name }).from(runners).where(eq(runners.id, step.runnerId));
  return runner ? stored("engine.fail.modelKeyRefused", { runner: runner.name, provider }) : null;
}

/** A call whose CLI says that what it starts outlives it. */
const inBackground = ({ args }: Extract<HarnessEvent, { type: "tool" }>) => !!args?.some((a) => a.name === "run_in_background" && a.value === "true");

/** A runner session's start, numbered and not received yet. */
const startOnItsWay = (step: StepRow) => ACTIVE_STEP.includes(step.status) && step.startInput !== null && !step.startDeliveredAt;

/**
 * A runner's CLI session's step, as its usage is metered; null for a cloud one (`CloudRunner` meters its own calls).
 * A personal one's calls are its placement's subscriber's and enrollment's: placed once, never switched, so a report
 * that comes late still names the enrollment that served it, replaced since or not.
 */
function cliStep(step: StepRow): CliStep | null {
  if (!step.harness || isCloud(step.harness) || !step.harnessId) return null;
  const p = step.placement;
  return {
    id: step.id,
    harnessId: step.harnessId,
    kind: step.harness.kind,
    ...(p?.kind === "personal" ? { personal: { userId: p.actorId, enrollmentId: p.enrollmentId } } : {}),
  };
}
/** What `waitFor` did: made a wait (its id), met at once (an event wait kept as met: its id, and what the agent is told), or none. */
export type Waited = { outcome: "waiting" | "met" | "full" | "none"; id?: string; text?: string };
