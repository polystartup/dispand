import { and, eq, exists, inArray, isNotNull, isNull, lte, ne, not, notExists, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  chatQueue,
  cloudSessions,
  eventFires,
  events,
  harnesses,
  messages,
  pollItems,
  questions,
  roots,
  runLimits,
  runners,
  runs,
  schedules,
  spending,
  stepRuns,
  takeRows,
  toolEffects,
  triggers,
  type RunStatus,
  workflows,
  workspaces,
} from "../db/schema.ts";
import { ownersAloneAt } from "../access/kinds.ts";
import { limitsOpenTo } from "../access/limits.ts";
import { inScope, SYSTEM, type Scope } from "../db/scope.ts";
import { MAX_HELD_POLL_ITEMS } from "../triggers/webhooks.ts";
import { hasRole, isManager } from "../workspace/authorize.ts";
import { readying, readyingLapsed } from "../workspace/readying.ts";
import { notHeld } from "../workspace/gate.ts";
import { ACTIVE_STEP, OPEN_STEP } from "./step-status.ts";
import { accessLost, standing } from "../triggers/access.ts";

// Background work that spans workspaces runs per workspace through `eachScope`: these listings say
// which workspaces have work due, read under SYSTEM (ids, workspace ids, status and scheduling
// columns only). Each one is built from the predicates of the claim or recovery listing it feeds,
// exported here and used there, so the two can't drift apart. None finds the work of a held workspace
// (`notHeld`): it waits as it is, and `Engine.redrainReleased` goes on with it once released.

export const ACTIVE_RUN: RunStatus[] = ["running", "waiting"];

export const dueSchedule = (now: Date) => and(eq(schedules.enabled, true), lte(schedules.nextFireAt, now));
export const deferredEventFire = eq(eventFires.status, "deferred");
export const deferredPollItem = eq(pollItems.status, "deferred");
/** A trigger whose workspace's automations are on hold (`workspace/automations.ts`): each of its triggers is, as if on hold itself. */
export const automationsHeld = sql`exists (select 1 from ${agents} join ${workspaces} on ${workspaces.id} = ${agents.workspaceId}
  where ${agents.id} = ${triggers.agentId} and ${workspaces.automationsHeldAt} is not null)`;
/** A trigger on hold: itself, or with every automation of its workspace. */
export const triggerOnHold = or(isNotNull(triggers.heldAt), automationsHeld)!;
/** A row's workspace (`of`) whose automations aren't on hold: asked by the claims of what no trigger holds (a workflow's schedule, a table change). */
export const automationsNotHeld = (of: SQLWrapper): SQL => sql`${of} not in (select h.id from ${workspaces} h where h.automations_held_at is not null)`;
/** A poll trigger on hold that stopped reading: as many items wait as it may keep meanwhile (`MAX_HELD_POLL_ITEMS`). */
export const pollFull = sql`(${triggerOnHold} and (select count(*) from (select 1 from ${pollItems}
  where ${pollItems.triggerId} = ${triggers.id} and ${deferredPollItem} limit ${MAX_HELD_POLL_ITEMS}) waiting) >= ${MAX_HELD_POLL_ITEMS})`;
/** A trigger due by its time alone, on hold or not. */
export const dueTriggerTime = (db: Db | Tx, kind: "schedule" | "poll", now: Date) =>
  and(eq(triggers.kind, kind), eq(triggers.enabled, true), lte(triggers.nextFireAt, now), standing(db));
/** A schedule on hold isn't due, so it takes no claim; its missed time stays, and it is due at once when released. A poll on hold goes on reading until `MAX_HELD_POLL_ITEMS` wait, then the same. */
export const dueTrigger = (db: Db | Tx, kind: "schedule" | "poll", now: Date) =>
  and(dueTriggerTime(db, kind, now), kind === "poll" ? not(pollFull) : not(triggerOnHold));
/**
 * A trigger the tick visits for what waits on it: one on hold isn't, so however many are held, none takes the place of one that
 * can start. Off, it is visited all the same, held or not: what waits on it is refused.
 */
export const triggerNotHeld = (db: Db | Tx, live = false) =>
  or(and(not(triggerOnHold), not(live ? accessLost(db) : accessWaiting(db))), eq(triggers.enabled, false))!;
