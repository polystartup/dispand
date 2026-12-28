import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { ID } from "@dispand/runner-protocol";
import { fields, rows, runs, tables } from "../db/schema.ts";
import { Filter, queryProblem } from "../data/query.ts";
import { fieldSchemas } from "../data/rows.ts";
import { floorSince, ITEM_FILTER_OPS, opensSource, recordsChanges, sourceTrigger } from "../engine/source-waits.ts";
import { filterFieldsOf } from "../triggers/model.ts";
import type { Condition } from "../engine/conditions.ts";
import { toFieldIds } from "./field-names.ts";
import { DAY_MS, DEFAULT_WAIT_DAYS, MAX_WAIT_DAYS, WAITING_TEXT } from "../engine/waits.ts";
import { meter } from "../telemetry/index.ts";
import { readableRun } from "../workspace/access.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "./call.ts";

// `jobs_wait`: a Job's agent waits for a time, for other Jobs to end, for an event on a table or a webhook or poll trigger, or for
// a row to meet filters, holding no place and no session meanwhile (`Engine.waitFor`). Only Jobs it may read, as `jobs_show`
// checks, and tables and triggers it may read, as its other calls are checked; its turn ends there.

const counts = meter("platform");

const Filters = z.array(z.strictObject(Filter.shape)).max(20);

export const WaitInput = z.strictObject({
  until: z.iso.datetime({ offset: true }).optional().describe("Go on at this time (ISO 8601). Give one of until, jobs, event or row."),
  jobs: z.array(z.string().min(1).max(ID)).min(1).max(50).optional().describe("Go on once these Jobs (their ids) end."),
  all: z.boolean().optional().describe("With jobs: true (the default) to wait for all of them, false for the first one to end."),
  event: z
    .strictObject({
      table: z.string().min(1).max(ID).optional().describe("A table's id: go on once one of its rows is created or changed by anyone but this Job."),
      trigger: z.string().min(1).max(ID).optional().describe("A webhook or poll trigger's id: go on once a new item arrives on it. Give table or trigger."),
      operation: z.enum(["created", "updated"]).optional().describe("With table: only a row created, or only one changed. Either, without it."),
      filters: Filters.optional().describe(
        "With table: the values the row must have once changed; fieldId takes the field's name. With trigger: the values the item must have, only on the fields its trigger lists as Fields agents may filter on; fieldId takes the field's path, op is or is-not.",
      ),
      since: z
        .string()
        .min(1)
        .max(ID)
        .optional()
        .describe(
          "An earlier event wait of this Job on the same source (its id, as its result gave it): also count what came after it and was not told yet, even before this call.",
        ),
    })
    .optional()
    .describe("Go on once something happens on a source."),
  row: z
    .strictObject({
      id: z.string().min(1).max(ID).describe("The row's id."),
      filters: Filters.min(1).describe("The values it must have. fieldId takes the field's name."),
    })
    .optional()
    .describe("Go on once this row has these values, changed by anyone but this Job. If it has them already, nothing waits."),
  deadline: z.iso
    .datetime({ offset: true })
    .optional()
    .describe(`With jobs, event or row: when to go on anyway (ISO 8601). By default in ${DEFAULT_WAIT_DAYS} days, at most ${MAX_WAIT_DAYS}.`),
});

export const WAIT_DESCRIPTION = `Waits, holding nothing, until a time comes (until), until other Jobs end (jobs, all or any of them), until a row of a table is created or changed or an item arrives on a webhook or poll trigger (event), or until a row has given values (row), then goes on in this same Job, told what happened: which Jobs ended and how (done, failed, stopped), the change or item and its values, or that the deadline passed. Not a conversation's messages. Calling it ends your turn: stop working after it. Every wait has a deadline, ${DEFAULT_WAIT_DAYS} days by default and at most ${MAX_WAIT_DAYS} days away. Use it instead of checking again and again.`;

/** The same answer for every Job it may not wait for, so a Job learns nothing about what it can't read. */
const NOT_FOUND = "Not found: jobs names a Job you may not read";
const FULL = "This workspace has too many waits open: go on without waiting, or check again later";
const BOTH = "Give one of until, jobs, event or row; all goes with jobs only, deadline not with until";
/** A table, row or trigger it may not read, or that isn't there: told as the platform's other calls tell it. */
const NO_SOURCE = "Not found";
const ONE_SOURCE = "event takes table or trigger, not both; operation goes with table";
const UNLISTED = "A filter names a field its trigger doesn't let agents filter on: use only the fields its settings list (Fields agents may filter on)";
const ITEM_OPS = "A filter on a trigger's item compares with is or is-not, and gives a value";
const NO_SINCE = "since names no earlier event wait of this Job on that source";
const NOT_EVENTS = "Only a primitive table's rows can be waited for: its changes must be events (Changes to its rows are events, in its menu)";
const OFF = "That trigger is turned off: nothing arrives on it";
const OUT_OF_RANGE = `Pick a time between now and ${MAX_WAIT_DAYS} days from now`;
const NOT_HERE = "This Job can't wait now: it has no session going";
const SELF = "jobs names this Job itself: it can't end while it waits";

