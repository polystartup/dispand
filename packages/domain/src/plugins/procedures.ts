import { allowed, memberProcedure, notJob, permittedTo } from "../rpc/context.ts";
import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { type Db } from "../db/client.ts";
import {
  agents as agentsTable,
  agentSkills,
  agentTools,
  fields as fieldsTable,
  harnesses,
  marketplaces as marketplacesTable,
  plugins as pluginsTable,
  pluginConflicts,
  skillPackages,
  skills as skillsTable,
  tables as tablesTable,
  tools as toolsTable,
  triggers as triggersTable,
  user,
  CREATED_KINDS,
} from "../db/schema.ts";
import { newId } from "../ids.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { message } from "../messages/index.ts";
import { logError } from "../log.ts";
import { ownRun } from "../tools/procedures.ts";
import { setupReadiness } from "../platform/readiness.ts";
import { MAX_DESCRIPTION } from "../skills/package.ts";
import { resetFile, store, storeUpstream } from "../skills/procedures.ts";
import { HeaderValue, insertTool, refreshActions, Reviewed } from "../tools/store.ts";
import { agentName, hasPlaceholder, httpTool, skillPackageName, toolName } from "./components.ts";
import { type UpdatableKind } from "./update.ts";
import { ELEMENT_FIELDS } from "./overrides.ts";
import { refusePlugin } from "../data/managers-only.ts";
import { hiddenTables, tableCaller } from "../data/table-access.ts";
import { itemsView } from "../platform/proposals.ts";
import { runItemsAsOwner, SetupPick, setupItems } from "./setup.ts";
import { giveTools, toolOffers } from "./setup-give.ts";
import { addServer } from "./servers.ts";
import { writeFields } from "./write-field.ts";
import { answerConflict, approvalOf, closedConflicts, conflictView, elementTable, fieldNow, ownerChoice, type Refused } from "./resolve.ts";
import { findAssistant } from "../agents/builtin.ts";
import { componentsOf, type PluginContents } from "./read-plugin.ts";
import { movesNativePin, nativePin, storePluginFiles } from "./runner-servers.ts";
import { withheldNative } from "./native-withheld.ts";
import { uniqueConstraint } from "../db/unique.ts";
import { canonicalHash } from "../platform/approvals.ts";
import { acted, findPlugin, recordPluginLife, recordUnscanned, chosenSkills, PluginRow } from "./common.ts";
import { readEntry, packageName, EntryRef, findMarketplace, findEntry, discover, type MarketplaceRow } from "./marketplace-procedures.ts";
import type { MarketplaceEntry } from "./marketplace.ts";
import { uninstallPreview, uninstall } from "./uninstall-procedures.ts";
import { tableChangesOf, applyTableChange, updatePreview, update, handToStem, approveNative, nativePreview } from "./update-procedures.ts";
import { nativeReview } from "./native-code.ts";
import { fromDirectory } from "./community.ts";
import { autoUpdateOf, setAutoUpdate } from "./auto-update.ts";
import { notesFound, notesHistory } from "./readings.ts";
import { releaseNotes, setReleaseNotes } from "./release-notes-job.ts";
import { forJob, type PluginScans, type ScanState } from "./scans.ts";
import { atCommit, checkScan, Commit, ScanChoice, scannedVersion, shownScan } from "./scan-check.ts";
import { openTrigger, type TriggerReader, triggerReader } from "../triggers/access.ts";

/**
 * What the owner reviewed of a plugin at that commit: its MCP servers as read (the marketplace's
 * manifest merged in) and its definitions, which say what its agents may do. An install of
 * servers, or one that sets definitions up, must match it.
 */
function reviewToken(read: { sha: string; url: string; nativeRoot?: string; contents: PluginContents }, native: string | null): string {
  const { sha, url, nativeRoot, contents } = read;
  // The native revision too: what runs natively in the conversations it is granted to is on the screen. And its source and
  // folder, agents and every skill file, as the card shows them: an entry pointed elsewhere at the same commit is another review.
  const skills = contents.skills.map((s) => [s.name, s.files.map((f) => [f.path, createHash("sha256").update(f.content).digest("hex")])]);
  return createHash("sha256")
    .update(JSON.stringify([sha, contents.mcpServers, contents.definitions, native, url, nativeRoot, contents.agents, skills]))
    .digest("hex");
}

/**
 * A marketplace entry read as installing it would: `preview`, what a person or a Job reads of it, and the read itself,
 * whose commit and files the preview's token binds (a proposed install's card, `communityCard`).
 */
export async function readForReview(
  db: Db,
  workspaceId: string,
  input: z.infer<typeof EntryRef>,
  allowFile: boolean,
  at?: (market: MarketplaceRow, entry: MarketplaceEntry) => Promise<string | undefined>,
) {
  const market = await findMarketplace(db, workspaceId, input.marketplaceId);
  const entry = findEntry(market, input.entryName);
  // The commit asked for, checked on the same listing the read uses.
  const read = await readEntry(market, entry, allowFile, await at?.(market, entry));
  const { contents, nativeRoot, nativeFiles } = read;
  // A community plugin is never installed whole (`plugins/community.ts`).
  const community = await fromDirectory(db, workspaceId, [market.url, read.url]);
  const runsNatively = nativeReview(undefined, nativeFiles);
  return {
    market,
    entry,
    read,
    preview: {
      ...componentsOf(contents),
      definitions: contents.definitions,
      notImported: contents.notImported,
      reviewed: reviewToken(read, runsNatively.digest),
      nativeAvailable: nativeRoot !== undefined && market.kind !== "skill-repo" && !community,
      community,
      runsNatively: runsNatively.after,
    },
  };
}