/**
 * What a listing under SYSTEM reads of it (`eventScopes`, `pollScopes`, `dueWaits`): its hold alone, never who may open what, which
 * SYSTEM doesn't read. A workspace whose only work waits for access is listed, and its claim there takes nothing (`triggerNotHeld`).
 */
export const notHeldListed = or(not(triggerOnHold), eq(triggers.enabled, false))!;
/**
 * `live`: what a wait reads (`engine/source-waits.ts`), whose access is checked as it is, item or not, so nothing held is handed on
 * before the first claim tells its owner. A trigger whose work waits for its owner to get access back, told already (`triggers/access-wait.ts`): no claim takes it, so
 * however many wait, none takes the place of one that can start. Once access is back, the next claim takes it and closes the item.
 */
const accessWaiting = (db: Db | Tx) =>
  and(
    sql`exists (select 1 from ${questions} where ${questions.kind} = 'notice' and ${questions.status} = 'pending'
      and ${questions.payload}->>'notice' = 'accessHeld' and ${questions.payload}->'source'->>'triggerId' = ${triggers.id}
      and ${questions.addresseeId} = ${triggers.ownerId})`,
    accessLost(db),
  )!;
/** An event's root is paused (or absent: a person's write before its first Job). */
export const notPaused = or(isNull(roots.state), ne(roots.state, "paused"));
export const dueEvent = and(isNull(events.processedAt), notPaused);

/**
 * The organizations a tick's claims may take work of: those the install was asked about and allows
 * (`Scheduler.claim`), or null when it refuses none. Anything else stays due, unclaimed, like a
 * paused root's events: a refused organization's, one with nothing due when they were asked, and a held workspace's always.
 */
export type Allowed = string[] | null;
/** A claimed row's workspace (`of`, a scalar subquery), not held, in one of the `allowed` organizations. */
const within = (allowed: Allowed, of: SQL) =>
  and(
    notHeld(of),
    allowed === null ? undefined : sql`${of} in (select ${workspaces.id} from ${workspaces} where ${inArray(workspaces.organizationId, allowed)})`,
  );
const agentWorkspace = sql`(select ${agents.workspaceId} from ${agents} where ${agents.id} = ${triggers.agentId})`;
const triggerWorkspace = (triggerId: typeof eventFires.triggerId | typeof pollItems.triggerId) =>
  sql`(select ${agents.workspaceId} from ${triggers} join ${agents} on ${agents.id} = ${triggers.agentId} where ${triggers.id} = ${triggerId})`;
const scheduleWorkspace = sql`(select ${workflows.workspaceId} from ${workflows} where ${workflows.id} = ${schedules.workflowId})`;
export const scheduleWithin = (allowed: Allowed) => and(within(allowed, scheduleWorkspace), automationsNotHeld(scheduleWorkspace));
export const triggerWithin = (allowed: Allowed) => within(allowed, agentWorkspace);
export const eventWithin = (allowed: Allowed) => and(within(allowed, sql`${events.workspaceId}`), automationsNotHeld(events.workspaceId));
export const eventFireWithin = (allowed: Allowed) => within(allowed, triggerWorkspace(eventFires.triggerId));
export const pollItemWithin = (allowed: Allowed) => within(allowed, triggerWorkspace(pollItems.triggerId));
export const pendingChat = eq(chatQueue.state, "pending");
export const queuedStep = isNotNull(stepRuns.queuedAt);
export const activeRun = inArray(runs.status, ACTIVE_RUN);
/** Published turn, decision and execution state of an idle chat. Editable messages in the person's queue are private. */
export const idleChatTurn = and(
  eq(stepRuns.status, "running"),
  eq(stepRuns.turnStatus, "idle"),
  isNotNull(stepRuns.idleSince),
  eq(stepRuns.working, false),
  isNull(stepRuns.queuedAt),
  isNull(stepRuns.pendingAction),
  // Nor waiting for a session to end; one that ended to move its workspace has nothing left to wait for.
  sql`${stepRuns.resumeEnded} is not false`,
  isNull(stepRuns.codexInputId),
  sql`${stepRuns.start} @> '{"interactive":true}' and ${stepRuns.start}->'expectedOutputs' = '[]'::jsonb`,
  sql`not exists (select 1 from ${messages} where ${messages.stepRunId} = ${stepRuns.id} and ${messages.role} = 'user' and ${messages.deliveredAt} is null)`,
  sql`not exists (select 1 from ${questions} where ${questions.runId} = ${stepRuns.runId} and
    (${questions.status} = 'pending' or (${questions.status} = 'answered' and ${questions.sessionId} = ${stepRuns.sessionId} and ${questions.deliveredAt} is null)))`,
  sql`not exists (select 1 from ${stepRuns} other where other.run_id = ${stepRuns.runId} and other.id <> ${stepRuns.id} and other.status not in ('succeeded', 'skipped'))`,
);
/**
 * A step whose session is live and in no turn: between a chat's turns, waiting for an answer, or for a slot (`Engine.endAtRest`).
 * One whose start is on its way, or whose next turn is, has its slot.
 */
