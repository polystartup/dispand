import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agents, agentSkills, harnesses, plugins, runners, skillFiles, skillPackages, runs, stepRuns, skillFileUpstream } from "../db/schema.ts";
import { UNSTEERED_SESSION } from "../engine/steering.ts";
import { pluginNativeKey, workspaceNativeKey } from "./native.ts";

/** Whether the package is assigned to an agent configured on this runner. */
async function assignedOnRunner(db: Db, runnerId: string, packageId: string): Promise<boolean> {
  const [row] = await db
    .select({ agentId: agentSkills.agentId })
    .from(agentSkills)
    .innerJoin(agents, eq(agents.id, agentSkills.agentId))
    .innerJoin(harnesses, eq(harnesses.id, agents.harnessId))
    .innerJoin(runners, and(eq(runners.id, harnesses.runnerId), eq(runners.workspaceId, agents.workspaceId)))
    .where(and(eq(agentSkills.packageId, packageId), eq(harnesses.runnerId, runnerId)))
    .limit(1);
  return !!row;
}

/** A session mounts configured packages and the ones explicitly invoked in its own conversation. */
export async function canMountSkill(db: Db, runnerId: string, packageId: string, invokedSkills?: string[]) {
  return invokedSkills?.includes(packageId) || assignedOnRunner(db, runnerId, packageId);
}

/**
 * Whether an agent on `runnerId` uses the package, or its Assistant conversation invoked it: the rule a runner's fetch
 * is served by. Session starts use canMountSkill to keep invocations private to their conversation.
 */
async function usedOnRunner(db: Db, runnerId: string, packageId: string): Promise<boolean> {
  if (await assignedOnRunner(db, runnerId, packageId)) return true;
  const selected = await db
    .select({ snapshot: runs.snapshot })
    .from(runs)
    .innerJoin(stepRuns, eq(stepRuns.runId, runs.id))
    .innerJoin(runners, and(eq(runners.id, stepRuns.runnerId), eq(runners.workspaceId, runs.workspaceId)))
    .innerJoin(agents, and(eq(agents.id, runs.agentId), eq(agents.builtIn, "assistant")))
    .where(and(eq(stepRuns.runnerId, runnerId), eq(agents.workspaceId, runs.workspaceId)));
  return selected.some((r) => r.snapshot?.invokedSkills?.includes(packageId));
}

/** Whether a plugin's package differs from the plugin's own files: one changed, added or removed by its owner. */
export async function filesOverridden(db: Db, packageId: string): Promise<boolean> {
  const [mine, theirs] = await Promise.all([
    db.select({ path: skillFiles.path, content: skillFiles.content }).from(skillFiles).where(eq(skillFiles.packageId, packageId)),
    db.select({ path: skillFileUpstream.path, content: skillFileUpstream.content }).from(skillFileUpstream).where(eq(skillFileUpstream.packageId, packageId)),
  ]);
  return mine.length !== theirs.length || mine.some((f) => !theirs.some((u) => u.path === f.path && Buffer.from(u.content).equals(Buffer.from(f.content))));
}

/**
 * A skill package as `GET /runner/packages/<id>` sends it to a runner: its name and files
 * (base64). Only a package of the runner's workspace that an agent on that runner uses; null
 * (404) for anything else, so a runner learns nothing about other packages. A community one (`plugins/community.ts`) goes
 * only to `sessionId`, a session of this runner started steered: "unsteered" when it was started otherwise, the package
 * having become a community one since.
 */
export async function packageForRunner(
  db: Db,
  runnerId: string,
  packageId: string,
  sessionId?: string,
): Promise<{ name: string; nativePlugin?: string; nativeKey?: string; files: { path: string; base64: string }[] } | "unsteered" | null> {
  const [pkg] = await db
    .select({ id: skillPackages.id, name: skillPackages.name, pluginId: skillPackages.pluginId })
    .from(skillPackages)
    .innerJoin(runners, eq(runners.workspaceId, skillPackages.workspaceId))
    .where(and(eq(skillPackages.id, packageId), eq(runners.id, runnerId)));
  if (!pkg || !(await usedOnRunner(db, runnerId, pkg.id))) return null;
  const files = await db.select({ path: skillFiles.path, content: skillFiles.content }).from(skillFiles).where(eq(skillFiles.packageId, pkg.id));
  // Read after the files: an update writes them and the mark in one transaction, so its files never go under the mark before it.
  const [now] = await db.select({ community: skillPackages.community }).from(skillPackages).where(eq(skillPackages.id, pkg.id));
  if (!now) return null;
  if (now.community) {
    const [session] = sessionId
      ? await db
          .select({ unsteered: UNSTEERED_SESSION })
          .from(stepRuns)
          .where(and(eq(stepRuns.sessionId, sessionId), eq(stepRuns.runnerId, runnerId)))
      : [];
    if (!session) return null;
    if (session.unsteered) return "unsteered";
  }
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
