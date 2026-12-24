import { and, desc, eq, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { audit, plugins, questions, user } from "../db/schema.ts";
import { openNotice, type PluginScanPayload } from "../spending/items.ts";
import { hasRole } from "../workspace/authorize.ts";
import { withheldNative } from "./native-withheld.ts";
import type { PluginScans } from "./scans.ts";

/**
 * Tells the managers of `workspaceId` that a scan finished after plugin `pluginId` was installed found a problem: warnings in a
 * version installed before its scan finished (`lateWarnings`), or malware in the installed version (`malware`), `count` findings
 * of that severity; or that its update by itself turned off once the manager who set it left (`autoOff`, count 0, opened by
 * `plugins/auto-update.ts`). One Notice, never pushed; none while one of the same kind waits for that plugin, nor for a plugin the
 * workspace no longer has. Its words are fixed and translated: nothing of the scan's or the plugin's text. Called in the
 * workspace's scope; returns the Notice's id, or null when none opened. For scans, nothing here calls it: an install that provides plugin
 * scans (`buildApp`'s `pluginScans`) does, once it stores a scan that finished after the plugin was installed.
 */
export async function pluginScanNotice(
  db: Db | Tx,
  workspaceId: string,
  pluginId: string,
  kind: PluginScanPayload["scan"],
  count: number,
): Promise<string | null> {
  return db.transaction(async (tx) => {
    // Locked, so two scans finishing together open one.
    const [plugin] = await tx
      .select({ id: plugins.id })
      .from(plugins)
      .where(and(eq(plugins.id, pluginId), eq(plugins.workspaceId, workspaceId)))
      .for("update");
    if (!plugin) return null;
    const [waiting] = await tx
      .select({ id: questions.id })
      .from(questions)
      .where(and(eq(questions.pluginId, pluginId), eq(questions.status, "pending"), sql`${questions.payload}->>'scan' = ${kind}`));
    if (waiting) return null;
    // Who installed or updated it without a scan, as it is now: a later unscanned update names its own person.
    const [last] =
      kind === "lateWarnings"
        ? await tx
            .select({ actor: audit.actor })
            .from(audit)
            .where(and(eq(audit.workspaceId, workspaceId), eq(audit.action, "plugin.unscanned"), eq(audit.resourceId, pluginId)))
            .orderBy(desc(audit.at))
            .limit(1)
        : [];
    const by = last?.actor.type === "user" ? { by: last.actor.userId } : {};
    const payload: PluginScanPayload = { kind: "notice", notice: "pluginScan", scan: kind, count, ...by };
    const id = await openNotice(tx, { pluginId }, payload);
    await recordAudit(tx, {
      workspaceId,
      ownerId: null,
      actor: { type: "scheduler" },
      action: "question.asked",
      resource: { type: "question", id },
      details: { questionKind: "notice", scope: "workspace" },
    });
    return id;
  });
}

/**
 * Who a plugin scan Notice names, read at use: the plugin's name, and, for late warnings, the person who installed or updated
 * it without a scan (`by`, kept when it opened), by name while they may still open the workspace (null once gone or unknown),
 * and whether its native revision is withheld from new sessions now (`plugins/native-withheld.ts`).
 */
export async function pluginScanWords(db: Db | Tx, workspaceId: string, pluginId: string, byId: string | undefined, scans?: Pick<PluginScans, "malicious">) {
  const [plugin] = await db
    .select({ name: plugins.name })
    .from(plugins)
    .where(and(eq(plugins.id, pluginId), eq(plugins.workspaceId, workspaceId)));
  const [person] = byId
    ? await db
        .select({ name: user.name })
        .from(user)
        .where(and(eq(user.id, byId), hasRole(db, byId, workspaceId)))
    : [];
  const withheld = (await withheldNative(db, scans, [pluginId])).has(pluginId);
  return { id: pluginId, name: plugin?.name ?? "", by: person ? { name: person.name } : null, withheld };
}
