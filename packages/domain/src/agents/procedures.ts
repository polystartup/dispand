import { accessible, type Caller as CheckCaller } from "../access/check.ts";
import { ORPCError } from "@orpc/server";
import { canonicalHash } from "../platform/approvals.ts";
import { MAX_CLI_RULE_LENGTH, McpAction } from "@dispand/runner-protocol";
import { and, asc, eq, exists, inArray, isNull, not, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { ModelRule } from "../models/match.ts";
import { boundTools, missingOn, previewRule as preview } from "../models/resolve.ts";
import { refuseChange, refuseNaming, triggerTables } from "../data/managers-only.ts";
import { markedTables, namedTables } from "../data/table-access.ts";
import type { Db } from "../db/client.ts";
import {
  AGENT_ACCESS,
  agentNativePlugins,
  agents as agentsTable,
  agentSkills,
  agentTables,
  agentTools,
  harnesses,
  plugins,
  runners,
  skillPackages,
  skillPackageTools,
  skills as skillsTable,
  tables as tablesTable,
  tools as toolsTable,
  triggers as triggersTable,
  user,
} from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { MEMORY_TARGETS } from "../memory/model.ts";
import { BUNDLES, MAX_AGENT_TABLES, type TableScope } from "../platform/bundles.ts";
import { type AgentRow, agentsWithTables } from "../platform/rights.ts";
import { widensWhenAbsent } from "../platform/strict-input.ts";
import { EFFORTS, type Effort } from "../harnesses/model.ts";
import { ModelName } from "../harnesses/procedures.ts";
import { newId } from "../ids.ts";
import { type Admitted, holds, type InitialContext, memberProcedure, notJob, permittedTo } from "../rpc/context.ts";
import { closedSkills, savedSkills } from "../skills/access.ts";
import { DailyRange, unknownZone } from "../audit/daily.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { readableRun } from "../workspace/access.ts";
import { actionCounts } from "./action-counts.ts";
import { type AgentChanges, beforeRemoval, recordAgentUpdated, ruleChange } from "./audit.ts";
import { lockAgents, lockTables, lockTriggers } from "../engine/step-rows.ts";
import { MAX_SESSION_NATIVE_PLUGINS } from "../engine/tooling.ts";
import { enabledActions } from "../tools/catalog.ts";
import { StorableText } from "../workflows/model.ts";
import { agentInUse } from "../workflows/procedures.ts";
import { assistantGuard, ensureAssistant, findAssistant } from "./builtin.ts";
import { ensureChat } from "./chat-trigger.ts";
import { consultsOf, MAX_CONSULTS, pairProblem, ROUTING_MODES, setConsults, type ConsultEntry } from "./consults.ts";
import { escalationsOf, MAX_ESCALATIONS, members, setEscalations } from "./escalations.ts";
import { lockConsults } from "../engine/consults.ts";
import { leftOut } from "../engine/tooling.ts";
import { requiredToolIds, skillsAndTools } from "./skills-and-tools.ts";
import { limitArguments, LimitRules } from "./limits.ts";
import { Permission, saveChosenTools, savedPermissions, seenPrint, setLimits, setPermission, storedPermissions, toolPermissionTarget } from "./tool-ask.ts";
import { effectiveTools } from "./tools.ts";
import { holdPlugin, recordCreated } from "../plugins/created.ts";
import { agentRecord } from "./record.ts";
import { sameValue } from "../plugins/overrides.ts";
import { forgetConflicts } from "../plugins/conflicts.ts";
import { agentValues } from "../plugins/update.ts";
import { personOfCall } from "../runners/grants.ts";
import { closeTheirs, holdsPrivate, privateAmong } from "../triggers/private-use.ts";
import { managing, recordTrigger } from "../triggers/procedures.ts";
import { openAgent, privateAgents, triggerReader } from "../triggers/access.ts";
import { hasRole } from "../workspace/authorize.ts";
import { AGENTS, recordingReads } from "../workspace/private-reads.ts";
import { openingOf } from "./access.ts";
import type { Caller as Reader } from "../access/check.ts";
import { openAccount } from "../tools/access.ts";
import { RESTRICTED_ITEM } from "../audit/list.ts";
import { copyAgent } from "./copy.ts";
import { unlinkAgent, withAdditional } from "./template.ts";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const ids = (max: number) =>
  z
    .array(z.string().max(64))
    .max(max)
    .default([])
    .transform((ids) => [...new Set(ids)]);
/** The most tools an agent has of its own: as many as one plugin's servers, which its install gives to its agents. */
const MAX_TOOLS = 100;

/** The agents it may consult, each at most once (the last one given wins). */
const Consults = z
  .array(z.object({ agentId: z.string().max(64) }))
  .max(MAX_CONSULTS)
  .transform((entries) => [...new Map(entries.map((e) => [e.agentId, e])).values()]);

/** The people it may ask, each at most once. */
const Escalations = z
  .array(z.object({ userId: z.string().max(64) }))
  .max(MAX_ESCALATIONS)
  .transform((entries) => [...new Set(entries.map((e) => e.userId))].map((userId) => ({ userId })));

/** An agent's fields as `agents.create` takes them; a plugin's agent definitions take some of them as they are. */
export const AgentFields = z.object({
  name: StorableText(100).trim().min(1),
  /** What it is for and when to consult it; left out of an update, it stays as it is. */
  description: StorableText(2000).optional(),
  harnessId: z.string(),
  systemPrompt: StorableText(100_000),
  /** Sent after its instructions under their own heading; an agent made from a template keeps them through its plugin's updates. Together within 100,000 characters. */
  extraInstructions: StorableText(100_000).optional(),
  /** Overrides the harness's model; absent, the harness's (or the CLI's default) is used. Null clears it; omission keeps it on edits to the same harness. */
  model: ModelName.nullish(),
  /** Null inherits the harness effort. Omission preserves this on edits to the same harness. */
  effort: z.enum(EFFORTS).nullish(),
  /** "Match tags": each Job's connection is matched at its start (`models/resolve.ts`); null: Fixed. Left out of an update, it stays. */
  modelRule: ModelRule.nullish(),
  /** The agent's skill packages; each brings the tools it requires, locked. */
  skillPackageIds: ids(50),
  /** Tools chosen for the agent itself, besides the ones its packages require. */
  toolIds: ids(MAX_TOOLS),
  /** Exact actions that run without asking; omitted tools keep their permission or start with their defaults. */
  toolPermissions: widensWhenAbsent(
    z
      .array(
        z.object({
          toolId: z.string().max(64),
          unasked: z
            .array(McpAction.shape.name.min(1))
            .max(2000)
            .transform((names) => [...new Set(names)]),
        }),
      )
      .max(MAX_TOOLS)
      .optional(),
  ),
  /** What its Jobs may do through Dispand's own tools; left out of an update, they stay as they are. */
  bundles: z
    .array(z.enum(BUNDLES))
    .max(BUNDLES.length)
    .transform((b) => [...new Set(b)])
    .optional(),
  /** Where its Jobs may write memory; left out of an update, they stay as they are. Setting it is a grant. */
  selfLearning: z
    .array(z.enum(MEMORY_TARGETS))
    .max(MEMORY_TARGETS.length)
    .transform((t) => [...new Set(t)])
    .optional(),
  /** The tables its Jobs may work on: all, or these. */
  dataTables: widensWhenAbsent(z.union([z.literal("all"), z.array(z.string().max(64)).max(MAX_AGENT_TABLES)]).optional()),
  /** Which agents its Jobs may consult (`consultRights`): new agents start disabled; left out of an update, it stays as it is. */
  consultMode: z.enum(ROUTING_MODES).optional(),
  /** The agents it picked, read in whitelist mode and kept in the others; left out of an update, they stay as they are. */
  consults: Consults.optional(),
  /** Which people its Jobs may ask outside a chat (`escalationRights`): new agents start disabled; left out of an update, it stays as it is. */
  escalateMode: z.enum(ROUTING_MODES).optional(),
  /** The members it picked, read in whitelist mode and kept in the others; left out of an update, they stay as they are. */
  escalations: Escalations.optional(),
  /** Its `ask` tool says to ask an agent before a person; left out of an update, it stays as it is. */
  preferAgents: z.boolean().optional(),
});

/**
 * The list with only the owner's own tables of the agent's workspace, in the order given: an id
 * that names none (a table deleted since, someone else's, another workspace's) is left out, never
 * granted and never an error, so an agent whose list outlived a table can still be saved. In a
 * save, the tables it keeps are key-shared by id (`lockTables`) before the agent's row: a table's
 * deletion waits for the save, or the save for it, and then doesn't find the table.
 */
export async function ownTables(db: Db | Tx, workspaceId: string, scope: TableScope | undefined): Promise<TableScope | undefined> {
  if (!Array.isArray(scope) || scope.length === 0) return scope;
  const found = await lockTables(db, and(inArray(tablesTable.id, scope), eq(tablesTable.workspaceId, workspaceId)), "key share");
  return [...new Set(scope)].filter((id) => found.some((t) => t.id === id));
}

/**
 * The agent's rows of `agent_tables` become `scope`'s (none for "all"): those it drops go, the others stay or come. `fromTemplate`, its
 * template's write: which of them its template gives, by id with the template's name for each, or as ids it found by their name now;
 * left out, each stays as marked and one that comes is its owner's.
 */
async function setTables(tx: Tx, agentId: string, scope: TableScope, fromTemplate?: unknown) {
  const wanted = [...new Set(namedTables(scope))];
  await tx.delete(agentTables).where(and(eq(agentTables.agentId, agentId), ...(wanted.length ? [notInArray(agentTables.tableId, wanted)] : [])));
  if (wanted.length)
    await tx
      .insert(agentTables)
      .values(wanted.map((tableId) => ({ agentId, tableId })))
      .onConflictDoNothing();
  if (!fromTemplate || typeof fromTemplate !== "object") return;
  const ids = fromTemplate as string[];
  const names: Record<string, string> = !Array.isArray(fromTemplate)
    ? (fromTemplate as Record<string, string>)
    : Object.fromEntries(
        ids.length
          ? (
              await tx
                .select({ id: tablesTable.id, name: sql<string>`coalesce(${tablesTable.pluginComponent}, ${tablesTable.name})` })
                .from(tablesTable)
                .where(inArray(tablesTable.id, ids))
            ).map((t) => [t.id, t.name])
          : [],
      );
  await tx.update(agentTables).set({ templateName: null }).where(eq(agentTables.agentId, agentId));
  for (const [tableId, templateName] of Object.entries(names))
    await tx
      .update(agentTables)
      .set({ templateName })
      .where(and(eq(agentTables.agentId, agentId), eq(agentTables.tableId, tableId)));
}

function toAgent(row: AgentRow) {
  const {
    id,
    ownerId,
    access,
    name,
    description,
    harnessId,
    systemPrompt,
    model,
    effort,
    modelRule,
    bundles,
    dataTables,
    selfLearning,
    consultMode,
    escalateMode,
    preferAgents,
    canWait,
    pushDefaultBranch,
    keepsOwnSettings,
    builtIn,
    extraInstructions,
    pluginComponent,
  } = row;
  return {
    id,
    ownerId,
    access,
    name,
    description,
    harnessId,
    systemPrompt,
    ...(model === null ? {} : { model }),
    ...(effort === null ? {} : { effort }),
    modelRule,
    bundles,
    dataTables,
    selfLearning,
    consultMode,
    escalateMode,
    preferAgents,
    canWait,
    pushDefaultBranch,
    keepsOwnSettings,
    ...(builtIn === null ? {} : { builtIn }),
    extraInstructions,
    // The template it follows, by its definition name, while its plugin is set.
    template: pluginComponent,
  };
}

/** The agents, read with their tables (`agentsWithTables`), and the plugin each came from (`null` for the owner's own). */
async function withPlugins(db: Db, rows: AgentRow[]) {
  const ids = [...new Set(rows.flatMap((r) => (r.pluginId ? [r.pluginId] : [])))];
  const found = ids.length ? await db.select({ id: plugins.id, name: plugins.name }).from(plugins).where(inArray(plugins.id, ids)) : [];
  return rows.map((r) => ({ ...toAgent(r), plugin: found.find((p) => p.id === r.pluginId) ?? null }));
}

/** What an agent's instructions and additional instructions hold together, as one agent's instructions may. */
const MAX_INSTRUCTIONS = 100_000;
/** Whether instructions and additional instructions fit in one agent's as a session is told them (`withAdditional`), heading included. */
export const tooLong = (systemPrompt: string, extra: string) => withAdditional(systemPrompt, extra).length > MAX_INSTRUCTIONS;

/**
 * Refuses a person's change of what an agent's plugin locks while it follows the template: its instructions, and the plugin's skills
 * its template names. Its other settings are its owner's, giving it less than the template asks for included, and a skill of the
 * plugin its owner gave it on top.
 */
async function refuseLocked(
  tx: Tx,
  held: { id: string; pluginId: string | null; pluginComponent: string | null; systemPrompt: string },
  systemPrompt: string,
  packageIds: string[],
) {
  const [plugin] = await tx.select({ name: plugins.name, definitions: plugins.definitions }).from(plugins).where(eq(plugins.id, held.pluginId!));
  // As the version its agents have: an update not yet taken by them all (`pending`) leaves them on the one before (`baseline`).
  const component = held.pluginComponent?.toLowerCase();
  const named =
    (component === undefined
      ? undefined
      : Object.hasOwn(plugin?.definitions.pending ?? {}, component)
        ? plugin!.definitions.pending![component]
        : plugin?.definitions.agents.find((d) => d.name.toLowerCase() === component)
    )?.skills ?? [];
  const theirs = named.length
    ? await tx
        .selectDistinct({ id: agentSkills.packageId })
        .from(agentSkills)
        .innerJoin(skillPackages, eq(skillPackages.id, agentSkills.packageId))
        .innerJoin(skillsTable, eq(skillsTable.packageId, skillPackages.id))
        .where(and(eq(agentSkills.agentId, held.id), eq(skillPackages.pluginId, held.pluginId!), inArray(skillsTable.name, named)))
    : [];
  if (systemPrompt === held.systemPrompt && theirs.every((p) => packageIds.includes(p.id))) return;
  throw new ORPCError("FORBIDDEN", message("agent.template.locked", { plugin: plugin?.name ?? "" }));
}

/** Refuses a change Stem can't take (`assistantGuard`), with its reason. */
async function guard(db: Db, workspaceId: string, agentId: string, change: Parameters<typeof assistantGuard>[3]) {
  const refused = await assistantGuard(db, workspaceId, agentId, change);
  if (refused) throw new ORPCError("FORBIDDEN", message(refused.key, refused.values));
}

/**
 * The harness, with the runner it runs on (none for a cloud harness), while `viewer` may have work run on it (`accessible`);
 * `shared`: only one that serves everyone's work, a Private one being its owner's alone (`runners/serves.ts`).
 */
async function requireHarness(
  db: Db,
  workspaceId: string,
  harnessId: string,
  viewer: CheckCaller,
  { effort, shared = false }: { effort?: Effort | null; shared?: boolean } = {},
) {
  const [row] = await db
    .select({ kind: harnesses.kind, runnerId: harnesses.runnerId })
    .from(harnesses)
    .where(
      and(
        eq(harnesses.id, harnessId),
        eq(harnesses.workspaceId, workspaceId),
        accessible("harness", viewer, "view"),
        // A CLI harness, only on a runner the viewer may have work run on.
        or(
          isNull(harnesses.runnerId),
          exists(
            db
              .select({ one: sql`1` })
              .from(runners)
              .where(and(eq(runners.id, harnesses.runnerId), accessible("runner", viewer, "view"))),
          ),
        ),
        shared
          ? and(
              eq(harnesses.access, "workspace"),
              or(
                isNull(harnesses.runnerId),
                exists(
                  db
                    .select({ one: sql`1` })
                    .from(runners)
                    .where(and(eq(runners.id, harnesses.runnerId), eq(runners.access, "workspace"))),
                ),
              ),
            )
          : undefined,
      ),
    );
  if (!row) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
  if (effort && row.kind === "openai-compatible") throw new ORPCError("BAD_REQUEST", message("agent.effortUnavailable"));
  return row;
}

type Caller = Pick<InitialContext, "db" | "job" | "approvedBy"> & Pick<Admitted, "access" | "actorId">;

/**
 * Refuses a rule that names a harness of the workspace `viewer` may not have work run on: a Private one is its owner's to name.
 * One since deleted stays named, as a rename keeps the tag.
 */
async function requireRuleHarnesses(db: Db, workspaceId: string, rule: ModelRule | null | undefined, viewer: CheckCaller, shared = false) {
  if (!rule?.harness.length) return;
  // `shared` (Stem): only ones that serve everyone's work, on a runner that does.
  const open = shared
    ? sql`(${harnesses.access} = 'workspace' and (${harnesses.runnerId} is null or exists (select 1 from ${runners} where ${runners.id} = ${harnesses.runnerId} and ${runners.access} = 'workspace')))`
    : and(
        accessible("harness", viewer, "view"),
        or(
          isNull(harnesses.runnerId),
          exists(
            db
              .select({ one: sql`1` })
              .from(runners)
              .where(and(eq(runners.id, harnesses.runnerId), accessible("runner", viewer, "view"))),
          ),
        ),
      );
  const [closed] = await db
    .select({ id: harnesses.id })
    .from(harnesses)
    .where(and(inArray(harnesses.id, rule.harness), eq(harnesses.workspaceId, workspaceId), sql`(${open}) is not true`))
    .limit(1);
  if (closed) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
}

/** Who asks, as the shared access check reads them. */
const checkCaller = (context: Caller): CheckCaller => ({ db: context.db, ownerId: context.actorId, job: context.job, approvedBy: context.approvedBy });

/** The workspace's agent `id`, if the caller may open it (`openAgent`), as a condition on its row. */
const seen = (context: Caller, id: string, db: Db | Tx = context.db) =>
  and(eq(agentsTable.id, id), eq(agentsTable.workspaceId, context.access.workspaceId), openAgent({ ...triggerReader(context), db }));

/** The agent, open to the caller, or one who oversees private items may delete (`toDelete`). */
async function find(context: Caller, id: string, toDelete = false) {
  const ofWorkspace = and(eq(agentsTable.id, id), eq(agentsTable.workspaceId, context.access.workspaceId));
  const [row] = await agentsWithTables(context.db).where(toDelete && (await managing(context, "oversee")) ? ofWorkspace : seen(context, id));
  if (!row) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
  return row;
}

/** What `rows` say, `value`, given to the caller; for a Job, that its conversation read its person's private agents is kept with it (`recordingReads`). */
const told = <T>(context: Caller, rows: Pick<AgentRow, "access">[], value: T): Promise<T> =>
  recordingReads(context, () => Promise.resolve({ value, from: rows.some((r) => r.access === "private") ? [AGENTS] : [] }));

/**
 * Replaces the agent's skill packages and explicit tools. Each id must be its workspace's; the rows
 * are locked (shared) so a package or tool can't be deleted while it is being attached. Every
 * runner tool it gets, a skill's required ones included, must run on the harness's runner.
 */
async function attach(
  tx: Tx,
  {
    workspaceId,
    agentId,
    packageIds,
    toolIds,
    harnessRunnerId,
    permissions = [],
    targets,
    reader,
  }: {
    /** Who saves: a tool newly named must be one whose shared account they can use (`openAccount`); one it has already stays. */
    reader: Reader;
    workspaceId: string;
    agentId: string;
    packageIds: string[];
    toolIds: string[];
    /** Undefined: its Jobs' connection is matched, and a runner's tools only narrow what matches. */
    harnessRunnerId: string | null | undefined;
    permissions?: { toolId: string; unasked: string[] }[];
    targets?: { toolId: string; target: string; strictTarget?: string }[];
  },
) {
  if (permissions.some((p) => !toolIds.includes(p.toolId))) throw new ORPCError("BAD_REQUEST", message("agent.permissionTool"));
  if (new Set(permissions.map((p) => p.toolId)).size !== permissions.length) throw new ORPCError("BAD_REQUEST", message("agent.permissionOnce"));
  const listed = and(inArray(skillPackages.id, packageIds), eq(skillPackages.workspaceId, workspaceId));
  const shared = packageIds.length ? await tx.select({ id: skillPackages.id }).from(skillPackages).where(listed).for("share") : [];
  // Their required tools read once they are held: a package save this waited for is seen whole.
  const pkgs = shared.length ? await tx.select({ id: skillPackages.id, name: skillPackages.name, requiredToolIds }).from(skillPackages).where(listed) : [];
  if (pkgs.length !== packageIds.length) throw new ORPCError("NOT_FOUND", message("agent.skillNotFound"));
  const found = toolIds.length
    ? await tx
        .select({
          id: toolsTable.id,
          actions: toolsTable.actions,
          catalogId: toolsTable.catalogId,
          kind: toolsTable.kind,
          url: toolsTable.url,
          urlSealed: toolsTable.urlSealed,
          transport: toolsTable.transport,
          runnerId: toolsTable.runnerId,
          runnerTool: toolsTable.runnerTool,
          permissionRevision: toolsTable.permissionRevision,
          disabled: toolsTable.disabled,
          pluginId: toolsTable.pluginId,
          actionsError: toolsTable.actionsError,
          refreshedAt: toolsTable.refreshedAt,
          open: sql<boolean>`${openAccount(reader)}`,
          had: sql<boolean>`exists (select 1 from ${agentTools} where ${agentTools.agentId} = ${agentId} and ${agentTools.toolId} = ${toolsTable.id})`,
        })
        .from(toolsTable)
        .where(and(inArray(toolsTable.id, toolIds), eq(toolsTable.workspaceId, workspaceId)))
        .for("share")
    : [];
  // One they can't use reads as missing; one it has stays, its decisions as they are: a save names none of them.
  if (found.length !== toolIds.length || found.some((t) => !t.open && (!t.had || permissions.some((p) => p.toolId === t.id))))
    throw new ORPCError("NOT_FOUND", message("agent.toolNotFound"));
  if (targets && found.some((tool) => targets.find((t) => t.toolId === tool.id)?.target !== toolPermissionTarget(tool)))
    throw new ORPCError("CONFLICT", message("agent.toolChanged"));
  const effective = effectiveTools(toolIds, pkgs).map((t) => t.toolId);
  // A skill's required tool counts as named: newly the agent's, it takes its use too; one the agent had, by itself or a skill, stays.
  const brought = effective.filter((id) => !toolIds.includes(id));
  const closed = brought.length
    ? await tx
        .select({ id: toolsTable.id })
        .from(toolsTable)
        .where(
          and(
            inArray(toolsTable.id, brought),
            not(openAccount(reader)),
            sql`not exists (select 1 from ${agentTools} where ${agentTools.agentId} = ${agentId} and ${agentTools.toolId} = ${toolsTable.id})`,
            sql`not exists (select 1 from ${agentSkills} join ${skillPackageTools} on ${skillPackageTools.packageId} = ${agentSkills.packageId}
              where ${agentSkills.agentId} = ${agentId} and ${skillPackageTools.toolId} = ${toolsTable.id})`,
          ),
        )
    : [];
  if (closed.length) throw new ORPCError("NOT_FOUND", message("agent.toolNotFound"));
  const runnerTools = (await boundTools(tx, workspaceId, effective)).sort((a, b) => a.name.localeCompare(b.name));
  // Matched, a Job runs on a runner with a copy of each of its runner tools (`missingOn`): at least one runner must have them all.
  const runnersOf = [...new Set(runnerTools.map((t) => t.runnerId))];
  const everywhere = runnersOf.some((r) => missingOn(runnerTools, r).length === 0);
  if (harnessRunnerId === undefined && runnerTools.length && !everywhere)
    throw new ORPCError("BAD_REQUEST", message("agent.runnerToolsApart", { tool: missingOn(runnerTools, runnersOf[0]!)[0]! }));
  for (const tool of harnessRunnerId === undefined ? [] : runnerTools) {
    if (harnessRunnerId === null) throw new ORPCError("BAD_REQUEST", message("agent.runnerNeedsCli", { tool: tool.name }));
    if (tool.runnerId !== harnessRunnerId) throw new ORPCError("BAD_REQUEST", message("agent.runnerElsewhere", { tool: tool.name }));
  }
  await tx.delete(agentSkills).where(eq(agentSkills.agentId, agentId));
  if (packageIds.length) await tx.insert(agentSkills).values(packageIds.map((packageId) => ({ agentId, packageId })));
  const chosen = toolIds.map((id) => found.find((t) => t.id === id)!);
  await saveChosenTools(tx, { workspaceId, agentId, chosen, permissions, targets });
}

/**
 * What a CLI session of the agent will leave out, past the limits of `tooling.ts`, for the page to
 * warn about; nothing for a cloud harness, or when everything fits.
 */
async function sessionLeftOut(db: Db | Tx, agentId: string, harnessRunnerId: string | null, viewerId?: string) {
  if (harnessRunnerId === null) return {};
  const { skills, tools } = await skillsAndTools(db, agentId);
  // Only the harness's runner's tools reach its sessions (`runnerServers`): one retargeted since doesn't count.
  const ids = tools.filter((t) => t.kind === "runner").map((t) => t.toolId);
  const here = new Set(
    ids.length
      ? (
          await db
            .select({ id: toolsTable.id })
            .from(toolsTable)
            .where(and(inArray(toolsTable.id, ids), eq(toolsTable.runnerId, harnessRunnerId)))
        ).map((t) => t.id)
      : [],
  );
  const out = leftOut(
    skills,
    tools.filter((t) => here.has(t.toolId)),
  );
  // A skill the viewer can't open is named to them only as a restricted item.
  const closed =
    viewerId === undefined
      ? []
      : await closedSkills(
          db,
          viewerId,
          skills.map((s) => s.packageId),
        );
  const closedNames = new Set(skills.filter((s) => closed.includes(s.packageId)).map((s) => s.name));
  out.skills.names = out.skills.names.map((name) => (closedNames.has(name) ? RESTRICTED_ITEM : name));
  return out.skills.names.length || out.runnerTools.names.length ? { leftOut: out } : {};
}

/** Makes these the agents it may consult, refused with the reason a new entry can't be made. */
async function consults(tx: Tx, workspaceId: string, agentId: string, entries: ConsultEntry[] | undefined) {
  if (entries === undefined) return;
  const problem = await setConsults(tx, workspaceId, agentId, entries);
  if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
}

/** Makes these the people it may ask, refused when a new one isn't a member. */
async function escalations(tx: Tx, workspaceId: string, agentId: string, entries: { userId: string }[] | undefined) {
  if (entries === undefined) return;
  const problem = await setEscalations(
    tx,
    workspaceId,
    agentId,
    entries.map((e) => e.userId),
  );
  if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
}

/**
 * The agent with its skill packages, the tools it gets (explicit ones, and the ones its packages
 * require, locked) and the agents it may consult, each with why it is inactive when a bundle
 * change put the pair on two sides of `configure` since it was made.
 */
/** The agent's skills and tools, an account `reader` can't use kept by its id, unnamed: a save keeps it. */
async function namedFor(db: Db, agentId: string, reader: Reader) {
  const held = await skillsAndTools(db, agentId);
  const ids = held.tools.map((t) => t.toolId);
  const open = ids.length
    ? new Set(
        (
          await db
            .select({ id: toolsTable.id })
            .from(toolsTable)
            .where(and(inArray(toolsTable.id, ids), openAccount(reader)))
        ).map((t) => t.id),
      )
    : new Set<string>();
  return { ...held, tools: held.tools.map((t) => (open.has(t.toolId) ? t : { ...t, name: RESTRICTED_ITEM })) };
}

async function withSkillsAndTools(db: Db, row: AgentRow, reader: Reader, viewerId: string) {
  const [agent] = await withPlugins(db, [row]);
  const entries = await consultsOf(db, row.id);
  const [harness] = await db.select({ runnerId: harnesses.runnerId }).from(harnesses).where(eq(harnesses.id, row.harnessId));
  const { skills, tools } = await namedFor(db, row.id, reader);
  // A skill the reader can't open is named to them only as a restricted item, which they may take off.
  const closed = new Set(
    await closedSkills(
      db,
      viewerId,
      skills.map((s) => s.packageId),
    ),
  );
  const closedNames = new Set(skills.filter((s) => closed.has(s.packageId)).map((s) => s.name));
  const masked = (name: string) => (closedNames.has(name) ? RESTRICTED_ITEM : name);
  return {
    ...agent!,
    skills: skills.map((s) => (closed.has(s.packageId) ? { ...s, name: RESTRICTED_ITEM, restricted: true as const } : s)),
    // Nor as what requires a tool.
    tools: tools.map((t) => ({ ...t, lockedBy: t.lockedBy.map(masked) })),
    ...(await sessionLeftOut(db, row.id, harness?.runnerId ?? null, viewerId)),
    consults: await Promise.all(entries.map(async (e) => ({ ...e, inactive: await pairProblem(db, row.workspaceId, row.id, e.agentId) }))),
    escalations: await escalationsOf(db, row.id),
  };
}

/** An agent's fields as it is made, by a person or through a proposal (`agents.create`). */
export const MadeAgent = AgentFields.extend({
  /** Off: its Jobs can't wait (`jobs_wait`). It only narrows, so whoever makes the agent may set it; on again is a manager's (`setCanWait`). */
  canWait: z.literal(false).optional(),
});

/** An agent's fields, and who may open it, which is its maker's to say: no plugin and no Job does. */
const NewAgent = MadeAgent.extend({ access: z.enum(AGENT_ACCESS).optional() });

const create = memberProcedure.input(NewAgent).handler(async ({ input, context }) => {
  const { access = "workspace", skillPackageIds, toolIds, toolPermissions, bundles, selfLearning, consults: entries, escalations: people, ...fields } = input;
  const harness = await requireHarness(context.db, context.access.workspaceId, fields.harnessId, checkCaller(context), { effort: fields.effort });
  await requireRuleHarnesses(context.db, context.access.workspaceId, fields.modelRule, checkCaller(context));
  if (tooLong(fields.systemPrompt, fields.extraInstructions ?? "")) throw new ORPCError("BAD_REQUEST", message("agent.template.tooLong"));
  const row = await context.db.transaction(async (tx) => {
    // A plugin's agent names its plugin: held before the tables, as the plugin's removal takes them.
    // Made from the version the setup read: an update since changed what it is made from, and the setup reads it again.
    if (context.pluginRecord) {
      const sha = await holdPlugin(tx, context.pluginRecord.pluginId);
      if (context.pluginRecord.sha && sha !== context.pluginRecord.sha) throw new ORPCError("CONFLICT", message("plugins.setup.changed"));
    }
    // Additional instructions go after a template's: an agent of its own has one text, which its owner reads and changes whole.
    if (fields.extraInstructions?.trim() && !context.pluginRecord) throw new ORPCError("BAD_REQUEST", message("agent.template.extraNotLinked"));
    // Its tables first, as every agent's save takes them.
    const dataTables = await ownTables(tx, context.access.workspaceId, input.dataTables);
    await refuseNaming(tx, context, namedTables(dataTables), "data.table.managersOnlyAgent");
    const [row] = await tx
      .insert(agentsTable)
      .values({
        ...fields,
        access: context.job ? "workspace" : access,
        model: fields.model ?? null,
        bundles: bundles ?? [],
        selfLearning: selfLearning ?? [],
        allTables: !Array.isArray(dataTables),
        id: newId("agent"),
        workspaceId: context.access.workspaceId,
        ownerId: context.actorId,
        // Made from a plugin's template: it follows it (`agents.update` refuses what the plugin locks).
        ...(context.pluginElement ? { pluginId: context.pluginElement.pluginId, pluginComponent: context.pluginElement.component } : {}),
      })
      .returning();
    // Made from a template: the tables it is given are the template's.
    await setTables(tx, row!.id, dataTables ?? "all", context.pluginElement ? namedTables(dataTables ?? "all") : undefined);
    // The agents it consults, by id (`lockAgents`), before its skills and tools, as an agent's save takes them.
    if (entries?.length)
      await lockAgents(
        tx,
        and(
          eq(agentsTable.workspaceId, row!.workspaceId),
          inArray(
            agentsTable.id,
            entries.map((e) => e.agentId),
          ),
        ),
        "key share",
      );
    await attach(tx, {
      workspaceId: row!.workspaceId,
      agentId: row!.id,
      packageIds: await savedSkills(tx, { workspaceId: row!.workspaceId, actorId: context.actorId, agentId: row!.id }, [], skillPackageIds),
      toolIds,
      harnessRunnerId: row!.modelRule ? undefined : harness.runnerId,
      permissions: toolPermissions,
      targets: context.approvedToolTargets,
      reader: triggerReader({ ...context, db: tx }),
    });
    await consults(tx, row!.workspaceId, row!.id, entries);
    await escalations(tx, row!.workspaceId, row!.id, people);
    // A rule it is made with says who chose it, as a later change of it does.
    if (row!.modelRule) await recordAgentUpdated(tx, calledBy(context), row!.id, ruleChange(row!.modelRule));
    // An agent made from a template is found by its link (`plugin_id`, `plugin_component`), as many as are made: only a generated
    // plugin's, which links none, is recorded under its draft.
    if (context.pluginRecord)
      await recordCreated(tx, context.pluginRecord.pluginId, "agent", row!.id, context.pluginElement ? undefined : context.pluginRecord.from);
    await context.pageAct?.(tx, row!.id);
    // As saved: its row and its tables, read together.
    const [saved] = await agentsWithTables(tx).where(eq(agentsTable.id, row!.id));
    return saved!;
  });
  return { ...(await withPlugins(context.db, [row]))[0]!, ...(await sessionLeftOut(context.db, row.id, harness.runnerId, context.actorId)) };
});

/**
 * The agent's values and what each of its tools runs unasked or never, as saved. Undefined once it is gone.
 */
async function settingsOf(tx: Tx, agentId: string) {
  const [agent] = await agentsWithTables(tx).where(eq(agentsTable.id, agentId));
  if (!agent) return undefined;
  const stored = await storedPermissions(tx, agentId);
  // A Run with what it was given for: given again for a tool that changed, it is another.
  const permissions = (toolId: string) => stored.filter((r) => r.toolId === toolId && r.decision !== "ask").map((r) => [r.action, r.decision, r.strictTarget]);
  return { ...(await agentValues(tx, agent)), permissions };
}
type Settings = NonNullable<Awaited<ReturnType<typeof settingsOf>>>;
const withoutPermissions = (settings: Settings) => {
  const values: Partial<Settings> = { ...settings };
  delete values.permissions;
  return values;
};

/**
 * Which kinds of settings a save changed, for its Audit rows: one row, and one more for each further tool
 * it had and keeps whose permissions changed. A harness with other instructions of its own changes the agent's, and one with
 * another permission mode changes its access: not its permissions, which reach an open conversation, as that one keeps its harness.
 */
async function changesOf(tx: Tx, before: Settings, after: Settings): Promise<AgentChanges[]> {
  const differs = (field: keyof Settings) => !sameValue("agent", field, before[field], after[field]);
  const harness = async (id: string) =>
    (await tx.select({ own: harnesses.systemPrompt, mode: harnesses.permissionMode }).from(harnesses).where(eq(harnesses.id, id)))[0];
  const [was, now] = differs("harnessId") ? [await harness(before.harnessId), await harness(after.harnessId)] : [];
  const instructions = differs("systemPrompt") || differs("extraInstructions") || (was?.own || null) !== (now?.own || null);
  const access =
    was?.mode !== now?.mode ||
    (["skillPackageIds", "toolIds", "dataTables", "bundles", "selfLearning", "consultMode", "consults", "escalateMode", "preferAgents"] as const).some(differs);
  // Read once the save holds its packages: the tools they bring are its tools too.
  const packages = await tx
    .select({ id: skillPackages.id, requiredToolIds })
    .from(skillPackages)
    .where(inArray(skillPackages.id, [...before.skillPackageIds, ...after.skillPackageIds]))
    .orderBy(asc(skillPackages.id));
  const toolsOf = (s: Settings) => new Set([...s.toolIds, ...packages.flatMap((p) => (s.skillPackageIds.includes(p.id) ? p.requiredToolIds : []))]);
  const had = toolsOf(before);
  const changed = (id: string) => JSON.stringify(before.permissions(id)) !== JSON.stringify(after.permissions(id));
  const tools = [...toolsOf(after)].filter((id) => had.has(id) && changed(id));
  const [first, ...others] = tools.map((toolId) => ({ permissions: "changed" as const, toolId }));
  return [{ ...(instructions ? { instructions: "changed" as const } : {}), ...(access ? { access: "changed" as const } : {}), ...first }, ...others];
}

/** The settings a save may say it was made from (`read`): an agent's values as `agents.get` gives them. */
export const READ_FIELDS = [
  "name",
  "description",
  "harnessId",
  "systemPrompt",
  "extraInstructions",
  "model",
  "bundles",
  "dataTables",
  "selfLearning",
  "consultMode",
  "escalateMode",
  "preferAgents",
  "skillPackageIds",
  "toolIds",
  "consults",
  "escalations",
  "modelRule",
  // The template it follows: a save from a page read before an unlink elsewhere is refused, its fields being another's then.
  "template",
] as const;

const update = memberProcedure
  .input(
    AgentFields.extend({
      id: z.string(),
      /** The values the caller read, of the fields it sends: a save from values another write moved since is refused, never written over them. */
      read: widensWhenAbsent(z.partialRecord(z.enum(READ_FIELDS), z.unknown()).optional()),
    }),
  )
  .handler(async ({ input, context }) => {
    const { id, read, skillPackageIds, toolIds, toolPermissions, bundles, selfLearning, consults: entries, escalations: people, ...fields } = input;
    const current = await find(context, id);
    const ofWorkspace = eq(agentsTable.workspaceId, context.access.workspaceId);
    // Stem, the one `/assistant` opens for everyone, goes only on a harness that serves everyone's work.
    const shared = current.builtIn === "assistant";
    const harness = await requireHarness(context.db, context.access.workspaceId, fields.harnessId, checkCaller(context), { effort: fields.effort, shared });
    await requireRuleHarnesses(context.db, context.access.workspaceId, fields.modelRule, checkCaller(context), shared);
    await guard(context.db, context.access.workspaceId, id, { name: fields.name });
    const { row, ended, closed } = await context.db.transaction(async (tx) => {
      // First: a consult opened meanwhile is either seen by `endConsults` or sees this change.
      await lockConsults(tx, current.workspaceId);
      // Then its tables, before its row (`ownTables`).
      const dataTables = await ownTables(tx, current.workspaceId, input.dataTables);
      const [locked] = await tx
        .select({ id: agentsTable.id })
        .from(agentsTable)
        .where(seen(context, id, tx))
        .for("no key update");
      if (!locked) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      await refuseChange(tx, context, { agentIds: [id] });
      await refuseNaming(tx, context, namedTables(dataTables), "data.table.managersOnlyAgent");
      // Read whole once held: no save changes its row or its tables meanwhile.
      const [held] = await agentsWithTables(tx).where(eq(agentsTable.id, id));
      // Every member's Stem, and every connected app's: nobody gives it one, a manager included.
      if (held!.builtIn !== null && (await markedTables(tx, current.workspaceId, namedTables(dataTables))).length > 0)
        throw new ORPCError("FORBIDDEN", message("agent.guard.managersOnlyTable"));
      const before = (await settingsOf(tx, id))!;
      // A write that holds only while the whole agent is as it was read (an approved fix): a save meanwhile is never undone.
      if (context.expectState && canonicalHash({ id, ...withoutPermissions(before) }) !== context.expectState)
        throw new ORPCError("CONFLICT", message("triggers.fieldChanged"));
      // A page opened before an approval would bring back what it changed (a right taken away included).
      if (read) {
        // Who it may ask is a right too, kept apart from its settings.
        const now = { ...before, ...("escalations" in read ? { escalations: (await escalationsOf(tx, id)).map(({ userId }) => ({ userId })) } : {}) };
        // Its model rule too, as the row holds it.
        const current = { ...now, modelRule: held!.modelRule, template: held!.pluginComponent };
        if (Object.entries(read).some(([field, value]) => !sameValue("agent", field, current[field as keyof typeof current] ?? null, value ?? null)))
          throw new ORPCError("CONFLICT", message("agent.changedSinceRead"));
      }
      // Made from a template: what its plugin locks is written by the plugin alone (an update's write, `pluginUpstream`).
      if (held!.pluginId !== null && context.pluginUpstream === undefined) await refuseLocked(tx, held!, fields.systemPrompt, skillPackageIds);
      // Unlinked since the update read it: what was planned is no longer the plugin's to write.
      if (held!.pluginId === null && context.pluginUpstream !== undefined) throw new ORPCError("CONFLICT", message("agent.template.notLinked"));
      if (fields.extraInstructions?.trim() && held!.pluginId === null) throw new ORPCError("BAD_REQUEST", message("agent.template.extraNotLinked"));
      if (tooLong(fields.systemPrompt, fields.extraInstructions ?? held!.extraInstructions))
        throw new ORPCError("BAD_REQUEST", message("agent.template.tooLong"));
      const [row] = await tx
        .update(agentsTable)
        .set({
          ...fields,
          // A model and an effort belong to their harness: left out, each stays on the same one, and goes with it.
          model: fields.model === undefined ? sql`case when ${agentsTable.harnessId} = ${fields.harnessId} then ${agentsTable.model} end` : fields.model,
          effort: fields.effort === undefined ? sql`case when ${agentsTable.harnessId} = ${fields.harnessId} then ${agentsTable.effort} end` : fields.effort,
          ...(bundles ? { bundles } : {}),
          // Read only with `configure`: one that loses it starts again from asking, so granting it back never brings this.
          ...(bundles && !bundles.includes("configure") ? { keepsOwnSettings: false } : {}),
          ...(selfLearning ? { selfLearning } : {}),
          ...(dataTables ? { allTables: !Array.isArray(dataTables) } : {}),
          revision: sql`${agentsTable.revision} + 1`,
        })
        .where(and(eq(agentsTable.id, id), ofWorkspace))
        .returning();
      if (!row) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      if (dataTables) await setTables(tx, id, dataTables, context.pluginUpstream?.templateTables);
      const packageIds = await savedSkills(
        tx,
        { workspaceId: row.workspaceId, actorId: context.actorId, agentId: id },
        before.skillPackageIds,
        skillPackageIds,
      );
      // Stem's skills are Stem's: giving it one or taking one off takes Change workspace settings.
      const sameSkills = packageIds.length === before.skillPackageIds.length && packageIds.every((p) => before.skillPackageIds.includes(p));
      if (held!.builtIn === "assistant" && !sameSkills && !(await holds({ ...context, db: tx }, "settings")))
        throw new ORPCError("FORBIDDEN", message("agent.guard.stemSkills"));
      await attach(tx, {
        workspaceId: row.workspaceId,
        agentId: id,
        packageIds,
        toolIds,
        harnessRunnerId: row.modelRule ? undefined : harness.runnerId,
        permissions: toolPermissions,
        targets: context.approvedToolTargets,
        reader: triggerReader({ ...context, db: tx }),
      });
      // Its first tool of private accounts: the triggers of who gave it become private, and wait for them to allow theirs.
      const person = personOfCall(context);
      const closed: string[] = [];
      if (person && (await holdsPrivate(tx, id)) && !(await privateAmong(tx, before)).length)
        for (const t of await closeTheirs(tx, id, person)) {
          await recordTrigger(tx, context, "trigger.updated", t, { access: t.access });
          closed.push(t.id);
        }
      // Private now, they are in no Approval of their plugin's update.
      await forgetConflicts(tx, closed);
      await consults(tx, row.workspaceId, id, entries);
      // A person taken off, or escalation narrowed, ends nothing: a question already asked moves on at its next use.
      await escalations(tx, row.workspaceId, id, people);
      // A right taken back (an entry removed, a mode narrowed, a bundle change across `configure`) ends the consults in flight on it, at once.
      const ended = await context.engine.endConsults(tx, row.workspaceId, [id]);
      const [first, ...others] = await changesOf(tx, before, (await settingsOf(tx, id))!);
      const rule = JSON.stringify(held!.modelRule) === JSON.stringify(row.modelRule) ? {} : ruleChange(row.modelRule);
      for (const changes of [{ ...first, ...rule }, ...others]) await recordAgentUpdated(tx, calledBy(context), id, changes);
      await context.pageAct?.(tx, id);
      // As saved: its row and its tables, read together.
      const [saved] = await agentsWithTables(tx).where(eq(agentsTable.id, id));
      return { row: saved!, ended, closed };
    });
    context.engine.settled(ended);
    if (closed.length) context.engine.questionChanged(context.access.workspaceId);
    await context.engine.narrowSessions(id, context.db);
    return { ...(await withPlugins(context.db, [row]))[0]!, ...(await sessionLeftOut(context.db, id, harness.runnerId, context.actorId)) };
  });

const remove = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  // Its owner's, or a manager's, who may delete one they can't read.
  await find(context, input.id, true);
  await guard(context.db, context.access.workspaceId, input.id, "delete");
  // Its Jobs stay: one still going stops first, as a person's stop does (`deleteAgents`).
  const out = await context.db.transaction(async (tx) => {
    // First, as the deletion takes it: no agent is given this one to ask once those that have it are read.
    await lockConsults(tx, context.access.workspaceId);
    // Held from here, as a workflow's save holds the agents it names: one saved meanwhile is seen.
    // Deleted by another call meanwhile: nothing to delete, never told deleted twice.
    if (!(await lockAgents(tx, eq(agentsTable.id, input.id))).length) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
    // Its triggers go with it: one that names a table the caller may not open is a manager's to stop, as its own delete is. Held
    // first, as the deletion takes them: one changed meanwhile is read as it is now.
    await lockTriggers(tx, eq(triggersTable.agentId, input.id));
    const going = await tx
      .select({ id: triggersTable.id, config: triggersTable.config, doneWhen: triggersTable.doneWhen })
      .from(triggersTable)
      .where(eq(triggersTable.agentId, input.id));
    await refuseChange(tx, context, { agentIds: [input.id], tableIds: going.flatMap((t) => triggerTables(t.config, t.doneWhen)) });
    if (await agentInUse(tx, context.access.workspaceId, input.id)) throw new ORPCError("CONFLICT", message("agent.workflowUses"));
    const recordLoss = await beforeRemoval(tx, { agents: [input.id] });
    // A plugin trigger of it leaves no conflict waiting behind, nor the Approval only that held open.
    await forgetConflicts(
      tx,
      going.map((t) => t.id),
    );
    const out = await context.engine.deleteAgents(tx, calledBy(context), [input.id]);
    await recordLoss(calledBy(context));
    await context.pageAct?.(tx, input.id);
    return out;
  });
  context.engine.settled(out);
});

