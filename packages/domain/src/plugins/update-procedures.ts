import type { PluginContext } from "./common.ts";
import { questionView } from "../engine/views.ts";
import { askNotesFixes } from "./readings.ts";
import { createHash } from "node:crypto";
import { call, ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { type Db } from "../db/client.ts";
import { type InitialContext, managerProcedure, memberProcedure } from "../rpc/context.ts";
import {
  agents as agentsTable,
  agentSkills,
  fields as fieldsTable,
  plugins as pluginsTable,
  pluginConflicts,
  skillPackages,
  skills as skillsTable,
  skillFiles,
  skillFileUpstream,
  tables as tablesTable,
  tools as toolsTable,
  triggers as triggersTable,
} from "../db/schema.ts";
import { newId } from "../ids.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { message, reasonOf, say, type Text } from "../messages/index.ts";
import { rebaseFiles, store, storeUpstream, type Tx } from "../skills/procedures.ts";
import { triggerTables } from "../data/managers-only.ts";
import { hiddenTables, marksOf, type TableCaller, tableCaller } from "../data/table-access.ts";
import { type After, checkChoices, inUse, privatelyUsed } from "./closure.ts";
import { changelogSection } from "./release-notes.ts";
import { applyTable, type TablePlan, tablePlan, tablesOf } from "./table-apply.ts";
import { type PrimitiveDefinition } from "./definitions.ts";
import { agentValues, type ChangeClass, type ElementPlan, elementPlans, type UpdatableKind } from "./update.ts";
import { sameValue, withoutGone } from "./overrides.ts";
import { agents as agentProcedures } from "../agents/procedures.ts";
import { recordToolUpdated, tools as toolProcedures } from "../tools/procedures.ts";
import type { DoneWhen, TriggerConfig } from "../triggers/model.ts";
import { managing, triggers as triggerProcedures } from "../triggers/procedures.ts";
import { canonical, canonicalHash } from "../platform/approvals.ts";
import { forgetConflicts, settleApprovals } from "./conflicts.ts";
import { fileValue, type HandedTable, partsOf, reopenChanged, TABLE_FIELD } from "./resolve.ts";
import { STEM_PROMPT } from "../engine/job-def.ts";
import { markManagersOnly } from "../engine/managers-mark.ts";
import { lockTriggers } from "../engine/step-rows.ts";
import { DATA_OVERHEAD, TEXT } from "@dispand/runner-protocol";
import { contentDigest } from "@dispand/runner-protocol/digest";
import { findAssistant } from "../agents/builtin.ts";
import { componentsOf, type PluginContents } from "./read-plugin.ts";
import { movesNativePin, nativePin, pinnedFiles, pluginServers, storePluginFiles } from "./runner-servers.ts";
import { nativeReview, shownFile } from "./native-code.ts";
import { acted, Id, chosenSkills, PluginRow, findPlugin, recordPluginLife, recordUnscanned } from "./common.ts";
import { validatePackage } from "../skills/package.ts";
import { readEntry, findMarketplace, syncMarketplace } from "./marketplace-procedures.ts";
import { lockElements, removeElements, Choices } from "./uninstall-procedures.ts";
import { fromDirectory } from "./community.ts";
import { agentsWithTables } from "../platform/rights.ts";
import { authorize } from "../workspace/authorize.ts";
import { atCommit, checkScan, Commit, ScanChoice, type ScanContext, scannedVersion, shownScan } from "./scan-check.ts";

type UpdateContext = ScanContext & { db: Db; access: { workspaceId: string } };

/** What an update may move on from: the installed commit, and when it was installed or last updated. */
const installedOf = (row: PluginRow) => ({ sha: row.sha, at: row.updatedAt });

/**
 * The plugin as its marketplace lists it now: the entry's current commit (or `sha`, once checked as the latest scanned
 * version offered now, `atCommit`), read, and where it was read from for its scan (a skill site's read, or one at `sha`,
 * is never listed). A failed sync keeps the entries.
 */
async function latest(context: UpdateContext, row: PluginRow, sha?: string) {
  const { market, entry } = await listing(context, row);
  const at = await atCommit(context, market, entry, sha, installedOf(row));
  const read = await readEntry(market, entry, !!context.gitFileUrls, at);
  return {
    market,
    entry,
    read,
    where: { marketplaceUrl: market.url, entryName: entry.name, sha: read.sha, listed: !at && entry.source.type !== "well-known" },
  };
}

/** The plugin's marketplace, synced, and its entry there. A failed sync keeps the entries. */
async function listing(context: UpdateContext, row: PluginRow) {
  if (row.source === "generated" || !row.marketplaceId || !row.entryName) {
    throw new ORPCError("BAD_REQUEST", message("plugins.update.generated", { plugin: row.name }));
  }
  const market = await syncMarketplace(context.db, await findMarketplace(context.db, context.access.workspaceId, row.marketplaceId), !!context.gitFileUrls);
  const entry = market.entries.find((e) => e.name === row.entryName);
  if (!entry) throw new ORPCError("BAD_REQUEST", message("plugins.update.unlisted", { marketplace: market.name, plugin: row.name }));
  return { market, entry };
}

/**
 * The plugin at its installed commit, under today's listing: what its native revision is approved from, whether the
 * listing moved past it or not. Not listed for its scan: the installed commit may be one the listing no longer names.
 */
async function installedRead(context: UpdateContext, row: PluginRow) {
  const { market, entry } = await listing(context, row);
  const read = await readEntry(market, entry, !!context.gitFileUrls, row.sha ?? undefined);
  return { read, where: { marketplaceUrl: market.url, entryName: entry.name, sha: read.sha, listed: false } };
}

type Shown = { key: string; kind: UpdatableKind | "skill"; id: string; name: string; field: string };

/** `reaches`: for a skill's file, the agents whose sessions get the package, named on the screen since its text reaches each of them. */
type ShownChange = Shown & {
  class: ChangeClass;
  before: unknown;
  after: unknown;
  reaches?: string[];
  /** A file of a skill the owner removed: kept for a reset only, it reaches no agent. */ removed?: boolean;
  /** For skills an agent gains: each package's files as text, since their text reaches the agent. */ gained?: {
    name: string;
    files: { path: string; text: string | null }[];
  }[];
};

type ShownConflict = Shown & { old: unknown; mine: unknown; next: unknown; reaches?: string[] };

/**
 * The plugin's skill package under an update to `contents`: the files in effect afterwards, the
 * plugin's own, and what the owner must see. A file they left alone follows the plugin (wording);
 * one they changed, added or removed that the plugin changed too is a conflict, which stays
 * theirs unless its key is in `take`. A skill they removed whole stays removed, the plugin's
 * files of it kept underneath for a reset, and shown as they change since a reset brings them in. One the plugin drops where they have files is one
 * conflict (`folder:<skill>`): it stays whole, their own, or goes with those files.
 */
async function skillPlan(db: Db | Tx, row: PluginRow, contents: PluginContents, take: string[], lock = false) {
  const query = db.select().from(skillPackages).where(eq(skillPackages.pluginId, row.id));
  // Applying: locked as a file's edit locks it, so one saved meanwhile is read here, not overwritten.
  const [pkg] = lock ? await query.for("update") : await query;
  if (!pkg) return null;
  const current = await db.select({ name: skillsTable.name }).from(skillsTable).where(eq(skillsTable.packageId, pkg.id));
  const has = (name: string) => contents.skills.some((s) => s.name === name);
  if (!current.some((s) => has(s.name))) throw new ORPCError("BAD_REQUEST", message("plugins.update.nothingLeft", { plugin: row.name }));
  const mine = await db.select({ path: skillFiles.path, content: skillFiles.content }).from(skillFiles).where(eq(skillFiles.packageId, pkg.id));
  const old = await db
    .select({ path: skillFileUpstream.path, content: skillFileUpstream.content })
    .from(skillFileUpstream)
    .where(eq(skillFileUpstream.packageId, pkg.id));
  const skillOf = (path: string) => path.split("/")[0]!;
  const mineOf = new Set(current.map((s) => s.name));
  const next = chosenSkills(contents, [...new Set([...mineOf, ...old.map((f) => skillOf(f.path))])].filter(has)).files;
  const at = (files: { path: string; content: Uint8Array }[], path: string) => files.find((f) => f.path === path)?.content;
  const same = (a: Uint8Array | undefined, b: Uint8Array | undefined) => (a === undefined || b === undefined ? a === b : Buffer.from(a).equals(Buffer.from(b)));
  const changes: ShownChange[] = [];
  const conflicts: ShownConflict[] = [];
  // The files the plugin changes; and each conflict's files whole, as the conflict keeps them (the screen cuts a long one).
  const changed: string[] = [];
  const values: Record<string, { old: unknown; mine: unknown; next: unknown }> = {};
  // The agents the package's text reaches: named beside each of its files, and so under the screen's token.
  const reaches = (
    await db
      .select({ name: agentsTable.name })
      .from(agentSkills)
      .innerJoin(agentsTable, eq(agentsTable.id, agentSkills.agentId))
      // Someone's private one is told to nobody.
      .where(and(eq(agentSkills.packageId, pkg.id), eq(agentsTable.access, "workspace")))
      .orderBy(asc(agentsTable.name))
  ).map((a) => a.name);
  let files = rebaseFiles(mine, old, next).filter((f) => mineOf.has(skillOf(f.path)));
  const inSkill = (name: string) => (f: { path: string }) => skillOf(f.path) === name;
  const theirs = mine.filter((f) => !same(f.content, at(old, f.path)));
  const dropped = [...new Set(old.map((f) => skillOf(f.path)))].filter((name) => !has(name) && theirs.some(inSkill(name))).sort((a, b) => a.localeCompare(b));
  for (const name of dropped) {
    const field = `folder:${name}`;
    const key = `skill:${pkg.id}:${field}`;
    files = files.filter((f) => !inSkill(name)(f));
    if (take.includes(key)) continue;
    files.push(...mine.filter(inSkill(name)));
    const paths = (of: typeof mine) =>
      of
        .filter(inSkill(name))
        .map((f) => f.path)
        .sort();
    conflicts.push({ key, kind: "skill", id: pkg.id, name: pkg.name, field, reaches, old: paths(old), mine: paths(theirs), next: null });
  }
  for (const path of [...new Set([...old, ...next].map((f) => f.path))].sort()) {
    const [was, now, own] = [at(old, path), at(next, path), at(mine, path)];
    if (same(was, now)) continue;
    changed.push(path);
    // Nothing to decide on this file: its skill was asked about whole, or the owner has the file as the plugin has it now.
    if (dropped.includes(skillOf(path)) || same(own, now)) continue;
    const shown = { key: `skill:${pkg.id}:file:${path}`, kind: "skill" as const, id: pkg.id, name: pkg.name, field: `file:${path}`, reaches };
    if (!mineOf.has(skillOf(path))) changes.push({ ...shown, class: "wording", before: shownFile(was), after: shownFile(now), reaches: [], removed: true });
    else if (same(own, was)) changes.push({ ...shown, class: "wording", before: shownFile(was), after: shownFile(now) });
    else if (take.includes(shown.key)) files = [...files.filter((f) => f.path !== path), ...(now ? [{ path, content: now }] : [])];
    else {
      conflicts.push({ ...shown, old: shownFile(was), mine: shownFile(own), next: shownFile(now) });
      values[shown.key] = { old: fileValue(was), mine: fileValue(own), next: fileValue(now) };
    }
  }
  return { packageId: pkg.id, files, next, changes, conflicts, changed, values };
}

type Addition = { key: string; kind: "primitive" | "agent" | "trigger" | "server"; name: string; detail: Text };

/**
 * What this version of the plugin defines that the one installed didn't: named on the update's
 * screen, and made afterwards from the plugin's Set up, which shows what each would be allowed
 * to do before it is made. The update itself makes none of it.
 */
function additionsOf(row: PluginRow, contents: PluginContents): Addition[] {
  const fresh = <T extends { name: string }>(now: T[], before: { name: string }[] | string[]) =>
    now.filter((n) => !before.some((b) => (typeof b === "string" ? b : b.name).toLowerCase() === n.name.toLowerCase()));
  const had = row.definitions;
  return [
    ...fresh(contents.definitions.primitives, had.primitives).map((d) => ({
      key: `primitive:${d.name}`,
      kind: "primitive" as const,
      name: d.name,
      detail: say("plugins.update.tableCount", { count: d.fields.length }),
    })),
    ...fresh(contents.definitions.agents, had.agents).map((d) => ({
      key: `agent:${d.name}`,
      kind: "agent" as const,
      name: d.name,
      detail: { text: d.description },
    })),
    ...fresh(contents.definitions.triggers, had.triggers).map((d) => ({
      key: `trigger:${d.name}`,
      kind: "trigger" as const,
      name: d.name,
      detail: say("plugins.update.startsJobs", { agent: d.agent }),
    })),
    ...fresh(
      contents.mcpServers.filter((s) => s.type === "http"),
      row.components.mcpServers,
    ).map((s) => ({ key: `server:${s.name}`, kind: "server" as const, name: s.name, detail: { text: s.type === "http" ? s.url : "" } })),
  ];
}

/**
 * The keys (`<kind>:<id>`) of the plugin's elements its new version no longer has: an agent, a
 * table or a tool with no definition or component of its name, and a trigger with no definition
 * of its name or one that names another agent now (another trigger, then). A dropped agent's
 * triggers go with it. A skill isn't an element here: its files are followed one by one.
 */
/** What the update writes over each staying agent's uses: what a removal counts as still using a dropped element. */
const afterOf = (elements: Awaited<ReturnType<typeof elementPlans>>) =>
  new Map(elements.filter((e) => e.kind === "agent").map((e) => [e.id, e.plan.set as After]));

async function leavingOf(db: Db | Tx, workspaceId: string, row: PluginRow, contents: PluginContents): Promise<Set<string>> {
  const lower = (s: string | null) => (s ?? "").toLowerCase();
  const has = (names: { name: string }[], component: string | null) => names.some((n) => lower(n.name) === lower(component));
  // A plugin is one workspace's: its elements are the rows that name it.
  const mine = (t: typeof agentsTable | typeof tablesTable | typeof toolsTable | typeof triggersTable) => eq(t.pluginId, row.id);
  const [agentRows, tableRows, toolRows, triggerRows] = await Promise.all([
    db.select({ id: agentsTable.id, component: agentsTable.pluginComponent }).from(agentsTable).where(mine(agentsTable)),
    db.select({ id: tablesTable.id, component: tablesTable.pluginComponent }).from(tablesTable).where(mine(tablesTable)),
    db.select({ id: toolsTable.id, component: toolsTable.pluginComponent }).from(toolsTable).where(mine(toolsTable)),
    db
      .select({ id: triggersTable.id, component: triggersTable.pluginComponent, agentId: triggersTable.agentId })
      .from(triggersTable)
      .where(mine(triggersTable)),
  ]);
  const leaving = new Set<string>();
  const gone = agentRows.filter((a) => !has(contents.definitions.agents, a.component) && !has(contents.agents, a.component));
  for (const a of gone) leaving.add(`agent:${a.id}`);
  for (const t of tableRows) if (!has(contents.definitions.primitives, t.component)) leaving.add(`table:${t.id}`);
  for (const t of toolRows) if (!contents.mcpServers.some((s) => s.name === t.component)) leaving.add(`tool:${t.id}`);
  for (const t of triggerRows) {
    if (gone.some((a) => a.id === t.agentId)) continue;
    const d = contents.definitions.triggers.find((d) => lower(d.name) === lower(t.component));
    const agentId = d && agentRows.find((a) => lower(a.component) === lower(d.agent))?.id;
    if (agentId !== t.agentId) leaving.add(`trigger:${t.id}`);
  }
  return leaving;
}

/**
 * For each of the plugin's tables the new version still defines: what differs between the
 * definition it was last merged with and the new one (`tableChanges`), with the table as it is
 * now. Each is planned, so the update keeps the new definition of every one; the screen lists
 * only those with a difference.
 */
async function tablePlans(db: Db | Tx, workspaceId: string, row: PluginRow, contents: PluginContents, leaving: Set<string>): Promise<TablePlan[]> {
  const { rowsOf, tableExists } = await tablesOf(db, workspaceId, row, contents);
  const lower = (s: string | null) => (s ?? "").toLowerCase();
  const plans: TablePlan[] = [];
  for (const t of rowsOf) {
    const next = contents.definitions.primitives.find((d) => lower(d.name) === lower(t.pluginComponent));
    if (!t.definition || !next || leaving.has(`table:${t.id}`)) continue;
    plans.push(await tablePlan(db, t, () => t.definition!, next, tableExists));
  }
  return plans;
}

/**
 * What an update to the plugin's current commit (or the offered `sha`) would do, for the owner to see: `reviewed` binds the update to it. A
 * table the reader may not open is left out of the changes, and is listed among what leaves without its name.
 */
export async function updatePlan(context: UpdateContext & Parameters<typeof tableCaller>[0], row: PluginRow, manages: boolean, sha?: string) {
  const { market, entry, read, where } = await latest(context, row, sha);
  const additions = additionsOf(row, read.contents);
  const elements = await elementPlans(
    context.db,
    context.access.workspaceId,
    row,
    read.contents,
    [],
    additions.map((a) => a.key),
  );
  const later = elements.flatMap((e) => e.later);
  const skill = await skillPlan(context.db, row, read.contents, []);
  const conflicts: ShownConflict[] = [...elements.flatMap((e) => e.plan.conflicts), ...(skill?.conflicts ?? [])];
  const changes: ShownChange[] = [...elements.flatMap((e) => e.plan.changes), ...(skill?.changes ?? [])];
  // A skill an agent gains reaches it whole: its files are on the screen, and so under its token.
  // The plugin's own package as the update writes it; another package as it is.
  const reached: { path: string; content: Uint8Array }[][] = [];
  for (const c of changes.filter((c) => c.kind === "agent" && c.field === "skillPackageIds")) {
    const gained = (Array.isArray(c.after) ? c.after : []).filter(
      (id): id is string => typeof id === "string" && !(Array.isArray(c.before) && c.before.includes(id)),
    );
    if (!gained.length) continue;
    const pkgs = await context.db
      .select({ id: skillPackages.id, name: skillPackages.name })
      .from(skillPackages)
      .where(and(inArray(skillPackages.id, gained), eq(skillPackages.workspaceId, context.access.workspaceId)));
    const stored = await context.db
      .select({ packageId: skillFiles.packageId, path: skillFiles.path, content: skillFiles.content })
      .from(skillFiles)
      .where(
        inArray(
          skillFiles.packageId,
          pkgs.map((p) => p.id),
        ),
      )
      .orderBy(asc(skillFiles.path));
    c.gained = pkgs.map((p) => {
      const files =
        skill && p.id === skill.packageId ? [...skill.files].sort((a, b) => (a.path < b.path ? -1 : 1)) : stored.filter((f) => f.packageId === p.id);
      reached.push(files);
      return { name: p.name, files: files.map((f) => ({ path: f.path, text: shownFile(f.content) })) };
    });
  }
  const leaving = await leavingOf(context.db, context.access.workspaceId, row, read.contents);
  const after = afterOf(elements);
  const hidden = await hiddenTables(context.db, tableCaller(context));
  const removals = leaving.size ? await inUse(context.db, context.access.workspaceId, row.id, manages, { leaving, after, hidden }) : [];
  const tables = await tablePlans(context.db, context.access.workspaceId, row, read.contents, leaving);
  const shownTables = tables.filter((t) => t.changes.length && !hidden.has(t.tableId)).map(({ tableId, name, changes }) => ({ tableId, name, changes }));
  // The screen cuts a long file: the token also covers every skill file in full, those the update writes and those an agent gains.
  // By path: the package's files come in the order they were read.
  const fullFiles = [skill?.files ?? [], ...reached].map((files) =>
    [...files].sort((a, b) => (a.path < b.path ? -1 : 1)).map((f) => [f.path, createHash("sha256").update(f.content).digest("hex")]),
  );
  // What runs natively, against the pinned revision (not the current commit): the token covers the new one whole.
  const runsNatively = nativeReview(await pinnedFiles(context.db, row.id), read.nativeFiles);
  const reviewed = canonicalHash({
    sha: read.sha,
    conflicts,
    changes,
    additions,
    removals,
    tables: shownTables,
    fullFiles,
    tableValues: tables.map((t) => t.values),
    native: runsNatively.digest,
    // What it writes of the plugin itself, its stdio servers' files whole: an update made only as previewed holds to it (`asPreviewed`).
    written: {
      url: read.url,
      nativeRoot: read.nativeRoot ?? null,
      layout: read.contents.layout,
      components: componentsOf(read.contents),
      definitions: read.contents.definitions,
      notImported: read.contents.notImported,
      version: read.contents.version ?? null,
      files: read.files?.length ? contentDigest(read.files) : null,
    },
  });
  // The plugin's own words for the version it goes to, when its changelog names it; the two commits either way.
  const { version } = read.contents;
  const releaseNotes = { from: row.sha, to: read.sha, version, text: version && read.changelog ? changelogSection(read.changelog, version) : null };
  return {
    ...read,
    read,
    market,
    entry,
    where: { ...where, ...(row.contentDigest ? { installed: row.contentDigest } : {}) },
    conflicts,
    changes,
    additions,
    later,
    leaving,
    after,
    removals,
    tables,
    shownTables,
    reviewed,
    releaseNotes,
    skillValues: skill?.values ?? {},
    elements,
    runsNatively,
  };
}

/**
 * What updating the plugin would change, before anything is done: the fields the owner changed
 * that the plugin changed too (`conflicts`, which stay theirs unless taken), and what follows the
 * plugin (`changes`: `widening`, `wording` or `silent`).
 */
/**
 * What each of the plugin's tables lacks of the definition it keeps: a change its owner declined
 * in an update, or undid since, from the table as it is now to that definition. Each change has
 * a token over the table now, the plugin's installed version, that definition and the change.
 */
async function tableDifferences(db: Db | Tx, workspaceId: string, row: PluginRow) {
  const { rowsOf, tableExists, nameOf } = await tablesOf(db, workspaceId, row);
  const lower = (s: string) => s.toLowerCase();
  const out: { plan: TablePlan; reviewed: Record<string, string> }[] = [];
  for (const t of rowsOf) {
    const stored = t.definition;
    if (!stored) continue;
    // The table as a definition would say it: the plugin's fields as they are now, under the plugin's names.
    const keptOf = (fields: TablePlan["fields"], parentField: string | null): PrimitiveDefinition => ({
      name: stored.name,
      primitive: t.primitive,
      fields: fields.flatMap((f) => {
        if (f.pluginField === null) return [];
        const target = f.referencesTableId ? nameOf(f.referencesTableId) : null;
        const said = stored.fields.find((d) => lower(d.name) === lower(f.pluginField!))?.references;
        return [
          {
            name: f.pluginField,
            type: f.type,
            choices: f.choices,
            ...(target ? { references: said && lower(said) === lower(target) ? said : target } : {}),
          } as PrimitiveDefinition["fields"][number],
        ];
      }),
      ...(parentField ? { parent: { field: fields.find((f) => f.name === parentField)?.pluginField ?? parentField, required: t.parentRequired } } : {}),
    });
    const plan = await tablePlan(db, t, keptOf, stored, tableExists);
    // The table's first field stays first when the update puts fields in order: a plugin field the owner put first can't be moved from here.
    const first = [plan.fields[0]?.pluginField].find((f) => f && stored.fields.some((d) => lower(d.name) === lower(f)));
    const firstInOrder = stored.fields.find((d) => plan.fields.some((f) => f.pluginField !== null && lower(f.pluginField) === lower(d.name)))?.name;
    const move = plan.changes.find((c) => c.kind === "move");
    if (move && first && firstInOrder && lower(first) !== lower(firstInOrder)) Object.assign(move, { ticked: false, stale: say("plugins.table.order") });
    const table = { name: t.name, primitive: t.primitive, parentFieldId: t.parentFieldId, parentRequired: t.parentRequired, fields: plan.fields };
    const reviewed = Object.fromEntries(
      plan.changes.map((c) => [c.key, canonicalHash({ sha: row.sha, definition: stored, table, change: c, values: plan.values[c.key] ?? null })]),
    );
    if (plan.changes.length) out.push({ plan, reviewed });
  }
  return out;
}

/** The changes of each of the plugin's tables not applied to it, each with its token: shown on the plugin's row with "Apply". */
export const tableChangesOf = memberProcedure.input(Id).handler(async ({ input, context }) => {
  const row = await findPlugin(context.db, context.access.workspaceId, input.id);
  const hidden = await hiddenTables(context.db, tableCaller(context));
  const open = (await tableDifferences(context.db, context.access.workspaceId, row)).filter(({ plan }) => !hidden.has(plan.tableId));
  return open.map(({ plan, reviewed }) => ({
    tableId: plan.tableId,
    name: plan.name,
    changes: plan.changes.map((c) => ({ ...c, reviewed: reviewed[c.key]! })),
  }));
});

/**
 * Applies one change `tableChanges` showed, as the update applies a ticked one. Refused when
 * the table, the plugin's version or its definition of the table changed since it was shown.
 */
export const applyTableChange = managerProcedure
  .input(Id.extend({ tableId: z.string().max(64), key: z.string().max(200), reviewed: z.string().length(64) }))
  .handler(({ input, context }) =>
    acted("applyTableChange", input.id, async () => {
      const row = await findPlugin(context.db, context.access.workspaceId, input.id);
      const found = (await tableDifferences(context.db, context.access.workspaceId, row)).find((d) => d.plan.tableId === input.tableId);
      const change = found?.plan.changes.find((c) => c.key === input.key);
      if (!found || !change || found.reviewed[change.key] !== input.reviewed)
        throw new ORPCError("CONFLICT", message("plugins.table.changedSince", { plugin: row.name }));
      if (change.stale || change.waiting) throw new ORPCError("BAD_REQUEST", message("plugins.update.notApplicable"));
      const failed: { name: string; reason: Text }[] = [];
      // As the update: checked, then applied through the field operations, each under its own lock. The definition kept stays: a change refused here is still a difference, shown again.
      await applyTable(context, row, found.plan, [change.key], failed);
      return failed.length ? { failed } : {};
    }),
  );

/**
 * An update by itself (`context.autoUpdate`) applies only while, under the plugin's lock, it is still on as its manager,
 * from the installed content and to the commit its preview read, and that person still manages the workspace, their role
 * read in the transaction that writes: a demotion during the read stops it.
 */
async function checkAutoUpdate(tx: Tx, context: UpdateContext & Pick<InitialContext, "autoUpdate">, locked: PluginRow, sha: string) {
  const auto = context.autoUpdate;
  if (!auto) return;
  if (locked.autoUpdateBy !== auto.by || locked.contentDigest !== auto.contentDigest || (auto.to && sha !== auto.to))
    throw new ORPCError("CONFLICT", message("plugins.auto.moved", { plugin: locked.name }));
  const role = await authorize(tx, auto.by, context.access.organizationId, context.access.workspaceId);
  if (role !== "owner" && role !== "manager") throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
}

const tableOf = (kind: UpdatableKind) => (kind === "tool" ? toolsTable : triggersTable);

export const updatePreview = memberProcedure
  .input(Id.extend({ scanAgain: z.boolean().default(false), /** The latest scanned version's commit, as a preview offered it. */ sha: Commit.optional() }))
  .handler(async ({ input, context }) => {
    const row = await findPlugin(context.db, context.access.workspaceId, input.id);
    const plan = await updatePlan(context, row, managing(context), input.sha);
    const { sha, conflicts, changes, additions, later, removals, shownTables, reviewed, releaseNotes, runsNatively } = plan;
    const shown = await shownScan(context, plan.read, { ...plan.where, ...(input.scanAgain ? { again: true } : {}) });
    const used = managing(context) ? await privatelyUsed(context.db, context.access.workspaceId, removals) : null;
    return {
      ...(used ? { privateTriggers: used } : {}),
      ...shown,
      ...(input.sha ? {} : await scannedVersion(context, plan.market, plan.entry, { sha: plan.read.sha, ...shown }, installedOf(row))),
      sha,
      conflicts,
      changes,
      additions,
      later,
      removals,
      tables: shownTables,
      reviewed,
      releaseNotes,
      runsNatively: {
        before: runsNatively.before,
        after: runsNatively.after,
        changed: runsNatively.changed,
        /** Whether code that runs on runners changes: the native revision beyond markdown no hook or server names, or its stdio servers' files (`plugins.digest`). */
        code: runsNatively.code || (plan.files?.length ? contentDigest(plan.files) : null) !== row.digest,
      },
      names: await namesIn(context.db, tableCaller(context), [conflicts, changes]),
    };
  });

/** A name for each id of the owner's agents, tools, tables, fields and skill packages found in `values`, so the screen reads names: none of a table the reader may not open. */
async function namesIn(db: Db, caller: TableCaller, values: unknown): Promise<Record<string, string>> {
  const ids = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      if (/^[a-z]+_[0-9A-Z]{26}$/.test(v)) ids.add(v);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object" && v !== null) Object.values(v).forEach(walk);
  };
  walk(values);
  if (!ids.size) return {};
  const { workspaceId } = caller;
  const hidden = await hiddenTables(db, caller);
  const wanted = [...ids].filter((id) => !hidden.has(id));
  const names: Record<string, string> = {};
  for (const table of [agentsTable, toolsTable, tablesTable, skillPackages] as const) {
    for (const r of await db
      .select({ id: table.id, name: table.name })
      .from(table)
      .where(and(inArray(table.id, wanted), eq(table.workspaceId, workspaceId))))
      names[r.id] = r.name;
  }
  // A field is its table's: the table's workspace decides.
  const inWorkspace = db.select({ id: tablesTable.id }).from(tablesTable).where(eq(tablesTable.workspaceId, workspaceId));
  for (const r of await db
    .select({ id: fieldsTable.id, name: fieldsTable.name })
    .from(fieldsTable)
    .where(and(inArray(fieldsTable.id, wanted), inArray(fieldsTable.tableId, inWorkspace), notInArray(fieldsTable.tableId, [...hidden]))))
    names[r.id] = r.name;
  return names;
}

