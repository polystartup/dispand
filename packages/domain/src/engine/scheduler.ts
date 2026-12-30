import { usableFor } from "../tools/access.ts";
import { hourRoom, notTrial, pollSource } from "./kept-input.ts";
import { and, asc, type Column, count, desc, eq, inArray, isNull, max, ne, notInArray, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { lists, meetsConditions, watches } from "./watch.ts";
import { harnessesWithLists, takeOn } from "./take-next.ts";
import { againUnlessHeld, currentScope, detached, eachScope, inRunScope, inScope, refuses, type Scope, SYSTEM } from "../db/scope.ts";
import {
  agents,
  eventFires,
  events,
  pollItems,
  polls,
  roots,
  runs,
  scheduleFires,
  schedules,
  tools,
  triggerFires,
  triggers,
  workflows,
  workflowVersions,
  workspaces,
  type EventFireStatus,
  type JobCause,
  type PollCursor,
  type PollStatus,
  type ScheduleFireStatus,
  tables,
} from "../db/schema.ts";
import type { FileStore } from "../data/file-store.ts";
import { readNewTexts } from "../data/file-text.ts";
import { newId } from "../ids.ts";
import { ownersAloneAt } from "../access/kinds.ts";
import { type AuditEntry, recordAudit, recordAuditAfter } from "../audit/record.ts";
import { errorKind, logError } from "../log.ts";
import { say, stored } from "../messages/index.ts";
import { hasRole } from "../workspace/authorize.ts";
import { heldRefusal, organizationRefusal } from "../workspace/gate.ts";
import { inScope as tableInScope, markOf, mayOpenTable, tableMark } from "../data/table-access.ts";
import { sourcesClaimed } from "./source-waits.ts";
import { markManagersOnly } from "./managers-mark.ts";
import { shareHolds } from "../workspace/hold.ts";
import { replayDeliveries } from "../triggers/webhooks.ts";
import { tableScope } from "../platform/rights.ts";
import { annotate, meter, recordError, spanEvent, tracer } from "../telemetry/index.ts";
import { fillLastPoll, itemsOf, MAX_ITEM_BYTES, nextToken, noPolls, type PollCaller } from "../tools/poll.ts";
import { pollProblemText } from "../tools/pollable.ts";
import { signInOf } from "../tools/catalog.ts";
import { signInFor } from "../tools/sign-in-for.ts";
import { beforeSignIn, pollSignIn } from "./poll-sign-in.ts";
import { accessHeld, closedToOwner, recordedAgentNameSql, recordedName, recordedPrivate, standing, stands } from "../triggers/access.ts";
import { accessBack, scheduleWaits, settleAccessItems, waitForAccess } from "../triggers/access-wait.ts";
import { canonicalJson, JOB, leavesOut, takesItems, type TriggerConfig } from "../triggers/model.ts";
import { MAX_HELD_POLL_ITEMS } from "../triggers/webhooks.ts";
import { latestFireBetween, nextFireAfter } from "../workflows/schedule.ts";
import {
  type Allowed,
  automationsHeld,
  claimOrganizations,
  deferredEventFire,
  deferredPollItem,
  dueEvent,
  dueSchedule,
  dueTrigger,
  accessItemScopes,
  escalationScopes,
  eventFireWithin,
  eventWithin,
  eventScopes,
  takeScopes,
  heldScopes,
  waitingScopes,
  leftScopes,
  triggerNotHeld,
  notPaused,
  pollItemWithin,
  pollScopes,
  scheduleWithin,
  scheduledScopes,
  triggerWithin,
  unaskedScopes,
} from "./discovery.ts";
import { type Engine } from "./engine.ts";
import { EngineError } from "./errors.ts";
import { privateTo, runRefusal } from "./problems.ts";
import { newRoot, ROOT_STOPPED } from "./roots.ts";
import { lockAgents, lockRoot, lockTriggers, lockFires } from "./step-rows.ts";
import { eventOutputs, jobOutputs, pollOutputs, webhookEvent, webhookOutputs } from "./job-def.ts";
import { refusedOf } from "./slots.ts";
import { staleReservationScopes } from "../spending/holds.ts";
import { triggerHold } from "../spending/trigger-hold.ts";
import { reconcileHeldJobLimits } from "../spending/job-items.ts";
import { releaseStaleReservations } from "../spending/reservations.ts";
import { markWaiting } from "../spending/waits.ts";

/** The scopes, each workspace once. */
const unique = (scopes: Scope[]) => [...new Map(scopes.map((s) => [s.workspaceId, s])).values()];

/** How often the scheduler looks for due schedules. */
export const SCHEDULER_TICK_MS = 15_000;

/**
 * How long a running scheduler may go without completing a tick before it is stale: `/api/health`
 * answers 503 and the System page says so. Its start counts as a tick, so the first one has as long.
 */
export const STALE_TICK_MS = 5 * 60_000;

const traces = tracer("scheduler");
const counts = meter("scheduler");

/** The fire statuses that end a firing for good with no Job: each leaves a `job.skipped` Audit row. */
type Skipped = "skipped-overlap" | "refused" | "skipped-same-agent" | "out-of-scope";

/** A trigger's workspace: its agent's. */
async function workspaceOfAgent(tx: Tx, agentId: string): Promise<string> {
  const [agent] = await tx.select({ workspaceId: agents.workspaceId }).from(agents).where(eq(agents.id, agentId));
  return agent!.workspaceId;
}

/** `column` is one of `ids`, sent as one parameter however many there are (an event's matching triggers). */
const oneOf = (column: Column, ids: string[]) => sql`${column} in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;

/**
 * Shares the agent of trigger `triggerId` before the claim takes the trigger or any of its fires,
 * as an agent's edit or deletion takes an agent before them (`lockAgents`); never waiting, as the
 * trigger's own claim: whether it was taken.
 */
async function claimAgentOf(tx: Tx, triggerId: string): Promise<boolean> {
  const agent = tx.select({ id: triggers.agentId }).from(triggers).where(eq(triggers.id, triggerId));
  return (await lockAgents(tx, inArray(agents.id, agent), "share", { skipLocked: true })).length > 0;
}

/** What a tick's claims committed, and how many failed (`Scheduler.unit`). */
type Claims = { started: string[]; failed: number; backlogs: Set<Backlog> };

/**
 * A workspace's events still to match in this tick: those after `after`, the last one taken (so one left
 * due, its root held or its claim failed, isn't taken again), up to `until`, the latest as the pass started
 * (so never those the tick's own Jobs write). Both times are text, to the microsecond.
 */
type Backlog = { scope: Scope & { workspaceId: string }; until: string; after?: { at: string; id: string } };

const exactly = (at: SQL | Column) => sql<string>`to_char(${at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** A trigger's firing that ends with no Job and won't be tried again, in `tx` with its fire's record. */
async function skipped(
  tx: Tx,
  trigger: Pick<TriggerRow, "id" | "ownerId" | "agentId" | "name" | "access">,
  firing: "schedule" | "event" | "poll" | "webhook",
  reason: Skipped,
  extra: { eventId?: string; items?: number } = {},
) {
  return recordAudit(tx, {
    workspaceId: await workspaceOfAgent(tx, trigger.agentId),
    ownerId: trigger.ownerId,
    actor: { type: "agent", agentId: trigger.agentId },
    action: "job.skipped",
    resource: { type: "trigger", id: trigger.id },
    result: reason === "refused" || reason === "out-of-scope" ? "refused" : "ok",
    details: { triggerId: trigger.id, triggerName: recordedName(trigger), agentId: trigger.agentId, firing, reason, ...extra },
  });
}

/**
 * A poll that ended (`poll.run`), on its trigger: the tool and action, how it ended, and how many
 * new items it recorded, never an item or its id. In the claim's transaction for one skipped
 * before its call, after the call (never throwing) for one that called.
 */
function pollRun(
  workspaceId: string,
  trigger: Pick<TriggerRow, "id" | "ownerId" | "agentId" | "access">,
  config: PollConfig,
  status: Exclude<PollStatus, "calling">,
  found: number,
  confirmation?: "accepted" | "declined",
): AuditEntry {
  return {
    workspaceId,
    ownerId: trigger.ownerId,
    actor: { type: "agent", agentId: trigger.agentId },
    action: "poll.run",
    resource: { type: "trigger", id: trigger.id },
    result: status === "failed" ? "failed" : "ok",
    details: {
      triggerId: trigger.id,
      ...recordedPrivate(trigger),
      toolId: config.toolId,
      action: config.action,
      status,
      found,
      ...(confirmation ? { confirmation } : {}),
    },
  };
}

/**
 * A due schedule's latest fire in `(since, now]` and its next one; null, logged, when they can't be
 * read now (a stored timezone this runtime's time zone data doesn't have): that schedule is tried
 * again `UNREADABLE_RETRY_MS` later, its missed time kept, while the tick goes on for every other.
 */
function dueTimes(cron: string, timezone: string, since: Date, now: Date): { at: Date | null; next: Date } | null {
  try {
    return { at: latestFireBetween(cron, timezone, since, now), next: nextFireAfter(cron, timezone, now) };
  } catch (err) {
    logError("scheduler.schedule unreadable", err);
    return null;
  }
}

/** What firing one schedule came to: the run it created, or why none. */
type Fired = { runId: string | null; result: "started" | "already" | "skipped-overlap" | "refused" | EventFireStatus };

/** One fire in its own span, counted by kind and result, with how late it was claimed. */
function fired(kind: "workflow" | "trigger" | "event" | "job" | "poll" | "webhook", at: Date, now: Date, work: () => Promise<Fired>): Promise<string | null> {
  return traces.startActiveSpan(
    "scheduler.fire",
    { attributes: { "dispand.fire.kind": kind, "dispand.fire.scheduled_for": at.toISOString() } },
    async (span) => {
      let result = "failed";
      try {
        const done = await work();
        result = done.result;
        if (done.runId) span.setAttribute("dispand.job.id", done.runId);
        return done.runId;
      } catch (err) {
        recordError(span, errorKind(err));
        throw err;
      } finally {
        span.setAttribute("dispand.fire.result", result);
        span.end();
        counts.counter("dispand.scheduler.fires").add(1, { "dispand.fire.kind": kind, "dispand.fire.result": result });
        counts
          .histogram("dispand.scheduler.lag", { unit: "ms", description: "How late a due schedule was claimed" })
          .record(now.getTime() - at.getTime(), { "dispand.fire.kind": kind });
      }
    },
  );
}
/** The most schedules one tick claims; the rest wait for the next. */
const BATCH = 20;
/** When a schedule whose times can't be read now (`dueTimes`) is tried again: not each tick, nor holding a claim slot. */
const UNREADABLE_RETRY_MS = 5 * 60_000;
/** How soon a schedule whose owner may no longer open it or its agent is checked again: its time comes once access is back. */
const ACCESS_RECHECK_MS = 5 * 60_000;
/**
 * How often the sweep looks again at what a run that used restricted items asks, for an addressee who may no longer open them
 * (`escalationScopes`): such a question waiting as it should names its workspace this often, never every tick.
 */
export const LIMITS_SWEEP_MS = 5 * 60_000;
/** The most events of a workspace one batch takes, and the most triggers whose deferred fires or items one tick tries again. */
const EVENT_BATCH = 100;
/** How long a tick goes on taking batches of events past each workspace's first; the rest wait for the next tick. */
const EVENT_BUDGET_MS = 10_000;

/** What a poll of a tool waiting for its owner's sign-in says on its trigger. */
export const NEEDS_SIGN_IN_POLL = stored("tools.fail.pollNeedsSignIn");
/** Why a poll of the trigger may not call the tool for want of a sign-in: none made, or a private account it doesn't use (`ownTrigger`). */
async function signInProblem(db: Db | Tx, tool: typeof tools.$inferSelect, triggerId: string): Promise<string | null> {
  if (tool.signInMode !== "private") return signInOf(tool) === "needed" ? NEEDS_SIGN_IN_POLL : null;
  const chosen = await signInFor(db, tool, { triggerId });
  return "refused" in chosen ? chosen.refused : null;
}

/** Refuses the items waiting on a poll trigger, held locked: found with a sign-in its tool has no more. */
async function dropWaiting(tx: Tx, triggerId: string): Promise<void> {
  const waiting = and(eq(pollItems.triggerId, triggerId), eq(pollItems.status, "deferred"));
  await lockFires(tx, { items: waiting }, "no key update");
  await tx
    .update(pollItems)
    .set({ status: "refused", message: stored("engine.fire.changed") })
    .where(waiting);
}

/** Polls a trigger keeps, the latest (what its sheet shows). */
const POLLS_KEPT = 20;
/** Poll items inserted per statement. */
const INSERT_CHUNK = 1000;
/** Pages one poll reads of a walk; past them, the walk goes on at its next interval, or on the next tick once it lost a token between two polls (`MAX_QUICK_POLLS`). */
export const MAX_WALK_PAGES = 20;
/** Polls in a row that the server cut short and that found nothing new, before the walk ends without the rest; in a first walk, whatever they found, before it fails until one is whole. */
export const MAX_CUT_SHORT = 3;
/** Polls of one walk made on the next tick rather than at its interval, once it lost a token between two polls. shortcut: past 420 pages with a token that expires within the interval, a walk never ends; raise it if a real source is that long. */
export const MAX_QUICK_POLLS = 20;

type EventRow = typeof events.$inferSelect;

/** An event whose root cause isn't paused at a checkpoint: a paused root's events wait, unclaimed, like a deferred fire. */
type TriggerRow = typeof triggers.$inferSelect;
type ItemRow = typeof pollItems.$inferSelect;
type PollConfig = Extract<TriggerConfig, { kind: "poll" }>;
type WebhookConfig = Extract<TriggerConfig, { kind: "webhook" }>;
/**
 * A poll claimed by a tick, whose calls are made once the claim commits: `lastPoll` and
 * `startedAt` are its walk's (the one under way, else this claim's), `token` the next page's.
 */
type Claimed = {
  pollId: string;
  workspaceId: string;
  trigger: TriggerRow & { config: PollConfig };
  tool: typeof tools.$inferSelect;
  /** The sign-in it reads with, as it was claimed (`pollSignIn`). */
  signIn: string;
  at: Date;
  lastPoll: string;
  startedAt: Date;
  token: string | null;
  cutShort: number;
};
/** One page of a poll recorded: how it went, the Jobs it started, and where the walk is. */
type Page = { status: Exclude<PollStatus, "calling">; runIds: string[]; token: string | null; full: boolean };

/** An agent's name now, for a Job event's outputs; empty when it is gone. */
async function agentNameOf(tx: Tx, agentId: unknown): Promise<string> {
  if (typeof agentId !== "string") return "";
  const [agent] = await tx.select({ name: recordedAgentNameSql }).from(agents).where(eq(agents.id, agentId));
  return agent?.name ?? "";
}

/** The workspaces of due schedules. */
async function workspacesOf(tx: Tx, due: { workflowId: string }[]): Promise<string[]> {
  if (due.length === 0) return [];
  const found = await tx
    .select({ id: workflows.workspaceId })
    .from(workflows)
    .where(
      inArray(
        workflows.id,
        due.map((s) => s.workflowId),
      ),
    );
  return found.map((w) => w.id);
}

/**
 * Fires schedules (a workflow's, and an agent's schedule triggers, whose fires are Jobs recorded
 * in `trigger_fires`), once per due time across restarts and processes. A tick claims due rows
 * (`FOR UPDATE SKIP LOCKED`), records each fire under the unique `(workflow_id, scheduled_for)`
 * and creates its run in the same transaction; runs go on after the commit, or on the next boot's
 * `recover()` if the process stops first. After downtime, missed times coalesce into one fire for
 * the latest; a fire while a run of the workflow is going is skipped, and one the workflow can't
 * run is refused, both recorded.
 */
export class Scheduler {
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking: Promise<unknown> | undefined;
  /** This process's walks of the polls a tick claimed, then the runs they started: no tick claims a poll meanwhile. */
  private walking: Promise<unknown> | undefined;
  /** This process's pass over the files to read for search (`readNewTexts`): no tick starts another meanwhile. */
  private reading: Promise<void> | undefined;
  /** The files it failed to read, tried again once no other waits, and how many times each was read. */
  private readonly unread = new Set<string>();
  private readonly unreadTries = new Map<string, number>();
  /** Ends the pass under way when the scheduler stops. */
  private readingStop = new AbortController();
  private readonly files: FileStore | undefined;
  /** When the timer's latest tick completed, or the scheduler started until one has; unset while it isn't running. */
  private ticked: number | undefined;
  private readonly now: () => Date;
  /** Runs created whose `continueRun` failed: retried every tick (a restart's `recover()` covers the rest). */
  private readonly stalled = new Set<string>();
  private readonly polls: PollCaller;
  /** Where each scope's sweep of access items goes on from (`settleAccessItems`). */
  private readonly accessSettled = new Map<string, string>();
  /** When the sweep last looked at the questions of runs that used restricted items (`LIMITS_SWEEP_MS`). */
  private limitsSwept = -Infinity;

  constructor(
    private readonly db: Db,
    private readonly engine: Engine,
    /** `polls` calls a poll trigger's action (`pollCaller`); without it, every poll fails. `files`: where the files read for search are; without it, none is read. */
    opts: { now?: () => Date; polls?: PollCaller; files?: FileStore } = {},
  ) {
    this.now = opts.now ?? (() => new Date());
    this.polls = opts.polls ?? noPolls;
    this.files = opts.files;
  }

  /** Ticks now (the catch-up after downtime), then every `SCHEDULER_TICK_MS`; never two at once, and never waiting for a walk or the files read for search. */
  start(): void {
    if (this.timer) return;
    this.readingStop = new AbortController();
    // The start counts as a tick, so the first one has as long as any other (`sinceTick`).
    this.ticked = this.now().getTime();
    // Each tick runs with no scope whoever started the scheduler, then under SYSTEM: it spans
    // every workspace, and splits its passes by workspace itself (`eachScope`).
    const run = detached(() => {
      if (this.ticking) return;
      this.ticking = inScope(SYSTEM, () => this.beat())
        // Once its own work is done, not its walks; a failed tick doesn't count.
        .then(() => (this.ticked = this.now().getTime()))
        .catch((err: unknown) => logError("scheduler.tick failed", err))
        .finally(() => (this.ticking = undefined));
    });
    run();
    this.timer = setInterval(run, SCHEDULER_TICK_MS);
    this.timer.unref();
  }

  /** Stops ticking and waits for a tick under way, then for the walks under way and their runs; the file being read is left for the next start. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    this.readingStop.abort();
    await this.ticking;
    await this.walking;
    await this.reading;
    this.ticked = undefined;
  }

  /**
   * How long since the timer's tick last completed (a failed one doesn't count, and the walks it
   * began don't hold it), or since the start until one has; undefined while the scheduler isn't
   * running (`/api/health`).
   */
  sinceTick(): number | undefined {
    return this.ticked === undefined ? undefined : this.now().getTime() - this.ticked;
  }

  /**
   * Fires what is due and goes on with the runs it started (and those that failed to before), then
   * waits for the walks of the polls it claimed and the runs they started; returns the new ones' ids.
   */
  async tick(): Promise<string[]> {
    const { started, walks } = await this.beat();
    return [...started, ...(await walks)];
  }

  /** One tick, in its span; the walks it began go on after it (`walking`). */
  private beat(): Promise<{ started: string[]; walks: Promise<string[]> }> {
    // Each tick is the root of its own trace: the runs it creates carry its id, and so do its
    // walks' spans and Jobs, which may end after it.
    return traces.startActiveSpan("scheduler.tick", { root: true }, async (span) => {
      try {
        const done = await this.tickWork();
        span.setAttribute("dispand.scheduler.started", done.started.length);
        return done;
      } catch (err) {
        recordError(span, errorKind(err));
        throw err;
      } finally {
        span.end();
        counts.counter("dispand.scheduler.ticks").add(1);
      }
    });
  }

  private async tickWork(): Promise<{ started: string[]; walks: Promise<string[]> }> {
    const now = this.now();
    this.readTexts();
    await this.engine.settleIdleChats();
    // What a setup step owes its agent, once nothing holds its chat any more (a pause, a budget, a restart).
    await this.engine.wakeAllOwed().catch((err: unknown) => logError("engine.wakeAllOwed failed", err));
    // First what someone who left leaves going: their conversations end with their questions, before the sweep below
    // would settle or move one; then a checkpoint whose Approval went with its person is asked again.
    await eachScope(this.db, leftScopes, () => this.engine.endLeft()).catch((err: unknown) => logError("engine.endLeft failed", err));
    await eachScope(this.db, unaskedScopes, () => this.engine.askCheckpointsAgain()).catch((err: unknown) =>
      logError("engine.askCheckpointsAgain failed", err),
    );
    // Routed questions whose 72 h lapsed move on (`sweepEscalations`), in each workspace with one, and those whose addressee is gone.
    const limits = now.getTime() - this.limitsSwept >= LIMITS_SWEEP_MS;
    if (limits) this.limitsSwept = now.getTime();
    await eachScope(
      this.db,
      (db) => escalationScopes(db, now, limits),
      async () => {
        await this.engine.sweepEscalations(now);
      },
    );
    // What the organization gate held goes on once allowed again (nothing without a gate), before
    // new work takes the free places; its failure leaves the claims below to go on.
    await this.engine.redrain().catch((err: unknown) => logError("engine.redrain failed", err));
    // And what a workspace's hold cut, once it is released.
    await this.engine.redrainReleased(now).catch((err: unknown) => logError("engine.redrainReleased failed", err));
    // The sessions that began to wait in one that gets ready to move.
    await this.engine.endAtRest(now).catch((err: unknown) => logError("engine.endAtRest failed", err));
    // The webhook deliveries that came meanwhile are its triggers' again.
    await replayDeliveries(this.db).catch((err: unknown) => logError("webhook.replay failed", err));
    // Reservations whose process died before their call settled are given back, then what a budget
    // held goes on once none holds it (a period reset), in each workspace with some.
    await eachScope(
      this.db,
      (db) => staleReservationScopes(db, now),
      async () => void (await releaseStaleReservations(this.db, now)),
    ).catch((err: unknown) => logError("spending.releaseStaleReservations failed", err));
    await eachScope(this.db, heldScopes, async () => void (await this.engine.releaseBudgets())).catch((err: unknown) =>
      logError("engine.releaseBudgets failed", err),
    );
    // A rule step waiting on its candidates takes one a reset freed (a budget's period, a plan window), as no slot frees for it.
    await eachScope(this.db, waitingScopes, async () => {
      await this.engine.wakeWaiting();
    }).catch((err: unknown) => logError("engine.wakeWaiting failed", err));
    // Jobs' waits on a pull request whose look is due, read in the background (`Engine.lookPullRequests`): never the tick's wait.
    void (async () => this.engine.lookPullRequests(now))().catch((err: unknown) => logError("engine.lookPullRequests failed", err));
    // Jobs' waits whose time or deadline came, or whose linked Jobs are over as they asked (`dueWaits`). Any failure is logged, never the tick's.
    await this.settleWaits(now);
    // Jobs held at their limit per Job each sit on their source's Approval (`spending/job-items.ts`).
    await eachScope(this.db, heldScopes, async () => {
      for (const workspaceId of await reconcileHeldJobLimits(this.db, now)) this.engine.questionChanged(workspaceId);
    }).catch((err: unknown) => logError("spending.reconcileJobLimits failed", err));
    // Access items whose reason went while no claim visits their source (`settleAccessItems`): a pass as often as the limits' sweep,
    // its batches on each tick until it is through, each told to its addressee alone.
    if (limits || [...this.accessSettled.values()].some(Boolean))
      await eachScope(this.db, accessItemScopes, async () => {
        const scope = currentScope();
        const key = scope && scope !== SYSTEM ? (scope.workspaceId ?? "") : "";
        const next = await settleAccessItems(this.db, now, claimAgentOf, {
          after: this.accessSettled.get(key),
          ended: (workspaceId, addresseeId) => this.engine.attentionChanged(workspaceId, addresseeId),
        });
        this.accessSettled.set(key, next);
      }).catch((err: unknown) => logError("triggers.settleAccessItems failed", err));
    // Per workspace with due work (`eachScope`): the claims in turn, then each one's poll claim,
    // whose walks run at once, after all of them. One pass, as is, on a single-tenant database.
    const started: string[] = [];
    const allowed = await this.allowedOrganizations(now);
    const claimScopes = async (db: Db) =>
      unique([...(await scheduledScopes(db, now)), ...(await eventScopes(db)), ...(await pollScopes(db, now)), ...(await takeScopes(db))]);
    const claims: Claims = { started, failed: 0, backlogs: new Set() };
    let walks: Promise<string[]>;
    try {
      await eachScope(this.db, claimScopes, async () => void (await this.claim(allowed, claims)));
      ({ walks } = await this.startWalks(allowed, now));
      await this.engine.announceCheckpoints();
      await this.continueRuns([...this.stalled, ...started]);
      await this.drainEvents(now, allowed, claims);
      // The event and row waits whose sources this tick's claims touched, checked once those committed (`sourcesClaimed`).
      await this.settleWaits(now);
    } catch (err) {
      // The runs its claims committed before it failed go on from the next tick.
      for (const runId of started) this.stalled.add(runId);
      throw err;
    }
    // A claim that failed fails the tick (`sinceTick`), as when all were one transaction; the others' work stands.
    if (claims.failed) throw new Error(`${claims.failed} claim(s) failed`);
    return { started, walks };
  }

  /** Starts a pass over the files to read for search, beside the tick, unless one is under way. */
  private readTexts(): void {
    if (!this.files || this.reading) return;
    this.reading = readNewTexts(this.db, this.files, { failed: this.unread, tries: this.unreadTries, signal: this.readingStop.signal })
      .catch((err: unknown) => logError("scheduler.readTexts failed", err))
      .finally(() => (this.reading = undefined));
  }

  /**
   * Each workspace's poll claim, then their walks, whose runs go on once they end. The tick doesn't
   * wait for them: while they go on (`walking`), later ticks claim no poll, which stays due for the
   * first tick after, so a walk never overlaps itself or another poll of its runner's tool here.
   */
  private async startWalks(allowed: Allowed, now: Date): Promise<{ walks: Promise<string[]> }> {
    if (this.walking) {
      annotate({ "dispand.scheduler.polls_held": true });
      return { walks: Promise.resolve([]) };
    }
    const claimed: Promise<string[]>[] = [];
    await eachScope(
      this.db,
      (db) => pollScopes(db, now),
      async () => {
        claimed.push((await this.startPolls(allowed)).walks);
      },
    );
    const walks = Promise.all(claimed)
      .then(async (polled) => {
        const runIds = polled.flat();
        await this.engine.announceCheckpoints();
        await this.continueRuns(runIds);
        return runIds;
      })
      // Cleared before `walks` settles: the next tick after it claims polls again.
      .finally(() => (this.walking = undefined));
    this.walking = walks.catch((err: unknown) => logError("scheduler.walks failed", err));
    return { walks };
  }

  /** Goes on with each run, in its own scope, not the tick's (`inRunScope`); one that fails is retried every tick. */
  private async continueRuns(runIds: string[]): Promise<void> {
    for (const runId of runIds) {
      try {
        await inRunScope(this.db, runId, () => this.engine.continueRun(runId));
        this.stalled.delete(runId);
      } catch (err) {
        // Left as is, the run would stay `running` with nothing started, and every later fire skipped.
        // A held workspace's goes on once it is released (`redrainReleased`).
        if (heldRefusal(err)) {
          this.stalled.delete(runId);
          continue;
        }
        this.stalled.add(runId);
        logError("scheduler.continueRun failed", err);
      }
    }
  }

  /**
   * The organizations with work due that the install allows (`Tenancy.refusal`), each refused one
   * counted once: the claims take only theirs, and leave the rest due, to fire once allowed. Asked
   * before the claims' transactions, never under their locks; without a hook, nothing is read.
   */
  private async allowedOrganizations(now: Date): Promise<Allowed> {
    if (!refuses(this.db)) return null;
    return (await claimOrganizations(this.db, now)).filter((id) => !organizationRefusal(this.db, id, "work"));
  }

  /**
   * The claims of a tick: due fires recorded, their runs created (not started), only of `allowed`
   * organizations. The workflows' schedules, each trigger's claim and each event's (its matching
   * triggers together) commit in a transaction of their own (`unit`), in the passes' order: a claim
   * never waits for a trigger while it holds another's, and one that fails leaves the others' Jobs.
   * Each one's runs go to `claims` once it commits, and so does each failure.
   */
  async claim(given?: Allowed, claims: Claims = { started: [], failed: 0, backlogs: new Set() }): Promise<string[]> {
    const now = this.now();
    const allowed = given !== undefined ? given : await this.allowedOrganizations(now);
    await this.unit(claims, (tx) => this.claimSchedules(tx, now, allowed));
    // An agent's schedule triggers, under the same rules; each fire is a Job. The batch: those due now
    // that no other scheduler holds (one statement's `SKIP LOCKED`, let go as it ends), each claimed after.
    const due = await this.db
      .select({ id: triggers.id })
      .from(triggers)
      .where(and(dueTrigger(this.db, "schedule", now), triggerWithin(allowed)))
      .orderBy(asc(triggers.nextFireAt))
      .limit(BATCH)
      .for("update", { skipLocked: true });
    for (const { id } of due) await this.unit(claims, (tx) => this.claimScheduleTrigger(tx, id, now, allowed));
    await this.claimEvents(now, allowed, claims);
    await this.claimDeferredItems(now, allowed, claims);
    await this.claimTakes(now, allowed, claims);
    return claims.started;
  }

  /** Each harness serving a Take next list takes its next rows, in a transaction of its own (`takeOn`). */
  private async claimTakes(now: Date, allowed: Allowed, claims: Claims): Promise<void> {
    // A rule list's harnesses are those whose runner this process sees, as its rule steps' are.
    const { online } = refusedOf(this.db);
    // Jobs this tick made before its picks, once: one a pick takes is counted as taken (`placesOf`), never twice.
    const madeThisTick = [...claims.started];
    for (const harnessId of await harnessesWithLists(this.db, allowed))
      await this.unit(claims, (tx) => takeOn(tx, harnessId, (sp, input) => this.engine.createJob(sp, input), now, { madeThisTick, online }));
  }

  /** One claim in a transaction of its own: its runs to `claims` once it commits. One that fails is rolled back, logged, and tried again on the next tick. */
  private async unit(claims: Claims, work: (tx: Tx) => Promise<string[]>): Promise<void> {
    try {
      // Once more when a workspace it wrote in was held meanwhile: what it reads next leaves that one out.
      claims.started.push(...(await againUnlessHeld(() => this.db.transaction(work))));
    } catch (err) {
      claims.failed++;
      logError("scheduler.claim failed", err);
    }
  }

  /** The workflows' due schedules: a run for each one's latest time, and its next. */
  private async claimSchedules(tx: Tx, now: Date, allowed: Allowed): Promise<string[]> {
    const due = await tx
      .select()
      .from(schedules)
      .where(and(dueSchedule(now), scheduleWithin(allowed)))
      .orderBy(asc(schedules.nextFireAt))
      .limit(BATCH)
      .for("update", { skipLocked: true });
    const started: string[] = [];
    await shareHolds(tx, await workspacesOf(tx, due));
    for (const s of due) {
      const times = dueTimes(s.cron, s.timezone, s.lastCheckedAt, now);
      if (!times) {
        await tx
          .update(schedules)
          .set({ nextFireAt: new Date(now.getTime() + UNREADABLE_RETRY_MS) })
          .where(eq(schedules.workflowId, s.workflowId));
        continue;
      }
      const { at, next } = times;
      // Its person, still here, may no longer open the workflow: its time waits, as a schedule trigger's does, and fires once.
      if (at && (await scheduleWaits(tx, s, now))) {
        const soon = new Date(now.getTime() + ACCESS_RECHECK_MS);
        await tx
          .update(schedules)
          .set({ nextFireAt: soon < next ? soon : next })
          .where(eq(schedules.workflowId, s.workflowId));
        spanEvent("scheduler.accessHeld", { "dispand.workflow.id": s.workflowId });
        continue;
      }
      if (at) {
        // Its own savepoint: one workflow that can't fire doesn't hold back the others. A fire
        // that failed (rolled back, nothing recorded) leaves its schedule due: the next tick
        // tries the same time again.
        try {
          const runId = await fired("workflow", at, now, () => tx.transaction((sp) => this.fire(sp, s.workflowId, s.ownerId, at)));
          if (runId) started.push(runId);
        } catch (err) {
          logError("scheduler.fire failed", err);
          continue;
        }
      }
      await tx.update(schedules).set({ nextFireAt: next, lastCheckedAt: now }).where(eq(schedules.workflowId, s.workflowId));
    }
    return started;
  }

  /** A schedule trigger, still due (not on hold, `dueTrigger`) and held by no other scheduler: its fire for its latest time, and its next. */
  private async claimScheduleTrigger(tx: Tx, id: string, now: Date, allowed: Allowed): Promise<string[]> {
    if (!(await claimAgentOf(tx, id))) return [];
    const [t] = await tx
      .select()
      .from(triggers)
      .where(and(eq(triggers.id, id), dueTrigger(tx, "schedule", now), triggerWithin(allowed)))
      .for("update", { skipLocked: true });
    if (!t || t.config.kind !== "schedule" || !t.lastCheckedAt) return [];
    const times = dueTimes(t.config.cron, t.config.timezone, t.lastCheckedAt, now);
    if (!times) {
      await tx
        .update(triggers)
        .set({ nextFireAt: new Date(now.getTime() + UNREADABLE_RETRY_MS) })
        .where(eq(triggers.id, t.id));
      return [];
    }
    const { at, next } = times;
    // Its owner, still here, may no longer open it or its agent: checked again soon, it then fires once, for its latest time.
    const lost = await accessHeld(tx, t);
    if (lost) {
      const soon = new Date(now.getTime() + ACCESS_RECHECK_MS);
      await tx
        .update(triggers)
        .set({ nextFireAt: soon < next ? soon : next })
        .where(eq(triggers.id, t.id));
      await waitForAccess(tx, t, lost, now);
      spanEvent("scheduler.accessHeld", { "dispand.trigger.id": t.id });
      return [];
    }
    await accessBack(tx, t, now);
    // Held at a budget: checked again at its next time, as its work may cost nothing by then, or at the hold's end if
    // sooner. It then fires once, for its latest time since `lastCheckedAt`, which stays.
    const held = await triggerHold(tx, t, now);
    if (held) {
      await tx
        .update(triggers)
        .set({ nextFireAt: held.until < next ? held.until : next })
        .where(eq(triggers.id, t.id));
      spanEvent("scheduler.held", { "dispand.trigger.id": t.id });
      return [];
    }
    let runId: string | null = null;
    if (at) {
      try {
        runId = await fired("trigger", at, now, () => tx.transaction((sp) => this.fireTrigger(sp, t, at)));
      } catch (err) {
        logError("scheduler.fireTrigger failed", err);
        return [];
      }
    }
    await tx.update(triggers).set({ nextFireAt: next, lastCheckedAt: now }).where(eq(triggers.id, t.id));
    return runId ? [runId] : [];
  }

  /**
   * Poll triggers: due polls claimed in one transaction (their next time moved, a `polls` row
   * each), then each one's call made outside any transaction, at once, and its items recorded in
   * a transaction of its own. Two schedulers never call one poll for the same time: the claim
   * moves it past now under `FOR UPDATE SKIP LOCKED`. Polls of one runner's tool go one after
   * the other (a runner calls each of its tools once at a time); the others at once.
   */
  async poll(): Promise<string[]> {
    return (await this.startPolls()).walks;
  }

  /** Claims the due polls of `allowed` organizations; their walks run on, the promise of the runs they start returned. */
  private async startPolls(given?: Allowed): Promise<{ walks: Promise<string[]> }> {
    const now = this.now();
    const allowed = given !== undefined ? given : await this.allowedOrganizations(now);
    const claimed = await this.db.transaction((tx) => this.claimPolls(tx, now, allowed));
    const queues = new Map<string, Claimed[]>();
    for (const c of claimed) {
      const key = c.tool.kind === "runner" ? `${c.tool.runnerId}\u0000${c.tool.runnerTool ?? c.tool.id}` : c.pollId;
      queues.set(key, [...(queues.get(key) ?? []), c]);
    }
    const runs = [...queues.values()].map(async (queue) => {
      const started: string[] = [];
      for (const c of queue) started.push(...(await this.runPoll(c, now)));
      return started;
    });
    return { walks: Promise.all(runs).then((r) => r.flat()) };
  }

  /**
   * Claims due polls. Each is checked before its call against the tool and the agent as they are
   * now (`pollProblem`): one that may not read its action is recorded `skipped`, with why, and
   * calls nothing. One that stopped reading (`pollFull`) isn't claimed: it stays due, its cursor and times as they are.
   */
  private async claimPolls(tx: Tx, now: Date, allowed: Allowed): Promise<Claimed[]> {
    const due = await tx
      .select()
      .from(triggers)
      .where(and(dueTrigger(tx, "poll", now), triggerWithin(allowed)))
      .orderBy(asc(triggers.nextFireAt))
      .limit(BATCH)
      .for("update", { skipLocked: true });
    const claimed: Claimed[] = [];
    for (const t of due) {
      if (t.config.kind !== "poll") continue;
      const config = t.config;
      // Its owner, still here, may no longer open it or its agent: it calls nothing until access is back, and they are told.
      const lost = await accessHeld(tx, t);
      if (lost) {
        await tx
          .update(triggers)
          .set({ nextFireAt: new Date(now.getTime() + ACCESS_RECHECK_MS) })
          .where(eq(triggers.id, t.id));
        await waitForAccess(tx, t, lost, now);
        spanEvent("scheduler.accessHeld", { "dispand.trigger.id": t.id });
        continue;
      }
      await accessBack(tx, t, now);
      // Closed to an owner who left: it reads nothing either, and nobody is told (a private one isn't due at all, `standing`).
      if (await closedToOwner(tx, t)) {
        await tx
          .update(triggers)
          .set({ nextFireAt: new Date(now.getTime() + ACCESS_RECHECK_MS) })
          .where(eq(triggers.id, t.id));
        continue;
      }
      await tx
        .update(triggers)
        .set({ nextFireAt: new Date(now.getTime() + config.interval * 1000) })
        .where(eq(triggers.id, t.id));
      const [tool] = await tx.select().from(tools).where(eq(tools.id, config.toolId));
      // A tool waiting for its owner's sign-in is called by nothing, its polls included, until it is signed in.
      const problem = (await pollProblemText(tx, t.agentId, config.toolId, config.action, t.id)) ?? (tool ? await signInProblem(tx, tool, t.id) : null);
      const pollId = newId("poll");
      const workspaceId = await workspaceOfAgent(tx, t.agentId);
      await tx.insert(polls).values({ id: pollId, ownerId: t.ownerId, triggerId: t.id, at: now, status: problem ? "skipped" : "calling", message: problem });
      const kept = tx.select({ id: polls.id }).from(polls).where(eq(polls.triggerId, t.id)).orderBy(desc(polls.at), desc(polls.id)).limit(POLLS_KEPT);
      await tx.delete(polls).where(and(eq(polls.triggerId, t.id), notInArray(polls.id, kept)));
      if (problem || !tool) {
        await recordAudit(tx, pollRun(workspaceId, t, config, "skipped", 0));
        counts.counter("dispand.polls").add(1, { "dispand.tool.kind": tool?.kind ?? "none", "dispand.result": "skipped" });
        continue;
      }
      // A sign-in made since it last started over: from the present again (a baseline), nothing of the last account's going on.
      const since = t.lastCheckedAt ?? (t.pollCursor ? new Date(t.pollCursor.startedAt) : null);
      const signIn = await pollSignIn(tx, tool, t.id);
      const startsOver = since !== null && beforeSignIn(signIn, since);
      if (startsOver) {
        await tx.update(triggers).set({ pollCursor: null, lastCheckedAt: null }).where(eq(triggers.id, t.id));
        await dropWaiting(tx, t.id);
      }
      // A walk under way goes on with its own query, from its next page (from its first again
      // when its continuation changed, a page failed or the server cut it short: `token` null).
      const cursor = startsOver ? null : t.pollCursor;
      // But a first walk failing because it is always cut short: it asks anew, from its newest item
      // on, so one whose query holds `{{lastPoll}}` narrows until it is whole.
      const failing = t.lastCheckedAt === null && cursor?.token === null && (cursor.cutShort ?? 0) >= MAX_CUT_SHORT;
      if (cursor && !failing) {
        claimed.push({
          pollId,
          workspaceId,
          trigger: { ...t, config },
          tool,
          signIn: signIn.key,
          at: now,
          lastPoll: cursor.lastPoll,
          startedAt: new Date(cursor.startedAt),
          token: cursor.token,
          cutShort: cursor.cutShort ?? 0,
        });
        continue;
      }
      // `{{lastPoll}}`: when the newest recorded item was found (its walk's start), never a
      // later call's time, so nothing a poll didn't record is skipped by the next one's query.
      const [newest] = await tx
        .select({ at: max(pollItems.firstSeen) })
        .from(pollItems)
        // An item its own Jobs made was recorded at the call, not found by a poll.
        .where(and(eq(pollItems.triggerId, t.id), ne(pollItems.status, "own")));
      claimed.push({
        pollId,
        workspaceId,
        trigger: { ...t, config },
        tool,
        signIn: signIn.key,
        at: now,
        lastPoll: (newest?.at ?? t.createdAt).toISOString(),
        startedAt: now,
        token: null,
        cutShort: cursor?.cutShort ?? 0,
      });
    }
    return claimed;
  }

  /**
   * One claimed poll: its call, then its items recorded. With a continuation, the walk's next
   * pages follow at once (one fixed query, the server's token passed on each later call), up to
   * `MAX_WALK_PAGES`; past them the walk goes on at the next interval (`recordPoll`: or the next tick). In a `scheduler.poll` span
   * with counts and kinds only, never an item, an argument, the result or a token.
   */
  private runPoll(c: Claimed, now: Date): Promise<string[]> {
    const kind = c.tool.kind;
    return traces.startActiveSpan(
      "scheduler.poll",
      { attributes: { "dispand.trigger.id": c.trigger.id, "dispand.tool.id": c.tool.id, "dispand.tool.kind": kind } },
      async (span) => {
        const started = performance.now();
        let result: Exclude<PollStatus, "calling"> = "failed";
        let pages = 0;
        // Its server's confirmation request, declined: a poll runs unasked.
        let confirmation: "declined" | undefined;
        let token = c.token;
        // Jobs committed by earlier pages: returned even when a later one throws, so they go on.
        const runIds: string[] = [];
        const totals = { found: 0, fresh: 0 };
        try {
          const { toolId, action, arguments: args, itemsPath, idPath, continuation } = c.trigger.config;
          const query = fillLastPoll(args, c.lastPoll) as Record<string, unknown>;
          do {
            // Checked again right before each call, against the trigger, the tool and the agent as
            // they are now: a poll may have waited for others of its runner's tool meanwhile.
            const [trigger] = await this.db.select().from(triggers).where(eq(triggers.id, c.trigger.id));
            const [tool] = await this.db.select().from(tools).where(eq(tools.id, toolId));
            // The tool re-pointed since the claim (moved to another runner, `runners.move`): its cursor and
            // watermark were its former server's, and never go to the new one.
            const repointed = !!tool && (tool.runnerId !== c.tool.runnerId || tool.permissionRevision !== c.tool.permissionRevision);
            const problem =
              !trigger?.enabled || trigger.ownerId !== c.trigger.ownerId || canonicalJson(trigger.config) !== canonicalJson(c.trigger.config)
                ? "The trigger changed before its poll"
                : repointed
                  ? stored("engine.poll.changed")
                  : tool && (await pollSignIn(this.db, tool, trigger.id)).key !== c.signIn
                    ? stored("engine.poll.signIn")
                    : // Closed to its owner since the claim (or a private one whose owner left): nothing more is read, its cursor as it is.
                      // Read in the workspace, never under SYSTEM, as its account's use below.
                      (await inScope({ workspaceId: c.workspaceId }, async () => (await closedToOwner(this.db, trigger)) || !(await stands(this.db, trigger))))
                      ? stored("engine.poll.accessLost")
                      : ((await pollProblemText(this.db, c.trigger.agentId, toolId, action, trigger.id)) ??
                        (tool ? await signInProblem(this.db, tool, trigger.id) : null) ??
                        // Its owner's use of the account, read in the workspace (never under SYSTEM): refused, the trigger waits for it.
                        ((await inScope({ workspaceId: c.workspaceId }, () => usableFor(this.db, toolId, { triggerId: trigger.id })))
                          ? null
                          : stored("tools.call.closedAccount")));
            if (problem || !tool) {
              result = "skipped";
              await this.endPoll(c, { status: "skipped", message: problem ?? stored("tools.poll.gone") });
              return runIds;
            }
            const called = await this.polls.call(
              tool,
              { triggerId: c.trigger.id },
              action,
              token !== null && continuation ? { ...query, [continuation.argument]: token } : query,
            );
            pages++;
            if (!called.ok && called.confirmation === "declined") confirmation = "declined";
            const next = called.ok && continuation ? nextToken(called.data, continuation) : { token: null };
            const items = !called.ok ? { error: called.error } : "error" in next ? next : itemsOf(called.data, itemsPath, idPath, continuation);
            const more = called.ok && called.hasMore;
            const last = !("token" in next) || next.token === null || pages >= MAX_WALK_PAGES;
            const page = await this.db.transaction((tx) =>
              this.recordPoll(tx, c, items, "token" in next ? next.token : null, { last, more, pages, totals, tool: c.tool }, now),
            );
            result = page.status;
            runIds.push(...page.runIds);
            token = page.token;
            // On hold with as many as it keeps: its walk goes on from there once released (`dueTrigger`).
            if (page.full) break;
          } while (token !== null && pages < MAX_WALK_PAGES && result !== "failed" && result !== "skipped");
          span.setAttributes({ "dispand.poll.found": totals.found, "dispand.poll.fresh": totals.fresh, "dispand.poll.pages": pages });
          counts.counter("dispand.poll.items").add(totals.fresh, { "dispand.tool.kind": kind });
          if (continuation && (result === "polled" || result === "baseline")) {
            const walk = token === null ? "ended" : "bounded";
            counts.counter("dispand.poll.walks").add(1, { "dispand.tool.kind": kind, "dispand.result": walk });
            counts
              .histogram("dispand.poll.walk.pages", { description: "Pages a poll read of its walk" })
              .record(pages, { "dispand.tool.kind": kind, "dispand.result": walk });
          }
          return runIds;
        } catch (err) {
          recordError(span, errorKind(err));
          logError("scheduler.poll failed", err, { ref: c.trigger.id });
          result = "failed";
          await this.endPoll(c, { status: "failed", message: stored("engine.poll.failed") }).catch(() => undefined);
          return runIds;
        } finally {
          await recordAuditAfter(this.db, pollRun(c.workspaceId, c.trigger, c.trigger.config, result, totals.fresh, confirmation));
          span.setAttribute("dispand.result", result);
          span.end();
          counts.counter("dispand.polls").add(1, { "dispand.tool.kind": kind, "dispand.result": result });
          counts
            .histogram("dispand.poll.duration", { unit: "ms", description: "A poll, from its call to its items recorded" })
            .record(performance.now() - started, { "dispand.tool.kind": kind, "dispand.result": result });
        }
      },
    );
  }

  /** Ends a poll outside a page's record, its trigger held from being opened meanwhile (`leavePrivatePeriod`, `triggers/procedures.ts`). */
  private async endPoll(c: Claimed, set: { status: "skipped" | "failed"; message: string }): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [trigger] = await tx.select({ ownerId: triggers.ownerId }).from(triggers).where(eq(triggers.id, c.trigger.id)).for("key share");
      if (trigger) await this.keepPoll(tx, c, trigger.ownerId);
      await tx.update(polls).set(set).where(eq(polls.id, c.pollId));
    });
  }

  /**
   * The poll's row again, its trigger held, when opening the trigger between two of its pages deleted it with the private period's: it
   * counts from this page on.
   */
  private async keepPoll(tx: Tx, c: Claimed, ownerId: string | null): Promise<void> {
    await tx.insert(polls).values({ id: c.pollId, ownerId, triggerId: c.trigger.id, at: c.at, status: "calling" }).onConflictDoNothing();
  }

  /**
   * One page of a poll, recorded with the trigger locked (`FOR NO KEY UPDATE`): each id once
   * (`poll_items`' unique key), so an item recorded before (by this walk's earlier page, a walk
   * repeating its boundary items, a call cut short after its record, or another) starts nothing
   * again. Items are first seen when their walk began. The first walk records what exists as
   * `baseline`; later ones record new items `deferred` and start what the trigger has room for,
   * each Job in the same transaction as its item's row. A page with a `token` keeps the walk on the
   * trigger; one without ends it (the next walk's `{{lastPoll}}` moves only then); one that failed
   * starts it over from its first page (the first walk only when its token came from an earlier poll:
   * else the next poll asks for that page again); and a result the server cut short (`more`) keeps it too,
   * asked again from its first page on the next tick, until `MAX_CUT_SHORT` such polls in a row
   * found nothing new. In the first walk they count whatever they found, and from then on each cut
   * one is `failed`, at the interval, its items still `baseline`: what it never saw must start no
   * Job once it comes into view. A trigger turned off or changed during the call records nothing, nor one whose tool's sign-in
   * ended or changed, which drops its waiting items too. The poll's row counts all its pages, but those from before its
   * trigger was opened (`keepPoll`).
   */
  private async recordPoll(
    tx: Tx,
    c: Claimed,
    polled: ReturnType<typeof itemsOf>,
    token: string | null,
    walk: {
      last: boolean;
      more: boolean;
      pages: number;
      totals: { found: number; fresh: number };
      tool: typeof tools.$inferSelect;
    },
    now: Date,
  ): Promise<Page> {
    const finish = async (
      status: Exclude<PollStatus, "calling">,
      set: { found?: SQL; fresh?: SQL; message?: string | null } = {},
      runIds: string[] = [],
      next: string | null = null,
      full = false,
    ) => {
      await tx
        .update(polls)
        .set({ status, ...set })
        .where(eq(polls.id, c.pollId));
      return { status, runIds, token: next, full };
    };
    // Its agent first (`lockAgents`), as an agent's edit or deletion takes it before its triggers.
    await lockAgents(tx, eq(agents.id, c.trigger.agentId), "share");
    const [trigger] = await tx.select().from(triggers).where(eq(triggers.id, c.trigger.id)).for("no key update");
    // The tool as it was called: one moved to another runner since (`runners.move`), or otherwise
    // re-pointed, read its items from a server that isn't the one its state now belongs to.
    const [tool] = await tx.select().from(tools).where(eq(tools.id, walk.tool.id));
    if (trigger) await this.keepPoll(tx, c, trigger.ownerId);
    const repointed = !tool || tool.runnerId !== walk.tool.runnerId || tool.permissionRevision !== walk.tool.permissionRevision;
    const changed = !trigger?.enabled || trigger.ownerId !== c.trigger.ownerId || canonicalJson(trigger.config) !== canonicalJson(c.trigger.config);
    if (changed || repointed) return finish("skipped", { message: stored("engine.poll.changed") });
    // Nor what it read with a sign-in that ended or was replaced meanwhile, or that no longer serves this trigger: nothing found with it goes on.
    if ((await pollSignIn(tx, tool, trigger.id)).key !== c.signIn) {
      await dropWaiting(tx, trigger.id);
      const refused = tool.signInMode === "private" ? await signInProblem(tx, tool, trigger.id) : null;
      return finish("skipped", { message: refused ?? stored("engine.poll.signIn") });
    }
    if ("error" in polled) {
      // Its token may never be taken again: the walk starts over from its first page, with its own query.
      // A first walk keeps one this poll got: starting over would make a baseline of what arrived since.
      if (trigger.pollCursor && (trigger.lastCheckedAt !== null || walk.pages === 1))
        await tx
          .update(triggers)
          .set({
            pollCursor: {
              ...trigger.pollCursor,
              token: null,
              // The poll's first call: its token was lost while it waited.
              ...(trigger.pollCursor.token !== null && walk.pages === 1 ? { tokenLost: trigger.pollCursor.tokenLost ?? 0 } : {}),
            },
          })
          .where(eq(triggers.id, trigger.id));
      return finish("failed", { message: polled.error });
    }
    const baseline = trigger.lastCheckedAt === null;
    const values = polled.items.map((item) => ({
      id: newId("item"),
      ownerId: trigger.ownerId,
      triggerId: trigger.id,
      itemId: item.id,
      content: item.content,
      firstSeen: c.startedAt,
      status: baseline ? ("baseline" as const) : item.tooLarge ? ("refused" as const) : ("deferred" as const),
      message: item.tooLarge && !baseline ? stored("engine.poll.itemLarge", { kib: MAX_ITEM_BYTES / 1024 }) : null,
    }));
    const inserted: ItemRow[] = [];
    // In chunks: one statement's parameters are bounded.
    for (let i = 0; i < values.length; i += INSERT_CHUNK)
      inserted.push(
        ...(await tx
          .insert(pollItems)
          .values(values.slice(i, i + INSERT_CHUNK))
          .onConflictDoNothing()
          .returning()),
      );
    // In the order of the result.
    const order = new Map(values.map((v, i) => [v.id, i]));
    const fresh = inserted.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    walk.totals.found += polled.items.length;
    walk.totals.fresh += fresh.length;
    const noId = { count: polled.noId, path: c.trigger.config.idPath };
    const more = token !== null && walk.last ? { pages: walk.pages } : null;
    // The walk's last page, cut short by the server: what it left out is asked for with the same query.
    const cut = walk.more && token === null;
    // A first read counts each: what keeps arriving would else have it asked again on every tick.
    const cutShort = !cut ? c.cutShort : baseline || walk.totals.fresh === 0 ? c.cutShort + 1 : 0;
    const again = cut && cutShort < MAX_CUT_SHORT;
    // A first read never ends without the rest: it fails, at its interval, until one is whole.
    const incomplete = baseline && cut && !again;
    const note = polled.noId
      ? more
        ? stored("engine.poll.noIdAndPages", { ...noId, ...more })
        : stored(cut ? "engine.poll.noIdAndCutShort" : "engine.poll.noId", noId)
      : more
        ? stored("engine.poll.pages", more)
        : cut
          ? stored("engine.poll.cutShort")
          : null;
    const set = { found: sql`${polls.found} + ${polled.items.length}`, fresh: sql`${polls.fresh} + ${fresh.length}`, message: note };
    // Where the walk is: its token kept for the next page, none to start over, or the walk ended.
    // Counted for the whole walk, not from each lost token: one that never ends would lose another and go on.
    const quickPolls = trigger.pollCursor?.tokenLost;
    const quick = more !== null && quickPolls !== undefined && quickPolls < MAX_QUICK_POLLS;
    const tokenLost = quick ? quickPolls + 1 : quickPolls;
    const cursor: PollCursor | null =
      token === null && !again && !incomplete
        ? null
        : {
            lastPoll: c.lastPoll,
            startedAt: c.startedAt.toISOString(),
            token,
            ...(cutShort ? { cutShort } : {}),
            ...(tokenLost !== undefined ? { tokenLost } : {}),
          };
    await tx
      .update(triggers)
      .set({
        pollCursor: cursor,
        ...(baseline && cursor === null ? { lastCheckedAt: c.startedAt } : {}),
        // On the next tick, not after the interval: the server stopped at its own cap, or the walk
        // stopped at 20 pages with a token that wouldn't outlast the interval, as one didn't before.
        ...(again || quick ? { nextFireAt: now } : {}),
      })
      .where(eq(triggers.id, trigger.id));
    if (incomplete) return finish("failed", { ...set, message: stored("engine.poll.firstCutShort", { lastPoll: "{{lastPoll}}" }) });
    if (baseline) return finish("baseline", set, [], token);
    const deferred = fresh.filter((i) => i.status === "deferred");
    const runIds = deferred.length ? await this.fireItems(tx, trigger, deferred, now, await this.room(tx, trigger, now)) : [];
    const [waiting] =
      trigger.heldAt || (await this.automationsHeldOf(tx, trigger.id))
        ? await tx
            .select({ n: count() })
            .from(pollItems)
            .where(and(eq(pollItems.triggerId, trigger.id), deferredPollItem))
        : [];
    return finish("polled", set, runIds, token, (waiting?.n ?? 0) >= MAX_HELD_POLL_ITEMS);
  }

  /**
   * Deferred poll items, trigger by trigger, each in a transaction of its own (so one trigger's
   * backlog never holds up another's): as many of each trigger's oldest as it has room for, from
   * their rows, whatever later polls return.
   */
  private async claimDeferredItems(now: Date, allowed: Allowed, claims: Claims): Promise<void> {
    const waiting = await this.db
      .selectDistinct({ triggerId: pollItems.triggerId })
      .from(pollItems)
      .innerJoin(triggers, eq(triggers.id, pollItems.triggerId))
      .where(and(deferredPollItem, triggerNotHeld(this.db), pollItemWithin(allowed)))
      .limit(EVENT_BATCH);
    for (const { triggerId } of waiting)
      await this.unit(claims, async (tx) => {
        const locked = await this.lockWaiting(tx, triggerId, now);
        if (!locked) return [];
        const { trigger, room } = locked;
        if (room === 0 && trigger.enabled) return [];
        const items = await tx
          .select()
          .from(pollItems)
          .where(and(eq(pollItems.triggerId, triggerId), eq(pollItems.status, "deferred")))
          .orderBy(asc(pollItems.firstSeen), asc(pollItems.id))
          .limit(trigger.enabled ? room : EVENT_BATCH)
          .for("update", { of: pollItems, skipLocked: true });
        return this.fireItems(tx, trigger, items, now, room);
      });
  }

  /**
   * Decides deferred items of one locked poll or webhook trigger: refused when it is off, out of
   * scope when a poll's agent may no longer read its action (checked again before any Job), else a
   * Job for each of the first `room`, the rest left deferred.
   */
  private async fireItems(tx: Tx, trigger: TriggerRow, items: ItemRow[], now: Date, room: number): Promise<string[]> {
    const ids = items.map((i) => i.id);
    if (ids.length === 0) return [];
    if (!trigger.enabled || !takesItems(trigger.config.kind) || !(await stands(tx, trigger))) {
      await tx
        .update(pollItems)
        .set({ status: "refused", message: stored("engine.poll.triggerOff") })
        .where(inArray(pollItems.id, ids));
      await skipped(tx, trigger, trigger.kind === "webhook" ? "webhook" : "poll", "refused", { items: ids.length });
      return [];
    }
    const config = trigger.config;
    // A webhook's delivery reads nothing on the agent's behalf: what it was sent is all its Job is told.
    if (config.kind === "webhook") {
      const started: string[] = [];
      // Stored before the trigger's event list left its event out: it starts nothing now.
      const left = items.filter((i) => leavesOut(config, webhookEvent(i.content)));
      for (const item of left)
        await fired("webhook", item.firstSeen, now, async () => {
          await tx
            .update(pollItems)
            .set({ status: "refused", message: stored("engine.fire.notWatching") })
            .where(eq(pollItems.id, item.id));
          return { runId: null, result: "refused" };
        });
      if (left.length) await skipped(tx, trigger, "webhook", "refused", { items: left.length });
      for (const item of items.filter((i) => !left.includes(i)).slice(0, room)) {
        try {
          const runId = await fired("webhook", item.firstSeen, now, () => tx.transaction((sp) => this.fireItem(sp, trigger, config, item, now)));
          if (runId) started.push(runId);
        } catch (err) {
          logError("scheduler.fireItem failed", err);
        }
      }
      return started;
    }
    if (config.kind !== "poll") return [];
    const problem = await pollProblemText(tx, trigger.agentId, config.toolId, config.action, trigger.id);
    if (problem) {
      await tx.update(pollItems).set({ status: "out-of-scope", message: problem }).where(inArray(pollItems.id, ids));
      await skipped(tx, trigger, "poll", "out-of-scope", { items: ids.length });
      return [];
    }
    // An item handed back by its Job (`retryPollItem`) is told again only under the tool and action
    // that found it, as that Job's firing names them: checked at use, whenever the trigger changed. So is any item
    // found with a sign-in its tool has no more.
    const firings = await tx
      .select({ id: runs.id, trigger: runs.trigger })
      .from(runs)
      .where(
        inArray(
          runs.id,
          items.flatMap((i) => (i.runId ? [i.runId] : [])),
        ),
      );
    const [tool] = await tx.select().from(tools).where(eq(tools.id, config.toolId));
    const signIn = tool && (await pollSignIn(tx, tool, trigger.id));
    const moved = items.filter((i) => {
      if (signIn && beforeSignIn(signIn, i.firstSeen)) return true;
      const firing = firings.find((r) => r.id === i.runId)?.trigger;
      return firing?.type === "poll" && (firing.toolId !== config.toolId || firing.action !== config.action);
    });
    for (const item of moved)
      await fired("poll", item.firstSeen, now, async () => {
        await tx
          .update(pollItems)
          .set({ status: "refused", message: stored("engine.fire.changed") })
          .where(eq(pollItems.id, item.id));
        return { runId: null, result: "refused" };
      });
    if (moved.length) await skipped(tx, trigger, "poll", "refused", { items: moved.length });
    const started: string[] = [];
    for (const item of items.filter((i) => !moved.includes(i)).slice(0, room)) {
      try {
        const runId = await fired("poll", item.firstSeen, now, () => tx.transaction((sp) => this.fireItem(sp, trigger, config, item, now)));
        if (runId) started.push(runId);
      } catch (err) {
        // Rolled back to its savepoint: left deferred, for the next tick.
        logError("scheduler.fireItem failed", err);
      }
    }
    return started;
  }

  /** One item's Job, its row `started` in the same savepoint; `refused` with the engine's reason. */
  private async fireItem(tx: Tx, trigger: TriggerRow, config: PollConfig | WebhookConfig, item: ItemRow, now: Date): Promise<Fired> {
    try {
      const { itemId } = item;
      const runId = await tx.transaction((sp) =>
        this.engine.createJob(sp, {
          ownerId: trigger.ownerId,
          agentId: trigger.agentId,
          triggerId: trigger.id,
          ...(config.kind === "webhook"
            ? {
                cause: { kind: "webhook", triggerId: trigger.id, itemId, depth: 0 },
                firing: { type: "webhook", triggerId: trigger.id, itemId, outputs: webhookOutputs(item) },
              }
            : {
                cause: { kind: "poll", triggerId: trigger.id, itemId, depth: 0 },
                firing: {
                  type: "poll",
                  triggerId: trigger.id,
                  itemId,
                  toolId: config.toolId,
                  action: config.action,
                  source: pollSource(config),
                  outputs: pollOutputs(item),
                },
              }),
        }),
      );
      await tx.update(pollItems).set({ status: "started", runId, startedAt: now }).where(eq(pollItems.id, item.id));
      return { runId, result: "started" };
    } catch (err) {
      if (!(err instanceof EngineError)) throw err;
      await tx
        .update(pollItems)
        .set({ status: "refused", message: stored(err.data.key, err.data.values) })
        .where(eq(pollItems.id, item.id));
      await skipped(tx, trigger, config.kind, "refused", { items: 1 });
      return { runId: null, result: "refused" };
    }
  }

  /**
   * Primitive triggers: each trigger with deferred fires gets as many of its oldest tried again
   * as it has room for, then each workspace's oldest due events are claimed, one batch of each, so
   * one's backlog never holds up another's (`drainEvents` takes the rest). Each trigger's retries in
   * a transaction of its own.
   */
  private async claimEvents(now: Date, allowed: Allowed, claims: Claims): Promise<void> {
    const waiting = await this.db
      .selectDistinct({ triggerId: eventFires.triggerId })
      .from(eventFires)
      .innerJoin(triggers, eq(triggers.id, eventFires.triggerId))
      .where(and(deferredEventFire, triggerNotHeld(this.db), eventFireWithin(allowed)))
      .limit(EVENT_BATCH);
    for (const { triggerId } of waiting)
      await this.unit(claims, async (tx) => {
        const room = (await this.lockWaiting(tx, triggerId, now))?.room;
        if (!room) return [];
        const fires = await tx
          .select({ id: eventFires.id, event: events })
          .from(eventFires)
          .innerJoin(events, eq(events.id, eventFires.eventId))
          .leftJoin(roots, eq(roots.id, events.rootId))
          .where(and(eq(eventFires.triggerId, triggerId), eq(eventFires.status, "deferred"), notPaused))
          // A fire's time is its event's to the millisecond: two changes in one go in the order they were made.
          .orderBy(asc(eventFires.createdAt), asc(events.createdAt), asc(events.id))
          .limit(room)
          .for("update", { of: eventFires, skipLocked: true });
        const runIds: string[] = [];
        for (const fire of fires) {
          const root = await this.lockRoot(tx, fire.event);
          if (!root) continue;
          const runId = await this.tryFire(tx, triggerId, fire.event, { id: fire.id }, now, root);
          if (runId) runIds.push(runId);
        }
        return runIds;
      });
    const due = await this.db
      .select({ organizationId: workspaces.organizationId, workspaceId: workspaces.id, until: exactly(max(events.createdAt)) })
      .from(events)
      .leftJoin(roots, eq(roots.id, events.rootId))
      .innerJoin(workspaces, eq(workspaces.id, events.workspaceId))
      .where(and(dueEvent, eventWithin(allowed)))
      .groupBy(workspaces.id);
    for (const { until, ...scope } of due) await this.claimBatch({ scope, until }, now, allowed, claims);
  }

  /** The Jobs' waits due now (`Engine.settleWaits`): any failure, a synchronous one included, is logged, never the tick's. */
  private async settleWaits(now: Date): Promise<void> {
    await (async () => this.engine.settleWaits(now))().catch((err: unknown) => logError("engine.settleWaits failed", err));
  }

  /**
   * The rest of the events due as the tick's claims began, a batch of each workspace in turn, until none
   * is left or `EVENT_BUDGET_MS` is spent. After the first batches' Jobs went on, and each round's go on
   * before the next, so a Job never waits for a backlog.
   */
  private async drainEvents(now: Date, allowed: Allowed, claims: Claims): Promise<void> {
    const stopAt = this.now().getTime() + EVENT_BUDGET_MS;
    while (claims.backlogs.size > 0 && this.now().getTime() < stopAt) {
      const before = claims.started.length;
      for (const backlog of [...claims.backlogs])
        await eachScope(
          this.db,
          async () => [backlog.scope],
          () => this.claimBatch(backlog, now, allowed, claims),
        );
      await this.engine.announceCheckpoints();
      await this.continueRuns(claims.started.slice(before));
    }
    // The workspaces whose changes wait for the next tick.
    if (claims.backlogs.size > 0) annotate({ "dispand.scheduler.backlogs": claims.backlogs.size });
  }

  /**
   * One batch of a workspace's due events, oldest first: those no trigger of its agents watches marked
   * processed together, in one statement, then each other one claimed (`claimEvent`). It stays in
   * `claims.backlogs` while it may have more; not once one of them is left due, its claim failed or its
   * root held, so the next tick tries that event again before the later batches. The later events of its
   * own batch still go ahead of it, those of its row included.
   */
  private async claimBatch(backlog: Backlog, now: Date, allowed: Allowed, claims: Claims): Promise<void> {
    claims.backlogs.delete(backlog);
    const { after, until } = backlog;
    const { workspaceId } = backlog.scope;
    const failed = claims.failed;
    let more: Backlog | undefined;
    let watched: string[] = [];
    let watching: TriggerRow[] = [];
    await this.unit(claims, async (tx) => {
      const due = await tx
        .select({
          id: events.id,
          at: exactly(events.createdAt),
          tableId: events.tableId,
          operation: events.operation,
          changedFieldIds: events.changedFieldIds,
        })
        .from(events)
        .leftJoin(roots, eq(roots.id, events.rootId))
        .where(
          and(
            eq(events.workspaceId, workspaceId),
            dueEvent,
            eventWithin(allowed),
            sql`${events.createdAt} <= ${until}::timestamptz`,
            after && sql`(${events.createdAt}, ${events.id}) > (${after.at}::timestamptz, ${after.id})`,
          ),
        )
        .orderBy(asc(events.createdAt), asc(events.id))
        .limit(EVENT_BATCH)
        .for("update", { of: events, skipLocked: true });
      // Every claimed change, watched by a trigger or not, has the open waits on its table checked again (`source-waits.ts`).
      await sourcesClaimed(
        tx,
        workspaceId,
        due.map((e) => e.tableId),
      );
      // Read after its events: a trigger made before one of them is seen. An event is its workspace's: the
      // triggers of that workspace's agents watch it, whoever made them.
      const rows = await tx
        .select({ trigger: triggers })
        .from(triggers)
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(and(eq(agents.workspaceId, workspaceId), eq(triggers.kind, "primitive"), eq(triggers.enabled, true), standing(tx)));
      watching = rows.map((r) => r.trigger);
      const none = due.filter((e) => !watching.some((t) => watches(t, e) || lists(t, e)));
      if (none.length > 0)
        await tx
          .update(events)
          .set({ processedAt: now })
          .where(
            inArray(
              events.id,
              none.map((e) => e.id),
            ),
          );
      watched = due.filter((e) => !none.includes(e)).map((e) => e.id);
      const last = due.at(-1);
      if (last && due.length === EVENT_BATCH) more = { ...backlog, after: last };
      return [];
    });
    for (const id of watched) await this.unit(claims, (tx) => this.claimEvent(tx, id, now, allowed, watching));
    if (!more || claims.failed > failed) return;
    const next = more;
    await this.unit(claims, async (tx) => {
      // Still due, not only unprocessed: one whose root was paused meanwhile holds up nothing.
      const [left] = await tx
        .select({ id: events.id })
        .from(events)
        .leftJoin(roots, eq(roots.id, events.rootId))
        .where(and(oneOf(events.id, watched), dueEvent))
        .limit(1);
      if (!left) claims.backlogs.add(next);
      return [];
    });
  }

  /**
   * An event, still due and held by no other scheduler: its matching triggers (of `watching`, read
   * once per batch) locked together, in the order's one pass (`lockTriggers`), a fire recorded and
   * decided for each, once (`event_fires`' unique key), and the event marked processed, deferred fires included.
   */
  private async claimEvent(tx: Tx, id: string, now: Date, allowed: Allowed, watching: TriggerRow[]): Promise<string[]> {
    const [due] = await tx
      .select({ event: events })
      .from(events)
      .leftJoin(roots, eq(roots.id, events.rootId))
      .where(and(eq(events.id, id), dueEvent, eventWithin(allowed)))
      .for("update", { of: events, skipLocked: true });
    if (!due) return [];
    const { event } = due;
    const row = {};
    // Its conditions are read below, as saved once the trigger is locked: this batch's copy may hold an old one (a choice renamed since).
    const matching = watching.filter((t) => watches(t, event));
    // Take next triggers of its table: the change goes on their lists, whatever its root (no Job is made here).
    const listing = watching.filter((t) => lists(t, event));
    const started: string[] = [];
    if (matching.length > 0 || listing.length > 0) {
      // Its root's state is read once, here: every Job its triggers call for is made, even past
      // the checkpoint, and the pause holds from the next event. A listed change gets its root too, so the Jobs
      // lists take for it share one chain with each other and with those it started.
      const root = await this.lockRoot(tx, event);
      if (root === null) return [];
      const firing = root && root.state !== "stopped" ? matching : [];
      const all = [...firing, ...listing];
      if (all.length > 0) {
        // Their agents first, shared together by id (`lockAgents`), then the triggers: those deleted since they
        // were read are gone from the lock, and get no fire.
        await lockAgents(
          tx,
          oneOf(
            agents.id,
            all.map((t) => t.agentId),
          ),
          "share",
        );
        const locked = (
          await lockTriggers(
            tx,
            oneOf(
              triggers.id,
              all.map((t) => t.id),
            ),
            "no key update",
          )
        ).map(({ id }) => all.find((t) => t.id === id)!);
        for (const trigger of locked) {
          const triggerId = trigger.id;
          if (listing.includes(trigger)) {
            // A list reads its rows as they are at its pick (`takeOn`): the change itself starts nothing.
            continue;
          }
          // Its conditions as saved now that it is locked: one saved since this batch read the triggers decides.
          const [current] = await tx.select().from(triggers).where(eq(triggers.id, triggerId));
          if (!current || !(await meetsConditions(tx, current, event, row))) continue;
          const [fire] = await tx
            .insert(eventFires)
            .values({ id: newId("fire"), ownerId: trigger.ownerId, triggerId, eventId: event.id, status: "deferred", createdAt: event.createdAt })
            .onConflictDoNothing()
            .returning({ id: eventFires.id });
          if (!fire) continue;
          const runId = await this.tryFire(tx, triggerId, event, { id: fire.id, isNew: true }, now, root);
          if (runId) started.push(runId);
        }
      }
    }
    await tx.update(events).set({ processedAt: now }).where(eq(events.id, event.id));
    return started;
  }

  /** Whether the trigger's fire for an earlier change of the event's row is still deferred. */
  private async rowWaits(tx: Tx, triggerId: string, event: EventRow): Promise<boolean> {
    const [earlier] = await tx
      .select({ id: eventFires.id })
      .from(eventFires)
      .innerJoin(events, eq(events.id, eventFires.eventId))
      .where(
        and(
          eq(eventFires.triggerId, triggerId),
          deferredEventFire,
          eq(events.tableId, event.tableId),
          eq(events.rowId, event.rowId),
          sql`(${events.createdAt}, ${events.id}) < (select created_at, id from ${events} where id = ${event.id})`,
        ),
      )
      .limit(1);
    return !!earlier;
  }

  /**
   * The event's root cause, locked until its claim commits, so that two schedulers count its Jobs
   * one after the other: the root of the Job that wrote it, or, for a person's or a workflow's
   * write, a new root of its own (kept on the event, for its deferred fires). Null when another
   * scheduler holds it or it is paused: the event waits for a later tick.
   */
  private async lockRoot(tx: Tx, event: EventRow): Promise<{ id: string; state: string } | null> {
    let rootId = event.rootId;
    if (!rootId && event.actor.type !== "user") {
      const [writer] = await tx.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, event.actor.runId));
      rootId = writer?.rootId ?? null;
    }
    if (!rootId) {
      rootId = await newRoot(tx, event.ownerId, event.workspaceId, "event", null);
      await tx.update(events).set({ rootId }).where(eq(events.id, event.id));
      event.rootId = rootId;
    }
    const root = await lockRoot(tx, rootId, { skipLocked: true });
    return root && root.state !== "paused" ? { id: root.id, state: root.state } : null;
  }

  /** Whether every automation of a trigger's workspace is on hold (`automationsHeld`). */
  private async automationsHeldOf(tx: Tx, triggerId: string): Promise<boolean> {
    const [held] = await tx
      .select({ id: triggers.id })
      .from(triggers)
      .where(and(eq(triggers.id, triggerId), automationsHeld));
    return !!held;
  }

  /** A trigger with items waiting, locked with its agent's claim, and how many it may start now; none if another tick holds either. */
  private async lockWaiting(tx: Tx, triggerId: string, now: Date): Promise<{ trigger: TriggerRow; room: number } | undefined> {
    if (!(await claimAgentOf(tx, triggerId))) return undefined;
    const [trigger] = await tx.select().from(triggers).where(eq(triggers.id, triggerId)).for("no key update", { skipLocked: true });
    return trigger && { trigger, room: await this.room(tx, trigger, now) };
  }

  /** How many Jobs a primitive or poll trigger may start now: what its rate cap leaves of the last hour, and one at a time, none while one is going. */
  private async room(tx: Tx, trigger: TriggerRow, now: Date): Promise<number> {
    // On hold: what arrives waits for its release, whatever the budgets, and names none (cleared as it was held). Off, it is refused as any off trigger's.
    if (trigger.heldAt && trigger.enabled) return 0;
    // Its owner, still here, may no longer open it or its agent: what arrives waits for access back, and they are told.
    const lost = trigger.enabled ? await accessHeld(tx, trigger) : null;
    if (lost) {
      await markWaiting(tx, trigger, undefined);
      await waitForAccess(tx, trigger, lost, now);
      spanEvent("scheduler.accessHeld", { "dispand.trigger.id": trigger.id });
      return 0;
    }
    await accessBack(tx, trigger, now);
    // So with every automation of its workspace, which may be held after a budget named it: no longer.
    if (trigger.enabled && (await this.automationsHeldOf(tx, trigger.id))) {
      await markWaiting(tx, trigger, undefined);
      return 0;
    }
    // A budget holds its new Jobs: its items and changes wait, as past the rate cap, and name it.
    const hold = await triggerHold(tx, trigger, now);
    // Held and off, it names none either: turned on again before a tick refuses them, no tick would clear it.
    await markWaiting(tx, trigger, trigger.heldAt ? undefined : hold?.by[0]);
    if (hold) return 0;
    return hourRoom(tx, trigger, now);
  }

  /** One event's fire for one trigger, in its own span and savepoint; a failure leaves it deferred, for the next tick. */
  private async tryFire(
    tx: Tx,
    triggerId: string,
    event: EventRow,
    fire: { id: string; isNew?: boolean },
    now: Date,
    root: { id: string; state: string },
  ): Promise<string | null> {
    try {
      return await fired(event.tableId === JOB ? "job" : "event", event.createdAt, now, () =>
        tx.transaction((sp) => this.fireEvent(sp, triggerId, event, fire, now, root)),
      );
    } catch (err) {
      logError("scheduler.fireEvent failed", err);
      return null;
    }
  }

  /**
   * Decides a fire, its trigger locked by the claim (`FOR NO KEY UPDATE`: it waits for itself, not
   * for the key-share lock an `event_fires` insert takes on its trigger) so that no other scheduler
   * checks its limits meanwhile, and read as it is now: no Job when it no longer watches this change, when
   * the write was by a Job of its own agent, or when
   * the agent may no longer read the event's table; deferred when it has no room, or, a new fire (`isNew`), while one for an
   * earlier change of its row is; none either once its root cause was declined at a
   * checkpoint (`stopped`); otherwise a Job of that root, one deeper than the Job that wrote the
   * row (with no limit of depth: the root's checkpoints catch a loop).
   */
  private async fireEvent(
    tx: Tx,
    triggerId: string,
    event: EventRow,
    fire: { id: string; isNew?: boolean },
    now: Date,
    root: { id: string; state: string },
  ): Promise<Fired> {
    // The trigger once read: a firing it ends for good is audited on it.
    const read: { trigger?: TriggerRow } = {};
    const record = async (status: EventFireStatus, set: { runId?: string; message?: string } = {}): Promise<Fired> => {
      await tx
        .update(eventFires)
        .set({ status, ...set, ...(status === "started" ? { startedAt: now } : {}) })
        .where(eq(eventFires.id, fire.id));
      if (read.trigger && (status === "refused" || status === "skipped-same-agent" || status === "out-of-scope"))
        await skipped(tx, read.trigger, "event", status, { eventId: event.id });
      return { runId: set.runId ?? null, result: status };
    };
    if (root.state === "stopped") return record("stopped", { message: ROOT_STOPPED });
    const [trigger] = await tx.select().from(triggers).where(eq(triggers.id, triggerId));
    read.trigger = trigger;
    if (!trigger?.enabled || !watches(trigger, event) || !(await stands(tx, trigger))) return record("refused", { message: stored("engine.fire.notWatching") });
    const writerId = event.actor.type === "user" ? null : event.actor.runId;
    const writer = writerId
      ? (await tx.select({ id: runs.id, agentId: runs.agentId, source: runs.source, cause: runs.cause }).from(runs).where(eq(runs.id, writerId)))[0]
      : null;
    if (writer?.source === "agent" && writer.agentId === trigger.agentId) return record("skipped-same-agent");
    let managersOnly = false;
    if (event.tableId !== JOB) {
      // Another Job's event (`job`, written by that Job) holds ids and a status only: any agent may be started by it.
      const [agent] = await tx
        .select({ workspaceId: agents.workspaceId, bundles: agents.bundles, dataTables: tableScope, table: tableMark })
        .from(agents)
        .leftJoin(tables, eq(tables.id, event.tableId))
        .where(eq(agents.id, trigger.agentId));
      const table = markOf(event.tableId, agent?.table);
      // The Job will work for the trigger's owner: a table only managers open is there for it while they manage the workspace.
      const worksFor = { type: "agent" as const, agentId: trigger.agentId, personId: trigger.ownerId, workspaceId: agent?.workspaceId ?? "" };
      managersOnly = table.managersOnly;
      if (!agent?.bundles.includes("data") || !tableInScope(agent.dataTables, table) || !(await mayOpenTable(tx, worksFor, table))) {
        return record("out-of-scope", { message: stored("engine.fail.scope.tableNow") });
      }
    }
    // An earlier change of its row goes first: the next tick tries both, oldest first. Not asked of a fire tried
    // again, which one held by a paused root would keep waiting, taking its trigger's room each tick.
    if ((await this.room(tx, trigger, now)) === 0 || (fire.isNew && (await this.rowWaits(tx, triggerId, event)))) return { runId: null, result: "deferred" };
    // A Job's write makes the next link of its chain; a person's or a workflow's starts one.
    const parent = writer?.source === "agent" ? writer : null;
    const cause: JobCause = parent
      ? {
          kind: "event",
          eventId: event.id,
          jobId: parent.id,
          rootJobId: (parent.cause?.kind === "event" ? parent.cause.rootJobId : undefined) ?? parent.id,
          depth: (parent.cause?.depth ?? 0) + 1,
        }
      : { kind: "event", eventId: event.id, depth: 0 };
    const outputs = event.tableId === JOB ? jobOutputs(event, await agentNameOf(tx, event.after.agentId)) : eventOutputs(event);
    try {
      const runId = await tx.transaction(async (sp) => {
        const id = await this.engine.createJob(sp, {
          ownerId: trigger.ownerId,
          agentId: trigger.agentId,
          triggerId: trigger.id,
          cause,
          firing: { type: "event", eventId: event.id, outputs },
          rootId: root.id,
          ...(writerId ? { startedBy: writerId } : {}),
          // Its definition holds the row (`eventOutputs`): marked as it is made.
          ...(managersOnly ? { carry: (t: Tx, runId: string) => markManagersOnly(t, runId, { tableId: event.tableId }) } : {}),
        });
        return id;
      });
      return record("started", { runId });
    } catch (err) {
      if (!(err instanceof EngineError)) throw err;
      return record(err.code === "STOPPED" ? "stopped" : "refused", { message: stored(err.data.key, err.data.values) });
    }
  }

  /** Records the trigger's fire for `at` (once) and creates its Job, unless one is going (one at a time) or the engine refuses it. */
  private async fireTrigger(tx: Tx, trigger: typeof triggers.$inferSelect, at: Date): Promise<Fired> {
    const id = newId("fire");
    const [fire] = await tx
      .insert(triggerFires)
      .values({ id, ownerId: trigger.ownerId, triggerId: trigger.id, scheduledFor: at, status: "started" })
      .onConflictDoNothing()
      .returning({ id: triggerFires.id });
    // Already fired for this time (another process, or before a restart).
    if (!fire) return { runId: null, result: "already" };
    const record = (status: ScheduleFireStatus, set: { runId?: string; message?: string }) =>
      tx
        .update(triggerFires)
        .set({ status, ...set })
        .where(eq(triggerFires.id, id));
    if (trigger.concurrency === "one-at-a-time") {
      const [active] = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.triggerId, trigger.id), inArray(runs.status, ["running", "waiting"]), notTrial))
        .limit(1);
      if (active) {
        await record("skipped-overlap", {});
        await skipped(tx, trigger, "schedule", "skipped-overlap");
        return { runId: null, result: "skipped-overlap" };
      }
    }
    const scheduledFor = at.toISOString();
    try {
      // In its own savepoint: a refusal leaves nothing of the Job behind, and the fire is kept.
      const runId = await tx.transaction((sp) =>
        this.engine.createJob(sp, {
          ownerId: trigger.ownerId,
          agentId: trigger.agentId,
          triggerId: trigger.id,
          cause: { kind: "schedule", scheduledFor, depth: 0 },
          firing: { type: "schedule", scheduledFor },
        }),
      );
      await record("started", { runId });
      return { runId, result: "started" };
    } catch (err) {
      if (!(err instanceof EngineError)) throw err;
      await record("refused", { message: stored(err.data.key, err.data.values) });
      await skipped(tx, trigger, "schedule", "refused");
      return { runId: null, result: "refused" };
    }
  }

  /** Records the fire for `at` (once) and creates its run unless one is going or the workflow can't run. */
  private async fire(tx: Tx, workflowId: string, ownerId: string | null, at: Date): Promise<Fired> {
    const id = newId("fire");
    const [fire] = await tx
      .insert(scheduleFires)
      .values({ id, ownerId, workflowId, scheduledFor: at, status: "started" })
      .onConflictDoNothing()
      .returning({ id: scheduleFires.id });
    // Already fired for this time (another process, or before a restart).
    if (!fire) return { runId: null, result: "already" };
    const record = (status: ScheduleFireStatus, set: { runId?: string; message?: string }) =>
      tx
        .update(scheduleFires)
        .set({ status, ...set })
        .where(eq(scheduleFires.id, id));
    const [active] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.workflowId, workflowId), inArray(runs.status, ["running", "waiting"])))
      .limit(1);
    if (active) {
      await record("skipped-overlap", {});
      return { runId: null, result: "skipped-overlap" };
    }
    const [current] = await tx
      .select({
        ...{ def: workflowVersions.def, workspaceId: workflows.workspaceId, access: workflows.access, ownerId: workflows.ownerId },
        // A Private workflow whose owner left starts nothing until they are back, as a private trigger fires nothing (`standing`).
        stands: sql<boolean>`not ${ownersAloneAt(workflows.access)} or ${hasRole(tx, workflows.ownerId, workflows.workspaceId)}`,
      })
      .from(workflows)
      .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
      .where(and(eq(workflows.id, workflowId), isNull(workflows.archivedAt)));
    // Kept for every member to read (`workflows.get`).
    const refusal = !current
      ? say("workflows.notFound")
      : current.stands
        ? await runRefusal(tx, current.workspaceId, current.def, privateTo(current))
        : say("workflows.ownerLeft");
    if (refusal) {
      await record("refused", { message: stored(refusal.key, refusal.values) });
      return { runId: null, result: "refused" };
    }
    const runId = await this.engine.createRun(tx, workflowId, { type: "schedule", scheduledFor: at.toISOString() });
    await record("started", { runId });
    return { runId, result: "started" };
  }
}
