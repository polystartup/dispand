import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, pluginConflicts, plugins, questions, triggers } from "../db/schema.ts";
import { recordInteraction } from "../engine/interactions.ts";
import { isRunBound } from "../engine/views.ts";

// How an update's conflicts (`resolve.ts`) end with what they are about, and the Inbox Approval they wait in with its last one. Apart from the
// decisions, which write agents and triggers, so that whatever ends an element can say so.

/** What marks a plugin update's Approval in the Inbox (its payload's `toolName`): no tool goes by this name. */
export const PLUGIN_UPDATE = "plugin_update";

export const isUpdateApproval = sql`${questions.payload} ->> 'toolName' = ${PLUGIN_UPDATE}`;

/** Elements that leave the plugin, kept as the owner's own or gone, have no plugin conflict left; nor has a trigger as who may open it changes. */
export async function forgetConflicts(tx: Db | Tx, elementIds: string[]): Promise<void> {
  if (!elementIds.length) return;
  const gone = await tx.delete(pluginConflicts).where(inArray(pluginConflicts.elementId, elementIds)).returning({ runId: pluginConflicts.runId });
  await tx.transaction((t) =>
    settleApprovals(
      t,
      gone.map((r) => r.runId),
    ),
  );
}

/** An agent that leaves its plugin and stays becomes its owner's own, its triggers with it, with the values they have. */
export async function keepAgent(tx: Tx, agentId: string): Promise<void> {
  await tx.update(agents).set({ pluginId: null, pluginComponent: null, upstream: null, overridden: [] }).where(eq(agents.id, agentId));
  await tx.update(triggers).set({ pluginId: null, pluginComponent: null, upstream: null, overridden: [] }).where(eq(triggers.agentId, agentId));
}

/** A plugin's setup record forgets what left it, so that a definition of that name can be set up again. */
export async function forgetCreated(tx: Tx, pluginId: string, elementIds: string[]): Promise<void> {
  const left = new Set(elementIds);
  const [plugin] = await tx.select({ created: plugins.created }).from(plugins).where(eq(plugins.id, pluginId));
  if (!plugin) return;
  const { from = {}, ...kinds } = plugin.created;
  const created = {
    ...Object.fromEntries(Object.entries(kinds).map(([kind, ids]) => [kind, (ids ?? []).filter((id) => !left.has(id))])),
    from: Object.fromEntries(Object.entries(from).filter(([, id]) => !left.has(id))),
  };
  await tx.update(plugins).set({ created }).where(eq(plugins.id, pluginId));
}

/**
 * The Inbox Approvals of these Stem Jobs that nothing waits on any more: answered when the owner
 * answered the last item (`by`), expired when the last left otherwise (an update reopened it, its
 * element left the plugin). True when one closed. In a transaction: the Approval's row is locked
 * before its items are counted, so of two that remove its last items at once, the second counts
 * after the first committed and closes it.
 */
export async function settleApprovals(tx: Tx, runIds: (string | null)[], by?: { type: "user"; userId: string }): Promise<boolean> {
  let closed = false;
  for (const runId of new Set(runIds)) {
    if (!runId) continue;
    const [approval] = await tx
      .select({ id: questions.id })
      .from(questions)
      .where(and(eq(questions.runId, runId), eq(questions.status, "pending"), isUpdateApproval))
      .for("update");
    if (!approval) continue;
    const [left] = await tx
      .select({ id: pluginConflicts.id })
      .from(pluginConflicts)
      .where(and(eq(pluginConflicts.runId, runId), eq(pluginConflicts.status, "approval")))
      .limit(1);
    if (left) continue;
    const done = await tx
      .update(questions)
      .set(by ? { status: "answered", answer: { kind: "permission", decision: "allow" }, answeredAt: new Date(), answeredBy: by } : { status: "expired" })
      .where(and(eq(questions.id, approval.id), eq(questions.status, "pending")))
      .returning();
    for (const q of done.filter(isRunBound)) await recordInteraction(tx, q, by ? "answered" : "expired", by);
    closed ||= done.length > 0;
  }
  return closed;
}