/** The scan of a digest a preview showed, asking nothing: what an open card reads while a scan runs. Without plugin scans, none. */
const scanOf = memberProcedure.input(z.object({ digest: z.string().regex(/^[0-9a-f]{64}$/) })).handler(async ({ input, context }) => {
  const scan = context.pluginScans ? await context.pluginScans.scanOf(input.digest) : null;
  return { scan: scan && context.job ? forJob(scan) : scan, by: context.pluginScans?.by ?? null };
});

const preview = memberProcedure
  .input(
    EntryRef.extend({ scanAgain: z.boolean().default(false), /** The latest scanned version's commit, as a preview offered it. */ sha: Commit.optional() }),
  )
  .handler(async ({ input, context }) => {
    const { sha } = input;
    const at = sha ? (market: MarketplaceRow, entry: MarketplaceEntry) => atCommit(context, market, entry, sha) : undefined;
    const { market, entry, read, preview } = await readForReview(context.db, context.access.workspaceId, input, !!context.gitFileUrls, at);
    const where = { marketplaceUrl: market.url, entryName: entry.name, sha: read.sha, listed: listed(entry, sha), ...(input.scanAgain ? { again: true } : {}) };
    const shown = await shownScan(context, read, where);
    return { ...preview, ...shown, ...(sha ? {} : await scannedVersion(context, market, entry, { sha: read.sha, ...shown })) };
  });

/** A read's commit came from the marketplace's own listing (the stored one) or the tip of its ref: not a commit asked for, not a skill site. */
const listed = (entry: { source: { type: string } }, sha: string | undefined) => !sha && entry.source.type !== "well-known";

/** One MCP server's settings: `${VAR}` name → value. */
const ServerSettings = z.record(z.string().max(100), HeaderValue).refine((s) => Object.keys(s).length <= 50, "At most 50 settings per MCP server");

const InstallInput = EntryRef.extend({
  /** Install the whole plugin, for the agents granted it, without importing components: its CLI sessions mount it whole. */
  nativeInstall: z.boolean().default(false),
  skills: z.array(z.string().max(64)).max(200).default([]),
  mcpServers: z.array(z.string().max(100)).max(100).default([]),
  agents: z.array(z.string().max(100)).max(100).default([]),
  /** The harness the plugin's agents run on; required when `agents` isn't empty. */
  harnessId: z.string().max(64).optional(),
  /** `preview`'s `reviewed`: the install makes what the owner saw at that commit, else `CONFLICT`. */
  reviewed: z.string().max(64).optional(),
  /** With plugin scans: the scan `preview` showed, or the manager's choice to install without one (`plugins/scan-check.ts`). */
  scan: ScanChoice.optional(),
  /** The commit `preview` was read at, when it offered the latest scanned version: checked again as the one offered now. */
  sha: Commit.optional(),
  /** The definitions to set up once installed, as `setUp` takes them; needs `reviewed`. */
  setup: SetupPick.optional(),
  /** MCP server name → its settings. */
  settings: z
    .record(z.string().max(100), ServerSettings)
    .refine((s) => Object.keys(s).length <= 100, "At most 100 MCP servers")
    .default({}),
});

const unique = (names: string[]) => [...new Set(names)];

/** What broke one of the install's unique keys, said as such; any other error as it is. */
function refusedInstall(err: unknown, name: string, plugin: string): never {
  const broken = uniqueConstraint(err);
  if (broken === "skill_packages_workspace_name") throw new ORPCError("CONFLICT", message("plugins.install.skillTaken", { name }));
  if (broken !== null) throw new ORPCError("CONFLICT", message("plugins.install.installed", { plugin }));
  throw err;
}

/**
 * Installs the components the owner ticked: skills as one read-only package, HTTP MCP servers as
 * HTTP tools (settings sealed), agents on the chosen harness with the plugin's imported skills and
 * tools. Everything is stored in one transaction; the tools' actions are listed afterwards.
 */
