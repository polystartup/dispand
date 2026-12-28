import { ORPCError } from "@orpc/server";
import { and, eq, getTableColumns, inArray, isNotNull, notExists, notInArray, or, type SQL, sql } from "drizzle-orm";
import { lockAgents } from "../engine/step-rows.ts";
import { z } from "zod";
import { createHash } from "node:crypto";
import type { Db, Tx } from "../db/client.ts";
import { agents, agentSkills, agentToolDecisions, agentTools, plugins, skillPackages, skillPackageTools, tools, workspaceSettings } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { canonicalHash } from "../platform/canonical.ts";
import { defaultUnasked } from "../tools/catalog.ts";
import type { ToolAction } from "../tools/mcp.ts";
import { fitsInput, type LimitRule, type Limits, type LimitsEnded, type LimitsNow } from "./limits.ts";

// What each agent may do with its tools' actions (Run, Ask or Off), as saved (`agent_tool_decisions`): every read and write
// of it goes through here (`tool-ask-only.test.ts`). Other files read `agent_tools` only for which tools an agent chose.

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

/**
 * Where each of these tools' calls go now, by id, sorted: what an approval of an agent given them binds. Shared, so a retarget
 * (`no key update`) waits for the caller's transaction, or it for the retarget's.
 */
export async function toolTargets(db: Db | Tx, ids: string[]): Promise<[string, string][]> {
  if (!ids.length) return [];
  const rows = await db.select().from(tools).where(inArray(tools.id, ids)).orderBy(tools.id).for("share");
  return rows.map((tool) => [tool.id, toolPermissionTarget(tool)]);
}

export async function strictPermissionsOf(db: Db | Tx, workspaceId: string): Promise<boolean> {
  const [row] = await db.select({ strict: workspaceSettings.strictPermissions }).from(workspaceSettings).where(eq(workspaceSettings.workspaceId, workspaceId));
  return row?.strict ?? false;
}

/** The revision a proposal's frozen lists are bound to: the agent changes with their approval, the tool must not. */
export const FROZEN_REVISION = -1;

/** How an agent has a tool: chosen for it, or with the skill packages of its own that bring it, each with its files' fingerprint. */
type Held = { chosen: boolean; files: (string | null)[] };

/** How the agent has each of these tools; nothing for one it hasn't, such as one a skill picked for one message brings. */
async function heldTools(db: Db | Tx, agentId: string, toolIds: string[]): Promise<Map<string, Held>> {
  const held = new Map<string, Held>();
  if (!toolIds.length) return held;
  const chosen = await db
    .select({ id: agentTools.toolId })
    .from(agentTools)
    .where(and(eq(agentTools.agentId, agentId), inArray(agentTools.toolId, toolIds)));
  const brought = await db
    .select({ id: skillPackageTools.toolId, files: skillPackages.fingerprint })
    .from(agentSkills)
    .innerJoin(agents, eq(agents.id, agentSkills.agentId))
    .innerJoin(skillPackages, and(eq(skillPackages.id, agentSkills.packageId), eq(skillPackages.workspaceId, agents.workspaceId)))
    .innerJoin(skillPackageTools, eq(skillPackageTools.packageId, skillPackages.id))
    .where(and(eq(agentSkills.agentId, agentId), inArray(skillPackageTools.toolId, toolIds)));
  for (const { id } of chosen) held.set(id, { chosen: true, files: [] });
  for (const { id, files } of brought) {
    const had = held.get(id) ?? { chosen: false, files: [] };
    held.set(id, { ...had, files: [...had.files, files] });
  }
  return held;
}

/** What a tool's skills were reviewed as: their files, each package's. One the agent chose isn't tied to any. */
function filesOf(held: Held | undefined): string | null {
  if (!held || held.chosen) return null;
  if (held.files.length === 1) return held.files[0]!;
  return JSON.stringify(held.files.map((f) => f ?? "").sort((a, b) => a.localeCompare(b)));
}

/** A tool's strict target for one agent, or null when its last listing failed. */
export type StrictTargets = (tool: TargetOf & { id: string; pluginId: string | null; actionsError: string | null }) => string | null;

/**
 * Under strict permissions, what the agent's Runs are bound to; null without strict permissions.
 * `revision`: the agent configuration a Job runs (its snapshot's), when not the current one.
 */
