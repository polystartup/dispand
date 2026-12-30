import { isRestricted } from "../access/kinds.ts";
import { and, asc, eq, inArray, notInArray, type SQL, sql, type SQLWrapper } from "drizzle-orm";
import { dataBlock, dataRule, dataTag } from "@dispand/runner-protocol";
import type { Db, Tx } from "../db/client.ts";
import { events, fields, pollItems, rows, runs, stepRuns, tables, tools, triggers, waits } from "../db/schema.ts";
import { queryProblem } from "../data/query.ts";
import { fieldSchemas, valuesMeet, whereOf } from "../data/rows.ts";
import { openToRun, reachOf } from "../data/table-access.ts";
import { rightsOf } from "../platform/rights.ts";
import { openTrigger, runReader } from "../triggers/access.ts";
import { pollProblem } from "../tools/pollable.ts";
import { recordReads, TRIGGERS } from "../workspace/private-reads.ts";
import { filterFieldsOf, type TriggerConfig, webhookEvents } from "../triggers/model.ts";
import { pollSignIn } from "./poll-sign-in.ts";
import { defOf } from "./step-rows.ts";
import { notHeldListed, triggerNotHeld } from "./discovery.ts";

// A Job's wait for an event on a source (a table's changes, a webhook's or a poll's items) or for a row to meet filters:
// what `verdict` reads for those kinds, and the hooks that make a claim on the source hurry its check. History decides:
// a wait is met by what is recorded above its floor, read when it is made, at its first tick and again each time a change or
// item of its source is claimed (`checked_at` cleared, `dueWaits`), never by having been there when a change was claimed.

/** The trigger kinds an event wait may listen on: their deliveries and polled items are its events. */
const ITEM_SOURCES = ["webhook", "poll"] as const;
/**
 * Items no wait takes: no news (what a first poll found, what a Job made itself, `tools/poll.ts`), and what the scheduler
 * refused to hand on (`Scheduler.fireItems`).
 */
const NOT_TAKEN = ["baseline", "own", "refused", "out-of-scope"] as const;
/** The most of a value told to a woken agent: past it, the rest is cut and the message says so. */
const MAX_TOLD = 20_000;

/** An event or a row wait as these read it (`Condition`, `conditions.ts`, which asks this file). */
type Source = Pick<typeof waits.$inferSelect, "kind" | "dueAt"> &
  Partial<
    Pick<typeof waits.$inferSelect, "stepRunId" | "tableId" | "rowId" | "triggerId" | "operation" | "filters" | "floor" | "snapshot" | "systemId" | "delivered">
  >;
/** `WhyNot` (`conditions.ts`). */
type WhyNot = "notYet" | "gone" | "noAccess" | "sourceGone";
/**
 * What met a wait, from the reading that found it met: its id (a change's, an item's, the row's version), and what the agent is
 * told of it, read then: a change's row as it was at that change, the row's values, or the item; none once retention removed them.
 */
export type Found = { by: string; values?: Record<string, unknown> | null; item?: { content: string | null; firstSeen: Date; event: string | null } };

/** The run's person, workspace and agent, as who reads; none once its person is gone (`readerOf`, `conditions.ts`). */
async function readerOf(db: Db | Tx, runId: string) {
  const [run] = await db.select({ ownerId: runs.ownerId, workspaceId: runs.workspaceId, agentId: runs.agentId }).from(runs).where(eq(runs.id, runId));
  return run?.ownerId && run.agentId ? { runId, ownerId: run.ownerId, workspaceId: run.workspaceId, agentId: run.agentId } : null;
}

/**
 * Whether the Job `runId` may read this table now, as its platform calls are checked (`reachOf` on its rights, the data bundle
 * included): when the wait is made and at each check. A table deleted, hidden or not of its workspace: no, alike. A yes for a
 * table only managers open marks the run in `db` first (`reachOf` → `hiddenTables` → `used`, as `mayOpenTable`), so a settle's
 * values reach only a marked run, in the transaction that reads them. A workflow's run reads it as its person (`openToRun`).
 * The table's row is held FOR SHARE from before the check, as `runDataStep` does: it can't become managers-only between the
 * check and a read of the same transaction (`sourceMatch`).
 */