export const install = permittedTo("plugins")
  .input(InstallInput)
  .handler(({ input, context }) =>
    acted("install", undefined, async () => {
      const picked = { skills: unique(input.skills), mcpServers: unique(input.mcpServers), agents: unique(input.agents) };
      const setupPicked = !!input.setup && Object.values(input.setup).some((v) => Array.isArray(v) && v.length > 0);
      const nothingPicked = !picked.skills.length && !picked.mcpServers.length && !picked.agents.length && !setupPicked;
      const { harnessId } = input;
      // From a Job's approved item: bound to the commit shown, skills and the setup only. A server
      // (its address, its settings), an agent file (its tools' default grants) and a native install are the owner's to give.
      if (context.job && (input.nativeInstall || Object.keys(input.settings).length || picked.mcpServers.length || picked.agents.length)) {
        throw new ORPCError("FORBIDDEN", message("plugins.install.proposed"));
      }
      if (picked.agents.length && !harnessId) throw new ORPCError("BAD_REQUEST", message("plugins.install.pickHarness"));
      if (picked.agents.length && harnessId) {
        const [harness] = await context.db
          .select({ id: harnesses.id })
          .from(harnesses)
          .where(and(eq(harnesses.id, harnessId), eq(harnesses.workspaceId, context.access.workspaceId)));
        if (!harness) throw new ORPCError("NOT_FOUND", message("plugins.install.harnessNotFound"));
      }
      const market = await findMarketplace(context.db, context.access.workspaceId, input.marketplaceId);
      const entry = findEntry(market, input.entryName);
      const at = await atCommit(context, market, entry, input.sha);
      const read = await readEntry(market, entry, !!context.gitFileUrls, at);
      const { contents, files, nativeFiles, url, sha, nativeRoot } = read;
      // A plugin with definitions is worth installing for them alone: they are registered, and set up later.
      const { agents: agentDefs, primitives, triggers } = contents.definitions;
      if (nothingPicked && !input.nativeInstall && !agentDefs.length && !primitives.length && !triggers.length) {
        throw new ORPCError("BAD_REQUEST", message("plugins.install.pickSomething"));
      }
      // Whatever it picks: its skills' files and its agents' instructions are what the owner saw too.
      if (reviewToken({ sha, url, contents, ...(nativeRoot ? { nativeRoot } : {}) }, nativeReview(undefined, nativeFiles).digest) !== input.reviewed) {
        throw new ORPCError("CONFLICT", message("plugins.install.changed", { plugin: entry.name }));
      }
      const scanned = await checkScan(
        context,
        read,
        { marketplaceUrl: market.url, entryName: entry.name, sha, listed: listed(entry, at) },
        input.scan,
        entry.name,
      );
      const chosen = picked.skills.length ? chosenSkills(contents, picked.skills) : null;
      const community = await fromDirectory(context.db, context.access.workspaceId, [market.url, url]);
      // A page's card never shows a community plugin's files: found since the page read it, the person reviews them in Plugins.
      if (community && context.pageAct) throw new ORPCError("CONFLICT", message("pages.pluginInstallReview", { plugin: entry.name }));
      const pluginId = newId("plugin");
      const servers = picked.mcpServers.map((serverName) => {
        const server = contents.mcpServers.find((s) => s.name === serverName);
        if (!server) throw new ORPCError("BAD_REQUEST", message("plugins.install.noServer", { name: serverName }));
        // Runner tools (stdio servers) come with the runner's MCP servers.
        if (server.type !== "http") throw new ORPCError("BAD_REQUEST", message("plugins.install.serverOnMachine", { name: serverName }));
        return { name: server.name, fields: httpTool(server, input.settings[server.name] ?? {}, pluginId) };
      });
      const agents = picked.agents.map((agentName) => {
        const agent = contents.agents.find((a) => a.name === agentName);
        if (!agent) throw new ORPCError("BAD_REQUEST", message("plugins.install.noAgent", { name: agentName }));
        return agent;
      });
      const name = packageName(entry.name);
      const description = (entry.description ?? "").slice(0, MAX_DESCRIPTION);
      let created: { tools: (typeof toolsTable.$inferSelect)[]; agentIds: string[] };
      try {
        created = await context.db.transaction(async (tx) => {
          const workspaceId = context.access.workspaceId;
          await tx.insert(pluginsTable).values({
            id: pluginId,
            ownerId: context.actorId,
            workspaceId,
            name: entry.name,
            description,
            marketplaceId: market.id,
            entryName: entry.name,
            url,
            sha,
            nativeRoot: nativeRoot ?? null,
            nativeWanted: input.nativeInstall,
            community,
            layout: contents.layout,
            components: componentsOf(contents),
            definitions: contents.definitions,
            notImported: contents.notImported,
            ...{ contentDigest: scanned.digest, version: contents.version },
          });
          if (scanned.unscanned) await recordUnscanned(tx, context, pluginId, "install");
          // The whole plugin was asked for, for its agents' CLI sessions.
          if (input.nativeInstall)
            await recordAudit(tx, {
              workspaceId,
              ownerId: context.actorId,
              actor: { type: "user", userId: context.actorId },
              action: "plugin.nativeWanted",
              resource: { type: "plugin", id: pluginId },
            });
          // A native revision only from a person's call or an approved proposal item (`movesNativePin`).
          await tx
            .update(pluginsTable)
            .set({
              digest: await storePluginFiles(tx, pluginId, files),
              // A page installs skills only: the native revision waits for its own review (`approveNative`).
              ...(movesNativePin(context) && !context.pageAct ? await nativePin(tx, pluginId, nativeFiles, sha, scanned.digest) : {}),
            })
            .where(eq(pluginsTable.id, pluginId));
          const packageId = chosen ? newId("skillpkg") : null;
          if (chosen && packageId) {
            const row = { id: packageId, ownerId: context.actorId, workspaceId, description, pluginId, community };
            await tx.insert(skillPackages).values({ ...row, name: await skillPackageName(tx, workspaceId, name) });
            await store(tx, null, packageId, chosen.files, chosen.skills);
            await storeUpstream(tx, packageId, chosen.files);
          }
          const tools = [];
          for (const server of servers) {
            tools.push(await insertTool(tx, context.secrets, context.actorId, workspaceId, { ...server.fields, name: toolName(server.name) }));
          }
          const agentIds: string[] = [];
          for (const agent of agents) {
            const id = newId("agent");
            // The agent file's `tools` and `model` aren't read: the harness decides them.
            await tx.insert(agentsTable).values({
              id,
              ownerId: context.actorId,
              workspaceId,
              name: agentName(agent.name),
              harnessId: harnessId!,
              systemPrompt: agent.systemPrompt,
              pluginId,
              pluginComponent: agent.name,
            });
            if (packageId) await tx.insert(agentSkills).values({ agentId: id, packageId });
            if (tools.length) await tx.insert(agentTools).values(tools.map((t) => ({ agentId: id, toolId: t.id })));
            agentIds.push(id);
          }
          // What the setup would make, checked before anything is kept: a pick it can't make refuses the install.
          if (setupPicked) await setupItems(tx, context.access.workspaceId, pluginId, input.setup!, { fromInstall: true });
          await recordPluginLife(tx, context, "plugin.installed", pluginId, { skills: Number(!!packageId), tools: tools.length, agents: agentIds.length });
          // A page's install (`pages/plugin-acts.ts`): its row, with its opener's manager role read here.
          await context.pageAct?.(tx, pluginId);
          return { tools, agentIds };
        });
      } catch (err) {
        refusedInstall(err, name, entry.name);
      }
      for (const tool of created.tools) await refreshActions(context.db, context.secrets, context.tools, tool);
      const made = { pluginId, toolIds: created.tools.map((t) => t.id), agentIds: created.agentIds };
      if (!setupPicked) return { ...made, setup: undefined };
      // Set up as `setUp` does, from the definitions the token covers: an item refused leaves the plugin installed, and Set up goes on from there.
      const items = await setupItems(context.db, context.access.workspaceId, pluginId, input.setup!, { fromInstall: true });
      // From a Job, under its context: its approved item is the owner's approval, and each item's procedure checks it as it does a call of the owner.
      const { outcomes } = await runItemsAsOwner(context, pluginId, items.items, items.sha);
      return { ...made, setup: { outcomes, waiting: items.waiting } };
    }),
  );