export const liveAtRest = and(
  inArray(stepRuns.status, ACTIVE_STEP),
  isNotNull(stepRuns.startDeliveredAt),
  isNull(stepRuns.resumeAfterSession),
  or(
    eq(stepRuns.status, "waiting"),
    and(eq(stepRuns.working, false), or(eq(stepRuns.turnStatus, "idle"), and(eq(stepRuns.turnStatus, "unknown"), isNotNull(stepRuns.harnessId)))),
  ),
  sql`(exists (select 1 from ${runners} where ${runners.id} = ${stepRuns.runnerId} and ${runners.openSessions} ? ${stepRuns.sessionId})
    or exists (select 1 from ${cloudSessions} where ${cloudSessions.id} = ${stepRuns.sessionId} and ${cloudSessions.status} <> 'done'))`,
)!;
export const noQueuedChatInput = sql`not exists (select 1 from ${chatQueue} where ${chatQueue.stepRunId} = ${stepRuns.id} and
    (${chatQueue.state} in ('pending', 'steering') or (${chatQueue.state} = 'dispatched' and ${chatQueue.ackedAt} is null)))`;
/** The engine settles a turn only once its private input queue is also clear. */
export const idleChat = and(idleChatTurn, noQueuedChatInput);
/** A step of a run that has ended, left running or waiting with no session to close it: a loop, or a Tool step a restart cut (`Engine.closeEnded`). */
export const sessionlessEnded = and(notHeld(runs.workspaceId), not(activeRun), inArray(stepRuns.status, ACTIVE_STEP), isNull(stepRuns.sessionId));
/** Handed a slot to deliver answers and messages, or to resume. */
export const handedStep = and(eq(stepRuns.working, true), inArray(stepRuns.pendingKind, ["deliver", "resume"]));
/** Held while its root was paused, the root gone on since (`roots` joined). */
export const heldStep = and(
  notHeld(runs.workspaceId),
  eq(roots.state, "going"),
  inArray(stepRuns.status, ACTIVE_STEP),
  isNotNull(stepRuns.sessionId),
  isNotNull(stepRuns.pendingKind),
  eq(stepRuns.working, false),
  isNull(stepRuns.queuedAt),
);
/** A harness (joined) with a step queued and a place free: what `slots.next` hands out. */
export const queuedWithRoom = and(
  notHeld(harnesses.workspaceId),
  queuedStep,
  sql`(select count(*) from ${stepRuns} w where w.harness_id = ${harnesses.id} and w.working) < ${harnesses.maxWorking}`,
);
/**
 * Held (`BudgetHolds.hold`) while its run might not work, started or not, or kept its slot to deliver
 * or resume (a hold during a turn): its root going now or none (a workflow run; `roots`
 * left-joined). Not paused by a person (`pausePersonal`), nor a replaced session waiting for its
 * former one to end.
 */
