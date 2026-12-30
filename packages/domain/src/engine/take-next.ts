import { openToAll } from "../access/settings.ts";
import { inheritLimits } from "../access/limit-writes.ts";
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  eventFires,
  roots,
  takeDecisions,
  type TakeOutcome,
  events,
  type JobCause,
  harnesses,
  rows as rowsTable,
  runs,
  stepRuns,
  tables,
  runners,
  takeRows,
  triggers,
  workspaces,
} from "../db/schema.ts";
import type { FieldSchema } from "../data/fields.ts";
import { type Filter, queryProblem } from "../data/query.ts";
import { fieldSchemas, whereOf } from "../data/rows.ts";
import { inScope as tableInScope, markOf, mayOpenTable, tableMark } from "../data/table-access.ts";
import { newId } from "../ids.ts";
import { errorCode } from "../log.ts";
import { notHeld } from "../workspace/gate.ts";
import { tableScope } from "../platform/rights.ts";
import { type Candidate as Matched, type HarnessFacts, mayMatch, ModelRule } from "../models/match.ts";
import { availableNow, ruleCandidates } from "../models/resolve.ts";
import { placementFor, type RunFacts } from "../runners/grants.ts";
import { harnessServes, holdsRun, servedFor, serves } from "../runners/serves.ts";
import type { Payable } from "../spending/own-key.ts";
import { spentBudgets, triggerHold } from "../spending/trigger-hold.ts";
import { meter, spanEvent } from "../telemetry/index.ts";
import { recordAudit } from "../audit/record.ts";
import { accessHeld, recordedName, standing, stands } from "../triggers/access.ts";
import { accessBack, waitForAccess } from "../triggers/access-wait.ts";
import type { TriggerConfig } from "../triggers/model.ts";
import { EngineError, STOPPED } from "./errors.ts";
import { eventOutputs } from "./job-def.ts";
import { anyMarked, rowWriters, stillIn } from "./row-writers.ts";
import { automationsHeld, triggerOnHold } from "./discovery.ts";
import { hourRoom } from "./kept-input.ts";
import { newRoot } from "./roots.ts";
import { markManagersOnly } from "./managers-mark.ts";
import type { JobInput } from "./engine.ts";
import { lockRoot } from "./step-rows.ts";
import { picked } from "./discovery.ts";

// Take next: a table trigger whose table is a work list. A row waits while it has changed, by anyone but the trigger's own
// agent, since the list's last decision on it (`take_rows`: taken, dropped, declined, done), or has had none; when the
// agent's harness has a free place nothing is queued for, the best waiting row is taken (`takeOn`) and its one Job made.
// What waits is read from the rows as they are, by their versions (`rows.version`), never from the order changes came
// in. Order: priority within a table, then a person's own subscription before API money, then the longest waiting.
// An agent on a fixed model takes its harness's places; one whose "Match tags" rule places it takes a place of any
// harness of its workspace the rule chooses for its next Job now (`ruleCandidates`), checked again as the row is claimed,
// and its Job runs there (its step pinned, as a rule step's first start pins it).

type TriggerRow = typeof triggers.$inferSelect;
/** A connection a rule matched, with its harness's runner and mode as the match read them. */
type Connection = Matched & { runnerId: string | null; bypass: boolean };
export type Billing = "subscription" | "api";
/** What of a trigger says what waits on its list. */
type ListOf = Pick<TriggerRow, "id" | "agentId" | "config">;

const counts = meter("engine");

/** Whether the trigger takes rows one by one (Take next) rather than starting a Job per change. */
export const takes = (trigger: { config: TriggerConfig }): boolean => trigger.config.kind === "primitive" && !!trigger.config.take;

/** The row's entry on the list: its last decision, none if it had none. */
const entryOn = (triggerId: string) => and(eq(takeRows.triggerId, triggerId), eq(takeRows.rowId, rowsTable.id));

/**
 * The row's changes (as `e`) since the list's last decision on it, every one without a decision, but a Job of the
 * trigger's own agent's (`actor_agent_id`, kept when retention deletes the Job): a Job writing its own row doesn't put it back.
 */
const sinceDecision = (agentId: string) => sql`e.table_id = ${rowsTable.tableId} and e.row_id = ${rowsTable.id}
  and (${takeRows.version} is null or e.row_version > ${takeRows.version})
  and e.actor_agent_id is distinct from ${agentId}`;

/** Whether the entry's row is taken now: by a Job still going (one that ended is closed at the next pick, `closeEnded`). */
const takenNow = sql`(${takeRows.state} = 'taken' and exists (select 1 from ${runs} j where j.id = ${takeRows.runId} and j.status in ('running', 'waiting')))`;

/** Whether the row waits on the list: put back by hand, or changed since its last decision (`sinceDecision`), not taken now. */
const waits = (agentId: string) =>
  sql`(${takeRows.state} = 'waiting' or (not coalesce(${takenNow}, false)
    and exists (select 1 from ${events} e where ${sinceDecision(agentId)})))`;

/** Whether a list's entry's row waits on it now, by the pick's own rule (`waits`): its row joined, as `rowsTable`. */
export const waitsNow = waits;

/** Since when it waits: put back by hand, since then; otherwise since its first change after its last decision. */
const waitingSinceOf = (agentId: string) =>
  sql<Date>`case when ${takeRows.state} = 'waiting' then ${takeRows.waitingSince}
    else (select min(e.created_at) from ${events} e where ${sinceDecision(agentId)}) end`;

/** The list's waiting rows that match its conditions now, as `where` over `rows` joined to their entries; null when its conditions no longer fit its table. */
async function waitingWhere(tx: Db | Tx, trigger: ListOf): Promise<{ where: SQL; fields: FieldSchema[]; tableId: string } | null> {
  const config = trigger.config;
  if (config.kind !== "primitive" || !config.take) return null;
  const fields = await fieldSchemas(tx, config.tableId);
  // Conditions its table no longer fits (a field deleted or retyped) match nothing, as a change trigger's start nothing.
  if (config.conditions && queryProblem({ filters: config.conditions, sort: [] }, fields)) return null;
  const where = and(eq(rowsTable.tableId, config.tableId), waits(trigger.agentId), config.conditions ? whereOf(fields, config.conditions) : undefined)!;
  return { where, fields, tableId: config.tableId };
}

/** The rows that wait on a Take next trigger, for its hold: how many match now, and since when the oldest. */
export async function takeWaiting(db: Db | Tx, trigger: ListOf): Promise<{ n: number; oldest: Date | null }> {
  const of = await waitingWhere(db, trigger);
  if (!of) return { n: 0, oldest: null };
  const [waiting] = await db
    .select({ n: count(), oldest: sql<Date | null>`min(${waitingSinceOf(trigger.agentId)})` })
    .from(rowsTable)
    .leftJoin(takeRows, entryOn(trigger.id))
    .where(of.where);
  return { n: waiting!.n, oldest: waiting!.oldest === null ? null : new Date(waiting!.oldest) };
}