type Named = { id: string; name: string };

type CreatedKind = (typeof CREATED_KINDS)[number];

/**
 * For each plugin, what it lists as created as it is now, by kind: a row deleted since is left
 * out, as is a trigger `reader` may not open, and a field or trigger reads with its table or agent. So are a table in `hidden`, which the
 * reader may not open, and its fields.
 */
async function createdNames(db: Db, workspaceId: string, rows: PluginRow[], hidden: Set<string>, reader: TriggerReader) {
  const all = (kind: CreatedKind) => [...new Set(rows.flatMap((r) => r.created[kind] ?? []))];
  const load = async (ids: string[], query: (ids: string[]) => Promise<Named[]>) => new Map((ids.length ? await query(ids) : []).map((r) => [r.id, r]));
  const found = {
    table: await load(all("table"), (ids) =>
      db
        .select({ id: tablesTable.id, name: tablesTable.name })
        .from(tablesTable)
        .where(and(inArray(tablesTable.id, ids), eq(tablesTable.workspaceId, workspaceId), notInArray(tablesTable.id, [...hidden]))),
    ),
    field: await load(all("field"), (ids) =>
      db
        .select({ id: fieldsTable.id, name: sql<string>`${tablesTable.name} || '.' || ${fieldsTable.name}` })
        .from(fieldsTable)
        .innerJoin(tablesTable, eq(tablesTable.id, fieldsTable.tableId))
        .where(
          and(
            inArray(fieldsTable.id, ids),
            notInArray(fieldsTable.tableId, [...hidden]),
            inArray(fieldsTable.tableId, db.select({ id: tablesTable.id }).from(tablesTable).where(eq(tablesTable.workspaceId, workspaceId))),
          ),
        ),
    ),
    agent: await load(all("agent"), (ids) =>
      db
        .select({ id: agentsTable.id, name: agentsTable.name })
        .from(agentsTable)
        .where(and(inArray(agentsTable.id, ids), eq(agentsTable.workspaceId, workspaceId))),
    ),
    trigger: await load(all("trigger"), (ids) =>
      db
        .select({ id: triggersTable.id, name: sql<string>`${agentsTable.name} || ': ' || ${triggersTable.name}` })
        .from(triggersTable)
        .innerJoin(agentsTable, eq(agentsTable.id, triggersTable.agentId))
        .where(
          and(
            inArray(triggersTable.id, ids),
            openTrigger(reader),
            inArray(triggersTable.agentId, db.select({ id: agentsTable.id }).from(agentsTable).where(eq(agentsTable.workspaceId, workspaceId))),
          ),
        ),
    ),
    tool: await load(all("tool"), (ids) =>
      db
        .select({ id: toolsTable.id, name: toolsTable.name })
        .from(toolsTable)
        .where(and(inArray(toolsTable.id, ids), eq(toolsTable.workspaceId, workspaceId))),
    ),
  };
  return new Map(
    rows.map((r) => [
      r.id,
      Object.fromEntries(CREATED_KINDS.map((kind) => [kind, (r.created[kind] ?? []).flatMap((id) => found[kind].get(id) ?? [])])) as Record<
        CreatedKind,
        Named[]
      >,
    ]),
  );
}

/** The kind a definition's key in `created.from` makes. */
const MADE: Record<"primitive" | "agent" | "trigger", CreatedKind> = { primitive: "table", agent: "agent", trigger: "trigger" };