export async function opensSource(db: Db | Tx, runId: string, tableId: string, stepRunId?: string): Promise<boolean> {
  const [run] = await db
    .select({ source: runs.source, ownerId: runs.ownerId, workspaceId: runs.workspaceId, workflowId: runs.workflowId, version: runs.version, def: runs.def })
    .from(runs)
    .where(eq(runs.id, runId));
  // A workflow's wait step reads a table as its data steps do: as its person, marked first for one only managers open. Its agent
  // steps' `jobs_wait` names no step here: their run has no agent, so they open none, as before.
  if (run && stepRunId && (await isWaitStep(db, run, stepRunId))) {
    const [table] = await db
      .select({ id: tables.id })
      .from(tables)
      .where(and(eq(tables.id, tableId), eq(tables.workspaceId, run.workspaceId)))
      .for("share");
    return !!table && (await openToRun(db, { id: runId, ownerId: run.ownerId, workspaceId: run.workspaceId }, [tableId])).length > 0;
  }
  const job = await readerOf(db, runId);
  const rights = job && (await rightsOf(db, job));
  if (!job || !rights?.bundles.includes("data")) return false;
  const [table] = await db
    .select({ id: tables.id })
    .from(tables)
    .where(and(eq(tables.id, tableId), eq(tables.workspaceId, job.workspaceId)))
    .for("share");
  return !!table && (await reachOf(db, { type: "job", runId, workspaceId: job.workspaceId }, rights.tables, [tableId])).within;
}

/** Whether the step `stepRunId` of this run is a workflow's wait step, read from the version its run is pinned to. */
export async function isWaitStep(
  db: Db | Tx,
  run: Pick<typeof runs.$inferSelect, "source" | "workflowId" | "version" | "def">,
  stepRunId: string,
): Promise<boolean> {
  if (run.source !== "workflow") return false;
  const [step] = await db.select({ nodeId: stepRuns.nodeId }).from(stepRuns).where(eq(stepRuns.id, stepRunId));
  return !!step && (await defOf(run, db)).steps.some((s) => s.id === step.nodeId && s.type === "wait");
}

/**
 * The webhook or poll trigger `triggerId` as the Job `runId` may wait on it now: an item, its id included, is only for a Job of
 * the trigger's own agent, and a poll's only while that agent may call its tool, as the scheduler asks before it hands one on
 * (`pollProblem`, `Scheduler.fireEvent`); and the trigger must be open to the Job (`openTrigger`). Else none, as one missing.
 */
export async function sourceTrigger(db: Db | Tx, runId: string, triggerId: string): Promise<{ id: string; enabled: boolean; config: TriggerConfig } | null> {
  const job = await readerOf(db, runId);
  if (!job) return null;
  const [trigger] = await db
    .select({ id: triggers.id, enabled: triggers.enabled, config: triggers.config })
    .from(triggers)
    .where(
      and(
        eq(triggers.id, triggerId),
        eq(triggers.agentId, job.agentId),
        inArray(triggers.kind, [...ITEM_SOURCES]),
        openTrigger(runReader(db, { id: runId, ownerId: job.ownerId })),
      ),
    );
  if (!trigger || (trigger.config.kind === "poll" && (await pollProblem(db, job.agentId, trigger.config.toolId, trigger.config.action, { triggerId }))))
    return null;
  return trigger;
}

/**
 * This database's identity (`pg_control_system()`, new at each initdb, kept by a replica, not by a dump's restore): what xids
 * belong to. Read in a savepoint, so a role refused it fails no transaction: none then, and a wait counts by its version alone.
 */
export async function probeSystemId(db: Db | Tx, query: SQL = sql`select system_identifier::text as "id" from pg_control_system()`): Promise<string | null> {
  try {
    const result = await db.transaction((sp) => sp.execute(query));
    return (result as unknown as { rows: { id: string }[] }).rows[0]?.id ?? null;
  } catch {
    return null;
  }
}

let here: Promise<string | null> | undefined;
/** `probeSystemId`, once per process: one database, whose identity doesn't change while it runs. */
export const systemIdOf = (db: Db | Tx): Promise<string | null> => (here ??= probeSystemId(db));

/** An event wait's floor: a version, and the snapshot it was read under with its database's identity (none: the version alone). */
export type Floor = { floor: string | null; snapshot: string | null; systemId: string | null; delivered?: string[] | null };