export const heldWork = and(
  notHeld(runs.workspaceId),
  or(isNull(runs.rootId), eq(roots.state, "going")),
  activeRun,
  inArray(stepRuns.status, OPEN_STEP),
  isNotNull(stepRuns.pendingKind),
  isNull(stepRuns.pendingPaused),
  sql`${stepRuns.resumeEnded} is not false`,
  or(and(eq(stepRuns.working, false), isNull(stepRuns.queuedAt)), handedStep),
);
/** Held at a limit (`BudgetHolds.hold`): an open step of a run still going, marked by a budget, its limit per Job or its person's plan limit, holding no slot and out of the queue (`Engine.releaseBudgets`). */
export const limitHeldStep = and(
  notHeld(runs.workspaceId),
  activeRun,
  inArray(stepRuns.status, OPEN_STEP),
  inArray(stepRuns.pendingPaused, ["budget", "jobLimit", "planLimit"]),
  eq(stepRuns.working, false),
  isNull(stepRuns.queuedAt),
);
/** A consult asked while its root was paused or its organization refused: no consulted Job yet (`Consulting.openWaitingConsults`). */
export const waitingConsult = and(eq(questions.kind, "consult"), eq(questions.status, "pending"), isNull(questions.consultRunId));
/** One to open now: its asking run (`runs`) going, its root (`roots`, joined) too. */
export const consultToOpen = and(notHeld(runs.workspaceId), waitingConsult, activeRun, eq(roots.state, "going"));
const runWorkspace = sql`(select ${runs.workspaceId} from ${runs} where ${runs.id} = ${questions.runId})`;
/** Asked by a managers' record in no conversation (`runs.managers_only`): only who manages the workspace has it. */
export const forManagers = sql`exists (select 1 from ${runs} where ${runs.id} = ${questions.runId} and ${runs.managersOnly} and ${runs.conversationId} is null)`;
/**
 * Asked by a run holding restricted items it used (`run_limits`, its own or its conversation's), outside a conversation but for
 * a checkpoint's Approval, and not asked apart about a person's own account (theirs alone): whom it may reach is checked at use (`qualifies`).
 */
export const fromLimitedRun = sql`exists (select 1 from ${runs} join ${runLimits} on ${runLimits.runId} in (${runs.id}, ${runs.conversationId})
  where ${runs.id} = ${questions.runId} and (${runs.conversationId} is null or ${questions.rootId} is not null) and not ${questions.apart})`;
/**
 * A check's end-of-tries Question (`askAtEnd`) held by someone other than its Job's person: only a manager decides it then
 * (`settleTries`). Told by its columns alone, as SYSTEM reads no JSON: the one Question of a run that no step asked, not asked apart
 * (a lost call's, `tools/effect-settling.ts`, is), and no checkpoint's.
 */
const triesPastPerson = and(
  eq(questions.kind, "question"),
  isNull(questions.stepRunId),
  isNull(questions.rootId),
  eq(questions.apart, false),
  sql`exists (select 1 from ${runs} where ${runs.id} = ${questions.runId} and ${runs.ownerId} is distinct from ${questions.addresseeId})`,
)!;
const ofConversation = sql`exists (select 1 from ${runs} where ${runs.id} = ${questions.runId} and ${runs.conversationId} is not null)`;
/**
 * Whose addressee may no longer open its run's workspace (archived, removed from it, or deleted), or manages it no more where only
 * managers have it, or where only they decide past the Job's person (`triesPastPerson`), or, but in a conversation (whose own rules
 * keep it private) for a checkpoint's Approval, may not open every restricted item its run used (`limits`).
 */
const goneAddressee = (db: Db | Tx, limits: SQL) =>
  or(
    not(hasRole(db, questions.addresseeId, runWorkspace)),
    and(or(forManagers, triesPastPerson), not(isManager(db, questions.addresseeId, runWorkspace))),
    and(or(isNotNull(questions.rootId), not(ofConversation)), limits),
  );