/**
 * A plugin's definitions, each with whether what was set up from it is still there: not that of a table in `hidden`. An agent
 * template is set up while an agent follows it (`following`, their templates), a trigger while it is still the plugin's (`linked`): one
 * unlinked with its agent is offered again; a generated plugin's drafts, by what it recorded.
 */
function definitionsView(
  row: PluginRow,
  named: Record<CreatedKind, Named[]>,
  hidden: Set<string>,
  following?: { templates: (string | null)[]; linked: Set<string> },
) {
  const setUp = (key: "primitive" | "agent" | "trigger", name: string) => {
    if (key === "agent" && following) return following.templates.some((t) => t !== null && t.toLowerCase() === name.toLowerCase());
    const id = row.created.from?.[`${key}:${name}`];
    if (key === "trigger" && following && (id === undefined || !following.linked.has(id))) return false;
    return id !== undefined && named[MADE[key]].some((n) => n.id === id);
  };
  const { agents, primitives, triggers } = row.definitions;
  return {
    agents: agents.map((d) => ({
      name: d.name,
      description: d.description,
      harness: d.harness ?? null,
      selfLearning: d.selfLearning ?? [],
      setUp: setUp("agent", d.name),
    })),
    primitives: primitives
      .filter((d) => !hidden.has(row.created.from?.[`primitive:${d.name}`] ?? ""))
      .map((d) => ({ name: d.name, setUp: setUp("primitive", d.name) })),
    triggers: triggers.map((d) => ({ name: d.name, agent: d.agent, setUp: setUp("trigger", d.name) })),
  };
}

/** `a` and then those of `b` it doesn't hold, by id. */
export const merged = (a: Named[], b: Named[]) => [...a, ...b.filter((n) => !a.some((m) => m.id === n.id))];

/** Each plugin's update by itself (`autoUpdateOf`), by plugin id. */
async function autoUpdates(db: Db, scans: PluginScans | undefined, rows: PluginRow[], markets: { id: string; kind: string }[]) {
  const ids = [...new Set(rows.flatMap((r) => (r.autoUpdateBy ? [r.autoUpdateBy] : [])))];
  const names = new Map(
    ids.length ? (await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, ids))).map((u) => [u.id, u.name]) : [],
  );
  const auto = new Map<string, Awaited<ReturnType<typeof autoUpdateOf>>>();
  for (const r of rows)
    auto.set(r.id, await autoUpdateOf(scans, r, r.source === "generated" || markets.find((m) => m.id === r.marketplaceId)?.kind === "well-known", names));
  return auto;
}

