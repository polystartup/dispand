import { invokedSnapshot } from "../assistant/invoke.ts";
import type { CloudEvent } from "../messages/record-result.ts";
import { offerForQuestion, remember, toolAnswerPermission } from "../agents/remember.ts";
import { EventPublisher } from "@orpc/server";
import { type Answer, type AskTarget, type Grant, GRANT_ENDED, type HarnessEvent, type QuestionPayload, storable, TEXT } from "@dispand/runner-protocol";
import { and, asc, count, desc, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, lte, notExists, or, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { prepared } from "../db/prepared.ts";
import { eachScope, inRunScope, inScope, refusalOf, refuses, SYSTEM } from "../db/scope.ts";
import { organizationRefusal } from "../workspace/gate.ts";
import {
  ACTIVE_RUN,
  activeRun,
  handedStep,
  consultToOpen,
  heldStep,
  heldWork,
  idleChat,
  lapsedEscalation,
  limitHeldStep,
  pendingChat,
  queuedStep,
  queuedWithRoom,
  recoverScopes,
  redrainScopes,
  sessionlessEnded,
  unansweredConsult,
  waitingConsult,
} from "./discovery.ts";
import { ownInbox } from "../questions/own-inbox.ts";
import { storableText } from "../text.ts";
import {
  agents,
  attachments,
  audit,
  chatQueue,
  eventFires,
  events,
  harnesses,
  runners,
  messages,
  pollItems,
  questions,
  roots,
  runs,
  spendingLimits,
  stepRuns,
  triggers,
  workflows,
  workflowVersions,
  workspaces,
  type AgentSnapshot,
  type AnsweredBy,
  type Route,
  type EventActor,
  type JobCause,
  type MessageFile,
  type QueueClass,
  type RootKind,
  type RunTrigger,
  type TurnStatus,
} from "../db/schema.ts";
import { PendingAction } from "../db/jsonb.ts";
import { newId } from "../ids.ts";
import { errorKind, logError } from "../log.ts";
import type { DataEvents } from "../data/events.ts";
import { loadTableSchemas } from "../data/tables.ts";
import { takeChatFiles } from "../data/files.ts";
import { loadToolSchemas, noToolSteps, type ToolExecutor } from "../tools/executor.ts";
import { tableIdsOf } from "../workflows/data-steps.ts";
import { deriveExpectedOutputs } from "../workflows/derive.ts";
import { loopOf, nodesOf, type WorkflowDef, type WorkflowNode } from "../workflows/model.ts";
import { toolIdsOf } from "../workflows/tool-steps.ts";
import { CLOUD_SOURCE, type Harness, type HarnessAdapter, type InterruptOutcome, isCloud, type Renumber, type StartParams } from "./harness.ts";
import type { HeldSession } from "../runners/hub.ts";
import type { PlaceGate, PlaceWork } from "./places.ts";
import { runDataStep } from "./data-step.ts";
import { sessionTooling } from "./tooling.ts";
import { runnerGrantCurrent } from "../platform/exposed.ts";
import { annotate, currentTraceId, emitLog, inJobTrace, markSpan, meter, recordError, spanEvent, tracer, withJob } from "../telemetry/index.ts";
import { REQUEST_APPROVAL } from "../cloud/builtins.ts";
import { attachProposal, settleProposal, withdrawProposal } from "../platform/proposals.ts";
import { scopeOf } from "../platform/rights.ts";
import { issueJobToken } from "../platform/token.ts";
import type { SecretBox } from "../secrets.ts";
import { consultOutputs, jobDef, jobSystemPrompt } from "./job-def.ts";
import { closeStemJob, PLUGIN_UPDATE } from "../plugins/resolve.ts";
import { agentName, consultEnd, consultProblem, deliveryProblem, failed, lockConsults } from "./consults.ts";
import { nextActions, outputsFor, toolValues, valuesFor } from "./next-actions.ts";
import { consultRights, type ConsultEntry } from "../agents/consults.ts";
import { escalationRights } from "../agents/escalations.ts";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import { next, take, type Refused } from "./slots.ts";
import { checkpointOf, newRoot, pause, pausedGauge, refusedRun, ROOT_STOPPED, rootGoing } from "./roots.ts";
import { recordInteraction, recordInteractions } from "./interactions.ts";
import { recordJobEvent } from "./jobs-events.ts";
import { recordAudit, recordAuditAfter } from "../audit/record.ts";
import { checkGrant, checkPlacement, endStepGrants, issueGrant, type Paused, stepGrant } from "../runners/grants.ts";
import type { AuditActor, AuditDetails } from "../audit/model.ts";
import { message, plainText, stored } from "../messages/index.ts";
import {
  awaitsConsentOf,
  type MessageRow,
  messageView,
  type Out,
  isRunBound,
  type QuestionRow,
  questionView,
  runBound,
  queuedView,
  continuationNode,
  type RowEvent,
  type RunEvent,
  type RunRow,
  runView,
  type StepRow,
  stepView,
} from "./views.ts";
import { answerText, earlierConversation, resumePrompt } from "./answers.ts";
import { othersValues, renderPrompt } from "./prompt-data.ts";
import { EngineError, RUN_ENDED, RUNNER_REVOKED, STATE_UNREADABLE, STOPPED, stoppedByHand, TOOL_RESTARTED } from "./errors.ts";
import { attentionKey } from "../jobs/failures.ts";
import { runIssues, startProblem } from "./problems.ts";
import { retryPollItem } from "./poll-retry.ts";
import {
  agentHarnesses,
  defOf,
  deliveredTranscript,
  expectRunLocked,
  lockRoot,
  lockAgents,
  lockFires,
  lockRootOf,
  lockRun,
  lockRuns,
  lockTriggers,
  openIteration,
  pushStep,
  release,
  rootGoingLocked,
  skip,
  startLoop,
  undeliveredMessages,
} from "./step-rows.ts";
import { lostScope, withMemory } from "./job-reads.ts";
import { runnerForRun, sessionHarness, sessionSource } from "./session-harness.ts";
import { addresseeOf } from "./addressee.ts";
import { answerBy, answererHolds, firstHop, nextMove, qualifies, REFUSED_TEXT } from "./routing.ts";
import {
  ACTIVE_STEP,
  endStep,
  followHarness,
  followUnseen,
  movedRunner,
  OPEN_STEP,
  reopen,
  replaceSession,
  startUnseen,
  transcriptGone,
} from "./step-lifecycle.ts";
import { addPart, foldParts, lastOfStep, MAX_MESSAGE_TEXT, messageText, StreamedCopies, wholeText } from "./message-parts.ts";
import { answerWithoutWords } from "../retention/words.ts";
import { budgetHolds, callHeld, type Held, type Hold, heldBy } from "../spending/holds.ts";
import { type CliStep, countHold, recordReport } from "../spending/cli.ts";
import {
  byOf,
  type HeldBy,
  recordJobLimitReached,
  sameBy,
  subjectKey,
  recordPaused,
  recordReached,
  recordResumed,
  type ResumedWhy,
} from "../spending/audit.ts";
import { closeRelieved } from "../spending/items.ts";
import { callCost, decide, type Gate, type HeldCall, jobLimitOf } from "../spending/reservations.ts";
import { agentNameOf, type Applying, exceeds, stepOf } from "../spending/scopes.ts";

const traces = tracer("engine");
const counts = meter("engine");

/** Why a Job was stopped, as its `job.failed` Audit row says: a person, a declined checkpoint, a consult taken back. */
type StopReason = "stopped" | "stopped-checkpoint" | "consult-revoked";

/** What a decision made in a session's write turn leaves to do once out of it: work that may enter that turn again. */
type After = (() => Promise<void>) | void;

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

/** Who made a Job, for its `job.created` row: the person who started it, the asking Job of a consult, else its agent, fired unattended. */
function creatorOf(ownerId: string | null, agentId: string, cause: JobCause): AuditActor {
  if (cause.kind === "consult") return { type: "job", runId: cause.jobId };
  if ((cause.kind === "user" || cause.kind === "stem") && ownerId) return { type: "user", userId: ownerId };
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
/** Events after which a chat may be idle, its queue to drain. */
const SETTLING = new Set<HarnessEvent["type"]>(["turn-end", "steer-result", "interrupt-result", "session-ended", "result", "outputs-accepted", "error"]);

/** The run an event is about, which `publish` sends it to. */
function runOf(e: RowEvent): string {
  if (e.type === "run") return e.run.id;
  if (e.type === "step") return e.step.runId;
  if (e.type === "message") return e.message.runId;
  if (e.type === "queued") return e.queued.runId;
  return e.question.runId;
}

/**
 * Whether the step's session may get answers and chat messages now: it holds a slot (or has no
 * harness to charge). Every path that sends them to a session it may not have reached goes
 * through here; what may not go stays undelivered, sent when the step is handed a slot (`handOver`).
 */
function holdsSlot(step: Pick<StepRow, "working" | "harnessId">): boolean {
  return step.working || !step.harnessId;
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

/** A slot handed to resume the step's session (`pending_action`), not a pause's. */
const resumeHanded = () => sql`${stepRuns.pendingAction}->>'kind' = 'resume' and ${stepRuns.pendingAction}->'paused' is null`;
/**
 * What a resume's start consumes as it is numbered: a slot handed for it, or a limit's mark its caller found no longer
 * holding it (asked while the mark is there: a limit per Job is read only then). A personal step's pause stays.
 */
const resumeOwned = () =>
  sql`${stepRuns.pendingAction}->>'kind' = 'resume' and coalesce(${stepRuns.pendingAction}->>'paused', 'none') in ('none', 'budget', 'jobLimit')`;

/** A session's turn under way: running on its slot, nothing handed to it still to do. All of a run that has ended that goes on (`closeEnded`). */
function turnUnderWay(step: StepRow): boolean {
  return step.status === "running" && !!step.sessionId && holdsSlot(step) && !step.pendingAction;
}

/**
 * The consulted agent of a consult row, for its Audit rows: its id only when it names an agent of
 * the asking run's workspace, since the asking agent wrote it.
 */
async function consultedAgent(tx: Tx, q: QuestionRow): Promise<{ agentId?: string }> {
  if (q.payload.kind !== "consult") return {};
  const [row] = await tx
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(runs, and(eq(runs.id, q.runId), eq(runs.workspaceId, agents.workspaceId)))
    .where(eq(agents.id, q.payload.agentId));
  return row ? { agentId: row.id } : {};
}

/** The run's person, read now: whom its Job acts for, or null for a run no person started. */
async function personOf(tx: Tx, runId: string): Promise<string | null> {
  const [run] = await tx.select({ ownerId: runs.ownerId }).from(runs).where(eq(runs.id, runId));
  return run?.ownerId ?? null;
}

/** A question as it is stored: an ask's `to` is the Job's input to routing, never kept (`ask.ts`). */
function withoutTo(payload: QuestionPayload): QuestionPayload {
  return payload.kind === "choice" && payload.to !== undefined ? { kind: "choice", questions: payload.questions } : payload;
}

/** Who a chat message is from: the run's person, until a message names its sender. A run with none takes no message yet. */
async function senderOf(tx: Tx, runId: string): Promise<string> {
  const person = await personOf(tx, runId);
  if (!person) throw new EngineError("CLOSED", message("auth.ownerOnly"));
  return person;
}

/** A consult ended, in `tx`: how, and how long its asker waited (never its question or its answer). `by`: the consulted Job that answered. */
async function consultEnded(tx: Tx, q: QuestionRow, outcome: "answered" | "refused" | "failed" | "stopped", by?: AnsweredBy | null) {
  await recordAudit(tx, {
    ownerId: q.ownerId,
    actor: { type: "job", runId: by?.type === "agent" ? by.runId : q.runId },
    jobId: q.runId,
    action: "consult.ended",
    resource: { type: "consult", id: q.id },
    result: outcome === "answered" ? "ok" : outcome === "refused" ? "refused" : "failed",
    details: {
      ...(await consultedAgent(tx, q)),
      ...(q.consultRunId ? { consultedJobId: q.consultRunId } : {}),
      outcome,
    },
  });
  counts.counter("dispand.consults.ended").add(1, { "dispand.consult.outcome": outcome });
  counts
    .histogram("dispand.consult.wait", { unit: "ms", description: "From a consult to its answer, or its end" })
    .record(Date.now() - q.createdAt.getTime(), { "dispand.consult.outcome": outcome });
}

/** The agents `entries` names that `agentId` may still consult (`consultRights`), as `ask` lists them, with their names and descriptions as they are now. */
async function agentTargets(db: Db, entries: ConsultEntry[], agentId: string): Promise<AskTarget[]> {
  const then = new Set(entries.map((e) => e.agentId));
  return (await consultRights(db, agentId)).filter((a) => then.has(a.id)).map(({ id, name, description }) => ({ kind: "agent", id, name, description }));
}

/** The people `entries` names that `agentId` may still ask (`escalationRights`), as `ask` lists them, with their names and profiles as they are now. */
async function escalationTargets(db: Db, entries: { userId: string }[], agentId: string): Promise<AskTarget[]> {
  const then = new Set(entries.map((e) => e.userId));
  return (await escalationRights(db, agentId))
    .filter((p) => then.has(p.id))
    .map(({ id, name, description }) => ({ kind: "person", id, name, description: description ?? "" }));
}

/** The key of `Engine.questionChanges` that hears every workspace's changes: no workspace id can equal it. */
export const ANY_WORKSPACE: unique symbol = Symbol("any workspace");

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
   * streams alone, under `attentionKey`, when a failure of theirs comes or is acknowledged.
   */
  readonly questionChanges = new EventPublisher<Record<string | typeof ANY_WORKSPACE, true>>({ maxBufferedEvents: 1 });
  /** Tool calls under way (`tool:`): never two at once. */
  private readonly inFlight = new Set<string>();
  /** Per step, its sender's passes under way (`deliver`, `ask`): one at a time, and one asked for meanwhile runs after. */
  private readonly senders = new Map<string, Sender>();
  /**
   * Per session, its last write asked for (`inTurn`): its starts and its inputs, each numbered and written once
   * the one before it settled, so the wire carries them in the order they were decided. Every start of it is
   * decided there too, on its step read again (`launch`, `resume`, `reconcile`).
   */
  private readonly writes = new Map<string, Promise<unknown>>();
  /** By step, what its sender waits for to go again (`later`): a runner's catch-up. One wait each. */
  private readonly waitingOn = new Map<string, Promise<unknown>>();
  /** Starts and deliveries running without being awaited, until they settle: `stop()` waits for them. */
  private readonly background = new Set<Promise<void>>();
  /** Aborted by `stop()`: tool calls under way are cut, and their steps left for `recover` to fail. */
  private readonly stopping = new AbortController();
  /** The Tool step calls under way, by step id: `stopRun` cuts its run's. */
  private readonly toolCalls = new Map<string, AbortController>();
  /** Checkpoint Approvals asked in transactions not known to have committed, with when: `announceCheckpoints` publishes those that did. */
  private readonly checkpointed = new Map<string, number>();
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
      recover(going: (runId: string) => Promise<boolean>): Promise<string[]>;
      resumeQueued?(sessionId: string): void;
      close?(): Promise<void>;
      connection?: string;
    },
    /** Where data steps publish the rows they write (`rows.stream`). */
    private readonly dataEvents?: DataEvents,
    /** Runs Tool steps (`connectorToolExecutor`); without one, they fail. */
    private readonly toolSteps: ToolExecutor = noToolSteps,
    /** Seals each Job's token; without one, Jobs get no token (and no Job endpoint). */
    private readonly secrets?: SecretBox,
    /** Asked before work on a step's place (`PlaceGate`); without one, nothing is asked. */
    private readonly gate?: PlaceGate,
  ) {}

  /**
   * Whether the gate admits `work` on the step's place, counting a refusal. Called only when there
   * is a gate (`this.gate && ...`): without one, no path awaits anything more than before.
   */
  private async admits(work: PlaceWork, step: { id: string; sessionId: string | null }): Promise<boolean> {
    if (await this.gate!.admits(work, { stepId: step.id, sessionId: step.sessionId })) return true;
    counts.counter("dispand.engine.gate_refusals").add(1, { "dispand.gate.work": work });
    return false;
  }

  /** Whether the install refuses an organization now, counted (`organizationRefusal`); null when it refuses none. */
  private get refused(): Refused {
    return refuses(this.db) ? (organizationId) => !!organizationRefusal(this.db, organizationId, "work") : null;
  }

  /** Revoke grants in every live session of this agent, including workflow steps. */
  async narrowSessions(agentId: string, db: Db = this.db, runId?: string): Promise<void> {
    const sessions = await db
      .select({ sessionId: stepRuns.sessionId })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(
        and(inArray(runs.status, ACTIVE_RUN), inArray(stepRuns.status, ACTIVE_STEP), isNotNull(stepRuns.sessionId), runId ? eq(runs.id, runId) : undefined),
      );
    for (const { sessionId } of sessions) {
      if ((await sessionTooling(db, sessionId!)).agentId === agentId) await this.adapter.narrowPermissions?.(sessionId!, db);
    }
    spanEvent("session.permissions.narrowed", { "agent.id": agentId });
  }

  /** Workspace changes revoke grants for explicit and conversation-only tool holders alike. */
  async narrowWorkspaceSessions(workspaceId: string, db: Db = this.db): Promise<void> {
    const held = await db.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId));
    for (const agent of held) await this.narrowSessions(agent.id, db);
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
        const row = await this.inTurn(step.sessionId!, () =>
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
        this.publish(out);
      });
    return followed;
  }

  /** Starts a run of the workflow's current version, as `startedBy` (the workflow's creator by default), and returns its id. */
  async startRun(workflowId: string, startedBy?: string): Promise<string> {
    const runId = await this.db.transaction((tx) => this.createRun(tx, workflowId, { type: "manual" }, startedBy));
    await this.continueRun(runId);
    return runId;
  }

  /**
   * Inserts a run of the workflow's current version and its steps, in `tx`, without starting
   * anything: `continueRun` does once `tx` commits (or `recover`, after a restart). The run is
   * `startedBy`'s, or, started by its schedule, the workflow's creator's.
   */
  async createRun(tx: Tx, workflowId: string, trigger: RunTrigger, startedBy?: string): Promise<string> {
    // Shared with other starts, exclusive with a delete: the run never outlives its workflow.
    const [workflow] = await tx.select().from(workflows).where(eq(workflows.id, workflowId)).for("share");
    // A deleted workflow (archived) never runs again.
    if (!workflow || workflow.archivedAt) throw new EngineError("NOT_FOUND", message("workflows.notFound"));
    const [version] = await tx
      .select({ def: workflowVersions.def })
      .from(workflowVersions)
      .where(and(eq(workflowVersions.workflowId, workflowId), eq(workflowVersions.version, workflow.currentVersion)));
    const def = version!.def;
    const [issue] = await runIssues(tx, workflow.workspaceId, def);
    if (issue) throw new EngineError("INVALID", message(issue.message.key, issue.message.values));
    const runId = newId("run");
    const ownerId = startedBy ?? workflow.ownerId;
    await tx.insert(runs).values({
      id: runId,
      workspaceId: workflow.workspaceId,
      ownerId,
      workflowId,
      version: workflow.currentVersion,
      status: "running",
      trigger,
      traceId: currentTraceId() ?? null,
    });
    counts.counter("dispand.runs.created").add(1, { "dispand.run.source": "workflow", "dispand.run.trigger": trigger.type });
    // A loop's body gets its rows when each iteration opens.
    const top = nodesOf(def).filter((n) => n.loopId === undefined);
    const harnessOf = await agentHarnesses(tx, workflow.workspaceId, top);
    await tx.insert(stepRuns).values(top.map((n) => ({ id: newId("step"), runId, nodeId: n.id, harnessId: harnessOf(n), status: "pending" as const })));
    return runId;
  }

  /** Starts a Job of the owner's trigger (a manual start) and returns its id. */
  async startJob(triggerId: string, ownerId: string, timezone?: string, skillId?: string): Promise<string> {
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
        cause: { kind: "user", depth: 0 },
        firing: { type: "manual", ...(timezone ? { timezone } : {}) },
      });
      if (skillId) {
        const [run] = await tx.select().from(runs).where(eq(runs.id, id));
        if (!run?.snapshot || run.def?.trigger.field.type !== "chat") throw new EngineError("INVALID", message("engine.skillChatOnly"));
        const selected = await invokedSnapshot(tx, run.workspaceId, run.snapshot, skillId);
        await tx.update(runs).set({ snapshot: selected.snapshot }).where(eq(runs.id, id));
      }
      return id;
    });
    await this.announceCheckpoints();
    await this.continueRun(runId);
    return runId;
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
      this.publish([{ type: "question", question: questionView(runBound(q)) }]);
    }
    for (const [id, at] of this.checkpointed) if (Date.now() - at > 60_000) this.checkpointed.delete(id);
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
  async createJob(
    tx: Tx,
    // The person the Job is started for; null when its trigger's creator was deleted.
    input: { ownerId: string | null; agentId: string; triggerId?: string; cause: JobCause; firing: RunTrigger; rootId?: string },
  ): Promise<string> {
    const { ownerId, agentId, triggerId, cause, firing } = input;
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
    if (firing.type === "consult" ? triggerId || !given : firing.type === "stem" ? !!triggerId : !trigger || !trigger.enabled)
      throw new EngineError("NOT_FOUND", message("triggers.notFound"));
    const root = given ?? (await lockJobRoot(await newRoot(tx, ownerId, agent.workspaceId, cause.kind === "stem" ? "user" : (cause.kind as RootKind), runId)));
    const rootId = root.id;
    // A Stem Job decides the fields handed to it and nothing else: no skill, tool, bundle, memory or consult, and one tool of Dispand's.
    const stem = firing.type === "stem";
    const { skills, tools } = stem ? { skills: [], tools: [] } : await skillsAndTools(tx, agentId);
    const snapshot: AgentSnapshot = {
      id: agent.id,
      name: agent.name,
      harnessId: agent.harnessId,
      systemPrompt: jobSystemPrompt(agent),
      ...(agent.model ? { model: agent.model } : {}),
      skills,
      tools: tools.map(({ toolId, name }) => ({ toolId, name })),
      bundles: stem ? [] : agent.bundles,
      // Read after the agent's lock: a save it waited for is seen whole.
      tables: stem ? [] : await scopeOf(tx, agentId),
      selfLearning: stem ? [] : agent.selfLearning,
      consults: stem ? [] : (await consultRights(tx, agentId)).map((a) => ({ agentId: a.id })),
      escalations: stem ? [] : (await escalationRights(tx, agentId)).map((p) => ({ userId: p.id })),
      ...(stem ? { only: ["plugin_decide"] } : {}),
      revision: agent.revision,
    };
    const def = jobDef({ agent: snapshot, trigger: trigger ?? null, stem });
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
      source: "agent",
      ...(token ? { tokenHash: token.hash, tokenSealed: token.sealed } : {}),
      version: 0,
      agentId,
      triggerId: triggerId ?? null,
      // Kept once the trigger is deleted: its calls still count toward its budget.
      jobTriggerId: trigger?.id ?? null,
      jobTriggerName: trigger?.name ?? null,
      def,
      snapshot,
      cause,
      rootId,
      status: "running",
      trigger: firing,
      traceId: span?.traceId ?? null,
      spanId: span?.spanId ?? null,
    });
    counts.counter("dispand.runs.created").add(1, { "dispand.run.source": "agent", "dispand.run.trigger": firing.type });
    await recordJobEvent(
      tx,
      { id: runId, workspaceId: agent.workspaceId, ownerId, agentId, triggerId: triggerId ?? null, cause, status: "running", rootId },
      "created",
    );
    const creator = creatorOf(ownerId, agentId, cause);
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
          agentName: agent.name,
          ...(trigger ? { triggerId: trigger.id, triggerName: trigger.name } : {}),
          rootId,
          causeKind: cause.kind,
          firing: firing.type,
          ...(cause.kind === "event" ? { eventId: cause.eventId } : {}),
        },
      }),
    );
    await tx
      .insert(stepRuns)
      .values(
        nodesOf(def).map((n) => ({ id: newId("step"), runId, nodeId: n.id, harnessId: n.agentId ? snapshot.harnessId : null, status: "pending" as const })),
      );
    const jobs = root.jobs + 1;
    const [counted] = await tx
      .update(roots)
      .set({ jobs, runId: root.runId ?? runId })
      .where(eq(roots.id, rootId))
      .returning();
    if (root.state === "going" && !root.dontAsk && jobs - root.countedFrom >= (await checkpointOf(tx, agent.workspaceId))) {
      this.checkpointed.set(await pause(tx, counted!, jobs, runId), Date.now());
    }
    return runId;
  }

  /**
   * Stops a run by hand: every step still open fails with `STOPPED` (a step that never started
   * too, so nothing of the run is left open), its pending questions expire, the run fails, and
   * its sessions are told to end. A stop that doesn't reach a runner is sent again when the
   * runner is back with the session (`reconcile`).
   */
  async stopRun(runId: string): Promise<void> {
    const out: Out[] = [];
    const sessions = await this.db.transaction(async (tx) => {
      const run = await lockRun(tx, runId);
      if (!run) throw new EngineError("NOT_FOUND", message("workflows.runNotFound"));
      if (!ACTIVE_RUN.includes(run.status)) throw new EngineError("CLOSED", message("engine.runOver"));
      return this.stopIn(tx, runId, out);
    });
    this.publish(out);
    this.endSessions(sessions);
    // Its queued messages can't go any more: they fail, saying so.
    for (const step of sessions) if (step.start?.interactive) await this.drainQueue(step.id);
  }

  /** Complete a quiet chat and retire its harness while the transcript is still resumable. */
  async settleIdleChats(): Promise<void> {
    const due = and(eq(stepRuns.status, "running"), lte(stepRuns.idleSince, new Date(Date.now() - 30 * 60_000)));
    const candidates = await inScope(SYSTEM, () => this.db.select({ id: stepRuns.id, runId: stepRuns.runId }).from(stepRuns).where(due));
    for (const { id, runId } of candidates)
      await inRunScope(this.db, runId, async () => {
        const out: Out[] = [];
        const eligible = and(eq(stepRuns.id, id), due, idleChat);
        const [candidate] = await this.db.select({ id: stepRuns.id }).from(stepRuns).where(eligible);
        if (!candidate) return;
        const settled = await this.db.transaction(async (tx) => {
          // The organization gate doesn't hold it: settling an idle chat ends work, it starts none.
          if (!(await rootGoingLocked(tx, runId, null))) return;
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
          await this.complete(tx, step, { result: reply?.text ?? "" }, out);
          await this.finishRun(tx, runId, "succeeded", null, out);
          return { step, run };
        });
        if (settled) {
          inJobTrace(settled.run, () => markSpan(traces, "engine.chat.idle-completed", { "dispand.run.id": runId, "dispand.step.id": id }));
          this.publish(out);
          this.endSessions([settled.step]);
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
          this.publish(out);
          await this.drainQueue(step.id);
          return { outcome };
        } finally {
          span.end();
        }
      },
    );
  }

  private async withdrawTurn(tx: Tx, step: StepRow, turnId: string, out: Out[]) {
    const [current] = await tx
      .update(stepRuns)
      .set({ interruptible: false })
      .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, step.sessionId!), eq(stepRuns.turnId, turnId), inArray(stepRuns.status, ACTIVE_STEP)))
      .returning();
    if (!current) return;
    out.push({ type: "step", step: stepView(current) });
    await this.expire(tx, eq(questions.stepRunId, step.id), out, "stopped");
    await this.syncWaiting(tx, step.id, step.runId, out);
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

  /** Fails every open step of the run, and the run, in `tx`; returns the steps, whose sessions end once it commits (`endSessions`). */
  private async stopIn(tx: Tx, runId: string, out: Out[], reason: StopReason = "stopped"): Promise<StepRow[]> {
    // Its caller locked it already, but a consult's, a root's or an agent's stop may not have its asker yet.
    await lockRun(tx, runId);
    const open = await tx
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), inArray(stepRuns.status, OPEN_STEP)));
    for (const step of open) await this.fail(tx, step, STOPPED, out, reason);
    // A run with no step open (between two steps) is closed here.
    await this.finishRun(tx, runId, "failed", STOPPED, out, reason);
    return open;
  }

  /**
   * The sessions of steps just stopped are told to end. One the process doesn't reach (it stops
   * first) is ended by its runner's next reconcile: no step still going waits on it.
   */
  private endSessions(sessions: StepRow[]) {
    for (const step of sessions) {
      // A Tool step's call under way is cut: it must not act after the stop.
      this.toolCalls.get(step.id)?.abort();
      if (ACTIVE_STEP.includes(step.status)) this.stopSessionsOf(step);
    }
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
      this.inTurn(sessionId, () => this.adapter.stop(sessionId, source))
        .then(() => undefined)
        .catch((err: unknown) => logError("session stop failed", err, { ref: sessionId })),
    );
  }

  /** Runs what is ready in the run (the trigger completes, first steps start). */
  async continueRun(runId: string): Promise<void> {
    await this.advance(runId);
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
        await this.hold(tx, chat.id, { kind: "deliver" }, out);
        return { row: row!, working: false, chat };
      }
      if (!chat.harnessId) return { row: row!, working: true, chat };
      const got = await this.takeChatSlot(tx, chat, out);
      return { row: row!, working: got === "working", chat };
    });
    this.publish(out);
    if ("skipped" in result) return { skipped: result.skipped };
    if ("queuedId" in result) return result;
    const { working, chat } = result;
    if (chat.resumeAfterSession || ("fresh" in result && result.fresh)) {
      // Kept, as an event's resume is (`applyEvent`): a queued message is sent from a session's event (`drainQueue`).
      this.keep(this.resume(chat));
      return { sent: true };
    }
    if (chat.sessionId) {
      if (working) this.ask(chat.id);
      return { sent: true };
    }
    if (result.restart) {
      if (result.previous.sessionId && result.previous.runnerId) this.stopSession(result.previous.sessionId, result.previous.runnerId);
      await this.advance(runId);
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
        await this.hold(tx, now.id, { kind: "deliver" }, late);
        return false;
      }
      return (await this.takeChatSlot(tx, now, late)) === "working";
    });
    this.publish(late);
    if (going) this.ask(now.id);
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
  private async drainQueue(stepId: string): Promise<void> {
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
          this.publish([{ type: "queued", queued: queuedView(failed) }]);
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
    this.publish(out);
    this.ask(chat.id);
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
    this.publish([{ type: "queued", queued: queuedView(item) }]);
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
    this.publish([{ type: "queued", queued: queuedView(item) }]);
  }

  /** A process-ended acknowledgement, or a hello without that process, releases its resume. */
  private async retired(sessionId: string, runnerId: string) {
    const rows = await this.db.transaction(async (tx) => {
      const ended = await tx
        .update(stepRuns)
        .set({ resumeAfterSession: { sessionId, ended: true } })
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
      for (const step of ended) if (step.sessionId === sessionId) await this.heldInputsBack(tx, step);
      return ended;
    });
    // Kept, as an event's resume is (`applyEvent`): a session's end comes as its event.
    for (const step of rows) this.keep(this.resume(step));
  }

  /**
   * A step handed a slot does what it waited to do (`pending_action`): its start goes as its run
   * advances; its waiting answers and messages go, or its lost session resumes. Cleared as it goes:
   * the rows it sends stay undelivered until they reach the session, and every reconcile of a
   * step holding a slot sends those again.
   */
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
        await this.hold(tx, step.id, { kind: "deliver" }, out, budget);
        return false;
      }
      const got = await this.takeChatSlot(tx, current, out);
      return got === "working";
    });
    this.publish(out);
    return working;
  }

  /** Cloud and native followups join the person's queue; audit only a new queue entry. */
  private async takeChatSlot(tx: Tx, step: StepRow, out: Out[]): Promise<"working" | "queued"> {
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

  private async handOver(stepId: string) {
    const [step] = await this.db.select().from(stepRuns).where(eq(stepRuns.id, stepId));
    if (!step?.working || !step.pendingAction) return;
    if (step.resumeAfterSession) return this.resume(step);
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
        if (!claimed || (await this.refusedForScope(claimed))) return;
        await this.launch(claimed.harness!, claimed.start!, claimed, undefined, true);
        this.ask(claimed.id);
        return;
      }
      return this.advance(step.runId);
    }
    if (!step.sessionId) return;
    // A personal step whose grant ended with its turn has no worker to take what waits: it starts a fresh one.
    const resumes = step.pendingAction.kind === "resume" || (step.placement?.kind === "personal" && !(await stepGrant(this.db, step.id)));
    const [claimed] = await this.db
      .update(stepRuns)
      .set({ pendingAction: null })
      .where(and(eq(stepRuns.id, stepId), isNotNull(stepRuns.pendingAction), inArray(stepRuns.status, ACTIVE_STEP)))
      .returning();
    if (!claimed?.sessionId) return;
    if (resumes) {
      const then = await this.inTurn(claimed.sessionId, () => this.resumeHere(claimed));
      await then?.();
    } else {
      this.ask(claimed.id);
      if (claimed.runnerId === CLOUD_SOURCE) this.cloud?.resumeQueued?.(claimed.sessionId);
    }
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
    this.settled(out);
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
    const due = (await this.db.select({ id: questions.id, runId: questions.runId, kind: questions.kind }).from(questions).where(lapsedEscalation(now))).filter(
      isRunBound,
    );
    for (const { id, runId } of due) {
      await inRunScope(this.db, runId, async () => {
        const out: Out[] = [];
        await this.runTx(runId, async (tx) => {
          const [row] = await tx
            .select()
            .from(questions)
            .where(and(eq(questions.id, id), lapsedEscalation(now)))
            .for("update");
          if (!row) return;
          const q = runBound(row);
          const lapsed = q.answerBy !== null && q.answerBy <= now;
          if (q.route) await this.moveOn(tx, { ...q, route: q.route }, { type: "scheduler" }, lapsed ? "timeout" : "notAllowed", out, now);
          // Its addressee was deleted or archived: to whom the Job's questions go now, if anyone is left.
          else if (!(await this.readdress(tx, q, out))) return;
          moved++;
        });
        this.settled(out);
      });
    }
    return moved;
  }

  /** A pending question with no route whose addressee was deleted, locked in `tx`: to whom its run's questions go (`addresseeOf`). */
  private async readdress(tx: Tx, q: QuestionRow, out: Out[]): Promise<boolean> {
    // An organization whose owner was deleted has no one to ask: the question waits, and the tick goes on.
    const to = await addresseeOf(tx, q.runId).catch((err: unknown) => void logError("question.readdress failed", err, { ref: q.id }));
    if (!to) return false;
    const [moved] = await tx.update(questions).set({ ownerId: to, addresseeId: to }).where(eq(questions.id, q.id)).returning();
    await recordAudit(tx, {
      ownerId: to,
      actor: { type: "scheduler" },
      jobId: q.runId,
      action: "question.rerouted",
      resource: { type: "question", id: q.id },
      details: { to, reason: "not_allowed" },
    });
    counts.counter("dispand.questions.rerouted").add(1, { "dispand.question.reroute": "not_allowed" });
    out.push({ type: "question", question: questionView(runBound(moved!)) });
    return true;
  }

  /** `checkEscalation` on a pending question already locked in `tx`: its addressee now, or null once it no longer waits. */
  private async checkLocked(tx: Tx, q: QuestionRow, actor: AuditActor, out: Out[]): Promise<string | null> {
    if (!q.route || (await qualifies(tx, q))) return q.addresseeId;
    return this.moveOn(tx, { ...q, route: q.route }, actor, "notAllowed", out);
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
    actor: AuditActor,
    left: NonNullable<Route["left"]>,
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
    const [settled] = await tx
      .update(questions)
      .set({ status: "answered", answer, answeredAt: new Date(), answeredBy: { type: "nobody" }, answerBy: null })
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

  /** Records the owner's answer (once) and sends it to the session. */
  async answer(questionId: string, answer: Answer, by?: AnsweredBy): Promise<void> {
    await this.answerable(questionId, answer, by);
    const out: Out[] = [];
    const settled = await this.db.transaction(async (tx) => {
      // Its run before the question: the order a stop takes them in (`lockRun`).
      await this.lockAsker(tx, questionId, answer.kind === "permission" && !!answer.remember);
      // Check at use, in the transaction that records the answer: a person answers an escalation
      // only while it is theirs and they may still be asked; otherwise it moves on, and the answer is refused.
      if (by?.type === "user") {
        const [locked] = await tx
          .select()
          .from(questions)
          .where(and(eq(questions.id, questionId), eq(questions.status, "pending")))
          .for("update");
        if (locked?.route && (await this.checkLocked(tx, runBound(locked), { type: "user", userId: by.userId }, out)) !== by.userId)
          return { refused: true as const };
      }
      const recorded = await this.recordAnswer(tx, questionId, answer, by);
      if (!recorded) return undefined;
      const { q, actor } = recorded;
      // A checkpoint's Approval: no session waits on it, its root does.
      if (q.rootId) {
        out.push({ type: "question", question: questionView(q) });
        return { q, step: null, root: await this.settleRoot(tx, q, answer, actor) };
      }
      await this.grantFromAnswer(tx, q, answer, by);
      return { q, step: await this.toSession(tx, q, out) };
    });
    if (settled && "refused" in settled) {
      this.settled(out);
      throw new EngineError("NOT_FOUND", message("questions.notFound"));
    }
    const { q, step } = settled ?? {};
    const root = settled && "root" in settled ? settled.root : undefined;
    if (!q) throw new EngineError("NOT_PENDING", message("questions.answer.notPending"));
    await this.answered(q);
    this.publish(out);
    if (step && (!this.gate || (await this.admits("flush", step)))) this.ask(step.id);
    if (root?.stopped) {
      for (const events of root.stopped.outs.values()) this.publish(events);
      this.endSessions(root.stopped.sessions);
    }
    if (root?.goOn) await this.goOn(root.goOn);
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
  private async recordAnswer(tx: Tx, questionId: string, answer: Answer, by?: AnsweredBy) {
    const [row] = await tx
      .select()
      .from(questions)
      .where(and(eq(questions.id, questionId), eq(questions.status, "pending")))
      .for("update");
    if (!row) return undefined;
    const pending = runBound(row);
    // Its run's content retention removed (a checkpoint's Approval outlives its run): its decision, no words.
    const [run] = await tx.select({ removed: runs.contentRemovedAt }).from(runs).where(eq(runs.id, pending.runId));
    if (run?.removed) answer = answerWithoutWords(answer);
    if (
      answer.kind === "permission" &&
      answer.decision === "allow-always" &&
      (pending.remember || (pending.payload.kind === "permission" && pending.payload.toolName.startsWith("mcp__")))
    )
      throw new EngineError("INVALID", message("questions.answer.chooseScope"));
    if (answer.kind === "permission" && answer.remember) {
      if (answer.decision === "allow-always" || !by || !(await remember(tx, { questionId, decision: answer.decision, scope: answer.remember, by })))
        throw new EngineError("INVALID", message("questions.answer.cannotRemember"));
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
          ? by
          : q.ownerId
            ? { type: "user", userId: q.ownerId }
            : { type: "job", runId: q.runId };
    await recordInteraction(tx, q, "answered", actor);
    return { q, actor };
  }

  /** What a session's answer grants, in `tx`, before it goes to the session: a proposal's items. */
  private async grantFromAnswer(tx: Tx, q: QuestionRow, answer: Answer, by?: AnsweredBy) {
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
      await this.narrowSessions(q.remember.subject.agentId, this.db, q.answer.remember === "run" ? q.runId : undefined);
  }

  /**
   * An answer was recorded, in `tx`: the step stops waiting when nothing else of it is pending, and
   * its session goes back to work once it holds a slot. Until then, and while another question is
   * pending, the answers given stay undelivered. Returns the step when it holds one now: its
   * answers go once `tx` commits.
   */
  private async toSession(tx: Tx, q: QuestionRow, out: Out[]): Promise<StepRow | null> {
    out.push({ type: "question", question: questionView(q) });
    await this.syncWaiting(tx, q.stepRunId!, q.runId, out);
    const [step] = await tx.select().from(stepRuns).where(eq(stepRuns.id, q.stepRunId!));
    if (step?.status !== "running" || !step.sessionId) return null;
    // Its root paused at a checkpoint: the answer is kept, and goes once the root goes on.
    if (!(await rootGoing(tx, step.runId, this.refused, step.id))) {
      await this.hold(tx, step.id, { kind: "deliver" }, out);
      return null;
    }
    if (step.harnessId && (await take(tx, { id: step.id, harnessId: step.harnessId }, "resume", this.refused, { kind: "deliver" })) === "queued") {
      await pushStep(tx, step.id, out);
      return null;
    }
    return step;
  }

  /**
   * The one place a recorded ask branches on whom it is to, in the transaction that recorded it:
   * an agent (a consult, opened or refused, `openConsult`), or a person outside a chat whose agent
   * may not ask one (`routed` null), answered at once with `REFUSED_TEXT`, notifying nobody.
   */
  private async recordAsk(tx: Tx, row: QuestionRow, routed: Awaited<ReturnType<typeof firstHop>> | undefined, out: Out[]): Promise<void> {
    if (row.kind === "consult") {
      await recordAudit(tx, {
        ownerId: row.ownerId,
        actor: { type: "job", runId: row.runId },
        jobId: row.runId,
        action: "consult.asked",
        resource: { type: "consult", id: row.id },
        details: await consultedAgent(tx, row),
      });
      counts.counter("dispand.consults.asked").add(1);
      await this.openConsult(tx, row, out);
      return;
    }
    if (routed !== null || row.payload.kind !== "choice") return;
    const answer: Answer = { kind: "choice", answers: Object.fromEntries(row.payload.questions.map((q) => [q.question, REFUSED_TEXT])) };
    const [refused] = await tx
      .update(questions)
      .set({ status: "answered", answer, answeredAt: new Date(), answeredBy: { type: "nobody" } })
      .where(and(eq(questions.id, row.id), eq(questions.status, "pending")))
      .returning();
    if (!refused) return;
    const q = runBound(refused);
    await recordAudit(tx, {
      ownerId: q.ownerId,
      actor: { type: "job", runId: q.runId },
      jobId: q.runId,
      action: "question.refused",
      resource: { type: "question", id: q.id },
      result: "refused",
      details: { reason: "escalation_disabled" },
    });
    const step = await this.toSession(tx, q, out);
    // It holds a slot: its answer goes once `tx` commits, as a refused consult's does (`settleConsult`).
    if (step) {
      await tx
        .update(stepRuns)
        .set({ pendingAction: { kind: "deliver" } })
        .where(eq(stepRuns.id, step.id));
      out.push({ type: "slot", runId: step.runId, stepId: step.id });
    }
  }

  /**
   * A consult was asked, in the transaction that recorded its row: refused (answered `failed` at
   * once, with no Job), left pending while its root is paused (`goOn` opens it) or its organization
   * refused (`redrain`), or its consulted Job is made, in the asking Job's root, and starts once `tx` commits.
   */
  private async openConsult(tx: Tx, q: QuestionRow, out: Out[]): Promise<void> {
    if (q.payload.kind !== "consult") return;
    const consultedId = q.payload.agentId;
    const problem = await consultProblem(tx, q.runId, consultedId);
    if (problem) {
      await this.settleConsult(tx, q.id, failed(problem), null, out, "refused");
      return;
    }
    // Allowed: it is in the consulted agent's inbox from now on (`questions/inbox.ts`).
    await tx.update(questions).set({ addresseeAgentId: consultedId }).where(eq(questions.id, q.id));
    const [asker] = await tx.select().from(runs).where(eq(runs.id, q.runId));
    const root = await lockRoot(tx, asker!.rootId!);
    // Its organization refused: it waits as for a paused root, opened once allowed (`redrain`).
    if (root?.state !== "going" || (await refusedRun(tx, q.runId, this.refused))) return;
    const askingAgent = asker!.snapshot?.name ?? (await agentName(tx, asker!.agentId!));
    let runId: string;
    try {
      runId = await this.createJob(tx, {
        ownerId: q.ownerId,
        agentId: consultedId,
        cause: { kind: "consult", questionId: q.id, jobId: q.runId, depth: (asker!.cause?.depth ?? 0) + 1 },
        firing: { type: "consult", questionId: q.id, outputs: consultOutputs({ question: q.payload.question, askingAgent, askingJobId: q.runId }) },
        rootId: asker!.rootId!,
      });
    } catch (err) {
      if (!(err instanceof EngineError)) throw err;
      await this.settleConsult(tx, q.id, failed(`The consulted Job couldn't be created: ${err.message}`), null, out, "failed");
      return;
    }
    await tx.update(questions).set({ consultRunId: runId }).where(eq(questions.id, q.id));
    out.push({ type: "job", runId });
  }

  /**
   * The consulted run ended, in the transaction that ended it: its consult is answered with its
   * result, or with why it has none; or with why the asker may no longer have it, when a right
   * was taken back since.
   */
  private async answerConsult(tx: Tx, run: RunRow, out: Out[]): Promise<void> {
    if (run.trigger.type !== "consult") return;
    const [q] = await tx
      .select()
      .from(questions)
      .where(and(eq(questions.id, run.trigger.questionId), eq(questions.status, "pending")));
    if (!q) return;
    const end = await consultEnd(tx, run);
    await this.deliverConsult(tx, runBound(q), end, run, out, end.outcome === "answered" ? "answered" : stoppedByHand(run) ? "stopped" : "failed");
  }

  /**
   * The one way a consult is answered by a Job of the consulted agent, its own Job's end
   * (`answerConsult`) or another Job's `questions_answer`: with why the asker may no longer have
   * it when a right was taken back since, else `answer`, as that Job's. False when it no longer waited.
   */
  private async deliverConsult(
    tx: Tx,
    q: QuestionRow,
    answer: Extract<Answer, { kind: "consult" }>,
    by: Pick<RunRow, "id" | "agentId" | "snapshot">,
    out: Out[],
    outcome: "answered" | "failed" | "stopped",
  ): Promise<boolean> {
    const problem = await deliveryProblem(tx, q);
    const answeredBy: AnsweredBy = { type: "agent", agentId: by.agentId!, runId: by.id, name: by.snapshot?.name ?? (await agentName(tx, by.agentId!)) };
    return this.settleConsult(tx, q.id, problem ? failed(problem) : answer, answeredBy, out, problem && outcome === "answered" ? "failed" : outcome);
  }

  /**
   * A Job of the consulted agent answers an item of its own inbox (`questions_answer`): the
   * consult is answered as that Job's, then the Job started for it, still going, stops, all in one
   * transaction. Of this and that Job's own end, the first settles it and the second finds nothing
   * waiting. False when the item isn't in the Job's inbox (`ownInbox`) or no longer waits.
   */
  async answerFromInbox(runId: string, questionId: string, text: string): Promise<boolean> {
    const out: Out[] = [];
    const done = await this.db.transaction(async (tx) => {
      const [seen] = (await ownInbox(tx, runId, questionId)) ?? [];
      if (!seen) return false;
      // Its asker, then the Job started for it (`lockRun`), then the consult: the order that Job's end takes them in
      // (`answerConsult`). Checked again under the asker's lock: a checkpoint reached, or a Job attached to it
      // meanwhile (`openWaitingConsults`), is seen.
      await lockRun(tx, seen.q.runId);
      const [item] = (await ownInbox(tx, runId, questionId)) ?? [];
      if (!item) return false;
      const locked = item.q.consultRunId ? await lockRun(tx, item.q.consultRunId) : undefined;
      const going = locked && ACTIVE_RUN.includes(locked.status) ? locked : undefined;
      const [answering] = await tx.select().from(runs).where(eq(runs.id, runId));
      if (
        !(await this.deliverConsult(tx, item.q, { kind: "consult", outcome: "answered", text: storableText(text.slice(0, TEXT)) }, answering!, out, "answered"))
      )
        return false;
      if (going) out.push({ type: "end", steps: await this.stopIn(tx, going.id, out) });
      return true;
    });
    this.settled(out);
    return done;
  }

  /** Records a consult's answer (once: a row no longer pending is left as it is) and sends it on, like `answer` does in its transaction. */
  private async settleConsult(
    tx: Tx,
    questionId: string,
    answer: Answer,
    by: AnsweredBy | null,
    out: Out[],
    outcome: "answered" | "refused" | "failed" | "stopped",
  ): Promise<boolean> {
    const [settled] = await tx
      .update(questions)
      .set({ status: "answered", answer, answeredAt: new Date(), answeredBy: by })
      .where(and(eq(questions.id, questionId), eq(questions.status, "pending")))
      .returning();
    if (!settled) return false;
    const q = runBound(settled);
    await consultEnded(tx, q, outcome, by);
    const step = await this.toSession(tx, q, out);
    // It holds a slot: its answers go once `tx` commits, as a step handed one does (`handOver`).
    if (step) {
      await tx
        .update(stepRuns)
        .set({ pendingAction: { kind: "deliver" } })
        .where(eq(stepRuns.id, step.id));
      out.push({ type: "slot", runId: step.runId, stepId: step.id });
    }
    return true;
  }

  /**
   * Expires the pending questions `where` selects (a checkpoint's Approval excepted, which is its
   * root's), in `tx`. A consult that ends so, with no answer, stops its consulted run, and so on
   * down its chain of consults.
   */
  private async expire(tx: Tx, where: SQL, out: Out[], stop?: StopReason): Promise<void> {
    // The consulted runs first (after their askers, `lockRun`), then the consults: the order a consulted run's end takes them in (`answerConsult`).
    const consulted = await tx
      .select({ id: questions.consultRunId })
      .from(questions)
      .where(and(where, eq(questions.status, "pending"), isNull(questions.rootId)));
    const going = await lockRuns(
      tx,
      consulted.flatMap((q) => (q.id ? [q.id] : [])),
    );
    const expired = (
      await tx
        .update(questions)
        .set({ status: "expired" })
        .where(and(where, eq(questions.status, "pending"), isNull(questions.rootId)))
        .returning()
    ).filter(isRunBound);
    await recordInteractions(
      tx,
      expired.filter((q) => q.kind !== "consult"),
      "expired",
    );
    for (const q of expired) {
      if (q.proposalId) await withdrawProposal(tx, q.id);
      out.push({ type: "question", question: questionView(q) });
    }
    for (const q of expired) {
      if (q.kind !== "consult") continue;
      await consultEnded(tx, q, "stopped");
      // Stopped for the reason its asker was, if any (a declined checkpoint, a consult taken back).
      if (q.consultRunId && going.includes(q.consultRunId)) out.push({ type: "end", steps: await this.stopIn(tx, q.consultRunId, out, stop) });
    }
  }

  /**
   * A right was taken back from these agents (an entry removed, a mode narrowed, a bundle change
   * that breaks the `configure` rule), in the transaction that took it: every consult with one of
   * them on either side that the pair no longer allows (`deliveryProblem`), pending or answered
   * and not delivered yet, ends now with the reason. Its consulted run still going stops (and so
   * on down its chain), and an answer recorded and not delivered is replaced by the reason. What
   * it returns goes once `tx` commits (`settled`). The caller took the owner's consult lock
   * (`lockConsults`) first in `tx`.
   */
  async endConsults(tx: Tx, workspaceId: string, agentIds: string[]): Promise<Out[]> {
    const out: Out[] = [];
    const asking = tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.agentId, agentIds)));
    const ofWorkspace = tx.select({ id: runs.id }).from(runs).where(eq(runs.workspaceId, workspaceId));
    const inFlight = (
      await tx
        .select()
        .from(questions)
        .where(
          and(
            inArray(questions.runId, ofWorkspace),
            eq(questions.kind, "consult"),
            or(eq(questions.status, "pending"), and(eq(questions.status, "answered"), isNull(questions.deliveredAt))),
            or(inArray(questions.runId, asking), inArray(sql`${questions.payload}->>'agentId'`, agentIds)),
          ),
        )
    ).filter(isRunBound);
    const ended: { q: QuestionRow; problem: string }[] = [];
    for (const q of inFlight) {
      const problem = await deliveryProblem(tx, q);
      if (problem) ended.push({ q, problem });
    }
    // The askers and the runs consulted for them (`lockRuns`), then the consults: the order a consulted run's end takes them in (`answerConsult`).
    const pending = ended.flatMap(({ q }) => (q.status === "pending" ? [q] : []));
    const going = new Set(
      await lockRuns(
        tx,
        pending.flatMap((q) => [q.runId, ...(q.consultRunId ? [q.consultRunId] : [])]),
      ),
    );
    // Each stops as a person's stop does; its end answers its consult with the reason (`answerConsult`).
    for (const { consultRunId: id } of pending) if (id && going.has(id)) out.push({ type: "end", steps: await this.stopIn(tx, id, out, "consult-revoked") });
    for (const { q, problem } of ended) {
      if (q.status === "pending") await this.settleConsult(tx, q.id, failed(problem), null, out, "stopped");
      else {
        const [replaced] = await tx
          .update(questions)
          .set({ answer: failed(problem) })
          .where(and(eq(questions.id, q.id), isNull(questions.deliveredAt)))
          .returning();
        if (replaced) out.push({ type: "question", question: questionView(runBound(replaced)) });
      }
    }
    if (ended.length) spanEvent("engine.consults.ended", { "dispand.consults.count": ended.length });
    return out;
  }

  /**
   * Deletes these agents of the owner in `tx`, and keeps their Jobs. The agents, then their
   * triggers, are locked (the order the scheduler and a Job's creation take them in), so a Job or a
   * trigger being created is seen here or then finds no agent. Each of their Jobs still going stops as a person's
   * stop does; every Job of theirs keeps the agent's name as it is now (`runs.agent_name`) as its
   * link is cleared, and never runs again. Their triggers and entries (skills, tools, consults)
   * go with them, and each consult in flight that loses its entry ends with the reason
   * (`endConsults`). What it returns goes once `tx` commits (`settled`).
   */
  async deleteAgents(tx: Tx, workspaceId: string, agentIds: string[], alsoTriggers: string[] = []): Promise<Out[]> {
    if (agentIds.length === 0) return [];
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
    const deleted = await tx.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, ids));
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
    await tx.delete(agents).where(inArray(agents.id, ids));
    out.push(...(await this.endConsults(tx, workspaceId, ids)));
    spanEvent("engine.agents.deleted", { "dispand.agents.count": ids.length, "dispand.jobs.count": going.length });
    return out;
  }

  /** Tells the streams of `workspaceId` and the push sender that its questions changed. */
  questionChanged(workspaceId: string): void {
    this.questionChanges.publish(workspaceId, true);
    this.questionChanges.publish(ANY_WORKSPACE, true);
  }

  /**
   * Tells `userId`'s streams of `workspaceId`, and theirs only, that what needs them changed with no
   * question changing (a run of theirs failed, or its failure was acknowledged): another member
   * learns nothing of it, and no push goes (`jobs/failures.ts`).
   */
  attentionChanged(workspaceId: string, userId: string): void {
    this.questionChanges.publish(attentionKey(workspaceId, userId), true);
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

  /** Sends on what a transaction that ended consults left to do (`endConsults`), once it committed. */
  settled(out: Out[]): void {
    this.publish(out);
  }

  /**
   * A person answered a root's checkpoint, in `tx` with the root locked: approved, it goes on to
   * the next checkpoint; "don't ask again" (`allow-always`), it goes on with no more checkpoints;
   * declined, it stops for good: its held events are processed with no Job, its deferred fires
   * close as `stopped`, and its unfinished Jobs stop as a person's stop does, all in `tx`, so
   * nothing of it is left going if the process stops right after (their sessions are told to end
   * once it commits, or by the next reconcile). A stopped root makes no Job (`createJob`), and none of its sessions works
   * again (`rootGoing`), so nothing of it is replayed after a reconnect or a restart.
   */
  private async settleRoot(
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
      sessions.push(...(await this.stopIn(tx, id, out, "stopped-checkpoint")));
      outs.set(id, out);
    }
    return { stopped: { outs, sessions } };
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
    await this.openWaitingConsults(going.map((r) => r.id));
    for (const { id } of going) {
      const steps = await this.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, id), inArray(stepRuns.status, ACTIVE_STEP), isNotNull(stepRuns.sessionId)));
      for (const step of steps) await this.wake(step);
      await this.advance(id);
    }
  }

  /**
   * The consults of these runs asked while their root was paused, which have no Job yet: each is
   * opened now (`openConsult`), unless its root is paused again. Also on boot, for a root that
   * went on before the process could open them.
   */
  private async openWaitingConsults(runIds: string[]) {
    if (runIds.length === 0) return;
    const waiting = await this.db
      .select({ id: questions.id, workspaceId: runs.workspaceId })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .where(and(inArray(questions.runId, runIds), waitingConsult));
    for (const { id, workspaceId } of waiting) {
      const out: Out[] = [];
      await this.db.transaction(async (tx) => {
        await lockConsults(tx, workspaceId);
        // The asking root (`lockRoot`) before its run: opening the consult makes a Job in it (`openConsult`). The
        // consulted agent between them (`lockAgents`), as an agent's edit or deletion takes an agent before its runs.
        const [asked] = await tx
          .select({ id: questions.id, runId: questions.runId, kind: questions.kind, payload: questions.payload })
          .from(questions)
          .where(eq(questions.id, id));
        if (asked) {
          const { runId } = runBound(asked);
          await rootGoingLocked(tx, runId, null);
          if (asked.payload.kind === "consult") await lockAgents(tx, and(eq(agents.id, asked.payload.agentId), eq(agents.workspaceId, workspaceId)), "share");
          await lockRun(tx, runId);
        }
        const [q] = await tx
          .select()
          .from(questions)
          .where(and(eq(questions.id, id), eq(questions.status, "pending"), isNull(questions.consultRunId)))
          .for("update");
        if (q) await this.openConsult(tx, runBound(q), out);
      });
      this.publish(out);
    }
    await this.announceCheckpoints();
  }

  /** A held step takes a slot for what it waits to do, and does it once it holds one (`handOver`). */
  private async wake(woken: StepRow) {
    // A CLI session held at a limit, not ended yet (`holdCli`): it stays as it is while a limit holds it; let go, it is told to end.
    const step = endingHeld(woken) && heldAtLimit(woken) ? await this.letGoCli(woken) : woken;
    if (!step) return;
    if (step.resumeAfterSession) return this.resume(step);
    if (this.gate && !(await this.admits("wake", step))) return;
    const undelivered = async () => (await this.undeliveredAnswers(step.sessionId!)).length > 0 || (await undeliveredMessages(this.db, step.id)).length > 0;
    const action: PendingAction | null = !step.startDeliveredAt
      ? { kind: "start" }
      : (step.pendingAction ?? (step.status === "running" && (await undelivered()) ? { kind: "deliver" } : null));
    // An answer waits until no question of the step is pending; a resume carries what the session missed.
    if (!action || (action.kind === "deliver" && step.status !== "running")) return;
    // A personal chat whose last worker left owed the input it was started for takes no slot for another (`workerSpent`).
    if (action.kind === "deliver" && (await this.workerSpent(step))) return;
    // Held at a limit that still holds it: it stays held, whoever woke it.
    const limited = action.paused === "budget" || action.paused === "jobLimit";
    if (limited && (await budgetHolds(this.db, step.id))) return;
    const out: Out[] = [];
    const got = await this.db.transaction(async (tx) => {
      const got =
        action.kind === "deliver"
          ? await this.takeChatSlot(tx, step, out)
          : step.harnessId
            ? await take(tx, { id: step.id, harnessId: step.harnessId }, "resume", this.refused, action)
            : "working";
      if (got === "working")
        await tx
          .update(stepRuns)
          .set({ pendingAction: action })
          .where(and(eq(stepRuns.id, step.id), inArray(stepRuns.status, ACTIVE_STEP)));
      else if (action.kind !== "deliver") await pushStep(tx, step.id, out);
      // Going on, with its slot or in the queue: no limit holds it any more.
      if (limited) {
        const [going] = await tx
          .update(stepRuns)
          .set({ pendingAction: sql`${stepRuns.pendingAction} - 'paused' - 'need' - 'call' - 'by'` })
          .where(eq(stepRuns.id, step.id))
          .returning();
        if (going) out.push({ type: "step", step: stepView(going) });
      }
      return got;
    });
    this.publish(out);
    if (got === "working") await this.handOver(step.id);
  }

  /**
   * Before a cloud session's model call (`CloudRunner`), priced at the gate (`decide`): its worst
   * case reserved for the runner's `connection` (`spending/reservations.ts`); "wait" while only
   * other calls' reservations take the room; or "held": a limit has no room for it, and its step is
   * held as at any other check (`hold`), its slot given back mid-turn, marked with what the call
   * needs and sends (`call`). Its turn goes on where it stopped once the limit lets it (`releaseBudgets`).
   */
  async reserveCall(sessionId: string, call: HeldCall, connection: string): Promise<Gate> {
    const [step] = await this.db
      .select({ id: stepRuns.id, runId: stepRuns.runId })
      .from(stepRuns)
      .where(and(eq(stepRuns.sessionId, sessionId), eq(stepRuns.runnerId, CLOUD_SOURCE)));
    if (!step) return { kind: "go", ids: [], at: new Date() };
    const first = await this.db.transaction((tx) => decide(tx, step.id, call, connection));
    if (first.kind !== "held") return first;
    const out: Out[] = [];
    const gate = await this.db.transaction(async (tx): Promise<Gate> => {
      await lockRun(tx, step.runId);
      const [current] = await tx.select().from(stepRuns).where(eq(stepRuns.id, step.id)).for("update");
      // Ended meanwhile: no call goes.
      if (!current || !OPEN_STEP.includes(current.status)) return first;
      // Decided again under the step's lock, and the hold marks what was decided: a limit raised meanwhile lets the call go.
      // Read before any spending row is locked: the slot it gives back takes its harness's lock.
      // Priced again now: the hold names the worst case at the price it has under the step's lock.
      const held = await callHeld(tx, step.id, await callCost(tx, step.id, call));
      if (!held) {
        const decided = await decide(tx, step.id, call, connection);
        // Held only once its budget's row was locked (a call settled meanwhile): asked again from the start.
        return decided.kind === "held" ? { kind: "wait" } : decided;
      }
      await release(tx, current, out, this.refused);
      await this.hold(tx, step.id, { kind: "deliver" }, out, held.hold, { need: held.need, call, ...(held.by ? { by: held.by } : {}) });
      return { kind: "held", ...held };
    });
    this.publish(out);
    return gate;
  }

  /**
   * What budgets held goes on once none holds it (`spending/holds.ts`, read again for each step): at
   * a period's reset, from the scheduler's tick in every workspace with held work, or at once after a
   * budget was raised, removed or topped up (`budgetChanged`). Each step takes a slot or queues; one
   * not started yet starts as its run advances. Idempotent: what still waits is marked until it goes.
   */
  async releaseBudgets(workspaceId?: string, why: ResumedWhy = "reset"): Promise<number> {
    const held = await this.db
      .select({ id: stepRuns.id, runId: stepRuns.runId, sessionId: stepRuns.sessionId, workspaceId: runs.workspaceId, mark: stepRuns.pendingAction })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(and(workspaceId ? eq(runs.workspaceId, workspaceId) : undefined, limitHeldStep));
    let resumed = 0;
    const advanced = new Set<string>();
    // The runs that go on, by workspace and by the budget whose mark they bore: each budget tells it once.
    const going = new Map<string, { ws: string; by: HeldBy; runIds: Set<string> }>();
    for (const { id, runId, sessionId, workspaceId: ws, mark } of held) {
      const holds = await heldBy(this.db, id);
      if (holds) {
        await this.remark({ stepId: id, runId, workspaceId: ws }, mark, holds);
        continue;
      }
      resumed++;
      // A Job's agent; a workflow run's step names none, as its run is its person's.
      const job = mark?.paused === "jobLimit" ? await stepOf(this.db, id) : undefined;
      const agentId = job?.source === "agent" ? job.agentId : null;
      const by: HeldBy =
        mark?.paused === "jobLimit" ? { scope: "job", ...(agentId ? { agentId } : {}) } : (mark?.by ?? { scope: "workspace", period: "month" });
      const key = subjectKey(ws, by);
      if (!going.has(key)) going.set(key, { ws, by, runIds: new Set() });
      going.get(key)!.runIds.add(runId);
      await inRunScope(this.db, runId, async () => {
        if (sessionId) {
          const [step] = await this.db.select().from(stepRuns).where(eq(stepRuns.id, id));
          if (step) await this.wake(step);
        } else if (!advanced.has(runId)) {
          advanced.add(runId);
          await this.advance(runId);
        }
      });
    }
    for (const { ws, by, runIds } of going.values()) await recordResumed(this.db, ws, by, runIds.size, why);
    return resumed;
  }

  /**
   * A step a limit still holds, but another than its mark names (its limit per Job raised while a
   * budget has no room, or another budget now the first): the mark follows what holds it, and a
   * budget newly holding it is told reached, so the counts and the words read what holds it now; one
   * still holding it in a period it was not yet told reached in (its reset came and went) is told then.
   */
  private async remark({ stepId, runId, workspaceId }: { stepId: string; runId: string; workspaceId: string }, mark: PendingAction | null, holds: Held) {
    const first = holds.hold === "budget" ? holds.by[0]! : null;
    const by = first
      ? {
          ...byOf(first),
          ...(await agentNameOf(this.db, first)),
          ...(exceeds(first, holds.hold === "budget" ? holds.need : 0) ? { never: true as const } : {}),
        }
      : undefined;
    if (mark?.paused === holds.hold && sameBy(mark.by, by)) {
      // Its mark is right; a period that holds it but was never told reached (it began since) is told now.
      if (holds.hold === "budget" && first && !holds.by[0]!.state.reachedAt)
        this.publish([{ type: "reached", runId, workspaceId, budgets: [first], ...(holds.need ? { need: holds.need } : {}) }]);
      return;
    }
    const [step] = await this.db
      .update(stepRuns)
      .set({ pendingAction: sql`(${stepRuns.pendingAction} - 'by') || ${JSON.stringify({ paused: holds.hold, ...(by ? { by } : {}) })}::jsonb` })
      .where(and(eq(stepRuns.id, stepId), sql`${stepRuns.pendingAction}->>'paused' in ('budget', 'jobLimit')`))
      .returning();
    if (!step) return;
    this.publish([
      { type: "step", step: stepView(step) },
      ...(holds.hold === "budget"
        ? [
            {
              type: "reached" as const,
              runId: step.runId,
              workspaceId,
              budgets: holds.by.slice(0, 1),
              // What its next call costs now (its model repriced since, maybe): what the reach's room is read against.
              ...(holds.need ? { need: holds.need } : {}),
            },
          ]
        : []),
    ]);
  }

  /**
   * A budget of `workspaceId` changed in `tx` (set, raised, removed, topped up: `why`, for its
   * Audit row): the one way such a write releases work. Returns what to run once `tx` commits: the
   * work no budget holds any more goes on.
   */
  async budgetChanged(_tx: Tx, workspaceId: string, why: Exclude<ResumedWhy, "reset"> = "raise"): Promise<() => Promise<void>> {
    return async () => {
      // Schedules a budget held come due at once: each fires for its latest time, or waits on as it did (`Scheduler.claim`).
      const now = new Date();
      const ofWorkspace = this.db.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId));
      const due = and(eq(triggers.kind, "schedule"), eq(triggers.enabled, true), gt(triggers.nextFireAt, now), inArray(triggers.agentId, ofWorkspace));
      // Several triggers, so locked by id (`lockTriggers`), in the update's own statement: one a tick moves meanwhile is read as it is then.
      await this.db
        .update(triggers)
        .set({ nextFireAt: now })
        .where(inArray(triggers.id, lockTriggers(this.db, due, "no key update")));
      // The items of the budgets raised or removed close first, so what they still hold is told reached again (`spending/items.ts`).
      if (await closeRelieved(this.db, workspaceId, now)) this.questionChanged(workspaceId);
      await this.releaseBudgets(workspaceId, why);
    };
  }

  /**
   * The root's paused, or a budget holds the step: what the step would do now waits, holding no
   * slot (given back, or out of the queue), in `pending_action`, done once the root goes on
   * (`goOn`) or the budget lets it (`releaseBudgets`). A resume already waiting stays: it carries
   * the rest. A limit that holds it marks why (`paused`), told once, as it newly holds it, what its
   * next call needs and sends (`need`, `call`, from `reserveCall`) and whose budget holds it (`by`:
   * the one the gate found, else the first `heldBy` finds), kept while the same limit holds it.
   */
  private async hold(
    tx: Tx,
    stepId: string,
    action: PendingAction,
    out: Out[],
    decided?: Hold | null,
    { need, call, by }: { need?: number; call?: HeldCall; by?: Applying } = {},
  ) {
    const [step] = await tx.select().from(stepRuns).where(eq(stepRuns.id, stepId)).for("update");
    if (!step || !OPEN_STEP.includes(step.status)) return;
    // A chat message arriving during a turn: the turn goes on with its slot, given back at its end
    // (`turn-end`). A slot just handed for what the step waited to do (`pending_action` set) is no turn.
    const turning = action.kind === "deliver" && step.working && step.status === "running" && !!step.startDeliveredAt && !step.pendingAction;
    const budget = decided !== undefined ? decided : await budgetHolds(tx, stepId);
    const same = budget && step.pendingAction?.paused === budget;
    const needs = need ?? (same ? step.pendingAction?.need : undefined);
    const sends = call ?? (same ? step.pendingAction?.call : undefined);
    // Every budget holding it, when it is newly held at one: each is told reached.
    const found = budget === "budget" && !same ? await heldBy(tx, stepId) : null;
    const holders = by ? [by] : found?.hold === "budget" ? found.by : [];
    const whose =
      budget === "budget"
        ? same
          ? step.pendingAction?.by
          : holders[0]
            ? { ...byOf(holders[0]), ...(await agentNameOf(tx, holders[0])), ...(exceeds(holders[0], needs ?? 0) ? { never: true as const } : {}) }
            : undefined
        : undefined;
    // Held at a budget, no turn keeps a slot: a cloud turn stops before its next call, and what waited for delivery is marked so the release finds it.
    if (!turning || budget) await release(tx, step, out, this.refused);
    const [held] = await tx
      .update(stepRuns)
      .set({
        pendingAction: {
          kind: step.pendingAction?.kind === "resume" ? "resume" : action.kind,
          ...(budget
            ? { paused: budget, ...(needs !== undefined ? { need: needs } : {}), ...(sends ? { call: sends } : {}), ...(whose ? { by: whose } : {}) }
            : {}),
        },
      })
      .where(eq(stepRuns.id, stepId))
      .returning();
    spanEvent("engine.slot", { "dispand.slot.action": "hold", "dispand.step.id": stepId });
    if (!budget || step.pendingAction?.paused === budget) return;
    out.push({ type: "step", step: stepView(held!) });
    if (budget === "jobLimit") {
      const job = await jobLimitOf(tx, stepId);
      await recordPaused(tx, stepId, budget, job ?? undefined);
      if (job) await recordJobLimitReached(tx, stepId, job, needs ?? 0);
      return;
    }
    await recordPaused(tx, stepId, budget, undefined, whose?.scope);
    // Told reached once this commits, in a transaction of its own: a spending row locked here would
    // come before the step and harness locks the caller may still take (`publish`).
    const workspaceId = (await tx.select({ id: runs.workspaceId }).from(runs).where(eq(runs.id, step.runId)))[0]!.id;
    // The budget its mark names is told reached: the one its words and counts read.
    if (holders.length > 0)
      out.push({ type: "reached", runId: step.runId, workspaceId, budgets: holders.slice(0, 1), ...(needs !== undefined ? { need: needs } : {}) });
  }

  /** One event of a session, from the runner `from.runnerId` (events for another runner's session are ignored). */
  async onHarnessEvent(sessionId: string, event: HarnessEvent, from: { runnerId: string; seq: number }): Promise<void> {
    await this.handleEvent(sessionId, event, from);
    // The chat may be idle now (a replay too, if the process stopped before): its next queued message goes.
    if (SETTLING.has(event.type)) {
      const [step] = await this.db
        .select({ id: stepRuns.id })
        .from(stepRuns)
        .where(and(eq(stepRuns.sessionId, sessionId), sessionSource(this.db, from.runnerId)));
      if (step) await this.drainQueue(step.id);
    }
  }

  /** Only the in-process cloud runner can supply authorized record snapshots. */
  async onCloudEvent(sessionId: string, event: CloudEvent, seq: number): Promise<void> {
    const from = { runnerId: CLOUD_SOURCE, seq };
    if (event.type === "record-start" || event.type === "record-result") return this.handleEvent(sessionId, event, from);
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
    if (event.type === "session-ended") await this.retired(sessionId, from.runnerId);
    const out: Out[] = [];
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
      if (!step) return null;
      annotate({ "dispand.job.id": step.runId, "dispand.step.id": step.id });
      // Any event but words (and receipts, which say nothing of the reply) ends the step's messages: their parts fold into their text, under the step's row written above.
      if (event.type !== "text" && event.type !== "received") {
        await foldParts(tx, step.id);
        this.streamed.delete(step.id);
      }
      return { step, next: await this.apply(tx, step, event, out, from.runnerId === CLOUD_SOURCE) };
    });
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
    if (result.next === "resume") this.keep(this.resume(result.step, true));
    if (result.next === "limits") await this.enforceCli(result.step.id, sessionId, from.runnerId);
    if (result.next === "stop") {
      spanEvent("engine.cli", { "dispand.cli.action": "stop", "dispand.step.id": result.step.id });
      this.stopSession(sessionId, from.runnerId);
    }
  }

  private async retryAdvance(sessionId: string, runnerId: string, event: CloudEvent) {
    const [row] = await this.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.sessionId, sessionId), sessionSource(this.db, runnerId)));
    if (row?.status === "succeeded") await this.advance(row.runId);
    else if ((row?.harness?.kind === "codex" || row?.placement?.kind === "personal") && row.turnStatus === "idle" && !row.codexInputId) await this.wake(row);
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
      return this.inTurn(sessionId, () => this.adapter.stop(sessionId, CLOUD_SOURCE));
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
    return this.sender(stepId, () => this.holderWork(stepId));
  }

  /** Asks the step's sender for a pass of its input section (`inputs`), without waiting for it. */
  private ask(stepId: string): void {
    void this.sender(stepId, null);
  }

  /** Runs a pass of the step's sender, `head` first if given, or has the pass under way run once more. */
  private sender(stepId: string, head: (() => Promise<boolean>) | null): Promise<void> {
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

  /** `deliver`'s head, for the place's holder (see there): whether the input section goes on after it. */
  private async holderWork(stepId: string): Promise<boolean> {
    const [step] = await this.db.select().from(stepRuns).where(eq(stepRuns.id, stepId));
    if (!step) return false;
    if (!OPEN_STEP.includes(step.status)) {
      this.toolCalls.get(step.id)?.abort();
      // A step that succeeded ends its session itself: a stop now would cut its last turn, and its usage.
      if (step.status !== "succeeded") this.stopSessionsOf(step);
      return false;
    }
    // A started session's permissions first, as a reconcile narrows every live one: whatever it does next, it does under them.
    if (step.sessionId && step.startDeliveredAt && ACTIVE_STEP.includes(step.status)) await this.adapter.narrowPermissions?.(step.sessionId);
    // A session replacing another: the old one is told to end, or, once it has, the new one starts.
    if (step.resumeAfterSession) {
      await this.resume(step);
      return false;
    }
    if (step.pendingAction) {
      if (step.working) await this.handOver(step.id);
      // Held while its root was paused or its organization refused: it takes a slot once that is over.
      else if (!step.queuedAt && (await rootGoing(this.db, step.runId, this.refused, step.id))) await this.wake(step);
      return false;
    }
    if (!step.sessionId || !ACTIVE_STEP.includes(step.status)) return false;
    // An idle Codex chat gives its slot back between inputs: one still owed takes a slot again (`wake` checks there is one).
    if (!holdsSlot(step)) {
      if (step.harness?.kind === "codex" && step.turnStatus === "idle") await this.wake(step);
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
      if (!(await this.refusedForScope(step)))
        await this.launch(step.harness!, step.start!, step, step.start!.interactive ? async () => this.ask(step.id) : undefined);
    } else if ((await undeliveredMessages(this.db, step.id)).length) await this.resume(step);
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
  async recover(): Promise<void> {
    // Per workspace with work to recover (`eachScope`); once, as is, on a single-tenant database.
    await eachScope(this.db, recoverScopes, () => this.recoverHere());
  }

  private async recoverHere(): Promise<void> {
    // Queued messages whose chat went idle before the process could send them: sent last, below.
    const queued = await this.db.selectDistinct({ stepRunId: chatQueue.stepRunId, runId: chatQueue.runId }).from(chatQueue).where(pendingChat);
    // Free slots go to the queued steps first, in the queue's order. The steps handed one, now or
    // just before the process stopped (`pending_action`), start as their runs advance below.
    const queuedOn = await this.db.selectDistinct({ harnessId: stepRuns.harnessId }).from(stepRuns).where(queuedStep);
    for (const { harnessId } of queuedOn) if (harnessId) await this.db.transaction((tx) => next(tx, harnessId, this.refused));
    const active = await this.db.select({ id: runs.id }).from(runs).where(activeRun);
    // Each run's work in its own scope (`inRunScope`).
    for (const { id } of active) {
      await inRunScope(this.db, id, async () => {
        await this.failInterruptedTools(id);
        await this.advance(id);
      });
    }
    // Runs that ended with a step left open and no session to close it: a Tool step a restart cut
    // fails as above, and what else can't go on closes (`closeEnded`).
    const ended = await this.db.selectDistinct({ id: runs.id }).from(runs).innerJoin(stepRuns, eq(stepRuns.runId, runs.id)).where(sessionlessEnded);
    for (const { id } of ended)
      await inRunScope(this.db, id, async () => {
        await this.failInterruptedTools(id);
        const out: Out[] = [];
        await this.runTx(id, (tx) => this.closeEnded(tx, id, out));
        this.publish(out);
      });
    // Steps handed a slot to deliver answers and messages, or to resume, before the process stopped.
    const handed = await this.db.select({ id: stepRuns.id, runId: stepRuns.runId }).from(stepRuns).where(handedStep);
    for (const { id, runId } of handed) await inRunScope(this.db, runId, () => this.handOver(id));
    // Steps held while their root was paused, whose root went on before the process could hand
    // them back (`goOn`): they take a slot now. Those of a root still paused stay held.
    const held = await this.db
      .select({ step: stepRuns })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .innerJoin(roots, eq(roots.id, runs.rootId))
      .where(heldStep);
    for (const { step } of held) await inRunScope(this.db, step.runId, () => this.wake(step));
    // Consults whose consulted run ended before the process could answer them, and consults of a
    // root that went on before the process could open them.
    const unanswered = await this.db.select({ run: runs }).from(questions).innerJoin(runs, eq(runs.id, questions.consultRunId)).where(unansweredConsult);
    for (const { run } of unanswered) {
      const out: Out[] = [];
      await inRunScope(this.db, run.id, () => this.runTx(run.id, (tx) => this.answerConsult(tx, run, out)));
      this.publish(out);
    }
    for (const { id } of active) await inRunScope(this.db, id, () => this.openWaitingConsults([id]));
    // A cloud session of a paused root isn't run again here: reconciled as lost, it is held to resume.
    // Its starts are written on this process's cloud runner (`connection`): those written meanwhile aren't lost.
    if (this.cloud) await this.reconcile(CLOUD_SOURCE, await this.cloud.recover((runId) => rootGoing(this.db, runId, this.refused)), this.cloud.connection);
    for (const { stepRunId, runId } of queued) await inRunScope(this.db, runId, () => this.drainQueue(stepRunId));
  }

  /**
   * Sets a harness's limit and, in the same transaction, gives its queued steps the slots that
   * frees, in the queue's order (no start in between takes one first); they start once it commits.
   */
  async setLimit(harnessId: string, maxWorking: number): Promise<void> {
    const handed = await this.db.transaction(async (tx) => {
      await tx.update(harnesses).set({ maxWorking }).where(eq(harnesses.id, harnessId));
      return next(tx, harnessId, this.refused);
    });
    if (handed.length === 0) return;
    const rows = await this.db.select({ id: stepRuns.id, runId: stepRuns.runId }).from(stepRuns).where(inArray(stepRuns.id, handed));
    for (const r of rows) this.publish([{ type: "slot", runId: r.runId, stepId: r.id }]);
  }

  /**
   * What the organization gate held, once the install lets its organization be used again: its
   * queued steps are handed the free places, in their queue's order, then its held steps go on
   * and its waiting consults open.
   * Called by the scheduler's tick; does nothing (no query) when the install refuses none.
   */
  async redrain(): Promise<void> {
    if (!refuses(this.db)) return;
    const allowed = (organizationId: string) => !refusalOf(this.db, organizationId);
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
    const consults = await this.db
      .selectDistinct({ runId: runs.id, organizationId: workspaces.organizationId })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .innerJoin(roots, eq(roots.id, runs.rootId))
      .where(consultToOpen);
    for (const { runId, organizationId } of consults) if (allowed(organizationId)) await inRunScope(this.db, runId, () => this.openWaitingConsults([runId]));
    if (handed || held.length || consults.length)
      spanEvent("engine.redrain", { "dispand.redrain.handed": handed, "dispand.redrain.held": held.length, "dispand.redrain.consults": consults.length });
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
  async reconcile(runnerId: string, listed: readonly (string | HeldSession)[], connection?: string): Promise<void> {
    const liveSessions = listed.map((s) => (typeof s === "string" ? s : s.id));
    const received = new Map(listed.flatMap((s) => (typeof s === "string" ? [] : [[s.id, s.received] as const])));
    const steps = await this.db
      .select({ step: stepRuns, run: runs.status, placed: runnerId === CLOUD_SOURCE ? sql<boolean>`true` : runnerForRun(this.db, runnerId) })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(and(eq(stepRuns.runnerId, runnerId), inArray(stepRuns.status, ACTIVE_STEP)));
    // The sessions of runs that ended, each decided below and never ended again after.
    const decided = new Set<string>();
    for (const { step: listed, run, placed } of steps) {
      try {
        // Another process's session (the gate refuses): left as it is, neither failed nor found lost.
        if (this.gate && !(await this.admits("reconcile", listed))) continue;
        if (!placed) {
          await this.failNow(listed, RUNNER_REVOKED);
          continue;
        }
        const sessionId = listed.sessionId!;
        const took = received.get(sessionId);
        if (took !== undefined) await this.receivedAtHello(listed, took);
        const live = liveSessions.includes(sessionId);
        if (!ACTIVE_RUN.includes(run)) decided.add(sessionId);
        // Decided in the session's write turn, on the step as it is there: after a start of it under way, whose
        // record it then sees, and before any start decided after it. A start written on the connection that
        // reported came after its report: absent from it, the session isn't lost. One written on an earlier
        // connection (or on none known) and absent was. What may enter that turn again goes once out of it.
        const then = await this.inTurn(sessionId, async (): Promise<After> => {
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
              this.ask(step.id);
              return;
            }
            if (!live && step.startInput === null && step.startDeliveredAt && connection !== undefined && step.startConnection === connection) return;
            await this.failNow(step, RUN_ENDED);
            if (live) this.stopSession(sessionId, runnerId);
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
            if (heldAtLimit(step)) this.sendHold(step.id, sessionId, runnerId, step.pendingAction!.paused as Hold);
            else this.stopSession(sessionId, runnerId);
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
                if (await rootGoing(this.db, step.runId, this.refused, step.id)) this.ask(step.id);
                else await this.holdNow(step.id, { kind: "deliver" });
              }
            } else if (!liveSessions.includes(step.resumeAfterSession.sessionId)) {
              if (step.resumeAfterSession.ended) return this.resumeHere(step);
              // It resumes the step in this turn, once this decision is over.
              await this.retired(step.resumeAfterSession.sessionId, runnerId);
            } else this.stopSession(step.resumeAfterSession.sessionId, runnerId);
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
          // Its root paused at a checkpoint, or its organization refused: nothing goes to it (a turn
          // under way finishes); what it would do now waits, held, for the root to go on (`goOn`) or
          // the organization to be allowed (`redrain`), a lost session's resume included.
          if (!(await rootGoing(this.db, step.runId, this.refused, step.id))) {
            const lost = !!step.startDeliveredAt && !live;
            if (lost) await this.unconfirmNow(step);
            if (!step.startDeliveredAt || lost) {
              await this.holdNow(step.id, { kind: lost ? "resume" : "start" });
            } else if (holdsSlot(step) && !step.pendingAction) {
              // Once: held again, a turn still running would give its slot back (`hold`).
              await this.holdNow(step.id, { kind: "deliver" });
            }
            return;
          }
          if (!step.startDeliveredAt) {
            // Queued again after its root was paused: it goes when handed a slot (`handOver`).
            if (!holdsSlot(step)) return;
            if (await this.refusedForScope(step)) return;
            // A numbered one goes again under its number, as it was (`launchHere`, `startAgain`).
            await this.launchHere(step.harness!, step.start!, step);
            // Chat messages sent before the start ever reached the runner go right after it; numbered ones in their order.
            this.ask(step.id);
          } else if (!live) {
            // Lost, and resumed in the turn it was found lost in: no other start of it goes between the two.
            await this.unconfirmNow(step);
            return this.resumeHere(step, true);
          }
          // Live: what it missed goes now, if it holds a slot; otherwise once it is handed one.
          else if (holdsSlot(step)) this.ask(step.id);
          // It hands its slot over in this turn, once this decision is over.
          else if (step.harness?.kind === "codex" && step.turnStatus === "idle") {
            const idle = step;
            return () => this.wake(idle);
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
      if (!going.has(sessionId) && !decided.has(sessionId)) this.stopSession(sessionId, runnerId);
    }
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
  private async resume(listed: StepRow, lost = false): Promise<void> {
    try {
      if (this.gate && !(await this.admits("resume", listed))) return;
      if (listed.resumeAfterSession && !listed.resumeAfterSession.ended) {
        this.stopSession(listed.resumeAfterSession.sessionId, listed.runnerId!);
        return;
      }
      const then = await this.inTurn(listed.sessionId!, () => this.resumeHere(listed, lost));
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
  private async resumeHere(listed: StepRow, lost = false): Promise<After> {
    const step = await this.still(listed);
    if (!step || (listed.resumeAfterSession && !step.resumeAfterSession)) return;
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
    if (run && !ACTIVE_RUN.includes(run.status)) return this.failNow(step, RUN_ENDED);
    // A chat whose harness was moved since starts fresh on the harness's runner instead (`followHarness`).
    if (step.start?.interactive) {
      const moved: Out[] = [];
      const followed = await this.db.transaction(async (tx) => {
        await lockRun(tx, step.runId);
        const [now] = await tx
          .select()
          .from(stepRuns)
          .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, sessionId)))
          .for("update");
        return now && followHarness(tx, now, moved, { refused: this.refused, secrets: this.secrets });
      });
      this.publish(moved);
      if (followed) return () => this.advance(step.runId);
    }
    // Its root paused at a checkpoint: it resumes once the root goes on (`goOn`).
    if (!(await rootGoing(this.db, step.runId, this.refused, step.id))) {
      await this.db.transaction((tx) => this.hold(tx, step.id, { kind: "resume" }, out));
      return this.publish(out);
    }
    // A personal worker's turn left owed the input it was started for: no other starts for it, and a slot handed for one goes back.
    if (await this.workerSpent(step)) {
      await this.db.transaction((tx) => release(tx, step, out, this.refused));
      return this.publish(out);
    }
    // A resume is a turn: it takes a slot first, or queues and resumes once handed one.
    if (step.harnessId) {
      const harnessId = step.harnessId;
      const got = await this.db.transaction(async (tx) => {
        const got = await take(tx, { id: step.id, harnessId }, "resume", this.refused, { kind: "resume" });
        if (got === "queued") await pushStep(tx, step.id, out);
        return got;
      });
      if (got === "queued") return this.publish(out);
    }
    if (stranded) {
      if (await this.refusedForScope(step)) return;
      // Once written, the step has replaced its session: the hold it waited under is over, as after any resume.
      await this.launchHere(step.harness!, step.start!, step, async () => {
        await this.db
          .update(stepRuns)
          .set({ resumeAfterSession: null, pendingAction: sql`case when ${resumeHanded()} then null else ${stepRuns.pendingAction} end` })
          .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, sessionId)));
        this.ask(step.id);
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
    this.publish(out);
    const answered = await this.toCarry(questions, step);
    // A resume carries its answers in its prompt: one a personal action's subscriber didn't give holds it, as its delivery would.
    if (step.placement?.kind === "personal") {
      if (!(await this.personalUse(step.id, answered, { kind: "resume" }))) return;
      // Even her own: the request it answers lived in the lost worker, and no replacement restores it (explicit recovery).
      if (answered.length) return this.pausePersonal(step.id, { kind: "resume" }, "worker");
    }
    // In the session's write turn: its sender sends nothing the prompt carries meanwhile, and reads its rows
    // again once the start is written.
    let laterAnswers: QuestionRow[];
    let laterMessages: MessageRow[];
    {
      // Read through `checkedAnswer` (`toCarry`): a consult taken back since it was answered goes as its refusal.
      const unsent = await this.toCarry(messages, step);
      const built = resumePrompt(
        step.cliSessionId ? null : step.start!.prompt,
        answered,
        step.harness?.kind === "codex" ? unsent.slice(0, 1) : unsent,
        waiting,
        // A cloud session's start takes the prompt's words only: its files follow, as messages.
        !isCloud(step.harness!),
      );
      ({ laterAnswers, laterMessages } = built);
      if (step.harness?.kind === "codex") {
        laterMessages.push(...unsent.slice(1));
        await this.db
          .update(stepRuns)
          .set({ codexInputId: built.messages[0]?.id ?? null })
          .where(eq(stepRuns.id, step.id));
      }
      // What doesn't fit, received by the lost session or not, is owed again: it follows the start, numbered anew.
      await this.oweAgain(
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
      const startedFor = async (db: Db | Tx, where: SQL | undefined) => {
        if (step.placement?.kind !== "personal") return;
        await db.update(stepRuns).set({ workerStartedFor: owedIn }).where(where);
      };
      const renumber: Renumber = {
        expect: step.startInput,
        carried: async (tx, n) => {
          if (carriedAnswers.length) await tx.update(questions).set({ carriedIn: n }).where(inArray(questions.id, carriedAnswers));
          if (carriedMessages.length) await tx.update(messages).set({ carriedIn: n }).where(inArray(messages.id, carriedMessages));
          await tx
            .update(stepRuns)
            .set({ pendingAction: null })
            .where(and(eq(stepRuns.id, step.id), resumeOwned()));
          await startedFor(tx, eq(stepRuns.id, step.id));
        },
      };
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
      if (await this.refusedForScope(step)) return;
      await this.auditResume(step);
      const written = async () => {
        // A cloud session took what its prompt carries; a runner's start carries it until its receipt.
        await this.delivered(questions, carriedAnswers, sessionId);
        await this.delivered(messages, carriedMessages, sessionId);
        // A session its adapter doesn't number (`carried` never runs): recorded once written. Never over a numbered
        // one's, which a message sent since the frame left may have cleared.
        await startedFor(this.db, and(eq(stepRuns.id, step.id), isNull(stepRuns.startInput)));
        if (!step.resumeAfterSession) return;
        await this.db
          .update(stepRuns)
          .set({ resumeAfterSession: null, pendingAction: sql`case when ${resumeHanded()} then null else ${stepRuns.pendingAction} end` })
          .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, sessionId)));
        this.ask(step.id);
      };
      await this.launchHere(step.harness!, start, step, written, renumber);
    }
    // What didn't fit follows, owed again (`oweAgain`), once the start is written: the resumed session doesn't
    // know the old question ids, so those answers go as words (orphaned).
    if (laterAnswers.length || laterMessages.length) this.ask(step.id);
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
   * The session is gone. A write to the socket isn't a delivery to the session, and no event
   * proves which writes it read (one received after a write may have been sent before it): every
   * answer and chat message written since its start (or last resume) was written is marked
   * undelivered (answers orphaned, so they go as words), and the resume carries them again, even
   * those it saw: a duplicate beats a loss. Every path that resumes a lost session goes through
   * here first.
   */
  private async unconfirmNow(step: StepRow) {
    const out: Out[] = [];
    await this.db.transaction((tx) => this.unconfirm(tx, step, out));
    this.publish(out);
  }

  /**
   * Steers whose session is gone, so no `steer-result` will settle them: ordinary messages now, in
   * flight until a turn ends after them. Codex may not have taken one: it is sent again.
   */
  private async dropSteers(tx: Tx, step: StepRow) {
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

  private async unconfirm(tx: Tx, step: StepRow, out: Out[]) {
    await this.turn(tx, step, "unknown", out);
    await this.dropSteers(tx, step);
    // A runner session numbered by its adapter (protocol 43): delivered stays received. Its resume carries
    // again what its start carried and every input numbered after it (`toCarry`).
    if (step.startInput !== null) {
      await tx
        .update(stepRuns)
        .set({ carryFrom: step.startInput })
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.startInput, step.startInput)));
      return;
    }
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
    await tx
      .update(questions)
      .set({ deliveredAt: null, orphaned: true })
      .where(and(eq(questions.sessionId, step.sessionId!), eq(questions.status, "answered"), gte(questions.deliveredAt, since)));
  }

  /**
   * The answers or chat messages a resume carries, in their order: those owed (never received); for a
   * runner session lost after its start was numbered (`carryFrom`, protocol 43), also what that start
   * carried and every one numbered after it, taken or not: the gone CLI may have lost any of them
   * (a Codex session's messages: only its admitted input, never a completed turn's).
   * Answers are read through `checkedAnswer`.
   */
  private async toCarry(table: typeof questions, step: StepRow): Promise<QuestionRow[]>;
  private async toCarry(table: typeof messages, step: StepRow): Promise<MessageRow[]>;
  private async toCarry(table: typeof messages | typeof questions, step: StepRow): Promise<QuestionRow[] | MessageRow[]> {
    // As the step is now: its loss may have been recorded since its caller read it (`unconfirm`).
    const [now] = await this.db.select({ from: stepRuns.carryFrom, admitted: stepRuns.codexInputId }).from(stepRuns).where(eq(stepRuns.id, step.id));
    const from = now?.from ?? null;
    const admitted = now?.admitted ? eq(table.id, now.admitted) : undefined;
    const again =
      from === null
        ? undefined
        : or(table === messages && step.harness?.kind === "codex" ? undefined : or(eq(table.carriedIn, from), gt(table.input, from)), admitted);
    if (table === messages)
      return this.db
        .select()
        .from(messages)
        .where(and(eq(messages.stepRunId, step.id), eq(messages.role, "user"), or(isNull(messages.deliveredAt), again)))
        .orderBy(asc(messages.position));
    // For update: a revocation rewriting one (`endConsults`) is waited for, then checked.
    const rows = await this.db
      .select()
      .from(questions)
      .where(and(eq(questions.sessionId, step.sessionId!), eq(questions.status, "answered"), or(isNull(questions.deliveredAt), again)))
      .orderBy(asc(questions.answeredAt))
      .for("update");
    return Promise.all(rows.filter(isRunBound).map((q) => this.checkedAnswer(q)));
  }

  /**
   * A runner session's start (protocol 43) that was never received, as it goes again under its number:
   * built anew from rows, as every send is. A resume's prompt carries again what it carried
   * (`carried_in`), each answer checked again, and resumes the CLI session. A start that resumes no
   * CLI session gets a fresh folder: the runner may have made the first before the connection went.
   */
  private async startAgain(step: StepRow): Promise<StartParams> {
    const n = step.startInput!;
    const sessionId = step.sessionId!;
    const answers = (
      await this.db
        .select()
        .from(questions)
        .where(and(eq(questions.sessionId, sessionId), eq(questions.carriedIn, n)))
        .orderBy(asc(questions.answeredAt))
        .for("update")
    ).filter(isRunBound);
    const carried = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.stepRunId, step.id), eq(messages.carriedIn, n)))
      .orderBy(asc(messages.position));
    let start: StartParams = step.start!;
    if (step.cliSessionId || answers.length || carried.length || n > 1) {
      const waiting = (
        await this.db
          .select()
          .from(questions)
          .where(and(eq(questions.sessionId, sessionId), eq(questions.status, "pending"), eq(questions.orphaned, true)))
      ).filter(isRunBound);
      // Only a runner's numbered start comes here: it carries the same files again.
      const built = resumePrompt(step.cliSessionId ? null : start.prompt, await Promise.all(answers.map((q) => this.checkedAnswer(q))), carried, waiting, true);
      // What a check made longer since no longer fits: owed again, to follow the start.
      // What no longer fits is owed again, as `resumeHere`'s overflow is, while this start is still not received.
      await this.oweAgain(
        { id: step.id, sessionId },
        built.laterAnswers.map((q) => q.id),
        built.laterMessages.map((m) => m.id),
        n,
      );
      start = {
        ...start,
        prompt: built.prompt,
        ...(built.files.length ? { files: built.files } : {}),
        ...(step.cliSessionId ? { resumeCliSessionId: step.cliSessionId } : {}),
      };
    }
    if (start.resumeCliSessionId) return start;
    const runKey = `${step.runId}-${step.id}-${Date.now().toString(36)}`;
    await this.db
      .update(stepRuns)
      .set({ start: { ...step.start!, runKey } })
      .where(eq(stepRuns.id, step.id));
    return { ...start, runKey };
  }

  /**
   * What a resume's start doesn't carry, received by a lost session or not, is owed again (protocol 43):
   * numbered anew after that start, an answer as words (`orphaned`), and no longer Codex's admitted input,
   * which the turn's start would mark delivered. Both resume paths go through here (`resumeHere`,
   * `startAgain`). The step first, as every path takes it before its rows, and only while it still runs
   * `sessionId` (a continued chat's new session numbers its own); with `start`, only while that start is
   * the step's and not received (a receipt meanwhile delivered what it carried).
   */
  private async oweAgain(step: { id: string; sessionId: string }, answers: string[], owed: string[], start?: number): Promise<void> {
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
   * A runner's receipt of the session's inputs up to `n` (protocol 43), in an event's transaction or
   * from its `hello` (`source`): its start is delivered once `n` reaches its number, and so is what
   * that start carries; so is every input numbered up to `n`.
   */
  private async receipt(tx: Tx, step: StepRow, n: number, source: "receipt" | "hello") {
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
  private async receivedAtHello(step: StepRow, n: number) {
    await this.db.transaction(async (tx) => {
      const [now] = await tx
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, step.sessionId!)))
        .for("update");
      if (now) await this.receipt(tx, now, n, "hello");
    });
  }

  /** The session's answers not received yet, as recorded: each write checks its own again (`writeAnswer`), after its own place's gate. */
  private async undeliveredAnswers(sessionId: string) {
    const rows = await this.db
      .select()
      .from(questions)
      .where(and(eq(questions.sessionId, sessionId), eq(questions.status, "answered"), isNull(questions.deliveredAt)))
      .orderBy(asc(questions.answeredAt));
    return rows.filter(isRunBound);
  }

  /**
   * A consult's answer, as its asker may get it now: when a right was taken back since it was
   * recorded, its recorded answer is replaced by the reason, for good, and never sent. Every
   * path that sends answers reads them through here: each write's (`writeAnswer`), a resume's carriage (`toCarry`, `startAgain`).
   */
  private async checkedAnswer(q: QuestionRow): Promise<QuestionRow> {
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
    const [replaced] = await this.db
      .update(questions)
      .set({ answer: failed(problem) })
      .where(and(eq(questions.id, q.id), isNull(questions.deliveredAt)))
      .returning();
    // One its session received before, which a resume carries again, keeps its record and goes as the refusal.
    return replaced ? runBound(replaced) : { ...q, answer: failed(problem) };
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
    await this.hold(tx, step.id, { kind: "resume" }, out, hold, { need: 1, ...(by ? { by } : {}) });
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
      const [cleared] = await tx
        .update(stepRuns)
        .set({ pendingAction: sql`${stepRuns.pendingAction} - 'paused' - 'need' - 'call' - 'by'` })
        .where(eq(stepRuns.id, row.id))
        .returning();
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
    await this.turn(tx, step, "idle", out);
    await this.heldInputsBack(tx, step);
    if (!step.resumeAfterSession)
      await tx
        .update(stepRuns)
        .set({ resumeAfterSession: { sessionId: step.sessionId!, ended: false } })
        .where(eq(stepRuns.id, step.id));
    return "stop";
  }

  /**
   * What a held CLI session (`holdCli`) may not have read, given back at its held turn-end and again at
   * its end, which may come without one (its CLI exited, a release or a reconnect stopped it): a chat's
   * message, a steer the hold cut on its way, a Codex input. Each goes again in the resume's prompt; one
   * it ran is in its transcript too, which the agent then sees twice. Given back once: its queue rows are
   * acknowledged, so a second call, or a later hold of the resumed turn, finds nothing.
   */
  private async heldInputsBack(tx: Tx, step: StepRow) {
    // A steer's result, if one still comes, then matches nothing.
    const sent = await tx
      .update(chatQueue)
      .set({ state: "dispatched", ackedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(chatQueue.stepRunId, step.id), or(eq(chatQueue.state, "steering"), and(eq(chatQueue.state, "dispatched"), isNull(chatQueue.ackedAt)))))
      .returning({ id: chatQueue.id });
    // Owed again: a write still settling marks nothing delivered (a runner's waits for its receipt, and this numbers it anew).
    if (sent.length)
      await tx
        .update(messages)
        .set({ deliveredAt: null, input: null, carriedIn: null })
        .where(
          and(
            eq(messages.stepRunId, step.id),
            inArray(
              messages.id,
              sent.map((m) => m.id),
            ),
          ),
        );
    if (step.harness?.kind === "codex" && step.codexInputId) {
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

  /** Tells a CLI session its step is held at a limit (`holdCli`), without waiting for it. */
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
   * session's turn ended (`heldTurnEnded`).
   */
  /** `own`: the event is Dispand's own (the cloud runner's), so its error message may be a stored one; a runner's words are stored as they came. */
  private async apply(tx: Tx, step: StepRow, event: CloudEvent, out: Out[], own = false): Promise<"advance" | "resume" | "wake" | "limits" | "stop" | null> {
    // What a session's calls used counts whatever became of its step: its outputs may have completed it first.
    if (event.type === "usage") return this.meterUsage(tx, step, event);
    // A closed step keeps its transcript and questions as they were.
    if (!OPEN_STEP.includes(step.status)) return null;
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
          .set({ result: { toolCallId, turnId, args, record } })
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
        // The worker its grant's end stopped mid-turn is gone: its action goes on, every check run again (`resumeHere`).
        // Not a chat whose resumed turn has ended since (idle): the reason stays on its row after a resume, as every pause's does.
        if (step.placement?.kind === "personal" && step.pendingAction?.paused === "grant" && !step.working && step.turnStatus !== "idle") return "resume";
        // A personal chat's worker retired between turns (its grant ended with the turn): it stays idle, and its
        // next input starts a fresh worker (`chatInput`).
        if (step.placement?.kind === "personal" && step.turnStatus === "idle" && !(await stepGrant(tx, step.id))) return null;
        await this.turn(tx, step, "unknown", out);
        await this.dropSteers(tx, step);
        return null;
      case "turn-start":
        // Provider activity proves the admitted input arrived, even if its socket write is still settling.
        if (step.harness?.kind === "codex" && step.codexInputId) {
          await tx
            .update(messages)
            .set({ deliveredAt: new Date(), writtenAt: sql`coalesce(${messages.writtenAt}, now())` })
            .where(eq(messages.id, step.codexInputId));
          await tx.update(questions).set({ deliveredAt: new Date() }).where(eq(questions.id, step.codexInputId));
        }
        if (step.turnId && step.turnId !== event.turnId) {
          await this.expire(tx, eq(questions.stepRunId, step.id), out, "stopped");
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
        if (event.outcome === "requested" && event.turnId === step.turnId) await this.withdrawTurn(tx, step, event.turnId, out);
        return null;
      case "cli-session":
        await tx.update(stepRuns).set({ cliSessionId: event.cliSessionId }).where(eq(stepRuns.id, step.id));
        return null;
      case "received":
        await this.receipt(tx, step, event.n, "receipt");
        return null;
      case "text":
        await this.text(tx, step, event, out);
        return null;
      case "tool": {
        if (event.status !== "started") return null;
        const [row] = await tx
          .insert(messages)
          .values({ id: newId("msg"), ownerId: await personOf(tx, step.runId), runId: step.runId, stepRunId: step.id, role: "tool", text: event.name })
          .returning();
        out.push({ type: "message", message: messageView(row!) });
        return null;
      }
      case "question": {
        // Its run has ended: nobody is asked, and no slot would take the answer to it (`closeEnded`).
        const [run] = await tx.select({ status: runs.status }).from(runs).where(eq(runs.id, step.runId));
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
        });
        // A question to a person outside a chat is an escalation: it goes where its hops say
        // (`firstHop`), or nowhere (null) when its agent may not ask a person. In a chat, the
        // person talking is asked, whatever the mode and whatever `to` names.
        const routed = event.payload.kind === "choice" && !step.start?.interactive ? await firstHop(tx, step.runId, event.payload.to) : undefined;
        const addressee = routed?.addresseeId ?? (await addresseeOf(tx, step.runId));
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
          // A consult asks nothing of a person: it is no interaction, and no Inbox item; nor is a refused escalation.
          if (row.kind !== "consult" && routed !== null) await recordInteraction(tx, row, "created");
          // A request for approval that names a proposal of this run: the question is for that proposal.
          if (event.payload.kind === "permission" && event.payload.toolName === REQUEST_APPROVAL) {
            row.proposalId = await attachProposal(tx, step.runId, row.id, event.payload.input);
            if (row.proposalId) await tx.update(questions).set({ proposalId: row.proposalId }).where(eq(questions.id, row.id));
          }
          out.push({ type: "question", question: questionView(row) });
          // The resumed session asks for itself now: questions of the session it replaced expire.
          await this.expire(tx, and(eq(questions.stepRunId, step.id), eq(questions.orphaned, true))!, out);
          await this.recordAsk(tx, row, routed, out);
        }
        await this.syncWaiting(tx, step.id, step.runId, out);
        return null;
      }
      case "turn-end": {
        if (event.held) return this.heldTurnEnded(tx, step, out);
        if (event.turnId ? event.turnId !== step.turnId : step.turnId !== null) return null;
        await this.turn(tx, step, "idle", out);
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
          if (step.turnId && step.interruptAfterPosition !== null) await this.withdrawTurn(tx, step, step.turnId, out);
          else await release(tx, step, out, this.refused);
          await tx.update(stepRuns).set({ codexInputId: null, turnId: null }).where(eq(stepRuns.id, step.id));
          return "wake";
        }
        // The durable boundary also covers a crash after the harness stopped but before its acknowledgment.
        // A chat that holds no slot (its turn waited on a question) may still owe it a steer: `wake` takes one to send it.
        if (step.turnId && step.interruptAfterPosition !== null) {
          await this.withdrawTurn(tx, step, step.turnId, out);
          return !step.working && (await undeliveredMessages(tx, step.id)).length ? "wake" : null;
        }
        // A chat between turns waits for the owner's next message: it holds no slot meanwhile. A
        // message sent before this was applied (the last of the transcript) started its next turn
        // on the slot it holds: that turn's end gives it back.
        if (!step.start?.interactive || !step.working) return step.start?.interactive ? "wake" : null;
        const [last] = await tx.select({ role: messages.role }).from(messages).where(eq(messages.stepRunId, step.id)).orderBy(desc(messages.position)).limit(1);
        // A message held by a paused root (`hold`) started no turn: the slot goes back too.
        if (last?.role !== "user" || !(await rootGoing(tx, step.runId, this.refused, step.id))) await release(tx, step, out, this.refused);
        return null;
      }
      case "outputs-accepted":
        // Outside a chat, without expected outputs, the `result` that follows completes the step with
        // the agent's last message: a runner's `submit_outputs` called with nothing to hand back changes nothing.
        if (!step.start?.interactive && !step.start?.expectedOutputs.length) return null;
        return (await this.complete(tx, step, event.values, out)) ? "advance" : null;
      case "result":
        // With expected outputs, only `outputs-accepted` completes a step.
        if (step.start?.expectedOutputs.length) {
          await this.fail(tx, step, stored("engine.fail.noOutputs"), out);
          return null;
        }
        return (await this.complete(tx, step, { result: event.text }, out)) ? "advance" : null;
      case "error":
        // Its runner stopped this personal worker because its grant ended (`GRANT_ENDED`, whatever kind marks it):
        // its enrollment ended, a check denied it, or its deadline passed while Dispand couldn't renew it. The
        // engine's own pause ended it, or it was between turns: nothing more, as at its retirement. Mid-turn,
        // its session is lost and it pauses for why; when its checks still pass, until its worker is gone
        // (`grant`, `session-ended`). It goes on only on a fresh grant, every check run again.
        if (step.placement?.kind === "personal" && event.message === GRANT_ENDED && ACTIVE_STEP.includes(step.status)) {
          if (!step.working && (step.pendingAction?.paused || step.turnStatus === "idle")) return null;
          const checked = await checkPlacement(tx, step.id);
          await this.unconfirm(tx, step, out);
          await this.pauseIn(tx, step.id, { kind: "resume" }, checked.kind === "paused" ? checked.reason : "grant", out);
          return null;
        }
        // A personal step this engine paused had its grant, and so its worker, ended by that pause: whatever that
        // worker reports fails nothing and resumes nothing; the step waits for its recovery. A replacement holds a
        // grant of its own, and its errors count.
        if (step.placement?.kind === "personal" && (step.pendingAction as { paused?: unknown } | null)?.paused && !(await stepGrant(tx, step.id))) return null;
        // A session held at a limit and being ended (`holdCli`): its end fails nothing, it resumes once the limit lets it.
        if (!event.kind && endingHeld(step)) return null;
        // A start resent to a session the runner still has: it is live, nothing failed. Its receipt came first.
        if (event.kind === "already-running") return null;
        if (event.kind === "not-running") {
          if (staleNotRunning(step)) return null;
          await this.unconfirm(tx, step, out);
          return "resume";
        }
        // Its transcript is gone: the next session of this step starts fresh (`reopen`).
        if (event.kind === "cannot-resume") {
          await transcriptGone(tx, step);
          spanEvent("engine.transcript", { "dispand.transcript.action": "gone", "dispand.step.id": step.id });
        }
        await this.fail(tx, step, own ? event.message : plainText(event.message), out);
        return null;
    }
  }

  /** Applies `nextActions` (starts, completes, skips, fails, loop iterations, finish) until nothing changes. */
  private async advance(runId: string): Promise<void> {
    for (;;) {
      const [run] = await this.db.select().from(runs).where(eq(runs.id, runId));
      if (!run || !ACTIVE_RUN.includes(run.status)) return;
      const def = await defOf(run, this.db);
      const steps = await this.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
      const nodes = new Map(nodesOf(def).map((n) => [n.id, n]));
      let changed = false;
      const scheduledFor = run.trigger.type === "schedule" ? new Date(run.trigger.scheduledFor) : run.createdAt;
      const outputs =
        run.trigger.type === "event" || run.trigger.type === "poll" || run.trigger.type === "consult" || run.trigger.type === "stem"
          ? run.trigger.outputs
          : undefined;
      for (const [i, action] of nextActions(def, steps, { scheduledFor, ...(outputs ? { outputs } : {}) }).entries()) {
        // An action before it may have failed the run (a start's `failNow`, or a Tool's call already settled): nothing more of the batch applies.
        if (i > 0 && !ACTIVE_RUN.includes((await this.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status)) return;
        const out: Out[] = [];
        if (action.type === "finish") {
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
        } else if (action.type === "tool") await this.startTool(run, def, steps, step, out);
        else if (action.type === "fail") {
          // The run fails with the step: nothing else of it starts.
          await this.runTx(runId, (tx) => this.fail(tx, step, action.error, out));
          this.publish(out);
          return;
        } else if (nodes.get(action.nodeId)!.type === "loop") changed = (await startLoop(this.db, step, out)) || changed;
        else await this.startSession(run, def, steps, nodes.get(action.nodeId)!, step);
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
   * Starts a ready Tool step: claimed (pending → running, so a retried or concurrent advance calls
   * nothing), then its call goes out without being awaited, so nothing that advances the run waits
   * on a tool. Once it settles the step completes (and the run goes on) or fails with the run. A
   * call cut by `stop()` writes nothing: the next start's `recover` fails the step.
   */
  private async startTool(run: RunRow, def: WorkflowDef, steps: StepRow[], step: StepRow, out: Out[]) {
    const node = def.steps.find((s) => s.id === step.nodeId);
    if (node?.type !== "tool") return;
    // Asked before the claim, so the process that calls the tool is the one the gate admitted.
    if (this.gate && !(await this.admits("tool", step))) return;
    const [claimed] = await this.db
      .update(stepRuns)
      .set({ status: "running", startedAt: new Date(), pendingAction: null })
      .where(and(eq(stepRuns.id, step.id), eq(stepRuns.status, "pending")))
      .returning();
    if (!claimed) return;
    out.push({ type: "step", step: stepView(claimed) });
    const values = toolValues(def, steps, step.nodeId, step.iteration);
    // Cut by `stop()` (the process ends) or by `stopRun` (this run only).
    const cut = new AbortController();
    this.toolCalls.set(claimed.id, cut);
    const signal = AbortSignal.any([this.stopping.signal, cut.signal]);
    const call = this.track(`tool:${claimed.id}`, async () => {
      const result = await this.toolSteps.run(run.workspaceId, node, values, signal).catch((err: unknown) => {
        logError("tool step failed", err, { ref: claimed.id });
        return { ok: false as const, error: stored("engine.fail.toolFailed") };
      });
      if (signal.aborted) return;
      const settled: Out[] = [];
      await this.runTx(run.id, async (tx) => {
        if (result.ok) await this.complete(tx, claimed, result.outputs, settled);
        else await this.fail(tx, claimed, result.error, settled);
      });
      this.publish(settled);
      if (result.ok) await this.advance(run.id);
    })
      .catch((err: unknown) => logError("tool step failed", err, { ref: claimed.id }))
      .finally(() => this.toolCalls.delete(claimed.id));
    this.keep(call);
  }

  /** The run's Tool steps left running with no call under way in this process (nor, with a gate, elsewhere): each fails (with the run). */
  private async failInterruptedTools(runId: string) {
    const [run] = await this.db.select().from(runs).where(eq(runs.id, runId));
    if (!run) return;
    const def = await defOf(run, this.db);
    const running = await this.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.status, "running")));
    for (const step of running) {
      if (def.steps.find((s) => s.id === step.nodeId)?.type !== "tool" || this.inFlight.has(`tool:${step.id}`)) continue;
      // Its call may still be under way in another process: the gate admits only those whose caller is gone.
      if (this.gate && !(await this.admits("failTool", step))) continue;
      await this.failNow(step, TOOL_RESTARTED);
    }
  }

  /** A step's session, started in its own span (inside the Job's, for a Job). */
  private startSession(run: RunRow, def: WorkflowDef, steps: StepRow[], node: WorkflowNode, step: StepRow): Promise<void> {
    const traced = () =>
      traces.startActiveSpan(
        "engine.session.start",
        { attributes: { "dispand.run.id": run.id, "dispand.step.id": step.id, "dispand.node.id": node.id } },
        async (span) => {
          try {
            await this.openSession(run, def, steps, node, step);
          } catch (err) {
            recordError(span, errorKind(err));
            throw err;
          } finally {
            span.end();
          }
        },
      );
    return run.source === "agent" ? inJobTrace(run, () => withJob(run.id, traced)) : traced();
  }

  private async openSession(run: RunRow, def: WorkflowDef, steps: StepRow[], node: WorkflowNode, step: StepRow) {
    // Queued: it starts when it is handed a slot (`slots.ts`), not before.
    if (step.queuedAt) return;
    const resolved = await sessionHarness(this.db, run, node, step);
    if ("problem" in resolved) return this.failNow(step, resolved.problem);
    const { systemPrompt, h, harness, runnerRow, placement } = resolved;
    const values = valuesFor(def, steps, node.id, step.iteration);
    const prompt = renderPrompt(node.prompt ?? "", values, othersValues(def, run.source === "agent", node.id));
    // A chat started again without its transcript (gone, or its harness changed) is told the
    // conversation so far: a session's own transcript is the only history it reads.
    const earlier = node.kind === "trigger" ? earlierConversation(await deliveredTranscript(this.db, step.id), TEXT - prompt.length - 2) : "";
    const start: StartParams = {
      sessionId: newId("ses"),
      // One folder per session: the run and the step (a resume reuses its own).
      runKey: step.startedAt ? `${run.id}-${step.id}-${newId("ses")}` : `${run.id}-${step.id}`,
      // A Job's memory joins it when the start is sent (`launch`).
      systemPrompt,
      prompt: earlier ? [prompt, earlier].filter(Boolean).join("\n\n") : prompt,
      expectedOutputs:
        deriveExpectedOutputs(
          def,
          await loadTableSchemas(this.db, run.workspaceId, tableIdsOf(def)),
          await loadToolSchemas(this.db, run.workspaceId, toolIdsOf(def)),
        )[node.id] ?? [],
      interactive: node.kind === "trigger",
      ...(run.snapshot?.only ? { restricted: true as const } : {}),
    };
    // A Job's session may ask the agents of its snapshot that its agent still has (each call is
    // checked again, `consultProblem`); a workflow's agent step, or a restricted Job, has no `ask`.
    const job = run.snapshot && !run.snapshot.only ? run.snapshot : null;
    const consults = job ? await agentTargets(this.db, job.consults ?? [], run.agentId!) : [];
    // And the people of its snapshot it may still ask (each ask is routed again, `firstHop`).
    const people = job ? await escalationTargets(this.db, job.escalations ?? [], run.agentId!) : [];
    // A runner session lists as many as the protocol carries (sorted by name), and offers only those.
    const targets = isCloud(harness) ? [...consults, ...people] : [...consults.slice(0, 50), ...people.slice(0, 50)];
    if (targets.length) start.askTargets = targets;
    const [modes] = job
      ? await this.db
          .select({ consult: agents.consultMode, escalate: agents.escalateMode, prefer: agents.preferAgents })
          .from(agents)
          .where(eq(agents.id, run.agentId!))
      : [];
    // With escalation on, a question with nobody named reaches a person (`firstHop`): `ask` is offered even with nobody listed.
    if (modes && modes.escalate !== "disabled") start.escalate = true;
    if (modes?.prefer && modes.consult !== "disabled" && modes.escalate !== "disabled") start.preferAgents = true;
    // A fresh start goes to its harness's runner as it is now, not to one a former session left on
    // the row (its harness moved since, `runners.move`), which may be revoked.
    if (await this.refusedForScope(step, isCloud(harness) ? step.runnerId : harness.runnerId)) return;
    // A person waits on a manual run; the other starts are new work.
    const cls: QueueClass = run.trigger.type === "manual" ? "person" : "new";
    const held: Out[] = [];
    const [started, queued] = await this.db.transaction(async (tx) => {
      // The step's row first, then its harness's (`slots.ts`): a step no longer pending takes nothing.
      const [open] = await tx
        .select({ id: stepRuns.id, placement: stepRuns.placement })
        .from(stepRuns)
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.status, "pending")))
        .for("update");
      if (!open) return [];
      // Its credential is chosen once, when it is authorized, queued or not (`runners/grants.ts`).
      if (!open.placement) await tx.update(stepRuns).set({ placement }).where(eq(stepRuns.id, step.id));
      // Its root paused at a checkpoint: it starts once the root goes on (`goOn`).
      if (!(await rootGoing(tx, run.id, this.refused, step.id))) {
        await this.hold(tx, step.id, { kind: "start" }, held);
        return [];
      }
      const life = {
        workspaceId: run.workspaceId,
        ownerId: run.ownerId,
        actor: { type: "job", runId: run.id },
        agentId: run.agentId,
        jobId: run.id,
        resource: { type: "job", id: run.id },
      } as const;
      if ((await take(tx, { id: step.id, harnessId: h.id }, cls, this.refused)) === "queued") {
        if (run.source === "agent") await recordAudit(tx, { ...life, action: "job.queued", details: { harnessId: h.id, harnessName: h.name } });
        return [undefined, (await tx.select().from(stepRuns).where(eq(stepRuns.id, step.id)))[0]];
      }
      const begun = await tx
        .update(stepRuns)
        .set({
          status: "running",
          sessionId: start.sessionId,
          harness,
          runnerId: isCloud(harness) ? CLOUD_SOURCE : harness.runnerId,
          start,
          startedAt: new Date(),
          pendingAction: null,
        })
        .where(eq(stepRuns.id, step.id))
        .returning();
      if (run.source === "agent") {
        await recordAudit(tx, {
          ...life,
          action: "job.started",
          details: { harnessId: h.id, harnessName: h.name, ...(runnerRow ? { runnerId: runnerRow.id, runnerName: runnerRow.name } : {}) },
        });
      }
      return begun;
    });
    this.publish(held);
    if (queued) this.publish([{ type: "step", step: stepView(queued) }]);
    if (!started) return;
    annotate({ "dispand.harness.kind": harness.kind, "dispand.session.id": start.sessionId });
    this.publish([{ type: "step", step: stepView(started) }]);
    // Chat messages sent while it was queued go once the start is written (an unwritten one is
    // resent with them by the runner's reconcile).
    await this.launch(harness, start, started, start.interactive ? async () => this.ask(started.id) : undefined);
  }

  /**
   * Hands a session start to the harness, with a Job's memory as it is now (`withMemory`): every start, first
   * or sent again, goes this way. Decided in the session's write turn (`inTurn`), on its step read again there
   * (`still`): nothing goes if the step ended, moved to another session, or had a start written or numbered
   * since `step` was read (that start already did what was decided), or was held since. A cloud start settles
   * once written (or found not to go); a runner's once queued in its turn. `asked`: its caller asked the gate
   * for it (`handOver`).
   */
  private async launch(harness: Harness, start: StartParams, step: StepRow, written?: () => Promise<void>, asked = false) {
    if (!asked && this.gate && !(await this.admits("launch", step))) return;
    let handed!: () => void;
    const decided = new Promise<void>((resolve) => (handed = resolve));
    // What its caller checked may have changed while it waited for its turn: checked again there.
    const turn = this.inTurn(start.sessionId, async () => {
      const now = await this.still(step);
      // Held since it was read (its root paused, its slot given back: `reconcile`): it goes once handed a slot.
      if (!now || now.pendingAction || !holdsSlot(now)) return;
      // Its root paused at a checkpoint: the slot goes back, the start waits on.
      if (!(await rootGoing(this.db, now.runId, this.refused, now.id))) return this.holdNow(now.id, { kind: "start" });
      if (await this.refusedForScope(now)) return;
      await this.launchHere(harness, start, now, written, undefined, handed);
    });
    // A cloud start is awaited: at boot, its record lands before the cloud runner's recovery reads. A runner's
    // until it is decided and handed to its adapter, never for its write: a runner that stops reading would hold
    // its caller (the scheduler's tick among them) up to the write deadline. A failure before then rejects there.
    if (isCloud(harness)) return turn;
    this.keep(turn.catch(() => undefined));
    await Promise.race([decided, turn]);
  }

  /**
   * `launch` in the session's write turn, on `step` as read there; a resume's start (`renumber`) comes from
   * `resumeHere`. Its grant is issued here, after every check: one per start that goes.
   */
  private async launchHere(harness: Harness, start: StartParams, step: StepRow, written?: () => Promise<void>, renumber?: Renumber, handed?: () => void) {
    // A runner session's start numbered and never received: on its runner's connection already, nothing more
    // (no grant, no write; its receipt is on its way); otherwise it goes again under its number, as it was.
    if (!renumber && step.startInput !== null && !step.startDeliveredAt) {
      if (await this.adapter.onItsWay?.(step.sessionId!, step.startInput)) return;
      start = await this.startAgain(step);
    }
    const sent = await withMemory(this.db, harness, step, start);
    // A snapshot no writer makes (a bug, a migration) fails the step rather than run on a guess.
    if (!sent) return await this.failNow(step, STATE_UNREADABLE);
    // Stopped while its memory was read: it never starts. A stop committed after this read is sent
    // after the start, on the same connection.
    const [now] = await this.db.select({ status: stepRuns.status, placement: stepRuns.placement }).from(stepRuns).where(eq(stepRuns.id, step.id));
    if (!now || !ACTIVE_STEP.includes(now.status)) return;
    // A personal action gets a grant of its own for this start, after its checks; or it pauses.
    const issued =
      now.placement?.kind === "personal"
        ? await issueGrant(this.db, step.id, (tx, grant) =>
            this.auditPersonal(tx, step.id, "job.grantIssued", {
              grantId: grant.id,
              enrollmentId: grant.enrollmentId,
              ...(step.runnerId ? { runnerId: step.runnerId } : {}),
            }),
          )
        : null;
    if (issued && "paused" in issued) {
      await this.pausePersonal(step.id, { kind: step.startDeliveredAt ? "resume" : "start" }, issued.paused);
      return;
    }
    await this.dispatch(harness, sent, step, issued?.grant, { written, renumber, handed });
  }

  /**
   * The step read again in its session's write turn, to decide a start on: while it still runs that session,
   * active, with the start `listed` was read with (neither written nor numbered since).
   */
  private async still(listed: StepRow): Promise<StepRow | undefined> {
    const [now] = await this.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.id, listed.id), eq(stepRuns.sessionId, listed.sessionId!), inArray(stepRuns.status, ACTIVE_STEP)));
    const same = now?.startInput === listed.startInput && now.startDeliveredAt?.getTime() === listed.startDeliveredAt?.getTime();
    return same ? now : undefined;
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

  /**
   * A personal action can't spend its subscription now (`runners/grants.ts`): its grants end and
   * what it was about to do waits, holding no slot, as a held step does. It never moves to another credential.
   */
  private async pausePersonal(stepId: string, action: PendingAction, reason: Paused) {
    const out: Out[] = [];
    await this.db.transaction(async (tx) => {
      // Its run first, as every path that changes a run's row and its steps (the token below; `lockRun`).
      const [step] = await tx.select({ runId: stepRuns.runId }).from(stepRuns).where(eq(stepRuns.id, stepId));
      if (!step) return;
      await lockRun(tx, step.runId);
      await this.pauseIn(tx, stepId, action, reason, out);
    });
    this.publish(out);
  }

  /** `pausePersonal` inside `tx`, its run locked, what it tells left in `out`. */
  private async pauseIn(tx: Tx, stepId: string, action: PendingAction, reason: Paused, out: Out[]) {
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
    await this.hold(tx, stepId, action, out);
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
  private async personalUse(stepId: string, answers: QuestionRow[] = [], action: PendingAction = { kind: "deliver" }): Promise<boolean> {
    const checked = await checkPlacement(this.db, stepId);
    if (checked.kind === "workspace") return true;
    // Another person's (or an agent's) answer waits for the subscriber.
    if (checked.kind === "personal" && !answers.some((q) => this.otherAnswerer(checked.actorId, q))) return true;
    await this.pausePersonal(stepId, action, checked.kind === "paused" ? checked.reason : "actor");
    return false;
  }

  /**
   * Whether a personal step's answer may go to its session now: whoever gave it, only to the worker
   * that asked, while its grant holds (renewed by the placement's checks); no replacement worker holds
   * the request it answers, so otherwise the action pauses for explicit recovery. Another person's
   * also waits, its worker kept, for the subscriber's own consent (`consent`), and goes only while
   * that person may still answer it; an agent's never goes.
   */
  private async personalAnswer(q: QuestionRow): Promise<boolean> {
    const stepId = q.stepRunId!;
    const checked = await checkPlacement(this.db, stepId);
    if (checked.kind === "workspace") return true;
    if (checked.kind === "paused") return this.pauseDelivery(stepId, checked.reason);
    if (!this.otherAnswerer(checked.actorId, q)) {
      const [own] = await this.db.select().from(questions).where(eq(questions.id, q.id));
      if (!own || own.orphaned || !own.grantId || !(await checkGrant(this.db, checked.runnerId, own.grantId))) return this.pauseDelivery(stepId, "worker");
      return true;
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
      await this.auditPersonal(tx, step.id, "question.awaitingConsent", { enrollmentId }, undefined, row.id);
      // With the step as locked: one that ended meanwhile is told as ended, as `consentsEnded` would.
      out.push({ type: "question", question: questionView(runBound(row), step) });
      return row;
    });
    this.publish(out);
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
      await this.auditPersonal(tx, locked.stepRunId, "question.consented", { enrollmentId: awaiting.enrollmentId }, { type: "user", userId }, questionId);
      return runBound(q!);
    });
    counts.counter("dispand.personal.consents").add(1, { "dispand.result": given ? "given" : "refused" });
    if (!given) return false;
    emitLog("engine", "info", "personal answer consented", { "dispand.question.id": questionId, "dispand.step.id": given.stepRunId ?? "" });
    this.publish([{ type: "question", question: questionView(given) }]);
    this.ask(given.stepRunId!);
    return true;
  }

  /** A personal action's Audit row (`job.grantIssued`, `job.paused`): ids and kinds only. */
  /** `by`: who acted, the Job unless named; `on`: a question's row, the Job's unless named. */
  private async auditPersonal(
    tx: Tx,
    stepId: string,
    action: "job.grantIssued" | "job.paused" | "question.awaitingConsent" | "question.consented",
    details: AuditDetails,
    by?: AuditActor,
    questionId?: string,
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
   * Writes a start as it is to the harness, in the session's write turn (`launchHere`), without waiting for it
   * to arrive. Once written, the step records it in that turn (and `written` runs), and the session's sender is
   * asked: what waited for the start goes after it. Unwritten, the runner's next reconcile sends it again. A
   * failure fails the step, never its caller.
   */
  private async dispatch(
    harness: Harness,
    start: StartParams,
    step: StepRow,
    grant: Grant | undefined,
    { written, renumber, handed }: { written?: (() => Promise<void>) | undefined; renumber?: Renumber | undefined; handed?: (() => void) | undefined },
  ): Promise<void> {
    // How the start ended, once it has: delivered, waiting for its runner, refused, or failed.
    const outcome = (result: string) => counts.counter("dispand.sessions.started").add(1, { "dispand.harness.kind": harness.kind, "dispand.result": result });
    // Out of the protocol's bounds, the runner would refuse it and every reconcile would resend it.
    const problem = isCloud(harness) ? null : startProblem(harness, start);
    if (problem) {
      outcome("refused");
      const out: Out[] = [];
      const failed = this.runTx(step.runId, (tx) => this.fail(tx, step, problem, out))
        .then(() => this.publish(out))
        .catch((err: unknown) => logError("session start failed", err, { ref: step.id }));
      this.keep(failed);
      return;
    }
    try {
      const starting = this.adapter.start(harness, start, grant, renumber);
      handed?.();
      const on = await starting;
      // Not to go at all (its step stopped, or another resume numbered its session since), or not written.
      if (on === null) return outcome("stopped");
      if (!on) return outcome("offline");
      // With the connection it went on: a cloud session reported on a later one without it was lost (`reconcile`).
      // Delivered now unless its adapter numbered it (a runner's, protocol 43): then its receipt says so. A cloud
      // resume is, with its record, the one a slot was handed for, if one was: a hand-over reading after it finds
      // it done (a runner's start clears it as it is numbered, `Renumber.carried`).
      await this.db
        .update(stepRuns)
        .set({
          startDeliveredAt: sql`case when ${stepRuns.startInput} is null then now() else ${stepRuns.startDeliveredAt} end`,
          startConnection: typeof on === "string" ? on : null,
          ...(renumber
            ? { pendingAction: sql`case when ${stepRuns.startInput} is null and ${resumeOwned()} then null else ${stepRuns.pendingAction} end` }
            : {}),
        })
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, start.sessionId)));
      await written?.();
      this.ask(step.id);
      // Last: a failure above is counted once, as failed.
      outcome("ok");
    } catch (err) {
      outcome("failed");
      logError("session start failed", err, { ref: step.id });
      await this.failNow(step, stored("engine.fail.sessionNotStarted"));
    }
  }

  /**
   * Rights shrink at once: a Job told of a row's change never gets it once its agent may no
   * longer read that table, nor a Job told of a poll's item once its agent lost the tool or the
   * action stopped being pollable, however long its start waited (a runner offline, a resume).
   * Called right before each start of its session is sent; fails the step and says so when it must not go.
   */
  /** `runnerId`: the runner it goes to, by default the one on its row. */
  private async refusedForScope(step: StepRow, runnerId = step.runnerId): Promise<boolean> {
    const problem = await lostScope(this.db, step.runId, runnerId);
    if (!problem) return false;
    await this.failNow(step, problem);
    return true;
  }

  /**
   * The sender's input section (`deliver`, `ask`): the answers and chat messages the step's session is owed
   * go now, decided as things are then. Only once its runner's catch-up has decided the session (it may be
   * lost), on a slot, once its start is written; for each kind owed, once its gate admits it (refused, it
   * writes nothing, not even a hold). Then in its runner's order: the rows its adapter numbered first, in their
   * numbers' order (a runner takes them so, and refuses a gap), then the others, answers first. Each goes in the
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
    const answers = await this.undeliveredAnswers(sessionId);
    const owed = await undeliveredMessages(this.db, stepId);
    if (!answers.length && !owed.length) return;
    const place = { id: stepId, sessionId };
    const rows = [
      ...(answers.length && (!this.gate || (await this.admits("answer", place))) ? answers.map((q) => ({ n: q.input, q })) : []),
      ...(owed.length && (!this.gate || (await this.admits("message", place))) ? owed.map((m) => ({ n: m.input, m })) : []),
    ];
    const order = (n: number | null) => n ?? Number.MAX_SAFE_INTEGER;
    // A row that failed (a database error) is logged, the rest tried, then the pass fails with it: a caller waiting for
    // the pass (`deliver`) learns the work isn't done, and calls again.
    let failed: { error: unknown } | undefined;
    for (const row of rows.sort((a, b) => order(a.n) - order(b.n))) {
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

  /**
   * Whether the step's root goes on and its organization may be used (`rootGoing`). When not, its step waits,
   * holding no slot: held once, as a second hold would take for a handed slot the one a turn under way keeps.
   */
  private async going(step: StepRow): Promise<boolean> {
    if (await rootGoing(this.db, step.runId, this.refused, step.id)) return true;
    const [now] = await this.db.select({ pendingAction: stepRuns.pendingAction }).from(stepRuns).where(eq(stepRuns.id, step.id));
    if (now && !now.pendingAction) await this.holdNow(step.id, { kind: "deliver" });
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
  private inTurn<T>(sessionId: string, write: () => Promise<T>): Promise<T> {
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
    const checked = await this.checkedAnswer(runBound(row));
    // A personal step's checks its actor and enrollment again before it goes.
    if (step.placement?.kind === "personal" && checked.stepRunId && !(await this.personalAnswer(checked))) return this.held(step, checked.input);
    if (checked.orphaned && !(await this.admitCodexInput(sessionId, checked.id))) return this.held(step, checked.input);
    // Numbered only while it is still owed as decided here: as words or not (`numberInput`).
    const input = { table: "questions", id: checked.id, orphaned: checked.orphaned } as const;
    // Who answered goes with the answer itself: an agent's is never shown as the owner's.
    const written = checked.orphaned
      ? await this.adapter.send(sessionId, answerText(checked), [], input)
      : await this.adapter.answer(
          sessionId,
          checked.runnerQuestionId!,
          checked.answer!,
          checked.answeredBy?.type === "agent" ? checked.answeredBy : undefined,
          input,
        );
    if (!written) return this.unwritten(step);
    await this.delivered(questions, [checked.id], sessionId);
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
      (step.placement?.kind !== "personal" ||
        ((await this.personalUse(step.id)) && (!!steer || step.harness?.kind === "codex" || (await this.personalTakes(step.id))))) &&
      (!!steer || step.harness?.kind !== "codex" || (await this.admitCodexInput(sessionId, row.id)));
    const written =
      admitted &&
      (steer && this.adapter.steer
        ? await this.adapter.steer(sessionId, steer, row.id, row.text, files)
        : await this.adapter.send(sessionId, row.text, files, { table: "messages", id: row.id }));
    if (written) await this.delivered(messages, [row.id], sessionId);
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
   */
  private async delivered(table: typeof messages | typeof questions, ids: string[], sessionId: string) {
    if (!ids.length) return;
    const at = new Date();
    const unnumbered = this.db
      .select({ id: stepRuns.id })
      .from(stepRuns)
      .where(and(eq(stepRuns.sessionId, sessionId), isNull(stepRuns.startInput)));
    if (table === questions) {
      await this.db
        .update(questions)
        .set({ deliveredAt: at })
        .where(and(inArray(questions.id, ids), isNull(questions.deliveredAt), eq(questions.sessionId, sessionId), exists(unnumbered)));
      return;
    }
    // A chat message also keeps its first write: a resume carrying it again doesn't make it newer than an answer it had.
    await this.db
      .update(messages)
      .set({ deliveredAt: at, writtenAt: sql`coalesce(${messages.writtenAt}, ${at})` })
      .where(and(inArray(messages.id, ids), isNull(messages.deliveredAt), inArray(messages.stepRunId, unnumbered)));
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

  /** Keeps `work` in `background` until it settles; a rejection still surfaces, as it would unkept. */
  private keep(work: Promise<void>): void {
    this.background.add(work);
    void work.finally(() => this.background.delete(work));
  }

  /** Runs `work` unless the same delivery is already under way. */
  private async track(key: string, work: () => Promise<void>): Promise<void> {
    if (this.inFlight.has(key)) return;
    this.inFlight.add(key);
    try {
      await work();
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * A personal step ended with answers still awaiting its subscriber's consent: each is told again
   * with the step ended (`questionView`), so nobody reads it as waiting any more, and the
   * subscriber's Inbox count drops (`questions.stream`).
   */
  private async consentsEnded(tx: Tx, step: StepRow, out: Out[]) {
    if (step.placement?.kind !== "personal") return;
    const awaiting = await tx
      .select()
      .from(questions)
      .where(and(eq(questions.stepRunId, step.id), sql`${questions.consent}->>'state' = 'awaiting'`, isNull(questions.deliveredAt)));
    for (const q of awaiting.filter(isRunBound)) out.push({ type: "question", question: questionView(q, step) });
  }

  /** Completes the step; its questions still pending (orphaned ones included) expire. */
  private async complete(tx: Tx, step: StepRow, outputs: Record<string, string>, out: Out[]): Promise<boolean> {
    const row = await endStep(tx, step, { status: "succeeded", outputs }, out);
    if (!row) return false;
    await this.consentsEnded(tx, row, out);
    await release(tx, row, out, this.refused);
    // A checkpoint's Approval asked in a chat is the root's, not the step's: it stays.
    await this.expire(tx, eq(questions.stepRunId, step.id), out);
    await this.syncWaiting(tx, step.id, step.runId, out);
    return true;
  }

  /** `work` in a transaction that locks the run first (`lockRun`); nothing to do once the run is gone. */
  private runTx<T>(runId: string, work: (tx: Tx) => Promise<T>): Promise<T | undefined> {
    return this.db.transaction(async (tx) => ((await lockRun(tx, runId)) ? work(tx) : undefined));
  }

  /**
   * Locks the run a question is asked in (`lockRun`), before the question: the order a stop takes
   * them in. An answer that `remembers` locks its subject's agent before the run (`lockAgents`, the
   * order an agent's delete takes them in): a CLI rule is written on the agent (`agents/remember.ts`),
   * a tool's on its entries (`agents/tool-ask.ts`).
   */
  private async lockAsker(tx: Tx, questionId: string, remembers = false) {
    const [asked] = await tx
      .select({ runId: questions.runId, rootId: questions.rootId, remember: questions.remember })
      .from(questions)
      .where(eq(questions.id, questionId));
    // A checkpoint's Approval is its root's: only `settleRoot` writes its runs, all locked at once (`lockRuns`). An item with no run has none to lock.
    if (!asked?.runId || asked.rootId) return;
    if (remembers && asked.remember)
      await lockAgents(tx, eq(agents.id, asked.remember.subject.agentId), asked.remember.subject.kind === "cli" ? "update" : "share");
    await lockRun(tx, asked.runId);
  }

  /** `fail` in a transaction of its own, then its events. */
  private async failNow(step: StepRow, error: string) {
    const out: Out[] = [];
    await this.runTx(step.runId, (tx) => this.fail(tx, step, error, out));
    this.publish(out);
  }

  /** `hold` in a transaction of its own, then its events. */
  private async holdNow(stepId: string, action: PendingAction) {
    const out: Out[] = [];
    await this.db.transaction((tx) => this.hold(tx, stepId, action, out));
    this.publish(out);
  }

  /** Fails the step and its run; the run's pending questions expire. */
  private async fail(tx: Tx, step: StepRow, error: string, out: Out[], stop?: StopReason) {
    const row = await endStep(tx, step, { status: "failed", error }, out);
    if (!row) return;
    if (error === RUN_ENDED) endedStep(row.runId, row.id);
    await this.consentsEnded(tx, row, out);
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
    // A checkpoint's Approval asked on this run is its root's: it stays.
    await this.expire(tx, eq(questions.runId, step.runId), out, stop);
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
      await this.consentsEnded(tx, row, out);
      await release(tx, s, out, this.refused);
      endedStep(runId, s.id);
      closed.push(s);
    }
    if (closed.length) out.push({ type: "end", steps: closed });
  }

  /**
   * Ends the run, in `tx`; a consulted run's consult is answered with it (`answerConsult`). A
   * Job's end is audited with why it failed (`stop`, else `failed`), never its error's words.
   */
  private async finishRun(tx: Tx, runId: string, status: "succeeded" | "failed", error: string | null, out: Out[], stop?: StopReason) {
    expectRunLocked(tx, runId);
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
            ...(status === "failed" ? { details: { reason: stop ?? (stoppedByHand({ error }) ? "stopped" : "failed") } } : {}),
          }),
        );
        if (status === "failed") await retryPollItem(tx, row);
      }
      await this.answerConsult(tx, row, out);
      // A Stem Job's conflicts it didn't decide are the owner's again, however it ended; its merged values wait in one Inbox Approval.
      const approval = row.trigger.type === "stem" ? await closeStemJob(tx, row.id) : null;
      if (approval) out.push({ type: "question", question: questionView(approval) });
    }
  }

  /** A step, and its run, wait while one of their questions is pending (a checkpoint's is its root's); a step waiting holds no slot. */
  private async syncWaiting(tx: Tx, stepId: string, runId: string, out: Out[]) {
    expectRunLocked(tx, runId);
    const pending = async (column: typeof questions.stepRunId | typeof questions.runId, id: string) => {
      const [row] = await tx
        .select({ n: count() })
        .from(questions)
        .where(and(eq(column, id), eq(questions.status, "pending"), isNull(questions.rootId)));
      return (row?.n ?? 0) > 0;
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
    // A Job's run turning `waiting` (not each question: those have rows of their own).
    if (run?.status === "waiting" && run.source === "agent") {
      const [asked] = await tx
        .select({ id: questions.id })
        .from(questions)
        .where(and(eq(questions.runId, runId), eq(questions.status, "pending"), isNull(questions.rootId)))
        .orderBy(desc(questions.createdAt))
        .limit(1);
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
      } else if (e.type === "end") this.endSessions(e.steps);
      else if (e.type === "reached") {
        const { runId, workspaceId, budgets, need } = e;
        const told = inRunScope(this.db, runId, () =>
          this.db.transaction(async (tx) => {
            for (const b of budgets) await recordReached(tx, workspaceId, b, need, { runId });
          }),
        ).then(() => this.questionChanged(workspaceId));
        this.keep(told.catch((err: unknown) => logError("budget.reached failed", err, { ref: runId })));
      } else if (e.type === "attention") this.attentionChanged(e.workspaceId, e.ownerId);
      else this.events.publish(runOf(e), e);
    }
    // A run that failed by itself needs its person: their streams, read in the run's own scope.
    for (const e of out)
      if (e.type === "run" && e.run.status === "failed" && !stoppedByHand(e.run)) {
        const runId = e.run.id;
        const woken = inRunScope(this.db, runId, () =>
          this.db.select({ workspaceId: runs.workspaceId, ownerId: runs.ownerId }).from(runs).where(eq(runs.id, runId)),
        )
          .then(([row]) => {
            if (row?.ownerId) this.attentionChanged(row.workspaceId, row.ownerId);
          })
          .catch((err: unknown) => logError("attention change lost", err, { ref: runId }));
        this.keep(woken);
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

/** A runner's CLI session's step, as its usage is metered; null for a cloud one (`CloudRunner` meters its own calls). */
function cliStep(step: StepRow): CliStep | null {
  if (!step.harness || isCloud(step.harness) || !step.harnessId) return null;
  return { id: step.id, harnessId: step.harnessId, kind: step.harness.kind, personal: step.placement?.kind === "personal" };
}

/** Whether a limit holds the step (`spending/holds.ts`): a budget, or its limit per Job. */
const heldAtLimit = (step: StepRow) => step.pendingAction?.paused === "budget" || step.pendingAction?.paused === "jobLimit";

/**
 * A CLI session held at a limit, whose step resumes its transcript once it has ended (`holdCli`): a
 * replacement session has an id of its own, so only a held one waits for itself.
 */
const endingHeld = (step: StepRow) => !!step.sessionId && step.resumeAfterSession?.sessionId === step.sessionId && !step.resumeAfterSession.ended;