export async function waitTool(app: PlatformApp, job: JobIdentity, input: z.infer<typeof WaitInput>): Promise<ToolResult> {
  const refuse = (result: string, error: string): ToolResult => {
    counts.counter("dispand.waits.calls").add(1, { "dispand.result": result });
    return { ok: false, error };
  };
  const given = [input.until, input.jobs, input.event, input.row].filter((v) => v !== undefined).length;
  if (given !== 1 || (input.until && input.deadline) || (!input.jobs && input.all !== undefined)) return refuse("invalid", BOTH);
  const now = Date.now();
  const dueAt = new Date(input.until ?? input.deadline ?? now + DEFAULT_WAIT_DAYS * DAY_MS);
  if (dueAt.getTime() > now + MAX_WAIT_DAYS * DAY_MS || (input.deadline && dueAt.getTime() <= now)) return refuse("invalid", OUT_OF_RANGE);
  const ids = [...new Set(input.jobs ?? [])];
  if (ids.includes(job.runId)) return refuse("invalid", SELF);
  if (ids.length) {
    // What this Job may read (`readableRun`), as `jobs_show` reads it: hidden and missing answer alike.
    const seen = await app.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(inArray(runs.id, ids), eq(runs.source, "agent"), readableRun({ db: app.db, ownerId: job.ownerId, job })));
    if (seen.length !== ids.length) return refuse("not-found", NOT_FOUND);
  }
  let condition: Condition = ids.length
    ? { kind: "linked", runIds: ids, match: input.all === false ? "any" : "all", dueAt }
    : { kind: "time", runIds: null, match: null, dueAt };
  if (input.event || input.row) {
    const sourced = await sourceCondition(app, job, input, dueAt);
    if (typeof sourced === "string") return refuse(sourced === NO_SOURCE ? "not-found" : "invalid", sourced);
    condition = sourced;
  }
  const { outcome, id, text } = await app.engine.waitFor(job.runId, condition);
  if (outcome === "full") return refuse("full", FULL);
  if (outcome === "none") return refuse("not-here", NOT_HERE);
  counts.counter("dispand.waits.calls").add(1, { "dispand.result": outcome });
  // An event wait's id, for a later wait's since: what comes between the two is still counted then.
  const since = condition.kind === "event" && id ? { wait: id } : {};
  if (outcome === "met") return { ok: true, output: { waiting: false, text: text ?? "Already happened: go on with your work.", ...since } };
  return { ok: true, output: { waiting: true, text: WAITING_TEXT, ...since } };
}

/**
 * An event or a row wait's condition, its fields named by id, or the words of its refusal: a table, row or trigger the Job may not
 * read is refused as one that isn't there (`NO_SOURCE`), and so are filters on a table it may not read.
 */
async function sourceCondition(app: PlatformApp, job: JobIdentity, input: z.infer<typeof WaitInput>, dueAt: Date): Promise<Condition | string> {
  const base = { runIds: null, match: null, dueAt };
  const event = input.event;
  if (event?.trigger) {
    if (event.table || event.operation) return ONE_SOURCE;
    const trigger = await sourceTrigger(app.db, job.runId, event.trigger);
    if (!trigger) return NO_SOURCE;
    if (!trigger.enabled) return OFF;
    // Only on the fields its trigger lists (`FilterFields`): one more is refused, never kept.
    const filters = event.filters ?? [];
    if (filters.some((f) => !filterFieldsOf(trigger.config).includes(f.fieldId))) return UNLISTED;
    if (filters.some((f) => !ITEM_FILTER_OPS.includes(f.op) || f.value === undefined)) return ITEM_OPS;
    const floor = event.since ? await floorSince(app.db, job.runId, event.since, { triggerId: trigger.id }) : null;
    if (event.since && floor === null) return NO_SINCE;
    return { ...base, kind: "event", triggerId: trigger.id, filters: filters.length ? filters : null, ...floor };
  }
  let tableId = event?.table;
  if (input.row) {
    const [row] = await app.db
      .select({ tableId: rows.tableId })
      .from(rows)
      .innerJoin(tables, eq(tables.id, rows.tableId))
      .where(and(eq(rows.id, input.row.id), eq(tables.workspaceId, job.workspaceId)));
    tableId = row?.tableId;
  }
  if (!tableId) return event ? ONE_SOURCE : NO_SOURCE;
  if (!(await opensSource(app.db, job.runId, tableId))) return NO_SOURCE;
  if (!(await recordsChanges(app.db, tableId))) return NOT_EVENTS;
  // Fields by name become ids, as every data call's do; filters that don't fit their fields are refused.
  const [table] = await app.db.select({ name: tables.name }).from(tables).where(eq(tables.id, tableId));
  const known = await app.db.select({ id: fields.id, name: fields.name }).from(fields).where(eq(fields.tableId, tableId));
  const byId = toFieldIds({ query: { filters: input.row?.filters ?? event?.filters ?? [] } }, known, `“${table?.name ?? ""}”`);
  if ("error" in byId) return byId.error;
  const filters = (byId.input as { query: { filters: z.infer<typeof Filters> } }).query.filters;
  const problem = queryProblem({ filters, sort: [] }, await fieldSchemas(app.db, tableId));
  if (problem) return "A filter doesn't fit its field: check the field's type and what it can be compared with";
  if (input.row) return { ...base, kind: "row", tableId, rowId: input.row.id, filters };
  const floor = event?.since ? await floorSince(app.db, job.runId, event.since, { tableId }) : null;
  if (event?.since && floor === null) return NO_SINCE;
  return { ...base, kind: "event", tableId, operation: event?.operation ?? null, filters: filters.length ? filters : null, ...floor };
}
