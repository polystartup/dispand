import { and, desc, eq, exists, inArray, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { z } from "zod";
import { ORPCError } from "@orpc/server";
import { hiddenTables, inScope, marksOf, tableCaller } from "../data/table-access.ts";
import { agents, runs, takeDecisions, takeRows, type TakeState, type triggers } from "../db/schema.ts";
import { waitingInOrder } from "../engine/take-next.ts";
import { message } from "../messages/index.ts";
import { tableScope } from "../platform/rights.ts";
import { memberProcedure } from "../rpc/context.ts";
import { annotate } from "../telemetry/index.ts";
import { readableRun } from "../workspace/access.ts";
import { find } from "./procedures.ts";

/** Rows of a list it shows: waiting, then the latest that ended. */
export const SHOWN_WAITING = 100;
export const SHOWN_ENDED = 20;

/**
 * A Take next trigger's list, to whoever may open the trigger (`find`: a private one is its owner's) and its table (a
 * managers-only one is not found by anyone else, as opening it isn't): the waiting rows in the order the pick takes them, the taken
 * ones and the latest that ended (of Jobs the reader may read), and what its last pick decided. Ids, states, times, a position and the pick's kind and
 * counts: never a value of a row, nor a Job's id (a Job is opened from the Job list, to who may read it), nor another
 * list's. With a refused pick, whether the agent was given the table (`notGiven`: its data right or its tables leave it out); and whether
 * its harness is chosen by tags (`rule`: the counts are then one harness's). It reads what the pick decided; it decides nothing.
 */
export const workList = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const { db } = context;
  const trigger = await find(context, input.id);
  const config = trigger.config;
  if (config.kind === "primitive" && (await hiddenTables(db, tableCaller(context), [config.tableId])).size > 0)
    throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
  if (config.kind !== "primitive" || !config.take) return { on: false as const };
  const list = await takeList(db, trigger, config.tableId, readableRun({ db, job: context.job, ownerId: context.actorId }));
  annotate({ "dispand.trigger.id": trigger.id, "dispand.take.waiting": list.waiting.length });
  return { on: true as const, ...list };
});

/**
 * What a Take next trigger's list holds, on its table (`tableId`), as its screen (`workList`) and a page (`pages/work-list-read.ts`)
 * read it, from what the pick decided: `readable`, the Jobs whose rows' states are told of, by the reader's rule.
 */
export async function takeList(
  db: Db | Tx,
  trigger: Pick<typeof triggers.$inferSelect, "id" | "agentId" | "config">,
  tableId: string,
  readable: SQL | undefined,
) {
  const waiting = (await waitingInOrder(db, trigger, { limit: SHOWN_WAITING }))?.rows ?? [];
  // Its current table's rows only: a taken row of a table it watched before stays with that table.
  const entries = (states: TakeState[], limit: number) =>
    db
      .select({ rowId: takeRows.rowId, state: takeRows.state, takenAt: takeRows.takenAt })
      .from(takeRows)
      .where(
        and(
          eq(takeRows.triggerId, trigger.id),
          eq(takeRows.tableId, tableId),
          inArray(takeRows.state, states),
          // A row's state tells of its Job: shown only to who may read that Job (a managers-only one stays theirs), and
          // not at all once the Job is deleted, when that can't be checked.
          exists(
            db
              .select({ id: runs.id })
              .from(runs)
              .where(and(eq(runs.id, takeRows.runId), readable)),
          ),
        ),
      )
      .orderBy(desc(takeRows.takenAt))
      .limit(limit);
  const taken = await entries(["taken"], SHOWN_WAITING);
  const ended = await entries(["done", "failed", "stopped"], SHOWN_ENDED);
  const [decision] = await db
    .select({
      outcome: takeDecisions.outcome,
      until: takeDecisions.until,
      places: takeDecisions.places,
      working: takeDecisions.working,
      decidedAt: takeDecisions.decidedAt,
    })
    .from(takeDecisions)
    .where(eq(takeDecisions.triggerId, trigger.id));
  const [agent] = await db
    .select({ workspaceId: agents.workspaceId, bundles: agents.bundles, dataTables: tableScope, rule: agents.modelRule })
    .from(agents)
    .where(eq(agents.id, trigger.agentId));
  // The pick's own check of the agent's data right and tables (`takeOne`); a refusal for the owner's role is not this one.
  const notGiven =
    !!agent &&
    decision?.outcome === "refused" &&
    (!agent.bundles.includes("data") || !inScope(agent.dataTables, (await marksOf(db, agent.workspaceId, [tableId]))[0]!));
  return {
    decision: decision ? { ...decision, notGiven } : null,
    rule: !!agent?.rule,
    waiting: waiting.map((w, i) => ({ rowId: w.rowId, position: i + 1, waitingSince: w.waitingSince })),
    taken: taken.map((o) => ({ rowId: o.rowId, takenAt: o.takenAt })),
    ended: ended.map((o) => ({ rowId: o.rowId, state: o.state, takenAt: o.takenAt })),
  };
}