export async function strictTargets(
  db: Db | Tx,
  workspaceId: string,
  agentId: string,
  toolRows: { id: string; pluginId: string | null }[],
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
  const held = await heldTools(
    db,
    agentId,
    toolRows.map((t) => t.id),
  );
  return (tool) =>
    tool.actionsError !== null || !agent
      ? null
      : toolPermissionTarget(tool, {
          agentRevision: agent.revision,
          pluginCommit: (tool.pluginId && commits.get(tool.pluginId)) ?? null,
          skillFingerprint: filesOf(held.get(tool.id)),
        });
}

/** A decision as saved, with its tool's revision in that same read: a tool moved since its own row was read is another one. */
const DECISION = { ...getTableColumns(agentToolDecisions), toolRevision: tools.permissionRevision };
type Decision = typeof agentToolDecisions.$inferSelect & { toolRevision: number };

/**
 * The one rule for a saved Run: it holds for the tool as it was read with it and, with strict permissions, for what was reviewed
 * when it was given. One that doesn't asks; an Off and an Ask are bound to nothing.
 */
const holds = (strict: StrictTargets | null, row: Decision, tool: Parameters<StrictTargets>[0]) => {
  if (row.decision !== "run" || row.toolRevision !== tool.permissionRevision) return false;
  if (!strict) return true;
  const current = strict(tool);
  return current !== null && current === row.strictTarget;
};

/** An action's input as a person saw it when they set limits on it: a rule names one of its arguments. */
export const schemaPrint = (inputSchema: ToolAction["inputSchema"]): string => canonicalHash(inputSchema);

/**
 * What a person saw when they opened an action's limits: its input and the tool as it was then (its permission revision, which
 * a new address, new credentials or a dropped action move). A save is checked against it, so it binds to what they read.
 */
export const seenPrint = (tool: Pick<ToolRow, "permissionRevision">, inputSchema: ToolAction["inputSchema"]): string =>
  canonicalHash({ input: schemaPrint(inputSchema), revision: tool.permissionRevision });

/**
 * Why the row's limits hold no more, null while they do: as a saved Run (`holds`), whatever the decision is now, and only for the
 * input they were set on. `held`: whether the agent has the tool as its own.
 */
function endedLimits(strict: StrictTargets | null, row: Decision, tool: Parameters<StrictTargets>[0], held: boolean): LimitsEnded | null {
  const limits = row.limits!;
  if (limits.ended) return limits.ended;
  const listed = tool.actions?.find((a) => a.name === row.action);
  if (!held || !listed || row.toolRevision !== tool.permissionRevision) return "tool";
  if (schemaPrint(listed.inputSchema) !== limits.schema) return "input";
  if (!strict) return null;
  const current = strict(tool);
  return current !== null && current === limits.strictTarget ? null : "strict";
}

/** The agent's decisions as saved, whether its Runs still hold or not: for each of its tools, action by action. */
export function storedPermissions(db: Db | Tx, agentId: string): Promise<Decision[]> {
  return db
    .select(DECISION)
    .from(agentToolDecisions)
    .innerJoin(tools, eq(tools.id, agentToolDecisions.toolId))
    .where(eq(agentToolDecisions.agentId, agentId))
    .orderBy(agentToolDecisions.toolId, agentToolDecisions.action);
}

/**
 * What the agent may do now with each of `toolRows`: the actions it runs unasked, those that are Off, and those that ask
 * because someone decided so, or let them run before; one in none of the three asks as nobody decided. An Off holds
 * however the agent comes by the tool; a Run, only for one that is its own. `limits`: those set on an action, and whether they
 * still hold. `revision`: as in `strictTargets`.
 */