const list = memberProcedure.handler(async ({ context }) => {
  const rows = await agentsWithTables(context.db)
    .where(and(eq(agentsTable.workspaceId, context.access.workspaceId), openAgent(triggerReader(context))))
    .orderBy(asc(agentsTable.createdAt), asc(agentsTable.id));
  return told(context, rows, await withPlugins(context.db, rows));
});

/**
 * To who manages the workspace, the agents they can't open, other people's private ones: that each is there, whose (`owner` null once they
 * may no longer open the workspace) and when it was made, so one person's several are told apart. What it costs is in `spending.month`, by its id; they may delete it. Never a Job's read.
 */
const closed = permittedTo("oversee")
  .use(notJob)
  .handler(async ({ context }) => {
    const { db, access } = context;
    const rows = (await privateAgents(triggerReader(context), access.workspaceId)).filter((a) => !a.open);
    const owners = rows.length
      ? await db
          .select({ id: user.id, name: user.name })
          .from(user)
          .where(
            and(
              inArray(
                user.id,
                rows.flatMap((a) => a.ownerId ?? []),
              ),
              hasRole(db, user.id, access.workspaceId),
            ),
          )
      : [];
    return rows.map(({ id, ownerId, createdAt }) => {
      const owner = owners.find((o) => o.id === ownerId);
      return { id, owner: owner ? { name: owner.name } : null, createdAt };
    });
  });

