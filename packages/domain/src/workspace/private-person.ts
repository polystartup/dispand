import { and, eq, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import { runs } from "../db/schema.ts";

/**
 * The person whose private things the Job reads, when it is itself a conversation they haven't shared; no row for any
 * other Job. Both their other conversations with its agent (`readableRun`) and their private memory with it
 * (`memory/read.ts`, `memory/tools.ts`) ask this.
 */
export function privatePerson(db: Db | Tx, runId: string) {
  const caller = alias(runs, "reader_job");
  return db
    .select({ id: caller.ownerId })
    .from(caller)
    .where(and(eq(caller.id, runId), eq(caller.conversationId, caller.id), isNull(caller.sharedAt)));
}