/** Asked by a run that used restricted items (`run_limits`, its own or its conversation's), told from ids alone: which of its questions move is left to `lapsedEscalation`. */
const ofLimitedRun = sql`exists (select 1 from ${runs} join ${runLimits} on ${runLimits.runId} in (${runs.id}, ${runs.conversationId}) where ${runs.id} = ${questions.runId})`;
/** In the workspace's scope: its addressee may not open every restricted item its run used (`run_limits`). */
const closedToAddressee = (db: Db | Tx) => not(limitsOpenTo(db, questions.addresseeId, questions.runId));
// What a conversation asks is private: a question with no deadline (unrouted) waits for its person, or ends with it
// once they left (`leftConversation`). A routed one ends unanswered (`nextMove`).
const inConversation = and(isNull(questions.answerBy), ofConversation)!;
/**
 * A question that must move on by `now` (`Engine.sweepEscalations`): a routed one whose hop lapsed, or any whose
 * addressee is gone (a consult's goes to its agent, never a person). A checkpoint's Approval moves on wherever it was
 * asked (`readdress`): the workspace's Jobs wait on it. A conversation's ends with its person instead (`leftRoot`). An item with no run is never routed.
 */
export const lapsedEscalation = (db: Db | Tx, now: Date, limits: SQL = closedToAddressee(db)) =>
  and(
    notHeld(sql`(select ${runs.workspaceId} from ${runs} where ${runs.id} = ${questions.runId})`),
    eq(questions.status, "pending"),
    isNotNull(questions.runId),
    // About someone's own account: nobody else's to answer. One asked apart along the Job's chain moves on as any routed one
    // (whether a call whose answer was lost happened, `tools/effect-settling.ts`).
    or(eq(questions.apart, false), isNotNull(questions.answerBy)),
    or(lte(questions.answerBy, now), and(goneAddressee(db, limits), ne(questions.kind, "consult"), or(isNotNull(questions.rootId), not(inConversation)))),
  );
const conversation = alias(runs, "left_conversation");
/** A run of a conversation, shared or not, whose person may no longer open its workspace (`Engine.endLeft`): it stops, and one they shared stays readable. */
export const leftConversation = (db: Db | Tx) =>
  exists(
    db
      .select({ id: conversation.id })
      .from(conversation)
      .where(
        and(eq(conversation.id, runs.conversationId), notHeld(conversation.workspaceId), not(hasRole(db, conversation.ownerId, conversation.workspaceId))),
      ),
  );
/**
 * A root paused at a checkpoint, set off in a conversation whose person may no longer open its workspace, or in one erased with its
 * person: a conversation ends when its person leaves, and its open Approvals with it (`Engine.endLeft`); deleting a person ends their
 * conversations, and their open Approvals with them. Nobody else is asked about it.
 */
export const leftRoot = (db: Db | Tx) =>
  and(
    eq(roots.state, "paused"),
    or(
      exists(
        db
          .select({ id: runs.id })
          .from(runs)
          .where(and(eq(runs.id, roots.runId), leftConversation(db))),
      ),
      erasedChat(db),
    ),
  );
/** A chat's root whose conversation is gone: only deleting its person erases one while it is paused (`retention/records.ts` keeps it). */
const erasedChat = (db: Db | Tx) =>
  and(notHeld(roots.workspaceId), eq(roots.kind, "chat"), notExists(db.select({ id: runs.id }).from(runs).where(eq(runs.id, roots.runId))));
/**
 * Whether a person has nothing of a conversation left open, no run of one going and no checkpoint it set off paused: deleting a person
 * ends their conversations, and their open Approvals with them, before anything is erased (`workspace/purge.ts`).
 */
export const endedAll = (db: Db | Tx, personId: SQLWrapper) => {
  const conversation = alias(runs, "conversation");
  const theirs = eq(conversation.ownerId, personId);
  const inTheirs = () => db.select({ id: runs.id }).from(runs).innerJoin(conversation, eq(conversation.id, runs.conversationId));
  // What `Engine.endLeft` ends: a run going, a step at work, a question waiting.
  return and(
    notExists(inTheirs().where(and(activeRun, theirs))),
    notExists(inTheirs().innerJoin(stepRuns, eq(stepRuns.runId, runs.id)).where(and(activeStep, theirs))),
    notExists(inTheirs().innerJoin(questions, eq(questions.runId, runs.id)).where(and(asksInRun, theirs))),
    notExists(
      db
        .select({ id: roots.id })
        .from(roots)
        .where(and(eq(roots.ownerId, personId), leftRoot(db))),
    ),
  );
};
/**
 * A run of a Private workflow whose person may no longer open its workspace (`Engine.endLeft`): it stops, as their conversations do. A
 * Workspace one's runs are the workspace's and go on.
 */
