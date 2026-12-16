import { ORPCError } from "@orpc/server";
import { MAX_CLI_RULE_LENGTH } from "@dispand/runner-protocol";
import { and, asc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import {
  agentNativePlugins,
  agents as agentsTable,
  agentSkills,
  agentSkillToolPermissions,
  agentTables,
  agentTools,
  harnesses,
  plugins,
  runners,
  skillPackages,
  tables as tablesTable,
  tools as toolsTable,
  triggers,
} from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { MEMORY_TARGETS } from "../memory/model.ts";
import { BUNDLES, MAX_AGENT_TABLES, type TableScope } from "../platform/bundles.ts";
import { type AgentRow, agentsWithTables } from "../platform/rights.ts";
import { EFFORTS, type Effort } from "../harnesses/model.ts";
import { ModelName } from "../harnesses/procedures.ts";
import { newId } from "../ids.ts";
import { managerProcedure, memberProcedure, notJob, type Admitted, type InitialContext } from "../rpc/context.ts";
import { privateViewer } from "../workspace/access.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { type AgentChanges, beforeRemoval, recordAgentUpdated } from "./audit.ts";
import { lockAgents, lockTables } from "../engine/step-rows.ts";
import { changedForNew } from "../engine/moved.ts";
import { MAX_SESSION_NATIVE_PLUGINS } from "../engine/tooling.ts";
import { enabledActions, defaultUnasked } from "../tools/catalog.ts";
import { StorableText } from "../workflows/model.ts";
import { agentInUse } from "../workflows/procedures.ts";
import { assistantGuard, ensureAssistant, findAssistant } from "./builtin.ts";
import { ensureChat, firstChatTrigger } from "./chat-trigger.ts";
import { consultsOf, MAX_CONSULTS, pairProblem, ROUTING_MODES, setConsults, type ConsultEntry } from "./consults.ts";
import { escalationsOf, MAX_ESCALATIONS, members, setEscalations } from "./escalations.ts";
import { lockConsults } from "../engine/consults.ts";
import { leftOut } from "../engine/tooling.ts";
import { requiredToolIds, skillsAndTools } from "./skills-and-tools.ts";
import { FROZEN_REVISION, heldUnasked, Permission, setPermission, strictTargets, toolPermissionTarget } from "./tool-ask.ts";
import { effectiveTools } from "./tools.ts";
import { overriddenAfter, refuseOwnDelete, sameValue } from "../plugins/overrides.ts";
import { agentValues } from "../plugins/update.ts";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const Ids = z
  .array(z.string().max(64))
  .max(50)
  .default([])
  .transform((ids) => [...new Set(ids)]);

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
  /** Overrides the harness's model; absent, the harness's (or the CLI's default) is used. */
  model: ModelName.optional(),
  /** Null inherits the harness effort. Omission preserves this on edits to the same harness. */
  effort: z.enum(EFFORTS).nullish(),
  /** The agent's skill packages; each brings the tools it requires, locked. */
  skillPackageIds: Ids,
  /** Tools chosen for the agent itself, besides the ones its packages require. */
  toolIds: Ids,
  /** Exact actions that run without asking; omitted tools keep their permission or start with their defaults. */
  toolPermissions: z
    .array(
      z.object({
        toolId: z.string().max(64),
        unasked: z
          .array(StorableText(1000).min(1))
          .max(2000)
          .transform((names) => [...new Set(names)]),
      }),
    )
    .max(50)
    .optional(),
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
  dataTables: z.union([z.literal("all"), z.array(z.string().max(64)).max(MAX_AGENT_TABLES)]).optional(),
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
  if (scope === undefined || scope === "all" || scope.length === 0) return scope;
  const found = await lockTables(db, and(inArray(tablesTable.id, scope), eq(tablesTable.workspaceId, workspaceId)), "key share");
  return [...new Set(scope)].filter((id) => found.some((t) => t.id === id));
}

/** The agent's rows of `agent_tables` become `scope`'s (none for "all"): those it drops go, the others stay or come. */
async function setTables(tx: Tx, agentId: string, scope: TableScope) {
  const wanted = scope === "all" ? [] : [...new Set(scope)];
  await tx.delete(agentTables).where(and(eq(agentTables.agentId, agentId), ...(wanted.length ? [notInArray(agentTables.tableId, wanted)] : [])));
  if (wanted.length)
    await tx
      .insert(agentTables)
      .values(wanted.map((tableId) => ({ agentId, tableId })))
      .onConflictDoNothing();
}