/**
 * Whether a change or an item (its version and the transaction that wrote it) counts above a wait's floor: its version is above
 * it, or its transaction wasn't committed in the wait's snapshot, so committed after it whatever version it took first. A
 * snapshot of another database (restored from a dump, moved) is no measure of this one's transactions: the version alone then,
 * when both identities are known and differ. With either unknown (a role refused `pg_control_system()`), the snapshot is
 * trusted while its xmax is no later than this database's now: xids never go back in one cluster, so a database with fewer
 * fails it. One with more passes it: the worst there is an extra wake, never a lost change.
 * `wait`'s parts are columns of `waits`, or values; `systemId`: this database's (`systemIdOf`).
 */
export function aboveFloor(version: SQLWrapper, xid: SQLWrapper, wait: { floor: unknown; snapshot: unknown; systemId: unknown }, systemId: string | null): SQL {
  const snapshot = sql`${wait.snapshot}::pg_snapshot`;
  const ours = sql`(case when ${wait.systemId}::text is not null and ${systemId}::text is not null then ${wait.systemId}::text = ${systemId}::text else pg_snapshot_xmax(${snapshot}) <= pg_snapshot_xmax(pg_current_snapshot()) end)`;
  // A null version or xid (recorded before either was kept) is unknown: never counts by it.
  return sql`(${version} > ${wait.floor}::bigint or (${xid} is not null and ${ours} and not pg_visible_in_snapshot(${xid}, ${snapshot})))`;
}

/**
 * The floor of a new event or row wait, read in its transaction before its first check: a row's version as it is, the row
 * locked until the wait commits, so a write under way commits first, read by the first check, or comes after (that check then
 * reads the row with no floor). For an event, the next of rows' sequence and the snapshot of the same statement: a change
 * committed before it has a lower version and is in the snapshot; any other counts. Its call's `since` names one instead.
 */
export async function floorNow(tx: Tx, condition: Source & Partial<Floor>): Promise<Floor> {
  if (condition.kind === "row") {
    const [row] = await tx
      .select({ version: rows.version })
      .from(rows)
      .where(eq(rows.id, condition.rowId ?? ""))
      .for("share");
    return { floor: row ? String(row.version) : null, snapshot: null, systemId: null };
  }
  if (condition.kind !== "event") return { floor: null, snapshot: null, systemId: null };
  if (condition.floor)
    return { floor: condition.floor, snapshot: condition.snapshot ?? null, systemId: condition.systemId ?? null, delivered: condition.delivered ?? null };
  const systemId = await systemIdOf(tx);
  const result = await tx.execute(sql`select nextval('rows_version_seq')::text as "floor", pg_current_snapshot()::text as "snapshot"`);
  return { ...(result as unknown as { rows: { floor: string; snapshot: string }[] }).rows[0]!, systemId };
}

/**
 * What an event wait's `since` (an earlier wait of the same Job on the same source) stands for: the chain's first floor and
 * snapshot, so a change under way then that committed since still counts, less what each wait of the chain was met by, already
 * told to this Job.
 */
export async function floorSince(db: Db | Tx, runId: string, since: string, source: { tableId?: string; triggerId?: string }): Promise<Floor | null> {
  const [earlier] = await db
    .select()
    .from(waits)
    .where(and(eq(waits.id, since), eq(waits.runId, runId), eq(waits.kind, "event")));
  if (!earlier || (earlier.tableId ?? undefined) !== source.tableId || (earlier.triggerId ?? undefined) !== source.triggerId) return null;
  const told = earlier.state === "met" && earlier.metBy ? [earlier.metBy] : [];
  return { floor: earlier.floor, snapshot: earlier.snapshot, systemId: earlier.systemId, delivered: [...(earlier.delivered ?? []), ...told] };
}

/** Whether the table's changes are events (a primitive table): only then is a claim there to check a wait again. */
export async function recordsChanges(db: Db | Tx, tableId: string): Promise<boolean> {
  const [table] = await db.select({ primitive: tables.primitive }).from(tables).where(eq(tables.id, tableId));
  return !!table?.primitive;
}

/** The fields the filters name, when they still fit them: a field deleted, or changed so that they no longer fit it, leaves the wait unmet. */
async function fitting(db: Db | Tx, tableId: string, filters: Source["filters"]) {
  const schemas = await fieldSchemas(db, tableId);
  return queryProblem({ filters: filters ?? [], sort: [] }, schemas) ? null : schemas;
}

