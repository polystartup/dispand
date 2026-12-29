import { restricted } from "../access/check.ts";
import { and, count, countDistinct, eq, inArray, isNotNull, max, min, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, eventFires, type ItemHolder, pollItems, runs, stepRuns, triggers, waits } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { stored } from "../messages/index.ts";
import { byOf, type HeldBy, heldByMark, lastPaused } from "./audit.ts";
import { heldBy } from "./holds.ts";
import { budgetOf } from "./items.ts";
import { hasRole } from "../workspace/authorize.ts";
import { recordedNameSql } from "../triggers/access.ts";
import { takesItems } from "../triggers/model.ts";
import { lockedZone } from "./periods.ts";
import { type Applying, noRoom, periodState, type Subject } from "./scopes.ts";

// What a reached budget holds, as counts that name nothing: the budget's item, a chat's top-up, the
// agent and trigger callouts and a deletion's proposal line read them.

/** What a waiting poll item or table change says while budget `by` holds it (`markWaiting`): whose budget, as its trigger's page reads it. */
export const waitingAt = (by: ItemHolder) => stored(`spending.waitingAt.${by.scope}`);
/** What one says once a person dropped it from what a budget holds: it starts no Job. */
export const STOPPED_AT_BUDGET = stored("spending.stoppedAtBudget");

export type Waiting = {
  /** Jobs held at a budget: a trigger's, a button's or a person's start. */
  jobs: number;
  /** Chats whose reply waits. */
  chats: number;
  /** Jobs a consult started, held: their askers wait too. */
  consults: number;
  workflowRuns: number;
  /** A poll trigger's items, and another trigger's table changes, that wait to start a Job. */
  pollItems: number;
  tableChanges: number;
};

type By = Exclude<HeldBy, { scope: "job" }>;

/**
 * A trigger's waiting items (a poll's) or changes (any other's) name the budget that holds them now,
 * the first in lock order (`holder`), and say so, a retried one too; none once no budget holds the
 * trigger. Under the trigger's lock (`Scheduler.room`), never waiting for one (`SKIP LOCKED`): only
 * a checkpoint's decline or a drop holds a waiting row meanwhile, and either ends it; one they let
 * go is marked at the trigger's next `room`. The counts and lists of what a budget holds, and its
 * drop, read the holder each names (`itemHeldBy`).
 */
export async function markWaiting(tx: Tx, trigger: { id: string; kind: string }, holder: Applying | undefined): Promise<void> {
  const table = takesItems(trigger.kind) ? pollItems : eventFires;
  const by = holder && byOf(holder);
  const flips = and(
    eq(table.triggerId, trigger.id),
    eq(table.status, "deferred"),
    by ? sql`${table.heldBy} is distinct from ${JSON.stringify(by)}::jsonb` : isNotNull(table.heldBy),
  );
  await tx
    .update(table)
    .set(by ? { heldBy: by, message: waitingAt(by) } : { heldBy: null, message: null })
    .where(inArray(table.id, tx.select({ id: table.id }).from(table).where(flips).for("no key update", { skipLocked: true })));
}

/** The waiting items budget `by` holds, by the holder each names: its subject, whatever its period, as a step's mark is read (`heldByMark`); any budget's without `by`. */
function itemHeldBy(table: typeof pollItems | typeof eventFires, by?: By) {
  const held = !by
    ? isNotNull(table.heldBy)
    : by.scope === "workspace"
      ? sql`${table.heldBy}->>'scope' = 'workspace'`
      : sql`${table.heldBy}->>'scope' = ${by.scope} and ${table.heldBy}->>'id' = ${by.id ?? ""}`;
  return and(eq(table.status, "deferred"), held);
}

/** What a person is told of waiting work: the runs they may read, and the triggers they may open (`openTrigger`), whose items alone they are told of. */
export type WaitsReader = { readable: SQL | undefined; open: SQL };

/** The triggers of the workspace, those `open` when given: where its waiting items are. */
const triggersIn = (db: Db | Tx, workspaceId: string, open?: SQL) =>
  db
    .select({ id: triggers.id })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(eq(agents.workspaceId, workspaceId), open));

/** Budget `by`'s subject, as the limits name it. */
const subjectOf = (by: By): Subject =>
  by.scope === "workspace"
    ? { scope: "workspace" }
    : by.scope === "agent"
      ? { scope: "agent", agentId: by.id! }
      : { scope: "trigger", triggerId: by.id!, name: null };