function toAgent(row: AgentRow) {
  const {
    id,
    ownerId,
    name,
    description,
    harnessId,
    systemPrompt,
    model,
    effort,
    bundles,
    dataTables,
    selfLearning,
    consultMode,
    escalateMode,
    preferAgents,
    builtIn,
    overridden,
  } = row;
  return {
    id,
    ownerId,
    name,
    description,
    harnessId,
    systemPrompt,
    ...(model === null ? {} : { model }),
    ...(effort === null ? {} : { effort }),
    bundles,
    dataTables,
    selfLearning,
    consultMode,
    escalateMode,
    preferAgents,
    ...(builtIn === null ? {} : { builtIn }),
    overridden,
  };
}

/** The agents, read with their tables (`agentsWithTables`), and the plugin each came from (`null` for the owner's own). */
async function withPlugins(db: Db, rows: AgentRow[]) {
  const ids = [...new Set(rows.flatMap((r) => (r.pluginId ? [r.pluginId] : [])))];
  const found = ids.length ? await db.select({ id: plugins.id, name: plugins.name }).from(plugins).where(inArray(plugins.id, ids)) : [];
  return rows.map((r) => ({ ...toAgent(r), plugin: found.find((p) => p.id === r.pluginId) ?? null }));
}

/** Refuses a change Stem can't take (`assistantGuard`), with its reason. */
async function guard(db: Db, workspaceId: string, agentId: string, change: Parameters<typeof assistantGuard>[3]) {
  const refused = await assistantGuard(db, workspaceId, agentId, change);
  if (refused) throw new ORPCError("FORBIDDEN", message(refused.key, refused.values));
}

/** The harness, with the runner it runs on (none for a cloud harness). */
async function requireHarness(db: Db, workspaceId: string, harnessId: string, effort?: Effort | null) {
  const [row] = await db
    .select({ kind: harnesses.kind, runnerId: harnesses.runnerId })
    .from(harnesses)
    .where(and(eq(harnesses.id, harnessId), eq(harnesses.workspaceId, workspaceId)));
  if (!row) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
  if (effort && row.kind === "openai-compatible") throw new ORPCError("BAD_REQUEST", message("agent.effortUnavailable"));
  return row;
}

type Reader = Pick<InitialContext, "db" | "job"> & Pick<Admitted, "actorId" | "access">;

/**
 * The workspace's agents a reader sees: all but other people's Stems, which stay their own. A
 * Job sees its person's only as that very Stem (`privateViewer`): to a shared Job, every one is
 * another person's. Read before a transaction, as it reads outside it.
 */
async function visible({ db, job, actorId, access }: Reader) {
  const viewer = await privateViewer({ db, job, ownerId: actorId });
  return and(eq(agentsTable.workspaceId, access.workspaceId), or(isNull(agentsTable.builtIn), eq(agentsTable.ownerId, viewer)));
}