/** Marks the plugin and its skill package community when it was read now from a repository the skill directory gave this workspace; nothing unmarks them. */
async function markCommunity(tx: Tx, row: PluginRow, url: string): Promise<void> {
  const market = row.marketplaceId ? await findMarketplace(tx, row.workspaceId, row.marketplaceId) : null;
  if (!(await fromDirectory(tx, row.workspaceId, market ? [url, market.url] : [url]))) return;
  await tx.update(pluginsTable).set({ community: true }).where(eq(pluginsTable.id, row.id));
  await tx.update(skillPackages).set({ community: true }).where(eq(skillPackages.pluginId, row.id));
}

/** What the screen's choices hand to Stem, checked against the plan it showed: a table change, a conflict taken or handed that it didn't show is refused. */
function handedToStem(shown: Awaited<ReturnType<typeof updatePlan>>, input: { tables: Record<string, string[]>; take: string[]; stem: string[] }) {
  for (const [tableId, keys] of Object.entries(input.tables)) {
    const plan = shown.tables.find((t) => t.tableId === tableId);
    if (!plan || keys.some((k) => !plan.changes.some((c) => c.key === k && !c.stale && !c.waiting)))
      throw new ORPCError("BAD_REQUEST", message("plugins.update.notApplicable"));
  }
  if (input.take.some((key) => !shown.conflicts.some((c) => c.key === key))) throw new ORPCError("BAD_REQUEST", message("plugins.update.notConflict"));
  // Handed to Stem: a field of an agent, tool or trigger, or a skill's file, in conflict, not also taken; Stem decides it. A file is handed whole, or as its parts when its texts are too long for the Job's prompt.
  const handed = shown.conflicts
    .filter((c) => input.stem.includes(c.key) && !c.field.startsWith("folder:"))
    .map((c) => ({ ...c, ...shown.skillValues[c.key] }));
  // A table shown with changes, none of them ticked: Stem decides which apply.
  const handedTables = shown.tables.filter((t) => t.changes.length && input.stem.includes(`table:${t.tableId}`));
  if (
    handed.length + handedTables.length !== input.stem.length ||
    handed.some((c) => input.take.includes(c.key)) ||
    handedTables.some((t) => input.tables[t.tableId]?.length)
  )
    throw new ORPCError("BAD_REQUEST", message("plugins.update.stemScope"));
  return { handed, handedTables };
}