/** Whether two budgets are the same subject's, whatever their periods (a confirmation names none). */
const sameSubject = (a: By, b: By) => a.scope === b.scope && (a.scope === "workspace" || a.id === b.id);

/**
 * What a reached budget of the workspace holds now: `by` (the workspace's, an agent's or a
 * trigger's, as the steps' marks and the items name it), else every budget's; to a person (`reader`), among what they
 * may read: nothing of what waits on someone else's private trigger.
 */
export async function waitingCounts(db: Db | Tx, workspaceId: string, by?: By, reader?: WaitsReader): Promise<Waiting> {
  const held = await db
    .select({
      runId: runs.id,
      source: runs.source,
      consult: sql<boolean>`${runs.cause}->>'kind' = 'consult'`,
      chat: sql<boolean>`${chatStep}`,
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        inArray(runs.status, ACTIVE_RUN),
        by ? heldByMark(by) : sql`${stepRuns.pendingAction}->>'paused' = 'budget'`,
        reader?.readable,
      ),
    );
  const of = (kind: (h: (typeof held)[number]) => boolean) => new Set(held.filter(kind).map((h) => h.runId)).size;
  const ofWorkspace = triggersIn(db, workspaceId, reader?.open);
  const waiting = (table: typeof pollItems | typeof eventFires) => and(inArray(table.triggerId, ofWorkspace), itemHeldBy(table, by));
  const [[items], [changes]] = await Promise.all([
    db
      .select({ n: countDistinct(pollItems.id) })
      .from(pollItems)
      .where(waiting(pollItems)),
    db
      .select({ n: countDistinct(eventFires.id) })
      .from(eventFires)
      .where(waiting(eventFires)),
  ]);
  return {
    jobs: of((h) => h.source === "agent" && !h.consult && !h.chat),
    chats: of((h) => h.chat),
    consults: of((h) => h.consult && !h.chat),
    workflowRuns: of((h) => h.source === "workflow" && !h.chat),
    pollItems: items?.n ?? 0,
    tableChanges: changes?.n ?? 0,
  };
}

/** A group of paused Jobs a reader may see: how many, and since when the first of them paused (none known for a workflow run, which writes no `job.paused`). */
export type JobGroup = {
  count: number;
  since: Date | null;
  /** The ones the reader may stop (`stoppable`): what "Stop these Jobs" names. */
  runIds: string[];
};

/** At most this many ids a group names, as an action takes (`spending.stopJobs`, `spending.dropItems`). */
export const MAX_IDS = 10_000;

/** What a reached budget holds, as a reader may see it, in groups; the rest only as a count (`otherJobs`). */
export type WhatWaits = {
  /** People's paused chats and the Jobs they started (a button, a message). */
  started: JobGroup | null;
  /** Paused Jobs, by the trigger they were made from: a deleted one's under the name they kept. */
  triggers: ({ triggerId: string; name: string; deleted: boolean } & JobGroup)[];
  workflowRuns: JobGroup | null;
  consults: JobGroup | null;
  /** Waiting poll items and table changes, by trigger, with when the first and the last were seen. */
  items: {
    triggerId: string;
    name: string;
    pollItems: number;
    tableChanges: number;
    firstSeen: Date;
    lastSeen: Date;
    /** To a person who manages the workspace, the ones "Drop these items" names; to anyone else, none. */
    pollItemIds: string[];
    tableChangeIds: string[];
  }[];
  /** Of the automations hold only (`automationsWait`): the schedules that missed a time, with the latest, for which each starts. */
  schedules?: { id: string; name: string; since: Date }[];
  /**
   * The Jobs the reader may not see: another person's conversations and what those consulted, counted for a manager
   * alone (nobody else is told that a private conversation is there), but a private agent's, of which they are told nothing.
   */
  otherJobs: number;
};

/** A step of a chat, as `Engine` tells one: started from a chat, or held before its start at the chat its Job's trigger names. */
const chatStep = sql`(coalesce((${stepRuns.start}->>'interactive')::boolean, false) or (${runs.def}->'trigger'->'field'->>'type' = 'chat' and ${runs.def}->'trigger'->'field'->>'id' = ${stepRuns.nodeId}))`;

/**
 * Whether `reader` may stop this paused run, of those they read (`readableRun`): their own, or, when they manage the
 * workspace, any but another person's conversation, what it consulted, or workflow run while they may open the workspace
 * (`present`). Being readable, as a shared conversation is, never makes a run theirs to stop.
 */
