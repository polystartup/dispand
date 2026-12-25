import { and, count, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agentSkills, agentTools, skillPackageTools, tools, triggers, user } from "../db/schema.ts";
import { errorKind } from "../log.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { type Access, hasRole } from "../workspace/authorize.ts";

// The Inbox's Stuck group: work that can't go on by itself and won't fail on its own, worked out at each read, so an item
// leaves by itself once its cause is gone. Nothing is stored for it.

const traces = tracer("questions");

/**
 * The tools of the workspace whose sign-in stopped working (`oauth_status` `reauthorize`), for whoever signed each in and for
 * the workspace's managers, by name, each with how many agents and triggers use it, and who signed it in and when
 * (by name, while they may still open the workspace).
 */
export function lostSignIns(db: Db, readerId: string, { workspaceId, role }: Pick<Access, "workspaceId" | "role">) {
  return inSpan(traces, "questions.lost_sign_ins", {}, errorKind, async (span) => {
    const manages = role === "owner" || role === "manager";
    // Given the tool, or a skill that requires it (its every holder gets it).
    const agentsOf = sql`select count(distinct a.agent_id) from (${db
      .select({ agent_id: agentTools.agentId })
      .from(agentTools)
      .where(eq(agentTools.toolId, tools.id))} union ${db
      .select({ agent_id: agentSkills.agentId })
      .from(agentSkills)
      .innerJoin(skillPackageTools, eq(skillPackageTools.packageId, agentSkills.packageId))
      .where(eq(skillPackageTools.toolId, tools.id))}) a`;
    const triggersOf = db
      .select({ n: count() })
      .from(triggers)
      .where(sql`${triggers.config}->>'toolId' = ${tools.id}`);
    const rows = await db
      .select({
        id: tools.id,
        name: tools.name,
        signedInAt: tools.signedInAt,
        signedInBy: user.name,
        agents: sql<number>`(${agentsOf})`.mapWith(Number),
        triggers: sql<number>`(${triggersOf})`.mapWith(Number),
      })
      .from(tools)
      .leftJoin(user, and(eq(user.id, tools.signedInBy), hasRole(db, tools.signedInBy, tools.workspaceId)))
      .where(
        and(
          eq(tools.workspaceId, workspaceId),
          eq(tools.auth, "oauth"),
          eq(tools.oauthStatus, "reauthorize"),
          manages ? undefined : eq(tools.signedInBy, readerId),
        ),
      )
      .orderBy(tools.name, tools.id);
    span.setAttribute("dispand.stuck.sign_ins", rows.length);
    return rows;
  });
}

/** Of `toolIds`, those `lostSignIns` lists for the reader: a setup's step for one of them is left to the Stuck group. */
export async function lostAmong(db: Db, readerId: string, access: Pick<Access, "workspaceId" | "role">, toolIds: string[]) {
  if (!toolIds.length) return new Set<string>();
  const manages = access.role === "owner" || access.role === "manager";
  const rows = await db
    .select({ id: tools.id })
    .from(tools)
    .where(
      and(
        inArray(tools.id, toolIds),
        eq(tools.workspaceId, access.workspaceId),
        eq(tools.auth, "oauth"),
        eq(tools.oauthStatus, "reauthorize"),
        manages ? undefined : eq(tools.signedInBy, readerId),
      ),
    );
  return new Set(rows.map((r) => r.id));
}