export const leftPrivateRun = (db: Db | Tx) =>
  and(
    notHeld(runs.workspaceId),
    not(hasRole(db, runs.ownerId, runs.workspaceId)),
    exists(
      db
        .select({ id: workflows.id })
        .from(workflows)
        .where(and(eq(workflows.id, runs.workflowId), ownersAloneAt(workflows.access))),
    ),
  )!;
/** A step at work or waiting: its run may be over, a branch's turn being left to finish (`Engine.closeEnded`). */
export const activeStep = inArray(stepRuns.status, ACTIVE_STEP);
/** What still waits for an answer in a run, whether it goes on or not; a checkpoint's Approval is its root's. */
export const asksInRun = and(eq(questions.status, "pending"), isNull(questions.rootId));
/** A root paused with no Approval pending (`Checkpoints.askAgain`), but one of an erased conversation, which ends with it (`leftRoot`). */
export const unaskedRoot = (db: Db | Tx) =>
  and(
    notHeld(roots.workspaceId),
    eq(roots.state, "paused"),
    not(erasedChat(db)!),
    notExists(
      db
        .select({ id: questions.id })
        .from(questions)
        .where(and(eq(questions.rootId, roots.id), eq(questions.status, "pending"))),
    ),
  );
/** A consult whose consulted run (`runs`, joined on `consult_run_id`) ended unanswered. */
export const unansweredConsult = and(
  notHeld(runs.workspaceId),
  eq(questions.kind, "consult"),
  eq(questions.status, "pending"),
  inArray(runs.status, ["succeeded", "failed"]),
);
export const liveCloudStep = inArray(stepRuns.status, ["pending", "running", "waiting"]);

const scope = { organizationId: workspaces.organizationId, workspaceId: workspaces.id };

/** The scopes the listings name, each once, read under SYSTEM. */
async function listed(...listings: (() => PromiseLike<Scope[]>)[]): Promise<Scope[]> {
  const found = new Map<string, Scope>();
  for (const listing of listings) for (const s of await inScope(SYSTEM, listing)) found.set(s.workspaceId!, s);
  return [...found.values()];
}

const ofTriggers = (db: Db) =>
  db.selectDistinct(scope).from(triggers).innerJoin(agents, eq(agents.id, triggers.agentId)).innerJoin(workspaces, eq(workspaces.id, agents.workspaceId));
const ofRuns = (db: Db) => db.selectDistinct(scope).from(runs).innerJoin(workspaces, eq(workspaces.id, runs.workspaceId));

/** Workspaces with a schedule or a schedule trigger due (`Scheduler.claim`). */
export function scheduledScopes(db: Db, now: Date): Promise<Scope[]> {
  return listed(
    () =>
      db
        .selectDistinct(scope)
        .from(schedules)
        .innerJoin(workflows, eq(workflows.id, schedules.workflowId))
        .innerJoin(workspaces, eq(workspaces.id, workflows.workspaceId))
        .where(dueSchedule(now)),
    () => ofTriggers(db).where(dueTrigger(db, "schedule", now)),
  );
}

/** Workspaces with an event to match or a deferred event fire (`Scheduler.claim`). */
export function eventScopes(db: Db): Promise<Scope[]> {
  return listed(
    () =>
      db
        .selectDistinct(scope)
        .from(events)
        .leftJoin(roots, eq(roots.id, events.rootId))
        .innerJoin(workspaces, eq(workspaces.id, events.workspaceId))
        .where(dueEvent),
    () => ofTriggers(db).innerJoin(eventFires, eq(eventFires.triggerId, triggers.id)).where(and(deferredEventFire, notHeldListed)),
  );
}

/** A Take next list a pick reads: one on, or one turned off while a Job it took is open, whose entry its pick closes (`closeEnded`). */
export const picked = or(eq(triggers.enabled, true), sql`exists (select 1 from ${takeRows} k where k.trigger_id = ${triggers.id} and k.state = 'taken')`)!;

