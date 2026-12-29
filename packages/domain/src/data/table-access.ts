import { and, eq, inArray, isNull, not, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, agentTables, runs, tables } from "../db/schema.ts";
import { markManagersOnly } from "../engine/managers-mark.ts";
import type { TableScope } from "../platform/bundles.ts";
import { manages } from "../workspace/authorize.ts";

// Who opens a table: the one place that reads its Managers only mark (`tables.managers_only`). A table with it is open
// to those who manage the workspace, their role read at each call and never kept; to anyone else it is as if it weren't
// there. A Job opens one its agent names, while the person the Job works for (`runs.owner_id`) manages the workspace, and its run
// is marked (`engine/managers-mark.ts`) before it is told anything of it.
// Every other file asks one of these (`table-readers.test.ts` lists who reads tables, rows and fields).

/** Which table, and whether only managers open it: read in the statement that reads the table, never kept. */
export const tableMark = { id: tables.id, managersOnly: tables.managersOnly };
export type TableMark = { id: string; managersOnly: boolean; /** Deleted since: no row left to read its mark from. */ gone?: true };

/** The mark of the table with this id, as its row was read: one deleted since, its mark with it, counts as managers only. */
export const markOf = (id: string, row: TableMark | null | undefined): TableMark => row ?? { id, managersOnly: true, gone: true };

/** Who asks: a person, by their role now, a Job, or an agent about to get a Job that works for `personId`. */
export type TableCaller =
  | { type: "user"; userId: string; workspaceId: string }
  | { type: "job"; runId: string; workspaceId: string }
  | { type: "agent"; agentId: string; personId: string | null; workspaceId: string };

/** A procedure's caller: the Job that called it as a tool, else its person. */
export const tableCaller = (context: { actorId: string; access: { workspaceId: string }; job?: { runId: string } }): TableCaller =>
  context.job
    ? { type: "job", runId: context.job.runId, workspaceId: context.access.workspaceId }
    : { type: "user", userId: context.actorId, workspaceId: context.access.workspaceId };

/** Of these tables of the workspace (of all of them, without `ids`), those only managers open. */
export async function markedTables(db: Db | Tx, workspaceId: string, ids?: string[]): Promise<string[]> {
  if (ids?.length === 0) return [];
  const marked = await db
    .select({ id: tables.id })
    .from(tables)
    .where(and(eq(tables.workspaceId, workspaceId), eq(tables.managersOnly, true), ids && inArray(tables.id, ids)));
  return marked.map((t) => t.id);
}

/**
 * Of `marked`, tables only managers open, those the caller opens, read now: a person who manages the workspace, all; an agent's
 * Job, those the agent names one by one, while the person it works for manages it. Stem names none (`agents.update`), and opens
 * none it named before the table was marked. A deleted table took its name off every agent with it: what is left of it is told
 * to any agent's Job but Stem's, for that same person.
 */
async function opened(db: Db | Tx, caller: TableCaller, marked: TableMark[]): Promise<string[]> {
  if (marked.length === 0) return [];
  const { workspaceId } = caller;
  if (caller.type === "user") return (await manages(db, workspaceId, caller.userId)) ? marked.map((t) => t.id) : [];
  const [works] =
    caller.type === "agent"
      ? [caller]
      : await db
          .select({ agentId: runs.agentId, personId: runs.ownerId })
          .from(runs)
          .where(and(eq(runs.id, caller.runId), eq(runs.workspaceId, workspaceId)));
  if (!works?.agentId) return [];
  const [agent] = await db
    .select({ allTables: agents.allTables })
    .from(agents)
    .where(and(eq(agents.id, works.agentId), eq(agents.workspaceId, workspaceId), isNull(agents.builtIn)));
  if (!agent) return [];
  const here = marked.flatMap((t) => (t.gone ? [] : [t.id]));
  const named =
    agent.allTables || here.length === 0
      ? []
      : await db
          .select({ id: agentTables.tableId })
          .from(agentTables)
          .where(and(eq(agentTables.agentId, works.agentId), inArray(agentTables.tableId, here)));
  const ids = [...named.map((t) => t.id), ...marked.flatMap((t) => (t.gone ? [t.id] : []))];
  return ids.length > 0 && (await manages(db, workspaceId, works.personId)) ? ids : [];
}

/** `opened`, for tables the caller is about to be told of or to write: a Job's run is marked first, so nothing of them reaches an unmarked one. */
async function used(db: Db | Tx, caller: TableCaller, marked: TableMark[]): Promise<string[]> {
  const ids = await opened(db, caller, marked);
  if (ids.length > 0 && caller.type === "job") await markManagersOnly(db, caller.runId, { tableId: ids[0]! });
  return ids;
}

/** Whether the caller may open this table of its workspace: its fields, rows, files, and its name. None: no. A Job's yes is a use of it (`used`). */
export async function mayOpenTable(db: Db | Tx, caller: TableCaller, table: TableMark | undefined): Promise<boolean> {
  return !!table && (!table.managersOnly || (await used(db, caller, [table])).length > 0);
}

/** `mayOpenTable` of the table with this id: no for an id that names none of the workspace. */
export async function opensTable(db: Db | Tx, caller: TableCaller, id: string): Promise<boolean> {
  const [table] = await db
    .select(tableMark)
    .from(tables)
    .where(and(eq(tables.id, id), eq(tables.workspaceId, caller.workspaceId)));
  return mayOpenTable(db, caller, table);
}