/** Unlinks an agent the caller may edit from the plugin whose template it follows (`unlinkAgent`); a Job proposes it instead. */
const unlink = memberProcedure.input(z.object({ id: z.string().max(64) })).handler(({ input, context }) => unlinkAgent(context, input.id));

/** A private copy of an agent the caller may open, theirs, named as they choose (`copyAgent`): in place of making one of the workspace's private. */
const privateCopy = memberProcedure
  .use(notJob)
  .input(z.object({ id: z.string().max(64), name: AgentFields.shape.name }))
  .handler(({ input, context }) => copyAgent(context, { ...input, access: "private" }));

/** A copy of an agent the caller may open, theirs, with its "Who has access" (`copyAgent`); a Job's once a person approved it, never a private one. */
const duplicate = memberProcedure
  .input(z.object({ id: z.string().max(64), name: AgentFields.shape.name }))
  .handler(({ input, context }) => copyAgent(context, { ...input, access: "same" }));

/** What the owner of a private agent is told before they open it (`access.set`): whether it has memory, and whether they have private triggers on it. */
const opening = memberProcedure
  .use(notJob)
  .input(z.object({ id: z.string().max(64) }))
  .handler(async ({ input, context }) => openingOf(context.db, context.access.workspaceId, (await find(context, input.id)).id, context.actorId));

