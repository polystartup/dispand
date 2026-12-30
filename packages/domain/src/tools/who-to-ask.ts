import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { organizationMembers, tools, user } from "../db/schema.ts";
import { holdersIn } from "../workspace/holders.ts";

type Person = { userId: string; name: string };

/**
 * Whom to ask for the use of a tool's shared account: who connected it (its owner when nobody did) while still in the
 * workspace, then the people who can Set up tools; the organization's owner when nobody is left. Read at each ask: a
 * Job refused it (`tools.call.closedAccount`), a poll skipped, a trigger waiting.
 */
// shortcut: right while every account is Workspace; once Custom opens for accounts, it is who holds Manage on it (`holders(…, "manage")`, access/items.ts), the connector only if they do.
export async function whoToAsk(db: Db | Tx, place: { organizationId: string; workspaceId: string }, toolId: string): Promise<Person[]> {
  const [tool] = await db
    .select({ connector: sql<string>`coalesce(${tools.connectedBy}, ${tools.ownerId})` })
    .from(tools)
    .where(and(eq(tools.id, toolId), eq(tools.workspaceId, place.workspaceId)));
  const [members, setUp] = await Promise.all([holdersIn(db, place, []), holdersIn(db, place, ["tools"])]);
  const connector = members.filter((p) => p.userId === tool?.connector);
  const asked = [...connector, ...setUp.filter((p) => p.userId !== tool?.connector)];
  if (asked.length) return asked;
  return db
    .select({ userId: user.id, name: user.name })
    .from(organizationMembers)
    .innerJoin(user, eq(user.id, organizationMembers.userId))
    .where(and(eq(organizationMembers.organizationId, place.organizationId), eq(organizationMembers.role, "owner")));
}