const meet = (schemas: Awaited<ReturnType<typeof fieldSchemas>>, filters: Source["filters"]): SQL => (filters?.length ? whereOf(schemas, filters) : sql`true`);

/** What a wait's filter on a trigger's items compares with: equality only (`Filter`'s `is` and `is-not`). */
export const ITEM_FILTER_OPS: readonly string[] = ["is", "is-not"];

/** The item's JSON its filters read: a poll's item, a webhook delivery's body; none once retention removed it, or when PostgreSQL's jsonb can't hold it (a `\u0000`): a cast would throw, for every wait of the tick. */
const itemJson = (kind: string): SQL =>
  kind === "webhook"
    ? sql`(case when ${pollItems.contentRemovedAt} is null and pg_input_is_valid(${pollItems.content}, 'jsonb') then (case when pg_input_is_valid(${pollItems.content}::jsonb ->> 'body', 'jsonb') then (${pollItems.content}::jsonb ->> 'body')::jsonb end) end)`
    : sql`(case when ${pollItems.contentRemovedAt} is null and pg_input_is_valid(${pollItems.content}, 'jsonb') then ${pollItems.content}::jsonb end)`;

/** A wait's filters on its trigger's items as a condition on `poll_items`: each field (a dot path) read as text, compared as given. */
function itemMeets(kind: string, filters: Source["filters"]): SQL | undefined {
  if (!filters?.length) return undefined;
  const json = itemJson(kind);
  return and(
    sql`${json} is not null`,
    // A string, a number or a boolean only: an object or an array would compare its whole subtree, unlisted fields included.
    ...filters.flatMap((f) => {
      const path = sql`string_to_array(${f.fieldId}, '.')`;
      const value = sql`(${json} #>> ${path})`;
      return [
        sql`jsonb_typeof(${json} #> ${path}) in ('string', 'number', 'boolean')`,
        f.op === "is" ? sql`${value} = ${f.value ?? ""}` : sql`${value} <> ${f.value ?? ""}`,
      ];
    }),
  );
}

/** The fields a wait's filters name that its trigger doesn't list now (`filterFieldsOf`): read at each check, as the list may change. */
export function unlistedFields(filters: Source["filters"], config: TriggerConfig): string[] {
  const listed = filterFieldsOf(config);
  return [...new Set((filters ?? []).map((f) => f.fieldId))].filter((field) => !listed.includes(field));
}

/**
 * The first item of the trigger above the wait's floor that it takes, and that meets its filters (`itemMeets`): one the scheduler hands on (`deliverable`), never one it
 * refused nor one this wait's chain was told already. What `sourceMatch` reads, and what makes a trigger's wait due (`itemDue`).
 */
async function nextItem(db: Db | Tx, wait: Source, triggerId: string, config: TriggerConfig, systemId: string | null) {
  const delivered = wait.delivered ?? [];
  const [item] = await db
    .select({ id: pollItems.id, content: pollItems.content, removed: pollItems.contentRemovedAt, firstSeen: pollItems.firstSeen })
    .from(pollItems)
    .where(
      and(
        eq(pollItems.triggerId, triggerId),
        aboveFloor(pollItems.version, pollItems.xid, { snapshot: wait.snapshot ?? null, systemId: wait.systemId ?? null, floor: wait.floor ?? "0" }, systemId),
        notInArray(pollItems.status, [...NOT_TAKEN]),
        delivered.length ? notInArray(pollItems.id, delivered) : undefined,
        await deliverable(db, triggerId, config),
        itemMeets(config.kind, wait.filters),
      ),
    )
    .orderBy(asc(pollItems.version))
    .limit(1);
  return item;
}

/**
 * Whether a trigger's open wait has an item it would take (`nextItem`): what the tick settles, none it would only check again. Or
 * whether its filters name a field its trigger no longer lists: it can't be met, and its check says so.
 */
export async function itemDue(db: Db | Tx, due: Omit<Source, "filters"> & { id: string; triggerId: string }, systemId: string | null): Promise<boolean> {
  // Its filters hold values: read here, in its run's workspace, never under SYSTEM (`dueWaits`).
  const [own] = await db.select({ filters: waits.filters }).from(waits).where(eq(waits.id, due.id));
  const wait = { ...due, filters: own?.filters ?? null };
  const [trigger] = await db.select({ config: triggers.config }).from(triggers).where(eq(triggers.id, wait.triggerId));
  if (trigger && unlistedFields(wait.filters, trigger.config).length) return true;
  return !!trigger && !!(await nextItem(db, wait, wait.triggerId, trigger.config, systemId));
}

