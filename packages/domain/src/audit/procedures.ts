import { ORPCError } from "@orpc/server";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import type { Db } from "../db/client.ts";
import { organizations, workspaces } from "../db/schema.ts";
import { hiddenTables, personScope } from "../data/table-access.ts";
import type { TableScope } from "../platform/bundles.ts";
import { type JobIdentity, rightsOf } from "../platform/rights.ts";
import { type Admitted, type InitialContext, memberProcedure, notJob, permittedTo } from "../rpc/context.ts";
import { dailyAudit, DailyRange, daysIn, unknownZone } from "./daily.ts";
import { AuditCursorError, AuditListInput, downloadAudit, listAudit, PersonAuditFilter } from "./list.ts";
import { calledBy, recordAudit } from "./record.ts";
import { message } from "../messages/index.ts";
import { readableRun } from "../workspace/access.ts";

/**
 * The tables whose rows a Job is told of: of its own, those it opens now (one only managers open is a use of it). A person's: all while they manage
 * the workspace, else every one but those only managers open, whatever permission let them read the Audit.
 */
async function tablesFor(context: { db: Db; job?: JobIdentity; actorId: string; access: { workspaceId: string } }): Promise<TableScope | undefined> {
  if (!context.job) return personScope(context.db, context.access.workspaceId, context.actorId);
  const { runId, workspaceId } = context.job;
  const tables = (await rightsOf(context.db, context.job))?.tables ?? [];
  if (!Array.isArray(tables)) return tables;
  const hidden = await hiddenTables(context.db, { type: "job", runId, workspaceId }, tables);
  return tables.filter((id) => !hidden.has(id));
}

/** Who reads the Audit: a manager, or a Job while the person behind it is one. */
type AuditReader = Pick<InitialContext, "db" | "job"> & Pick<Admitted, "actorId" | "access">;
export const AuditPageInput = AuditListInput.extend(PersonAuditFilter.shape);

/**
 * The workspace's Audit rows, newest first, a page at a time (`listAudit`), narrowed by any filter.
 * Called by a Job (`audit_list`, `configure`): only rows naming no table or a table of the Job's, no run it can't read, and no person's account rows (`ACCOUNT_ACTIONS`).
 * That tool's own schema leaves out the person (`platform/tools.ts`).
 */
export async function auditPage(context: AuditReader, input: z.infer<typeof AuditPageInput>) {
  const { cursor, ...filter } = input;
  const tables = await tablesFor(context);
  try {
    // A Job leaves out the rows of runs it can't read; a manager reading the Audit as a person sees them, ids only.
    return await listAudit(context.db, { id: context.actorId, job: context.job }, context.access.workspaceId, filter, cursor, tables);
  } catch (err) {
    if (err instanceof AuditCursorError) throw new ORPCError("BAD_REQUEST", message("audit.badCursor"));
    throw err;
  }
}

/**
 * The rows the page's filter keeps, for a file the browser makes (`downloadAudit`). A download that gave any leaves its own row,
 * saying how many, never what it was narrowed to: without that row, no download.
 */
const download = permittedTo("audit")
  .use(notJob)
  .input(PersonAuditFilter)
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const given = await downloadAudit(context.db, context.actorId, workspaceId, input, await tablesFor(context));
    if (!given.rows.length) return given;
    await recordAudit(context.db, {
      ...calledBy(context),
      action: "audit.downloaded",
      resource: { type: "workspace", id: workspaceId },
      details: { items: given.rows.length },
    });
    return given;
  });

/**
 * The workspace's Audit rows counted per day of a range (`dailyAudit`): the rows `list` reads, so
 * a Job sees the same as there, and counts only. A range is at most the organization's retention.
 */
export async function auditDays(context: AuditReader, input: DailyRange) {
  const workspaceId = context.access.workspaceId;
  const [org] = await context.db
    .select({ days: organizations.auditRetentionDays })
    .from(workspaces)
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .where(eq(workspaces.id, workspaceId));
  const days = daysIn(input);
  if (!org || days < 1 || days > org.days) throw new ORPCError("BAD_REQUEST", message("audit.dailyRange", { days: org?.days ?? 0 }));
  const tables = await tablesFor(context);
  try {
    const readable = context.job ? readableRun({ db: context.db, job: context.job, ownerId: context.actorId }) : undefined;
    return { timeZone: input.timeZone, days: await dailyAudit(context.db, workspaceId, input, tables, readable) };
  } catch (err) {
    if (unknownZone(err)) throw new ORPCError("BAD_REQUEST", message("workflows.schedule.unknownTimezone"));
    throw err;
  }
}

const list = permittedTo("audit")
  .input(AuditPageInput)
  .handler(({ input, context }) => auditPage(context, input));
const daily = permittedTo("audit")
  .input(DailyRange)
  .handler(({ input, context }) => auditDays(context, input));

/** Where a trace is opened (`DISPAND_TRACE_URL`, with `{traceId}`), for the Audit page's links; null when it isn't set. */
const traceUrl = memberProcedure.handler(({ context }) => ({ traceUrl: context.traceUrl ?? null }));

export const audit = { list, download, daily, traceUrl };
