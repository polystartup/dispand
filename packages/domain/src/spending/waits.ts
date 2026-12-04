import { and, count, countDistinct, eq, inArray, isNull, max, min, or, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, audit, eventFires, pollItems, runs, stepRuns, triggers } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { stored } from "../messages/index.ts";
import { type HeldBy, heldByMark } from "./audit.ts";

// What a reached budget holds, as counts that name nothing: the budget's item, a chat's top-up, the
// agent and trigger callouts and a deletion's proposal line read them.

/** What a waiting poll item or table change says while a budget holds its trigger (`Scheduler.room`). */
export const WAITING_FOR_BUDGET = stored("spending.waitingForBudget");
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

/**
 * What a reached budget of the workspace holds now: `by` (the workspace's, an agent's or a person's
 * Stem's, as the steps' marks name it), else every budget's.
 */
export async function waitingCounts(
  db: Db | Tx,
  workspaceId: string,
  by?: Exclude<HeldBy, { scope: "job" }>,
  reader?: { id: string; readable: SQL | undefined },
): Promise<Waiting> {
  const held = await db
    .select({
      runId: runs.id,
      source: runs.source,
      consult: sql<boolean>`${runs.cause}->>'kind' = 'consult'`,
      chat: sql<boolean>`coalesce((${stepRuns.start}->>'interactive')::boolean, false)`,
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        inArray(runs.status, ACTIVE_RUN),
        by ? heldByMark(by) : sql`${stepRuns.pendingAction}->>'paused' = 'budget'`,
        // Only the runs a person may read, when they read the counts: another person's workflow runs and chats are theirs alone.
        reader?.readable,
      ),
    );
  const of = (kind: (h: (typeof held)[number]) => boolean) => new Set(held.filter(kind).map((h) => h.runId)).size;
  const ofWorkspace = db
    .select({ id: triggers.id })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(
      and(
        eq(agents.workspaceId, workspaceId),
        // Only the triggers a person may see, when they read the counts: another person's Assistant's are theirs alone.
        reader ? or(isNull(agents.builtIn), eq(agents.ownerId, reader.id)) : undefined,
        // Only the triggers of the agent, the trigger, or the person's Stem's, whose budget it is.
        by?.scope === "agent"
          ? eq(agents.id, by.id!)
          : by?.scope === "trigger"
            ? eq(triggers.id, by.id!)
            : by?.scope === "stem"
              ? and(eq(agents.builtIn, "assistant"), eq(agents.ownerId, by.id!))
              : undefined,
      ),
    );
  const waiting = (table: typeof pollItems | typeof eventFires) =>
    and(inArray(table.triggerId, ofWorkspace), eq(table.status, "deferred"), eq(table.message, WAITING_FOR_BUDGET));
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

/** A group of paused Jobs a reader may see: how many, and since when the first of them paused (none known for a workflow run, or a Stem's, which write no `job.paused` with their Job). */
export type JobGroup = {
  count: number;
  since: Date | null;
  /** The ones the reader may stop (`stoppable`): what "Stop these Jobs" names. */
  runIds: string[];
};

/** At most this many ids a group names, as an action takes (`spending.stopJobs`, `spending.dropItems`). */
export const MAX_IDS = 10_000;

/** What a reached budget holds, as a reader may see it, in groups; the rest only as counts (`other`). */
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
  /** What the reader may not see: another person's workflow runs, chats and Assistant's work, and its items. */
  other: { jobs: number; items: number };
};

/** A step of a chat, as `Engine` tells one: started from a chat, or held before its start at the chat its Job's trigger names. */
const chatStep = sql`(coalesce((${stepRuns.start}->>'interactive')::boolean, false) or (${runs.def}->'trigger'->'field'->>'type' = 'chat' and ${runs.def}->'trigger'->'field'->>'id' = ${stepRuns.nodeId}))`;

