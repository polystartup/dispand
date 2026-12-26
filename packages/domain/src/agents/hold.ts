import { and, eq } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { agents } from "../db/schema.ts";
import { lockAgents } from "../engine/step-rows.ts";
import { openAgent, type TriggerReader } from "../triggers/access.ts";

/**
 * Holds agent `id` for a change of it, or of what belongs to it (its triggers, memory, tools, rights and tables), and only then says whether
 * `reader` may make it (`openAgent`, read in `tx`): its owner making it private takes the same row, so the change comes before that, or isn't
 * made. False too when there is no such agent. Every procedure that writes one goes through here, before its write (`procedure-writes.test.ts`).
 * `lock`: `lockAgents`' mode, at once the strongest the change takes. `manages`: for what who manages the workspace may do to one they can't open.
 */
export async function holdAgent(
  tx: Tx,
  reader: Omit<TriggerReader, "db">,
  { id, workspaceId, lock = "share", manages = false }: { id: string; workspaceId: string; lock?: "share" | "no key update" | "update"; manages?: boolean },
): Promise<boolean> {
  const it = and(eq(agents.id, id), eq(agents.workspaceId, workspaceId));
  await lockAgents(tx, it, lock);
  const [open] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(it, manages ? undefined : openAgent({ ...reader, db: tx })));
  return !!open;
}
