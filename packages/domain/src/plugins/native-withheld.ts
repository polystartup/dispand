import { and, inArray, isNotNull } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { plugins } from "../db/schema.ts";
import type { PluginScans } from "./scans.ts";

/**
 * Of these plugins, those whose native revision was pinned from a read whose scan stands malicious now: their native
 * revision reaches no new session until a manager removes or updates the plugin, or the scan is cleared by hand. Read at
 * use, nothing stored. Without plugin scans, none. A failing `malicious` throws: never read as "none withheld".
 */
export async function withheldNative(db: Db | Tx, scans: Pick<PluginScans, "malicious"> | undefined, pluginIds: string[]): Promise<Set<string>> {
  if (!scans || !pluginIds.length) return new Set();
  const rows = await db
    .select({ id: plugins.id, digest: plugins.nativeScanDigest })
    .from(plugins)
    .where(and(inArray(plugins.id, pluginIds), isNotNull(plugins.nativeScanDigest)));
  if (!rows.length) return new Set();
  const bad = await scans.malicious([...new Set(rows.map((r) => r.digest!))]);
  return new Set(rows.filter((r) => bad.has(r.digest!)).map((r) => r.id));
}
