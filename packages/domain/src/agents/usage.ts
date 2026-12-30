import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { workflowNameFor } from "../workflows/names.ts";
import { agents, agentSkills, agentTools, runs, skillPackages, workflows, workflowVersions } from "../db/schema.ts";
import { requiresTool } from "./skills-and-tools.ts";
import { openAgent, type TriggerReader } from "../triggers/access.ts";
import type { Message } from "../messages/index.ts";

/** Whether `reader` may open an agent, to look for those first; and its name, for them alone. */
const seenBy = (reader: TriggerReader) => {
  const open = sql<boolean>`(${openAgent(reader)}) is true`;
  return { open, name: sql<string | null>`case when ${open} then ${agents.name} end` };
};

/** An agent `reader` may open that uses the skill package, if any. */
export async function agentUsingPackage(reader: TriggerReader, packageId: string): Promise<{ name: string } | undefined> {
  const [row] = await reader.db
    .select({ name: agents.name })
    .from(agentSkills)
    .innerJoin(agents, eq(agents.id, agentSkills.agentId))
    .where(and(eq(agentSkills.packageId, packageId), openAgent(reader)))
    .limit(1);
  return row;
}

/** Why a tool is held: the message's key, one of these, and the holder's name, but an agent's the reader can't open. */
export type Holder = Message & { key: "tools.holder.agent" | "tools.holder.anAgent" | "tools.holder.skill" | "tools.holder.workflow" | "tools.holder.run" };

/**
 * Why the tool can't go: an agent that has it explicitly, a skill package (of its owner) that
 * requires it, since every agent with that package gets it, or a Tool step of a workflow's current
 * version or of the version a run still going is on. Undefined when nothing holds it. An agent `reader` may open is looked for first.
 * `openOnly`: one they can't open doesn't hold it, for who isn't told that there is one.
 */
export async function toolHolder(reader: TriggerReader, workspaceId: string, toolId: string, openOnly = false): Promise<Holder | undefined> {
  const { db } = reader;
  const { open, name } = seenBy(reader);
  const [agent] = await db
    .select({ name })
    .from(agentTools)
    .innerJoin(agents, eq(agents.id, agentTools.agentId))
    .where(and(eq(agentTools.toolId, toolId), openOnly ? openAgent(reader) : undefined))
    .orderBy(desc(open))
    .limit(1);
  if (agent?.name === null) return { key: "tools.holder.anAgent" };
  if (agent) return { key: "tools.holder.agent", values: { name: agent.name } };
  const [pkg] = await db
    .select({ name: skillPackages.name })
    .from(skillPackages)
    .where(and(eq(skillPackages.workspaceId, workspaceId), requiresTool(toolId)))
    .limit(1);
  if (pkg) return { key: "tools.holder.skill", values: { name: pkg.name } };
  const usesTool = sql`${workflowVersions.def} -> 'steps' @> ${JSON.stringify([{ type: "tool", toolId }])}::jsonb`;
  const [workflow] = await db
    .select({ name: workflowNameFor<string>(reader) })
    .from(workflows)
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
    .where(and(eq(workflows.workspaceId, workspaceId), isNull(workflows.archivedAt), usesTool))
    .limit(1);
  if (workflow) return { key: "tools.holder.workflow", values: { name: workflow.name } };
  const [run] = await db
    .select({ name: workflowNameFor<string>(reader) })
    .from(runs)
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, runs.workflowId), eq(workflowVersions.version, runs.version)))
    .innerJoin(workflows, eq(workflows.id, runs.workflowId))
    .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.status, ["running", "waiting"]), usesTool))
    .limit(1);
  if (run) return { key: "tools.holder.run", values: { name: run.name } };
  return undefined;
}