/**
 * One element's new values, through its own procedure and its checks. An agent is written whole: as it is now, not as it was
 * when the plan was made, with the plugin's fields over it.
 */
async function writeElement(context: InitialContext, e: ElementPlan, gone: Set<string>): Promise<void> {
  const procedure = e.kind === "tool" ? toolProcedures.update : e.kind === "agent" ? agentProcedures.update : triggerProcedures.update;
  const [agent] = e.kind === "agent" ? await agentsWithTables(context.db).where(eq(agentsTable.id, e.id)) : [];
  const now = agent ? await agentValues(context.db, agent) : null;
  // A tool the update gives it starts with every action on Ask: the screen showed the tool, not what of it would run unasked.
  const gained = now && Array.isArray(e.plan.set.toolIds) ? (e.plan.set.toolIds as string[]).filter((toolId) => !now.toolIds.includes(toolId)) : [];
  // Each field it changes as the update planned from (`read`), without what the update itself removed: one moved since,
  // a table taken away included, is refused, never given back.
  const planned = withoutGone(e.current, gone);
  const read = Object.fromEntries(Object.keys(e.plan.set).map((field) => [field, planned[field] ?? null]));
  const written = now
    ? { ...now, ...e.plan.set, id: e.id, read, ...(gained.length ? { toolPermissions: gained.map((toolId) => ({ toolId, unasked: [] })) } : {}) }
    : { ...e.plan.set, id: e.id };
  // The rest sent as read just above, and held to under the agent's lock (`expectState`): a save meanwhile is never undone.
  const held = now ? { expectState: canonicalHash({ id: e.id, ...now }) } : {};
  // The plugin's new values go underneath in the same write: refused or cut, the next update offers the change again.
  // For an agent, it marks the write as its plugin's, which alone may write what it locks (`agents.update`).
  await call(procedure as never, written as never, { context: { ...context, ...held, pluginUpstream: e.plan.upstream, pageAct: undefined } as never });
}