export async function savedPermissions(
  db: Db | Tx,
  of: { workspaceId: string; agentId: string; toolRows: ToolRow[]; revision?: number },
): Promise<Map<string, { chosen: boolean; unasked: string[]; denied: string[]; asks: string[]; limits: Map<string, LimitsNow> }>> {
  const { workspaceId, agentId, toolRows, revision } = of;
  const stored = await storedPermissions(db, agentId);
  const held = await heldTools(
    db,
    agentId,
    toolRows.map((t) => t.id),
  );
  const strict = await strictTargets(db, workspaceId, agentId, toolRows, revision);
  return new Map(
    toolRows.map((tool) => {
      const rows = stored.filter((r) => r.toolId === tool.id);
      const names = (which: (row: Decision) => boolean) => rows.filter(which).map((r) => r.action);
      const runs = (row: Decision) => held.has(tool.id) && holds(strict, row, tool);
      return [
        tool.id,
        {
          chosen: held.get(tool.id)?.chosen ?? false,
          unasked: names(runs),
          denied: names((r) => r.decision === "off"),
          asks: names((r) => r.decision !== "off" && !runs(r)),
          limits: new Map(
            rows.flatMap((r) =>
              r.limits
                ? [[r.action, { runWhen: r.limits.runWhen, neverWhen: r.limits.neverWhen, ended: endedLimits(strict, r, tool, held.has(tool.id)) }] as const]
                : [],
            ),
          ),
        },
      ];
    }),
  );
}

/**
 * What each agent that chose the tool itself may run unasked now, by agent. Their decisions are read in one statement: a poll
 * needs all of them at the same moment. One that has the tool only with a skill isn't here, whatever it may run: no poll
 * reads for it.
 */
export async function unaskedByAgent(db: Db | Tx, workspaceId: string, tool: ToolRow): Promise<Map<string, string[]>> {
  const rows = await db
    .select({ agentId: agentTools.agentId, saved: agentToolDecisions, toolRevision: tools.permissionRevision })
    .from(agentTools)
    .innerJoin(tools, eq(tools.id, agentTools.toolId))
    .leftJoin(agentToolDecisions, and(eq(agentToolDecisions.agentId, agentTools.agentId), eq(agentToolDecisions.toolId, agentTools.toolId)))
    .where(eq(agentTools.toolId, tool.id));
  const unasked = new Map<string, string[]>();
  for (const agentId of new Set(rows.map((r) => r.agentId))) {
    const strict = await strictTargets(db, workspaceId, agentId, [tool]);
    unasked.set(
      agentId,
      rows.flatMap((r) => (r.agentId === agentId && r.saved && holds(strict, { ...r.saved, toolRevision: r.toolRevision }, tool) ? [r.saved.action] : [])),
    );
  }
  return unasked;
}

export const Permission = z.enum(["run", "ask", "off"]);
export type Permission = z.infer<typeof Permission>;
/** `seenAs`: what the action was shown as where it is changed (a page's), refused once it is not so any more. */
type Change = { agentId: string; toolId: string; action: string; permission: Permission; seenAs?: Permission };

/** A permission written: whether it wasn't so already. */
type Written = { changed: boolean };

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

/**
 * The tool, held with what gives it to the agent, for a write of what the agent may do with its action; null when the agent
 * hasn't the tool, or the tool doesn't list the action or has it turned off.
 */
async function heldForWrite(tx: Tx, workspaceId: string, to: Pick<Change, "agentId" | "toolId" | "action">): Promise<ToolRow | null> {
  // Its agent first (`lockAgents`), before its entries, packages and tools, as an agent's save and deletion take them.
  await lockAgents(tx, and(eq(agents.id, to.agentId), eq(agents.workspaceId, workspaceId)), "share");
  const [chosen] = await tx
    .select({ id: agentTools.toolId })
    .from(agentTools)
    .innerJoin(agents, eq(agents.id, agentTools.agentId))
    .where(and(eq(agentTools.agentId, to.agentId), eq(agentTools.toolId, to.toolId), eq(agents.workspaceId, workspaceId)))
    .for("update", { of: agentTools });
  // Locked too when only skills bring it: a setup save dropping the package, or a package save dropping the tool, waits.
  const brought = chosen
    ? []
    : await packagesRequiring(tx, workspaceId, to.agentId, to.toolId).for("update", { of: [agentSkills, skillPackages, skillPackageTools] });
  if (!chosen && !brought.length) return null;
  // Held: a listing that drops the action ends its Run after this, never before (`endUnlistedRuns`).
  const [tool] = await tx
    .select()
    .from(tools)
    .where(and(eq(tools.id, to.toolId), eq(tools.workspaceId, workspaceId), inArray(tools.kind, ["http", "runner"])))
    .for("share");
  return tool?.actions.some((a) => a.name === to.action) && !tool.disabled.includes(to.action) ? tool : null;
}

/**
 * Owner changes may turn an action that is Off on again; remembering a pending approval must not. The tool's other actions stay as
 * they are, and so do the action's limits.
 */