/** The triggers whose waiting items budget `by` holds (`waitingCounts` reads the same). */
function triggersOf(db: Db | Tx, workspaceId: string, by: Exclude<HeldBy, { scope: "job" }>) {
  return db
    .select({ id: triggers.id })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(
      and(
        eq(agents.workspaceId, workspaceId),
        by.scope === "agent"
          ? eq(agents.id, by.id!)
          : by.scope === "trigger"
            ? eq(triggers.id, by.id!)
            : by.scope === "stem"
              ? and(eq(agents.builtIn, "assistant"), eq(agents.ownerId, by.id!))
              : undefined,
      ),
    );
}

/**
 * Of `runIds`, those budget `by` still holds now that `reader` may stop: runs they may read
 * (`readableRun`), their own, or, for a person who manages the workspace, any but another person's
 * chat (their Stem's and workflow runs aren't theirs to read). Called before the runs are locked, and again under their locks
 * (`Engine.stopRuns`), so it holds until the stop commits.
 */
export async function stoppable(
  tx: Tx,
  workspaceId: string,
  by: Exclude<HeldBy, { scope: "job" }>,
  reader: { id: string; readable: SQL | undefined; manages: boolean },
  runIds: string[],
): Promise<string[]> {
  const rows = await tx
    .select({ id: runs.id, ownerId: runs.ownerId, chat: sql<boolean>`bool_or(${chatStep})` })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(inArray(runs.id, runIds), eq(runs.workspaceId, workspaceId), inArray(runs.status, ACTIVE_RUN), reader.readable))
    .groupBy(runs.id)
    // Still held by this budget: a step of the run bears its mark.
    .having(sql`bool_or(${heldByMark(by)})`);
  return rows.filter((r) => r.ownerId === reader.id || (reader.manages && !r.chat)).map((r) => r.id);
}

/**
 * Drops these waiting items, the ones budget `by` still holds of triggers `readerId` may see: they
 * close as stopped (`STOPPED_AT_BUDGET`) and start no Job. Returns how many it dropped.
 */
export async function dropWaiting(
  tx: Tx,
  workspaceId: string,
  by: Exclude<HeldBy, { scope: "job" }>,
  readerId: string,
  ids: { pollItemIds: string[]; tableChangeIds: string[] },
): Promise<number> {
  const seen = tx
    .select({ id: triggers.id })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(inArray(triggers.id, triggersOf(tx, workspaceId, by)), or(isNull(agents.builtIn), eq(agents.ownerId, readerId))));
  const stop = { status: "stopped" as const, message: STOPPED_AT_BUDGET };
  const items = ids.pollItemIds.length
    ? await tx
        .update(pollItems)
        .set(stop)
        .where(
          and(
            inArray(pollItems.id, ids.pollItemIds),
            inArray(pollItems.triggerId, seen),
            eq(pollItems.status, "deferred"),
            eq(pollItems.message, WAITING_FOR_BUDGET),
          ),
        )
        .returning({ id: pollItems.id })
    : [];
  const changes = ids.tableChangeIds.length
    ? await tx
        .update(eventFires)
        .set(stop)
        .where(
          and(
            inArray(eventFires.id, ids.tableChangeIds),
            inArray(eventFires.triggerId, seen),
            eq(eventFires.status, "deferred"),
            eq(eventFires.message, WAITING_FOR_BUDGET),
          ),
        )
        .returning({ id: eventFires.id })
    : [];
  return items.length + changes.length;
}

/** What a budget that holds nothing, or one the reader may not see, holds. */
export const NOTHING_WAITS: WhatWaits = { started: null, triggers: [], workflowRuns: null, consults: null, items: [], other: { jobs: 0, items: 0 } };

/**
 * What budget `by` holds now, in groups, for `reader`: each of its paused runs once, in the group of
 * what started it, a chat (`Engine` tells one by its step, before its start too) before any other,
 * and a Job that kept no trigger (made before Jobs kept theirs) with the started ones; and its
 * waiting items by trigger. Runs and triggers the reader may not see are only counted. Read
 * from the same marks and waiting items as `waitingCounts`, so the groups and `other` add up to it.
 */
