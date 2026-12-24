import { ORPCError } from "@orpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { organizations, workspaces } from "../db/schema.ts";
import { rightsOf } from "../platform/rights.ts";
import { type Admitted, type InitialContext, managerProcedure, memberProcedure } from "../rpc/context.ts";
import { dailyAudit, DailyRange, daysIn } from "./daily.ts";
import { AuditCursorError, AuditFilter, listAudit } from "./list.ts";
import { message } from "../messages/index.ts";
import { readableRun } from "../workspace/access.ts";

/** Who reads the Audit: a manager, or a Job while the person behind it is one. */
type AuditReader = Pick<InitialContext, "db" | "job"> & Pick<Admitted, "actorId" | "access">;
export const AuditPageInput = AuditFilter.extend({ cursor: z.string().max(1000).optional() });

/**
 * The workspace's Audit rows, newest first, a page at a time (`listAudit`), narrowed by any filter.
 * Called by a Job (`audit_list`, `configure`): only rows naming no table or a table of the Job's, and no run it can't read.
 */
export async function auditPage(context: AuditReader, input: z.infer<typeof AuditPageInput>) {
  const { cursor, ...filter } = input;
  const tables = context.job ? ((await rightsOf(context.db, context.job))?.tables ?? []) : "all";
  try {
    // A Job leaves out the rows of runs it can't read; a manager reading the Audit as a person sees them, ids only.
    return await listAudit(context.db, { id: context.actorId, job: context.job }, context.access.workspaceId, filter, cursor, tables);
  } catch (err) {
    if (err instanceof AuditCursorError) throw new ORPCError("BAD_REQUEST", message("audit.badCursor"));
    throw err;
  }
}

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
  const tables = context.job ? ((await rightsOf(context.db, context.job))?.tables ?? []) : "all";
  try {
    const readable = context.job ? readableRun({ db: context.db, job: context.job, ownerId: context.actorId }) : undefined;
    return { timeZone: input.timeZone, days: await dailyAudit(context.db, workspaceId, input, tables, readable) };
  } catch (err) {
    // The database doesn't know the zone (22023: not recognized).
    const e = err as { code?: unknown; cause?: { code?: unknown } };
    if (e.code === "22023" || e.cause?.code === "22023") throw new ORPCError("BAD_REQUEST", message("workflows.schedule.unknownTimezone"));
    throw err;
  }
}

const list = managerProcedure.input(AuditPageInput).handler(({ input, context }) => auditPage(context, input));
const daily = managerProcedure.input(DailyRange).handler(({ input, context }) => auditDays(context, input));

/** Where a trace is opened (`DISPAND_TRACE_URL`, with `{traceId}`), for the Audit page's links; null when it isn't set. */
const traceUrl = memberProcedure.handler(({ context }) => ({ traceUrl: context.traceUrl ?? null }));

export const audit = { list, daily, traceUrl };
