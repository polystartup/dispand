import { and, desc, eq, gte, inArray, isNotNull, isNull, like, lte, ne, notLike, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import { agents, audit, runs, triggers, user } from "../db/schema.ts";
import { jobAgentNameSql } from "../jobs/agent-name.ts";
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
||||||| 018aaf210
import { harnessPrices } from "../spending/settings.ts";
=======
import { seenBy } from "../spending/scopes.ts";
import { harnessPrices } from "../spending/settings.ts";
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
import type { TableScope } from "../platform/bundles.ts";
import { readableIds, readableRun, type RunReader } from "../workspace/access.ts";
import { AUDIT_ACTIONS, AUDIT_FAMILIES, AUDIT_RESOURCES, AUDIT_RESULTS } from "./model.ts";

/** Rows per page of `listAudit`, newest first. */
export const AUDIT_PAGE = 50;

/** What a list is narrowed to: an action is one action or a family (`job`). */
export const AuditFilter = z.object({
  actorType: z.enum(["user", "job", "agent", "scheduler"]).optional(),
  agentId: z.string().max(200).optional(),
  jobId: z.string().max(200).optional(),
  action: z.union([z.enum(AUDIT_ACTIONS), z.enum(AUDIT_FAMILIES)]).optional(),
  resourceType: z.enum(AUDIT_RESOURCES).optional(),
  resourceId: z.string().max(200).optional(),
  result: z.enum(AUDIT_RESULTS).optional(),
  // ISO 8601 strings rather than dates: the filter is a tool's input too, given as JSON Schema.
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});
export type AuditFilter = z.infer<typeof AuditFilter>;

/** Where the next page starts: the last row's time (to the microsecond, as stored) and id. */
const Cursor = z.object({ at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/), id: z.string().max(200) });

/** A row as listed: `at` to the microsecond, and its agent's name as the agent is now, or as its Job kept it once deleted. */
export type AuditRow = Omit<typeof audit.$inferSelect, "at"> & {
  at: string;
  agentName: string | null;
  /** Set when that agent is the built-in one: the page shows its label, not the stored name. */
  /** A person actor's name as it is now; null once they are deleted. */
  actorName: string | null;
  /** Whether the person actor is the one reading. */
  byYou: boolean;
  /** The runs the row names that the reader can open: the page links these, and shows another's id as text. */
  openable: string[];
  /** Of the others, those in a private conversation: the page says so. */
  inPrivate: string[];
};

/** What a Job sees (`tables`, its tables): rows naming no table, or one of its own (in `details.tableId`, or as a table resource). */
export function jobView(tables: TableScope): (SQL | undefined)[] {
  if (tables === "all") return [];
  const tableId = sql`${audit.details}->>'tableId'`;
  return [or(isNull(tableId), inArray(tableId, tables)), or(ne(audit.resourceType, "table"), isNull(audit.resourceId), inArray(audit.resourceId, tables))];
}

/**
 * What a Job reads (`readable`, its `readableRun`): a row that names a run, by its Job, its Job actor, its resource or the
 * consulted Job in its details, only if it can read that run. A Job a manager starts would otherwise put a private
 * conversation's rows in a transcript every member reads. A run's record stays as long as its rows
 * (`retention/records.ts`), so a run no longer there was a deleted person's: its rows are left out too.
 */
export function readableRows(readable: SQL): SQL {
  const may = (id: SQL) => sql`(${id} is null or exists (select 1 from ${runs} where ${runs.id} = ${id} and ${readable}))`;
  return and(
    may(sql`${audit.jobId}`),
    may(sql`${audit.actor}->>'runId'`),
    may(sql`case when ${audit.resourceType} = 'job' then ${audit.resourceId} end`),
    may(sql`${audit.details}->>'consultedJobId'`),
  )!;
}

/**
 * What a Job reads of what names an agent or a trigger and no run, its budgets and what it did unattended (a firing skipped,
 * a poll): those of the agents it sees (`sees`, its `privateViewer`). Another person's Stem's are for who manages the
 * workspace, never for a Job of theirs, whose transcript others may read. A deleted agent's, or a deleted trigger's where
 * the row names no agent, don't say whose they were: left out too. A row of a Job is `readableRows`' to judge.
 */
