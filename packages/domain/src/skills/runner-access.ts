import { and, eq } from "drizzle-orm";
import { type Db, inSnapshot, type Tx } from "../db/client.ts";
import { plugins, runners, skillFiles, skillPackages, skillFileUpstream } from "../db/schema.ts";
import { liveSessionHolding } from "../engine/tooling.ts";
import { pluginNativeKey, workspaceNativeKey } from "./native.ts";

/** Whether a plugin's package differs from the plugin's own files: one changed, added or removed by its owner. */
export async function filesOverridden(db: Db, packageId: string): Promise<boolean> {
  const mine = await db.select({ path: skillFiles.path, content: skillFiles.content }).from(skillFiles).where(eq(skillFiles.packageId, packageId));
  const theirs = await db
    .select({ path: skillFileUpstream.path, content: skillFileUpstream.content })
    .from(skillFileUpstream)
    .where(eq(skillFileUpstream.packageId, packageId));
  return mine.length !== theirs.length || mine.some((f) => !theirs.some((u) => u.path === f.path && Buffer.from(u.content).equals(Buffer.from(f.content))));
}

type SentPackage = { name: string; nativePlugin?: string; nativeKey?: string; files: { path: string; base64: string }[] };

/**
 * A skill package as `GET /runner/packages/<id>?session=<session id>` sends it to a runner: its name and files (base64).
 * Only a package of the runner's workspace that a live session on that runner holds (`liveSessionHolding`: `sessionId`
 * when given), checked at each fetch; null (404) for anything else, so a runner learns nothing about other packages and
 * keeps none past its sessions. A community one (`plugins/community.ts`) goes only to `sessionId`, started steered:
 * "unsteered" when it was started otherwise, the package having become a community one since. Under one snapshot: what
 * decides, its files and its native revision are of one moment, so an update committing meanwhile never goes out under
 * the mark before it.
 */
export function packageForRunner(db: Db, runnerId: string, packageId: string, sessionId?: string): Promise<SentPackage | "unsteered" | null> {
  return inSnapshot(db, (tx) => packageNow(tx, runnerId, packageId, sessionId));
}

async function packageNow(db: Tx, runnerId: string, packageId: string, sessionId?: string): Promise<SentPackage | "unsteered" | null> {
  const [pkg] = await db
    .select({ id: skillPackages.id, name: skillPackages.name, pluginId: skillPackages.pluginId, community: skillPackages.community })
    .from(skillPackages)
    .innerJoin(runners, eq(runners.workspaceId, skillPackages.workspaceId))
    .where(and(eq(skillPackages.id, packageId), eq(runners.id, runnerId)));
  const session = pkg ? await liveSessionHolding(db, runnerId, (held) => held.skills.some((s) => s.packageId === pkg.id), sessionId) : undefined;
  if (!pkg || !session || (pkg.community && !sessionId)) return null;
  if (pkg.community && session.unsteered) return "unsteered";
  const files = await db.select({ path: skillFiles.path, content: skillFiles.content }).from(skillFiles).where(eq(skillFiles.packageId, pkg.id));
  const encoded = files.map((f) => ({ path: f.path, base64: Buffer.from(f.content).toString("base64") }));
  const [plugin] = pkg.pluginId ? await db.select().from(plugins).where(eq(plugins.id, pkg.pluginId)) : [];
  // A plugin's package its owner changed isn't what the plugin's native install holds: its files are sent.
  const nativeKey = plugin
    ? (await filesOverridden(db, pkg.id))
      ? undefined
      : pluginNativeKey(plugin)
    : !pkg.pluginId
      ? workspaceNativeKey(encoded)
      : undefined;
  return { name: pkg.name, ...(nativeKey ? { nativePlugin: `dispand-${pkg.pluginId ?? pkg.id}`, nativeKey } : {}), files: encoded };
}
