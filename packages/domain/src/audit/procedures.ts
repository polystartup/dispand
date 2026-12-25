import { ORPCError } from "@orpc/server";
import { eq } from "drizzle-orm";
import { organizations, workspaces } from "../db/schema.ts";
import { rightsOf } from "../platform/rights.ts";
import { managerProcedure, memberProcedure, notJob } from "../rpc/context.ts";
import { dailyAudit, DailyRange, daysIn } from "./daily.ts";
import { AuditCursorError, AuditListInput, downloadAudit, listAudit, PersonAuditFilter } from "./list.ts";
import { calledBy, recordAudit } from "./record.ts";
import { message } from "../messages/index.ts";
import { readableRun } from "../workspace/access.ts";

/**
 * The workspace's Audit rows, newest first, a page at a time (`listAudit`), narrowed by any filter.
 * Called by a Job (`audit_list`, `configure`): only rows naming no table or a table of the Job's, no run it can't read, and no person's account rows (`ACCOUNT_ACTIONS`).
 * That tool's own schema leaves out the person (`platform/tools.ts`).
 */
const list = managerProcedure.input(AuditListInput.extend(PersonAuditFilter.shape)).handler(async ({ input, context }) => {
  const { cursor, ...filter } = input;
  const tables = context.job ? ((await rightsOf(context.db, context.job))?.tables ?? []) : "all";
  try {
    // A Job leaves out the rows of runs it can't read; a manager reading the Audit as a person sees them, ids only.
    return await listAudit(context.db, { id: context.actorId, job: context.job }, context.access.workspaceId, filter, cursor, tables);
  } catch (err) {
    if (err instanceof AuditCursorError) throw new ORPCError("BAD_REQUEST", message("audit.badCursor"));
    throw err;
  }
});

/**
 * The rows the page's filter keeps, for a file the browser makes (`downloadAudit`). A download that gave any leaves its own row,
 * saying how many, never what it was narrowed to: without that row, no download.
 */
const download = managerProcedure
  .use(notJob)
  .input(PersonAuditFilter)
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const given = await downloadAudit(context.db, context.actorId, workspaceId, input);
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
const daily = managerProcedure.input(DailyRange).handler(async ({ input, context }) => {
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
});

/** Where a trace is opened (`DISPAND_TRACE_URL`, with `{traceId}`), for the Audit page's links; null when it isn't set. */
const traceUrl = memberProcedure.handler(({ context }) => ({ traceUrl: context.traceUrl ?? null }));

export const audit = { list, download, daily, traceUrl };