/**
 * What met an event or a row wait, read now, or why not: the first change or item above its floor that meets it (its id), or
 * the row's version that does. A change the waiting Job wrote itself never counts, nor the row as it alone left it.
 */
export async function sourceMatch(db: Db | Tx, condition: Source, runId: string): Promise<Found | WhyNot> {
  const { kind, tableId, rowId, triggerId, filters, floor } = condition;
  const floors = { snapshot: condition.snapshot ?? null, systemId: condition.systemId ?? null };
  const systemId = await systemIdOf(db);
  const delivered = condition.delivered ?? [];
  if (kind === "event" && triggerId) {
    const trigger = await sourceTrigger(db, runId, triggerId);
    if (!trigger) return "noAccess";
    if (!trigger.enabled) return "sourceGone";
    // A field its trigger no longer lists is filtered on no more: the wait can't be met (`sourceOverText` names it).
    if (unlistedFields(condition.filters, trigger.config).length) return "sourceGone";
    const item = await nextItem(db, condition, triggerId, trigger.config, systemId);
    if (!item) return "notYet";
    const content = item.removed ? null : item.content;
    return { by: item.id, item: { content, firstSeen: item.firstSeen, event: content && trigger.config.kind === "webhook" ? webhookEventOf(content) : null } };
  }
  if (!tableId || !(await opensSource(db, runId, tableId, condition.stepRunId))) return "noAccess";
  const schemas = await fitting(db, tableId, filters);
  // A table whose changes are no longer events is checked no more (nothing claims them): told as a source gone.
  if (!schemas || !(await recordsChanges(db, tableId))) return "sourceGone";
  if (kind === "row") {
    const [row] = await db
      .select({ id: rows.id, version: rows.version, values: rows.values })
      .from(rows)
      .where(and(eq(rows.id, rowId ?? ""), eq(rows.tableId, tableId)));
    if (!row) return "gone";
    if (floor !== null && floor !== undefined) {
      if (row.version <= Number(floor)) return "notYet";
      const [own] = await db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.rowId, row.id), eq(events.rowVersion, row.version), eq(events.actorRunId, runId)))
        .limit(1);
      if (own) return "notYet";
    }
    return (await valuesMeet(db, schemas, filters ?? [], row.values)) ? { by: String(row.version), values: row.values } : "notYet";
  }
  // A change as it left its row: the row now, walked back through every later change of it, each field as the first later
  // change to set it found it (`before`), then the change's own values over them. A field a later change set whose values
  // retention removed is unknown there: left out. A change whose own values were removed is judged only by a wait with no
  // filters. A deleted row's change has no version, so never counts; its deletion's `before` holds the row as it last was.
  const operations = condition.operation ? [condition.operation] : ["created", "updated"];
  const result = await db.execute(sql`
    select "rows"."id", "rows"."values", "rows"."removed" from (
      select e."id", e."row_version", e."content_removed_at" is not null as "removed", (
        select (coalesce(r."values", '{}'::jsonb) - coalesce(array_agg(l."field"), '{}')) ||
          coalesce(jsonb_object_agg(l."field", l."was") filter (where l."was" is not null and jsonb_typeof(l."was") <> 'null'), '{}'::jsonb) ||
          e."after"
        from (
          select distinct on (f."field") f."field", case when later."content_removed_at" is null then later."before" -> f."field" end as "was"
          from ${events} later cross join jsonb_array_elements_text(later."changed_field_ids") as f("field")
          where later."row_id" = e."row_id" and later."id" <> e."id"
            and (later."row_version" > e."row_version" or later."operation" = 'deleted')
          order by f."field", later."row_version" asc nulls last
        ) as l
      ) as "values"
      from ${events} e left join ${rows} r on r."id" = e."row_id"
      where e."table_id" = ${tableId} and e."row_version" is not null
        and ${aboveFloor(sql`e."row_version"`, sql`e."xid"`, { ...floors, floor: floor ?? "0" }, systemId)}
        and ${
          delivered.length
            ? sql`e."id" not in (${sql.join(
                delivered.map((id) => sql`${id}`),
                sql`, `,
              )})`
            : sql`true`
        }
        and e."operation" in (${sql.join(
          operations.map((o) => sql`${o}`),
          sql`, `,
        )})
        and e."actor_run_id" is distinct from ${runId}
        and ${filters?.length ? sql`e."content_removed_at" is null` : sql`true`}
    ) as "rows"
    where ${meet(schemas, filters)}
    order by "rows"."row_version" limit 1`);
  const [hit] = (result as unknown as { rows: { id: string; values: Record<string, unknown>; removed: boolean }[] }).rows;
  return hit ? { by: hit.id, values: hit.removed ? null : hit.values } : "notYet";
}

