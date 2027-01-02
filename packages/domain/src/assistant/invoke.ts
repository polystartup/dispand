import { ORPCError } from "@orpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { requiredToolIds, skillsAndTools } from "../agents/skills-and-tools.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses, runs, skillPackages, skills, tools, type AgentSnapshot } from "../db/schema.ts";
import { accessible } from "../access/check.ts";
import { limitSkills } from "../access/limit-writes.ts";
import { message } from "../messages/index.ts";

/** A person's explicit skill choice extends this conversation, never the permanent agent. */
export async function invokedSnapshot(
  db: Db | Tx,
  workspaceId: string,
  snapshot: AgentSnapshot,
  skillId: string,
  runnerId?: string | null,
): Promise<{ snapshot: AgentSnapshot; invocation: string; packageId: string }> {
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, snapshot.id), eq(agents.workspaceId, workspaceId), sql`${agents.bundles} ? 'configure'`));
  if (!agent) throw new ORPCError("FORBIDDEN", message("engine.skillChatOnly"));
  const [skill] = await db
    .select({ name: skills.name, packageId: skillPackages.id, package: skillPackages.name, required: requiredToolIds })
    .from(skills)
    .innerJoin(skillPackages, eq(skillPackages.id, skills.packageId))
    .where(and(eq(skills.id, skillId), eq(skillPackages.workspaceId, workspaceId)));
  if (!skill) throw new ORPCError("NOT_FOUND", message("agent.skillNotFound"));
  if (runnerId === undefined) runnerId = (await db.select().from(harnesses).where(eq(harnesses.id, snapshot.harnessId)))[0]?.runnerId ?? undefined;
  const required = skill.required.length
    ? await db
        .select()
        .from(tools)
        .where(and(inArray(tools.id, skill.required), eq(tools.workspaceId, workspaceId)))
    : [];
  if (required.length !== skill.required.length || required.some((t) => t.kind === "runner" && t.runnerId !== runnerId))
    throw new ORPCError("BAD_REQUEST", message("skills.toolsUnavailable"));
  const invokedSkills = [...new Set([...(snapshot.invokedSkills ?? []), skill.packageId])];
  const effective = await skillsAndTools(db, agent.id, invokedSkills);
  const selected = effective.skills.filter((s) => invokedSkills.includes(s.packageId));
  const combined = [...snapshot.skills.filter((s) => !invokedSkills.includes(s.packageId)), ...selected];
  if (combined.length > 50) throw new ORPCError("BAD_REQUEST", message("skills.tooMany", { max: 50 }));
  return {
    snapshot: {
      ...snapshot,
      invokedSkills,
      skills: combined,
      tools: [
        ...snapshot.tools,
        ...effective.tools
          .filter((t) => skill.required.includes(t.toolId) && !snapshot.tools.some((s) => s.toolId === t.toolId))
          .map(({ toolId, name }) => ({ toolId, name })),
      ],
    },
    invocation: `${skill.package}:${skill.name}`,
    packageId: skill.packageId,
  };
}

/**
 * Whether the conversation of `runId` may use the skill its person invoked, kept then as a limit of the run and of its
 * conversation (`limitSkills`): a Private skill only by its owner, in their own conversation nobody else reads, so sharing it
 * later is refused through that limit. Read as that conversation's own Job reads its person's private items (`accessible`).
 */
export async function invokedAccess(tx: Tx, runId: string, packageId: string): Promise<void> {
  const [run] = await tx.select({ ownerId: runs.ownerId, conversationId: runs.conversationId }).from(runs).where(eq(runs.id, runId));
  const job = { runId: run?.conversationId ?? runId };
  // Kept first: what its person invokes is named to the conversation (`REACH`), and a refusal undoes it with the transaction.
  await limitSkills(tx, runId, [{ packageId }]);
  const [open] = await tx
    .select({ id: skillPackages.id })
    .from(skillPackages)
    .where(and(eq(skillPackages.id, packageId), accessible("skill", { db: tx, ownerId: run?.ownerId ?? "", job }, "view")));
  if (!open) throw new ORPCError("FORBIDDEN", message("skills.privateHere"));
}
