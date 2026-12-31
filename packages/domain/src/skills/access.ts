import { ORPCError } from "@orpc/server";
import { and, inArray, not, sql } from "drizzle-orm";
import { accessible, type Caller } from "../access/check.ts";
import type { Db, Tx } from "../db/client.ts";
import { skillPackages } from "../db/schema.ts";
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
  if ((await closedSkills(tx, actorId, added)).length) throw new ORPCError("NOT_FOUND", message("agent.skillNotFound"));
  if (added.length) {
    const users = await holders(tx, workspaceId, { kind: "agent", id: agentId }, "view");
    for (const id of added) {
      const viewers = new Set(await holders(tx, workspaceId, { kind: "skill", id }, "view"));
      if (users.some((u) => !viewers.has(u))) throw new ORPCError("BAD_REQUEST", message("skills.notForAll"));
    }
  }
  return named;
}
