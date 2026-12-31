import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, agentSkills } from "../db/schema.ts";

/** Whether Stem carries the skill package: then it is managed as Stem, its access set only with Change workspace settings, and never Private. */
export async function onStem(db: Db | Tx, packageId: string): Promise<boolean> {
  const [row] = await db
    .select({ one: sql`1` })
    .from(agentSkills)
    .innerJoin(agents, eq(agents.id, agentSkills.agentId))
    .where(and(eq(agentSkills.packageId, packageId), eq(agents.builtIn, "assistant")))
    .limit(1);
  return !!row;
}
