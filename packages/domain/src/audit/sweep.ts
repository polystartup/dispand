import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { audit, questions, spending, spendingCalls, workspaces } from "../db/schema.ts";
import { eachScope, inScope, type Scope, SYSTEM } from "../db/scope.ts";
import { errorKind } from "../log.ts";
import { pastAuditPeriod } from "../retention/period.ts";
import { shareHolds } from "../workspace/hold.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";

const traces = tracer("audit");
const counts = meter("audit");
const spendingCounts = meter("spending");

/** Rows deleted per statement, so one sweep never holds a long lock on a large table. */
export const SWEEP_BATCH = 1000;

/** Rows past their organization's retention, set by its owner. */
const past = (now: Date) => pastAuditPeriod(audit.at, audit.workspaceId, now);

/** Model calls of the ledger past it, as Audit rows are (`spending/ledger.ts`). */
const pastCalls = (now: Date) => pastAuditPeriod(spendingCalls.at, spendingCalls.workspaceId, now);

/**
 * A budget's period that ended past it, or a limit per Job's source whose items closed past it:
 * kept while an item about it is open, since its items go with it.
 */
const pastSpending = (now: Date) => {
  const items = (where: SQL) => sql`(select ${where} from ${questions} where ${questions.spendingId} = ${spending.id})`;
  return and(
    sql`not exists (select 1 from ${questions} where ${questions.spendingId} = ${spending.id} and ${questions.status} = 'pending')`,
    or(
      pastAuditPeriod(spending.periodEnd, spending.workspaceId, now),
      and(isNull(spending.periodEnd), pastAuditPeriod(items(sql`max(${questions.answeredAt})`), spending.workspaceId, now)),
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
    const gone = await db.transaction(async (tx) => {
      const batch = await tx.select({ id: table.id, workspaceId: table.workspaceId }).from(table).where(where).limit(SWEEP_BATCH);
      if (batch.length === 0) return 0;
      await shareHolds(
        tx,
        batch.map((r) => r.workspaceId),
      );
      const ids = batch.map((r) => r.id);
      return (
        await tx
          .delete(table)
          .where(and(inArray(table.id, ids), where))
          .returning({ id: table.id })
      ).length;
    });
    removed += gone;
    if (gone < SWEEP_BATCH) return removed;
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
