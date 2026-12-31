import { and, count, desc, eq, getTableColumns, inArray, isNotNull, isNull, min, ne, notInArray, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { eventFires, events, heldRecords, pollItems, polls, runs, tools, triggerFires, triggers, user } from "../db/schema.ts";
import { triggerHolds } from "../spending/trigger-hold.ts";
import { takesItems } from "./model.ts";

type Row = typeof triggers.$inferSelect;

// What a trigger's view reads of each trigger it shows (`view`, `procedures.ts`), read for all of them in one statement a
// kind of read rather than one a trigger: a list of many triggers costs a few statements more than one of a few. Read for
// one call and dropped with it.

/** The reads `view` makes of every trigger of `rows`, at once. `now`: when a budget's period is read. */
export async function viewReads(db: Db | Tx, rows: Row[], now = new Date()) {
  const ids = rows.map((r) => r.id);
  const items = rows.filter((r) => takesItems(r.kind)).map((r) => r.id);
  const fired = rows.filter((r) => !takesItems(r.kind) && r.kind !== "manual").map((r) => r.id);
  const schedules = rows.filter((r) => r.kind === "schedule").map((r) => r.id);
  const polled = rows.filter((r) => r.kind === "poll").map((r) => r.id);
  const hooks = rows.filter((r) => r.kind === "webhook").map((r) => r.id);
  const pollTools = [...new Set(rows.flatMap((r) => (r.config.kind === "poll" ? [r.config.toolId] : [])))];
  const people = [...new Set(rows.flatMap((r) => [r.heldBy, r.changedBy].filter((p) => p !== null)))];
  return {
    /** What holds each one's new Jobs now (`triggerHold`). */
    holds: await triggerHolds(db, rows, now),
    /** Whom each one waits for (`waitsFor`). */
    waits: ids.length
      ? new Map(
          (
            await db
              .select({ id: heldRecords.recordId, name: heldRecords.name })
              .from(heldRecords)
              .where(and(inArray(heldRecords.recordId, ids), eq(heldRecords.kind, "off")))
          ).map((r) => [r.id, r.name]),
        )
      : new Map<string, string>(),
    /** What waits to start each one's Jobs: a poll's or a webhook's items, another's table changes (`holdView`). */
    waiting: new Map(
      [
        ...(items.length
          ? await db
              .select({ id: pollItems.triggerId, n: count(), oldest: min(pollItems.firstSeen) })
              .from(pollItems)
              .where(and(inArray(pollItems.triggerId, items), eq(pollItems.status, "deferred")))
              .groupBy(pollItems.triggerId)
          : []),
        ...(fired.length
          ? await db
              .select({ id: eventFires.triggerId, n: count(), oldest: min(eventFires.createdAt) })
              .from(eventFires)
              .where(and(inArray(eventFires.triggerId, fired), eq(eventFires.status, "deferred")))
              .groupBy(eventFires.triggerId)
          : []),
      ].map(({ id, n, oldest }) => [id, { n, oldest }] as const),
    ),
    /** A schedule's latest five fires, newest first. */
    fires: await latestFires(db, schedules),
    /** A poll's latest five polls, and the latest twenty items its polls found; a webhook's latest twenty deliveries. */
    ...(await latestItems(db, polled, hooks)),
    /** The tools of private accounts the polls read (`privatePolled`). */
    privatePolls: new Set(
      pollTools.length
        ? (
            await db
              .select({ id: tools.id })
              .from(tools)
              .where(and(inArray(tools.id, pollTools), eq(tools.signInMode, "private")))
          ).map((t) => t.id)
        : [],
    ),
    /** The names of the people who hold or last changed one. */
    names: people.length
      ? new Map((await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, people))).map((u) => [u.id, u.name]))
      : new Map<string, string>(),
  };
}

/**
 * Each schedule's latest five fires, newest first, in one statement. Like every latest read here, a lateral one: each trigger's
 * read stops at its limit on its index, however long its history.
 */
async function latestFires(db: Db | Tx, ids: string[]) {
  const latest = db
    .select(getTableColumns(triggerFires))
    .from(triggerFires)
    .where(eq(triggerFires.triggerId, triggers.id))
    .orderBy(desc(triggerFires.scheduledFor))
    .limit(5)
    .as("latest");
  return byTrigger(
    ids.length
      ? await db.select(latest._.selectedFields).from(triggers).crossJoinLateral(latest).where(inArray(triggers.id, ids)).orderBy(desc(latest.scheduledFor))
      : [],
  );
}

/** `rows` by trigger. */
function byTrigger<T extends { triggerId: string }>(rows: T[]): Map<string, T[]> {
  const of = new Map<string, T[]>();
  for (const r of rows) of.set(r.triggerId, [...(of.get(r.triggerId) ?? []), r]);
  return of;
}

