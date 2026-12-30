import { and, type Column, eq, inArray, isNull, notExists, or, type SQL, sql, type SQLWrapper } from "drizzle-orm";
import { agents, runLimits, triggers } from "../db/schema.ts";
import { openAgent } from "../triggers/access.ts";
import { privatePerson } from "../workspace/private-person.ts";
import { accessible, type Caller } from "./check.ts";
import { type CheckedKind, KINDS, restricted } from "./kinds.ts";

// Run limits: the restricted items a run used (`run_limits`), kept so that whoever reads the run may open each of them.

const CHECKED = Object.keys(KINDS) as CheckedKind[];

/**
 * Whether `caller` may open every restricted item the run `run` used, as a condition on its row, as every procedure
 * checks it: a trigger, its agent too. One `not exists` over the run's own limits, by their key; who may open an item is
 * decided once per statement, over the restricted agents and triggers of `workspaces` (those the run may be in), never
 * once per run. An item since deleted leaves the run to its own person (`run.ownerId`). A kind the shared check doesn't
 * cover yet is never restricted, so a limit on one (from an archive) stops nobody.
 */
export function limitsOpen(caller: Caller, run: { id: Column; ownerId: Column }, workspaces: SQLWrapper): SQL {
  const { db } = caller;
  // A Job counts as its person only as their own conversation they haven't shared, as for their private items.
  const person = caller.job ? sql`(${privatePerson(db, caller.job.runId)})` : caller.ownerId;
  // Anything short of a yes closes an item: a person since deleted, whose id is null, is nobody's yes.
  const closed = (kind: CheckedKind) => {
    const { table, workspaceId } = KINDS[kind];
    const open = kind === "agent" ? openAgent(caller) : accessible("trigger", caller, "view");
    return db
      .select({ id: table.id })
      .from(table)
      .where(and(sql`${workspaceId} in (${workspaces})`, restricted(kind), sql`(${open}) is not true`));
  };
  // An item since deleted holds the run for anyone but its own person.
  const notTheirs = sql`(${run.ownerId} = ${person}) is not true`;
  const agentOf = sql`case ${runLimits.itemType} when 'agent' then ${runLimits.itemId} when 'trigger' then ${triggers.agentId} end`;
  return notExists(
    db
      .select({ one: sql`1` })
      .from(runLimits)
      .leftJoin(triggers, and(eq(runLimits.itemType, "trigger"), eq(triggers.id, runLimits.itemId)))
      .leftJoin(agents, eq(agents.id, agentOf))
      .where(
        and(
          eq(runLimits.runId, run.id),
          inArray(runLimits.itemType, CHECKED),
          or(and(isNull(agents.id), isNull(triggers.id), notTheirs), inArray(agents.id, closed("agent")), inArray(triggers.id, closed("trigger"))),
        ),
      ),
  );
}
