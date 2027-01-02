import { and, eq, gt, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { PLUGIN_MANIFESTS } from "@dispand/runner-protocol";
import { savedPermissions, strictTargets } from "../agents/tool-ask.ts";
import { ACCESS_ITEMS, type ArchiveFile, type ArchiveModel, type ArchiveRow } from "../archive/format.ts";
import { inCode } from "../archive/ids.ts";
import type { SetupModel, SetupRecord } from "../archive/setup.ts";
import { type Repair, unopened } from "../archive/repairs.ts";
import type { Cell } from "../data/fields.ts";
import * as db from "../db/schema.ts";
import { withoutCredentials } from "../harnesses/model.ts";
import { isBuilt } from "../pages/built.ts";
import { apiKeyAad } from "../harnesses/cloud.ts";
import { agentsWithTables } from "../platform/rights.ts";
import { SecretError } from "../secrets.ts";
import { openState } from "../tools/oauth-store.ts";
import { headerAad, originOf, splitSecretUrl, urlAad } from "../tools/store.ts";
import { signingSecretAad } from "../triggers/signatures.ts";
import { type DoneWhen, JOB, type TriggerConfig, withoutDecider } from "../triggers/model.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { again, all, pagesOf, type Raw, recordsOf, rowsOf } from "./cursor.ts";
import type { Names } from "./names.ts";
import { namedPeople, present, type Source, within } from "./scope.ts";

// A workspace's data and setup as the archive's writer takes them (`archive/setup.ts`), each thing by its number in the export.
// What a record names that is gone is null, or left out of its list; cells are given as they are stored.

type Bytes = ArchiveFile["bytes"];

const FILES_ORDER = [db.attachments.createdAt, db.attachments.id];
/** The workspace's own files, a page at a time. */
export const attachmentsOf = ({ tx, workspaceId }: Source) =>
  pagesOf(tx, db.attachments, { where: eq(db.attachments.workspaceId, workspaceId), order: FILES_ORDER });

/** Gives the id of each row of `table` that `where` keeps, in order. */
export const numberedIn = (table: PgTable & { id: unknown }, where: SQL, order: (SQL | PgColumn)[]) =>
  sql`select ${table.id} as id from ${table} where ${where} order by ${sql.join(order, sql`, `)}`;

/** The things the setup holds whole, numbered in the order they were made. */
export async function numberSetup(at: Source, names: Names) {
  const { tx, workspaceId: w } = at;
  const in_ = within(at);
  const numbered = async <T extends { id: string }>(kind: Parameters<Names["add"]>[0], rows: AsyncIterable<T>): Promise<T[]> => {
    const found = await all(rows);
    for (const { id } of found) names.add(kind, id);
    return found;
  };
  const people = await numbered("people", rowsOf(tx, db.user, { where: sql`${db.user.id} in (${namedPeople(at)})`, order: [db.user.createdAt, db.user.id] }));
  const teams = await numbered("teams", rowsOf(tx, db.teams, { where: eq(db.teams.workspaceId, w), order: [db.teams.createdAt, db.teams.id] }));
  const tables = await numbered("tables", rowsOf(tx, db.tables, { where: eq(db.tables.workspaceId, w), order: [db.tables.createdAt, db.tables.id] }));
  const fields = await numbered(
    "fields",
    rowsOf(tx, db.fields, { where: in_.table(db.fields.tableId), order: [db.fields.tableId, db.fields.position, db.fields.id] }),
  );
  await names.number(tx, "files", numberedIn(db.attachments, eq(db.attachments.workspaceId, w), FILES_ORDER));
  const runners = await numbered("runners", rowsOf(tx, db.runners, { where: eq(db.runners.workspaceId, w), order: [db.runners.createdAt, db.runners.id] }));
  const harnesses = await numbered(
    "harnesses",
    rowsOf(tx, db.harnesses, { where: eq(db.harnesses.workspaceId, w), order: [db.harnesses.createdAt, db.harnesses.id] }),
  );
  const marketplaces = await numbered(
    "marketplaces",
    rowsOf(tx, db.marketplaces, { where: eq(db.marketplaces.workspaceId, w), order: [db.marketplaces.createdAt, db.marketplaces.id] }),
  );
  const plugins = await numbered("plugins", rowsOf(tx, db.plugins, { where: eq(db.plugins.workspaceId, w), order: [db.plugins.installedAt, db.plugins.id] }));
  const tools = await numbered("tools", rowsOf(tx, db.tools, { where: eq(db.tools.workspaceId, w), order: [db.tools.createdAt, db.tools.id] }));
  // As the product reads them, for the marks of what was allowed with each.
  const toolRows = await tx.select().from(db.tools).where(eq(db.tools.workspaceId, w));
  const packages = await numbered(
    "skills",
    rowsOf(tx, db.skillPackages, { where: eq(db.skillPackages.workspaceId, w), order: [db.skillPackages.createdAt, db.skillPackages.id] }),
  );
  const scopes = new Map((await agentsWithTables(tx).where(eq(db.agents.workspaceId, w))).map((a) => [a.id, a.dataTables]));
  const agents = await numbered("agents", rowsOf(tx, db.agents, { where: eq(db.agents.workspaceId, w), order: [db.agents.createdAt, db.agents.id] }));
  const triggers = await numbered(
    "triggers",
    rowsOf(tx, db.triggers, { where: in_.agent(db.triggers.agentId), order: [db.triggers.createdAt, db.triggers.id] }),
  );
  const workflows = await numbered(
    "workflows",
    rowsOf(tx, db.workflows, {
      where: and(eq(db.workflows.workspaceId, w), isNull(db.workflows.archivedAt)),
      order: [db.workflows.createdAt, db.workflows.id],
    }),
  );
  const pages = await numbered("pages", rowsOf(tx, db.pages, { where: and(eq(db.pages.workspaceId, w), isBuilt), order: [db.pages.createdAt, db.pages.id] }));
  // Numbered, as those held for someone who hasn't accepted yet come after them (`held.ts`).
  const grants = await numbered(
    "grants",
    rowsOf(tx, db.accessGrants, { where: eq(db.accessGrants.workspaceId, w), order: [db.accessGrants.createdAt, db.accessGrants.id] }),
  );
  const memories = await numbered(
    "memories",
    rowsOf(tx, db.memories, { where: and(eq(db.memories.workspaceId, w), sql`${db.memories.scope} <> 'person'`), order: [db.memories.id] }),
  );
  const budgets = await numbered(
    "budgets",
    rowsOf(tx, db.spendingLimits, { where: and(eq(db.spendingLimits.workspaceId, w), isNull(db.spendingLimits.endsAt)), order: [db.spendingLimits.id] }),
  );
  return {
    ...{ people, teams, tables, fields, runners, harnesses, marketplaces, plugins, tools, packages, agents, scopes, triggers, workflows, pages },
    ...{ grants, memories, budgets, toolRows },
  };
}
export type SetupRows = Awaited<ReturnType<typeof numberSetup>>;

/** A definition, the ids of its steps each where a step of its type has one; null for what is gone. */
export const definitionOf =
  (names: Names) =>
  (def: WorkflowDef): SetupRecord<"workflows">["def"] => {
    const { its, field } = names;
    const step = (s: WorkflowDef["steps"][number]) => ({
      ...s,
      ...("agentId" in s ? { agentId: its("agents", s.agentId) } : {}),
      ...("toolId" in s ? { toolId: its("tools", s.toolId) } : {}),
      ...("tableId" in s ? { tableId: its("tables", s.tableId) } : {}),
      ...(s.type === "data" && "inputs" in s ? { inputs: s.inputs.map((i) => ({ ...i, fieldId: field(i.fieldId) })) } : {}),
      ...("filters" in s ? { filters: s.filters.map((f) => ({ ...f, fieldId: field(f.fieldId) })) } : {}),
    });
    const { trigger } = def;
    const started = "agentId" in trigger.field ? { ...trigger.field, agentId: its("agents", trigger.field.agentId) } : trigger.field;
    return { ...def, trigger: { ...trigger, field: started }, steps: def.steps.map(step) } as never;
  };

/** What every kind's records are made with. */
function groundOf(at: Source, rows: SetupRows, names: Names) {
  const { tx, workspaceId: w } = at;
  const { its, those, field } = names;
  /** Of what is there. */
  const id = (kind: Parameters<Names["find"]>[0], of: string) => names.find(kind, of)!;
  const conditionsOf = (conditions: DoneWhen["rowMeets"]) =>
    conditions?.map(({ fieldId, op, value }) => ({ fieldId: its("fields", fieldId), op, value: value ?? null })) ?? null;
  const configOf = (config: TriggerConfig): SetupRecord<"triggers">["config"] => {
    if (config.kind === "poll")
      return { ...config, toolId: its("tools", config.toolId), arguments: JSON.stringify(config.arguments), continuation: config.continuation ?? null };
    if (config.kind !== "primitive") return config;
    if (config.tableId === JOB) return { kind: "job", operations: config.operations as never };
    return {
      ...{ kind: "primitive", tableId: its("tables", config.tableId), operations: config.operations as never },
      ...{ fieldIds: config.fields?.map(field) ?? null, conditions: conditionsOf(config.conditions) },
      take: config.take ? { byPriority: !!config.take.priorityFieldId, priorityFieldId: its("fields", config.take.priorityFieldId) } : null,
    };
  };
  const checkOf = (check: DoneWhen | null): SetupRecord<"triggers">["doneWhen"] =>
    check && {
      ...{ wroteIn: check.wroteIn === undefined ? null : { tableId: its("tables", check.wroteIn) }, rowMeets: conditionsOf(check.rowMeets) },
      passes: check.passes ? withoutDecider(check.passes) : null,
    };
  /** What an element of a plugin keeps of it, its values as `read` gives them. */
  const kept = (
    row: { pluginId: string | null; pluginComponent: string | null; upstream: Record<string, unknown> | null; overridden: string[] },
    read: Record<string, (value: never) => unknown> = {},
  ) =>
    row.pluginId === null
      ? null
      : ({
          ...{ pluginId: id("plugins", row.pluginId), component: row.pluginComponent, overridden: row.overridden },
          upstream: row.upstream && Object.fromEntries(Object.entries(row.upstream).map(([key, value]) => [key, read[key]?.(value as never) ?? value])),
        } as never);
  const scope = (list: "all" | string[]) => (list === "all" ? list : those("tables", list));
  /** The lists of a link table, by who has them. */
  const listed = (links: { of: string; to: string }[]) => (of: string) => links.filter((l) => l.of === of).map((l) => l.to);
  return { at, tx, w, in_: within(at), rows, names, its, those, field, id, definition: definitionOf(names), configOf, checkOf, kept, scope, listed };
}
type Ground = ReturnType<typeof groundOf>;

/** The limits set on a plan's windows, by the window's key. */
export const capsOf = (caps: Record<string, number> = {}) => Object.entries(caps).map(([window, percent]) => ({ window, percent }));

/** Who is in the workspace or named by it, whom it invited, and its settings. */
async function peopleKinds(g: Ground) {
  const { at, tx, w, id, its } = g;
  const { people } = g.rows;
  const [workspace] = await tx.select().from(db.workspaces).where(eq(db.workspaces.id, w));
  const [settings] = await tx.select().from(db.workspaceSettings).where(eq(db.workspaceSettings.workspaceId, w));
  const members = new Map((await tx.select().from(db.workspaceMembers).where(eq(db.workspaceMembers.workspaceId, w))).map((m) => [m.userId, m.role]));
  const inOrganization = new Map(
    (await tx.select().from(db.organizationMembers).where(eq(db.organizationMembers.organizationId, at.organizationId))).map((m) => [m.userId, m.role]),
  );
  const invitations = await all(
    // An expired one stays behind: a load would send it again with a new link.
    rowsOf(tx, db.workspaceInvitations, {
      where: and(eq(db.workspaceInvitations.workspaceId, w), gt(db.workspaceInvitations.expiresAt, sql`now()`)),
      order: [db.workspaceInvitations.id],
    }),
  );
  const tokens = new Map<string, string[]>();
  const live = and(eq(db.accessTokens.workspaceId, w), gt(db.accessTokens.endsAt, sql`now()`));
  for (const t of await tx
    .select({ userId: db.accessTokens.userId, name: db.accessTokens.name })
    .from(db.accessTokens)
    .where(live)
    .orderBy(db.accessTokens.name))
    tokens.set(t.userId, [...(tokens.get(t.userId) ?? []), t.name]);
  const { teamMembers } = db;
  // As the product reads them: only who can open the workspace now.
  const membersOf = g.listed(
    await tx
      .select({ of: teamMembers.teamId, to: teamMembers.userId })
      .from(teamMembers)
      .where(and(g.in_.team(teamMembers.teamId), sql`${teamMembers.userId} in (${present(at)})`))
      .orderBy(teamMembers.userId),
  );
  const { teamPermissions } = db;
  const held = g.listed(
    await tx.select({ of: teamPermissions.teamId, to: teamPermissions.permission }).from(teamPermissions).where(g.in_.team(teamPermissions.teamId)),
  );
  return {
    teams: g.rows.teams.map((t) => ({
      ...t,
      id: id("teams", t.id),
      memberIds: g.those("people", membersOf(t.id)),
      // In code-unit order, as the archive keeps them.
      permissions: (held(t.id) as db.Permission[]).sort((a, b) => (a < b ? -1 : 1)),
    })),
    people: people.map((p) => ({
      ...{ id: id("people", p.id), name: p.name, email: p.email, description: p.description },
      ...{ role: members.get(p.id) ?? null, organizationRole: inOrganization.get(p.id) ?? null },
      ...{ emailVerified: p.emailVerified, image: p.image, language: p.language as "en" | "fr" | null, lastHere: p.lastWorkspaceId === w },
      archived: p.archivedAt === null ? null : { at: p.archivedAt, here: p.archivedBy === at.organizationId },
      tokens: tokens.get(p.id) ?? [],
      ...{ createdAt: p.createdAt, updatedAt: p.updatedAt },
    })),
    invitations: invitations.map((i, n) => ({
      ...{ id: `in${n + 1}`, email: i.email, role: i.role, inviterId: id("people", i.inviterId), expiresAt: i.expiresAt },
      ...(i.fromPage ? { fromPage: true as const } : {}),
    })),
    settings:
      settings || workspace!.budgetsSince || workspace!.automationsHeldAt
        ? [
            {
              ...{ id: "st1", checkpoint: settings?.checkpoint ?? 100, strictPermissions: settings?.strictPermissions ?? false },
              ...{ budgetTimeZone: settings?.budgetTimeZone ?? null, budgetsSince: workspace!.budgetsSince?.toISOString() ?? null },
              releaseNotesById: its("people", settings?.releaseNotesBy),
              ...{ automationsHeldAt: workspace!.automationsHeldAt?.toISOString() ?? null, automationsHeldById: its("people", workspace!.automationsHeldBy) },
            },
          ]
        : [],
    workspace: workspace!.name,
  };
}

/** Where its models, plugins and tools come from. */
async function sourceKinds(g: Ground) {
  const { tx, in_, its, id, kept } = g;
  const { tables, fields, runners, harnesses, marketplaces, tools } = g.rows;
  const prices = await tx.select().from(db.modelPrices).where(in_.harness(db.modelPrices.harnessId)).orderBy(db.modelPrices.harnessId, db.modelPrices.model);
  return {
    runners: runners.map((r) => ({
      ...{ id: id("runners", r.id), ownerId: its("people", r.ownerId), name: r.name, lastSeq: r.lastSeq },
      planCaps: { "claude-code": capsOf(r.planCaps["claude-code"]), codex: capsOf(r.planCaps.codex) },
      ...{ createdAt: r.createdAt, revokedAt: r.revokedAt },
    })),
    harnesses: harnesses.map(
      (h) =>
        ({
          ...{ ...h, id: id("harnesses", h.id), ownerId: its("people", h.ownerId), runnerId: its("runners", h.runnerId) },
          ...{ baseUrl: h.baseUrl && withoutCredentials(h.baseUrl), systemPrompt: h.systemPrompt ?? "" },
        }) as never,
    ),
    marketplaces: marketplaces.map((m) => ({ ...m, id: id("marketplaces", m.id), ownerId: its("people", m.ownerId) })),
    pluginTables: tables
      .filter((t) => t.pluginId !== null)
      .map((t, i) => ({
        ...{ id: `pt${i + 1}`, pluginId: id("plugins", t.pluginId!), tableId: id("tables", t.id), component: t.pluginComponent, definition: t.definition },
        fields: fields.filter((f) => f.tableId === t.id && f.pluginField).map((f) => ({ fieldId: id("fields", f.id), name: f.pluginField! })),
      })),
    tools: tools.map(
      (t) =>
        ({
          ...{ ...t, id: id("tools", t.id), ownerId: its("people", t.ownerId), runnerId: its("runners", t.runnerId), catalog: t.catalogId, plugin: kept(t) },
          signedInById: its("people", t.signedInBy),
          connectedById: its("people", t.connectedBy),
          actions: t.actions.map(({ inputSchema, outputSchema, ...action }) => ({
            ...{ ...action, inputSchema: JSON.stringify(inputSchema) },
            ...(outputSchema === undefined ? {} : { outputSchema: JSON.stringify(outputSchema) }),
          })),
        }) as never,
    ),
    prices: prices.map((p, n) => ({
      ...{ id: `pr${n + 1}`, harnessId: id("harnesses", p.harnessId), model: p.model, setById: its("people", p.setBy) },
      rates: p.free ? null : { input: p.inputMicros!, output: p.outputMicros!, cacheRead: p.cacheReadMicros!, cacheWrite: p.cacheWriteMicros! },
    })),
  };
}

/** What each agent may do with its tools' actions. */
async function decisionsOf(g: Ground) {
  const { tx, w, id } = g;
  const { agents } = g.rows;
  /** An agent's Runs, whether each is still for the agent and the tool as they are here. */
  const decisions: SetupModel["decisions"] = [];
  for (const agent of agents) {
    const saved = await tx
      .select()
      .from(db.agentToolDecisions)
      .where(eq(db.agentToolDecisions.agentId, agent.id))
      .orderBy(db.agentToolDecisions.toolId, db.agentToolDecisions.action);
    const strict = saved.some((d) => d.strictTarget !== null) ? await strictTargets(tx, w, agent.id, g.rows.toolRows) : null;
    // Whether each action's limits still hold, as the product reads them: ended ones go ended, never as limits that let a call run.
    const now = saved.some((d) => d.limits !== null) ? await savedPermissions(tx, { workspaceId: w, agentId: agent.id, toolRows: g.rows.toolRows }) : null;
    for (const d of saved) {
      const tool = g.rows.toolRows.find((t) => t.id === d.toolId)!;
      const holds = d.strictTarget !== null && strict?.(tool) === d.strictTarget;
      const of = { agentId: id("agents", d.agentId), toolId: id("tools", d.toolId), action: d.action };
      const limits = d.limits && now?.get(d.toolId)?.limits.get(d.action);
      const kept = d.limits && { runWhen: d.limits.runWhen, neverWhen: d.limits.neverWhen, ended: limits ? limits.ended : ("tool" as const) };
      decisions.push({ id: `d${decisions.length + 1}`, ...of, decision: d.decision, strict: holds, limits: kept });
    }
  }
  return decisions;
}

/** The agents and what starts them. */
async function agentKinds(g: Ground) {
  const { tx, in_, its, those, id, configOf, checkOf, kept, scope, listed } = g;
  const { agents, triggers } = g.rows;
  const { agentSkills, agentTools, agentConsults, agentEscalations, agentNativePlugins, agentTables } = db;
  const skillsOf = listed(
    await tx
      .select({ of: agentSkills.agentId, to: agentSkills.packageId })
      .from(agentSkills)
      .where(in_.agent(agentSkills.agentId))
      .orderBy(agentSkills.packageId),
  );
  const toolsOf = listed(
    await tx.select({ of: agentTools.agentId, to: agentTools.toolId }).from(agentTools).where(in_.agent(agentTools.agentId)).orderBy(agentTools.toolId),
  );
  const consultsOf = listed(
    await tx
      .select({ of: agentConsults.agentId, to: agentConsults.consultedId })
      .from(agentConsults)
      .where(in_.agent(agentConsults.agentId))
      .orderBy(agentConsults.consultedId),
  );
  const escalationsOf = listed(
    await tx
      .select({ of: agentEscalations.agentId, to: agentEscalations.userId })
      .from(agentEscalations)
      .where(in_.agent(agentEscalations.agentId))
      .orderBy(agentEscalations.userId),
  );
  const nativeOf = listed(
    await tx
      .select({ of: agentNativePlugins.agentId, to: agentNativePlugins.pluginId })
      .from(agentNativePlugins)
      .where(in_.agent(agentNativePlugins.agentId))
      .orderBy(agentNativePlugins.pluginId),
  );
  const given = await tx
    .select({ of: agentTables.agentId, to: agentTables.tableId, name: agentTables.templateName })
    .from(agentTables)
    .where(and(in_.agent(agentTables.agentId), isNotNull(agentTables.templateName)))
    .orderBy(agentTables.tableId);
  const givenOf = (of: string) => given.filter((g) => g.of === of).flatMap((g) => those("tables", [g.to]).map((tableId) => ({ tableId, name: g.name! })));
  return {
    agents: agents.map((a) => ({
      ...{ ...a, id: id("agents", a.id), ownerId: its("people", a.ownerId), harnessId: id("harnesses", a.harnessId) },
      dataTables: scope(g.rows.scopes.get(a.id)!),
      ...{ skillPackageIds: those("skills", skillsOf(a.id)), toolIds: those("tools", toolsOf(a.id)), consults: those("agents", consultsOf(a.id)) },
      ...{ escalations: those("people", escalationsOf(a.id)), nativePluginIds: those("plugins", nativeOf(a.id)) },
      modelRule: a.modelRule && { ...a.modelRule, harnessIds: a.modelRule.harness.map((h) => its("harnesses", h)) },
      plugin: a.pluginId === null ? null : { pluginId: id("plugins", a.pluginId), component: a.pluginComponent, tables: givenOf(a.id) },
    })),
    triggers: triggers.map((t) => ({
      ...{ ...t, id: id("triggers", t.id), ownerId: its("people", t.ownerId), agentId: id("agents", t.agentId), changedById: its("people", t.changedBy) },
      heldById: its("people", t.heldBy),
      webhookFiltered: Object.entries(t.webhookFiltered).map(([name, { count, at }]) => ({ name, count, at })),
      ...{ config: configOf(t.config), doneWhen: checkOf(t.doneWhen), plugin: kept(t, { config: configOf, doneWhen: checkOf }) },
      pollCursor: t.pollCursor && {
        lastPoll: t.pollCursor.lastPoll,
        startedAt: t.pollCursor.startedAt,
        nextPage: t.pollCursor.token,
        cutShort: t.pollCursor.cutShort ?? 0,
        tokenLost: t.pollCursor.tokenLost ?? null,
      },
    })),
    decisions: await decisionsOf(g),
  };
}

/** The workflows, the shared pages and memory, and the budgets. */
async function workKinds(g: Ground) {
  const { tx, w, in_, its, those, id, names, definition } = g;
  const { workflows, pages } = g.rows;
  const schedules = new Map(
    (await all(rowsOf(tx, db.schedules, { where: in_.workflow(db.schedules.workflowId), order: [db.schedules.workflowId] }))).map((s) => [s.workflowId, s]),
  );
  const versions = new Map(
    (
      await all(
        rowsOf(tx, db.workflowVersions, {
          where: sql`(${db.workflowVersions.workflowId}, ${db.workflowVersions.version}) in (select id, current_version from ${db.workflows} where ${eq(db.workflows.workspaceId, w)} and ${isNull(db.workflows.archivedAt)})`,
          order: [db.workflowVersions.workflowId],
        }),
      )
    ).map((v) => [v.workflowId, v]),
  );
  const approvals = await all(
    rowsOf(tx, db.pageVersions, { where: in_.page(db.pageVersions.pageId), order: [db.pageVersions.pageId, db.pageVersions.version] }),
  );
  // Its code may name rows.
  const codes = new Map(
    approvals.map((v) => [
      v,
      v.code.replaceAll(/\b(?:tbl|fld|row)_\w+/g, (named) => {
        const found = names.find(["tables", "fields", "rows"], named);
        return found ? inCode(found) : named;
      }),
    ]),
  );
  return {
    workflows: workflows.map((flow) => {
      const { def, ownerId } = versions.get(flow.id)!;
      const schedule = schedules.get(flow.id);
      return {
        ...{
          id: id("workflows", flow.id),
          ownerId: its("people", flow.ownerId),
          access: flow.access,
          name: flow.name,
          version: flow.currentVersion,
          savedById: its("people", ownerId),
        },
        def: definition(def),
        schedule: schedule
          ? {
              ...{ ownerId: its("people", schedule.ownerId), enabled: schedule.enabled, workspaceKey: schedule.workspaceKey },
              ...{ nextFireAt: schedule.nextFireAt, lastCheckedAt: schedule.lastCheckedAt },
            }
          : null,
      };
    }),
    pages: pages.map((p) => ({
      ...{ id: id("pages", p.id), ownerId: its("people", p.ownerId), access: p.access, title: p.title, createdAt: p.createdAt },
      approvals: approvals
        .filter((v) => v.pageId === p.id)
        .map((v) => ({
          version: v.version,
          code: codes.get(v)!,
          // A thing a power named that is gone since takes its name off, and a power left naming nothing goes: it does less, never more.
          powers: Object.fromEntries(
            Object.entries(v.powers).flatMap(([power, on]): [string, unknown][] => {
              if (power === "switchTriggers" && typeof on === "object" && !Array.isArray(on)) {
                const { triggers = [], agents = [] } = on as { triggers?: string[]; agents?: string[] };
                const kept = { triggers: those("triggers", triggers), agents: those("agents", agents) };
                const named = Object.fromEntries(Object.entries(kept).filter(([, ids]) => ids.length > 0));
                return Object.keys(named).length > 0 ? [[power, named]] : [];
              }
              if (power === "installPlugins" && typeof on === "object" && !Array.isArray(on)) {
                const kept = (on as { plugins: { marketplaceId: string }[] }).plugins.flatMap((p) =>
                  those("marketplaces", [p.marketplaceId]).map((marketplaceId) => ({ ...p, marketplaceId })),
                );
                return kept.length > 0 ? [[power, { plugins: kept }]] : [];
              }
              if (power === "askApproval" && typeof on === "object" && !Array.isArray(on)) {
                const { to, changes } = on as { to: string[]; changes: Record<string, "all" | string[]> };
                const asked = Object.entries(changes).flatMap(([change, tables]): [string, unknown][] => {
                  const kept = tables === "all" ? tables : those("tables", tables);
                  return kept.length === 0 ? [] : [[change, kept]];
                });
                // Its teams travel apart from its people (`teams`), each by the archive's id of its kind.
                const people = those(
                  "people",
                  to.filter((id) => !id.startsWith("team_")),
                );
                const teams = those(
                  "teams",
                  to.filter((id) => id.startsWith("team_")),
                );
                const ask = { to: people, ...(teams.length > 0 ? { teams } : {}), changes: Object.fromEntries(asked) };
                return people.length + teams.length > 0 && asked.length > 0 ? [[power, ask]] : [];
              }
              const kind = power === "startAgents" ? "triggers" : power === "startWorkflows" ? "workflows" : "tables";
              const mapped = Array.isArray(on) ? those(kind, on) : on;
              return Array.isArray(mapped) && mapped.length === 0 ? [] : [[power, mapped]];
            }),
          ),
          ...{ agentId: its("agents", v.agentId), approvedById: its("people", v.approvedBy), approvedAt: v.createdAt },
        })),
    })),
    // An item not in the copy is a gone id: loaded, the grant names nothing.
    grants: g.rows.grants.map((a) => ({
      ...{ id: id("grants", a.id), item: { kind: a.itemType, id: names.named(ACCESS_ITEMS[a.itemType], a.itemId) } },
      subject: a.userId
        ? { kind: "person" as const, personId: id("people", a.userId) }
        : a.teamId
          ? { kind: "team" as const, teamId: id("teams", a.teamId) }
          : { kind: "everyone" as const },
      ...{ level: a.level, createdAt: a.createdAt },
    })),
    memories: g.rows.memories.map((m) => ({
      ...{ ...m, id: id("memories", m.id), ownerId: its("people", m.ownerId), tableId: its("tables", m.tableId), agentId: its("agents", m.agentId) },
      writtenBy: m.author.type === "agent" ? { agentId: its("agents", m.author.agentId), configure: m.author.configure } : null,
    })),
    budgets: g.rows.budgets.map((b) => ({
      ...{ id: id("budgets", b.id), kind: b.kind, period: b.period, cents: b.amountCents, setById: its("people", b.setBy) },
      ...{ agentId: its("agents", b.agentId), triggerId: its("triggers", b.triggerId) },
    })),
  };
}

/** Files the archive makes of what the database holds: a skill's, a plugin's. */
function packer(g: Ground) {
  const { tx, names } = g;
  const made: ArchiveFile[] = [];
  /** The files of `owner`, each one's content read as its turn comes. */
  const packaged = async (table: typeof db.skillFiles | typeof db.skillFileUpstream | typeof db.pluginNativeFiles, owner: string) => {
    const key = "packageId" in table ? table.packageId : table.pluginId;
    const listed = await tx
      .select({
        path: table.path,
        size: sql<number>`octet_length(${table.content})`.mapWith(Number),
        print: sql<string>`encode(sha256(${table.content}), 'hex')`,
      })
      .from(table)
      .where(eq(key, owner))
      .orderBy(table.path);
    return listed.map(({ path, size, print }) => {
      const bytes: Bytes = again(async function* () {
        const [file] = await tx
          .select({ content: table.content })
          .from(table)
          .where(and(eq(key, owner), eq(table.path, path)));
        yield new Uint8Array(file!.content);
      });
      return { path, print, file: { name: path.split("/").at(-1)!, size, bytes } };
    });
  };
  type Packaged = Awaited<ReturnType<typeof packaged>>;
  const keep = (list: Packaged, same: Map<string, string> = new Map()) =>
    list.map(({ path, print, file }) => {
      // The one its owner left alone is one file of the archive, named in both lists.
      const known = same.get(`${path}\0${print}`);
      const fileId = known ?? `a${names.count("files") + made.length + 1}`;
      if (!known) made.push({ id: fileId, ownerId: null, jobId: null, mediaType: "application/octet-stream", ...file });
      same.set(`${path}\0${print}`, fileId);
      return { path, fileId };
    });
  return { made, packaged, keep };
}

/** The plugins, with the files that aren't read again where they came from. */
async function pluginsOf(g: Ground, { packaged, keep }: ReturnType<typeof packer>) {
  const { its, id, names } = g;
  const { marketplaces, plugins } = g.rows;
  const found: SetupModel["plugins"] = [];
  for (const p of plugins) {
    /** The key of the definition each was made from. */
    const from = new Map(Object.entries(p.created.from ?? {}).map(([key, made]) => [made, key]));
    const list = (kind: (typeof db.CREATED_KINDS)[number]) =>
      (p.created[kind] ?? []).flatMap((made) => {
        const found = names.find(`${kind}s`, made);
        return found ? [{ [`${kind}Id`]: found, from: from.get(made) ?? null } as never] : [];
      });
    const common = {
      ...{ id: id("plugins", p.id), ownerId: its("people", p.ownerId), name: p.name, description: p.description },
      created: { tables: list("table"), fields: list("field"), agents: list("agent"), triggers: list("trigger"), tools: list("tool") },
    };
    if (p.source === "generated") {
      found.push({ ...common, source: "generated", drafts: p.definitions.agents });
      continue;
    }
    const marketplace = marketplaces.find((m) => m.id === p.marketplaceId)!;
    const installed = {
      ...common,
      marketplaceId: id("marketplaces", marketplace.id),
      entryName: p.entryName!,
      url: p.url!,
      sha: p.sha!,
      ...{ version: p.version, community: p.community },
      ...{ contentDigest: p.contentDigest, autoUpdateById: its("people", p.autoUpdateBy), updatedAt: p.updatedAt },
    };
    if (marketplace.kind === "well-known") {
      // As a session mounts them: its skills' package keeps the site's own (`skill_file_upstream`), and the plugin itself none.
      const files = [];
      for (const s of g.rows.packages) if (s.pluginId === p.id) files.push(...(await packaged(db.skillFileUpstream, s.id)));
      found.push({ ...installed, source: "site", files: keep(files) });
      continue;
    }
    const { skills, manifest } = marketplace.entries.find((e) => e.name === p.entryName) ?? {};
    // Where the approved native files are read again; the files themselves once the plugin moved on without them.
    const native =
      p.nativeSha === p.sha
        ? { url: p.url, root: p.nativeRoot, files: [] }
        : { url: null, root: null, files: p.nativeSha ? keep(await packaged(db.pluginNativeFiles, p.id)) : [] };
    found.push({
      ...{ ...installed, source: "git", root: p.nativeRoot, templates: p.definitions.agents, pending: Object.values(p.definitions.pending ?? {}) },
      entry: skills || manifest ? { ...(skills ? { skills } : {}), ...(manifest ? { manifest: JSON.stringify(manifest) } : {}) } : null,
      native:
        p.nativeSha && p.nativeDigest
          ? { sha: p.nativeSha, digest: p.nativeDigest, scanDigest: p.nativeScanDigest, ...native, manifests: PLUGIN_MANIFESTS }
          : null,
    });
  }
  return found;
}

/** The skills, with their files. */
async function skillsOf(g: Ground, { packaged, keep }: ReturnType<typeof packer>) {
  const { tx, in_, its, those, id, listed } = g;
  const { packages } = g.rows;
  const { skillPackageTools } = db;
  const requiredBy = listed(
    await tx
      .select({ of: skillPackageTools.packageId, to: skillPackageTools.toolId })
      .from(skillPackageTools)
      .where(in_.skill(skillPackageTools.packageId))
      .orderBy(skillPackageTools.toolId),
  );
  const found: SetupModel["skills"] = [];
  for (const s of packages) {
    // Each install has its own built-in skill: only that one travels without its files.
    const [files, upstream] = s.builtIn ? [[], []] : [await packaged(db.skillFiles, s.id), await packaged(db.skillFileUpstream, s.id)];
    const same = new Map<string, string>();
    found.push({
      ...{
        ...s,
        id: id("skills", s.id),
        ownerId: its("people", s.ownerId),
        pluginId: its("plugins", s.pluginId),
        requiredToolIds: those("tools", requiredBy(s.id)),
      },
      files: keep(files, same),
      upstream: keep(upstream, same),
    });
  }
  return found;
}

/** What `open` gives, which is left out as `leave` says when no key of the install opens it any more: the product goes on, and asks for it again. */
export function openedOr<T>(open: () => T, leave: () => void): T | undefined {
  try {
    return open();
  } catch (err) {
    if (!(err instanceof SecretError)) throw err;
    leave();
    return undefined;
  }
}

/** The secrets, opened: they go into the encrypted archive and nowhere else. One that no key opens is left out, and said. */
function secretsOf(g: Ground): { secrets: SetupModel["secrets"]; leftOut: Repair[] } {
  const { at, id } = g;
  const { runners, harnesses, tools, triggers } = g.rows;
  // Each opened from its seal: the writer puts them in the `secrets/` folder alone.
  type Secret = SetupModel["secrets"][number];
  type Without<T> = T extends unknown ? Omit<T, "id"> : never;
  const opened: Without<Secret>[] = [];
  const leftOut: Repair[] = [];
  const open = (sealed: string, aad: string, ...of: Parameters<typeof unopened>) =>
    openedOr(
      () => at.secrets.open(sealed, aad),
      () => leftOut.push(unopened(...of)),
    );
  for (const r of runners) if (r.tokenHash) opened.push({ runnerId: id("runners", r.id), field: "runnerTokenHash", value: r.tokenHash });
  for (const h of harnesses) {
    const harnessId = id("harnesses", h.id);
    const apiKey = h.apiKeySealed && open(h.apiKeySealed, apiKeyAad(h.id), "harnesses", { ...h, id: harnessId }, "apiKey");
    if (apiKey) opened.push({ harnessId, field: "apiKey", value: apiKey });
    if (h.baseUrl && h.baseUrl !== withoutCredentials(h.baseUrl)) opened.push({ harnessId, field: "baseUrl", value: h.baseUrl });
  }
  for (const t of tools) {
    const toolId = id("tools", t.id);
    const tool = { ...t, id: toolId };
    if (t.urlSealed) {
      const url = open(t.urlSealed, urlAad(t.id), "tools", tool, "url");
      if (url) opened.push({ toolId, field: "url", value: JSON.parse(url) as { url: string; secrets: string[] } });
    } else {
      const url = t.url && splitSecretUrl(t.url).secretUrl;
      if (url) opened.push({ toolId, field: "url", value: url });
    }
    for (const [name, sealed] of Object.entries(t.headersSealed)) {
      const value = open(sealed, headerAad(t.id, name, t.url!), "tools", tool, `headers.${name}`);
      if (value !== undefined) opened.push({ toolId, field: "header", name, origin: originOf(t.url!), value });
    }
    const state = openedOr(
      () => openState(at.secrets, t.id, t.oauthSealed),
      () => leftOut.push(unopened("tools", tool, "oauth")),
    );
    if (!t.oauthSealed || !state) continue;
    // A sign-in under way (`pending`) stays: it names a person and this install.
    const { issuers, current, signIn, entered, provided, discovery } = state;
    const client = entered && { client_id: entered.client_id, client_secret: entered.client_secret ?? null, issuer: entered.issuer ?? null };
    opened.push({ toolId, field: "oauth", value: { current: current ?? null, signIn: signIn ?? null, entered: client ?? null, provided: provided ?? null } });
    for (const [issuer, its] of Object.entries(issuers)) {
      if (its.client) opened.push({ toolId, field: "oauthClient", issuer, value: JSON.stringify(its.client) });
      if (its.tokens) opened.push({ toolId, field: "oauthTokens", issuer, value: JSON.stringify(its.tokens) });
    }
    if (discovery) opened.push({ toolId, field: "oauthDiscovery", value: JSON.stringify(discovery) });
  }
  for (const t of triggers) {
    const triggerId = id("triggers", t.id);
    const signing =
      t.webhookSigningSecretSealed && open(t.webhookSigningSecretSealed, signingSecretAad(t.id), "triggers", { ...t, id: triggerId }, "webhookSignature");
    if (signing) opened.push({ triggerId, field: "signingSecret", value: signing });
    if (t.webhookSecretHash) opened.push({ triggerId, field: "webhookUrlHash", value: t.webhookSecretHash });
  }
  return { secrets: opened.map((s, n) => ({ id: `s${n + 1}`, ...s })), leftOut };
}

/** The workspace's own files, read from the store as their turn comes, then those `made` of what the database holds. */
function filesOf(g: Ground, made: ArchiveFile[]): AsyncIterable<ArchiveFile> {
  const { at, its, id } = g;
  const file = (a: Raw<typeof db.attachments>): ArchiveFile => ({
    ...{ id: id("files", a.id), ownerId: its("people", a.ownerId), jobId: its("jobs", a.jobId), name: a.name, size: a.size },
    // As its first bytes said when it was uploaded: the writer checks it again.
    mediaType: (a.image ? a.mime : "application/octet-stream") as ArchiveFile["mediaType"],
    bytes: again(async function* () {
      const body = await at.files.stream(a.ownerId, a.id);
      if (!body) throw new Error("A file of the workspace is gone from the store");
      yield* body as AsyncIterable<Uint8Array>;
    }),
  });
  return again(async function* () {
    yield* recordsOf(attachmentsOf(at), file);
    yield* made;
  });
}

/** The tables with their rows, and what waits on a change of one or came from outside. */
function dataKinds(g: Ground) {
  const { tx, in_, its, those, field, id, names } = g;
  const { tables, fields } = g.rows;
  const types = new Map(fields.map((f) => [f.id, f.type]));
  const cells = (values: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(values).map(([fieldId, cell]) => {
        const type = types.get(fieldId);
        const named = (kind: "rows" | "files", value: unknown) => names.find(kind, String(value)) ?? value;
        const value = type === "reference" ? named("rows", cell) : type === "attachment" && Array.isArray(cell) ? cell.map((f) => named("files", f)) : cell;
        return [names.find("fields", fieldId) ?? fieldId, value];
      }),
    ) as Record<string, Cell>;
  const { rows: rowsTable, pollItems, heldDeliveries, events, eventFires } = db;
  const waiting = sql<
    string[]
  >`(select coalesce(jsonb_agg(${eventFires.triggerId} order by ${eventFires.triggerId}), '[]') from ${eventFires} where ${eq(eventFires.eventId, events.id)} and ${eq(eventFires.status, "deferred")})`;
  return {
    tables: tables.map((t) => ({ ...t, id: id("tables", t.id), ownerId: its("people", t.ownerId), parentFieldId: its("fields", t.parentFieldId) })),
    fields: fields.map((f) => ({
      ...{ ...f, id: id("fields", f.id), ownerId: its("people", f.ownerId) },
      ...{ tableId: id("tables", f.tableId), referencesTableId: its("tables", f.referencesTableId) },
    })),
    rows: again(() =>
      recordsOf(pagesOf(tx, rowsTable, { where: in_.table(rowsTable.tableId), order: [rowsTable.createdAt, rowsTable.id] }), (r): ArchiveRow => ({
        ...{ id: id("rows", r.id), tableId: id("tables", r.tableId), ownerId: its("people", r.ownerId), cells: cells(r.values) },
        ...{ createdAt: r.createdAt, updatedAt: r.updatedAt, version: r.version },
      })),
    ),
    items: again(async function* () {
      const seen = pagesOf(tx, pollItems, { where: in_.trigger(pollItems.triggerId), order: [pollItems.firstSeen, pollItems.id] });
      yield* recordsOf(seen, (i): SetupRecord<"items"> => ({
        ...i,
        id: id("items", i.id),
        triggerId: id("triggers", i.triggerId),
        key: i.itemId,
        jobId: its("jobs", i.runId),
      }));
      // What a webhook sent while the workspace was held, as `replayDeliveries` would hand it over: its trigger still waits for it,
      // wherever the workspace goes on.
      const late = pagesOf<typeof heldDeliveries, { ownerId: string | null }>(tx, heldDeliveries, {
        where: in_.trigger(heldDeliveries.triggerId),
        order: [heldDeliveries.receivedAt, heldDeliveries.id],
        more: { ownerId: sql`(select ${db.triggers.ownerId} from ${db.triggers} where ${db.triggers.id} = ${heldDeliveries.triggerId})` },
      });
      yield* recordsOf(late, (d): SetupRecord<"items"> => ({
        ...{ id: id("items", d.id), ownerId: its("people", d.ownerId), triggerId: id("triggers", d.triggerId), key: d.itemId, content: d.content },
        ...{ firstSeen: d.receivedAt, status: "deferred", jobId: null, message: null, heldBy: null, startedAt: null, contentRemovedAt: null },
      }));
    }),
    changes: again(() => {
      const more = { waiting };
      const read = pagesOf<typeof events, { waiting: string[] }>(tx, events, {
        where: in_.changes,
        order: [events.createdAt, events.id],
        more,
      });
      return recordsOf(read, (c): SetupRecord<"changes"> => ({
        ...{ id: id("changes", c.id), ownerId: its("people", c.ownerId), tableId: id("tables", c.tableId), rowId: its("rows", c.rowId) },
        ...{
          operation: c.operation as never,
          rowVersion: c.rowVersion,
          changedFieldIds: c.changedFieldIds.map(field),
          before: cells(c.before),
          after: cells(c.after),
        },
        ...{
          personId: c.actor.type === "user" ? its("people", c.actor.userId) : null,
          agentId: c.actor.type === "user" ? null : its("agents", c.actorAgentId),
        },
        ...{ jobId: names.nameOrNull("jobs", c.actorRunId), stepId: c.actor.type === "step" ? names.named("steps", c.actor.stepId) : null },
        ...{ rootId: its("roots", c.rootId), createdAt: c.createdAt, matched: c.processedAt !== null, waitingTriggerIds: those("triggers", c.waiting) },
      }));
    }),
    takes: again(() =>
      recordsOf(pagesOf(tx, db.takeRows, { where: in_.takes, order: [db.takeRows.id] }), (t): SetupRecord<"takes"> => ({
        ...{ id: id("takes", t.id), triggerId: id("triggers", t.triggerId), tableId: id("tables", t.tableId), rowId: id("rows", t.rowId) },
        ...{ state: t.state, version: t.version, waitingSince: t.waitingSince, takenAt: t.takenAt },
        ...{ eventId: its(["events", "changes"], t.eventId), jobId: its("jobs", t.runId), declinedJobId: names.nameOrNull("jobs", t.declinedJobId) },
      })),
    ),
  };
}

export async function setupOf(at: Source, rows: SetupRows, names: Names): Promise<SetupModel & Omit<ArchiveModel, "address"> & { leftOut: Repair[] }> {
  const g = groundOf(at, rows, names);
  const files = packer(g);
  const setup = { ...(await peopleKinds(g)), ...(await sourceKinds(g)), ...(await agentKinds(g)), ...(await workKinds(g)), ...dataKinds(g) };
  const plugins = await pluginsOf(g, files);
  const skills = await skillsOf(g, files);
  return { ...setup, plugins, skills, ...secretsOf(g), files: filesOf(g, files.made) };
}