const get = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const row = await find(context, input.id);
  return told(context, [row], await withSkillsAndTools(context.db, row, triggerReader(context), context.actorId));
});

/**
 * An agent's Jobs, or one of its triggers', counted week by week, with where its settings changed (`record.ts`): the Jobs the
 * reader may read, as the lists show them, and what changed as the Audit says it to whoever may read it.
 */
const record = memberProcedure
  .input(
    z.object({
      agentId: z.string(),
      triggerId: z.string().optional(),
      weeks: z.number().int().min(1).max(26).default(12),
      timeZone: DailyRange.shape.timeZone,
    }),
  )
  .handler(async ({ input, context }) => {
    const { db, job } = context;
    const reader = {
      open: triggerReader(context),
      readable: readableRun({ db, job, ownerId: context.actorId }),
      audit: (await holds(context, "audit")) && (job ? ("job" as const) : ("person" as const)),
    };
    const found = await agentRecord(db, context.access.workspaceId, input, reader, context.now?.() ?? new Date()).catch((err: unknown) => {
      if (unknownZone(err)) throw new ORPCError("BAD_REQUEST", message("workflows.schedule.unknownTimezone"));
      throw err;
    });
    if (!found) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
    return found;
  });

/**
 * The actions of each tool the agent has (reached by URL or on a runner), with whether each is
 * Run, Ask or Off, its limits, whether it chose the tool or one of its skills brings it (`savedPermissions`), and its use in the last 30 days (`actionCounts`).
 */