async function writePermission(db: Db | Tx, workspaceId: string, to: Change, remembering: boolean): Promise<Written | null> {
  return db.transaction(async (tx) => {
    const tool = await heldForWrite(tx, workspaceId, to);
    if (!tool) return null;
    const { agentId, toolId, action, permission: decision } = to;
    const [was] = await tx
      .select(DECISION)
      .from(agentToolDecisions)
      .innerJoin(tools, eq(tools.id, agentToolDecisions.toolId))
      .where(and(eq(agentToolDecisions.agentId, agentId), eq(agentToolDecisions.toolId, toolId), eq(agentToolDecisions.action, action)));
    if (remembering && was?.decision === "off") return null;
    const strict = await strictTargets(tx, workspaceId, agentId, [tool]);
    // As the agent's page shows it (`savedPermissions`), read with its locks held: a decision made since is never replaced unseen.
    const now = was?.decision === "off" ? "off" : was?.decision === "run" && holds(strict, was, tool) ? "run" : "ask";
    if (to.seenAs && to.seenAs !== now) throw new ORPCError("CONFLICT", message("pages.toolMoved"));
    await decide(tx, [{ agentId, toolId, action, ...(decision === "run" ? runOn(tool, strict) : { decision }) }]);
    // A Run that had stopped holding may still run in a conversation begun before: one that goes is a change, and so is one that holds again.
    return { changed: (was?.decision ?? "ask") !== decision || (decision === "run" && !holds(strict, was!, tool)) };
  });
}

/** A Run of the tool as it is now: what it is checked against at each use (`holds`). */
const runOn = (tool: Parameters<StrictTargets>[0], strict: StrictTargets | null) => ({
  decision: "run" as const,
  strictTarget: strict?.(tool) ?? null,
});

/** Saves decisions, over any already there; `undecided`: only where there is none. */
async function decide(tx: Tx, rows: (typeof agentToolDecisions.$inferInsert)[], { undecided = false } = {}) {
  if (!rows.length) return;
  const insert = tx.insert(agentToolDecisions).values(rows);
  if (undecided) await insert.onConflictDoNothing();
  else
    await insert.onConflictDoUpdate({
      target: [agentToolDecisions.agentId, agentToolDecisions.toolId, agentToolDecisions.action],
      set: { decision: sql`excluded.decision`, strictTarget: sql`excluded.strict_target` },
    });
}

/** Sets the permission; null when it may not be written. */
export function setPermission(db: Db | Tx, workspaceId: string, to: Change): Promise<Written | null> {
  return writePermission(db, workspaceId, to, false);
}

/**
 * Replaces the limits on an action of a tool reached by URL, whatever its permission: a person's act alone (`agents.setToolLimits`).
 * `schema`: what the person saw (`seenPrint`), refused once the tool or the action's input moved. Null when the agent hasn't that action.
 */
