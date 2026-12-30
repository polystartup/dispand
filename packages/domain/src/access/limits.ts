import { and, type Column, eq, inArray, isNotNull, isNull, notExists, or, type SQL, sql } from "drizzle-orm";
import { agents, runLimits, triggers } from "../db/schema.ts";
import { openAgent } from "../triggers/access.ts";
import { privatePerson } from "../workspace/private-person.ts";
import { accessible, type Caller } from "./check.ts";
import { type CheckedKind, KINDS } from "./kinds.ts";

// Run limits: the restricted items a run used (`run_limits`), kept so that whoever reads the run may open each of them.

const CHECKED = Object.keys(KINDS) as CheckedKind[];

/**
 * Whether `caller` may open every restricted item the run `run` used, as a condition on its row, as every procedure
 * checks it: a trigger, its agent too. One `not exists` over the run's own limits, by their key, with each check written
 * once: its agent's, or the agent of its trigger, and its trigger's. An item since deleted leaves the run to its own
 * person (`run.ownerId`). A kind the shared check doesn't cover yet is never restricted, so a limit on one (from an
 * archive) stops nobody.
 */
export function limitsOpen(caller: Caller, run: { id: Column; ownerId: Column }): SQL {
  const { db } = caller;
  // A Job counts as its person only as their own conversation they haven't shared, as for their private items.
  const person = caller.job ? sql`(${privatePerson(db, caller.job.runId)})` : caller.ownerId;
  const agentOf = sql`case ${runLimits.itemType} when 'agent' then ${runLimits.itemId} when 'trigger' then ${triggers.agentId} end`;
  // Anything short of a yes holds the run: a person since deleted, whose id is null, is nobody's yes.
  const closed = or(
    and(isNull(agents.id), isNull(triggers.id), sql`(${run.ownerId} = ${person}) is not true`),
    and(isNotNull(agents.id), sql`(${openAgent(caller)}) is not true`),
    and(isNotNull(triggers.id), sql`(${accessible("trigger", caller, "view")}) is not true`),
  );
  return notExists(
    db
      .select({ one: sql`1` })
      .from(runLimits)
      .leftJoin(triggers, and(eq(runLimits.itemType, "trigger"), eq(triggers.id, runLimits.itemId)))
      .leftJoin(agents, eq(agents.id, agentOf))
      .where(and(eq(runLimits.runId, run.id), inArray(runLimits.itemType, CHECKED), closed)),
  );
}
