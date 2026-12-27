import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { refuseChange, triggerTables } from "../data/managers-only.ts";
import { Filter } from "../data/query.ts";
import { openTables, tableCaller } from "../data/table-access.ts";
import { tables } from "../db/schema.ts";
import { takeAgain as putBack, wouldList } from "../engine/take-next.ts";
import { message } from "../messages/index.ts";
import { memberProcedure, notJob } from "../rpc/context.ts";
import { holdTrigger, recordTrigger } from "./procedures.ts";

/**
 * Puts a row of a Take next trigger's list whose Job failed or was stopped back on it, waiting from now, without a pretend
 * edit of the row: by whoever may change the trigger, as dropping what waits on it is, and recorded as `trigger.takenAgain`.
 * A person's own act: a Job would choose its own work again.
 */
export const takeAgain = memberProcedure
  .use(notJob)
  .input(z.object({ id: z.string(), rowId: z.string() }))
  .handler(async ({ input, context }) => {
    await context.db.transaction(async (tx) => {
      const row = await holdTrigger(tx, context, input.id, { mode: "no key update" });
      await refuseChange(tx, context, { agentIds: [row.agentId], tableIds: triggerTables(row.config, row.doneWhen) });
      if (!(await putBack(tx, row.id, input.rowId))) throw new ORPCError("CONFLICT", message("triggers.notEnded"));
      await recordTrigger(tx, context, "trigger.takenAgain", row, { items: 1 });
    });
    return { ok: true as const };
  });

/**
 * How many rows of a table a trigger switched to Take next would put on its list now (each that matches, as it is then), for its sheet to say before
 * it is saved: to whoever may open the table, a count and nothing of a row.
 */
export const listCount = memberProcedure
  .input(z.object({ tableId: z.string(), conditions: z.array(Filter).max(20).optional() }))
  .handler(async ({ input, context }) => {
    const { db } = context;
    const workspaceId = context.access.workspaceId;
    const [table] = await db
      .select({ id: tables.id })
      .from(tables)
      .where(and(eq(tables.id, input.tableId), eq(tables.workspaceId, workspaceId), await openTables(db, tableCaller(context))));
    if (!table) throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
    return { rows: await wouldList(db, table.id, input.conditions, workspaceId) };
  });