export function setLimits(
  db: Db | Tx,
  workspaceId: string,
  to: Pick<Change, "agentId" | "toolId" | "action"> & Limits & { schema: string },
): Promise<true | null> {
  return db.transaction(async (tx) => {
    const tool = await heldForWrite(tx, workspaceId, to);
    if (tool?.kind !== "http") return null;
    const { agentId, toolId, action, runWhen, neverWhen, schema: seen } = to;
    const { inputSchema } = tool.actions.find((a) => a.name === action)!;
    if (seenPrint(tool, inputSchema) !== seen) throw new ORPCError("CONFLICT", message("agent.limits.inputChanged"));
    if (!fitsInput([...runWhen, ...neverWhen], inputSchema)) throw new ORPCError("BAD_REQUEST", message("agent.limits.argument"));
    const strictTarget = (await strictTargets(tx, workspaceId, agentId, [tool]))?.(tool) ?? null;
    const limits = runWhen.length || neverWhen.length ? { runWhen, neverWhen, schema: schemaPrint(inputSchema), strictTarget } : null;
    await tx
      .insert(agentToolDecisions)
      .values({ agentId, toolId, action, decision: "ask", limits })
      .onConflictDoUpdate({ target: [agentToolDecisions.agentId, agentToolDecisions.toolId, agentToolDecisions.action], set: { limits } });
    return true;
  });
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
  | "refreshedAt"
>;

/**
 * An agent's save, once its skill packages are the ones it has now: the tools it chose become `chosen`. What it may do with one
 * it already had stays, but for a list in `permissions`: the Runs asked for, every other action of that tool then asking.
 * One added now starts with its defaults, where nobody decided yet. `targets`: the tools an approved proposal was frozen for.
 */
export async function saveChosenTools(
  tx: Tx,
  save: {
    workspaceId: string;
    agentId: string;
    chosen: SavedTool[];
    permissions: { toolId: string; unasked: string[] }[];
    targets?: { toolId: string; target: string; strictTarget?: string }[];
  },
): Promise<void> {
  const { workspaceId, agentId, chosen, permissions, targets } = save;
  const ids = chosen.map((t) => t.id);
  const mine = eq(agentTools.agentId, agentId);
  await tx.delete(agentTools).where(ids.length ? and(mine, notInArray(agentTools.toolId, ids)) : mine);
  const added = ids.length
    ? (
        await tx
          .insert(agentTools)
          .values(ids.map((toolId) => ({ agentId, toolId })))
          .onConflictDoNothing()
          .returning({ id: agentTools.toolId })
      ).map((t) => t.id)
    : [];
  // Once the new ones are in: a tool it had with a skill, and chose itself in the same save, was never lost.
  await endLostRuns(tx, eq(agentToolDecisions.agentId, agentId));
  if (!chosen.length) return;
  // Under strict permissions, Runs written now are bound to what the agent and its tools are now; the others keep what they were given for.
  const strict = await strictTargets(tx, workspaceId, agentId, chosen);
  // An approved proposal's list holds only for the tool it was frozen for.
  const frozen = targets ? await strictTargets(tx, workspaceId, agentId, chosen, FROZEN_REVISION) : null;
  const stored = await storedPermissions(tx, agentId);
  for (const tool of chosen) {
    const isNew = added.includes(tool.id);
    const decided = stored.filter((r) => r.toolId === tool.id);
    const off = decided.filter((r) => r.decision === "off").map((r) => r.action);
    const run = (action: string) => ({ agentId, toolId: tool.id, action, ...runOn(tool, strict) });
    const current = frozen?.(tool);
    const reviewed = !frozen || (current !== null && targets!.find((t) => t.toolId === tool.id)?.strictTarget === current);
    // Unverified: a tool it had keeps its Runs (asking under strict), one it gains asks for everything, never its fresh defaults.
    const given = permissions.find((p) => p.toolId === tool.id)?.unasked;
    // One its server no longer lists asks if it comes back, as `endUnlistedRuns` has it; a tool not listed yet takes the names it is given.
    const listed = (action: string) => !tool.refreshedAt || tool.disabled.includes(action) || tool.actions.some((a) => a.name === action);
    const unverified = isNew ? [] : undefined;
    const requested = reviewed || !given ? given?.filter(listed) : unverified;
    if (!requested) {
      // Only here are the catalog's choice and the server's read-only hints read: later, they change nothing by themselves.
      if (isNew) await decide(tx, defaultUnasked(tool).map(run), { undecided: true });
      continue;
    }
    if (requested.some((action) => tool.disabled.includes(action))) throw new ORPCError("BAD_REQUEST", message("agent.actionDisabled"));
    // What a list names never gets past an Off: refused for a tool the agent had, left Off for one it gains.
    if (!isNew && requested.some((action) => off.includes(action))) throw new ORPCError("CONFLICT", message("agent.actionDenied"));
    // An action turned off for everyone isn't in the list, and its Run waits.
    const asks = [...tool.actions.map((a) => a.name), ...decided.filter((r) => r.decision === "run").map((r) => r.action)].filter(
      (action) => ![...requested, ...off, ...tool.disabled].includes(action),
    );
    await decide(tx, [
      ...[...new Set(requested)].filter((action) => !off.includes(action)).map(run),
      ...[...new Set(asks)].map((action) => ({ agentId, toolId: tool.id, action, decision: "ask" as const })),
    ]);
  }
}

/** What a copy takes of an agent's tools, as one hash: which it has, and what each action may do. */
export function toolsPrint(chosen: { toolId: string }[], decided: (typeof agentToolDecisions.$inferSelect)[]): string {
  const key = (r: { toolId: string; action: string }) => `${r.toolId}\0${r.action}`;
  const rows = decided
    .toSorted((a, b) => key(a).localeCompare(key(b)))
    .map(({ toolId, action, decision, strictTarget, limits }) => [toolId, action, decision, strictTarget, limits]);
  return canonicalHash({ chosen: chosen.map((r) => r.toolId).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), decided: rows });
}

