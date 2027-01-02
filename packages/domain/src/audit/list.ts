import { and, desc, eq, gte, inArray, isNotNull, isNull, like, lte, ne, notInArray, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { accessible } from "../access/check.ts";
import { limitAccount } from "../access/limit-writes.ts";
import { limitsOpen } from "../access/limits.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, audit, harnesses, pages, runners, runs, skillPackages, tools, triggers, user, workflows } from "../db/schema.ts";
import { opensWorkflow } from "../workflows/names.ts";
import { openAccount } from "../tools/access.ts";
import { orKept } from "../jobs/agent-name.ts";
import { idInScope } from "../data/table-access.ts";
import type { TableScope } from "../platform/bundles.ts";
import { readableIds, readableRun, type RunReader } from "../workspace/access.ts";
import { closedAgentNameSql, openAgent, openTrigger, type TriggerReader } from "../triggers/access.ts";
import { can } from "../workspace/permissions.ts";
import { ACCOUNT_ACTIONS, AUDIT_ACTIONS, AUDIT_FAMILIES, AUDIT_RESOURCES, AUDIT_RESULTS } from "./model.ts";

/** Rows per page of `listAudit`, newest first. */
export const AUDIT_PAGE = 50;
/** Rows a download holds at most, the newest. */
export const AUDIT_DOWNLOAD = 10_000;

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
/** What the agents' `audit_list` takes: never the person filter. */
export const AuditListInput = AuditFilter.extend({ cursor: z.string().max(1000).optional() });
/** A person's filter, which may name who acted. */
export const PersonAuditFilter = AuditFilter.extend({ userId: z.string().max(200).optional() });
export type AuditFilter = z.infer<typeof PersonAuditFilter>;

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

/**
 * What a Job or a person who doesn't manage the workspace sees (`tables`, the tables they open; none for a manager, who sees all): rows naming no
 * table, or one they open (in `details.tableId`, or as a table resource), decided once for the statement.
 */
export function jobView(tables: TableScope | undefined, workspaceId: string): (SQL | undefined)[] {
  if (!tables) return [];
  const tableId = sql`${audit.details}->>'tableId'`;
  return [
    or(isNull(tableId), idInScope(tables, tableId, workspaceId)),
    or(ne(audit.resourceType, "table"), isNull(audit.resourceId), idInScope(tables, audit.resourceId, workspaceId)),
  ];
}

const COMMA = sql.raw(", ");

/**
 * Whether every id of `ids` that is set meets `open`: written once over them, rather than once for each, as a statement of
 * many such checks took longer to plan than to run.
 */
const each = (ids: SQL[], open: (id: SQL) => SQL) => {
  const list = sql.join(ids, COMMA);
  const check = open(sql.raw("named.id"));
  return sql`not exists (select 1 from unnest(array[${list}]) as named(id) where named.id is not null and (${check}) is not true)`;
};

/** The runs a row names, as `readableRows` and `holds` find them: its Job, its Job actor, its resource, and the Jobs in its details. */
const namedRuns = [
  sql`${audit.jobId}`,
  sql`${audit.actor}->>'runId'`,
  sql`case when ${audit.resourceType} = 'job' then ${audit.resourceId} end`,
  sql`${audit.details}->>'consultedJobId'`,
  sql`${audit.details}->>'rerunOfJobId'`,
  sql`${audit.details}->>'writerJobId'`,
];

/**
 * What a Job reads (`readable`, its `readableRun`): a row that names a run, by its Job, its Job actor, its resource or the
 * consulted Job or the Job run again in its details, only if it can read that run. A Job a manager starts would otherwise put a private
 * conversation's rows in a transcript every member reads. A run's record stays as long as its rows
 * (`retention/records.ts`), so a run no longer there was a deleted person's: its rows are left out too.
 */
export function readableRows(readable: SQL): SQL {
  return each(namedRuns, (id) => sql`exists (select 1 from ${runs} where ${runs.id} = ${id} and ${readable})`);
}

/**
 * A person's private rows show in that person's own list alone, a manager's and their Jobs' left out: a write to their
 * private memory would tell who keeps what with which agent, and a limit on their own subscription what they use it for.
 * A manager's limit on a runner's login (`scope` `runner`) is the workspace's. A call with their private account whose
 * outcome is unknown is theirs too.
 */
export const ownRows = (viewerId: string, isJob: boolean) =>
  or(
    and(
      or(ne(audit.action, "memory.written"), sql`${audit.details}->>'scope' is distinct from 'person'`),
      sql`(${audit.details}->>'setting' is distinct from 'plan-limit' or ${audit.details}->>'scope' = 'runner')`,
      // A Job or chat paused at its person's own limit (`recordPlanPaused`); one at a runner's login is the workspace's.
      sql`(${audit.details}->>'reason' is distinct from 'planLimit' or ${audit.details}->>'scope' = 'runner')`,
      // A call with a person's private account whose outcome is unknown (`tools/effects.ts`).
      sql`(${audit.action} not like 'tool.%' or ${audit.details}->>'scope' is distinct from 'person')`,
    ),
    isJob ? undefined : eq(audit.ownerId, viewerId),
  );

// Which of the workspace's agents and triggers the reader may open, decided once for the statement: each row then only looks
// its ids up there, rather than checking who may open them again for every row. Every agent and trigger is in one workspace.
const openAgentIds = (reader: TriggerReader, workspaceId: string) =>
  sql`(select ${agents.id} from ${agents} where ${agents.workspaceId} = ${workspaceId} and (${openAgent(reader)}))`;
const openTriggerIds = (reader: TriggerReader, workspaceId: string) =>
  sql`(select ${triggers.id} from ${triggers}
    where ${triggers.agentId} in (select ${agents.id} from ${agents} where ${agents.workspaceId} = ${workspaceId}) and (${openTrigger(reader)}))`;

/**
 * No row about a trigger the reader may not open, by its resource or its details, nor about one deleted while private, but what they did or
 * had done themselves: records call it `PRIVATE_NAME`.
 */
function openTriggers(reader: TriggerReader, workspaceId: string): SQL {
  const opens = openTriggerIds(reader, workspaceId);
  const theirs = reader.job
    ? sql`false`
    : sql`${audit.ownerId} is not distinct from ${reader.ownerId} or ${audit.actor}->>'userId' is not distinct from ${reader.ownerId}`;
  const open = (id: SQL) => sql`(${id} in ${opens} or not exists (select 1 from ${triggers} where ${triggers.id} = ${id}))
      and (exists (select 1 from ${triggers} where ${triggers.id} = ${id}) or coalesce(${audit.details}->>'triggerName', '') not in ('Private trigger', 'A restricted trigger')
        or ${theirs})`;
  return each([sql`case when ${audit.resourceType} = 'trigger' then ${audit.resourceId} end`, sql`${audit.details}->>'triggerId'`], open);
}

/**
 * No row about an agent the reader may not open, or of its Jobs: by the acting agent, the row's Job, its resource or its details. Nor about one
 * deleted while private, whose deletion's own row says so, but what they did themselves.
 */
function openAgents(reader: TriggerReader, workspaceId: string): SQL {
  const its = alias(audit, "its_deletion");
  const opens = openAgentIds(reader, workspaceId);
  const theirs = reader.job
    ? sql`false`
    : sql`${audit.ownerId} is not distinct from ${reader.ownerId} or ${audit.actor}->>'userId' is not distinct from ${reader.ownerId}`;
  const open = (id: SQL) => sql`(${id} in ${opens} or not exists (select 1 from ${agents} where ${agents.id} = ${id}))
      and (${theirs} or not exists (select 1 from ${audit} ${its} where ${its.workspaceId} = ${audit.workspaceId} and ${its.action} = 'agent.deleted'
        and ${its.resourceId} = ${id} and ${its.details}->>'access' in ('private', 'custom')))`;
  return and(
    each(
      [
        sql`${audit.actorAgentId}`,
        sql`(select ${runs.agentId} from ${runs} where ${runs.id} = ${audit.jobId})`,
        // A declined Take next row's writer (`job.skipped`): its agent's, as the row's own Job; once that Job, or the agent of an
        // agent's Job (a workflow's run has none), is gone, whether it was private can't be read, so no one reads the row.
        sql`(select ${runs.agentId} from ${runs} where ${runs.id} = ${audit.details}->>'writerJobId')`,
        sql`case when ${audit.resourceType} = 'agent' then ${audit.resourceId} end`,
        sql`${audit.details}->>'agentId'`,
      ],
      open,
    ),
    sql`(${audit.details}->>'writerJobId' is null or exists (select 1 from ${runs} where ${runs.id} = ${audit.details}->>'writerJobId' and (${runs.agentId} is not null or ${runs.source} <> 'agent')))`,
  )!;
}

/** For a Job, no row about a page there that it may not open: a person reads them all, a row naming a page by its id only. */
function openPages(reader: TriggerReader, workspaceId: string): SQL | undefined {
  if (!reader.job) return undefined;
  const opens = sql`(select ${pages.id} from ${pages} where ${pages.workspaceId} = ${workspaceId} and ${accessible("page", reader, "view")})`;
  const id = sql`case when ${audit.resourceType} = 'page' then ${audit.resourceId} end`;
  return sql`(${id} is null or ${id} in ${opens} or not exists (select 1 from ${pages} where ${pages.id} = ${id}))`;
}

/** No row about a workflow the reader may not open, but what a person did themselves: the workflows closed to them, read once for the page. */
function openWorkflows(reader: TriggerReader, workspaceId: string): SQL {
  const closed = sql`(select ${workflows.id} from ${workflows} where ${workflows.workspaceId} = ${workspaceId} and not ${opensWorkflow(reader)})`;
  const theirs = reader.job
    ? sql`false`
    : sql`${audit.ownerId} is not distinct from ${reader.ownerId} or ${audit.actor}->>'userId' is not distinct from ${reader.ownerId}`;
  return sql`(coalesce(case when ${audit.resourceType} = 'workflow' then ${audit.resourceId} end not in ${closed}, true) or ${theirs})`;
}

/**
 * No row about a runner or harness the reader doesn't see (`runnersSeen`, the harnesses' `seen`): another person's Private one. Nor
 * about a deleted one, unless its deletion says it was the workspace's, or theirs (`details.userId`): one deleted before deletions
 * said so stays hidden. Nor who registered one (its registration's actor, and its access change's, which only they make while it is
 * Private, and its rename's, which a Private one's owner makes), but to them: as its dialog names them (`access.get`).
 * Who oversees reads them all.
 */
function openHeld(reader: TriggerReader, workspaceId: string): SQL {
  const its = alias(audit, "its_held_deletion");
  const theirs = reader.job
    ? sql`false`
    : sql`${audit.ownerId} is not distinct from ${reader.ownerId} or ${audit.actor}->>'userId' is not distinct from ${reader.ownerId}`;
  const seenRunners = sql`(select ${runners.id} from ${runners} where ${runners.workspaceId} = ${workspaceId} and (${accessible("runner", reader, "view")}))`;
  const seenHarnesses = sql`(select ${harnesses.id} from ${harnesses} where ${harnesses.workspaceId} = ${workspaceId} and (${accessible("harness", reader, "view")}))`;
  const runnerOpen = (id: SQL) => sql`(${id} in ${seenRunners} or not exists (select 1 from ${runners} where ${runners.id} = ${id}))`;
  const owned = reader.job ? sql`false` : sql`${its.details}->>'userId' = ${reader.ownerId}`;
  const harnessOpen = (id: SQL) => sql`(${id} in ${seenHarnesses} or (not exists (select 1 from ${harnesses} where ${harnesses.id} = ${id})
      and exists (select 1 from ${audit} ${its} where ${its.workspaceId} = ${audit.workspaceId} and ${its.action} = 'harness.deleted'
        and ${its.resourceId} = ${id} and (${its.details}->>'access' = 'workspace' or ${owned}))))`;
  return and(
    sql`((${audit.action} not in ('workspace.runnerRegistered', 'harness.created', 'workspace.runnerAccessChanged', 'workspace.runnerRenamed')
      and (${audit.action} <> 'harness.updated' or ${audit.details}->>'access' is null)) or ${theirs})`,
    each([sql`${audit.details}->>'runnerId'`], runnerOpen),
    each([sql`case when ${audit.resourceType} = 'harness' then ${audit.resourceId} end`, sql`${audit.details}->>'harnessId'`], harnessOpen),
  )!;
}

/** What a row shows, to someone who can't open it, where a restricted item a run used would be named. */
export const RESTRICTED_ITEM = "A restricted item";

/**
 * Whether a row names a run, as `readableRows` finds them, that used a restricted item the person reading can't open
 * (`limitsOpen`, decided once for the statement): they still see the row, but `heldBack` its details. A run no longer
 * there (a deleted person's, its limits gone with it) holds too. A Job never reads such a row (`readableRows`).
 */
function holds(reader: Reader, workspaceId: string): SQL<boolean> {
  if (reader.job) return sql<boolean>`false`;
  const named = alias(runs, "named_run");
  const open = limitsOpen({ db: reader.db, ownerId: reader.ownerId }, named, sql`select ${workspaceId}`);
  const ids = sql.join(namedRuns, COMMA);
  return sql<boolean>`exists (select 1 from unnest(array[${ids}]) as held(id)
    where held.id is not null and not exists (select 1 from ${runs} ${named} where ${named.id} = held.id and ${open}))`;
}

/**
 * A held row's details: each name, and a tool call's action (`recordToolCall`), says `RESTRICTED_ITEM`. Details are never
 * content (`AuditDetails`), so the rest stays.
 */
export const heldBack = <T extends object>(details: T): T =>
  Object.fromEntries(Object.entries(details).map(([key, value]) => [key, key.endsWith("Name") || key === "action" ? RESTRICTED_ITEM : value])) as T;

/**
 * Whether a row names a tool account (its resource, or `details.toolId`) the person reading can't use: they still see the row,
 * but `heldBack` its details. One deleted since holds when its deletion says it was restricted (`recordToolLife`).
 */
export function closedAccount(reader: Reader, workspaceId: string): SQL<boolean> {
  const its = alias(audit, "its_tool_deletion");
  // Two sets, each read once for the page: the accounts closed to them, and the restricted ones deleted since.
  const closedIds = sql`(select ${tools.id} from ${tools} where ${tools.workspaceId} = ${workspaceId} and not (${openAccount(reader)})
    union all select ${its.resourceId} from ${audit} ${its} where ${its.workspaceId} = ${workspaceId} and ${its.action} = 'tool.deleted'
      and ${its.details}->>'access' = 'custom')`;
  return sql<boolean>`(coalesce(case when ${audit.resourceType} = 'tool' then ${audit.resourceId} end in ${closedIds}, false)
    or coalesce(${audit.details}->>'toolId' in ${closedIds}, false))`;
}

/**
 * Whether a skill's row names a skill the reader may not open: one still there that they can't, or one deleted while private,
 * unless the row is their own. They still see the row, with its name as `RESTRICTED_ITEM`.
 */
function closedSkill(reader: Reader, workspaceId: string): SQL<boolean> {
  const its = alias(audit, "skill_deletion");
  const theirs = reader.job
    ? sql`false`
    : sql`(${audit.ownerId} is not distinct from ${reader.ownerId} or ${audit.actor}->>'userId' is not distinct from ${reader.ownerId})`;
  const open = accessible("skill", { db: reader.db, ownerId: reader.ownerId, job: reader.job }, "view");
  // Each list read once for the page, not for each row.
  const closed = sql`(select ${skillPackages.id} from ${skillPackages} where ${skillPackages.workspaceId} = ${workspaceId} and ${open} is not true)`;
  const deletedPrivate = sql`(select ${its.resourceId} from ${audit} ${its} where ${its.workspaceId} = ${workspaceId} and ${its.action} = 'skill.deleted'
    and ${its.details}->>'access' = 'private')`;
  return sql<boolean>`(${audit.resourceType} = 'skill' and (${audit.resourceId} in ${closed} or ${audit.resourceId} in ${deletedPrivate} and not ${theirs}))`;
}

/** A cursor that isn't one of ours. */
export class AuditCursorError extends Error {}

function decode(cursor: string): z.infer<typeof Cursor> {
  try {
    return Cursor.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    throw new AuditCursorError("Invalid cursor");
  }
}

type Reader = { db: Db; ownerId: string; job: RunReader["job"]; noAccounts?: true; oversees?: boolean };

/** A scheduled workflow's hold or release (`triggers/access-wait.ts`) names it: read only by who may open it, as its item is its person's alone. */
const openWorkflowHolds = (reader: Reader, workspaceId: string): SQL =>
  // The workflows they open, read once for the page (`list-plan.test.ts`), never for each row.
  sql`(${audit.resourceType} is distinct from 'workflow' or ${audit.action} not in ('trigger.held', 'trigger.released')
    or ${audit.resourceId} in (select ${workflows.id} from ${workflows} where ${workflows.workspaceId} = ${workspaceId}
      and ${accessible("workflow", { db: reader.db, ownerId: reader.ownerId, job: reader.job }, "view")}))`;

/** The rows of the workspace `reader` may read that `filter` keeps, among a Job's `tables` (none for a person, who sees all). */
function matching(reader: Reader, workspaceId: string, filter: AuditFilter, tables: TableScope | undefined): (SQL | undefined)[] {
  const where: (SQL | undefined)[] = [
    eq(audit.workspaceId, workspaceId),
    ...jobView(tables, workspaceId),
    ownRows(reader.ownerId, !!reader.job),
    openTriggers(reader, workspaceId),
    openAgents(reader, workspaceId),
    openPages(reader, workspaceId),
    openWorkflowHolds(reader, workspaceId),
    reader.oversees ? undefined : openHeld(reader, workspaceId),
    reader.job ? readableRows(readableRun(reader)!) : undefined,
    openWorkflows(reader, workspaceId),
    reader.job || reader.noAccounts ? notInArray(audit.action, [...ACCOUNT_ACTIONS]) : undefined,
  ];
  if (filter.actorType) where.push(sql`${audit.actor}->>'type' = ${filter.actorType}`);
  if (filter.userId) where.push(sql`${audit.actor}->>'userId' = ${filter.userId}`);
  if (filter.agentId) where.push(eq(audit.actorAgentId, filter.agentId));
  if (filter.jobId) where.push(eq(audit.jobId, filter.jobId));
  if (filter.action) where.push(filter.action.includes(".") ? eq(audit.action, filter.action as never) : like(audit.action, `${filter.action}.%`));
  if (filter.resourceType) where.push(eq(audit.resourceType, filter.resourceType));
  if (filter.resourceId) where.push(eq(audit.resourceId, filter.resourceId));
  if (filter.result) where.push(eq(audit.result, filter.result));
  if (filter.from) where.push(gte(audit.at, new Date(filter.from)));
  if (filter.to) where.push(lte(audit.at, new Date(filter.to)));
  return where;
}

/** The `limit` newest rows of the workspace under `where`, with when to the microsecond and who by name. */
const newest = (reader: Reader, db: Db | Tx, workspaceId: string, where: (SQL | undefined)[], limit: number) =>
  db
    .select({
      row: audit,
      at: sql<string>`to_char(${audit.at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      // `jobAgentNameFor`, of the workspace's agent the row joins.
      agentName: orKept(
        sql`case when ${agents.id} is not null and ${agents.id} not in ${openAgentIds(reader, workspaceId)} then ${closedAgentNameSql} else ${agents.name} end`,
        // A Job actor's run: its agent's name once the agent was deleted. Read for the rows of the page alone: as a join, the
        // database could read every run of the workspace for one page.
        sql`(select ${runs.agentName} from ${runs} where ${runs.id} = ${audit.actor}->>'runId' and ${runs.workspaceId} = ${workspaceId})`,
      ),
      actorName: user.name,
      held: sql<boolean>`(${holds(reader, workspaceId)} or ${closedAccount(reader, workspaceId)})`,
      closedSkill: closedSkill(reader, workspaceId),
    })
    .from(audit)
    .leftJoin(agents, and(eq(agents.id, audit.actorAgentId), eq(agents.workspaceId, workspaceId)))
    .leftJoin(user, eq(user.id, sql`${audit.actor}->>'userId'`))
    .where(and(...where))
    .orderBy(desc(audit.at), desc(audit.id))
    .limit(limit);

/** The statement `listAudit` runs for `reader`'s first page, for a test of its plan. */
export const firstPage = (reader: Reader, workspaceId: string, tables?: TableScope) =>
  newest(reader, reader.db, workspaceId, matching(reader, workspaceId, {}, tables), AUDIT_PAGE + 1);

/**
 * What the Audit page shows of each row `filter` keeps, for a person's file: the `AUDIT_DOWNLOAD` newest, and whether more
 * matched. The rows `listAudit` gives them, without the details.
 */
export async function downloadAudit(db: Db, viewerId: string, workspaceId: string, filter: AuditFilter, tables?: TableScope) {
  const reader = { db, ownerId: viewerId, job: undefined, oversees: await can(db, workspaceId, viewerId, "oversee") };
  const where = matching(reader, workspaceId, filter, tables);
  const rows = await newest(reader, db, workspaceId, where, AUDIT_DOWNLOAD + 1);
  return {
    rows: rows.slice(0, AUDIT_DOWNLOAD).map(({ row, at, agentName, actorName }) => ({
      at,
      actorType: row.actor.type,
      /** The person's name, or the agent's; null for the scheduler and once they are deleted. */
      actorName: row.actor.type === "user" ? actorName : agentName,
      action: row.action,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      result: row.result,
      traceId: row.traceId,
    })),
    more: rows.length > AUDIT_DOWNLOAD,
  };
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
  /**
   * Who reads, and the Job reading for them if any: its rows leave out those of runs it can't read (`readableRows`) and people's
   * account rows (`ACCOUNT_ACTIONS`), which `noAccounts` leaves out too (a page's read).
   */
  viewer: string | { id: string; job?: RunReader["job"]; noAccounts?: true },
  workspaceId: string,
  filter: AuditFilter,
  cursor?: string,
  tables?: TableScope,
): Promise<{ rows: AuditRow[]; next: string | null }> {
  const { id: viewerId, job, noAccounts } = typeof viewer === "string" ? { id: viewer, job: undefined, noAccounts: undefined } : viewer;
  const oversees = !job && (await can(db, workspaceId, viewerId, "oversee"));
  const reader = { db: db as Db, ownerId: viewerId, job, oversees, ...(noAccounts ? { noAccounts } : {}) };
  const where = matching(reader, workspaceId, filter, tables);
  if (cursor) {
    const after = decode(cursor);
    where.push(sql`(${audit.at}, ${audit.id}) < (${after.at}::timestamptz, ${after.id})`);
  }
  const rows = await newest(reader, db, workspaceId, where, AUDIT_PAGE + 1);
  const page = rows.slice(0, AUDIT_PAGE);
  const last = page.at(-1);
  const named = ({ row }: (typeof page)[number]) =>
    [row.actor.type === "job" ? row.actor.runId : null, row.resourceType === "job" ? row.resourceId : null].filter((id) => id !== null);
  const opens = await readableIds(reader, page.flatMap(named));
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
  // A Job told an account's details (its name, an action called): its run keeps each restricted one as a limit, as a call does.
  if (job) {
    // Only a row that shows its name or an action: one with its id alone (a sign-in's) gives nothing of it.
    const shows = (details: { toolName?: unknown; action?: unknown }) => typeof details.toolName === "string" || typeof details.action === "string";
    const told = page
      .filter((r) => !r.held && shows(r.row.details as never))
      .flatMap(({ row }) => [row.resourceType === "tool" ? row.resourceId : null, (row.details as { toolId?: unknown }).toolId])
      .filter((id): id is string => typeof id === "string");
    await limitAccount(db, job.runId, [...new Set(told)]);
  }
  return {
    rows: page.map((r) => ({
      ...r.row,
      details: r.held || r.closedSkill ? heldBack(r.row.details) : r.row.details,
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