export const list = memberProcedure.handler(async ({ context }) => {
  const rows = await context.db.select().from(pluginsTable).where(eq(pluginsTable.workspaceId, context.access.workspaceId)).orderBy(asc(pluginsTable.name));
  const ids = rows.map((r) => r.id);
  const packages = ids.length ? await context.db.select().from(skillPackages).where(inArray(skillPackages.pluginId, ids)) : [];
  const skillRows = packages.length
    ? await context.db
        .select()
        .from(skillsTable)
        .where(
          inArray(
            skillsTable.packageId,
            packages.map((p) => p.id),
          ),
        )
        .orderBy(asc(skillsTable.name))
    : [];
  const markets = await context.db.select().from(marketplacesTable).where(eq(marketplacesTable.workspaceId, context.access.workspaceId));
  const toolRows = ids.length
    ? await context.db
        .select({ id: toolsTable.id, name: toolsTable.name, pluginId: toolsTable.pluginId, component: toolsTable.pluginComponent })
        .from(toolsTable)
        .where(inArray(toolsTable.pluginId, ids))
        .orderBy(asc(toolsTable.name))
    : [];
  const agentRows = ids.length
    ? await context.db
        .select({ id: agentsTable.id, name: agentsTable.name, pluginId: agentsTable.pluginId, component: agentsTable.pluginComponent })
        .from(agentsTable)
        .where(inArray(agentsTable.pluginId, ids))
        .orderBy(asc(agentsTable.name))
    : [];
  // The plugins' triggers still theirs: one unlinked with its agent is set up no more.
  const linked = new Set(
    ids.length ? (await context.db.select({ id: triggersTable.id }).from(triggersTable).where(inArray(triggersTable.pluginId, ids))).map((t) => t.id) : [],
  );
  const hidden = await hiddenTables(context.db, tableCaller(context));
  const created = await createdNames(context.db, context.access.workspaceId, rows, hidden, triggerReader(context));
  const auto = await autoUpdates(context.db, context.pluginScans, rows, markets);
  // With plugin scans: whose native revision no new session gets, its read found malicious (`plugins/native-withheld.ts`).
  const withheld = await withheldNative(context.db, context.pluginScans, ids);
  // With plugin scans, for a person: the installed version's scan, asking nothing (null: installed before scans), and who
  // scans. A Job gets none: a finding's file name is the plugin author's text, which only a steering read may hand it.
  const scans = context.job ? undefined : context.pluginScans;
  const scanned = new Map(scans ? await Promise.all(rows.map(async (r) => [r.id, r.contentDigest ? await scans.scanOf(r.contentDigest) : null] as const)) : []);
  const installedScan = (r: PluginRow): { scan?: ScanState | null; scannedBy?: PluginScans["by"] } =>
    scans ? { scan: scanned.get(r.id) ?? null, scannedBy: scans.by } : {};
  // What Stem found in a newer version: theirs who install plugins.
  const manages = await allowed(context, "plugins");
  const found = manages ? await notesFound(context.db, ids, context.actorId) : new Map<string, never>();
  const history = manages ? await notesHistory(context.db, ids) : new Map<string, never>();
  return rows.map((r) => {
    const named = created.get(r.id)!;
    if (r.source === "generated") {
      return {
        id: r.id,
        name: r.name,
        description: r.description,
        source: r.source,
        marketplace: null,
        url: null,
        sha: null,
        updatedAt: r.updatedAt,
        packageId: null,
        skills: [],
        tools: named.tool,
        agents: named.agent,
        tables: named.table,
        fields: named.field,
        triggers: named.trigger,
        definitions: definitionsView(r, named, hidden),
        available: { skills: [], mcpServers: [], agents: [] },
        notImported: [],
        autoUpdate: auto.get(r.id)!,
        availableSha: null,
        found: null,
        history: null,
        nativeBehind: false,
        ...(context.pluginScans ? { nativeWithheld: false } : {}),
        community: false,
      };
    }
    const pkg = packages.find((p) => p.pluginId === r.id);
    // Its code moved past its native revision (or none was kept): a manager may approve it (`approveNative`). A community
    // plugin's runs nowhere: nothing to approve.
    const nativeBehind = !r.community && markets.find((m) => m.id === r.marketplaceId)?.kind === "marketplace" && r.nativeSha !== r.sha;
    const imported = skillRows.filter((s) => s.packageId === pkg?.id).map((s) => ({ name: s.name, description: s.description }));
    const tools = toolRows.filter((t) => t.pluginId === r.id);
    const agents = agentRows.filter((a) => a.pluginId === r.id);
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      source: r.source,
      marketplace: markets.find((m) => m.id === r.marketplaceId)?.name ?? "",
      url: r.url,
      sha: r.sha,
      autoUpdate: auto.get(r.id)!,
      found: found.get(r.id) ?? null,
      history: history.get(r.id) ?? null,
      nativeBehind,
      ...(context.pluginScans ? { nativeWithheld: withheld.has(r.id) } : {}),
      ...installedScan(r),
      // The newer version on offer (`plugins/follow.ts`): with plugin scans the latest scanned one, without the listed one.
      availableSha: r.availableSha,
      community: r.community,
      updatedAt: r.updatedAt,
      // The package its skills were imported as: what an agent's skillPackageIds names.
      packageId: pkg?.id ?? null,
      skills: imported,
      // Only what is linked to it: a catalog tool its setup added has no plugin_id and is not its own.
      tools: tools.map(({ id, name }) => ({ id, name })),
      agents: merged(
        agents.map(({ id, name }) => ({ id, name })),
        named.agent,
      ),
      tables: named.table,
      fields: named.field,
      triggers: named.trigger,
      definitions: definitionsView(r, named, hidden, { templates: agents.map((a) => a.component), linked }),
      // What the plugin offers that wasn't imported (or was added upstream since).
      available: {
        skills: r.components.skills.filter((s) => !imported.some((i) => i.name === s.name)),
        mcpServers: r.components.mcpServers.filter((s) => !tools.some((t) => t.component === s.name)),
        agents: r.components.agents.filter((a) => !agents.some((i) => i.component === a.name)),
      },
      notImported: r.notImported,
    };
  });
});

const SetupInput = z.object({ id: z.string(), pick: SetupPick });

const setupReview = (items: unknown) => canonicalHash(items);

/** The items `setUp` would make now, in words as a proposal shows them, and what can't be made yet. */
const setupPreview = memberProcedure.input(SetupInput).handler(async ({ input, context }) => {
  const setup = await setupItems(context.db, context.access.workspaceId, input.id, input.pick);
  const { items, names } = await itemsView(context.db, context.access.workspaceId, setup.items, { userId: context.actorId });
  // A tool it adds that templates ask for: offered, ticked, to the agents made from them (`setUp`'s `give`).
  const offers = await toolOffers(context.db, context.access.workspaceId, input.id, setup.items);
  return { items, names, waiting: setup.waiting, offers, reviewed: setupReview(setup.items) };
});

/**
 * Sets up the definitions picked: the same items an approved proposal would make, made by the
 * owner, who is the person approving. Stops at the first refusal; the next run resumes.
 */
