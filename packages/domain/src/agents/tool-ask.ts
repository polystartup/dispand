import { and, eq, inArray, sql } from "drizzle-orm";
import { lockAgents } from "../engine/step-rows.ts";
import { z } from "zod";
import { createHash } from "node:crypto";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  agentSkills,
  agentSkillToolPermissions,
  agentTools,
  plugins,
  skillPackages,
  skillPackageTools,
  tools,
  workspaceSettings,
} from "../db/schema.ts";
import type { ToolAction } from "../tools/mcp.ts";

type TargetOf = {
  kind: string;
  url?: string | null;
  urlSealed?: string | null;
  transport?: string | null;
  runnerId?: string | null;
  runnerTool?: string | null;
  permissionRevision?: number;
  actions?: ToolAction[];
};
/** What strict permissions also bind a choice to, beside the tool's listed actions. */
type Versions = { agentRevision: number; pluginCommit: string | null; skillFingerprint: string | null };

/**
 * Server-owned binding of a reviewed grant; discovery, renames and credential headers do not retarget a tool.
 * With `versions` (strict permissions), it also covers the listed actions' names and schemas and those versions.
 */
export function toolPermissionTarget(tool: TargetOf, versions?: Versions): string {
  const base = [
    tool.kind,
    tool.url ?? null,
    tool.urlSealed ?? null,
    tool.transport ?? null,
    tool.runnerId ?? null,
    tool.runnerTool ?? null,
    tool.permissionRevision ?? 0,
  ];
  const listed =
    versions && (tool.actions ?? []).map((a) => [a.name, a.inputSchema ?? null, a.outputSchema ?? null] as const).sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256")
    .update(JSON.stringify(versions ? [...base, listed, versions.pluginCommit, versions.skillFingerprint, versions.agentRevision] : base))
    .digest("hex");
}

export async function strictPermissionsOf(db: Db | Tx, workspaceId: string): Promise<boolean> {
  const [row] = await db.select({ strict: workspaceSettings.strictPermissions }).from(workspaceSettings).where(eq(workspaceSettings.workspaceId, workspaceId));
  return row?.strict ?? false;
}

/** The revision a proposal's frozen lists are bound to: the agent changes with their approval, the tool must not. */
export const FROZEN_REVISION = -1;

/** A tool's strict target for one agent (and the skill package a choice came with), or null when its last listing failed. */
export type StrictTargets = (tool: TargetOf & { pluginId: string | null; actionsError: string | null }, packageId?: string) => string | null;

/**
 * Under strict permissions, what the agent's choices are bound to; null without strict permissions.
 * `revision`: the agent configuration a Job runs (its snapshot's), when not the current one.
 */
export async function strictTargets(
  db: Db | Tx,
  workspaceId: string,
  agentId: string,
  toolRows: { pluginId: string | null }[],
  packageIds: string[],
  revision?: number,
): Promise<StrictTargets | null> {
  if (!(await strictPermissionsOf(db, workspaceId))) return null;
  const [agent] =
    revision === undefined
      ? await db
          .select({ revision: agents.revision })
          .from(agents)
          .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId)))
      : [{ revision }];
  const pluginIds = [...new Set(toolRows.flatMap((t) => (t.pluginId ? [t.pluginId] : [])))];
  const commits = new Map(
    pluginIds.length
      ? (
          await db
            .select({ id: plugins.id, sha: plugins.sha })
            .from(plugins)
            .where(and(inArray(plugins.id, pluginIds), eq(plugins.workspaceId, workspaceId)))
        ).map((p) => [p.id, p.sha])
      : [],
  );
  const fingerprints = new Map(
    packageIds.length
      ? (
          await db
            .select({ id: skillPackages.id, fingerprint: skillPackages.fingerprint })
            .from(skillPackages)
            .where(and(inArray(skillPackages.id, packageIds), eq(skillPackages.workspaceId, workspaceId)))
        ).map((p) => [p.id, p.fingerprint])
      : [],
  );
  return (tool, packageId) =>
    tool.actionsError !== null || !agent
      ? null
      : toolPermissionTarget(tool, {
          agentRevision: agent.revision,
          pluginCommit: (tool.pluginId && commits.get(tool.pluginId)) ?? null,
          skillFingerprint: (packageId && fingerprints.get(packageId)) ?? null,
        });
}