/** A row's state on a list now: waiting when it waits (whether it matches or not), else its last decision; none without either. */
export async function listState(db: Db | Tx, trigger: ListOf, rowId: string): Promise<(typeof takeRows.$inferSelect)["state"] | undefined> {
  const [row] = await db
    .select({ state: takeRows.state, waits: sql<boolean>`${waits(trigger.agentId)}` })
    .from(rowsTable)
    .leftJoin(takeRows, entryOn(trigger.id))
    .where(eq(rowsTable.id, rowId));
  if (!row) return undefined;
  return row.waits ? "waiting" : (row.state ?? undefined);
}

/** Decisions written per statement: its parameters are bounded. */
const DECIDE_CHUNK = 500;

/**
 * Drops what waits on a Take next trigger, its trigger locked: each row's decision is `stopped` at its version now, so
 * only a change after this one puts it back, whatever changes came before or are still to be matched. How many.
 */
export async function dropTakeWaiting(tx: Tx, trigger: ListOf, workspaceId: string): Promise<number> {
  const of = await waitingWhere(tx, trigger);
  if (!of) return 0;
  const found = await tx.select({ id: rowsTable.id, version: rowsTable.version }).from(rowsTable).leftJoin(takeRows, entryOn(trigger.id)).where(of.where);
  let dropped = 0;
  for (let i = 0; i < found.length; i += DECIDE_CHUNK) {
    const gone = await tx
      .insert(takeRows)
      .values(
        found.slice(i, i + DECIDE_CHUNK).map((r) => ({
          id: newId("take"),
          triggerId: trigger.id,
          workspaceId,
          tableId: of.tableId,
          rowId: r.id,
          state: "stopped" as const,
          version: r.version,
          waitingSince: sql`now()`,
        })),
      )
      .onConflictDoUpdate({
        target: [takeRows.triggerId, takeRows.rowId],
        set: { state: "stopped", version: sql`excluded.version`, waitingSince: sql`now()`, runId: null, eventId: null, takenAt: null, declinedJobId: null },
        setWhere: sql`not ${takenNow}`,
      })
      .returning({ rowId: takeRows.rowId });
    dropped += gone.length;
  }
  return dropped;
}

/** Puts a row whose Job failed or was stopped (or that was dropped) back on its list, waiting from now: whether it was so. */
export async function takeAgain(tx: Tx, triggerId: string, rowId: string): Promise<boolean> {
  const back = await tx
    .update(takeRows)
    .set({ state: "waiting", waitingSince: sql`now()` })
    // A row deleted since is not put back: nothing would take it, and the list would keep offering it.
    .where(
      and(
        eq(takeRows.triggerId, triggerId),
        eq(takeRows.rowId, rowId),
        inArray(takeRows.state, ["failed", "stopped"]),
        sql`exists (select 1 from ${rowsTable} where ${rowsTable.id} = ${takeRows.rowId})`,
      ),
    )
    .returning({ rowId: takeRows.rowId });
  return back.length > 0;
}

/**
 * How many rows of a table would wait on a list switched to Take next, with no decision yet: those of the workspace a
 * change names, among those that match the conditions now.
 */
export async function wouldList(db: Db | Tx, tableId: string, conditions: Filter[] | undefined, workspaceId: string): Promise<number> {
  const fields = await fieldSchemas(db, tableId);
  if (conditions && queryProblem({ filters: conditions, sort: [] }, fields)) return 0;
  const [listed] = await db
    .select({ n: count() })
    .from(rowsTable)
    .innerJoin(tables, and(eq(tables.id, rowsTable.tableId), eq(tables.workspaceId, workspaceId)))
    .where(
      and(
        eq(rowsTable.tableId, tableId),
        sql`exists (select 1 from ${events} e where e.workspace_id = ${workspaceId} and e.table_id = ${tableId} and e.row_id = ${rowsTable.id})`,
        conditions ? whereOf(fields, conditions) : undefined,
      ),
    );
  return listed!.n;
}

/**
 * Forgets a list's decisions as it leaves Take next or its table: back on Take next, its table's rows wait as they are
 * then. A taken row's entry stays while its Job goes on (one ended is gone too), so it isn't taken twice.
 */
export async function clearList(tx: Tx, triggerId: string): Promise<void> {
  // What its last pick decided was of the list as it was.
  await tx.delete(takeDecisions).where(eq(takeDecisions.triggerId, triggerId));
  await tx.delete(takeRows).where(and(eq(takeRows.triggerId, triggerId), sql`not ${takenNow}`));
}

/**
 * The entries of this harness's lists whose Job has ended, closed as it ended: done, failed or stopped, at the version
 * it was taken at, so a change made meanwhile by anyone else puts it back; one whose row is gone, deleted. Read at use:
 * no end path keeps it in sync.
 */
async function closeEnded(tx: Tx, triggerIds: string[]): Promise<void> {
  if (triggerIds.length === 0) return;
  const ended = and(
    inArray(takeRows.triggerId, triggerIds),
    eq(takeRows.state, "taken"),
    sql`not exists (select 1 from ${runs} where ${runs.id} = ${takeRows.runId} and ${runs.status} in ('running', 'waiting'))`,
  );
  await tx.delete(takeRows).where(and(ended, sql`not exists (select 1 from ${rowsTable} where ${rowsTable.id} = ${takeRows.rowId})`));
  await tx
    .update(takeRows)
    .set({
      state: sql`case
        when (select ${runs.status} from ${runs} where ${runs.id} = ${takeRows.runId}) = 'succeeded' then 'done'
        when (select ${runs.error} from ${runs} where ${runs.id} = ${takeRows.runId}) = ${STOPPED} then 'stopped'
        else 'failed' end`,
    })
    .where(ended);
}

/** How a priority field orders rows, lowest first: a number highest first, a single choice by its place in the list. */
export function rankOf(field: FieldSchema | undefined): SQL {
  if (field?.type === "number") return sql`-((${rowsTable.values} ->> ${field.id})::numeric)`;
  if (field?.type === "single-select" && field.choices.length > 0)
    return sql`array_position(array[${sql.join(
      field.choices.map((c) => sql`${c.id}`),
      sql`, `,
    )}]::text[], ${rowsTable.values} ->> ${field.id})`;
  return sql`null::numeric`;
}

/** Why a priority field can't order a table's rows, or null: it must be one of its number or single-choice fields. */
export function priorityProblem(fields: FieldSchema[], priorityFieldId: string | undefined): "triggers.priorityField" | null {
  if (priorityFieldId === undefined) return null;
  const field = fields.find((f) => f.id === priorityFieldId);
  return field && (field.type === "number" || field.type === "single-select") ? null : "triggers.priorityField";
}

/** A trigger's best waiting row, as the pick orders it now, among those that still match; none when nothing waits. */
export type Task = {
  triggerId: string;
  /** A rule list's: the connection its rule chose for the row's Job on this harness. */
  connection?: Connection;
  tableId: string;
  priorityFieldId: string | null;
  billing: Billing;
  rowId: string;
  rank: number | null;
  waitingSince: Date;
};

/**
 * A row none of whose changes waits to be matched: one still unmatched, a paused chain's above all, may be in the values a
 * Job would be given, so the row waits until it is matched.
 */
const settled = (tableId: string, rowId: SQL) =>
  sql`not exists (select 1 from ${events} u where u.table_id = ${tableId} and u.row_id = ${rowId} and u.processed_at is null)`;