/** The marks of these tables of the workspace, one with no row left included (`markOf`). */
export async function marksOf(db: Db | Tx, workspaceId: string, ids: string[]): Promise<TableMark[]> {
  if (ids.length === 0) return [];
  const found = await db
    .select(tableMark)
    .from(tables)
    .where(and(inArray(tables.id, ids), eq(tables.workspaceId, workspaceId)));
  return [...new Set(ids)].map((id) =>
    markOf(
      id,
      found.find((t) => t.id === id),
    ),
  );
}

const asMarked = (ids: string[]): TableMark[] => ids.map((id) => ({ id, managersOnly: true }));

/**
 * Of these tables, those the caller may not open; the others are told to it (`used`). An id no table has is a deleted one's
 * (`markOf`). Without `ids`: of the workspace's, as they are now.
 */
export async function hiddenTables(db: Db | Tx, caller: TableCaller, ids?: string[]): Promise<Set<string>> {
  const { workspaceId } = caller;
  const marked = ids ? (await marksOf(db, workspaceId, ids)).filter((t) => t.managersOnly) : asMarked(await markedTables(db, workspaceId));
  const open = await used(db, caller, marked);
  return new Set(marked.flatMap((t) => (open.includes(t.id) ? [] : [t.id])));
}

/**
 * Of these tables of the workspace, those a workflow's run may be told of: all but the ones only managers open, unless the person
 * whose run it is manages the workspace now. The run is marked first for one of those, as a data step on it does (`engine/data-step.ts`).
 */
export async function openToRun(db: Db | Tx, run: { id: string; ownerId: string | null; workspaceId: string }, ids: string[]): Promise<string[]> {
  const marked = await markedTables(db, run.workspaceId, ids);
  const open = await opened(db, { type: "user", userId: run.ownerId ?? "", workspaceId: run.workspaceId }, asMarked(marked));
  if (open.length > 0) await markManagersOnly(db, run.id, { tableId: open[0]! });
  return ids.filter((id) => !marked.includes(id) || open.includes(id));
}

/** `mayOpenTable` as a condition of a statement that reads `tables`. What it gives a Job is a use once told: `tellTables` on it first. */
export async function openTables(db: Db | Tx, caller: TableCaller): Promise<SQL> {
  const open = await opened(db, caller, asMarked(await markedTables(db, caller.workspaceId)));
  return or(not(tables.managersOnly), inArray(tables.id, open))!;
}

/** Before the caller is told of these tables, read under `openTables`: one only managers open marks a Job's run, whatever the Job may since have lost. */
export async function tellTables(db: Db | Tx, caller: TableCaller, told: TableMark[]): Promise<void> {
  const marked = told.find((t) => t.managersOnly);
  if (marked && caller.type === "job") await markManagersOnly(db, caller.runId, { tableId: marked.id });
}

/**
 * Whether a scope of tables holds this one: "all" is every table but those only managers open, a list the tables it names. One
 * deleted since is in "all": a change of its rows may still start a Job, which `mayOpenTable` then marks or refuses.
 */
export const inScope = (scope: TableScope, table: TableMark): boolean => (scope === "all" ? !table.managersOnly || !!table.gone : scope.includes(table.id));

/**
 * The tables a statement tells of by their id (a column), narrowed to a scope: "all" leaves out those only managers open, one deleted since included (`markOf`).
 * With `workspaceId`, "all" is one set of the workspace's tables the whole statement shares, never looked up again for each of its rows.
 */
export const idInScope = (scope: TableScope, id: SQLWrapper, workspaceId?: string): SQL =>
  Array.isArray(scope)
    ? inArray(sql`${id}`, scope)
    : workspaceId
      ? sql`${id} in (select ${tables.id} from ${tables} where ${tables.workspaceId} = ${workspaceId} and not ${tables.managersOnly})`
      : sql`exists (select 1 from "tables" t where t."id" = ${id} and not t."managers_only")`;

/** The tables a person's statement may tell of: every one while they manage the workspace (no scope), else those anyone opens ("all"), their role read now. */
export async function personScope(db: Db | Tx, workspaceId: string, userId: string): Promise<TableScope | undefined> {
  return (await manages(db, workspaceId, userId)) ? undefined : "all";
}

/** The tables a scope names one by one: none for "all". */
export const namedTables = (scope: TableScope | undefined): string[] => (Array.isArray(scope) ? scope : []);

/** The ids of the tables of a workspace (a column of the statement) that only managers open, for `narrow`. */
export const markedIn = (workspaceId: SQLWrapper) =>
  sql<string[]>`coalesce((select jsonb_agg(t."id") from "tables" t where t."workspace_id" = ${workspaceId} and t."managers_only"), '[]'::jsonb)`;

/**
 * What a call that touches these tables reaches (`null`: an id of the call names nothing): `within`, each is in `scope` and open to the caller; `known`, each is a table of the
 * workspace. An id that names no table is in "all", so the procedure behind the call says it isn't there.
 */
export async function reachOf(db: Db | Tx, caller: TableCaller, scope: TableScope, touched: (string | null)[]): Promise<{ within: boolean; known: boolean }> {
  const ids = touched.filter((id) => id !== null);
  if (ids.length < touched.length) return { within: false, known: false };
  if (ids.length === 0) return { within: true, known: true };
  const found = await db
    .select(tableMark)
    .from(tables)
    .where(and(inArray(tables.id, ids), eq(tables.workspaceId, caller.workspaceId)));
  const marks = ids.map((id) => found.find((t) => t.id === id) ?? { id, managersOnly: false });
  const closed = [...new Set(marks.filter((t) => t.managersOnly).map((t) => t.id))];
  return {
    // Each on its own: a Job may open one and not another.
    within: marks.every((t) => inScope(scope, t)) && (await hiddenTables(db, caller, closed)).size === 0,
    known: ids.every((id) => found.some((t) => t.id === id)),
  };
}