/**
 * The one rule for a stored choice's grants: without strict permissions they hold; with them,
 * only for the strict target they were written for. A stale choice asks again; its Off stays.
 */
export function heldUnasked(
  strict: StrictTargets | null,
  row: { unasked: string[]; strictTarget: string | null },
  tool: Parameters<StrictTargets>[0],
  packageId?: string,
): string[] {
  if (!strict) return row.unasked;
  const current = strict(tool, packageId);
  return current !== null && current === row.strictTarget ? row.unasked : [];
}

export const Permission = z.enum(["run", "ask", "off"]);
export type Permission = z.infer<typeof Permission>;
type Change = { agentId: string; toolId: string; action: string; permission: Permission };

type Lists = { actions: { name: string }[]; unasked: string[]; denied: string[]; disabled: string[] };

/** A permission written: whether it wasn't so already. */
type Written = { changed: boolean };

<<<<<<< HEAD
/** The permission these lists hold for the action. */
function permissionOf(row: Lists, action: string): Permission {
  if (row.denied.includes(action)) return "off";
  return row.unasked.includes(action) ? "run" : "ask";
}

const sameNames = (a: string[], b: string[]) => a.every((name) => b.includes(name)) && b.every((name) => a.includes(name));
||||||| merged common ancestors
/** Whether `to` is another permission than the one these lists hold. */
const differs = (row: Lists, to: Change) => to.permission !== (row.denied.includes(to.action) ? "off" : row.unasked.includes(to.action) ? "run" : "ask");
=======
const sameNames = (a: string[], b: string[]) => a.every((name) => b.includes(name)) && b.every((name) => a.includes(name));

/**
 * Whether the lists written are others than the stored ones, or than what of these still held (`held`): a grant strict permissions had
 * stopped honouring may still run a conversation begun before, so one that goes is a change, and so is one that holds again.
 */
const differs = (row: Pick<Lists, "unasked" | "denied"> | undefined, held: string[], to: Pick<Lists, "unasked" | "denied">) =>
  [row?.unasked ?? [], held].some((names) => !sameNames(names, to.unasked)) || !sameNames(row?.denied ?? [], to.denied);
>>>>>>> 246d7da0ad1c163466cb02f74e7cc9387f0c7edc

/** The two lists after `to`, or null when it may not be written. */
function changed(row: Lists | undefined, to: Change, remembering: boolean): { unasked: string[]; denied: string[] } | null {
  if (!row?.actions.some((a) => a.name === to.action) || row.disabled.includes(to.action) || (remembering && row.denied.includes(to.action))) return null;
  // Forget stale positive grants, but keep Off until it is explicitly changed.
  const names = [...new Set([...row.actions.map((a) => a.name), ...row.unasked.filter((name) => row.disabled.includes(name))])];
  const unasked = names.filter((name) => (name === to.action ? to.permission === "run" : row.unasked.includes(name)));
  const denied = row.denied.filter((name) => name !== to.action);
  if (to.permission === "off") denied.push(to.action);
  return { unasked, denied };
}

/** The agent's skill packages that require the tool: what gives it a tool it didn't choose. */
export function packagesRequiring(db: Db | Tx, workspaceId: string, agentId: string, toolId: string) {
  return db
    .select({ id: agentSkills.packageId, workspaceId: agents.workspaceId })
    .from(agentSkills)
    .innerJoin(agents, eq(agents.id, agentSkills.agentId))
    .innerJoin(skillPackages, eq(skillPackages.id, agentSkills.packageId))
    .innerJoin(skillPackageTools, and(eq(skillPackageTools.packageId, agentSkills.packageId), eq(skillPackageTools.toolId, toolId)))
    .where(and(eq(agentSkills.agentId, agentId), eq(agents.workspaceId, workspaceId), eq(skillPackages.workspaceId, workspaceId)));
}

