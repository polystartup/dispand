import { ORPCError } from "@orpc/server";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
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
import { message } from "../messages/index.ts";
import { defaultUnasked } from "../tools/catalog.ts";
import type { ToolAction } from "../tools/mcp.ts";

// What each agent may do with its tools' actions (Run, Ask or Off), as saved: every read and write of it goes through
// here (`tool-ask-only.test.ts`). Other files read `agent_tools` only for which tools an agent chose.

type ToolRow = typeof tools.$inferSelect;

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
function heldUnasked(
  strict: StrictTargets | null,
  row: { unasked: string[]; strictTarget: string | null },
  tool: Parameters<StrictTargets>[0],
  packageId?: string,
): string[] {
  if (!strict) return row.unasked;
  const current = strict(tool, packageId);
  return current !== null && current === row.strictTarget ? row.unasked : [];
}

/**
 * The agent's choices as stored, whether they still hold or not: its own for a tool it chose (`packageId` null), and
 * those kept for each skill package that brings a tool.
 */
export async function storedPermissions(db: Db | Tx, agentId: string) {
  const own = await db
    .select({ toolId: agentTools.toolId, unasked: agentTools.unasked, denied: agentTools.denied, strictTarget: agentTools.strictTarget })
    .from(agentTools)
    .where(eq(agentTools.agentId, agentId));
  const brought = await db
    .select({
      toolId: agentSkillToolPermissions.toolId,
      unasked: agentSkillToolPermissions.unasked,
      denied: agentSkillToolPermissions.denied,
      strictTarget: agentSkillToolPermissions.strictTarget,
      packageId: agentSkillToolPermissions.skillPackageId,
      target: agentSkillToolPermissions.target,
    })
    .from(agentSkillToolPermissions)
    .where(eq(agentSkillToolPermissions.agentId, agentId));
  return [...own.map((r) => ({ ...r, packageId: null, target: null })), ...brought];
}

/**
 * What holds now of the agent's choices for each of `toolRows`: its own for a tool it chose, else those kept with
 * `packages` for the tool's current target (with `requiredToolIds`, only of a package that still requires it).
 * `revision`: as in `strictTargets`.
 */
export async function savedPermissions(
  db: Db | Tx,
  of: { workspaceId: string; agentId: string; toolRows: ToolRow[]; packages?: { id: string; requiredToolIds?: string[] }[]; revision?: number },
): Promise<Map<string, { chosen: boolean; unasked: string[]; denied: string[] }>> {
  const { workspaceId, agentId, toolRows, packages = [], revision } = of;
  const stored = await storedPermissions(db, agentId);
  const ids = packages.map((p) => p.id);
  const strict = await strictTargets(db, workspaceId, agentId, toolRows, ids, revision);
  return new Map(
    toolRows.map((tool) => {
      const mine = stored.filter((r) => r.toolId === tool.id);
      const own = mine.filter((r) => r.packageId === null);
      const target = toolPermissionTarget(tool);
      const brings = (id: string | null) => packages.some((p) => p.id === id && (p.requiredToolIds?.includes(tool.id) ?? true));
      const rows = own.length ? own : mine.filter((r) => r.target === target && brings(r.packageId));
      return [
        tool.id,
        {
          chosen: own.length > 0,
          unasked: rows.flatMap((r) => heldUnasked(strict, r, tool, r.packageId ?? undefined)),
          denied: rows.flatMap((r) => r.denied),
        },
      ];
    }),
  );
}

/**
 * What each agent that chose the tool itself may run unasked now, by agent. Their choices are read in one statement: a poll
 * needs all of them at the same moment.
 */
export async function unaskedByAgent(db: Db | Tx, workspaceId: string, tool: ToolRow): Promise<Map<string, string[]>> {
  const rows = await db
    .select({ agentId: agentTools.agentId, unasked: agentTools.unasked, strictTarget: agentTools.strictTarget })
    .from(agentTools)
    .where(eq(agentTools.toolId, tool.id));
  const held = new Map<string, string[]>();
  for (const row of rows) held.set(row.agentId, heldUnasked(await strictTargets(db, workspaceId, row.agentId, [tool], []), row, tool));
  return held;
}