const toolAsk = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const agent = await find(context, input.id);
  const chosen = await context.db.select({ id: agentTools.toolId }).from(agentTools).where(eq(agentTools.agentId, agent.id));
  const packages = await context.db
    .select({ id: skillPackages.id, requiredToolIds })
    .from(agentSkills)
    .innerJoin(skillPackages, eq(skillPackages.id, agentSkills.packageId))
    .where(and(eq(agentSkills.agentId, agent.id), eq(skillPackages.workspaceId, context.access.workspaceId)));
  const ids = [...new Set([...chosen.map((t) => t.id), ...packages.flatMap((p) => p.requiredToolIds)])];
  const toolRows = ids.length
    ? await context.db
        .select()
        .from(toolsTable)
        // An account the reader can't use isn't shown, as on the page (`pages/tool-acts.ts`).
        .where(
          and(
            inArray(toolsTable.id, ids),
            eq(toolsTable.workspaceId, context.access.workspaceId),
            inArray(toolsTable.kind, ["http", "runner"]),
            openAccount(triggerReader(context)),
          ),
        )
    : [];
  // Shown as sessions get them: under strict permissions, a stale Run asks.
  const saved = await savedPermissions(context.db, { workspaceId: agent.workspaceId, agentId: agent.id, toolRows });
  const counts = await actionCounts(context.db, agent, toolRows);
  const listed = toolRows.map((tool) => ({ tool, ...saved.get(tool.id)! })).sort((a, b) => a.tool.name.localeCompare(b.tool.name));
  const actions = listed.map(({ tool, unasked, denied, limits }) => ({
    toolId: tool.id,
    name: tool.name,
    actions: enabledActions(tool).map((a) => {
      const permission: Permission = denied.includes(a.name) ? "off" : unasked.includes(a.name) ? "run" : "ask";
      return {
        name: a.name,
        description: a.description,
        readOnly: a.readOnly === true,
        permission,
        last30Days: counts(tool.id, a.name),
        // Only where Dispand makes the call itself, and so can hold it to them. `schema`: what the person sees (`seenPrint`), given back to set them.
        limits:
          tool.kind === "http"
            ? {
                ...(limits.get(a.name) ?? { runWhen: [], neverWhen: [], ended: null }),
                schema: seenPrint(tool, a.inputSchema),
                arguments: limitArguments(a.inputSchema),
              }
            : null,
      };
    }),
  }));
  return told(context, [agent], actions);
});

