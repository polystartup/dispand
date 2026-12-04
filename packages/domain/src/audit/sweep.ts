import { and, eq, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.ts";
import { audit, organizations, questions, spending, spendingCalls, workspaces } from "../db/schema.ts";
import { eachScope, inScope, type Scope, SYSTEM } from "../db/scope.ts";
import { errorKind } from "../log.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";

const traces = tracer("audit");
const counts = meter("audit");
const spendingCounts = meter("spending");

/** Rows deleted per statement, so one sweep never holds a long lock on a large table. */
export const SWEEP_BATCH = 1000;

/** Its organization's retention, `organizations.audit_retention_days`, before `now`, for a row of workspace `workspaceId`. */
const cutoff = (now: Date, workspaceId: AnyPgColumn) =>
  sql`${now.toISOString()}::timestamptz - make_interval(days => (select ${organizations.auditRetentionDays} from ${organizations} join ${workspaces} on ${workspaces.organizationId} = ${organizations.id} where ${workspaces.id} = ${workspaceId}))`;

/** Rows past their organization's retention, set by its owner. */
const past = (now: Date) => lt(audit.at, cutoff(now, audit.workspaceId));

/** Model calls of the ledger past it, as Audit rows are (`spending/ledger.ts`). */
const pastCalls = (now: Date) => lt(spendingCalls.at, cutoff(now, spendingCalls.workspaceId));

/**
 * A budget's period that ended past it, or a limit per Job's source whose items closed past it:
 * kept while an item about it is open, or mutes its budget still (`spending/items.ts`), since its
 * items go with it.
 */
const pastSpending = (now: Date) => {
  const items = (where: SQL) => sql`(select ${where} from ${questions} where ${questions.spendingId} = ${spending.id})`;
  return and(
    sql`not exists (select 1 from ${questions} where ${questions.spendingId} = ${spending.id} and ${questions.status} = 'pending')`,
    sql`not exists (select 1 from ${questions} where ${questions.spendingId} = ${spending.id} and ${questions.answer}->>'action' = 'muted' and (${questions.answer}->>'until')::timestamptz > ${now.toISOString()}::timestamptz)`,
    or(
      lt(spending.periodEnd, cutoff(now, spending.workspaceId)),
      and(isNull(spending.periodEnd), lt(items(sql`max(${questions.answeredAt})`), cutoff(now, spending.workspaceId))),
    ),
  );
};

/** The workspaces with a row past their organization's retention, read under SYSTEM from ids and times only. */
export async function auditSweepScopes(db: Db, now: Date): Promise<Scope[]> {
  const scope = { organizationId: workspaces.organizationId, workspaceId: workspaces.id };
  const found = new Map<string, Scope>();
  for (const listing of [
    () => db.selectDistinct(scope).from(audit).innerJoin(workspaces, eq(workspaces.id, audit.workspaceId)).where(past(now)),
    () => db.selectDistinct(scope).from(spendingCalls).innerJoin(workspaces, eq(workspaces.id, spendingCalls.workspaceId)).where(pastCalls(now)),
    () => db.selectDistinct(scope).from(spending).innerJoin(workspaces, eq(workspaces.id, spending.workspaceId)).where(pastSpending(now)),
  ])
    for (const s of await inScope(SYSTEM, listing)) found.set(s.workspaceId, s);
  return [...found.values()];
}

/** Deletes the rows `where` selects by `id`, in batches of `SWEEP_BATCH` until none is left: how many went. */
async function sweep(db: Db, table: typeof audit | typeof spendingCalls | typeof spending, where: SQL | undefined): Promise<number> {
  let removed = 0;
  for (;;) {
    const batch = db.select({ id: table.id }).from(table).where(where).limit(SWEEP_BATCH);
    const gone = await db.delete(table).where(inArray(table.id, batch)).returning({ id: table.id });
    removed += gone.length;
    if (gone.length < SWEEP_BATCH) return removed;
  }
}

/**
 * Deletes the Audit rows past their organization's retention, per workspace (`eachScope`; once, as
 * is, on a single-tenant database), in batches of `SWEEP_BATCH` until none is left. Only Audit
 * rows, and the spending records kept as long (`pastCalls`, `pastSpending`): events and memory are
 * not subject to it. Which rows of a batch go first doesn't matter, so the batch takes them in no order.
 */
export async function sweepAudit(db: Db, now: Date): Promise<{ removed: number }> {
  return inSpan(traces, "audit.sweep", {}, errorKind, async (span) => {
    let removed = 0;
    let spent = 0;
    await eachScope(
      db,
      (db) => auditSweepScopes(db, now),
      async () => {
        removed += await sweep(db, audit, past(now));
        spent += await sweep(db, spendingCalls, pastCalls(now));
        spent += await sweep(db, spending, pastSpending(now));
      },
    );
    span.setAttributes({ "dispand.audit.swept": removed, "dispand.spending.swept": spent });
    if (removed > 0) counts.counter("dispand.audit.swept").add(removed);
    if (spent > 0) spendingCounts.counter("dispand.spending.swept", { description: "Spending records past the Audit's period, deleted" }).add(spent);
    return { removed };
  });
}