/**
 * Updates the plugin to its entry's current commit. What its owner left alone follows the
 * plugin; what they changed stays, with the plugin's new value underneath, unless its conflict's
 * key is in `take`. An update with a conflict, a widening change or a change of wording applies
 * only as `updatePreview` showed it (`reviewed`); one with none applies at once. Each element is
 * written through its own procedure, with its checks; one it refuses is reported, not applied.
 */
export const update = managerProcedure
  .input(
    Id.extend({
      reviewed: z.string().length(64).optional(),
      /** With plugin scans: the scan `updatePreview` showed, or the manager's choice to update without one; asked even of an update with no token. */
      scan: ScanChoice.optional(),
      /** The commit `updatePreview` was read at, when it offered the latest scanned version: checked again as the one offered now. */
      sha: Commit.optional(),
      take: z.array(z.string().max(700)).max(1000).default([]),
      /** What becomes of each element the new version drops that was asked about. */ choices: Choices.default({}),
      /** The changes ticked of each table, by their keys. */ tables: z.record(z.string().max(64), z.array(z.string().max(200)).max(200)).default({}),
      /** The conflicts handed to Stem ("Let Stem deal with it"), and its tables as `table:<id>`: they stay the owner's until it decides. */ stem: z
        .array(z.string().max(700))
        .max(1000)
        .default([]),
    }),
  )
  .handler(({ input, context }) =>
    acted("update", input.id, async () => {
      const row = await findPlugin(context.db, context.access.workspaceId, input.id);
      const shown = await updatePlan(context, row, true, input.sha);
      const { contents, files, nativeFiles, url, sha, nativeRoot } = shown;
      // Previewed, then read again here: a marketplace that serves anything else since, at the same commit too, is refused.
      if (context.asPreviewed && shown.reviewed !== input.reviewed) throw new ORPCError("CONFLICT", message("plugins.update.changed", { plugin: row.name }));
      if (
        (shown.runsNatively.changed ||
          shown.conflicts.length ||
          shown.additions.length ||
          shown.removals.length ||
          shown.shownTables.length ||
          shown.changes.some((c) => c.class !== "silent")) &&
        shown.reviewed !== input.reviewed
      ) {
        throw new ORPCError("CONFLICT", message("plugins.update.review", { plugin: row.name }));
      }
      const scanned = await checkScan(context, shown.read, shown.where, input.scan, row.name);
      const { handed, handedTables } = handedToStem(shown, input);
      const toStem = handed.length + handedTables.length > 0;
      const assistant = toStem ? await findAssistant(context.db, context.access.workspaceId) : null;
      if (toStem && !assistant) throw new ORPCError("BAD_REQUEST", message("plugins.update.assistantFirst"));
      // Made only as previewed, the plans its token covers, as checked above: planned again, a table or tool found since would be granted unseen.
      const planned =
        context.asPreviewed && !input.take.length ? shown.elements : await elementPlans(context.db, context.access.workspaceId, row, contents, input.take);
      const elements = planned.filter((e) => !shown.leaving.has(`${e.kind}:${e.id}`));
      // Only what the screen showed is written: an agent made from a template since, or one changed since, waits for another look.
      const showed = new Set([...shown.changes, ...shown.conflicts].map((c) => c.key));
      if (elements.some((e) => e.plan.changes.some((c) => !showed.has(c.key))))
        throw new ORPCError("CONFLICT", message("plugins.update.review", { plugin: row.name }));
      // What the update deletes leaves the plugin's values kept underneath too: an imported agent's are its install's, which name every tool it came with.
      const gone = new Set(shown.removals.filter((r) => input.choices[r.key] !== "keep").map((r) => r.id));
      for (const e of elements) {
        e.previous = withoutGone(e.previous, gone);
        e.plan.upstream = withoutGone(e.plan.upstream, gone);
      }
      const out = await context.db.transaction(async (tx) => {
        const locked = await findPlugin(tx, context.access.workspaceId, row.id, true);
        // Offered as a descendant of the commit installed when it was read: another update since would be undone.
        if (input.sha && locked.sha !== row.sha) throw new ORPCError("CONFLICT", message("plugins.scan.notOffered", { plugin: row.name }));
        // Planned from the commit installed when it was read: another update since would be undone.
        if (locked.sha !== row.sha) throw new ORPCError("CONFLICT", message("plugins.update.changed", { plugin: row.name }));
        const from = context.pluginFrom;
        if (from && (locked.sha !== from.sha || locked.contentDigest !== from.contentDigest))
          throw new ORPCError("CONFLICT", message("plugins.update.changed", { plugin: row.name }));
        await checkAutoUpdate(tx, context, locked, sha);
        // What leaves, worked out again with the plugin's elements locked: removed only as the screen showed it.
        let out: Awaited<ReturnType<typeof removeElements>> = [];
        if (shown.leaving.size) {
          await lockElements(tx, row.workspaceId, row.id, (key) => shown.leaving.has(key));
          const removals = await inUse(tx, context.access.workspaceId, row.id, true, { leaving: shown.leaving, after: shown.after });
          if (canonical(removals) !== canonical(shown.removals)) throw new ORPCError("CONFLICT", message("plugins.update.changed", { plugin: row.name }));
          checkChoices(removals, input.choices);
          out = await removeElements(tx, context, row, removals, input.choices);
        } else if (Object.keys(input.choices).length) throw new ORPCError("BAD_REQUEST", message("plugins.uninstall.notElement"));
        // An element with nothing to write (its owner's values stay) only gets the plugin's new values underneath. One with
        // changes keeps the earlier ones, without what went, until its own write brings the new: refused, it names nothing gone.
        // Agents by id, then its triggers, as every path that locks several takes them (`lockAgents`, `lockTriggers`),
        // before the skill package, as an agent's save takes its agent before its packages.
        const changes = (e: (typeof elements)[number]) => Object.keys(e.plan.set).length > 0;
        // An agent keeps nothing underneath: its template is the plugin's definition.
        const underneath = elements.filter((e) => e.kind !== "agent" && (!changes(e) || gone.size));
        const quiet = (kind: string) => underneath.filter((e) => e.kind === kind).map((e) => e.id);
        if (quiet("trigger").length) await lockTriggers(tx, inArray(triggersTable.id, quiet("trigger")), "no key update");
        const skill = await skillPlan(tx, row, contents, input.take, true);
        if (skill) {
          const { skills } = validatePackage(skill.files);
          await tx
            .update(skillPackages)
            .set({ updatedAt: sql`now()` })
            .where(eq(skillPackages.id, skill.packageId));
          await store(tx, calledBy(context), skill.packageId, skill.files, skills);
          await storeUpstream(tx, skill.packageId, skill.next);
          await reopenChanged(
            tx,
            "skill_file",
            skill.packageId,
            skill.changed.map((path) => `file:${path}`),
          );
        }
        // A field whose plugin value changes, or a table merged again: a decision Stem was asked for on it no longer stands.
        await forgetConflicts(
          tx,
          shown.tables.map((t) => t.tableId),
        );
        for (const e of elements.filter((e) => e.kind !== "agent"))
          await reopenChanged(
            tx,
            e.kind as "tool" | "trigger",
            e.id,
            Object.keys(e.plan.upstream).filter((f) => !sameValue(e.kind, f, e.previous?.[f], e.plan.upstream[f])),
          );
        for (const e of underneath)
          await tx
            .update(tableOf(e.kind))
            .set({ upstream: changes(e) ? e.previous : e.plan.upstream })
            .where(eq(tableOf(e.kind).id, e.id));
        const pin = movesNativePin(context) ? await nativePin(tx, row.id, nativeFiles, sha, scanned.digest) : undefined;
        if (pin && pin.nativeDigest !== locked.nativeDigest) await recordNativeVersion(tx, context, row.id, nativeFiles ?? [], true);
        const servers = await pluginServers(tx, row.id);
        await tx
          .update(pluginsTable)
          .set({
            url,
            sha,
            nativeRoot: nativeRoot ?? null,
            layout: contents.layout,
            components: componentsOf(contents),
            definitions: contents.definitions,
            notImported: contents.notImported,
            digest: await storePluginFiles(tx, row.id, files),
            contentDigest: scanned.digest,
            version: contents.version,
            availableSha: null,
            ...pin,
            updatedAt: sql`now()`,
          })
          .where(eq(pluginsTable.id, row.id));
        for (const [toolId, now] of await pluginServers(tx, row.id))
          if (now !== servers.get(toolId)) await recordToolUpdated(tx, context, toolId, { content: "changed" });
        await markCommunity(tx, row, url);
        if (scanned.unscanned) await recordUnscanned(tx, context, row.id, "update");
        // The fixes Stem drafted for this version are asked now it is installed; others are dropped.
        const asked = await askNotesFixes(tx, row.id);
        // One row for the update: counts, never names or content (what it removes writes its own rows); `plugin.autoUpdated` by itself.
        await recordPluginLife(tx, context, context.autoUpdate ? "plugin.autoUpdated" : "plugin.updated", row.id, {
          added: shown.additions.length,
          dropped: shown.removals.filter((e) => input.choices[e.key] !== "keep").length,
          kept: shown.removals.filter((e) => input.choices[e.key] === "keep").length,
          ...(asked.length ? { asked: asked.length } : {}),
        });
        await context.pageAct?.(tx, row.id);
        return [...out, ...asked.map((q) => ({ type: "question" as const, question: questionView(q) }))];
      });
      context.engine.settled(out);
      // Tools first: an agent's new list may name one at its new address.
      const failed: { name: string; reason: Text }[] = [];
      for (const kind of ["tool", "agent", "trigger"] as const) {
        for (const e of elements.filter((e) => e.kind === kind && Object.keys(e.plan.set).length)) {
          try {
            await writeElement(context, e, gone);
          } catch (err) {
            if (!(err instanceof ORPCError)) throw err;
            failed.push({ name: e.name, reason: reasonOf(err) });
          }
        }
      }
      // A table handed to Stem keeps the definition it was merged with until Stem decides: what it doesn't decide is offered again.
      for (const plan of shown.tables.filter((t) => !handedTables.includes(t))) {
        const definition = await applyTable(context, row, plan, input.tables[plan.tableId] ?? [], failed);
        await context.db.update(tablesTable).set({ definition }).where(eq(tablesTable.id, plan.tableId));
      }
      await context.engine.narrowWorkspaceSessions(context.access.workspaceId, context.db);
      // An earlier update's Approval whose items this one reopened or removed left the Inbox.
      context.engine.questionChanged(context.access.workspaceId);
      const stemJob = assistant ? await handToStem(context, row.id, assistant.agentId, handed, handedTables) : undefined;
      return { sha, ...(failed.length ? { failed } : {}), ...(stemJob ? { stemJob } : {}) };
    }),
  );