const seenAgents = (db: Db | Tx, workspaceId: string, sees: string) => {
  const seen = db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), seenBy(sees)));
  const triggerId = sql`${audit.details}->>'triggerId'`;
  return or(
    isNotNull(audit.jobId),
    and(notLike(audit.action, "budget.%"), sql`${audit.actor}->>'type' <> 'agent'`),
    inArray(audit.actorAgentId, seen),
    and(
      isNull(audit.actorAgentId),
      or(isNull(triggerId), inArray(triggerId, db.select({ id: triggers.id }).from(triggers).where(inArray(triggers.agentId, seen)))),
    ),
  );
};

/**
 * A write to a person's private memory shows in that person's own list alone, a manager's and their Jobs' left out: it
 * would tell who keeps what with which agent.
 */
const ownMemory = (viewerId: string, isJob: boolean) =>
  or(ne(audit.action, "memory.written"), sql`${audit.details}->>'scope' is distinct from 'person'`, isJob ? undefined : eq(audit.ownerId, viewerId));

/** A cursor that isn't one of ours. */
export class AuditCursorError extends Error {}

function decode(cursor: string): z.infer<typeof Cursor> {
  try {
    return Cursor.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    throw new AuditCursorError("Invalid cursor");
  }
}

/**
 * The workspace's rows, newest first, `AUDIT_PAGE` at a time, as `filter` narrows them. Pages are
 * keyed on `(at, id)`: a row written meanwhile never shifts a page. The cursor carries `at` as
 * Postgres prints it, since a JavaScript date would lose its microseconds. `tables`: a Job's
 * tables; a row naming any other table (in `details.tableId`, or as a table resource) is left
 * out in the query, before the page's limit and its cursor. Rows naming no table stay.
 */