/** Owner changes may enable an action; remembering a pending approval must not re-enable it. */
async function writePermission(db: Db | Tx, workspaceId: string, to: Change, remembering: boolean): Promise<Written | null> {
  return db.transaction(async (tx) => {
    // Its agent first (`lockAgents`), before its entries, packages and tools, as an agent's save and deletion take them.
    await lockAgents(tx, and(eq(agents.id, to.agentId), eq(agents.workspaceId, workspaceId)), "share");
    const [found] = await tx
      .select({ tool: tools, workspaceId: agents.workspaceId, unasked: agentTools.unasked, denied: agentTools.denied, strictTarget: agentTools.strictTarget })
      .from(agentTools)
      .innerJoin(agents, eq(agents.id, agentTools.agentId))
      .innerJoin(tools, eq(tools.id, agentTools.toolId))
      .where(
        and(
          eq(agentTools.agentId, to.agentId),
          eq(agentTools.toolId, to.toolId),
          eq(agents.workspaceId, workspaceId),
          eq(tools.workspaceId, workspaceId),
          inArray(tools.kind, ["http", "runner"]),
        ),
      )
      .for("update", { of: agentTools });
    if (!found) return writeSkillPermission(tx, workspaceId, to, remembering);
    const { tool } = found;
    const strict = await strictTargets(tx, workspaceId, to.agentId, [tool], []);
    // A stale choice's grants don't ride along with this one.
    const unasked = heldUnasked(strict, found, tool);
    const held = { actions: tool.actions, disabled: tool.disabled, denied: found.denied, unasked };
    const lists = changed(held, to, remembering);
    if (!lists) return null;
    await tx
      .update(agentTools)
      .set({ ...lists, strictTarget: strict?.(tool) ?? null })
      .where(and(eq(agentTools.agentId, to.agentId), eq(agentTools.toolId, to.toolId)));
<<<<<<< HEAD
    // Grants that hold no more go with this write, and a conversation begun before the agent was edited still ran them unasked.
    return { changed: permissionOf(held, to.action) !== to.permission || unasked.length < found.unasked.length };
||||||| merged common ancestors
    return { changed: differs(held, to) };
=======
    return { changed: differs(found, held.unasked, lists) };
>>>>>>> 246d7da0ad1c163466cb02f74e7cc9387f0c7edc
  });
}

/**
 * A tool the agent gets only with skill packages: one row per such package, bound to the tool's
 * current target. A row written for another target holds nothing: the tool asks again.
 */
