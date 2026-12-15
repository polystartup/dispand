import { eq } from "drizzle-orm";
import { type AuditEntry, recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { agents } from "../db/schema.ts";

/**
 * Records that an agent was changed, in the change's transaction: who and which agent, never what. A
 * person's Stem isn't named, as its triggers aren't.
 */
export async function recordAgentUpdated(
  tx: Tx,
  by: Pick<AuditEntry, "ownerId" | "actor"> & { workspaceId: string; jobId?: string | null },
  agentId: string,
): Promise<void> {
  const [agent] = await tx.select({ builtIn: agents.builtIn }).from(agents).where(eq(agents.id, agentId));
  await recordAudit(tx, { ...by, action: "agent.updated", resource: { type: "agent", id: agent?.builtIn ? null : agentId } });
}