/** Each poll's latest five polls and twenty items, and each webhook's latest twenty deliveries, newest first: a statement each. */
async function latestItems(db: Db | Tx, polled: string[], hooks: string[]) {
  const latestPolls = db
    .select(getTableColumns(polls))
    .from(polls)
    .where(eq(polls.triggerId, triggers.id))
    .orderBy(desc(polls.at), desc(polls.id))
    .limit(5)
    .as("latest");
  const found = db
    .select({
      triggerId: pollItems.triggerId,
      id: pollItems.id,
      itemId: pollItems.itemId,
      firstSeen: pollItems.firstSeen,
      status: pollItems.status,
      runId: pollItems.runId,
      message: pollItems.message,
    })
    .from(pollItems)
    // As `pollView` reads them.
    .where(and(eq(pollItems.triggerId, triggers.id), ne(pollItems.status, "own"), or(ne(pollItems.status, "baseline"), isNull(pollItems.contentRemovedAt))))
    .orderBy(desc(pollItems.firstSeen), desc(pollItems.id))
    .limit(20)
    .as("latest");
  const delivered = db
    .select({
      triggerId: pollItems.triggerId,
      id: pollItems.id,
      itemId: pollItems.itemId,
      at: pollItems.firstSeen,
      status: pollItems.status,
      runId: pollItems.runId,
      message: pollItems.message,
      bytes: sql<number | null>`case when ${pollItems.contentRemovedAt} is null then octet_length((${pollItems.content}::jsonb)->>'body') end`.as("bytes"),
    })
    .from(pollItems)
    // As `deliveryView` reads them.
    .where(and(eq(pollItems.triggerId, triggers.id), ne(pollItems.status, "baseline")))
    .orderBy(desc(pollItems.firstSeen), desc(pollItems.id))
    .limit(20)
    .as("latest");
  return {
    polls: byTrigger(
      polled.length
        ? await db
            .select(latestPolls._.selectedFields)
            .from(triggers)
            .crossJoinLateral(latestPolls)
            .where(inArray(triggers.id, polled))
            .orderBy(desc(latestPolls.at), desc(latestPolls.id))
        : [],
    ),
    pollItems: byTrigger(
      polled.length
        ? await db
            .select(found._.selectedFields)
            .from(triggers)
            .crossJoinLateral(found)
            .where(inArray(triggers.id, polled))
            .orderBy(desc(found.firstSeen), desc(found.id))
        : [],
    ),
    deliveries: byTrigger(
      hooks.length
        ? await db
            .select(delivered._.selectedFields)
            .from(triggers)
            .crossJoinLateral(delivered)
            .where(inArray(triggers.id, hooks))
            .orderBy(desc(delivered.at), desc(delivered.id))
        : [],
    ),
  };
}

/** The tables each trigger's past events came from: a trigger moved off a table keeps its events. One statement. */
export async function pastTablesOf(db: Db | Tx, ids: string[]): Promise<Map<string, string[]>> {
  const found = ids.length
    ? await db
        .selectDistinct({ triggerId: eventFires.triggerId, id: events.tableId })
        .from(eventFires)
        .innerJoin(events, eq(events.id, eventFires.eventId))
        .where(inArray(eventFires.triggerId, ids))
    : [];
  return new Map([...byTrigger(found)].map(([id, tables]) => [id, tables.map((t) => t.id)]));
}

/**
 * Each table change trigger's latest five events, newest first, with how each one's Job is now, in one statement: never one
 * of a `hidden` table, and of a trigger of `withHidden` (one with an event of a hidden table), none whose event is gone either.
 */
export async function latestEvents(db: Db | Tx, ids: string[], hidden: string[], withHidden: string[]) {
  const latest = db
    .select({
      ...getTableColumns(eventFires),
      runStatus: sql<(typeof runs.$inferSelect)["status"] | null>`${runs.status}`.as("run_status"),
    })
    .from(eventFires)
    .leftJoin(runs, eq(runs.id, eventFires.runId))
    .leftJoin(events, eq(events.id, eventFires.eventId))
    .where(
      and(
        eq(eventFires.triggerId, triggers.id),
        hidden.length ? or(isNull(events.tableId), notInArray(events.tableId, hidden)) : undefined,
        withHidden.length ? or(isNotNull(events.tableId), notInArray(eventFires.triggerId, withHidden)) : undefined,
      ),
    )
    .orderBy(desc(eventFires.createdAt), desc(eventFires.id))
    .limit(5)
    .as("latest");
  return byTrigger(
    ids.length
      ? await db
          .select(latest._.selectedFields)
          .from(triggers)
          .crossJoinLateral(latest)
          .where(inArray(triggers.id, ids))
          .orderBy(desc(latest.createdAt), desc(latest.id))
      : [],
  );
}