const setUp = permittedTo("plugins")
  // `runId`: the caller's conversation whose setup card sets up a drafted agent; it wakes once an agent is made.
  .input(
    SetupInput.extend({
      reviewed: z.string().length(64),
      runId: z.string().max(100).optional(),
      /** Each tool it adds with an agent it goes to, as the preview offered them (`offers`). */
      give: z
        .array(z.object({ tool: z.string().max(200), agentId: z.string().max(64) }))
        .max(500)
        .default([]),
    }),
  )
  .handler(async ({ input, context }) => {
    if (input.runId !== undefined) await ownRun(context, input.runId);
    await refusePlugin(context.db, context, (await findPlugin(context.db, context.access.workspaceId, input.id)).created);
    // The drafts of this plugin the conversation waits on: only one of them made wakes it.
    const waiting = input.runId
      ? (await setupReadiness(context, context.access.workspaceId, input.runId)).steps.flatMap((s) =>
          // A draft its runner or model left again since the sheet opened still counts.
          (s.kind === "set-up" || s.kind === "runner" || s.kind === "harness") && s.pluginId === input.id ? [`agent:${s.name}`.toLowerCase()] : [],
        )
      : [];
    const setup = await setupItems(context.db, context.access.workspaceId, input.id, input.pick);
    if (setupReview(setup.items) !== input.reviewed) throw new ORPCError("CONFLICT", message("plugins.setup.changed"));
    // No agent is made from a template of a plugin whose installed version was found to be malware (`templateOf`).
    if (setup.items.some((i) => i.tool === "agents_create") && context.pluginScans) {
      const [row] = await context.db
        .select({ name: pluginsTable.name, contentDigest: pluginsTable.contentDigest })
        .from(pluginsTable)
        .where(and(eq(pluginsTable.id, input.id), eq(pluginsTable.workspaceId, context.access.workspaceId)));
      const scan = row?.contentDigest ? await context.pluginScans.scanOf(row.contentDigest) : null;
      if (scan?.status === "scanned" && scan.verdict === "malicious")
        throw new ORPCError("FORBIDDEN", message("agent.template.malware", { plugin: row!.name }));
    }
    const offers = await toolOffers(context.db, context.access.workspaceId, input.id, setup.items);
    // Given only to an agent the sheet offered it to, refused before anything is made.
    const offered = new Set(offers.flatMap((o) => o.agents.map((a) => `${o.tool}\n${a.id}`)));
    if (input.give.some((g) => !offered.has(`${g.tool}\n${g.agentId}`))) throw new ORPCError("BAD_REQUEST", message("plugins.setup.notOffered"));
    const { outcomes } = await runItemsAsOwner(context, input.id, setup.items, setup.sha);
    const given = input.give.length ? await giveTools(context, input.id, offers, outcomes, input.give) : [];
    const agent = outcomes.find((o) => o.outcome === "made" && o.tool === "agents_create" && o.id && waiting.includes(o.from?.toLowerCase() ?? ""));
    // A step of the conversation's setup just done: its agent carries on. A wake that fails never fails the setup.
    if (input.runId && agent)
      await context.engine
        .wakeChat(input.runId, { kind: "event", event: "agent-set-up", agentId: agent.id!, name: agent.from!.slice("agent:".length) }, context.actorId)
        .catch((error: unknown) => logError("setup wake failed", error, { ref: input.runId }));
    return { outcomes, waiting: setup.waiting, ...(given.length ? { given } : {}) };
  });

/** How many waiting items of a trigger on hold the person was told a change drops (`triggers.update`). */
const Expected = z.number().int().min(0).optional();

/**
 * Puts a field of a plugin's agent or tool back to the plugin's value, through the element's own
 * update, so every check of an ordinary change applies (a tool sent back to another origin loses its headers).
 */
const resetOverride = permittedTo("plugins")
  .input(
    z.object({
      kind: z.enum(["tool", "trigger", "skill"]),
      id: z.string().max(64),
      field: z.string().max(600),
      /** A tool's `reviewed` as the page opened on it: its plugin's address drops the headers entered for another (`tools.update`). */
      reviewed: Reviewed.optional(),
      /** A trigger on hold: how many waiting items the person was told this drops (`triggers.update`). */
      expected: Expected,
    }),
  )
  .handler(async ({ input, context }) => {
    const { kind, id, field, expected } = input;
    if (kind === "skill") {
      // A skill's fields are its files: `file:<path>`.
      if (!field.startsWith("file:")) throw new ORPCError("BAD_REQUEST", message("plugins.override.notField"));
      await context.db.transaction(async (tx) => resetFile(tx, calledBy(context), id, field.slice("file:".length)));
      await context.engine.narrowWorkspaceSessions(context.access.workspaceId, context.db);
      return { overridden: [] };
    }
    if (!(ELEMENT_FIELDS[kind].overridable as readonly string[]).includes(field)) throw new ORPCError("BAD_REQUEST", message("plugins.override.notField"));
    const table = kind === "tool" ? toolsTable : triggersTable;
    const [row] = await context.db
      .select({ upstream: table.upstream })
      .from(table)
      // The workspace's element: a trigger through its agent.
      .where(
        and(
          eq(table.id, id),
          kind === "trigger"
            ? and(
                inArray(
                  triggersTable.agentId,
                  context.db.select({ id: agentsTable.id }).from(agentsTable).where(eq(agentsTable.workspaceId, context.access.workspaceId)),
                ),
                openTrigger(triggerReader(context)),
              )
            : eq(toolsTable.workspaceId, context.access.workspaceId),
        ),
      );
    if (!row) throw new ORPCError("NOT_FOUND", message("plugins.override.notFound"));
    if (!row.upstream || !(field in row.upstream)) throw new ORPCError("BAD_REQUEST", message("plugins.override.noValue"));
    const value = { [field]: row.upstream[field] };
    // The setting that filled it was sealed with the address the override replaced.
    if (kind === "tool" && field === "url" && hasPlaceholder(String(value.url))) {
      throw new ORPCError("BAD_REQUEST", message("plugins.override.needsSetting"));
    }
    return writeFields(context, kind, id, kind === "tool" ? { ...value, reviewed: input.reviewed } : kind === "trigger" ? { ...value, expected } : value);
  });

const ElementRef = z.object({ kind: z.enum(["tool", "trigger", "skill_file"]), id: z.string().max(64) });