async function writeSkillPermission(tx: Tx, workspaceId: string, to: Change, remembering: boolean): Promise<Written | null> {
  // Locked like `agent_tools` above: a setup save dropping the package, or a package save dropping the tool, waits.
  const packages = await packagesRequiring(tx, workspaceId, to.agentId, to.toolId).for("update", { of: [agentSkills, skillPackages, skillPackageTools] });
  if (!packages.length) return null;
  const [tool] = await tx
    .select()
    .from(tools)
    .where(and(eq(tools.id, to.toolId), eq(tools.workspaceId, workspaceId), inArray(tools.kind, ["http", "runner"])));
  if (!tool) return null;
  const target = toolPermissionTarget(tool);
  const ids = packages.map((p) => p.id);
  const strict = await strictTargets(tx, workspaceId, to.agentId, [tool], ids);
  const saved = (
    await tx
      .select()
      .from(agentSkillToolPermissions)
      .where(
        and(
          eq(agentSkillToolPermissions.agentId, to.agentId),
          eq(agentSkillToolPermissions.toolId, to.toolId),
          inArray(agentSkillToolPermissions.skillPackageId, ids),
        ),
      )
  ).filter((r) => r.target === target);
<<<<<<< HEAD
  const unasked = saved.map((r) => heldUnasked(strict, r, tool, r.skillPackageId));
  const held = {
||||||| merged common ancestors
  const held = {
=======
  const listsOf = (rows: typeof saved) => ({
>>>>>>> 246d7da0ad1c163466cb02f74e7cc9387f0c7edc
    actions: tool.actions,
    disabled: tool.disabled,
<<<<<<< HEAD
    unasked: [...new Set(unasked.flat())],
    denied: [...new Set(saved.flatMap((r) => r.denied))],
  };
  const lists = changed(held, to, remembering);
  if (!lists) return null;
  // Each package's row is bound to its own skill fingerprint under strict permissions.
||||||| merged common ancestors
    unasked: [...new Set(saved.flatMap((r) => heldUnasked(strict, r, tool, r.skillPackageId)))],
    denied: [...new Set(saved.flatMap((r) => r.denied))],
  };
  const lists = changed(held, to, remembering);
  if (!lists) return null;
  // Each package's row is bound to its own skill fingerprint under strict permissions.
=======
    unasked: [...new Set(rows.flatMap((r) => heldUnasked(strict, r, tool, r.skillPackageId)))],
    denied: [...new Set(rows.flatMap((r) => r.denied))],
  });
  const held = listsOf(saved);
  if (!changed(held, to, remembering)) return null;
  // Each package's row is bound to its own skill fingerprint under strict permissions, so it keeps its own grants that still hold
  // and no other's: one its edited files lost would come back reviewed by nobody. An Off goes to each: it holds whichever skill brings the tool.
  const written = ids.flatMap((id) => {
    const lists = changed({ ...listsOf(saved.filter((r) => r.skillPackageId === id)), denied: held.denied }, to, remembering);
    return lists ? [{ agentId: to.agentId, skillPackageId: id, toolId: to.toolId, target, ...lists, strictTarget: strict?.(tool, id) ?? null }] : [];
  });
>>>>>>> 246d7da0ad1c163466cb02f74e7cc9387f0c7edc
  await tx
    .insert(agentSkillToolPermissions)
    .values(written)
    .onConflictDoUpdate({
      target: [agentSkillToolPermissions.agentId, agentSkillToolPermissions.skillPackageId, agentSkillToolPermissions.toolId],
      set: { target, unasked: sql`excluded.unasked`, denied: sql`excluded.denied`, strictTarget: sql`excluded.strict_target` },
    });
<<<<<<< HEAD
  // Package by package: the choice made with one goes to all, and a conversation may have started with another alone. Grants that held no more: as above.
  const isNew = (id: string) => {
    const i = saved.findIndex((r) => r.skillPackageId === id);
    const before = unasked[i] ?? [];
    return !sameNames(before, lists.unasked) || !sameNames(saved[i]?.denied ?? [], lists.denied) || before.length < (saved[i]?.unasked.length ?? 0);
  };
  return { changed: ids.some(isNew) };
||||||| merged common ancestors
  return { changed: differs(held, to) };
=======
  // Package by package: a conversation may have started with one of them alone.
  const isNew = ({ skillPackageId, ...lists }: (typeof written)[number]) => {
    const row = saved.find((r) => r.skillPackageId === skillPackageId);
    return differs(row, row ? heldUnasked(strict, row, tool, skillPackageId) : [], lists);
  };
  return { changed: written.some(isNew) };
>>>>>>> 246d7da0ad1c163466cb02f74e7cc9387f0c7edc
}

/** Sets the permission; null when it may not be written. */
export function setPermission(db: Db | Tx, workspaceId: string, to: Change): Promise<Written | null> {
  return writePermission(db, workspaceId, to, false);
}

/** The late Always answer is checked under the same row lock as the owner's Off change. */
export function rememberAllowedAction(db: Db | Tx, workspaceId: string, to: Omit<Change, "permission">): Promise<Written | null> {
  return writePermission(db, workspaceId, { ...to, permission: "run" }, true);
}
