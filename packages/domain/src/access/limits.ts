import { and, type Column, eq, exists, not, notExists, notInArray, or, type SQL, sql } from "drizzle-orm";
import { runLimits } from "../db/schema.ts";
import { openAgent, openTrigger } from "../triggers/access.ts";
import { privatePerson } from "../workspace/private-person.ts";
import type { Caller } from "./check.ts";
import { type CheckedKind, KINDS } from "./kinds.ts";

// Run limits: the restricted items a run used (`run_limits`), kept so that whoever reads the run may open each of them.

const CHECKED = Object.keys(KINDS) as CheckedKind[];

/** What opening an item of each kind takes, as every procedure checks it: a trigger, its agent too. */
/** Whether `caller` may open an item of `kind`, as a condition on its row. */
const openTo = (kind: CheckedKind, caller: Caller): SQL => (kind === "agent" ? openAgent(caller) : openTrigger(caller));

/**
 * Whether `caller` may open every restricted item the run `run` used, as a condition on its row: one `not exists` per
 * statement, over the check that opens an item of each kind. An item that was deleted leaves the run to its own person
 * (`run.ownerId`). A kind the shared check doesn't cover yet is never restricted, so a limit on one (from an archive)
 * stops nobody.
 */
export function limitsOpen(caller: Caller, run: { id: Column; ownerId: Column }): SQL {
  const { db } = caller;
  // A Job counts as its person only as their own conversation they haven't shared, as for their private items.
  const person = caller.job ? sql`(${privatePerson(db, caller.job.runId)})` : caller.ownerId;
  const opens = (kind: CheckedKind) => {
    const { table } = KINDS[kind];
    const item = (condition?: SQL) =>
      exists(
        db
          .select({ one: sql`1` })
          .from(table)
          .where(and(eq(table.id, runLimits.itemId), condition)),
      );
    return and(eq(runLimits.itemType, kind), or(item(openTo(kind, caller)), and(not(item()), sql`${run.ownerId} = ${person}`)));
  };
  const open = or(notInArray(runLimits.itemType, CHECKED), ...CHECKED.map(opens))!;
  return notExists(
    db
      .select({ one: sql`1` })
      .from(runLimits)
      // Anything short of a yes holds the run: a person since deleted, whose id is null, is nobody's yes.
      .where(and(eq(runLimits.runId, run.id), sql`(${open}) is not true`)),
  );
}
