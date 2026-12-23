import { and, asc, eq, inArray, notInArray, or } from "drizzle-orm";
import type { AuditDetails } from "../audit/model.ts";
import { type AuditEntry, recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { agentConsults, agentNativePlugins, agents, agentSkills, agentTables, agentTools, skillPackageTools } from "../db/schema.ts";
import { calledBy } from "../audit/record.ts";
import type { InitialContext } from "../rpc/context.ts";
import { editorOf, markScheduledEdits } from "../runners/grants.ts";

/** Which kinds of settings a save of an agent changed; none when it changed none of them (its name, its model). */
export type AgentChanges = Pick<
  AuditDetails,
  "instructions" | "access" | "permissions" | "toolId" | "harnessKind" | "reason" | "modelMode" | "classTags" | "providerTags" | "billingTags" | "harnessTags"
>;

/** `editorId`: whose change it is for the schedules' marks (`editorOf`); left out, the person acting, or nobody's for a Job. */
type By = Pick<AuditEntry, "ownerId" | "actor"> & { workspaceId: string; jobId?: string | null; editorId?: string | null };

/** A call's `By`: its Audit's who, and whose change it is for the schedules' marks. */
export const editedBy = (context: Pick<InitialContext, "job" | "approvedBy"> & { actorId: string; access: { workspaceId: string } }): By => ({
  ...calledBy(context),
  editorId: editorOf(context),
});

/**
 * Records that an agent was changed, in the change's transaction: who, which agent and which kinds of
 * settings, never their content. Every change of an agent passes here, so here it also marks the schedules
 * someone else owns that run it: they stop using their owner's subscription until the owner saves them again.
 */
export async function recordAgentUpdated(tx: Tx, by: By, agentId: string, details: AgentChanges = {}): Promise<void> {
  const { editorId, ...entry } = by;
  await recordAudit(tx, { ...entry, action: "agent.updated", resource: { type: "agent", id: agentId }, details });
  await markScheduledEdits(tx, agentId, editorId !== undefined ? editorId : by.actor.type === "job" ? null : by.ownerId);
}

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
      const { editorId: _, ...entry } = by;
      await recordAudit(tx, { ...entry, action: "plugin.nativeGranted", resource: { type: "agent", id: agent.id }, details });
    }
  };
}
