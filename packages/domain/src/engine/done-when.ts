import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { audit, events, type JobProof, rows, type RunTrigger, tables } from "../db/schema.ts";
import { queryProblem } from "../data/query.ts";
import { fieldSchemas, valuesMeet } from "../data/rows.ts";
import { stored } from "../messages/index.ts";
import type { DoneWhen, PassesCheck } from "../triggers/model.ts";
import { endChecks } from "../jobs/check-proof.ts";

// A trigger's "Done when": what a Job of it must leave behind, checked by the server when the Job ends, never by a model.

/** The platform tools that add or change a row: what "it added or changed a row" counts, from the Job's own Audit rows. */
export const ROW_WRITES = ["rows_create", "rows_update"];
/** A CSV import counts once it added a row: its row says how many (`items`), none for a dry run. */
export const IMPORT = "rows_import_file";

/** What `checkResult` found: why the Job missed its check (a stored message) or null, and what it checked, as proof. */
export type CheckResult = { missed: string | null; proof: JobProof[] };

/**
 * Checks a Job that ended well against the check it started with: why it missed it, and each part checked, passed or
 * not, as its proof. A check that can't be read any more (its table or a field deleted, a condition that no longer fits
 * its field) is skipped, with no proof: a deletion fails no Job, and the trigger's sheet says so (`doneWhenProblem`).
 */
export async function checkResult(tx: Tx, run: { id: string; workspaceId: string; trigger: RunTrigger; proof: JobProof[] | null }): Promise<CheckResult> {
  const result: CheckResult = { missed: null, proof: [] };
  const check = "doneWhen" in run.trigger ? run.trigger.doneWhen : undefined;
  const missed = ranMissed(run.proof, check?.passes);
  if (!check) return { ...result, missed };
  const at = new Date().toISOString();
  if (check.wroteIn !== undefined) {
    const [table] = await tx
      .select({ name: tables.name })
      .from(tables)
      .where(and(eq(tables.id, check.wroteIn), eq(tables.workspaceId, run.workspaceId)));
    if (table) {
      const [wrote] = await tx
        .select({ id: audit.id })
        .from(audit)
        .where(
          and(
            eq(audit.workspaceId, run.workspaceId),
            eq(audit.jobId, run.id),
            eq(audit.action, "platform.call"),
            eq(audit.result, "ok"),
            or(
              inArray(sql`${audit.details}->>'tool'`, ROW_WRITES),
              and(sql`${audit.details}->>'tool' = ${IMPORT}`, sql`coalesce((${audit.details}->>'items')::int, 0) > 0`),
            ),
            sql`${audit.details}->>'tableId' = ${check.wroteIn}`,
          ),
        )
        .limit(1);
      result.proof.push({ kind: "wrote", tableId: check.wroteIn, passed: !!wrote, at });
      if (!wrote) result.missed = stored("engine.fail.doneWhen.noRow", { table: table.name });
    }
  }
  if (check.rowMeets !== undefined && run.trigger.type === "event") {
    const row = await rowChecked(tx, run.trigger.eventId, check.rowMeets);
    if (row) {
      result.proof.push({ kind: "row", version: row.version, passed: !row.missed, at });
      result.missed ??= row.missed;
    }
  }
  result.missed ??= missed;
  return result;
}

/**
 * Why the Job's runner check, which `RunnerChecks.waits` made before this and keeps in the proof itself, fails it: the latest
 * one counts, while its trigger asks for one, or once its person marked it failed (an imported Job keeps none: `imports/values.ts`).
 * Accepted without proof by its person (`check-tries.ts`), it succeeds, its failed check kept as it was.
 */
function ranMissed(proof: JobProof[] | null, passes: PassesCheck | undefined): string | null {
  const ran = endChecks(proof).at(-1);
  if (!ran || ran.at === null || ran.passed || ran.decided?.outcome === "accepted" || (!passes && ran.decided?.outcome !== "failed")) return null;
  const sha = (ran.sha ?? "").slice(0, 7);
  if (ran.error !== undefined) return stored("engine.fail.doneWhen.checkCouldntRun", { reason: ran.error });
  if (ran.github) return stored("engine.fail.doneWhen.githubFailed", { sha });
  if (ran.timedOut && passes) return stored("engine.fail.doneWhen.checkTimedOut", { minutes: passes.minutes, sha });
  return stored("engine.fail.doneWhen.checkFailed", { sha, code: ran.exitCode ?? 0 });
}

/**
 * The row whose change started the Job, checked against `filters`: its version, and why it no longer meets them (null
 * when it does). Undefined when they can't be read.
 */
async function rowChecked(
  tx: Tx,
  eventId: string,
  filters: NonNullable<DoneWhen["rowMeets"]>,
): Promise<{ version: number | null; missed: string | null } | undefined> {
  const [event] = await tx.select({ tableId: events.tableId, rowId: events.rowId }).from(events).where(eq(events.id, eventId));
  if (!event) return undefined;
  const fields = await fieldSchemas(tx, event.tableId);
  if (fields.length === 0 || queryProblem({ filters, sort: [] }, fields)) return undefined;
  const [row] = await tx.select({ values: rows.values, version: rows.version }).from(rows).where(eq(rows.id, event.rowId));
  if (!row) return { version: null, missed: stored("engine.fail.doneWhen.rowGone") };
  return { version: row.version, missed: (await valuesMeet(tx, fields, filters, row.values)) ? null : stored("engine.fail.doneWhen.rowUnmet") };
}

/** Why `check` can't be read now (a stored message), or null: what the trigger's sheet shows. Its table was the workspace's when saved. */
export async function doneWhenProblem(db: Db | Tx, check: DoneWhen, rowTableId: string | null): Promise<string | null> {
  if (check.wroteIn !== undefined) {
    const [table] = await db.select({ id: tables.id }).from(tables).where(eq(tables.id, check.wroteIn));
    if (!table) return stored("triggers.doneWhen.tableGone");
  }
  if (check.rowMeets !== undefined && rowTableId !== null) {
    const problem = queryProblem({ filters: check.rowMeets, sort: [] }, await fieldSchemas(db, rowTableId));
    if (problem) return JSON.stringify(problem);
  }
  return null;
}