/**
 * Whether the row holds a value a Job wrote, no later change replacing it, whose chain is in this state: such a value is
 * still of that Job's chain, whatever change came after. A person's own values are theirs, whatever came of the Jobs they
 * started.
 */
function carriesChain(tableId: string, rowId: SQL, state: "paused" | "stopped"): SQL {
  return sql`exists (select 1 from ${events} d join ${roots} r on r.id = d.root_id
    where d.table_id = ${tableId} and d.row_id = ${rowId} and d.actor_run_id is not null and r.state = ${state} and ${stillIn})`;
}

/** The row's latest change, by version: the one whose chain its Job goes on. */
const latestFirst = [sql`${events.rowVersion} desc nulls last`, desc(events.createdAt), desc(events.id)];

/** Of the row as it is now, read with its values: whether a Job whose values it holds is a managers' record, and those Jobs. */
function heldBy(tableId: string, rowId: string) {
  const now = rowWriters({ now: { tableId, rowId } });
  return {
    marked: sql<boolean>`${anyMarked(now)}`,
    writers: sql<string[]>`coalesce((select jsonb_agg(w) from ${now} as x(w)), '[]'::jsonb)`,
  };
}

/** A waiting row of a list, in the pick's order. */
export type Waiting = { rowId: string; waitingSince: Date; rank: number | null };

/**
 * The list's waiting rows that may be taken now, in the order the pick takes them: those that wait and match its
 * conditions (`waitingWhere`), whose chain isn't paused, by priority (lowest rank first, empty last), then the longest
 * waiting, then the row id. The one ordering the pick and the shown list both read. Null when its conditions no longer
 * fit its table.
 */
/**
 * A row whose latest change's chain is paused waits for its Approval, and holds no place in the pick; so does one holding a
 * value a paused Job wrote: passed over at each pick, it would keep the rows behind it waiting.
 */
function unpaused(tableId: string): SQL {
  return and(
    sql`coalesce((select r.state from ${events} e left join ${runs} w on w.id = e.actor_run_id
      join ${roots} r on r.id = coalesce(e.root_id, w.root_id)
      where e.table_id = ${tableId} and e.row_id = ${rowsTable.id}
      order by e.row_version desc nulls last, e.created_at desc, e.id desc limit 1), '') <> 'paused'`,
    sql`not ${carriesChain(tableId, sql`${rowsTable.id}`, "paused")}`,
  )!;
}

/** Since when the longest-waiting row of a list's order (`waitingInOrder`) has waited, all its rows counted: none without any. */
export async function oldestWaiting(db: Db | Tx, trigger: ListOf): Promise<Date | null> {
  const of = await waitingWhere(db, trigger);
  if (!of) return null;
  const [row] = await db
    .select({ oldest: sql<Date | null>`min(${waitingSinceOf(trigger.agentId)})` })
    .from(rowsTable)
    .leftJoin(takeRows, entryOn(trigger.id))
    .where(and(of.where, unpaused(of.tableId)));
  return row?.oldest ? new Date(row.oldest) : null;
}

export async function waitingInOrder(
  tx: Db | Tx,
  trigger: ListOf,
  { skip = [], limit, settledOnly = false }: { skip?: string[]; limit: number; settledOnly?: boolean },
): Promise<{ rows: Waiting[]; priorityFieldId: string | null } | null> {
  const config = trigger.config;
  if (config.kind !== "primitive" || !config.take) return null;
  const of = await waitingWhere(tx, trigger);
  if (!of) return null;
  const priority = priorityProblem(of.fields, config.take.priorityFieldId) ? undefined : of.fields.find((f) => f.id === config.take!.priorityFieldId);
  const rank = rankOf(priority);
  const since = waitingSinceOf(trigger.agentId);
  const rowId = sql`${rowsTable.id}`;
  const rows = await tx
    .select({ rowId: rowsTable.id, waitingSince: since, rank: sql<string | null>`${rank}` })
    .from(rowsTable)
    .leftJoin(takeRows, entryOn(trigger.id))
    .where(
      and(
        of.where,
        // The pick passes over a row with a change still to match; the shown list keeps its place.
        settledOnly ? settled(of.tableId, rowId) : undefined,
        unpaused(of.tableId),
        skip.length
          ? sql`${rowsTable.id} not in (${sql.join(
              skip.map((id) => sql`${id}`),
              sql`, `,
            )})`
          : undefined,
      ),
    )
    .orderBy(sql`${rank} asc nulls last`, sql`${since} asc nulls last`, asc(rowsTable.id))
    .limit(limit);
  return {
    priorityFieldId: priority?.id ?? null,
    rows: rows.map((r) => ({ rowId: r.rowId, waitingSince: new Date(r.waitingSince), rank: r.rank === null ? null : Number(r.rank) })),
  };
}

async function bestOf(tx: Tx, trigger: TriggerRow, billing: Billing, skip: string[], connection?: Connection): Promise<Task | null> {
  const found = await waitingInOrder(tx, trigger, { skip, limit: 1, settledOnly: true });
  const row = found?.rows[0];
  if (!found || !row || trigger.config.kind !== "primitive") return null;
  return {
    triggerId: trigger.id,
    tableId: trigger.config.tableId,
    priorityFieldId: found.priorityFieldId,
    billing,
    ...row,
    ...(connection ? { connection } : {}),
  };
}

/**
 * Whether `a` goes before `b`: priority first, compared only within one table and column (a "High" of one table and a
 * "3" of another say nothing of each other); then a person's own subscription before API money; then the longest
 * waiting; then the row id, so every picker agrees.
 */
export function before(a: Task, b: Task): boolean {
  if (a.tableId === b.tableId && a.priorityFieldId === b.priorityFieldId && a.rank !== b.rank) {
    if (a.rank === null) return false;
    if (b.rank === null) return true;
    return a.rank < b.rank;
  }
  if (a.billing !== b.billing) return a.billing === "subscription";
  if (a.waitingSince.getTime() !== b.waitingSince.getTime()) return a.waitingSince < b.waitingSince;
  return a.rowId < b.rowId;
}

/**
 * The lists' best tasks, the best of them: first each priority column's (a table's, by `before`), then across them, where
 * `before` compares by billing and age only. Read in any order, the same one wins: three lists, two on one column, can't
 * have their winner turn on the order they're read.
 */
export function bestCandidate<C extends { task: Task | null }>(candidates: Iterable<C>): C | undefined {
  const perColumn = new Map<string, C>();
  for (const c of candidates) {
    if (!c.task) continue;
    const key = `${c.task.tableId}:${c.task.priorityFieldId}`;
    const other = perColumn.get(key);
    if (!other || before(c.task, other.task!)) perColumn.set(key, c);
  }
  let best: C | undefined;
  for (const c of perColumn.values()) if (!best || before(c.task!, best.task!)) best = c;
  return best;
}