/**
 * Agent `id`'s tools now, as a copy would take them, read once: their `toolsPrint`, and each action that may run without asking,
 * always or when its arguments match a rule (`conditional`). The approver reads the one, the approval binds the other.
 */
export async function toolsNow(
  db: Db,
  id: string,
): Promise<{
  digest: string;
  toolIds: string[];
  /** What runs unasked: always, or `conditional`ly, when every `runWhen` rule holds and no `neverWhen` one does (a Run reads only `neverWhen`). */
  unasked: { toolId: string; action: string; conditional: boolean; runWhen: LimitRule[]; neverWhen: LimitRule[] }[];
}> {
  const [chosen, decided] = await db.transaction(async (tx) => [
    await tx.select({ toolId: agentTools.toolId }).from(agentTools).where(eq(agentTools.agentId, id)),
    await tx.select().from(agentToolDecisions).where(eq(agentToolDecisions.agentId, id)),
  ]);
  const unasked = decided.flatMap((d) => {
    const live = !!d.limits && !("ended" in d.limits && d.limits.ended);
    // A Run is judged by its "never when" rules alone (`judge`), an Ask runs unasked only when its "run when" ones hold.
    const runWhen = live && d.decision !== "run" ? (d.limits!.runWhen ?? []) : [];
    const neverWhen = live ? (d.limits!.neverWhen ?? []) : [];
    const conditional = d.decision === "run" ? neverWhen.length > 0 : runWhen.length > 0;
    const rules = conditional ? { runWhen, neverWhen } : { runWhen: [], neverWhen: [] };
    return d.decision === "run" || conditional ? [{ toolId: d.toolId, action: d.action, conditional, ...rules }] : [];
  });
  return { digest: toolsPrint(chosen, decided), toolIds: chosen.map((c) => c.toolId), unasked };
}

/**
 * The tools agent `from` chose and every decision about one, as they are, become agent `to`'s, just made with its skills and revision: what asks, runs
 * or is Off does so there, a Run that no longer holds included, and no default is read. Each tool is held: one that goes meanwhile isn't copied.
 * Returns them as one print (`toolsPrint`).
 */
export async function copyTools(tx: Tx, from: string, to: string): Promise<string> {
  const readChosen = () => tx.select({ toolId: agentTools.toolId }).from(agentTools).where(eq(agentTools.agentId, from));
  const readDecided = () => tx.select().from(agentToolDecisions).where(eq(agentToolDecisions.agentId, from));
  const named = inArray(tools.id, [...new Set([...(await readChosen()), ...(await readDecided())].map((r) => r.toolId))]);
  const held = new Set((await tx.select({ id: tools.id }).from(tools).where(named).orderBy(tools.id).for("share")).map((t) => t.id));
  // Read once the tools are held, shared so a retarget (`no key update`) waits for the copy's commit or it for the retarget's: a listing
  // or retarget that ended a Run meanwhile (`storeListing`) has committed, and its Ask is what is copied.
  const chosen = await readChosen();
  const decided = await readDecided();
  const theirs = <R extends { toolId: string }>(rows: R[]) => rows.filter((r) => held.has(r.toolId)).map((r) => ({ ...r, agentId: to }));
  if (theirs(chosen).length) await tx.insert(agentTools).values(theirs(chosen));
  await decide(tx, theirs(decided));
  return toolsPrint(chosen, decided);
}

/**
 * Ends the Runs `of` picks, those of them `ended` still says once this holds them all: each becomes an Ask, so that what it was
 * given for, back again, asks, and no default makes it run. Two changes that each take one of the ways an agent has a tool wait
 * for each other here, in the rows' own order: the second sees neither is left. The limits on the picked actions end with them,
 * whatever the action is set to: they were given for the same thing.
 */
