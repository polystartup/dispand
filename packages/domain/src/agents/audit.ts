import { and, asc, inArray, isNull, or } from "drizzle-orm";
import type { AuditDetails } from "../audit/model.ts";
import { type AuditEntry, recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { agentConsults, agentNativePlugins, agents, agentSkills, agentTables, agentTools, skillPackageTools, triggers } from "../db/schema.ts";
import { chatInstructions } from "./chat-trigger.ts";

/** Which kinds of settings a save of an agent changed; none when it changed none of them (its name, its model). */
export type AgentChanges = Pick<AuditDetails, "instructions" | "access" | "permissions" | "toolId" | "harnessKind">;

type By = Pick<AuditEntry, "ownerId" | "actor"> & { workspaceId: string; jobId?: string | null };

/**
 * Records that an agent was changed, in the change's transaction: who, which agent and which kinds of
 * settings, never their content. A person's Stem isn't named, as its triggers aren't.
 */
export async function recordAgentUpdated(tx: Tx, by: By, agent: Pick<typeof agents.$inferSelect, "id" | "builtIn">, details: AgentChanges = {}): Promise<void> {
  await recordAudit(tx, { ...by, action: "agent.updated", resource: { type: "agent", id: agent.builtIn ? null : agent.id }, details });
}

/**
 * What is about to be removed, by id, may be something agents that stay have. Called before the removal; what it returns, called
 * after, in the same transaction, records it for each of them, as a save of theirs would have. Not for a person's Stem, which no
 * row names.
 */
export async function beforeRemoval(tx: Tx, gone: Partial<Record<"agents" | "skills" | "tools" | "tables" | "triggers" | "nativePlugins", string[]>>) {
  const { agents: consulted = [], skills = [], tools = [], tables = [], triggers: chats = [], nativePlugins = [] } = gone;
  const bringing = tx.select({ id: skillPackageTools.packageId }).from(skillPackageTools).where(inArray(skillPackageTools.toolId, tools));
  const holders = [
    await tx.select({ id: agentConsults.agentId }).from(agentConsults).where(inArray(agentConsults.consultedId, consulted)),
    await tx
      .select({ id: agentSkills.agentId })
      .from(agentSkills)
      .where(or(inArray(agentSkills.packageId, skills), inArray(agentSkills.packageId, bringing))),
    await tx.select({ id: agentTools.agentId }).from(agentTools).where(inArray(agentTools.toolId, tools)),
    await tx.select({ id: agentTables.agentId }).from(agentTables).where(inArray(agentTables.tableId, tables)),
    await tx.select({ id: agentNativePlugins.agentId }).from(agentNativePlugins).where(inArray(agentNativePlugins.pluginId, nativePlugins)),
  ];
  const lose = new Set(holders.flat().map((a) => a.id));
  const opened = new Map<string, string>();
  for (const { id } of await tx.selectDistinct({ id: triggers.agentId }).from(triggers).where(inArray(triggers.id, chats)))
    opened.set(id, await chatInstructions(tx, id));
  return async (by: By) => {
    const left = await tx
      .select({ id: agents.id, builtIn: agents.builtIn })
      .from(agents)
      .where(and(inArray(agents.id, [...lose, ...opened.keys()]), isNull(agents.builtIn)))
      .orderBy(asc(agents.id));
    for (const agent of left) {
      const another = opened.has(agent.id) && opened.get(agent.id) !== (await chatInstructions(tx, agent.id));
      if (lose.has(agent.id) || another)
        await recordAgentUpdated(tx, by, agent, { ...(another ? { instructions: "changed" } : {}), ...(lose.has(agent.id) ? { access: "changed" } : {}) });
    }
  };
}