export async function whatWaits(
  db: Db | Tx,
  workspaceId: string,
  by: Exclude<HeldBy, { scope: "job" }>,
  reader: { id: string; readable: SQL | undefined; manages: boolean },
): Promise<WhatWaits> {
  const group = sql<string>`case
    when not coalesce(${reader.readable ?? sql`true`}, false) then 'other'
    when bool_or(${chatStep}) or ${runs.cause}->>'kind' in ('user', 'stem') then 'started'
    when ${runs.source} = 'workflow' then 'workflow'
    when ${runs.cause}->>'kind' = 'consult' then 'consult'
    when ${runs.jobTriggerId} is not null then 'trigger'
    else 'started' end`;
  const heldHere = and(eq(runs.workspaceId, workspaceId), inArray(runs.status, ACTIVE_RUN), heldByMark(by));
  const held = await db
    .select({
      runId: runs.id,
      group,
      triggerId: runs.jobTriggerId,
      triggerName: runs.jobTriggerName,
      live: triggers.name,
      ownerId: runs.ownerId,
      chat: sql<boolean>`bool_or(${chatStep})`,
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .leftJoin(triggers, eq(triggers.id, runs.jobTriggerId))
    .where(heldHere)
    .groupBy(runs.id, triggers.name);
  // When each held Job last paused, from its `job.paused`: only the visible ones' are read.
  const paused = new Map(
    (
      await db
        .select({ jobId: audit.jobId, at: max(audit.at) })
        .from(audit)
        .where(
          and(
            eq(audit.workspaceId, workspaceId),
            eq(audit.action, "job.paused"),
            inArray(audit.jobId, db.select({ id: runs.id }).from(stepRuns).innerJoin(runs, eq(runs.id, stepRuns.runId)).where(heldHere)),
          ),
        )
        .groupBy(audit.jobId)
    ).map((r) => [r.jobId, r.at]),
  );
  const groupOf = (rows: typeof held): JobGroup | null => {
    if (rows.length === 0) return null;
    const times = rows.flatMap((r) => (paused.get(r.runId) ? [paused.get(r.runId)!.getTime()] : []));
    // As `stoppable` reads them: the reader's own, or, for a manager, any but another person's chat.
    const runIds = rows
      .filter((r) => r.ownerId === reader.id || (reader.manages && !r.chat))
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

  // Waiting items, by trigger, the triggers the reader may not see counted apart.
  const ofBudget = triggersOf(db, workspaceId, by);
  const waiting = (table: typeof pollItems | typeof eventFires) =>
    and(inArray(table.triggerId, ofBudget), eq(table.status, "deferred"), eq(table.message, WAITING_FOR_BUDGET));
  const seen = (table: typeof pollItems | typeof eventFires, at: typeof pollItems.firstSeen | typeof eventFires.createdAt) =>
    db
      .select({
        triggerId: table.triggerId,
        name: triggers.name,
        shown: sql<boolean>`${triggers.agentId} in (select ${agents.id} from ${agents} where ${agents.builtIn} is null or ${agents.ownerId} = ${reader.id})`,
        n: count(),
        first: min(at),
        last: max(at),
        // Only a manager drops items: no ids are gathered for anyone else, and at most an action's worth leave the database.
        ids: reader.manages ? sql<string[]>`(array_agg(${table.id} order by ${at}))[1:${sql.raw(String(MAX_IDS))}]` : sql<string[]>`'{}'::text[]`,
      })
      .from(table)
      .innerJoin(triggers, eq(triggers.id, table.triggerId))
      .where(waiting(table))
      .groupBy(table.triggerId, triggers.name, triggers.agentId);
  const [polled, changed] = await Promise.all([seen(pollItems, pollItems.firstSeen), seen(eventFires, eventFires.createdAt)]);
  const items = new Map<string, WhatWaits["items"][number]>();
  let otherItems = 0;
  for (const [rows, kind] of [
    [polled, "pollItems"],
    [changed, "tableChanges"],
  ] as const)
    for (const r of rows) {
      if (!r.shown) {
        otherItems += r.n;
        continue;
      }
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
    other: { jobs: held.filter((h) => h.group === "other").length, items: otherItems },
  };
}
