import { ORPCError } from "@orpc/server";
import { and, eq, inArray, not, or, sql } from "drizzle-orm";
import { accessible, type Caller } from "../access/check.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, runLimits, skillPackages } from "../db/schema.ts";
import { restricted } from "../access/kinds.ts";
import { holders } from "../access/items.ts";
import { message } from "../messages/index.ts";

/** Of these skill packages, those the person can't open (`accessible`): a Private one is its owner's alone, whoever carries it. */
export async function closedSkills(db: Db | Tx, ownerId: string | null, packageIds: string[]): Promise<string[]> {
  if (!packageIds.length) return [];
  const caller: Caller = { db, ownerId: ownerId ?? "" };
  const rows = await db
    .select({ id: skillPackages.id })
    .from(skillPackages)
    .where(and(inArray(skillPackages.id, packageIds), not(sql`coalesce(${accessible("skill", caller, "view")}, false)`)));
  return rows.map((r) => r.id);
}

/**
 * Of these skill packages, those not open to everyone that the run holds no limit of, nor its conversation: one made private
 * after the run started (or was shared). A session never gets one: whoever may read the run could read what it gives.
 */
export async function unheldSkills(db: Db | Tx, run: { id: string; conversationId: string | null }, packageIds: string[]): Promise<string[]> {
  if (!packageIds.length) return [];
  const holders = run.conversationId ? or(eq(runLimits.runId, run.id), eq(runLimits.runId, run.conversationId)) : eq(runLimits.runId, run.id);
  const held = db
    .select({ id: runLimits.itemId })
    .from(runLimits)
    .where(and(eq(runLimits.itemType, "skill"), holders));
  const rows = await db
    .select({ id: skillPackages.id })
    .from(skillPackages)
    .where(and(inArray(skillPackages.id, packageIds), restricted("skill"), not(inArray(skillPackages.id, held))));
  return rows.map((r) => r.id);
}

/**
 * The skills an agent's save gives it, as `named` lists them for whoever saves (`actorId`). One they can't open is shown to them
 * as a restricted item, by its id: kept when they send it back, taken off when they leave it out. Refused when they add one they
 * can't open (naming an item takes access to it), or one some people who can use the agent can't open: an agent works only for
 * people who can open everything it uses. Only what the save adds is checked. In the save's transaction.
 */
export async function savedSkills(
  tx: Tx,
  { workspaceId, actorId, agentId }: { workspaceId: string; actorId: string; agentId: string },
  had: string[],
  named: string[],
): Promise<string[]> {
  const added = [...new Set(named)].filter((id) => !had.includes(id));
  const known = added.length
    ? await tx
        .select({ id: skillPackages.id })
        .from(skillPackages)
        .where(and(inArray(skillPackages.id, added), eq(skillPackages.workspaceId, workspaceId)))
    : [];
  if (known.length < added.length || (await closedSkills(tx, actorId, added)).length) throw new ORPCError("NOT_FOUND", message("agent.skillNotFound"));
  if (added.length) {
    // Stem is everyone's, whoever joins later: no skill only some may open goes on it, even while its owner is alone in the workspace.
    const [stem] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.builtIn, "assistant")));
    const closed = stem
      ? await tx
          .select({ id: skillPackages.id })
          .from(skillPackages)
          .where(and(inArray(skillPackages.id, added), restricted("skill")))
      : [];
    if (closed.length) throw new ORPCError("BAD_REQUEST", message("skills.notOnStem"));
    const users = await holders(tx, workspaceId, { kind: "agent", id: agentId }, "view");
    for (const id of added) {
      const viewers = new Set(await holders(tx, workspaceId, { kind: "skill", id }, "view"));
      if (users.some((u) => !viewers.has(u))) throw new ORPCError("BAD_REQUEST", message("skills.notForAll"));
    }
  }
  return named;
}