/** A delivery's event as its sender named it (`webhookEvent`, `job-def.ts`), none when it isn't JSON. */
function webhookEventOf(content: string): string | null {
  try {
    return (JSON.parse(content) as { event?: string | null }).event ?? null;
  } catch {
    return null;
  }
}

/**
 * An item the scheduler has handed on, or would now: none still deferred while a person holds its trigger, until they release
 * it (`triggerNotHeld`, as the tick reads it).
 */
const released = (db: Db | Tx): SQL => releasedAs(triggerNotHeld(db, true));
/** As `released`, by `notHeld`: under SYSTEM, its hold alone (`notHeldListed`), `itemDue` reading access in the run's workspace. */
const releasedAs = (notHeld: SQL): SQL =>
  sql`(${pollItems.status} <> 'deferred' or exists (select 1 from ${triggers} where ${triggers.id} = ${pollItems.triggerId} and ${notHeld}))`;

/**
 * The items of the trigger the scheduler would still hand on, as a condition on `poll_items` (`Scheduler.fireItems`): released
 * (`released`); a webhook's
 * of an event its list keeps (`leavesOut`); a poll's read with the sign-in its trigger reads with now (`pollSignIn`,
 * `beforeSignIn`), and, one a Job handed back, under the tool and action that found it.
 */
async function deliverable(db: Db | Tx, triggerId: string, config: TriggerConfig): Promise<SQL | undefined> {
  return and(released(db), await kept(db, triggerId, config));
}

/** `deliverable`'s checks of what read the item: its event, its sign-in, its tool and action. */
async function kept(db: Db | Tx, triggerId: string, config: TriggerConfig): Promise<SQL | undefined> {
  if (config.kind === "webhook") {
    const kept = webhookEvents(config);
    return kept.length
      ? sql`(case when ${pollItems.contentRemovedAt} is null and pg_input_is_valid(${pollItems.content}, 'jsonb') then ${pollItems.content}::jsonb ->> 'event' end) in (${sql.join(
          kept.map((e) => sql`${e}`),
          sql`, `,
        )})`
      : undefined;
  }
  if (config.kind !== "poll") return sql`false`;
  const [tool] = await db.select().from(tools).where(eq(tools.id, config.toolId));
  const signIn = tool && (await pollSignIn(db, tool, triggerId));
  // `beforeSignIn` as a condition: read with none, or before the sign-in it reads with now.
  if (signIn?.none) return sql`false`;
  return and(
    signIn?.since ? sql`${pollItems.firstSeen} >= ${signIn.since}` : undefined,
    sql`not exists (select 1 from ${runs} where ${runs.id} = ${pollItems.runId} and ${runs.trigger} ->> 'type' = 'poll' and (${runs.trigger} ->> 'toolId' is distinct from ${config.toolId} or ${runs.trigger} ->> 'action' is distinct from ${config.action}))`,
  );
}

/**
 * Changes of these tables were claimed (`Scheduler.claimBatch`): the open event and row waits on them are checked again at the
 * next tick, or once the claim commits. In the claim's transaction, after the changes committed: a wait it doesn't see yet was
 * made after them, and its own first check reads them. Every open one, its `checked_at` cleared or not: a check under way holds
 * the wait locked, so this waits for it and clears what it wrote, though it read the source before these changes.
 */
export async function sourcesClaimed(tx: Tx, workspaceId: string, tableIds: string[]): Promise<void> {
  if (!tableIds.length) return;
  await tx
    .update(waits)
    .set({ checkedAt: null })
    .where(and(eq(waits.workspaceId, workspaceId), eq(waits.state, "waiting"), inArray(waits.tableId, [...new Set(tableIds)])));
}