async function find(context: Reader, id: string) {
  const [row] = await agentsWithTables(context.db).where(and(eq(agentsTable.id, id), await visible(context)));
  if (!row) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
  return row;
}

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
  }: {
    workspaceId: string;
    agentId: string;
    packageIds: string[];
    toolIds: string[];
    harnessRunnerId: string | null;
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
        })
        .from(toolsTable)
        .where(and(inArray(toolsTable.id, toolIds), eq(toolsTable.workspaceId, workspaceId)))
        .for("share")
    : [];
  if (found.length !== toolIds.length) throw new ORPCError("NOT_FOUND", message("agent.toolNotFound"));
  if (targets && found.some((tool) => targets.find((t) => t.toolId === tool.id)?.target !== toolPermissionTarget(tool)))
    throw new ORPCError("CONFLICT", message("agent.toolChanged"));
  const effective = effectiveTools(toolIds, pkgs).map((t) => t.toolId);
  const runnerTools = effective.length
    ? await tx
        .select({ name: toolsTable.name, runnerId: toolsTable.runnerId })
        .from(toolsTable)
        .where(and(inArray(toolsTable.id, effective), eq(toolsTable.workspaceId, workspaceId), eq(toolsTable.kind, "runner")))
        .orderBy(asc(toolsTable.name))
    : [];
  for (const tool of runnerTools) {
    if (harnessRunnerId === null) throw new ORPCError("BAD_REQUEST", message("agent.runnerNeedsCli", { tool: tool.name }));
    if (tool.runnerId !== harnessRunnerId) throw new ORPCError("BAD_REQUEST", message("agent.runnerElsewhere", { tool: tool.name }));
  }
  await tx.delete(agentSkills).where(eq(agentSkills.agentId, agentId));
  // Retained tools keep both permissions lists; one added now starts with its catalog
  // entry's, or the actions its server calls read-only. Only here are those read: later, they change nothing by themselves.
  const kept = new Map((await tx.delete(agentTools).where(eq(agentTools.agentId, agentId)).returning()).map((t) => [t.toolId, t]));
  if (packageIds.length) await tx.insert(agentSkills).values(packageIds.map((packageId) => ({ agentId, packageId })));
  // What was remembered for a package's tools goes with the package.
  const mine = eq(agentSkillToolPermissions.agentId, agentId);
  await tx.delete(agentSkillToolPermissions).where(packageIds.length ? and(mine, notInArray(agentSkillToolPermissions.skillPackageId, packageIds)) : mine);
  // A tool the agent now chooses itself: its own row takes over (removing it later revives nothing), keeping a remembered Off.
  const shadowed = toolIds.length
    ? await tx
        .delete(agentSkillToolPermissions)
        .where(and(mine, inArray(agentSkillToolPermissions.toolId, toolIds)))
        .returning()
    : [];
  // Under strict permissions, lists written now are bound to what the agent and its tools are now; kept ones keep theirs.
  const strict = await strictTargets(tx, workspaceId, agentId, found, []);
  // An approved proposal's list holds only for the tool it was frozen for.
  const frozen = targets ? await strictTargets(tx, workspaceId, agentId, found, [], FROZEN_REVISION) : null;
  if (toolIds.length) {
    await tx.insert(agentTools).values(
      toolIds.map((toolId) => {
        const tool = found.find((t) => t.id === toolId)!;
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
}

/**
 * What a CLI session of the agent will leave out, past the limits of `tooling.ts`, for the page to
 * warn about; nothing for a cloud harness, or when everything fits.
 */
async function sessionLeftOut(db: Db | Tx, agentId: string, harnessRunnerId: string | null) {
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
async function withSkillsAndTools(db: Db, row: AgentRow) {
  const [agent] = await withPlugins(db, [row]);
  const entries = await consultsOf(db, row.id);
  const [harness] = await db.select({ runnerId: harnesses.runnerId }).from(harnesses).where(eq(harnesses.id, row.harnessId));
  return {
    ...agent!,
    ...(await skillsAndTools(db, row.id)),
    ...(await sessionLeftOut(db, row.id, harness?.runnerId ?? null)),
    consults: await Promise.all(entries.map(async (e) => ({ ...e, inactive: await pairProblem(db, row.workspaceId, row.id, e.agentId) }))),
    escalations: await escalationsOf(db, row.id),
  };
}

const create = memberProcedure.input(AgentFields).handler(async ({ input, context }) => {
  const { skillPackageIds, toolIds, toolPermissions, bundles, selfLearning, consults: entries, escalations: people, ...fields } = input;
  const harness = await requireHarness(context.db, context.access.workspaceId, fields.harnessId, fields.effort);
  const row = await context.db.transaction(async (tx) => {
    // A plugin's agent names its plugin: held before the tables, as the plugin's removal takes them.
    if (context.pluginElement) await tx.select({ id: plugins.id }).from(plugins).where(eq(plugins.id, context.pluginElement.pluginId)).for("key share");
    // Its tables first, as every agent's save takes them.
    const dataTables = await ownTables(tx, context.access.workspaceId, input.dataTables);
    const [row] = await tx
      .insert(agentsTable)
      .values({
        ...fields,
        model: fields.model ?? null,
        bundles: bundles ?? [],
        selfLearning: selfLearning ?? [],
        allTables: (dataTables ?? "all") === "all",
        id: newId("agent"),
        workspaceId: context.access.workspaceId,
        ownerId: context.actorId,
        // Made as a plugin's element: these are the plugin's values, and a later change of one is an override.
        ...(context.pluginElement
          ? {
              pluginId: context.pluginElement.pluginId,
              pluginComponent: context.pluginElement.component,
              upstream: {
                name: fields.name,
                description: fields.description ?? "",
                systemPrompt: fields.systemPrompt,
                bundles: bundles ?? [],
                dataTables: dataTables ?? "all",
                selfLearning: selfLearning ?? [],
                skillPackageIds,
                toolIds,
                consults: entries ?? [],
                consultMode: fields.consultMode ?? "disabled",
                escalateMode: fields.escalateMode ?? "disabled",
                preferAgents: fields.preferAgents ?? false,
              },
            }
          : {}),
      })
      .returning();
    await setTables(tx, row!.id, dataTables ?? "all");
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
      packageIds: skillPackageIds,
      toolIds,
      harnessRunnerId: harness.runnerId,
      permissions: toolPermissions,
      targets: context.approvedToolTargets,
    });
    await consults(tx, row!.workspaceId, row!.id, entries);
    await escalations(tx, row!.workspaceId, row!.id, people);
    // As saved: its row and its tables, read together.
    const [saved] = await agentsWithTables(tx).where(eq(agentsTable.id, row!.id));
    return saved!;
  });
  return { ...(await withPlugins(context.db, [row]))[0]!, ...(await sessionLeftOut(context.db, row.id, harness.runnerId)) };
});

/**
 * The agent's values and what each of its tools runs unasked or never, as they are: by its own choices, else by those
 * kept with its skills that bring the tool (`toolingOf`). Undefined once it is gone.
 */
async function settingsOf(tx: Tx, agentId: string) {
  const [agent] = await agentsWithTables(tx).where(eq(agentsTable.id, agentId));
  if (!agent) return undefined;
  const choices = (from: typeof agentTools | typeof agentSkillToolPermissions) =>
    tx.select({ toolId: from.toolId, unasked: from.unasked, denied: from.denied }).from(from).where(eq(from.agentId, agentId));
  const [own, brought] = [await choices(agentTools), await choices(agentSkillToolPermissions)];
  const permissions = (toolId: string) => {
    const mine = own.find((t) => t.toolId === toolId);
    const rows = mine ? [mine] : brought.filter((t) => t.toolId === toolId);
    const [unasked, denied] = [rows.flatMap((t) => t.unasked), rows.flatMap((t) => t.denied)].map((names) => [...new Set(names)]);
    // A choice kept with a skill may not hold any more (its tool changed since): the same one, made on the agent, is another.
    return { unasked, denied, own: !!mine && mine.unasked.length + mine.denied.length > 0 };
  };
  return { ...(await agentValues(tx, agent)), permissions };
}
type Settings = NonNullable<Awaited<ReturnType<typeof settingsOf>>>;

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
  const instructions = differs("systemPrompt") || (was?.own || null) !== (now?.own || null);
  const access =
    was?.mode !== now?.mode || (["skillPackageIds", "toolIds", "dataTables", "bundles", "selfLearning", "consultMode", "consults"] as const).some(differs);
  // Read once the save holds its packages: the tools they bring are its tools too.
  const packages = await tx
    .select({ id: skillPackages.id, requiredToolIds })
    .from(skillPackages)
    .where(inArray(skillPackages.id, [...before.skillPackageIds, ...after.skillPackageIds]))
    .orderBy(asc(skillPackages.id));
  const toolsOf = (s: Settings) => new Set([...s.toolIds, ...packages.flatMap((p) => (s.skillPackageIds.includes(p.id) ? p.requiredToolIds : []))]);
  const had = toolsOf(before);
  const changed = (id: string) => {
    const [was, now] = [before.permissions(id), after.permissions(id)];
    return (["unasked", "denied", "own"] as const).some((field) => !sameValue("agent", field, was[field], now[field]));
  };
  const tools = [...toolsOf(after)].filter((id) => had.has(id) && changed(id));
  const [first, ...others] = tools.map((toolId) => ({ permissions: "changed" as const, toolId }));
  return [{ ...(instructions ? { instructions: "changed" as const } : {}), ...(access ? { access: "changed" as const } : {}), ...first }, ...others];
}

const update = memberProcedure.input(AgentFields.extend({ id: z.string() })).handler(async ({ input, context }) => {
  const { id, skillPackageIds, toolIds, toolPermissions, bundles, selfLearning, consults: entries, escalations: people, ...fields } = input;
  const current = await find(context, id);
  const seen = await visible(context);
  const harness = await requireHarness(context.db, context.access.workspaceId, fields.harnessId, fields.effort);
  await guard(context.db, context.access.workspaceId, id, { name: fields.name });
  const { row, ended } = await context.db.transaction(async (tx) => {
    // First: a consult opened meanwhile is either seen by `endConsults` or sees this change.
    await lockConsults(tx, current.workspaceId);
    // Then its tables, before its row (`ownTables`).
    const dataTables = await ownTables(tx, current.workspaceId, input.dataTables);
    const [locked] = await tx
      .select({ id: agentsTable.id })
      .from(agentsTable)
      .where(and(eq(agentsTable.id, id), seen))
      .for("no key update");
    if (!locked) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
    // Read whole once held: no save changes its row or its tables meanwhile.
    const [held] = await agentsWithTables(tx).where(eq(agentsTable.id, id));
    const before = (await settingsOf(tx, id))!;
    // A write that holds only while a field is as it was read (a Stem decision).
    if (context.expectField && !sameValue("agent", context.expectField.field, before[context.expectField.field as keyof Settings], context.expectField.value))
      throw new ORPCError("CONFLICT", message("triggers.fieldChanged"));
    // A plugin's agent: what now differs from the plugin's values is the owner's override.
    const overridden = overriddenAfter("agent", held!, { ...fields, bundles, selfLearning, dataTables, skillPackageIds, toolIds, consults: entries });
    const [row] = await tx
      .update(agentsTable)
      .set({
        ...fields,
        model: fields.model ?? null,
        effort: fields.effort === undefined ? sql`case when ${agentsTable.harnessId} = ${fields.harnessId} then ${agentsTable.effort} end` : fields.effort,
        ...(bundles ? { bundles } : {}),
        ...(selfLearning ? { selfLearning } : {}),
        ...(dataTables ? { allTables: dataTables === "all" } : {}),
        overridden,
        revision: sql`${agentsTable.revision} + 1`,
      })
      .where(and(eq(agentsTable.id, id), seen))
      .returning();
    if (!row) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
    if (dataTables) await setTables(tx, id, dataTables);
    await attach(tx, {
      workspaceId: row.workspaceId,
      agentId: id,
      packageIds: skillPackageIds,
      toolIds,
      harnessRunnerId: harness.runnerId,
      permissions: toolPermissions,
      targets: context.approvedToolTargets,
    });
    await consults(tx, row.workspaceId, id, entries);
    // A person taken off, or escalation narrowed, ends nothing: a question already asked moves on at its next use.
    await escalations(tx, row.workspaceId, id, people);
    // A right taken back (an entry removed, a mode narrowed, a bundle change across `configure`) ends the consults in flight on it, at once.
    const ended = await context.engine.endConsults(tx, row.workspaceId, [id]);
    for (const changes of await changesOf(tx, before, (await settingsOf(tx, id))!)) await recordAgentUpdated(tx, calledBy(context), current, changes);
    // As saved: its row and its tables, read together.
    const [saved] = await agentsWithTables(tx).where(eq(agentsTable.id, id));
    return { row: saved!, ended };
  });
  context.engine.settled(ended);
  await context.engine.narrowSessions(id, context.db);
  return { ...(await withPlugins(context.db, [row]))[0]!, ...(await sessionLeftOut(context.db, id, harness.runnerId)) };
});

const remove = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const row = await find(context, input.id);
  await refuseOwnDelete(context.db, row.pluginId);
  await guard(context.db, context.access.workspaceId, input.id, "delete");
  if (await agentInUse(context.db, context.access.workspaceId, input.id)) {
    throw new ORPCError("CONFLICT", message("agent.workflowUses"));
  }
  // Its Jobs stay: one still going stops first, as a person's stop does (`deleteAgents`).
  const out = await context.db.transaction(async (tx) => {
    // First, as the deletion takes it: no agent is given this one to ask once those that have it are read.
    await lockConsults(tx, context.access.workspaceId);
    const recordLoss = await beforeRemoval(tx, { agents: [input.id] });
    const out = await context.engine.deleteAgents(tx, context.access.workspaceId, [input.id]);
    await recordLoss(calledBy(context));
    return out;
  });
  context.engine.settled(out);
});