/** The conflicts of one of a plugin's elements: with Stem, waiting for the owner's Approval, or theirs again. */
export const conflicts = memberProcedure
  .use(notJob)
  .input(ElementRef)
  .handler(async ({ input, context }) => {
    const rows = await context.db
      .select()
      .from(pluginConflicts)
      .where(
        and(
          inArray(
            pluginConflicts.pluginId,
            context.db.select({ id: pluginsTable.id }).from(pluginsTable).where(eq(pluginsTable.workspaceId, context.access.workspaceId)),
          ),
          eq(pluginConflicts.kind, input.kind),
          eq(pluginConflicts.elementId, input.id),
        ),
      )
      .orderBy(asc(pluginConflicts.field));
    if ((await closedConflicts(triggerReader(context), rows)).size) return [];
    // The values as they are now, which the owner decides on: a choice carries their token. Stem's
    // merged value is answered in the Inbox, where the page links (`approvalId`, once its Job ended).
    return Promise.all(
      rows.map(async (r) => ({ ...(await conflictView(context.db, r)), approvalId: r.status === "approval" ? await approvalOf(context.db, r.runId) : null })),
    );
  });

/**
 * The owner's choice on a conflict: on Stem's merged value, accept or decline it; on one that is
 * theirs again, keep their value, take the plugin's, or hand it to Stem once more.
 */
const resolveConflict = permittedTo("plugins")
  .use(notJob)
  .input(
    z.object({
      id: z.string().max(64),
      choice: z.enum(["accept", "decline", "mine", "plugin", "stem"]),
      reviewed: z.string().length(64),
      /** `plugin` on a trigger on hold: how many waiting items the person was told it drops (`triggers.update`). */
      expected: Expected,
    }),
  )
  .handler(async ({ input, context }) => {
    // Decided on the values the page showed: one that changed since (another update, an edit) is shown again.
    const [row] = await context.db
      .select()
      .from(pluginConflicts)
      .where(
        and(
          eq(pluginConflicts.id, input.id),
          inArray(
            pluginConflicts.pluginId,
            context.db.select({ id: pluginsTable.id }).from(pluginsTable).where(eq(pluginsTable.workspaceId, context.access.workspaceId)),
          ),
        ),
      );
    if (!row || (await closedConflicts(triggerReader(context), [row])).size) throw new ORPCError("NOT_FOUND", message("plugins.override.conflictNotFound"));
    await refusePlugin(context.db, context, (await findPlugin(context.db, context.access.workspaceId, row.pluginId)).created);
    if ((await conflictView(context.db, row)).reviewed !== input.reviewed) throw new ORPCError("CONFLICT", message("plugins.override.conflictChanged"));
    const actor = { type: "user" as const, userId: context.actorId };
    // A table's changes that went stale or were refused: said in the answer, not made.
    const report = { refused: [] as Refused[], stale: [] as string[] };
    if (input.choice === "accept" || input.choice === "decline") {
      if ((await answerConflict(context, actor, input.id, input.choice === "accept", row.merged, report)) === "gone")
        throw new ORPCError("NOT_FOUND", message("plugins.override.conflictNotFound"));
    } else if (input.choice === "mine" || input.choice === "plugin") {
      await ownerChoice(context, actor, input.id, input.choice, input.expected);
    } else {
      const [c] = await context.db
        .select()
        .from(pluginConflicts)
        .where(
          and(
            eq(pluginConflicts.id, input.id),
            inArray(
              pluginConflicts.pluginId,
              context.db.select({ id: pluginsTable.id }).from(pluginsTable).where(eq(pluginsTable.workspaceId, context.access.workspaceId)),
            ),
            eq(pluginConflicts.status, "open"),
          ),
        );
      if (!c) throw new ORPCError("NOT_FOUND", message("plugins.override.conflictNotFound"));
      const now = await fieldNow(context.db, c);
      const assistant = await findAssistant(context.db, context.access.workspaceId);
      if (!now) throw new ORPCError("BAD_REQUEST", message("plugins.override.notPlugins"));
      if (!assistant) throw new ORPCError("BAD_REQUEST", message("plugins.update.assistantFirst"));
      const table = elementTable(c.kind);
      const [element] = await context.db.select({ name: table.name }).from(table).where(eq(table.id, c.elementId));
      // Handed off again against the values as they are now.
      await handToStem(context, c.pluginId, assistant.agentId, [
        {
          key: `${c.kind}:${c.elementId}:${c.field}`,
          kind: c.kind === "skill_file" ? "skill" : (c.kind as UpdatableKind),
          id: c.elementId,
          name: element?.name ?? c.kind,
          field: c.field,
          old: c.old,
          mine: now.value,
          next: now.plugin,
        },
      ]);
    }
    await context.engine.narrowWorkspaceSessions(context.access.workspaceId, context.db);
    return { ok: true, ...(report.refused.length ? { refused: report.refused } : {}), ...(report.stale.length ? { stale: report.stale } : {}) };
  });

export const plugins = {
  discover,
  preview,
  scanOf,
  install,
  list,
  uninstallPreview,
  uninstall,
  update,
  setupPreview,
  setUp,
  resetOverride,
  addServer,
  updatePreview,
  conflicts,
  resolveConflict,
  tableChanges: tableChangesOf,
  applyTableChange,
  approveNative,
  nativePreview,
  setAutoUpdate,
  setReleaseNotes,
  releaseNotes,
};
