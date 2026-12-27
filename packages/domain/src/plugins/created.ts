import { eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { assertSameWorkspace } from "../db/same-workspace.ts";
import { agents, type CREATED_KINDS, type PluginCreated, plugins, tables, tools } from "../db/schema.ts";

/**
 * Holds the plugin a create records what it makes in (`InitialContext.pluginRecord`), first in its transaction: before the
 * tables and agents, as the plugin's update and removal take them.
 */
export async function holdPlugin(tx: Tx, pluginId: string): Promise<string | null | undefined> {
  const [held] = await tx.select({ sha: plugins.sha }).from(plugins).where(eq(plugins.id, pluginId)).for("no key update");
  return held?.sha;
}

/**
 * Lists `id` in a plugin's `created`, under its kind, and under `from` (a definition's key) when
 * it was made from one: a resumed setup finds it there, by id. Ids are only added.
 */
export async function recordCreated(db: Db | Tx, pluginId: string, kind: (typeof CREATED_KINDS)[number], id: string, from?: string): Promise<void> {
  await db.transaction(async (tx) => {
    // No key update: one writer of the list at a time, while a new row naming the plugin (a conflict, an element) never waits.
    const [plugin] = await tx
      .select({ created: plugins.created, workspaceId: plugins.workspaceId })
      .from(plugins)
      .where(eq(plugins.id, pluginId))
      .for("no key update");
    // Removed meanwhile: nothing lists what was made.
    if (!plugin) return;
    // Only an element of the plugin's workspace (a field or a trigger follows its table or agent).
    const named = { table: tables, agent: agents, tool: tools } as const;
    if (kind in named) await assertSameWorkspace(tx, plugin.workspaceId, [{ table: named[kind as keyof typeof named], ids: [id] }]);
    const created: PluginCreated = { ...plugin.created, [kind]: [...new Set([...(plugin.created[kind] ?? []), id])] };
    if (from) created.from = { ...plugin.created.from, [from]: id };
    await tx
      .update(plugins)
      .set({ created, updatedAt: sql`now()` })
      .where(eq(plugins.id, pluginId));
  });
}