async function endRuns(tx: Tx, of: SQL, ended?: SQL) {
  const { agentId, toolId, action, decision, limits } = agentToolDecisions;
  const runs = and(of, or(eq(decision, "run"), and(isNotNull(limits), sql`not ${limits} ? 'ended'`)));
  await tx.select({ action }).from(agentToolDecisions).where(runs).orderBy(agentId, toolId, action).for("update");
  const rows = await tx
    .update(agentToolDecisions)
    .set({
      decision: sql`case when ${decision} = 'run' then 'ask' else ${decision} end`,
      strictTarget: null,
      limits: sql`case when ${limits} ? 'ended' then ${limits} else ${limits} || '{"ended":"tool"}' end`,
    })
    .where(and(runs, ended))
    .returning({ agentId, toolId });
  return [...new Map(rows.map((r) => [`${r.agentId} ${r.toolId}`, r])).values()];
}

/**
 * Ends the Runs of each agent `of` picks on a tool it has in no way any more, neither chosen nor with one of its skills, and
 * returns whose and of what. Called by whatever takes one, after it did.
 */
export function endLostRuns(tx: Tx, of: SQL) {
  const { agentId, toolId } = agentToolDecisions;
  const chosen = tx
    .select({ id: agentTools.toolId })
    .from(agentTools)
    .where(and(eq(agentTools.agentId, agentId), eq(agentTools.toolId, toolId)));
  const brought = tx
    .select({ id: agentSkills.packageId })
    .from(agentSkills)
    .innerJoin(skillPackageTools, eq(skillPackageTools.packageId, agentSkills.packageId))
    .where(and(eq(agentSkills.agentId, agentId), eq(skillPackageTools.toolId, toolId)));
  return endRuns(tx, of, and(notExists(chosen), notExists(brought)));
}

/** `endLostRuns` for the agents that have the skill package, once it stopped requiring some tools. */
export const endRunsLostWith = (tx: Tx, packageId: string) =>
  endLostRuns(tx, inArray(agentToolDecisions.agentId, tx.select({ id: agentSkills.agentId }).from(agentSkills).where(eq(agentSkills.packageId, packageId))));

/** `endLostRuns` for these agents, once a tool was taken from them outside their own save. */
export const endRunsLostOf = (tx: Tx, agentIds: string[]) => endLostRuns(tx, inArray(agentToolDecisions.agentId, agentIds));

/** `endLostRuns` for every agent of the workspace, once a plugin's skills or tools went. */
export const endRunsLostIn = (tx: Tx, workspaceId: string) =>
  endLostRuns(tx, inArray(agentToolDecisions.agentId, tx.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId))));

/** The tool now stands for another server: its Runs were given for the one before, so every action asks again, whatever it is called there. */
export async function askAgain(db: Db | Tx, toolId: string) {
  await db.transaction((tx) => endRuns(tx, eq(agentToolDecisions.toolId, toolId)));
}

/**
 * The tool's server listed its actions again: the Runs of those it no longer lists end, and the agents they were of are returned, with why.
 * One turned off for everyone isn't concerned: its Run waits. The limits on an action whose input changed end too. In the
 * listing's own transaction, which holds the tool.
 */
export async function endUnlistedRuns(
  tx: Tx,
  tool: Pick<ToolRow, "id" | "actions" | "disabled">,
): Promise<{ agentId: string; reason: "unlisted" | "input-changed" }[]> {
  const kept = [...tool.actions.map((a) => a.name), ...tool.disabled];
  const of = and(eq(agentToolDecisions.toolId, tool.id), kept.length ? notInArray(agentToolDecisions.action, kept) : undefined)!;
  const unlisted = (await endRuns(tx, of)).map((r) => ({ agentId: r.agentId, reason: "unlisted" as const }));
  const { agentId, toolId, action, limits } = agentToolDecisions;
  const limited = await tx
    .select({ agentId, action, limits })
    .from(agentToolDecisions)
    .where(and(eq(toolId, tool.id), isNotNull(limits), sql`not ${limits} ? 'ended'`))
    .orderBy(agentId, toolId, action)
    .for("update");
  const changed = limited.filter((r) => tool.actions.some((a) => a.name === r.action && schemaPrint(a.inputSchema) !== r.limits!.schema));
  for (const r of changed)
    await tx
      .update(agentToolDecisions)
      .set({ limits: { ...r.limits!, ended: "input" } })
      .where(and(eq(agentId, r.agentId), eq(toolId, tool.id), eq(action, r.action)));
  return [...unlisted, ...[...new Set(changed.map((r) => r.agentId))].map((agentId) => ({ agentId, reason: "input-changed" as const }))];
}
