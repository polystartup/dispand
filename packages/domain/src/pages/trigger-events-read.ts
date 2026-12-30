import { limitsOpenToAll } from "../access/limits.ts";
import { everyone } from "../access/kinds.ts";
import { type AnyColumn, and, desc, eq, exists, inArray, isNull, lt, ne, not, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { idInScope, marksOf } from "../data/table-access.ts";
import { inSnapshot, type Tx } from "../db/client.ts";
import { agents, BUDGET_PERIODS, BUDGET_SCOPES, events, eventFires, pollItems, runs, TRIGGER_KINDS, triggerFires, triggers } from "../db/schema.ts";
import { INTERACTION, JOB } from "../triggers/model.ts";
import { visibleJobs } from "../jobs/procedures.ts";
import type { PageRead } from "./reads.ts";

// What the workspace's triggers did, for a page that watches a team of agents: each change, due time, poll item and
// delivery a trigger received, and whether it started a Job, waited, was skipped, refused or stopped. Never a private
// trigger's or a private agent's; never what came (a row's values, an item's content or id, a fire's message); a Job by
// its id only when the page rule lets it through (`visibleJobs`, no conversation's, none marked for managers, even to a manager).

/** The lines a read gives at most, newest first: the next are read with `before`. */
const SHOWN = 50;

export const STATUSES = ["started", "held", "skipped", "refused", "stopped"] as const;
/** What each recorded status is, in the page's words: `deferred` waits for its turn (`held`); the skipped ones say why in `detail`. */
export const statusOf: Record<string, (typeof STATUSES)[number]> = {
  started: "started",
  deferred: "held",
  "skipped-same-agent": "skipped",
  "skipped-overlap": "skipped",
  "out-of-scope": "skipped",
  refused: "refused",
  stopped: "stopped",
};
export const DETAILS = ["skipped-same-agent", "skipped-overlap", "out-of-scope"] as const;

const TriggerEvent = z.object({
  id: z.string(),
  triggerId: z.string(),
  triggerName: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  kind: z.enum(TRIGGER_KINDS).describe("The trigger's kind: a table change (primitive), a schedule, a poll or a webhook"),
  at: z.date().describe("When it came"),
  status: z.enum(STATUSES).describe("What it did: started a Job, waits its turn (held), was skipped, refused or stopped"),
  detail: z.enum(DETAILS).nullable().describe("Why it was skipped: the agent's own change, a Job still going, or out of the trigger's scope"),
  heldBy: z
    .object({ scope: z.enum(BUDGET_SCOPES), period: z.enum(BUDGET_PERIODS) })
    .nullable()
    .describe("While held by a budget: whose budget, and its period"),
  startedAt: z.date().nullable().describe("When its Job was created"),
  jobId: z.string().nullable().describe("Its Job, when the person who has the page open may see it in a page"),
  tableId: z.string().nullable().describe("A table change's table, when the person may open it"),
  rowId: z.string().nullable(),
});

type Line = z.infer<typeof TriggerEvent>;

/**
 * The latest of what the workspace's triggers did, newest first, of one trigger or agent if given, before a time if given:
 * ids, kinds, statuses and times; the next with `before` and `beforeId`, the last line's `at` and `id`. A table change of a
 * table the opener may not open, or of one deleted that only managers then read, is left out.
 */
export const triggerEventsRead: PageRead = {
  name: "trigger_events",
  input: z.object({
    triggerId: z.string().max(64).optional(),
    agentId: z.string().max(64).optional(),
    before: z.coerce.date().optional(),
    beforeId: z.string().max(64).optional(),
  }),
  output: z.array(TriggerEvent),
  read: (context, input: { triggerId?: string; agentId?: string; before?: Date; beforeId?: string }) =>
    // One snapshot: what may be read is checked with what is read.
    inSnapshot(context.db, async (tx) => {
      const shown = await tx
        .select({ id: triggers.id, name: triggers.name, kind: triggers.kind, config: triggers.config, agentId: agents.id, agentName: agents.name })
        .from(triggers)
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(
          and(
            eq(agents.workspaceId, context.access.workspaceId),
            everyone("trigger"),
            everyone("agent"),
            input.triggerId ? eq(triggers.id, input.triggerId) : undefined,
            input.agentId ? eq(agents.id, input.agentId) : undefined,
          ),
        );
      if (shown.length === 0) return [];
      const byId = new Map(shown.map((t) => [t.id, t]));
      const ids = [...byId.keys()];
      // The Jobs a page may name: no conversation's, none marked for managers, even to a manager.
      const readable = and(
        visibleJobs({ ...context, db: tx, job: undefined }),
        isNull(runs.conversationId),
        not(runs.managersOnly),
        limitsOpenToAll(tx, runs, sql`${context.access.workspaceId}`),
      );
      // The power names no table, so, as "all", it reaches none only managers open, whoever opens the page: a member approved it.
      // Checked in the statement that counts the lines, so nothing else is told, not even by a gap. A table deleted since counts
      // as managers only (`markOf`), and a Take next list on such a table tells nothing of its rows, earlier tables' included.
      const lists = shown.flatMap((t) => (t.config.kind === "primitive" && t.config.take ? [{ id: t.id, tableId: t.config.tableId }] : []));
      const closed = new Set(
        (
          await marksOf(
            tx,
            context.access.workspaceId,
            lists.map((l) => l.tableId),
          )
        ).flatMap((t) => (t.managersOnly ? [t.id] : [])),
      );
      const changing = ids.filter((id) => !lists.some((l) => l.id === id && closed.has(l.tableId)));
      const cursor = input.before && { at: input.before, id: input.beforeId };
      const [changes, due, items] = await Promise.all([changesOf(tx, changing, readable, cursor), dueOf(tx, ids, cursor), itemsOf(tx, ids, cursor)]);
      const lines = [
        // A change of a built-in table (a Job's, a Question's) names no row of a table.
        ...changes.map((c) => ({ ...c, ...(BUILT_IN.includes(c.tableId) ? { tableId: null, rowId: null } : {}) })),
        ...due.map((d) => ({ ...d, heldBy: null, tableId: null, rowId: null })),
        ...items.map((i) => ({ ...i, tableId: null, rowId: null })),
      ]
        .sort((x, y) => y.at.getTime() - x.at.getTime() || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0))
        .slice(0, SHOWN);
      const runIds = [...new Set(lines.flatMap((l) => (l.runId ? [l.runId] : [])))];
      const open = new Set(
        runIds.length
          ? (
              await tx
                .select({ id: runs.id })
                .from(runs)
                .where(and(inArray(runs.id, runIds), readable))
            ).map((r) => r.id)
          : [],
      );
      return lines.map((l): Line => {
        const trigger = byId.get(l.triggerId)!;
        return {
          id: l.id,
          triggerId: trigger.id,
          triggerName: trigger.name,
          agentId: trigger.agentId,
          agentName: trigger.agentName,
          kind: trigger.kind,
          at: l.at,
          status: statusOf[l.status]!,
          detail: (DETAILS as readonly string[]).includes(l.status) ? (l.status as Line["detail"]) : null,
          // Only while it waits: one dropped or refused since may keep its holder.
          heldBy: l.heldBy && l.status === "deferred" ? { scope: l.heldBy.scope, period: l.heldBy.period } : null,
          startedAt: l.startedAt,
          jobId: l.runId && open.has(l.runId) ? l.runId : null,
          tableId: l.tableId,
          rowId: l.rowId,
        };
      });
    }),
};