/** How the trigger's Job would be paid for: on a person's own subscription, or with the workspace's API money. */
async function billingOf(tx: Tx, trigger: TriggerRow, harness: { kind: string; runnerId: string | null }, workspaceId: string): Promise<Billing> {
  // An agent on a fixed model: its harness's placement for the trigger's Job (a rule list's is its rule's choice, `placeByRule`).
  if (!harness.runnerId) return "api";
  const run: RunFacts = {
    source: "agent",
    cause: null,
    trigger: { type: "event", eventId: "", outputs: {} },
    ownerId: trigger.ownerId,
    workspaceId,
    triggerId: trigger.id,
    workflowId: null,
  };
  return (await placementFor(tx, run, { kind: harness.kind, runnerId: harness.runnerId })).kind === "workspace" ? "api" : "subscription";
}

/** The harnesses whose agents have a Take next trigger on, of `allowed` organizations (null: every one). */
export async function harnessesWithLists(db: Db | Tx, allowed: string[] | null): Promise<string[]> {
  // shortcut: every list on is picked from at each tick, as what waits is read from its rows; keep a "may have waiting" mark if that costs.
  // An agent's own harness, on a fixed model; any harness of its workspace, when its rule places it.
  const found = await db
    .selectDistinct({ id: harnesses.id })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .innerJoin(workspaces, eq(workspaces.id, agents.workspaceId))
    .innerJoin(
      harnesses,
      or(and(isNull(agents.modelRule), eq(harnesses.id, agents.harnessId)), and(isNotNull(agents.modelRule), eq(harnesses.workspaceId, agents.workspaceId))),
    )
    .where(
      and(
        eq(triggers.kind, "primitive"),
        picked,
        eq(triggers.takes, true),
        // A held workspace writes nothing until it is released (`workspace/gate.ts`).
        notHeld(workspaces.id),
        allowed === null ? undefined : allowed.length ? inArray(workspaces.organizationId, allowed) : sql`false`,
      ),
    )
    .orderBy(harnesses.id);
  return found.map((r) => r.id);
}

/**
 * A harness's places as a pick counts them, in one statement, so in one snapshot (a Job that starts meanwhile is either
 * working or starting, never neither): working, steps queued for one, Jobs taken from a list bound for it (its own agent's,
 * or pinned to it by a rule) that hold none yet, and Jobs this tick made before its picks (not started until its end).
 * Free: none while anything is queued, a person's chat, a resume or a Job made otherwise going first.
 */
async function placesOf(
  tx: Tx,
  harnessId: string,
  madeThisTick: string[],
): Promise<{ maxWorking: number; working: number; queued: number; starting: number; fresh: number; free: number }> {
  const made = madeThisTick.length
    ? sql.join(
        madeThisTick.map((id) => sql`${id}`),
        sql`, `,
      )
    : sql`null`;
  // One row whatever: a harness gone since it was read has no place.
  const result = await tx.execute(sql`
    select
      h.id, h.kind, h.permission_mode as "permissionMode", h.model,
      coalesce(h.max_working, 0) as "maxWorking",
      (select count(*) from ${stepRuns} where ${stepRuns.harnessId} = h.id and ${stepRuns.working})::int as working,
      -- A rule step queued on several harnesses names only its first in harness_id: it waits here too (slots.ts, hand).
      (select count(*) from ${stepRuns} where (${stepRuns.harnessId} = h.id
        or ${stepRuns.candidates} @> ${JSON.stringify([{ harnessId }])}::jsonb) and ${stepRuns.queuedAt} is not null)::int as queued,
      -- A Job taken by an earlier pick whose step on this harness hasn't begun counts as one: pickers one after the other never overfill.
      (select count(*) from ${takeRows} t where t.workspace_id = h.workspace_id and t.state = 'taken'
        and exists (select 1 from ${stepRuns} s where s.run_id = t.run_id and s.harness_id = h.id
          and s.status = 'pending' and not s.working and s.queued_at is null)
        -- A root paused for an Approval doesn't start its step until approved (\`rootGoing\`): it holds no place meanwhile.
        and not exists (select 1 from ${runs} r join ${roots} o on o.id = r.root_id where r.id = t.run_id and o.state <> 'going'))::int as starting,
      -- A Job made this tick for this harness (a workflow's step has no snapshot: fixed).
      (select count(distinct s.run_id) from ${stepRuns} s join ${runs} r on r.id = s.run_id where s.run_id in (${made}) and s.harness_id = h.id
        and not (s.matched is null and coalesce(r.snapshot ? 'modelRule', false)))::int as fixed,
      -- A rule Job not placed yet (its step not pinned) may start on any harness of its workspace its rule could match: the rules, read below.
      (select coalesce(jsonb_agg(r.snapshot -> 'modelRule'), '[]') from ${runs} r where r.id in (${made}) and r.workspace_id = h.workspace_id
        and r.snapshot ? 'modelRule' and exists (select 1 from ${stepRuns} s where s.run_id = r.id and s.harness_id is not null and s.matched is null)) as rules
    from (select 1) one left join ${harnesses} h on h.id = ${harnessId}`);
  const row = (
    result as unknown as {
      rows: (Record<"maxWorking" | "working" | "queued" | "starting" | "fixed", number> & {
        id: string | null;
        kind: HarnessFacts["kind"];
        permissionMode: string | null;
        model: string | null;
        rules: unknown[];
      })[];
    }
  ).rows[0]!;
  const harness = { id: row.id ?? "", kind: row.kind, bypass: row.permissionMode === "bypassPermissions", model: row.model };
  // shortcut: a rule this server can't read holds a place everywhere, as before it was read; reading it strictly would free a place it may take.
  // A harness gone has no rules (none of its workspace): nothing is counted.
  const fresh =
    Number(row.fixed) +
    row.rules.filter((r) => {
      const rule = ModelRule.safeParse(r);
      return !rule.success || mayMatch(rule.data, harness);
    }).length;
  const [maxWorking, working, queued, starting] = [Number(row.maxWorking), Number(row.working), Number(row.queued), Number(row.starting)];
  return { maxWorking, working, queued, starting, fresh, free: queued > 0 ? 0 : maxWorking - working - starting - fresh };
}

/** The Job a rule list would make now, as its placement and plan limits read it (`ruleCandidates`, `triggerHold`). */
function ruleRun(trigger: TriggerRow, workspaceId: string): RunFacts {
  return {
    source: "agent",
    cause: null,
    trigger: { type: "event", eventId: "", outputs: {} },
    ownerId: trigger.ownerId,
    workspaceId,
    triggerId: trigger.id,
    workflowId: null,
  };
}

/**
 * Where a rule list's next Job runs now, as `resolveRule` would choose for it: the first connection its rule matches that
 * is available (its harness online with a place, its plan and budget not holding it, its tools placed there), or none,
 * with every one it matches. A rule that pays with the owner's subscription alone never comes to API money: its rows wait.
 */
async function placeByRule(
  tx: Tx,
  trigger: TriggerRow,
  rule: ModelRule,
  workspaceId: string,
  { online, free, now }: { online: (runnerId: string) => boolean; free: (harnessId: string) => Promise<boolean>; now: Date },
): Promise<{ chosen: Connection | undefined; all: Connection[] }> {
  const toolIds = (await skillsAndTools(tx, trigger.agentId)).tools.map((t) => t.toolId);
  const held = (await spentBudgets(tx, trigger, workspaceId, now)).length > 0;
  const all = await ruleCandidates(tx, ruleRun(trigger, workspaceId), rule, { toolIds, online, held, free });
  return { chosen: all.find((c) => !c.blocked), all };
}

