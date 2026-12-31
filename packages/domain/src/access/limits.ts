import { and, type Column, eq, inArray, isNull, notExists, or, type SQL, sql, type SQLWrapper } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, pages, runLimits, runs, skillPackages, tools, triggers, workflows } from "../db/schema.ts";
import { openAgent } from "../triggers/access.ts";
import { privatePerson } from "../workspace/private-person.ts";
import { accessible, type Caller } from "./check.ts";
import { KINDS, LIMITED, type LimitedKind, restricted } from "./kinds.ts";

// Run limits: the restricted items a run used (`run_limits`), kept so that whoever reads the run may open each of them.

const CHECKED = LIMITED;

/**
 * Whether `caller` may open every restricted item the run `run` used, as a condition on its row, as every procedure
 * checks it: a trigger, its agent too. One `not exists` over the limits of the run and of its conversation (whose every
 * Job carries what an earlier one read), by their key; who may open an item is
 * decided once per statement, over the restricted agents, triggers, pages, accounts, workflows and skills of `workspaces` (those the run may be in), never
 * once per run. An item since deleted leaves the run to its own person (`run.ownerId`). A kind the shared check doesn't
 * cover yet is never restricted, so a limit on one (from an archive) stops nobody.
 */
export function limitsOpen(caller: Caller, run: { id: Column; ownerId: Column; conversationId: Column }, workspaces: SQLWrapper): SQL {
  const { db } = caller;
  // A Job counts as its person only as their own conversation they haven't shared, as for their private items.
  const person = caller.job ? sql`(${privatePerson(db, caller.job.runId)})` : caller.ownerId;
  // Anything short of a yes closes an item: a person since deleted, whose id is null, is nobody's yes.
  const open = (kind: LimitedKind) => (kind === "agent" ? openAgent(caller) : accessible(kind, caller, "view"));
  // An item since deleted holds the run for anyone but its own person.
  return heldBy(db, run, workspaces, open, sql`(${run.ownerId} = ${person}) is not true`);
}

/**
 * Whether every member of the workspace may open each restricted item the run `run` used, as a condition on its row:
 * where what one reads, others may read too (a page's reads, whatever its opener may open). An item since deleted holds
 * it. Decided once per statement, as `limitsOpen`.
 */
export function limitsOpenToAll(db: Db | Tx, run: { id: Column; conversationId: Column }, workspaces: SQLWrapper): SQL {
  return heldBy(db, run, workspaces, () => sql`false`, sql`true`);
}

/** No limit of `run` closed: its item `open` to nobody it says, or gone and `gone` holds. */
function heldBy(db: Db | Tx, run: { id: Column; conversationId: Column }, workspaces: SQLWrapper, open: (kind: LimitedKind) => SQL, gone: SQL): SQL {
  const closed = (kind: LimitedKind) => {
    const { table, workspaceId } = KINDS[kind];
    return db
      .select({ id: table.id })
      .from(table)
      .where(and(sql`${workspaceId} in (${workspaces})`, restricted(kind), sql`(${open(kind)}) is not true`));
  };
  const agentOf = sql`case ${runLimits.itemType} when 'agent' then ${runLimits.itemId} when 'trigger' then ${triggers.agentId} end`;
  return notExists(
    db
      .select({ one: sql`1` })
      .from(runLimits)
      .leftJoin(triggers, and(eq(runLimits.itemType, "trigger"), eq(triggers.id, runLimits.itemId)))
      .leftJoin(agents, eq(agents.id, agentOf))
      .leftJoin(pages, and(eq(runLimits.itemType, "page"), eq(pages.id, runLimits.itemId)))
      .leftJoin(tools, and(eq(runLimits.itemType, "account"), eq(tools.id, runLimits.itemId)))
      .leftJoin(workflows, and(eq(runLimits.itemType, "workflow"), eq(workflows.id, runLimits.itemId)))
      .leftJoin(skillPackages, and(eq(runLimits.itemType, "skill"), eq(skillPackages.id, runLimits.itemId)))
      .where(
        and(
          sql`${runLimits.runId} in (${run.id}, ${run.conversationId})`,
          inArray(runLimits.itemType, CHECKED),
          or(
            and(isNull(agents.id), isNull(triggers.id), isNull(pages.id), isNull(tools.id), isNull(workflows.id), isNull(skillPackages.id), gone),
            inArray(agents.id, closed("agent")),
            inArray(triggers.id, closed("trigger")),
            inArray(pages.id, closed("page")),
            inArray(tools.id, closed("account")),
            inArray(workflows.id, closed("workflow")),
            inArray(skillPackages.id, closed("skill")),
          ),
        ),
      ),
  );
}

/**
 * Whether the person `userId` may open every restricted item the run `runId` used, as a condition: whom its questions, its
 * pushes and its Inbox items may reach. As `limitsOpen`, for that person, over the run's own workspace.
 */
export const limitsOpenTo = (db: Db | Tx, userId: string | Column, runId: string | SQLWrapper): SQL =>
  sql`exists (select 1 from ${runs} where ${runs.id} = ${runId} and ${limitsOpen({ db, ownerId: userId }, runs, sql`${runs.workspaceId}`)})`;

/** `limitsOpenTo`, read now. */
export async function mayOpenLimits(db: Db | Tx, userId: string, runId: string): Promise<boolean> {
  const open = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.id, runId), limitsOpen({ db, ownerId: userId }, runs, sql`${runs.workspaceId}`)));
  return open.length > 0;
}
