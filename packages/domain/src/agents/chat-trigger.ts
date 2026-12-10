import { and, asc, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, triggers } from "../db/schema.ts";

/** The canonical Stem chat opened by /assistant. An agent may have additional chat triggers. */
export const firstChatTrigger = (db: Db | Tx, agentId: string | typeof agents.id) =>
  db
    .select({ id: triggers.id })
    .from(triggers)
    .where(and(eq(triggers.agentId, agentId), eq(triggers.kind, "manual"), sql`${triggers.config}->>'placement' = 'chat'`))
    .orderBy(asc(triggers.createdAt), asc(triggers.id))
    .limit(1);