/** The trigger's fields agents may filter on changed: its open waits are checked at the next tick (`dueWaits`), in the save's transaction. */
export async function filtersRelisted(tx: Tx, triggerId: string): Promise<void> {
  await tx
    .update(waits)
    .set({ checkedAt: null })
    .where(and(eq(waits.triggerId, triggerId), eq(waits.state, "waiting")));
}

/**
 * The open event waits on a trigger with an item above their floor, as a statement's condition on `waits` (`dueWaits`), before
 * `itemDue` reads each with the scheduler's checks and its filters. No claim
 * follows an item's commit: the tick reads them.
 */
export const itemWaiting = (systemId: string | null): SQL =>
  sql`exists (select 1 from ${pollItems} where ${pollItems.triggerId} = ${waits.triggerId} and ${notInArray(pollItems.status, [...NOT_TAKEN])} and ${releasedAs(notHeldListed)} and ${aboveFloor(pollItems.version, pollItems.xid, waits, systemId)} and ${pollItems.id} <> all(coalesce(${waits.delivered}, '{}')))`;

/** A value told to the agent, cut past `MAX_TOLD`. */
const cut = (text: string) => (text.length > MAX_TOLD ? `${text.slice(0, MAX_TOLD)}\n[cut: ${text.length - MAX_TOLD} more characters]` : text);

/** A row's values (by field id) keyed by its table's fields' names: what a person or an agent wrote, for a data block only. */
async function named(db: Db | Tx, tableId: string, values: Record<string, unknown>): Promise<string> {
  const fieldsOf = await db.select({ id: fields.id, name: fields.name }).from(fields).where(eq(fields.tableId, tableId)).orderBy(asc(fields.position));
  return cut(JSON.stringify(Object.fromEntries(fieldsOf.flatMap((f) => (f.id in values ? [[f.name, values[f.id]]] : [])))));
}

/** A source wait's wake, as fields: Dispand's words (`said`: ids, times, states) apart from what people or agents wrote. */
export type Wake = {
  head: string;
  waitId: string;
  kind: "event" | "row";
  said: string;
  next: "go" | "decide" | "read";
  // What a person can edit (a trigger's name, the kinds its settings list): data, never in Dispand's sentence.
  labels?: [string, string][];
  // A row's values or an item's content; null: no longer kept.
  data?: { label: string; text: string } | null;
};

const NEXT = { go: "Go on with your work.", decide: "Decide what to do next.", read: "Read it and decide what to do next." };

/**
 * The one text of a source wait's wake, met at once included: always its id, which a CLI session cut before its tool result only
 * learns here, and for an event wait how `event.since` takes it to go on; every label and value in one data block, with its rule.
 */
export function wakeText(w: Wake): string {
  const gone = w.data === null ? " Its values are no longer kept." : "";
  const chain =
    w.kind === "event"
      ? ` This wait is ${w.waitId}: pass it as event.since in your next jobs_wait to count only what comes after it.`
      : ` This wait is ${w.waitId}.`;
  const text = `${w.head} ${w.said}${gone}${chain} ${NEXT[w.next]}`;
  const parts = [...(w.labels ?? []).map(([label, value]) => `${label}: ${value}`), ...(w.data ? [`${w.data.label}:\n${w.data.text}`] : [])];
  if (!parts.length) return text;
  const tag = dataTag();
  return `${text} What people or agents wrote:\n${dataBlock(tag, parts.join("\n"))}\n\n${dataRule(tag)}`;
}

/**
 * What the agent is told when its event or row wait settles, through `wakeText`: ids only in Dispand's words, and what met it as
 * the reading that found it met read it (`found`). A wait it can no longer read, or whose source went, is told alike. An item's
 * content goes only to a Job its trigger started: any other Job or chat of the agent is told that one arrived, when, and of what
 * kind its trigger's own list names, never a word of it, nor its id, as the trigger's instructions don't hold there.
 */