/** Whether a fixed list's next Job would be served on `harness` and held by its runner, read as it will be once made. */
async function servesList(
  tx: Tx,
  harness: Payable & {
    ownerId: string | null;
    workspaceId: string;
    runnerId: string | null;
    runner: { access: string; ownerId: string | null } | null;
  },
  trigger: TriggerRow,
): Promise<boolean> {
  const facts = ruleRun(trigger, harness.workspaceId);
  const { runner } = harness;
  const person = openToAll(harness) && (!runner || openToAll(runner)) ? null : await servedFor(tx, facts);
  if (!(await harnessServes(tx, harness, facts, person)) || (runner && !serves(runner, person))) return false;
  return !harness.runnerId || holdsRun(tx, facts, harness.runnerId);
}

/** Why a rule list's rows wait when its rule chooses no connection now, in a list's words. */
function ruleWaits(all: Connection[], queued: boolean): TakeOutcome {
  // A place freeing on a busy one takes it: waiting for a place says it.
  if (all.some((c) => c.blocked === "busy")) return queued ? "queued" : "full";
  // Signed out, offline, at a plan limit, or nothing matched: it can't take these rows now, and goes on by itself once it can.
  // (Every connection held by a budget is the trigger's budget hold, `triggerHold`, read before.)
  return "refused";
}

/** Rows of one list a pick passes over (locked elsewhere, their chain paused) before it leaves that list to the next pick. */
const MAX_PASSED = 20;

type Candidate = { trigger: TriggerRow; task: Task | null; skip: string[]; billing: Billing; rule: ModelRule | null; stale: number };

/**
 * Takes the next rows of the lists this harness serves, one per free place nothing is queued for, each with its one
 * Job, in this transaction: its agents' on a fixed model, and those of its workspace whose rule chooses it now. Pickers
 * of one harness run one after the other (an advisory lock: no row of the lock order is held across the Jobs' creation);
 * pickers of two harnesses serving one rule list each take its trigger's lock to claim a row of it, never waiting for it:
 * an entry moves from waiting to taken under that lock in the transaction that makes its Job, so no row is taken twice,
 * and a refusal or an error leaves it waiting. `online`: the runners this process sees. Returns the Jobs made.
 */
export async function takeOn(
  tx: Tx,
  harnessId: string,
  createJob: (sp: Tx, input: JobInput) => Promise<string>,
  now: Date,
  { madeThisTick = [], online = () => true }: { madeThisTick?: string[]; online?: (runnerId: string) => boolean } = {},
): Promise<string[]> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:take:${harnessId}`}))`);
  const [harness] = await tx
    .select({
      id: harnesses.id,
      kind: harnesses.kind,
      runnerId: harnesses.runnerId,
      maxWorking: harnesses.maxWorking,
      workspaceId: harnesses.workspaceId,
      access: harnesses.access,
      ownerId: harnesses.ownerId,
      type: harnesses.type,
      apiKeySealed: harnesses.apiKeySealed,
      runner: { access: runners.access, ownerId: runners.ownerId },
    })
    .from(harnesses)
    .leftJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(eq(harnesses.id, harnessId));
  if (!harness) return [];
  const all = await tx
    // On hold itself or with every automation of its workspace (`triggerOnHold`): its list takes nothing.
    .select({ trigger: triggers, rule: agents.modelRule, held: sql<boolean>`${triggerOnHold}` })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(
      and(
        or(and(eq(agents.harnessId, harnessId), isNull(agents.modelRule)), and(eq(agents.workspaceId, harness.workspaceId), isNotNull(agents.modelRule))),
        eq(triggers.kind, "primitive"),
        eq(triggers.takes, true),
        standing(tx),
      ),
    );
  // A list turned off closes its ended Jobs' entries too, while retention hasn't deleted them.
  await closeEnded(
    tx,
    all.map((l) => l.trigger.id),
  );
  const lists = all.filter((l) => l.trigger.enabled);
  const listed = lists.map((l) => l.trigger);
  const places = await placesOf(tx, harnessId, madeThisTick);
  const use = { working: places.working, queued: places.queued };
  // A runner this process doesn't see starts nothing: a Job taken now would wait for it, ahead of rows that come meanwhile.
  const away = harness.runnerId !== null && !online(harness.runnerId);
  let free = away ? 0 : places.free;
  // Whether a harness has a place for a rule list's Job: this one's as this pick takes them, another's as its own pick counts them.
  const freeOf = async (id: string): Promise<boolean> => (id === harnessId ? free > 0 : (await placesOf(tx, id, madeThisTick)).free > 0);
  const taken: string[] = [];
  // Each list's best task, and the rows of it passed over in this pick (locked elsewhere, refused).
  const candidates = new Map<string, Candidate>();
  // What this pick decided for each list, for its list to say why its rows wait (`take_decisions`).
  const decided = new Map<string, { outcome: TakeOutcome; until?: Date }>();
  for (const { trigger, rule, held } of lists) {
    if (held) {
      decided.set(trigger.id, { outcome: "held" });
      continue;
    }
    // Its owner, still here, may no longer open it or its agent: its rows wait for access back, and they are told (`triggers/access-wait.ts`).
    const lost = await accessHeld(tx, trigger);
    if (lost) {
      await waitForAccess(tx, trigger, lost, now);
      decided.set(trigger.id, { outcome: "held" });
      continue;
    }
    await accessBack(tx, trigger, now);
    if ((await hourRoom(tx, trigger, now)) <= 0) {
      decided.set(trigger.id, { outcome: "cap" });
      continue;
    }
    const hold = await triggerHold(tx, trigger, now);
    if (hold) {
      decided.set(trigger.id, { outcome: "budget", until: hold.until });
      continue;
    }
    if (rule) {
      // A rule list goes where its rule chooses: here, it is this pick's; elsewhere, that harness's pick's, which says
      // why it waits. Nothing available, every harness it matches says why.
      const { chosen, all } = await placeByRule(tx, trigger, rule, harness.workspaceId, { online, free: freeOf, now });
      if (chosen?.harnessId === harnessId) {
        const billing: Billing = chosen.billing === "user" ? "subscription" : "api";
        candidates.set(trigger.id, { trigger, billing, rule, skip: [], stale: 0, task: await bestOf(tx, trigger, billing, [], chosen) });
      } else if (!chosen && (all.length === 0 || all.some((c) => c.harnessId === harnessId)))
        decided.set(trigger.id, { outcome: ruleWaits(all, use.queued > 0) });
      continue;
    }
    // No free place: nothing is read of any list (each read ranks its rows); a list that has none waiting says nothing of it.
    if (free <= 0) {
      decided.set(trigger.id, { outcome: away ? "refused" : use.queued > 0 ? "queued" : "full" });
      continue;
    }
    // Asked before any row is claimed, as a rule list's match asks (`ruleCandidates`): a Job this harness or its runner
    // won't serve or hold (`runners/serves.ts`) would only fail at its start.
    if (!(await servesList(tx, harness, trigger))) {
      decided.set(trigger.id, { outcome: "refused" });
      continue;
    }
    const billing = await billingOf(tx, trigger, harness, harness.workspaceId);
    candidates.set(trigger.id, { trigger, billing, rule: null, skip: [], stale: 0, task: await bestOf(tx, trigger, billing, []) });
  }
  while (free > 0) {
    const best = bestCandidate(candidates.values());
    if (!best?.task) break;
    const result = await takeOne(tx, best.trigger, best.task, { harnessId, createJob, now, skip: best.skip, online, madeThisTick });
    // Another harness's pick is claiming a row of it: this one leaves the list to it, and says nothing of it.
    if (result === "locked") {
      candidates.delete(best.trigger.id);
      continue;
    }
    // Nothing of this list can go now (its room, its scope, its rule's choice): it waits for the next pick; and a few rows passed over at most.
    if (result === "trigger" || (result === "row" && best.skip.push(best.task.rowId) >= MAX_PASSED) || (result === "stale" && ++best.stale >= MAX_PASSED)) {
      if (!decided.has(best.trigger.id)) decided.set(best.trigger.id, { outcome: "refused" });
      candidates.delete(best.trigger.id);
      continue;
    }
    if (typeof result === "object") {
      taken.push(result.runId);
      decided.set(best.trigger.id, { outcome: "took" });
      free--;
    }
    // The list's best row again, as it is now: a priority changed since, the row it gives goes first.
    if (free > 0) best.task = await bestOf(tx, best.trigger, best.billing, best.skip, best.task.connection);
  }
  for (const c of candidates.values())
    if (!decided.has(c.trigger.id)) decided.set(c.trigger.id, { outcome: !c.task ? "empty" : use.queued > 0 ? "queued" : "full" });
  // In a savepoint: a trigger deleted since it was listed fails its row's key: this pick goes unrecorded (the next records it), and its Jobs stay.
  if (decided.size > 0)
    await tx
      .transaction(async (sp) => {
        await sp
          .insert(takeDecisions)
          .values(
            [...decided].map(([triggerId, d]) => ({
              triggerId,
              workspaceId: harness.workspaceId,
              outcome: d.outcome,
              until: d.until ?? null,
              places: harness.maxWorking,
              // Places in use once this pick is done: the ones it took, and Jobs made but not yet started, are no idle capacity.
              working: Math.min(harness.maxWorking, use.working + places.starting + places.fresh + taken.length),
              decidedAt: now,
            })),
          )
          .onConflictDoUpdate({
            target: takeDecisions.triggerId,
            set: {
              outcome: sql`excluded.outcome`,
              until: sql`excluded.until`,
              places: sql`excluded.places`,
              working: sql`excluded.working`,
              decidedAt: sql`excluded.decided_at`,
            },
          });
      })
      .catch((err: unknown) => {
        if (errorCode(err) !== "23503") throw err;
      });
  spanEvent("engine.take", { "dispand.harness.id": harnessId, "dispand.take.lists": listed.length, "dispand.take.picked": taken.length });
  return taken;
}