export const Permission = z.enum(["run", "ask", "off"]);
export type Permission = z.infer<typeof Permission>;
type Change = { agentId: string; toolId: string; action: string; permission: Permission };

type Lists = { actions: { name: string }[]; unasked: string[]; denied: string[]; disabled: string[] };

/** A permission written: whether it wasn't so already. */
type Written = { changed: boolean };

const sameNames = (a: string[], b: string[]) => a.every((name) => b.includes(name)) && b.every((name) => a.includes(name));

/**
 * Whether the lists written are others than the stored ones, or than what of these still held (`held`): a grant strict permissions had
 * stopped honouring may still run a conversation begun before, so one that goes is a change, and so is one that holds again.
 */
const differs = (row: Pick<Lists, "unasked" | "denied"> | undefined, held: string[], to: Pick<Lists, "unasked" | "denied">) =>
  [row?.unasked ?? [], held].some((names) => !sameNames(names, to.unasked)) || !sameNames(row?.denied ?? [], to.denied);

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
    return { changed: differs(found, held.unasked, lists) };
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
  const listsOf = (rows: typeof saved) => ({
    actions: tool.actions,
    disabled: tool.disabled,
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
  await tx
    .insert(agentSkillToolPermissions)
    .values(written)
    .onConflictDoUpdate({
      target: [agentSkillToolPermissions.agentId, agentSkillToolPermissions.skillPackageId, agentSkillToolPermissions.toolId],
      set: { target, unasked: sql`excluded.unasked`, denied: sql`excluded.denied`, strictTarget: sql`excluded.strict_target` },
    });
  // Package by package: a conversation may have started with one of them alone.
  const isNew = ({ skillPackageId, ...lists }: (typeof written)[number]) => {
    const row = saved.find((r) => r.skillPackageId === skillPackageId);
    return differs(row, row ? heldUnasked(strict, row, tool, skillPackageId) : [], lists);
  };
  return { changed: written.some(isNew) };
}

/** Sets the permission; null when it may not be written. */
export function setPermission(db: Db | Tx, workspaceId: string, to: Change): Promise<Written | null> {
  return writePermission(db, workspaceId, to, false);
}

/** The late Always answer is checked under the same row lock as the owner's Off change. */
export function rememberAllowedAction(db: Db | Tx, workspaceId: string, to: Omit<Change, "permission">): Promise<Written | null> {
  return writePermission(db, workspaceId, { ...to, permission: "run" }, true);
}

/** A tool an agent's save gives it, its row held (shared). */
type SavedTool = Pick<
  ToolRow,
  | "id"
  | "actions"
  | "catalogId"
  | "kind"
  | "url"
  | "urlSealed"
  | "transport"
  | "runnerId"
  | "runnerTool"
  | "permissionRevision"
  | "disabled"
  | "pluginId"
  | "actionsError"
>;

/**
 * An agent's save: replaces the tools it chose by `chosen`, with what it may do with each, and drops what was kept for the
 * skill packages it no longer has (`packageIds`: those it has now). `permissions`: the Runs asked for; `targets`: the
 * tools an approved proposal was frozen for.
 */
export async function saveChosenTools(
  tx: Tx,
  save: {
    workspaceId: string;
    agentId: string;
    packageIds: string[];
    chosen: SavedTool[];
    permissions: { toolId: string; unasked: string[] }[];
    targets?: { toolId: string; target: string; strictTarget?: string }[];
  },
): Promise<void> {
  const { workspaceId, agentId, packageIds, chosen, permissions, targets } = save;
  // Retained tools keep both permissions lists; one added now starts with its catalog
  // entry's, or the actions its server calls read-only. Only here are those read: later, they change nothing by themselves.
  const kept = new Map((await tx.delete(agentTools).where(eq(agentTools.agentId, agentId)).returning()).map((t) => [t.toolId, t]));
  // What was remembered for a package's tools goes with the package.
  const mine = eq(agentSkillToolPermissions.agentId, agentId);
  await tx.delete(agentSkillToolPermissions).where(packageIds.length ? and(mine, notInArray(agentSkillToolPermissions.skillPackageId, packageIds)) : mine);
  if (!chosen.length) return;
  // A tool the agent now chooses itself: its own row takes over (removing it later revives nothing), keeping a remembered Off.
  const shadowed = await tx
    .delete(agentSkillToolPermissions)
    .where(
      and(
        mine,
        inArray(
          agentSkillToolPermissions.toolId,
          chosen.map((t) => t.id),
        ),
      ),
    )
    .returning();
  // Under strict permissions, lists written now are bound to what the agent and its tools are now; kept ones keep theirs.
  const strict = await strictTargets(tx, workspaceId, agentId, chosen, []);
  // An approved proposal's list holds only for the tool it was frozen for.
  const frozen = targets ? await strictTargets(tx, workspaceId, agentId, chosen, [], FROZEN_REVISION) : null;
  await tx.insert(agentTools).values(
    chosen.map((tool) => {
      const toolId = tool.id;
      const denied = kept.get(toolId)?.denied ?? [
        ...new Set(shadowed.filter((r) => r.toolId === toolId && r.target === toolPermissionTarget(tool)).flatMap((r) => r.denied)),
      ];
      const current = frozen?.(tool);
      const reviewed = !frozen || (current !== null && targets!.find((t) => t.toolId === toolId)?.strictTarget === current);
      // Unverified: a tool it had keeps its list (asking under strict), one it gains asks for everything, never its fresh defaults.
      const given = permissions.find((p) => p.toolId === toolId)?.unasked;
      const requested = reviewed || !given ? given : kept.has(toolId) ? undefined : [];
      if (requested?.some((action) => tool.disabled.includes(action))) throw new ORPCError("BAD_REQUEST", message("agent.actionDisabled"));
      const latent = (kept.get(toolId)?.unasked ?? []).filter((action) => tool.disabled.includes(action));
      // An Off carried over from the skill wins over defaults, a proposal's frozen ones included.
      const unasked = (requested ? [...new Set([...requested, ...latent])] : (kept.get(toolId)?.unasked ?? defaultUnasked(tool))).filter(
        (action) => kept.has(toolId) || !denied.includes(action),
      );
      if (unasked.some((action) => denied.includes(action))) throw new ORPCError("CONFLICT", message("agent.actionDenied"));
      return { agentId, toolId, unasked, denied, strictTarget: requested || !kept.has(toolId) ? (strict?.(tool) ?? null) : kept.get(toolId)!.strictTarget };
    }),
  );
}

/** A skill package requires only `requiredToolIds` now: drops what agents had saved for its other tools, and returns it. */
export function forgetDroppedTools(tx: Tx, packageId: string, requiredToolIds: string[]) {
  return tx
    .delete(agentSkillToolPermissions)
    .where(
      and(
        eq(agentSkillToolPermissions.skillPackageId, packageId),
        ...(requiredToolIds.length ? [notInArray(agentSkillToolPermissions.toolId, requiredToolIds)] : []),
      ),
    )
    .returning();
}

/**
 * The tool now stands for another server: the actions its agents let run unasked were the old
 * server's, so every action asks again, whatever it is called there.
 */
export async function askAgain(db: Db | Tx, toolId: string) {
  await db.update(agentTools).set({ unasked: [] }).where(eq(agentTools.toolId, toolId));
}

/** The tool moved to another runner (`from`, `to`: its row before and after): every action asks again, and each Off stays. */
export async function moveToolPermissions(tx: Tx, from: ToolRow, to: ToolRow) {
  await askAgain(tx, from.id);
  // A skill's choices are bound to the tool's target: its Off choices go with it to the new one, its Run grants don't.
  await tx
    .update(agentSkillToolPermissions)
    .set({ target: toolPermissionTarget(to), unasked: [] })
    .where(and(eq(agentSkillToolPermissions.toolId, from.id), eq(agentSkillToolPermissions.target, toolPermissionTarget(from))));
}