export async function listAudit(
  db: Db | Tx,
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
  /** Who reads, and the Job reading for them if any: its rows leave out those of runs it can't read (`readableRows`). */
  viewer: string | { id: string; job?: RunReader["job"] },
||||||| 018aaf210
  /**
   * Who reads (`id`), and whose private prices they see (`sees`, `privateViewer`): the person, or no one for a shared Job;
   * a Job's rows leave out those of runs it can't read (`readableRows`).
   */
  viewer: string | { id: string; sees: string; job?: RunReader["job"] },
=======
  /**
   * Who reads (`id`), and whose Stem and private prices they see (`sees`, `privateViewer`): the person, or no one for a shared Job;
   * a Job's rows leave out those of runs it can't read (`readableRows`) and of agents it doesn't see (`seenAgents`).
   */
  viewer: string | { id: string; sees: string; job?: RunReader["job"] },
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
  workspaceId: string,
  filter: AuditFilter,
  cursor?: string,
  tables: TableScope = "all",
): Promise<{ rows: AuditRow[]; next: string | null }> {
  const { id: viewerId, job } = typeof viewer === "string" ? { id: viewer, job: undefined } : viewer;
  const reader = { db: db as Db, ownerId: viewerId, job };
  const where: (SQL | undefined)[] = [
    eq(audit.workspaceId, workspaceId),
    ...jobView(tables),
    ownMemory(viewerId, !!job),
    job ? readableRows(readableRun(reader)!) : undefined,
    job ? seenAgents(db, workspaceId, sees) : undefined,
  ];
  if (filter.actorType) where.push(sql`${audit.actor}->>'type' = ${filter.actorType}`);
  if (filter.agentId) where.push(eq(audit.actorAgentId, filter.agentId));
  if (filter.jobId) where.push(eq(audit.jobId, filter.jobId));
  if (filter.action) where.push(filter.action.includes(".") ? eq(audit.action, filter.action as never) : like(audit.action, `${filter.action}.%`));
  if (filter.resourceType) where.push(eq(audit.resourceType, filter.resourceType));
  if (filter.resourceId) where.push(eq(audit.resourceId, filter.resourceId));
  if (filter.result) where.push(eq(audit.result, filter.result));
  if (filter.from) where.push(gte(audit.at, new Date(filter.from)));
  if (filter.to) where.push(lte(audit.at, new Date(filter.to)));
  if (cursor) {
    const after = decode(cursor);
    where.push(sql`(${audit.at}, ${audit.id}) < (${after.at}::timestamptz, ${after.id})`);
  }
  const rows = await db
    .select({
      row: audit,
      at: sql<string>`to_char(${audit.at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      agentName: jobAgentNameSql,
      actorName: user.name,
    })
    .from(audit)
    .leftJoin(agents, and(eq(agents.id, audit.actorAgentId), eq(agents.workspaceId, workspaceId)))
    // A Job actor's run: its agent's name once the agent was deleted (`runs.agent_name`).
    .leftJoin(runs, and(eq(runs.id, sql`${audit.actor}->>'runId'`), eq(runs.workspaceId, workspaceId)))
    .leftJoin(user, eq(user.id, sql`${audit.actor}->>'userId'`))
    .where(and(...where))
    .orderBy(desc(audit.at), desc(audit.id))
    .limit(AUDIT_PAGE + 1);
  const page = rows.slice(0, AUDIT_PAGE);
  const last = page.at(-1);
  const named = ({ row }: (typeof page)[number]) =>
    [row.actor.type === "job" ? row.actor.runId : null, row.resourceType === "job" ? row.resourceId : null].filter((id) => id !== null);
  const opens = await readableIds(reader, page.flatMap(named));
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
||||||| 018aaf210
  // A price names its model only to whoever may see that price (`harnessPrices`: the harness's own
  // model, those of the agents the reader sees, the prices they set), or set it: never a model only
  // another person's Stem uses.
  const priced = page.some(({ row }) => row.action === "budget.set" && row.details?.setting === "price");
  const seen = priced ? new Set((await harnessPrices(db, workspaceId, sees)).flatMap((h) => h.models.map((m) => `${h.id}\n${m.model}`))) : null;
  const shown = (row: (typeof page)[number]["row"]) => {
    const d = row.details;
    if (!seen || row.action !== "budget.set" || d?.setting !== "price" || !d.model) return row;
    if ((row.actor.type === "user" && row.actor.userId === sees) || seen.has(`${d.harnessId}\n${d.model}`)) return row;
    const { model: _model, ...details } = d;
    return { ...row, details };
  };
=======
  const closed = [...new Set(page.flatMap(named))].filter((id) => !opens.has(id));
  const inPrivate = new Set(
    closed.length
      ? (
          await db
            .select({ id: runs.id })
            .from(runs)
            .where(and(inArray(runs.id, closed), eq(runs.workspaceId, workspaceId), isNotNull(runs.conversationId)))
        ).map((r) => r.id)
      : [],
  );
  // A price names its model only to whoever may see that price (`harnessPrices`: the harness's own
  // model, those of the agents the reader sees, the prices they set), or set it: never a model only
  // another person's Stem uses.
  const priced = page.some(({ row }) => row.action === "budget.set" && row.details?.setting === "price");
  const seen = priced ? new Set((await harnessPrices(db, workspaceId, sees)).flatMap((h) => h.models.map((m) => `${h.id}\n${m.model}`))) : null;
  const shown = (row: (typeof page)[number]["row"]) => {
    const d = row.details;
    if (!seen || row.action !== "budget.set" || d?.setting !== "price" || !d.model) return row;
    if ((row.actor.type === "user" && row.actor.userId === sees) || seen.has(`${d.harnessId}\n${d.model}`)) return row;
    const { model: _model, ...details } = d;
    return { ...row, details };
  };
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
  return {
    rows: page.map((r) => ({
      ...r.row,
      at: r.at,
      agentName: r.agentName,
      actorName: r.actorName,
      byYou: r.row.actor.type === "user" && r.row.actor.userId === viewerId,
      openable: named(r).filter((id) => opens.has(id)),
      inPrivate: named(r).filter((id) => inPrivate.has(id)),
    })),
    next: rows.length > AUDIT_PAGE && last ? Buffer.from(JSON.stringify({ at: last.at, id: last.row.id })).toString("base64url") : null,
  };
}