/** What a claim needs of its pick: its harness, how it makes a Job, the rows of the list it passed over, the runners seen and the Jobs this tick made. */
type Claim = {
  harnessId: string;
  createJob: (sp: Tx, input: JobInput) => Promise<string>;
  now: Date;
  skip: string[];
  online: (runnerId: string) => boolean;
  madeThisTick: string[];
};

/** Whether a locked list makes nothing now: on hold, its owner waiting for access back, capped or held by a budget. */
async function heldNow(tx: Tx, current: typeof triggers.$inferSelect, now: Date): Promise<boolean> {
  return (
    !!current.heldAt ||
    (await automationsHeldOf(tx, current.id)) ||
    !!(await accessHeld(tx, current)) ||
    (await hourRoom(tx, current, now)) <= 0 ||
    !!(await triggerHold(tx, current, now))
  );
}

/**
 * Takes one task, in the order a change's fire takes its locks: the root of the row's latest change (its writer's chain:
 * a declined chain makes nothing, a paused one waits), the agent shared, the trigger, then the row read with its version,
 * its table's mark and whether it still waits and matches, in one statement. Then the trigger's room and the agent's right
 * to open the table are checked now, and in a savepoint the entry is taken at that version and the Job made, its fire
 * counted. A rule list's placement is resolved again under these locks, and its Job's step pinned to what it chose once
 * `availableNow` finds it still available for that step. `row`: this row can't go now, the next may; `trigger`: nothing of
 * this list can; `locked`: another pick is claiming a row of it; `stale`: the list's best row is another one now.
 */