const list = memberProcedure.handler(async ({ context }) => {
  const rows = await agentsWithTables(context.db)
    .where(await visible(context))
    .orderBy(asc(agentsTable.createdAt), asc(agentsTable.id));
  return withPlugins(context.db, rows);
});

const get = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  return withSkillsAndTools(context.db, await find(context, input.id));
});

/**
 * The actions of each tool the agent has (reached by URL or on a runner), with whether each is
 * Run, Ask or Off: a tool it chose as it chose it, one that only comes with its skills as
 * remembered for them (`agent_skill_tool_permissions`, for the tool's current target).
 */
const toolAsk = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const agent = await find(context, input.id);
  const rows = await context.db
    .select({ tool: toolsTable, unasked: agentTools.unasked, denied: agentTools.denied, strictTarget: agentTools.strictTarget })
    .from(agentTools)
    .innerJoin(toolsTable, eq(toolsTable.id, agentTools.toolId))
    .where(and(eq(agentTools.agentId, agent.id), eq(toolsTable.workspaceId, context.access.workspaceId), inArray(toolsTable.kind, ["http", "runner"])));
  const packages = await context.db
    .select({ id: skillPackages.id, requiredToolIds })
    .from(agentSkills)
    .innerJoin(skillPackages, eq(skillPackages.id, agentSkills.packageId))
    .where(and(eq(agentSkills.agentId, agent.id), eq(skillPackages.workspaceId, context.access.workspaceId)));
  const chosen = new Set(rows.map((r) => r.tool.id));
  const skillOnlyIds = [...new Set(packages.flatMap((p) => p.requiredToolIds))].filter((id) => !chosen.has(id));
  const skillOnly = skillOnlyIds.length
    ? await context.db
        .select()
        .from(toolsTable)
        .where(and(inArray(toolsTable.id, skillOnlyIds), eq(toolsTable.workspaceId, context.access.workspaceId), inArray(toolsTable.kind, ["http", "runner"])))
    : [];
  const remembered = skillOnly.length
    ? await context.db
        .select()
        .from(agentSkillToolPermissions)
        .where(
          and(
            eq(agentSkillToolPermissions.agentId, agent.id),
            inArray(
              agentSkillToolPermissions.toolId,
              skillOnly.map((t) => t.id),
            ),
          ),
        )
    : [];
  // Shown as sessions get them: under strict permissions, a stale Run asks.
  const strict = await strictTargets(
    context.db,
    agent.workspaceId,
    agent.id,
    [...rows.map((r) => r.tool), ...skillOnly],
    packages.map((p) => p.id),
  );
  const listed = [
    ...rows.map(({ tool, denied, ...row }) => ({ tool, unasked: heldUnasked(strict, row, tool), denied })),
    ...skillOnly.map((tool) => {
      const own = remembered.filter(
        (r) =>
          r.toolId === tool.id &&
          r.target === toolPermissionTarget(tool) &&
          packages.some((p) => p.id === r.skillPackageId && p.requiredToolIds.includes(tool.id)),
      );
      return { tool, unasked: own.flatMap((r) => heldUnasked(strict, r, tool, r.skillPackageId)), denied: own.flatMap((r) => r.denied) };
    }),
  ].sort((a, b) => a.tool.name.localeCompare(b.tool.name));
  return listed.map(({ tool, unasked, denied }) => ({
    toolId: tool.id,
    name: tool.name,
    actions: enabledActions(tool).map((a) => {
      const permission: Permission = denied.includes(a.name) ? "off" : unasked.includes(a.name) ? "run" : "ask";
      return { name: a.name, description: a.description, readOnly: a.readOnly === true, permission };
    }),
  }));
});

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
      const written = await setPermission(tx, agent.workspaceId, input);
      if (!written) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      await recordAgentUpdated(tx, calledBy(context), agent, written.changed ? { permissions: "changed", toolId: input.toolId } : {});
    });
    // A Run too: it may drop the tool's older grants, which strict permissions had stopped honouring but a running session still has.
    await context.engine.narrowSessions(input.agentId, context.db);
    return { ok: true as const };
  });