/** The tables the value of an element's field names: those of an agent, the one a trigger watches, the one its Jobs write in to be done. */
function tablesNamed(field: string, value: unknown): string[] {
  if (field === "dataTables") return Array.isArray(value) ? (value as string[]) : [];
  if (field === "doneWhen") return (value as DoneWhen | null)?.wroteIn ? [(value as DoneWhen).wroteIn!] : [];
  return field === "config" && value ? triggerTables(value as TriggerConfig, null) : [];
}

/**
 * Hands conflicts to Stem: each kept as a conflict with the two values it is handed off against
 * (a table: the definition it was merged with, its structure then, and the plugin's definition
 * with the changes shown), and one Job of Stem's, limited to `plugin_decide`, given them
 * as data. A later hand-off of the same field replaces the earlier one.
 */
export async function handToStem(
  context: PluginContext,
  pluginId: string,
  agentId: string,
  handed: ShownConflict[],
  tables: TablePlan[] = [],
): Promise<string> {
  const runId = await context.db.transaction(async (tx) => {
    const rows = [
      ...handed.map((c) => ({
        id: newId("conflict"),
        ownerId: context.actorId,
        pluginId,
        // An agent's are never handed: it has no conflicts (`elementPlans`).
        kind: c.kind === "skill" ? ("skill_file" as const) : (c.kind as "tool" | "trigger"),
        elementId: c.id,
        field: c.field,
        old: c.old,
        mine: c.mine,
        next: c.next,
        status: "stem" as const,
      })),
      ...tables.map((t) => ({
        id: newId("conflict"),
        ownerId: context.actorId,
        pluginId,
        kind: "table" as const,
        elementId: t.tableId,
        field: TABLE_FIELD,
        old: t.kept,
        mine: t.fields,
        next: { definition: t.next, changes: t.changes } satisfies HandedTable,
        status: "stem" as const,
      })),
    ];
    // A field waiting in an earlier update's Approval leaves it.
    const replaced = [];
    for (const r of rows)
      replaced.push(
        ...(await tx
          .delete(pluginConflicts)
          .where(and(eq(pluginConflicts.kind, r.kind), eq(pluginConflicts.elementId, r.elementId), eq(pluginConflicts.field, r.field)))
          .returning({ runId: pluginConflicts.runId })),
      );
    await settleApprovals(
      tx,
      replaced.map((r) => r.runId),
    );
    await tx.insert(pluginConflicts).values(rows);
    // The values as data, each with the id plugin_decide takes; with `cut`, a skill's file as its changed parts.
    const data = (cut: boolean) => [
      ...handed.map((c, i) => {
        const parts = cut && c.kind === "skill" ? partsOf(c) : null;
        const values = parts
          ? { parts: parts.flatMap((p) => (typeof p === "string" ? [] : [{ plugin_before: p.old, owner_now: p.mine, plugin_new: p.next }])) }
          : { plugin_before: c.old, owner_now: c.mine, plugin_new: c.next };
        return { id: rows[i]!.id, element: `${c.name} (${c.kind})`, field: c.field, ...values };
      }),
      // A table's changes by key, with how many rows each would take values from: never a row's value.
      ...tables.map((t, i) => ({
        id: rows[handed.length + i]!.id,
        element: `${t.name} (table)`,
        field: TABLE_FIELD,
        changes: t.changes.map((c) => ({
          key: c.key,
          kind: c.kind,
          ...(c.field ? { field: c.field } : {}),
          applicable: !c.stale && !c.waiting,
          ...(c.loses ? { rows_losing_values: c.loses } : {}),
        })),
      })),
    ];
    let conflicts = JSON.stringify(data(false), null, 2);
    // Files too long for the Job's prompt whole go as their parts, when that is shorter; still too long, the Job fails and the conflicts are the owner's again.
    if (STEM_PROMPT.length + DATA_OVERHEAD + conflicts.length > TEXT) {
      const cut = JSON.stringify(data(true), null, 2);
      if (cut.length < conflicts.length) conflicts = cut;
    }
    const id = await context.engine.createJob(tx, {
      ownerId: context.actorId,
      agentId,
      cause: { kind: "stem", pluginId, depth: 0 },
      firing: { type: "stem", pluginId, outputs: { conflicts } },
    });
    // It is told what it was handed, and every member reads a Job in no conversation: one of a table only managers open is theirs.
    const touched = [...tables.map((t) => t.tableId), ...handed.flatMap((c) => [c.old, c.mine, c.next].flatMap((value) => tablesNamed(c.field, value)))];
    const closed = (await marksOf(tx, context.access.workspaceId, touched)).find((t) => t.managersOnly);
    if (closed) await markManagersOnly(tx, id, { tableId: closed.id });
    await tx
      .update(pluginConflicts)
      .set({ runId: id })
      .where(
        inArray(
          pluginConflicts.id,
          rows.map((r) => r.id),
        ),
      );
    return id;
  });
  await context.engine.announceCheckpoints();
  context.engine.questionChanged(context.access.workspaceId);
  await context.engine.continueRun(runId);
  return runId;
}

