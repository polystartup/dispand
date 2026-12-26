import { and, asc, eq, inArray, notInArray, or } from "drizzle-orm";
import type { AuditDetails } from "../audit/model.ts";
import { type AuditEntry, recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import type { ModelRule } from "../models/match.ts";
import { agentConsults, agentNativePlugins, agents, agentSkills, agentTables, agentTools, skillPackageTools } from "../db/schema.ts";

/** Which kinds of settings a save of an agent changed; none when it changed none of them (its name, its model). */
export type AgentChanges = Pick<
  AuditDetails,
  | "instructions"
  | "access"
  | "status"
  | "permissions"
  | "toolId"
  | "harnessKind"
  | "reason"
  | "modelMode"
  | "classTags"
  | "providerTags"
  | "billingTags"
  | "harnessTags"
>;

type By = Pick<AuditEntry, "ownerId" | "actor"> & { workspaceId: string; jobId?: string | null };

/**
 * Records that an agent was changed, in the change's transaction: who, which agent and which kinds of
 * settings, never their content.
 */
export async function recordAgentUpdated(tx: Tx, by: By, agentId: string, details: AgentChanges = {}): Promise<void> {
  await recordAudit(tx, { ...by, action: "agent.updated", resource: { type: "agent", id: agentId }, details });
}

/** A model choice as its Audit row tells it: its mode, and how many tags each group holds. */
export const ruleChange = (rule: ModelRule | null): AgentChanges =>
  rule
    ? {
        modelMode: "tags",
        classTags: rule.class.length,
        providerTags: rule.provider.length,
        billingTags: rule.billing.length,
        harnessTags: rule.harness.length,
      }
    : { modelMode: "fixed" };

/**
 * What is about to be removed, by id, may be something agents that stay have. Called before the removal; what it returns, called
 * after, in the same transaction, records it for each of them, as a save of theirs, or of its native plugins, would have. Not for
 * an agent given all the tables, or all the agents to ask: it still has them all.
 */
export async function beforeRemoval(tx: Tx, gone: Partial<Record<"agents" | "skills" | "tools" | "tables" | "nativePlugins", string[]>>) {
  const { agents: consulted = [], skills = [], tools = [], tables = [], nativePlugins = [] } = gone;
  const bringing = tx.select({ id: skillPackageTools.packageId }).from(skillPackageTools).where(inArray(skillPackageTools.toolId, tools));
  const holders = [
    // One that may ask them all, or none, keeps the list it had.
    await tx
      .select({ id: agentConsults.agentId })
      .from(agentConsults)
      .innerJoin(agents, and(eq(agents.id, agentConsults.agentId), eq(agents.consultMode, "whitelist")))
      .where(inArray(agentConsults.consultedId, consulted)),
    await tx
      .select({ id: agentSkills.agentId })
      .from(agentSkills)
      .where(or(inArray(agentSkills.packageId, skills), inArray(agentSkills.packageId, bringing))),
    await tx.select({ id: agentTools.agentId }).from(agentTools).where(inArray(agentTools.toolId, tools)),
    await tx.select({ id: agentTables.agentId }).from(agentTables).where(inArray(agentTables.tableId, tables)),
  ];
  const lose = new Set(holders.flat().map((a) => a.id));
  const granted = await tx.select({ id: agentNativePlugins.agentId }).from(agentNativePlugins).where(inArray(agentNativePlugins.pluginId, nativePlugins));
  const ungranted = new Set(granted.map((a) => a.id));
  return async (by: By) => {
    const left = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(inArray(agents.id, [...lose, ...ungranted]))
      .orderBy(asc(agents.id));
    for (const agent of left) {
      if (lose.has(agent.id)) await recordAgentUpdated(tx, by, agent.id, { access: "changed" });
      if (!ungranted.has(agent.id)) continue;
      // Its other ones: the plugin's own row, and this grant with it, may go last.
      const items = await tx.$count(agentNativePlugins, and(eq(agentNativePlugins.agentId, agent.id), notInArray(agentNativePlugins.pluginId, nativePlugins)));
      const details = { agentId: agent.id, items, access: "changed" } as const;
      await recordAudit(tx, { ...by, action: "plugin.nativeGranted", resource: { type: "agent", id: agent.id }, details });
    }
  };
}