async function takeOne(
  tx: Tx,
  trigger: TriggerRow,
  task: Task,
  { harnessId, createJob, now, skip, online, madeThisTick }: Claim,
): Promise<{ runId: string } | "row" | "trigger" | "locked" | "stale"> {
  const rowId = sql`${task.rowId}`;
  // The row's version before its chain is checked: a decline is recorded at it, so a change made meanwhile (a person
  // replacing the declined values, say) is above it and puts the row back for the next pick to check again.
  const [checked] = await tx
    .select({ version: rowsTable.version, workspaceId: tables.workspaceId })
    .from(rowsTable)
    .innerJoin(tables, eq(tables.id, rowsTable.tableId))
    .where(eq(rowsTable.id, task.rowId));
  if (!checked) return "row";
  // Under the trigger's lock, as a claim is (roots, then the trigger): one switched off Take next, off, or to another table
  // since the pick read it gets no decision of the list it was, which would hide the row once it is a list again.
  // A row stopped by a declined chain: recorded at its version, and in the Audit as a firing that ends with no Job, by the change.
  const decline = (eventId: string, rootId: string) => declineRow(tx, trigger.id, task, { ...checked, eventId, rootId });
  // The row's latest change, every one matched (`settled`): its values are the Job's, so its chain is the one checked.
  const [event] = await tx
    .select()
    .from(events)
    .where(and(eq(events.tableId, task.tableId), eq(events.rowId, task.rowId)))
    .orderBy(...latestFirst)
    .limit(1);
  if (!event) return "row";
  // A Job's write makes the next link of its chain, under its root's checkpoints; a person's starts one.
  const writer =
    event.actor.type === "user"
      ? null
      : ((await tx.select({ id: runs.id, source: runs.source, cause: runs.cause, rootId: runs.rootId }).from(runs).where(eq(runs.id, event.actor.runId)))[0] ??
        null);
  const parent = writer?.source === "agent" ? writer : null;
  let rootId = event.rootId ?? parent?.rootId ?? null;
  if (!rootId) {
    // A change matched before any list watched it has no root yet: it gets one, on the change and under its lock, so every
    // Job taken for it, by any list, is on one chain (as `Scheduler.lockRoot` gives a change it matches).
    const [locked] = await tx.select({ rootId: events.rootId }).from(events).where(eq(events.id, event.id)).for("update");
    rootId = locked?.rootId ?? (await newRoot(tx, event.ownerId, event.workspaceId, "event", null));
    if (!locked?.rootId) await tx.update(events).set({ rootId }).where(eq(events.id, event.id));
  }
  {
    const root = await lockRoot(tx, rootId, { skipLocked: true });
    if (!root || root.state === "paused") return "row";
    if (root.state === "stopped") {
      await decline(event.id, rootId);
      return "row";
    }
  }
  // The Job gets the whole row, so every value in it is checked, not just the latest change's: the root of each Job whose
  // write is still in the row is locked, as the latest change's is, so none pauses or is declined until this transaction
  // ends. One declined stops the row; one paused, or locked by a checkpoint's answer under way, makes it wait.
  // Each root with its latest change on the row: a declined one stops the row for that change, not the row's latest.
  const found = await tx.execute(sql`select distinct on (d.root_id) d.root_id as id, d.id as "eventId" from ${events} d
    where d.table_id = ${task.tableId} and d.row_id = ${rowId} and d.actor_run_id is not null and d.root_id is not null
      and d.root_id <> ${rootId} and ${stillIn} order by d.root_id, d.row_version desc`);
  for (const { id, eventId } of (found as unknown as { rows: { id: string; eventId: string }[] }).rows) {
    const root = await lockRoot(tx, id, { skipLocked: true });
    if (!root || root.state === "paused") return "row";
    if (root.state === "stopped") {
      await decline(eventId, id);
      return "row";
    }
  }
  const [agent] = await tx
    .select({ workspaceId: agents.workspaceId, harnessId: agents.harnessId, modelRule: agents.modelRule, bundles: agents.bundles, dataTables: tableScope })
    .from(agents)
    .where(eq(agents.id, trigger.agentId))
    .for("share");
  // Its placement as it is now that it is locked: moved to another harness, or switched between a fixed model and a rule,
  // since the pick read it, this pick leaves it to the next, which reads it as it is.
  if (!agent || (agent.modelRule === null) !== !task.connection || (agent.modelRule === null && agent.harnessId !== harnessId)) return "trigger";
  const [current] = await tx.select().from(triggers).where(eq(triggers.id, trigger.id)).for("no key update", { skipLocked: true });
  if (!current) return (await tx.select({ id: triggers.id }).from(triggers).where(eq(triggers.id, trigger.id))).length ? "locked" : "trigger";
  if (!current.enabled || !takes(current) || !(await stands(tx, current))) return "trigger";
  // Its room as it is now that it is locked: put on hold, capped or held by a budget since the pick read it, it makes nothing.
  if (await heldNow(tx, current, now)) return "trigger";
  const of = await waitingWhere(tx, current);
  if (!of || of.tableId !== task.tableId) return "trigger";
  // The list's best row as it is now that it is locked: a priority changed, or a row taken by another pick, since it was read.
  const best = await waitingInOrder(tx, current, { skip, limit: 1, settledOnly: true });
  // The pick reads its best row again, and goes on with it.
  if (best?.rows[0]?.rowId !== task.rowId) return "stale";
  // Places as they are now, this pick's own claims and a chat or Job that took one or queued since the pick included: none
  // free here, nothing of the list goes on it (a Job made now would queue behind a full harness).
  const free = async (id: string) => (await placesOf(tx, id, madeThisTick)).free > 0;
  if (!(await free(harnessId))) return "trigger";
  // A rule's choice as it is now: its tags, its harnesses online with a place, plans, budgets and tool placement read again.
  // Chosen elsewhere or nowhere now, this harness takes nothing of it.
  const connection = agent.modelRule ? (await placeByRule(tx, current, agent.modelRule, agent.workspaceId, { online, free, now })).chosen : undefined;
  if (agent.modelRule && connection?.harnessId !== harnessId) return "trigger";
  const { marked, writers } = heldBy(of.tableId, task.rowId);
  const [entry] = await tx
    .select({ values: rowsTable.values, version: rowsTable.version, table: tableMark, marked, writers })
    .from(rowsTable)
    .leftJoin(takeRows, entryOn(current.id))
    .innerJoin(tables, eq(tables.id, rowsTable.tableId))
    .where(
      and(
        eq(rowsTable.id, task.rowId),
        of.where,
        settled(of.tableId, rowId),
        // Read with the values: the change whose chain was checked is still the row's latest (one committed since, and declined, isn't).
        // Compared with the change as stored: its time read back into JavaScript would lose its microseconds.
        sql`not exists (select 1 from ${events} n, ${events} c where c.id = ${event.id} and n.table_id = ${of.tableId} and n.row_id = ${task.rowId}
          and (coalesce(n.row_version, 0), n.created_at, n.id) > (coalesce(c.row_version, 0), c.created_at, c.id))`,
      ),
    );
  if (!entry) return "row";
  // The table's mark read with the values it guards: restricted since, the Job is marked for managers; and so it is when
  // the row holds what a managers-only Job wrote, whoever changed it last.
  const table = markOf(of.tableId, entry.table);
  const worksFor = { type: "agent" as const, agentId: current.agentId, personId: current.ownerId, workspaceId: agent.workspaceId };
  if (!agent.bundles.includes("data") || !tableInScope(agent.dataTables, table) || !(await mayOpenTable(tx, worksFor, table))) return "trigger";
  const cause: JobCause = parent
    ? {
        kind: "event",
        eventId: event.id,
        jobId: parent.id,
        rootJobId: (parent.cause?.kind === "event" ? parent.cause.rootJobId : undefined) ?? parent.id,
        depth: (parent.cause?.depth ?? 0) + 1,
      }
    : { kind: "event", eventId: event.id, depth: 0 };
  // The row as it is now: what the Job works on, whatever change put it on the list.
  const outputs = eventOutputs({ tableId: of.tableId, rowId: task.rowId, operation: "updated", changedFieldIds: [], before: {}, after: entry.values });
  let runId: string;
  try {
    runId = await tx.transaction(async (sp) => {
      // Taken at the version its values are of: a change after it puts the row back once its Job ends.
      await decide(sp, current, task, { state: "taken", version: entry.version, eventId: event.id, takenAt: now }, agent.workspaceId);
      const id = await createJob(sp, {
        ownerId: current.ownerId,
        agentId: current.agentId,
        triggerId: current.id,
        cause,
        firing: { type: "event", eventId: event.id, outputs },
        ...(rootId ? { rootId } : {}),
        rowNow: true,
        // Marked as it is made, and keeping what the Jobs whose values the row holds used, read with them.
        carry: async (t, runId) => {
          if (table.managersOnly) await markManagersOnly(t, runId, { tableId: of.tableId });
          else if (entry.marked) await markManagersOnly(t, runId, { eventId: event.id });
          await inheritLimits(t, runId, sql`(select jsonb_array_elements_text(${JSON.stringify(entry.writers)}::jsonb))`);
        },
      });
      if (connection && agent.modelRule) await pinStep(sp, id, connection, agent.modelRule);
      await sp
        .update(takeRows)
        .set({ runId: id })
        .where(and(eq(takeRows.triggerId, current.id), eq(takeRows.rowId, task.rowId)));
      return id;
    });
  } catch (err) {
    // Its rule's connection not available for the Job's step after all: nothing of the list goes on it now.
    if (err instanceof Unavailable) return "trigger";
    if (!(err instanceof EngineError)) throw err;
    spanEvent("engine.take.refused", { "dispand.trigger.id": trigger.id, "dispand.take.reason": err.code });
    return "row";
  }
  // What the hourly cap and the trigger's recent changes count: its fire for this change, started now, even when the
  // change had one already (a row taken again, or one it fired for before it was switched to Take next).
  await tx
    .insert(eventFires)
    .values({
      id: newId("fire"),
      ownerId: current.ownerId,
      triggerId: current.id,
      eventId: event.id,
      status: "started",
      runId,
      createdAt: event.createdAt,
      startedAt: now,
    })
    .onConflictDoUpdate({ target: [eventFires.triggerId, eventFires.eventId], set: { status: "started", runId, startedAt: now, message: null, heldBy: null } });
  counts
    .histogram("dispand.take.wait", { unit: "ms", description: "From a row waiting on a Take next list to its Job" })
    .record(now.getTime() - task.waitingSince.getTime(), { "dispand.billing.kind": task.billing });
  counts.counter("dispand.take.picked", { description: "Rows taken from Take next lists" }).add(1, { "dispand.billing.kind": task.billing });
  return { runId };
}