export async function sourceOverText(
  db: Tx,
  wait: Source & { id: string; metBy?: string | null; found?: Found },
  state: "met" | "timedOut" | "unmet",
  head: string,
  runId: string,
): Promise<string> {
  const { found } = wait;
  const kind = wait.kind as "event" | "row";
  const wake = (said: string, next: Wake["next"], more: Pick<Wake, "labels" | "data"> = {}) => wakeText({ head, waitId: wait.id, kind, said, next, ...more });
  const what = wait.kind === "row" ? `row ${wait.rowId}` : wait.triggerId ? `trigger ${wait.triggerId}` : `table ${wait.tableId}`;
  // What it says of its person's private trigger is a private read of the conversation, kept in the same transaction.
  if (wait.triggerId) {
    const [watched] = await db.select({ access: triggers.access }).from(triggers).where(eq(triggers.id, wait.triggerId));
    if (watched && isRestricted(watched)) await recordReads(db, runId, [TRIGGERS]);
  }
  // A field its filters name that its trigger no longer lists: named, as its settings name it, only while the Job may read the trigger.
  if (state === "unmet" && wait.triggerId && wait.filters?.length) {
    const trigger = await sourceTrigger(db, runId, wait.triggerId);
    const unlisted = trigger ? unlistedFields(wait.filters, trigger.config) : [];
    if (unlisted.length)
      return wake(
        `It can't be met: its filters name a field that trigger ${wait.triggerId} no longer lets agents filter on (Fields agents may filter on, in its settings).`,
        "decide",
        { labels: unlisted.map((field) => ["Field no longer allowed", field] as [string, string]) },
      );
  }
  if (state === "unmet")
    return wake(
      `It can't be met: what it watched (${what}) is deleted or turned off, a field its filters name was deleted or changed so that they no longer fit it, or you may no longer read it.`,
      "decide",
    );
  if (state === "timedOut") return wake(`Its deadline passed (${wait.dueAt.toISOString()}) before what you waited for on ${what} happened.`, "decide");
  if (wait.kind === "row" && !found) return wake(`The row you waited for (${what}) was deleted.`, "decide");
  const values = async (label: string) => ({ data: found?.values ? { label, text: await named(db, wait.tableId!, found.values) } : null });
  if (wait.kind === "row") return wake(`What you waited for happened: ${what} now meets your filters.`, "go", await values("Its values"));
  if (wait.triggerId) {
    const [trigger] = await db.select({ name: triggers.name, config: triggers.config }).from(triggers).where(eq(triggers.id, wait.triggerId));
    const [run] = await db.select({ triggerId: runs.triggerId }).from(runs).where(eq(runs.id, runId));
    if (run?.triggerId !== wait.triggerId) {
      const config = trigger?.config;
      // Only a kind its trigger's own settings name, never one the sender wrote.
      const itemKind =
        config?.kind === "poll" ? config.action : config && found?.item?.event && webhookEvents(config).includes(found.item.event) ? found.item.event : null;
      const labels: [string, string][] = [["Trigger name", trigger?.name ?? ""], ...(itemKind ? [["Item kind", itemKind] as [string, string]] : [])];
      return wake(
        `What you waited for happened: an item${wait.filters?.length ? " that meets your filters" : ""} arrived on trigger ${wait.triggerId}, at ${found?.item?.firstSeen.toISOString() ?? "an unknown time"}. Its content is only for the Jobs that trigger starts: check the result with your own tools.`,
        "go",
        { labels },
      );
    }
    const content = found?.item?.content;
    return wake(`What you waited for happened: item ${found?.by ?? wait.metBy} arrived on ${what}.`, "go", {
      data: content ? { label: "Its content", text: cut(content) } : null,
    });
  }
  const [event] = await db
    .select({ rowId: events.rowId, operation: events.operation })
    .from(events)
    .where(eq(events.id, found?.by ?? wait.metBy ?? ""));
  // As the row was at that change; none once retention removed the change's values.
  return wake(
    `What you waited for happened: row ${event?.rowId} of ${what} was ${event?.operation ?? "changed"} (change ${found?.by ?? wait.metBy}).`,
    "go",
    await values("Its values"),
  );
}

/** What the agent is told when a person ended its event or row wait, through `wakeText`. */
export function sourceEndedText(wait: { id: string; kind: "event" | "row" }, why: "goOn" | "message", head: string): string {
  return why === "goOn"
    ? wakeText({ head, waitId: wait.id, kind: wait.kind, said: "A person had you go on now, before what you waited for happened.", next: "decide" })
    : wakeText({
        head,
        waitId: wait.id,
        kind: wait.kind,
        said: "Your person sent a message, which ended the wait before what you waited for happened.",
        next: "read",
      });
}
