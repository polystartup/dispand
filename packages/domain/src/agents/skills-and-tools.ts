import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agents, agentSkills, agentTools, skillPackages, tools as toolsTable } from "../db/schema.ts";
import { effectiveTools } from "./tools.ts";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// A package's required tools are its rows of `skill_package_tools`. Read in a select of
// `skill_packages`, never in a statement that locks: a path that locks reads them in the next one,
// which sees a save it waited for whole.
/** The package's required tools, by id. */
export const requiredToolIds = sql<
  string[]
>`coalesce((select jsonb_agg(r."tool_id" order by r."tool_id" collate "C") from "skill_package_tools" r where r."package_id" = "skill_packages"."id"), '[]'::jsonb)`;
/** Whether the package requires the tool. */
export const requiresTool = (toolId: string) =>
  sql`exists (select 1 from "skill_package_tools" r where r."package_id" = "skill_packages"."id" and r."tool_id" = ${toolId})`;

/**
 * An agent's skill packages and the tools it gets: explicit ones, and the ones its packages
 * require (locked). Apart from the procedures so the engine reads it too, for a Job's snapshot.
 */
export async function skillsAndTools(db: Db | Tx, agentId: string, invokedSkills: string[] = []) {
  const pkgs = await db
    .select({ packageId: skillPackages.id, name: skillPackages.name, requiredToolIds })
    .from(agentSkills)
    .innerJoin(agents, eq(agents.id, agentSkills.agentId))
    // Only the agent's workspace's: a package listed from another gives nothing.
    .innerJoin(skillPackages, and(eq(skillPackages.id, agentSkills.packageId), eq(skillPackages.workspaceId, agents.workspaceId)))
    .where(eq(agentSkills.agentId, agentId))
    .orderBy(asc(skillPackages.name));
  if (invokedSkills.length) {
    const [agent] = await db.select({ workspaceId: agents.workspaceId, bundles: agents.bundles }).from(agents).where(eq(agents.id, agentId));
    if (agent?.bundles.includes("configure")) {
      const selected = await db
        .select({ packageId: skillPackages.id, name: skillPackages.name, requiredToolIds })
        .from(skillPackages)
        .where(and(eq(skillPackages.workspaceId, agent.workspaceId), inArray(skillPackages.id, invokedSkills)));
      pkgs.push(...selected.filter((s) => !pkgs.some((p) => p.packageId === s.packageId)));
    }
  }
  const explicit = await db.select({ toolId: agentTools.toolId }).from(agentTools).where(eq(agentTools.agentId, agentId));
  const effective = effectiveTools(
    explicit.map((t) => t.toolId),
    pkgs,
  );
  const toolRows = effective.length
    ? await db
        .select({ id: toolsTable.id, name: toolsTable.name, kind: toolsTable.kind })
        .from(toolsTable)
        .where(
          inArray(
            toolsTable.id,
            effective.map((t) => t.toolId),
          ),
        )
    : [];
  const tools = effective
    .flatMap((t) => {
      const tool = toolRows.find((r) => r.id === t.toolId);
      return tool ? [{ ...t, name: tool.name, kind: tool.kind }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { skills: pkgs.map(({ packageId, name }) => ({ packageId, name })), tools };
}