const mayStop = (
  reader: { id: string; manages: boolean },
  r: { ownerId: string | null; conversationId: string | null; source: string; chat: boolean; present: boolean },
) => r.ownerId === reader.id || (reader.manages && !r.conversationId && !r.chat && (r.source !== "workflow" || !r.present));

/** Whether a run's person may open its workspace now: false for one who left, was archived or was deleted. */
export const personPresent = (db: Db | Tx) => sql<boolean>`${hasRole(db, runs.ownerId, runs.workspaceId)}`;

/**
 * Whether `reader` may stop run `runId` (`mayStop`), read at use, whatever holds it: a Job's page asks this, and `runs.stop`
 * before it stops one. `manages`: the reader is a person who manages the run's workspace. False for a run that isn't there.
 */
export async function mayStopRun(db: Db | Tx, reader: { id: string; manages: boolean }, runId: string): Promise<boolean> {
  const [r] = await db
    .select({
      ownerId: runs.ownerId,
      conversationId: runs.conversationId,
      source: runs.source,
      chat: sql<boolean>`coalesce(bool_or(${chatStep}), false)`,
      present: personPresent(db),
    })
    .from(runs)
    .leftJoin(stepRuns, eq(stepRuns.runId, runs.id))
    .where(eq(runs.id, runId))
    .groupBy(runs.id);
  return !!r && mayStop(reader, r);
}

/**
 * Whether `reader` may end a run's wait or move its deadline (`runs.goOn`, `runs.changeDeadline`): `mayStopRun`, narrowed to its
 * subscriber when the waiting step runs on a personal subscription (`placement.actorId`). `waitId`: that wait; else any open one of the run.
 */
export async function mayContinueWait(db: Db | Tx, reader: { id: string; manages: boolean }, runId: string, waitId?: string): Promise<boolean> {
  if (!(await mayStopRun(db, reader, runId))) return false;
  const steps = await db
    .select({ placement: stepRuns.placement })
    .from(waits)
    .innerJoin(stepRuns, eq(stepRuns.id, waits.stepRunId))
    .where(and(eq(waits.runId, runId), waitId ? eq(waits.id, waitId) : eq(waits.state, "waiting")));
  return steps.every(({ placement }) => placement?.kind !== "personal" || placement.actorId === reader.id);
}

/**
 * Of `runIds`, those budget `by` holds that `reader` may stop (`mayStop`). Read by the steps' marks, before the runs are locked, and again under their locks
 * (`Engine.stopRuns`), with `stillHeld`.
 */