/**
 * Pins the plugin's native revision to its current commit, as read now: what moved without its pin
 * (a Job's own update, or a plugin imported before native revisions were kept) runs natively once a
 * manager approves it. Refused for a Job's own call, as `movesNativePin` is; a source that no longer
 * gives this commit is a conflict (update the plugin instead), and one too large to keep has none.
 */
/** Records the version of a plugin its agents run natively from now on, approved by itself or with the plugin's update, and whether it is another one. */
const recordNativeVersion = (tx: Tx, context: PluginContext, pluginId: string, files: unknown[], changed: boolean) =>
  recordAudit(tx, {
    ...calledBy(context),
    action: "plugin.nativeApproved",
    resource: { type: "plugin", id: pluginId },
    details: { items: files.length, ...(changed ? { content: "changed" } : {}) },
  });

/** The token of an approve-native screen: the commit, and the native revision read at it. */
const approvalToken = (sha: string, digest: string | null) => canonicalHash({ sha, native: digest });

/**
 * What approving the plugin's installed commit for native execution would run, against its pinned
 * revision: shown before `approveNative`, whose `reviewed` must match it.
 */
export const nativePreview = memberProcedure.input(Id.extend({ scanAgain: z.boolean().default(false) })).handler(async ({ input, context }) => {
  const row = await findPlugin(context.db, context.access.workspaceId, input.id);
  const { read, where } = await installedRead(context, row);
  const runsNatively = nativeReview(await pinnedFiles(context.db, row.id), read.nativeFiles);
  return {
    ...(await shownScan(context, read, {
      ...where,
      ...(row.contentDigest ? { installed: row.contentDigest } : {}),
      ...(input.scanAgain ? { again: true } : {}),
    })),
    sha: read.sha,
    runsNatively: { before: runsNatively.before, after: runsNatively.after, changed: runsNatively.changed },
    reviewed: approvalToken(read.sha, runsNatively.digest),
  };
});

