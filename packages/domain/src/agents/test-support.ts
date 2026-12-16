import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agentToolDecisions, agentTools, tools } from "../db/schema.ts";
import { savedPermissions, storedPermissions } from "./tool-ask.ts";

/** What the agent has saved for the tool: the actions it runs unasked, and those that are Off. */
export async function permissionsOf(db: Db, agentId: string, toolId: string) {
  const rows = (await storedPermissions(db, agentId)).filter((r) => r.toolId === toolId);
  const names = (decision: "run" | "off") => rows.filter((r) => r.decision === decision).map((r) => r.action);
  return { unasked: names("run"), denied: names("off") };
}

/** What of that holds now: a Run given for another address doesn't. */
export async function permissionsNow({ db, workspaceId }: { db: Db; workspaceId: string }, agentId: string, toolId: string) {
  const toolRows = await db.select().from(tools).where(eq(tools.id, toolId));
  const { unasked, denied } = (await savedPermissions(db, { workspaceId, agentId, toolRows })).get(toolId)!;
  return { unasked, denied };
}

/** Saves exactly these for the tool, straight in its rows, for the address it has now; `chosen`: the agent chooses it too. */
export async function givePermissions(
  db: Db,
  agentId: string,
  toolId: string,
  { unasked = [], denied = [], chosen = true }: { unasked?: string[]; denied?: string[]; chosen?: boolean },
) {
  const [tool] = await db.select({ addressRevision: tools.addressRevision }).from(tools).where(eq(tools.id, toolId));
  if (chosen) await db.insert(agentTools).values({ agentId, toolId }).onConflictDoNothing();
  await db.delete(agentToolDecisions).where(and(eq(agentToolDecisions.agentId, agentId), eq(agentToolDecisions.toolId, toolId)));
  const rows = [
    ...unasked.map((action) => ({ agentId, toolId, action, decision: "run" as const, ...tool! })),
    ...denied.map((action) => ({ agentId, toolId, action, decision: "off" as const })),
  ];
  if (rows.length) await db.insert(agentToolDecisions).values(rows);
}