/** The built-in primitives' `events` tables: no table of the workspace. */
const BUILT_IN: string[] = [JOB, INTERACTION];

type Cursor = { at: Date; id?: string } | undefined;

/** Older than the cursor, in the lines' order (newest first, then the greater id): lines of one time go on past it by id. */
const before = (time: AnyColumn, id: AnyColumn, cursor: Cursor): SQL | undefined =>
  cursor && (cursor.id === undefined ? lt(time, cursor.at) : or(lt(time, cursor.at), and(eq(time, cursor.at), lt(id, cursor.id))));

/** A table change's (or a Job's or an Approval's, on their built-in tables) fires: one per change and trigger, of tables open to all. */
const changesOf = (tx: Tx, ids: string[], jobs: SQL | undefined, cursor: Cursor) =>
  tx
    .select({
      id: eventFires.id,
      triggerId: eventFires.triggerId,
      at: eventFires.createdAt,
      status: eventFires.status,
      heldBy: eventFires.heldBy,
      startedAt: eventFires.startedAt,
      runId: eventFires.runId,
      tableId: events.tableId,
      rowId: events.rowId,
    })
    .from(eventFires)
    .innerJoin(events, eq(events.id, eventFires.eventId))
    .where(
      and(
        inArray(eventFires.triggerId, ids),
        or(
          // A Job's start or end, of a Job a page may name: no trigger watches Questions and Approvals.
          and(
            eq(events.tableId, JOB),
            exists(
              tx
                .select({ id: runs.id })
                .from(runs)
                .where(and(eq(runs.id, events.rowId), jobs)),
            ),
          ),
          // A table open to all: as "all", none only managers open, nor one deleted since.
          idInScope("all", events.tableId),
        ),
        before(eventFires.createdAt, eventFires.id, cursor),
      ),
    )
    .orderBy(desc(eventFires.createdAt), desc(eventFires.id))
    .limit(SHOWN);

/** A schedule's due times, at the time each was due: a catch-up after downtime or a hold starts later. */
const dueOf = (tx: Tx, ids: string[], cursor: Cursor) =>
  tx
    .select({
      id: triggerFires.id,
      triggerId: triggerFires.triggerId,
      at: triggerFires.scheduledFor,
      status: triggerFires.status,
      runId: triggerFires.runId,
      createdAt: triggerFires.createdAt,
    })
    .from(triggerFires)
    .where(and(inArray(triggerFires.triggerId, ids), before(triggerFires.scheduledFor, triggerFires.id, cursor)))
    .orderBy(desc(triggerFires.scheduledFor), desc(triggerFires.id))
    .limit(SHOWN)
    .then((found) => found.map(({ createdAt, ...f }) => ({ ...f, startedAt: f.status === "started" ? createdAt : null })));

/**
 * A poll's or a webhook's items, as their trigger's page lists them: never the first poll's (`baseline`, which starts
 * nothing), nor a Job's own (`own`), nor one left from when the trigger was private (made `baseline`, `leavePrivatePeriod`).
 */
const itemsOf = (tx: Tx, ids: string[], cursor: Cursor) =>
  tx
    .select({
      id: pollItems.id,
      triggerId: pollItems.triggerId,
      at: pollItems.firstSeen,
      status: pollItems.status,
      heldBy: pollItems.heldBy,
      startedAt: pollItems.startedAt,
      runId: pollItems.runId,
    })
    .from(pollItems)
    .where(
      and(inArray(pollItems.triggerId, ids), ne(pollItems.status, "baseline"), ne(pollItems.status, "own"), before(pollItems.firstSeen, pollItems.id, cursor)),
    )
    .orderBy(desc(pollItems.firstSeen), desc(pollItems.id))
    .limit(SHOWN);