export const approveNative = managerProcedure
  .input(
    Id.extend({
      /** The commit the manager was shown: approving pins only that one. */ sha: z.string().regex(/^[0-9a-f]{40}$/),
      /** `nativePreview`'s token: the native revision the manager saw. */ reviewed: z.string().length(64),
      /** With plugin scans: the scan `nativePreview` showed (never `unscanned`: native code is approved only once scanned). */
      scan: z.object({ scanId: z.string().max(64) }).optional(),
    }),
  )
  .handler(({ input, context }) =>
    acted("approveNative", input.id, async () => {
      if (!movesNativePin(context)) throw new ORPCError("FORBIDDEN", message("plugins.ownerSession"));
      const row = await findPlugin(context.db, context.access.workspaceId, input.id);
      // The installed source, read again at its commit: the same repository, plugin root and commit, or nothing is pinned.
      const same = (r: { url: string | null; nativeRoot?: string | null; sha: string | null }) =>
        r.sha === input.sha && r.url === row.url && (r.nativeRoot ?? null) === row.nativeRoot;
      if (!same(row)) throw new ORPCError("CONFLICT", message("plugins.native.moved", { plugin: row.name }));
      const { read, where } = await installedRead(context, row);
      if (!same(read)) throw new ORPCError("CONFLICT", message("plugins.native.moved", { plugin: row.name }));
      const files = read.nativeFiles;
      if (!files?.length) throw new ORPCError("BAD_REQUEST", message("plugins.native.none", { plugin: row.name }));
      // What was on the screen: a revision that changed since is approved only once seen.
      if (approvalToken(input.sha, nativeReview(undefined, files).digest) !== input.reviewed)
        throw new ORPCError("CONFLICT", message("plugins.native.moved", { plugin: row.name }));
      const { digest } = await checkScan(context, read, where, input.scan, row.name);
      await context.db.transaction(async (tx) => {
        // Checked again under the row's lock: an update since the read would pin the wrong source.
        const locked = await findPlugin(tx, context.access.workspaceId, row.id, true);
        if (!same(locked)) throw new ORPCError("CONFLICT", message("plugins.native.moved", { plugin: row.name }));
        const pin = await nativePin(tx, row.id, files, input.sha, digest);
        await tx.update(pluginsTable).set(pin).where(eq(pluginsTable.id, row.id));
        await markCommunity(tx, row, read.url);
        await recordNativeVersion(tx, context, row.id, files, pin.nativeDigest !== locked.nativeDigest);
      });
      return { ok: true as const };
    }),
  );