/**
 * Replaces the native plugins granted to the agent: in the container runner, its conversations
 * mount each one whole, its hooks and servers running in their worker. A manager's choice, never a
 * Job's, even an approved one's; each plugin must be one of the workspace's, read from a marketplace.
 */
const setNativePlugins = managerProcedure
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
    const seen = await visible(context);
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
        .where(and(eq(agentsTable.id, input.agentId), seen))
        .for("update");
      if (!agent) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      if (found.length !== input.pluginIds.length) throw new ORPCError("NOT_FOUND", message("plugins.notFound"));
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
    const seen = await visible(context);
    await context.db.transaction(async (tx) => {
      const [agent] = await tx
        .select({ id: agentsTable.id, builtIn: agentsTable.builtIn, cliRules: agentsTable.cliRules })
        .from(agentsTable)
        .where(and(eq(agentsTable.id, input.id), seen))
        .for("update");
      if (!agent) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      const cliRules = agent.cliRules.filter((entry) => entry.cli !== input.cli || entry.rule !== input.rule);
      await tx
        .update(agentsTable)
        .set({ cliRules })
        .where(and(eq(agentsTable.id, input.id), seen));
      await recordAgentUpdated(
        tx,
        calledBy(context),
        agent,
        cliRules.length === agent.cliRules.length ? {} : { permissions: "changed", harnessKind: input.cli },
      );
    });
    return { ok: true as const };
  });