/** Refuses a change to what an agent may do with an account the caller can't use: it reads as missing. */
async function refuseClosedAccount(context: Parameters<typeof triggerReader>[0], workspaceId: string, toolId: string) {
  const [open] = await context.db
    .select({ id: toolsTable.id })
    .from(toolsTable)
    .where(and(eq(toolsTable.id, toolId), eq(toolsTable.workspaceId, workspaceId), openAccount(triggerReader(context))));
  if (!open) throw new ORPCError("NOT_FOUND", message("agent.toolNotFound"));
}

/**
 * Sets one action to Run, Ask or Off. A Job reaches this write only through an approved proposal;
 * the owner changes it directly on the agent page.
 */
const setToolPermission = memberProcedure
  .input(z.object({ agentId: z.string(), toolId: z.string(), action: z.string(), permission: Permission }))
  .handler(async ({ input, context }) => {
    // The caller's agent, as the other agent procedures find it; the write then checks its workspace.
    const agent = await find(context, input.agentId);
    await context.db.transaction(async (tx) => {
      await refuseChange(tx, context, { agentIds: [agent.id] });
      await refuseClosedAccount({ ...context, db: tx }, agent.workspaceId, input.toolId);
      const written = await setPermission(tx, agent.workspaceId, { ...input, seenAs: context.permissionSeen });
      if (!written) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      await recordAgentUpdated(tx, calledBy(context), agent.id, written.changed ? { permissions: "changed", toolId: input.toolId } : {});
      await context.pageAct?.(tx, agent.id);
    });
    // A Run too: it may drop the tool's older grants, which strict permissions had stopped honouring but a running session still has.
    await context.engine.narrowSessions(input.agentId, context.db);
    return { ok: true as const };
  });