/** Workspaces with a notice still open, an access item among them (`settleAccessItems`): from its kind and status alone. */
export function accessItemScopes(db: Db): Promise<Scope[]> {
  return listed(() =>
    db
      .selectDistinct(scope)
      .from(questions)
      .innerJoin(spending, eq(spending.id, questions.spendingId))
      .innerJoin(workspaces, eq(workspaces.id, spending.workspaceId))
      .where(and(eq(questions.kind, "notice"), eq(questions.status, "pending"))),
  );
}

/** Workspaces with a Take next list a pick reads (`Scheduler.claimTakes`, `picked`): what waits on it is read from its rows at its pick. */
export function takeScopes(db: Db): Promise<Scope[]> {
  return listed(() => ofTriggers(db).where(and(eq(triggers.kind, "primitive"), picked, eq(triggers.takes, true))));
}

/** Workspaces with a poll due or a deferred poll item (`Scheduler.poll`, `Scheduler.claim`). */
export function pollScopes(db: Db, now: Date): Promise<Scope[]> {
  return listed(
    () => ofTriggers(db).where(dueTrigger(db, "poll", now)),
    () => ofTriggers(db).innerJoin(pollItems, eq(pollItems.triggerId, triggers.id)).where(and(deferredPollItem, notHeldListed)),
  );
}

/** Organizations with work a claim takes (`Scheduler.claim`, `Scheduler.poll`), each once, read under SYSTEM. */
export async function claimOrganizations(db: Db, now: Date): Promise<string[]> {
  const scopes = [...(await scheduledScopes(db, now)), ...(await eventScopes(db)), ...(await pollScopes(db, now)), ...(await takeScopes(db))];
  return [...new Set(scopes.map((s) => s.organizationId!))];
}

/**
 * Workspaces with a question that must move on (`Engine.sweepEscalations`): found from the
 * question's status and deadline and its run's workspace, never from its route. Who may open a run is checked in the workspace:
 * here, with `limits`, any question of a run that used restricted items names its workspace (`ofLimitedRun`), from ids alone,
 * and the sweep there moves only those whose addressee may not open them; without, none does.
 */
export function escalationScopes(db: Db, now: Date, limits = true): Promise<Scope[]> {
  const limited = limits ? ofLimitedRun : sql`false`;
  return listed(() =>
    ofRuns(db)
      .innerJoin(questions, eq(questions.runId, runs.id))
      .where(lapsedEscalation(db, now, limited)),
  );
}

/** Workspaces with a conversation of someone who left that goes on, or that a question or a checkpoint still waits in, or a run of their Private workflow (`Engine.endLeft`). */
export function leftScopes(db: Db): Promise<Scope[]> {
  return listed(
    () => ofRuns(db).where(and(activeRun, leftConversation(db))),
    () =>
      ofRuns(db)
        .innerJoin(stepRuns, eq(stepRuns.runId, runs.id))
        .where(and(activeStep, leftConversation(db))),
    () =>
      ofRuns(db)
        .innerJoin(questions, eq(questions.runId, runs.id))
        .where(and(asksInRun, leftConversation(db))),
    () => ofRuns(db).where(and(activeRun, leftPrivateRun(db))),
    () => db.selectDistinct(scope).from(roots).innerJoin(workspaces, eq(workspaces.id, roots.workspaceId)).where(leftRoot(db)),
  );
}

/** Workspaces with a checkpoint nobody is asked about (`Checkpoints.askAgain`). */
export function unaskedScopes(db: Db): Promise<Scope[]> {
  return listed(() => db.selectDistinct(scope).from(roots).innerJoin(workspaces, eq(workspaces.id, roots.workspaceId)).where(unaskedRoot(db)));
}