export async function stoppable(
  tx: Tx,
  workspaceId: string,
  by: By,
  reader: { id: string; readable: SQL | undefined; manages: boolean },
  runIds: string[],
): Promise<string[]> {
  const rows = await tx
    .select({
      id: runs.id,
      ownerId: runs.ownerId,
      conversationId: runs.conversationId,
      source: runs.source,
      chat: sql<boolean>`bool_or(${chatStep})`,
      present: personPresent(tx),
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(inArray(runs.id, runIds), eq(runs.workspaceId, workspaceId), inArray(runs.status, ACTIVE_RUN), reader.readable))
    .groupBy(runs.id)
    // Held by this budget, as told: a step of the run bears its mark.
    .having(sql`bool_or(${heldByMark(by)})`);
  return rows.filter((r) => mayStop(reader, r)).map((r) => r.id);
}

/**
 * Of `runIds`, those budget `by` still holds now, read at use as the engine reads a hold (`heldBy`),
 * at a step its mark names it at: a raise or a top-up committed since the listing stops nothing,
 * before the engine's sweep marks it. Another budget spent meanwhile doesn't keep `by` from what it
 * still holds: the mark says where work is listed, the live hold whether it is held. Under the runs'
 * locks, without the budget time zone's, which the stop's own step and slot locks may not follow
 * (`reservations.ts`): a time-zone change meanwhile reads as no hold, and stops nothing.
 */
export async function stillHeld(tx: Tx, by: By, runIds: string[], now: Date): Promise<string[]> {
  if (runIds.length === 0) return [];
  const marked = await tx
    .select({ id: stepRuns.id, runId: stepRuns.runId })
    .from(stepRuns)
    .where(and(inArray(stepRuns.runId, runIds), heldByMark(by)));
  const still = new Set<string>();
  for (const step of marked) {
    if (still.has(step.runId)) continue;
    const held = await heldBy(tx, step.id, now);
    if (held?.hold === "budget" && held.by.some((b) => sameSubject(byOf(b), by))) still.add(step.runId);
  }
  return runIds.filter((id) => still.has(id));
}

/**
 * Drops these waiting items, the ones of the workspace that name budget `by`, while it still holds them now (its period spent, read under its row's lock): they close as stopped
 * (`STOPPED_AT_BUDGET`) and start no Job. Another budget spent meanwhile doesn't keep `by` from what
 * it still holds, as a stop's (`stillHeld`). Returns how many it dropped.
 */
export async function dropWaiting(
  tx: Tx,
  workspaceId: string,
  by: By,
  ids: { pollItemIds: string[]; tableChangeIds: string[] },
  now: () => Date,
): Promise<number> {
  // `by` read at use: its period's row under its lock, after the budget time zone's (shared, as a top-up takes it), so a
  // top-up or a raise committed since the listing drops nothing, and one committed after waits for this drop.
  const zone = await lockedZone(tx, workspaceId);
  const subject = subjectOf(by);
  // Read in the period going on once locked: a drop that waited on the locks past a reset reads the new one's.
  let at = now();
  for (;;) {
    const budget = await budgetOf(tx, workspaceId, subject, at);
    if (!budget) return 0;
    const state = await periodState(tx, workspaceId, { ...subject, budget }, { zone, now: at, lock: true });
    const later = now();
    if (later < state.end) {
      if (!noRoom(state, 0)) return 0;
      break;
    }
    at = later;
  }
  const ofWorkspace = triggersIn(tx, workspaceId);
  const stop = { status: "stopped" as const, message: STOPPED_AT_BUDGET };
  // Only items no other transaction holds: one the scheduler re-marks or starts in its tick (`Scheduler.room`) is
  // skipped, never waited on under the zone's lock and a spending row's.
  const items = ids.pollItemIds.length
    ? await tx
        .update(pollItems)
        .set(stop)
        .where(
          inArray(
            pollItems.id,
            tx
              .select({ id: pollItems.id })
              .from(pollItems)
              .where(and(inArray(pollItems.id, ids.pollItemIds), inArray(pollItems.triggerId, ofWorkspace), itemHeldBy(pollItems, by)))
              .for("update", { skipLocked: true }),
          ),
        )
        .returning({ id: pollItems.id })
    : [];
  const changes = ids.tableChangeIds.length
    ? await tx
        .update(eventFires)
        .set(stop)
        .where(
          inArray(
            eventFires.id,
            tx
              .select({ id: eventFires.id })
              .from(eventFires)
              .where(and(inArray(eventFires.id, ids.tableChangeIds), inArray(eventFires.triggerId, ofWorkspace), itemHeldBy(eventFires, by)))
              .for("update", { skipLocked: true }),
          ),
        )
        .returning({ id: eventFires.id })
    : [];
  return items.length + changes.length;
}

/**
 * What budget `by` holds now, in groups, for `reader`: each of its paused runs once, in the group of
 * what started it, a chat (`Engine` tells one by its step, before its start too) before any other,
 * and a Job that kept no trigger (made before Jobs kept theirs) with the started ones; and its
 * waiting items by trigger. Runs the reader may not see are only counted, to a manager alone. Read from the same marks
 * and waiting items as `waitingCounts`, so a manager's groups and `otherJobs` add up to it.
 */
export async function whatWaits(db: Db | Tx, workspaceId: string, by: By, reader: WaitsReader & { id: string; manages: boolean }): Promise<WhatWaits> {
  const group = sql<string>`case
    when not coalesce(${reader.readable ?? sql`true`}, false) then 'other'
    when bool_or(${chatStep}) or ${runs.cause}->>'kind' in ('user', 'stem') then 'started'
    when ${runs.source} = 'workflow' then 'workflow'
    when ${runs.cause}->>'kind' = 'consult' then 'consult'
    when ${runs.jobTriggerId} is not null then 'trigger'
    else 'started' end`;
  const heldHere = and(eq(runs.workspaceId, workspaceId), inArray(runs.status, ACTIVE_RUN), heldByMark(by));
  // When each held Job last paused, from its `job.paused`: only the visible ones' are told. Read before who sees which: sharing may stop meanwhile.
  const paused = await lastPaused(db, workspaceId, db.select({ id: runs.id }).from(stepRuns).innerJoin(runs, eq(runs.id, stepRuns.runId)).where(heldHere));
  const held = await db
    .select({
      runId: runs.id,
      group,
      triggerId: runs.jobTriggerId,
      triggerName: runs.jobTriggerName,
      live: sql<string | null>`case when ${triggers.id} is not null then ${recordedNameSql} end`,
      ownerId: runs.ownerId,
      conversationId: runs.conversationId,
      source: runs.source,
      chat: sql<boolean>`bool_or(${chatStep})`,
      present: personPresent(db),
      ofPrivateAgent: sql<boolean>`exists (select 1 from ${agents} where ${agents.id} = ${runs.agentId} and ${restricted("agent")})`,
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .leftJoin(triggers, eq(triggers.id, runs.jobTriggerId))
    .where(heldHere)
    .groupBy(runs.id, triggers.id);
  const groupOf = (rows: typeof held): JobGroup | null => {
    if (rows.length === 0) return null;
    const times = rows.flatMap((r) => (paused.get(r.runId) ? [paused.get(r.runId)!.getTime()] : []));
    const runIds = rows
      .filter((r) => mayStop(reader, r))
      .map((r) => r.runId)
      .sort();
    return { count: rows.length, since: times.length ? new Date(Math.min(...times)) : null, runIds: runIds.slice(0, MAX_IDS) };
  };
  const byTrigger = new Map<string, typeof held>();
  for (const h of held) {
    if (h.group !== "trigger" || !h.triggerId) continue;
    const group = byTrigger.get(h.triggerId);
    if (group) group.push(h);
    else byTrigger.set(h.triggerId, [h]);
  }

  // Waiting items, by trigger.
  const ofWorkspace = triggersIn(db, workspaceId, reader.open);
  const waiting = (table: typeof pollItems | typeof eventFires) => and(inArray(table.triggerId, ofWorkspace), itemHeldBy(table, by));
  const seen = (table: typeof pollItems | typeof eventFires, at: typeof pollItems.firstSeen | typeof eventFires.createdAt) =>
    db
      .select({
        triggerId: table.triggerId,
        name: recordedNameSql,
        n: count(),
        first: min(at),
        last: max(at),
        // Only a manager drops items: no ids are gathered for anyone else, and at most an action's worth leave the database.
        ids: reader.manages ? sql<string[]>`(array_agg(${table.id} order by ${at}))[1:${sql.raw(String(MAX_IDS))}]` : sql<string[]>`'{}'::text[]`,
      })
      .from(table)
      .innerJoin(triggers, eq(triggers.id, table.triggerId))
      .where(waiting(table))
      .groupBy(table.triggerId, triggers.id);
  const [polled, changed] = await Promise.all([seen(pollItems, pollItems.firstSeen), seen(eventFires, eventFires.createdAt)]);
  const items = new Map<string, WhatWaits["items"][number]>();
  for (const [rows, kind] of [
    [polled, "pollItems"],
    [changed, "tableChanges"],
  ] as const)
    for (const r of rows) {
      const at = items.get(r.triggerId) ?? {
        triggerId: r.triggerId,
        name: r.name,
        pollItems: 0,
        tableChanges: 0,
        firstSeen: r.first!,
        lastSeen: r.last!,
        pollItemIds: [],
        tableChangeIds: [],
      };
      at[kind] += r.n;
      at[kind === "pollItems" ? "pollItemIds" : "tableChangeIds"] = r.ids;
      if (r.first! < at.firstSeen) at.firstSeen = r.first!;
      if (r.last! > at.lastSeen) at.lastSeen = r.last!;
      items.set(r.triggerId, at);
    }

  return {
    started: groupOf(held.filter((h) => h.group === "started")),
    triggers: [...byTrigger.entries()]
      .map(([triggerId, rows]) => ({
        triggerId,
        name: rows[0]!.live ?? rows[0]!.triggerName ?? "",
        deleted: rows[0]!.live === null,
        ...groupOf(rows)!,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    workflowRuns: groupOf(held.filter((h) => h.group === "workflow")),
    consults: groupOf(held.filter((h) => h.group === "consult")),
    items: [...items.values()].sort((a, b) => a.firstSeen.getTime() - b.firstSeen.getTime()),
    otherJobs: reader.manages ? held.filter((h) => h.group === "other" && !h.ofPrivateAgent).length : 0,
  };
}