/**
 * Replaces the limits on one action of a tool reached by URL: which calls run unasked, and which are refused, by their
 * arguments. A person's act alone, never a Job's, even through an approved proposal: it lets calls run with nobody asked.
 */
const setToolLimits = memberProcedure
  .use(notJob)
  .input(z.object({ agentId: z.string(), toolId: z.string(), action: z.string(), schema: z.string(), runWhen: LimitRules, neverWhen: LimitRules }))
  .handler(async ({ input, context }) => {
    const agent = await find(context, input.agentId);
    await context.db.transaction(async (tx) => {
      await refuseChange(tx, context, { agentIds: [agent.id] });
      await refuseClosedAccount({ ...context, db: tx }, agent.workspaceId, input.toolId);
      if (!(await setLimits(tx, agent.workspaceId, input))) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      await recordAgentUpdated(tx, calledBy(context), agent.id, { permissions: "changed", toolId: input.toolId });
    });
    return { ok: true as const };
  });

/**
 * What an agent that changes the workspace does after a consult steers its Job (`toolsAskAlways`): its tools keep asking
 * before every action (false, the default), or keep their own settings. A person's act alone on the agent's page, never a
 * Job's, even through an approved proposal, nor a page's: it lets calls run with nobody asked. Only for an agent with `configure`.
 */
const setConsultSteering = memberProcedure
  .use(notJob)
  .input(z.object({ agentId: z.string().max(64), keepsOwnSettings: z.boolean() }))
  .handler(async ({ input, context }) => {
    const agent = await find(context, input.agentId);
    if (context.pageAct) throw new ORPCError("FORBIDDEN", message("auth.personOnly"));
    const changed = await context.db.transaction(async (tx) => {
      await refuseChange(tx, context, { agentIds: [agent.id] });
      const [row] = await tx
        .update(agentsTable)
        .set({ keepsOwnSettings: input.keepsOwnSettings })
        .where(
          and(
            seen(context, agent.id, tx),
            sql`${agentsTable.keepsOwnSettings} <> ${input.keepsOwnSettings}`,
            // Turning it on needs `configure`, read under the update's lock; off is always allowed.
            ...(input.keepsOwnSettings ? [sql`${agentsTable.bundles} ? 'configure'`] : []),
          ),
        )
        .returning({ id: agentsTable.id });
      if (row) await recordAgentUpdated(tx, calledBy(context), row.id, { permissions: "changed" });
      return !!row;
    });
    if (!changed && input.keepsOwnSettings && !agent.bundles.includes("configure"))
      throw new ORPCError("BAD_REQUEST", message("agent.consultSteering.needsConfigure"));
    // Off again: a runner session started under it narrows to asking at once.
    if (changed && !input.keepsOwnSettings) await context.engine.narrowSessions(agent.id, context.db);
    return { ok: true as const };
  });

/**
 * Replaces the native plugins granted to the agent: in the container runner, its conversations
 * mount each one whole, its hooks and servers running in their worker. A manager's choice, never a
 * Job's, even an approved one's; each plugin must be one of the workspace's, read from a marketplace.
 */
const setNativePlugins = permittedTo("plugins")
  .use(notJob)
  .input(
    z.object({
      agentId: z.string().max(64),
      pluginIds: z
        .array(z.string().max(64))
        .max(MAX_SESSION_NATIVE_PLUGINS)
        .transform((ids) => [...new Set(ids)]),
    }),
  )
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    await context.db.transaction(async (tx) => {
      // Shared locks: a plugin can't be removed while it is being granted. The plugins before the agent, as a
      // plugin's removal takes them.
      const found = input.pluginIds.length
        ? await tx
            .select({ id: plugins.id })
            .from(plugins)
            .where(and(inArray(plugins.id, input.pluginIds), eq(plugins.workspaceId, workspaceId), eq(plugins.source, "marketplace")))
            .for("share")
        : [];
      const [agent] = await tx
        .select({ id: agentsTable.id })
        .from(agentsTable)
        .where(seen(context, input.agentId, tx))
        .for("update");
      if (!agent) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      if (found.length !== input.pluginIds.length) throw new ORPCError("NOT_FOUND", message("plugins.notFound"));
      // What runs in its sessions reaches what it works on: a table only managers open keeps this a manager's.
      await refuseChange(tx, context, { agentIds: [agent.id] });
      const had = (await tx.delete(agentNativePlugins).where(eq(agentNativePlugins.agentId, agent.id)).returning()).map((p) => p.pluginId);
      if (input.pluginIds.length) await tx.insert(agentNativePlugins).values(input.pluginIds.map((pluginId) => ({ agentId: agent.id, pluginId })));
      await recordAudit(tx, {
        workspaceId,
        ownerId: context.actorId,
        actor: { type: "user", userId: context.actorId },
        action: "plugin.nativeGranted",
        resource: { type: "agent", id: agent.id },
        details: {
          agentId: agent.id,
          items: input.pluginIds.length,
          ...(sameValue("agent", "nativePlugins", had, input.pluginIds) ? {} : { access: "changed" }),
        },
      });
    });
    return { ok: true as const };
  });

