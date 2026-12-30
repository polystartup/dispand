import { and, eq, type SQL, sql } from "drizzle-orm";
import { accessible, type Caller } from "../access/check.ts";
import { hasLevel } from "../access/items.ts";
import type { Db, Tx } from "../db/client.ts";
import { tools } from "../db/schema.ts";
import { roleIn } from "../workspace/authorize.ts";
import { can } from "../workspace/permissions.ts";

// Who may use and change a tool's shared account, through the one check (`access/check.ts`, kind `account`): View is the use
// of it (put it on an agent, have an agent call it, refresh or switch its actions, choose what polls read); changing it
// (rename, its settings, disconnect, delete) takes View and Set up tools, or being who connected it, or its owner.

/** Whether `reader` may use the tool's shared account, as a condition on its row: every list, lookup and use of a tool asks it. */
export const openAccount = (reader: Caller): SQL => accessible("account", reader, "view");

/** A tool whose access never changes: one of private accounts (each person's own sign-in), a runner's (until runners take access), a plugin's. */
export async function fixedAccount(db: Db | Tx, toolId: string): Promise<boolean> {
  const [row] = await db
    .select({ fixed: sql<boolean>`${tools.signInMode} = 'private' or ${tools.kind} = 'runner' or ${tools.pluginId} is not null` })
    .from(tools)
    .where(eq(tools.id, toolId));
  return row?.fixed ?? true;
}

/** Whether the person may change the tool's shared account: View on it, and Set up tools, or they connected it, or they own it. */
export async function editsAccount(db: Db | Tx, workspaceId: string, userId: string, toolId: string): Promise<boolean> {
  const caller = { db, ownerId: userId };
  const item = { kind: "account" as const, id: toolId };
  if (!(await hasLevel(caller, workspaceId, item, "view"))) return false;
  // Read-only people change nothing, whatever they connected once (`roleIn` gives them no role).
  if (!(await roleIn(db, workspaceId, userId))) return false;
  if (await can(db, workspaceId, userId, "tools")) return true;
  const [connected] = await db
    .select({ id: tools.id })
    .from(tools)
    .where(and(eq(tools.id, toolId), eq(tools.connectedBy, userId)));
  return !!connected || hasLevel(caller, workspaceId, item, "edit");
}