/** A rule list's connection found unavailable for the Job made for it (`pinStep`): its savepoint is undone. */
class Unavailable extends Error {}

/**
 * Pins the agent step of a rule list's new Job to the connection its pick chose, with the credential `availableNow` finds
 * for that step (its budget, plan, sign-in and runner read for it): its start runs there, as a rule step's first start
 * pins it (`models/resolve.ts`), never choosing again nor queueing behind another harness.
 */
async function pinStep(sp: Tx, runId: string, connection: Connection, rule: ModelRule): Promise<void> {
  const [run] = await sp.select().from(runs).where(eq(runs.id, runId));
  const [step] = await sp
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.harnessId)));
  if (!run || !step) throw new Unavailable();
  const matched = { harnessId: connection.harnessId, model: connection.model, effort: rule.effort, billing: connection.billing };
  // The runner and mode the match read: a harness moved or switched since is no longer what the rule chose.
  const placement = await availableNow(sp, run, step.id, { ...matched, runnerId: connection.runnerId, bypass: connection.bypass });
  if (!placement) throw new Unavailable();
  await sp.update(stepRuns).set({ matched, placement, harnessId: connection.harnessId }).where(eq(stepRuns.id, step.id));
}

/**
 * Records a row stopped by a declined chain, and in the Audit as a firing that ends with no Job (`job.skipped`), under its
 * trigger's lock as a claim is: one switched off Take next, off, to another table or held since the pick read it, or whose
 * row was dropped, decided or no longer matches its conditions meanwhile, gets no decision.
 */
async function declineRow(
  tx: Tx,
  triggerId: string,
  task: Pick<Task, "tableId" | "rowId">,
  { version, workspaceId, eventId, rootId }: { version: number; workspaceId: string; eventId: string; rootId: string },
): Promise<void> {
  const [current] = await tx.select().from(triggers).where(eq(triggers.id, triggerId)).for("no key update", { skipLocked: true });
  if (!current?.enabled || !takes(current) || current.heldAt || (await automationsHeldOf(tx, current.id))) return;
  const of = await waitingWhere(tx, current);
  if (!of || of.tableId !== task.tableId) return;
  const [waiting] = await tx
    .select({ id: rowsTable.id })
    .from(rowsTable)
    .leftJoin(takeRows, entryOn(current.id))
    .where(and(eq(rowsTable.id, task.rowId), of.where));
  if (!waiting) return;
  const jobId = await checkpointJob(tx, rootId);
  const [event] = await tx
    .select({ writerJobId: sql<string | null>`${events.actor}->>'runId'` })
    .from(events)
    .where(eq(events.id, eventId));
  await decide(tx, current, task, { state: "stopped", version, eventId, declinedJobId: jobId }, workspaceId);
  await declined(tx, current, { workspaceId, tableId: task.tableId, eventId, jobId, writerJobId: event?.writerJobId ?? null });
}

/** The Job a stopped root's declined checkpoint was asked on (`settleRoot`): none (a root stopped another way), a decline tells nobody. */
async function checkpointJob(tx: Tx, rootId: string): Promise<string | null> {
  const [root] = await tx.select({ declinedJobId: roots.declinedJobId }).from(roots).where(eq(roots.id, rootId));
  return root?.declinedJobId ?? null;
}

async function declined(
  tx: Tx,
  trigger: TriggerRow,
  {
    workspaceId,
    tableId,
    eventId,
    jobId,
    writerJobId,
  }: { workspaceId: string; tableId: string; eventId: string; jobId: string | null; writerJobId: string | null },
): Promise<void> {
  await recordAudit(tx, {
    workspaceId,
    // The Job whose checkpoint was declined: a Job reads this row only if it may read that one (`readableRows`). None known
    // (a root stopped before it was kept), an id of no Job: a person reads the row, no Job does.
    jobId: jobId ?? newId("run"),
    ownerId: trigger.ownerId,
    actor: { type: "agent", agentId: trigger.agentId },
    action: "job.skipped",
    resource: { type: "trigger", id: trigger.id },
    result: "ok",
    // The Job whose write it was too (`writerJobId`), as the work list does (`shownEntry`): a Job that may not read it reads no row.
    details: {
      triggerId: trigger.id,
      triggerName: recordedName(trigger),
      agentId: trigger.agentId,
      tableId,
      firing: "take",
      reason: "stopped",
      eventId,
      ...(writerJobId ? { writerJobId } : {}),
    },
  });
}

/** Writes the list's decision on a row (its trigger locked, a row taken now left as it is). */
async function decide(
  tx: Tx,
  trigger: Pick<TriggerRow, "id">,
  task: Pick<Task, "tableId" | "rowId">,
  decision: { state: "taken" | "stopped"; version: number; eventId?: string; takenAt?: Date; declinedJobId?: string | null },
  workspaceId?: string,
): Promise<void> {
  const ws = workspaceId ?? (await tx.select({ workspaceId: tables.workspaceId }).from(tables).where(eq(tables.id, task.tableId)))[0]?.workspaceId;
  if (!ws) return;
  await tx
    .insert(takeRows)
    .values({ id: newId("take"), triggerId: trigger.id, workspaceId: ws, tableId: task.tableId, rowId: task.rowId, waitingSince: sql`now()`, ...decision })
    .onConflictDoUpdate({
      target: [takeRows.triggerId, takeRows.rowId],
      set: {
        state: decision.state,
        version: decision.version,
        waitingSince: sql`now()`,
        eventId: decision.eventId ?? null,
        runId: null,
        takenAt: decision.takenAt ?? null,
        declinedJobId: decision.declinedJobId ?? null,
      },
      setWhere: sql`not ${takenNow}`,
    });
}

/** Whether every automation of a trigger's workspace is on hold (`automationsHeld`), held since the pick read it. */
async function automationsHeldOf(tx: Tx, triggerId: string): Promise<boolean> {
  const [found] = await tx
    .select({ id: triggers.id })
    .from(triggers)
    .where(and(eq(triggers.id, triggerId), automationsHeld));
  return !!found;
}