/**
 * "Can wait before going on": whether the agent's Jobs and chats are offered `jobs_wait` (`platform/jobs-wait.ts`), read at each
 * call. A manager's choice, never a Job's nor a proposal's; turning it off ends no wait already open.
 */
const setCanWait = permittedTo("settings")
  .use(notJob)
  .input(z.object({ agentId: z.string().max(64), on: z.boolean() }))
  .handler(async ({ input, context }) => {
    const changed = await context.db.transaction(async (tx) => {
      await refuseChange(tx, context, { agentIds: [input.agentId] });
      const [agent] = await tx
        .update(agentsTable)
        .set({ canWait: input.on })
        .where(and(seen(context, input.agentId, tx), sql`${agentsTable.canWait} <> ${input.on}`))
        .returning({ id: agentsTable.id });
      if (agent) await recordAgentUpdated(tx, calledBy(context), agent.id, { permissions: "changed" });
      return !!agent;
    });
    // Unchanged, or not one the manager may open: `find` says which, once the transaction is over.
    if (!changed) await find(context, input.agentId);
    return { ok: true as const };
  });

/**
 * "Can push to the default branch": whether the agent's pushes may land on a repository's default branch, each still through
 * publish_branch's permission and card (`git/push.ts`, `git/publish.ts`), read at each push and again as its publication starts. A person's
 * choice, by whoever may change the agent, never a Job's nor a proposal's.
 */
const setPushDefaultBranch = memberProcedure
  .use(notJob)
  .input(z.object({ agentId: z.string().max(64), on: z.boolean() }))
  .handler(async ({ input, context }) => {
    const agent = await find(context, input.agentId);
    await context.db.transaction(async (tx) => {
      await refuseChange(tx, context, { agentIds: [agent.id] });
      const [changed] = await tx
        .update(agentsTable)
        .set({ pushDefaultBranch: input.on })
        .where(and(eq(agentsTable.id, agent.id), sql`${agentsTable.pushDefaultBranch} <> ${input.on}`))
        .returning({ id: agentsTable.id });
      if (changed) await recordAgentUpdated(tx, calledBy(context), agent.id, { permissions: "changed" });
    });
    return { ok: true as const };
  });

/** The native plugins granted to the agent, by id. */
const nativePlugins = memberProcedure.input(z.object({ agentId: z.string().max(64) })).handler(async ({ input, context }) => {
  const agent = await find(context, input.agentId);
  const rows = await context.db.select({ pluginId: agentNativePlugins.pluginId }).from(agentNativePlugins).where(eq(agentNativePlugins.agentId, agent.id));
  return rows.map((r) => r.pluginId).sort();
});

/** Native CLI permissions are managed by the owner, outside the agent's general edit form. */
const cliRules = memberProcedure
  .use(notJob)
  .input(z.object({ id: z.string().max(64) }))
  .handler(async ({ input, context }) => {
    return (await find(context, input.id)).cliRules;
  });

const removeCliRule = memberProcedure
  .use(notJob)
  .input(z.object({ id: z.string().max(64), cli: z.enum(["claude-code", "codex"]), rule: StorableText(MAX_CLI_RULE_LENGTH).min(1) }))
  .handler(async ({ input, context }) => {
    const ofWorkspace = eq(agentsTable.workspaceId, context.access.workspaceId);
    await context.db.transaction(async (tx) => {
      const [agent] = await tx
        .select({ cliRules: agentsTable.cliRules })
        .from(agentsTable)
        .where(seen(context, input.id, tx))
        .for("update");
      if (!agent) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      await refuseChange(tx, context, { agentIds: [input.id] });
      const cliRules = agent.cliRules.filter((entry) => entry.cli !== input.cli || entry.rule !== input.rule);
      await tx
        .update(agentsTable)
        .set({ cliRules })
        .where(and(eq(agentsTable.id, input.id), ofWorkspace));
      await recordAgentUpdated(
        tx,
        calledBy(context),
        input.id,
        cliRules.length === agent.cliRules.length ? {} : { permissions: "changed", harnessKind: input.cli },
      );
    });
    return { ok: true as const };
  });

/** The workspace's members, who an agent may be set to ask: each with whether they wrote a profile, never its text. */
const people = memberProcedure.handler(async ({ context }) =>
  (await members(context.db, context.access.workspaceId)).map(({ id, name, description }) => ({ id, name, profile: !!description })),
);

/** The workspace's Stem and its chat, or null when there is none yet. */
const assistant = memberProcedure.handler(({ context }) => findAssistant(context.db, context.access.workspaceId));

/**
 * The harness the workspace's Stem is made on when its maker names none: the workspace's oldest cloud harness, else its oldest
 * CLI harness whose runner is connected now, else its oldest harness (ordered and connected as `harnesses.limits` says).
 */
async function firstHarness(db: Db, hub: Pick<InitialContext["hub"], "isOnline">, workspaceId: string): Promise<string> {
  const rows = await db
    .select({ id: harnesses.id, type: harnesses.type, runnerId: harnesses.runnerId, revokedAt: runners.revokedAt })
    .from(harnesses)
    .leftJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(and(eq(harnesses.workspaceId, workspaceId), eq(harnesses.access, "workspace"), or(isNull(runners.id), eq(runners.access, "workspace"))))
    .orderBy(asc(harnesses.createdAt), asc(harnesses.id));
  const connected = (r: (typeof rows)[number]) => !!r.runnerId && r.revokedAt === null && hub.isOnline(r.runnerId);
  const pick = rows.find((r) => r.type === "cloud") ?? rows.find(connected) ?? rows[0];
  if (!pick) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
  return pick.id;
}

/**
 * Makes the workspace's Stem on this harness (none named: `firstHarness`), or gives the one there is (as it is, on
 * its own harness).
 */
const ensure = memberProcedure.input(z.object({ harnessId: z.string().optional() })).handler(async ({ input, context }) => {
  const harnessId = input.harnessId ?? (await firstHarness(context.db, context.hub, context.access.workspaceId));
  await requireHarness(context.db, context.access.workspaceId, harnessId, checkCaller(context), { shared: true });
  return ensureAssistant(context.db, context.actorId, harnessId, context.access.workspaceId);
});

/**
 * The chat a person opens on an agent of the workspace (`ensureChat`): any member who may start its Jobs may talk to
 * it, with no chat trigger set up first. A person's own act: a Job makes triggers only through a proposal.
 */
const chat = memberProcedure
  .use(notJob)
  .input(z.object({ agentId: z.string().max(64) }))
  .handler(async ({ input, context }) => {
    const agent = await find(context, input.agentId);
    const triggerId = await ensureChat(context.db, agent.id, context.actorId);
    if (!triggerId) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
    return { triggerId };
  });

/**
 * What a "Match tags" rule matches for work the caller starts by hand, before it is saved: the workspace's harnesses,
 * the caller's own subscriptions only, and the runners where enrolling theirs would add a match. Reads only.
 */
const previewRule = memberProcedure
  .use(notJob)
  .input(z.object({ rule: ModelRule, toolIds: z.array(z.string().max(64)).max(500).default([]) }))
  .handler(({ input, context }) =>
    preview(context.db, { userId: context.actorId, workspaceId: context.access.workspaceId }, input.rule, {
      toolIds: input.toolIds,
      online: (runnerId) => context.hub.isOnline(runnerId),
    }),
  );

export const agents = {
  setCanWait,
  setPushDefaultBranch,
  create,
  update,
  delete: remove,
  privateCopy,
  duplicate,
  unlink,
  opening,
  closed,
  list,
  get,
  record,
  people,
  toolAsk,
  previewRule,
  setToolPermission,
  setToolLimits,
  setConsultSteering,
  setNativePlugins,
  nativePlugins,
  cliRules,
  removeCliRule,
  assistant,
  ensureAssistant: ensure,
  chat,
};