/** The workspace's members, who an agent may be set to ask: each with whether they wrote a profile, never its text. */
const people = memberProcedure.handler(async ({ context }) =>
  (await members(context.db, context.access.workspaceId)).map(({ id, name, description }) => ({ id, name, profile: !!description })),
);

/** The person's Stem in the workspace and its chat, or null when they have none there yet. */
const assistant = memberProcedure.handler(({ context }) => findAssistant(context.db, context.actorId, context.access.workspaceId));

/**
 * The harness a person's Stem is made on when they name none: the workspace's oldest cloud harness, else its oldest
 * CLI harness whose runner is connected now, else its oldest harness (ordered and connected as `harnesses.limits` says).
 */
async function stemHarness(db: Db, hub: Pick<InitialContext["hub"], "isOnline">, workspaceId: string): Promise<string> {
  const rows = await db
    .select({ id: harnesses.id, type: harnesses.type, runnerId: harnesses.runnerId, revokedAt: runners.revokedAt })
    .from(harnesses)
    .leftJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(eq(harnesses.workspaceId, workspaceId))
    .orderBy(asc(harnesses.createdAt), asc(harnesses.id));
  const connected = (r: (typeof rows)[number]) => !!r.runnerId && r.revokedAt === null && hub.isOnline(r.runnerId);
  const pick = rows.find((r) => r.type === "cloud") ?? rows.find(connected) ?? rows[0];
  if (!pick) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
  return pick.id;
}

