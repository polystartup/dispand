import { eq } from "drizzle-orm";
import type { AuditDetails } from "../audit/model.ts";
import { type AuditEntry, recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { agents } from "../db/schema.ts";

/** Which kinds of settings a save of an agent changed; none when it changed none of them (its name, its model). */
export type AgentChanges = Pick<AuditDetails, "instructions" | "access" | "permissions" | "toolId" | "harnessKind">;

/**
 * Records that an agent was changed, in the change's transaction: who, which agent and which kinds of
 * settings, never their content. A person's Stem isn't named, as its triggers aren't.
 */
export async function recordAgentUpdated(
  tx: Tx,
  by: Pick<AuditEntry, "ownerId" | "actor"> & { workspaceId: string; jobId?: string | null },
  agentId: string,
  details: AgentChanges = {},
): Promise<void> {
  const [agent] = await tx.select({ builtIn: agents.builtIn }).from(agents).where(eq(agents.id, agentId));
  await recordAudit(tx, { ...by, action: "agent.updated", resource: { type: "agent", id: agent?.builtIn ? null : agentId }, details });
}