/** Workspaces with work `Engine.recover` goes on with. */
export function recoverScopes(db: Db): Promise<Scope[]> {
  return listed(
    () => ofRuns(db).innerJoin(chatQueue, eq(chatQueue.runId, runs.id)).where(pendingChat),
    () => ofRuns(db).innerJoin(stepRuns, eq(stepRuns.runId, runs.id)).where(queuedStep),
    () => ofRuns(db).where(activeRun),
    () => ofRuns(db).innerJoin(stepRuns, eq(stepRuns.runId, runs.id)).where(handedStep),
    () => ofRuns(db).innerJoin(stepRuns, eq(stepRuns.runId, runs.id)).where(sessionlessEnded),
    () => ofRuns(db).innerJoin(stepRuns, eq(stepRuns.runId, runs.id)).innerJoin(roots, eq(roots.id, runs.rootId)).where(heldStep),
    () => ofRuns(db).innerJoin(questions, eq(questions.consultRunId, runs.id)).where(unansweredConsult),
    () => ofRuns(db).innerJoin(stepRuns, eq(stepRuns.runId, runs.id)).innerJoin(cloudSessions, eq(cloudSessions.stepRunId, stepRuns.id)).where(liveCloudStep),
    // A call still under way when the process stopped, whatever its Job does now (`uncertainCalls`).
    () => ofRuns(db).innerJoin(toolEffects, eq(toolEffects.runId, runs.id)).where(eq(toolEffects.state, "calling")),
  );
}

/**
 * Workspaces with a step a limit held: where the release sweep looks (`Engine.releaseBudgets`). One
 * held at its limit per Job too: no reset lets it go, but a budget may hold it as well once its limit is raised.
 */
export function heldScopes(db: Db): Promise<Scope[]> {
  return listed(() => ofRuns(db).innerJoin(stepRuns, eq(stepRuns.runId, runs.id)).where(limitHeldStep));
}

/**
 * Workspaces with a step queued for a slot (`Engine.wakeWaiting`, on every tick): a rule step waiting on its candidates
 * (`models/resolve.ts`) takes one whose budget reset or whose window passed, with no slot freed to offer it.
 */
export function waitingScopes(db: Db): Promise<Scope[]> {
  return listed(() =>
    ofRuns(db)
      .innerJoin(stepRuns, eq(stepRuns.runId, runs.id))
      .where(and(notHeld(runs.workspaceId), activeRun, queuedStep)),
  );
}

/** Workspaces with a step queued for a free place, a step held, or a consult to open (`Engine.redrain`). */
export function redrainScopes(db: Db): Promise<Scope[]> {
  return listed(
    () =>
      db
        .selectDistinct(scope)
        .from(harnesses)
        .innerJoin(workspaces, eq(workspaces.id, harnesses.workspaceId))
        .innerJoin(stepRuns, eq(stepRuns.harnessId, harnesses.id))
        .where(queuedWithRoom),
    () => ofRuns(db).innerJoin(stepRuns, eq(stepRuns.runId, runs.id)).leftJoin(roots, eq(roots.id, runs.rootId)).where(heldWork),
    consultsToOpen(db),
  );
}

const consultsToOpen = (db: Db) => () =>
  ofRuns(db).innerJoin(questions, eq(questions.runId, runs.id)).innerJoin(roots, eq(roots.id, runs.rootId)).where(consultToOpen);

/** Workspaces with a consult to open (`Engine.redrain`, on every tick, gate or not). */
export function consultScopes(db: Db): Promise<Scope[]> {
  return listed(consultsToOpen(db));
}

/** A workspace whose hold ended, what waited in it not yet all gone on. */
export const released = and(isNotNull(workspaces.releasedAt), isNull(workspaces.heldAt));

/** Workspaces released since their work last went on, or whose time to get ready for a hold ran out (`Engine.redrainReleased`). */
export function releasedScopes(db: Db, now: Date): Promise<Scope[]> {
  return listed(() =>
    db
      .selectDistinct(scope)
      .from(workspaces)
      .where(or(released, readyingLapsed(now))),
  );
}

/** Workspaces that get ready to be held, whose sessions end between their turns (`Engine.endAtRest`), or `only` that one, whether it does or not. */
export function readyingScopes(db: Db, now: Date, only?: string): Promise<Scope[]> {
  return listed(() =>
    db
      .selectDistinct(scope)
      .from(workspaces)
      .where(only ? eq(workspaces.id, only) : readying(workspaces.id, now)),
  );
}

/** Every workspace: for the startup routines, which bring each one up to this build. */
export function workspaceScopes(db: Db): Promise<Scope[]> {
  return listed(() => db.selectDistinct(scope).from(workspaces));
}