/**
 * Makes the person's Stem in the workspace on this harness (none named: `stemHarness`), or gives the one there
 * is (as it is, on its own harness).
 */
const ensure = memberProcedure.input(z.object({ harnessId: z.string().optional() })).handler(async ({ input, context }) => {
  const harnessId = input.harnessId ?? (await stemHarness(context.db, context.hub, context.access.workspaceId));
  await requireHarness(context.db, context.access.workspaceId, harnessId);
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
 * Whether someone else changed the agent since the person last started a conversation with it (`changedForNew`), for the conversation they
 * are about to start on it: on the harness they picked if any, from the chat trigger it starts from (left out, the one the
 * agent opens on). Polled by a new conversation's page.
 */
const changed = memberProcedure
  .use(notJob)
  .input(z.object({ agentId: z.string().max(64), harnessId: z.string().max(64).optional(), triggerId: z.string().max(64).optional() }))
  .handler(async ({ input, context }) => {
    const agent = await find(context, input.agentId);
    const [trigger] = input.triggerId
      ? await context.db
          .select({ id: triggers.id })
          .from(triggers)
          .where(and(eq(triggers.id, input.triggerId), eq(triggers.agentId, agent.id)))
      : await firstChatTrigger(context.db, agent.id);
    if (input.triggerId && !trigger) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
    return changedForNew(context.db, agent, context.actorId, { harnessId: input.harnessId, triggerId: trigger?.id });
  });

export const agents = {
  create,
  update,
  delete: remove,
  list,
  get,
  people,
  toolAsk,
  setToolPermission,
  setNativePlugins,
  nativePlugins,
  cliRules,
  removeCliRule,
  assistant,
  ensureAssistant: ensure,
  chat,
  changed,
};
