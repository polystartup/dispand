import { managerProcedure, memberProcedure } from "../rpc/context.ts";
import { isNativePluginPath } from "@dispand/runner-protocol";
import { lstat, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { type Db } from "../db/client.ts";
import { marketplaces as marketplacesTable, plugins as pluginsTable } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { external, message, reasonOf, say, type Text } from "../messages/index.ts";
import { SKILL_NAME } from "../skills/package.ts";
import { type Tx } from "../skills/procedures.ts";
import { readChangelog } from "./release-notes.ts";
import { fetchGit, GitError } from "./git.ts";
import { BUILT_IN_MARKETPLACES, MarketplaceError, type MarketplaceEntry, type MarketplaceKind, onePlugin, parseMarketplace } from "./marketplace.ts";
import { readWellKnownIndex, readWellKnownSkills, WellKnownError, wellKnownIndexUrl } from "./well-known.ts";
import { type PluginContents, readPlugin, resolvePluginRoot } from "./read-plugin.ts";
import { MAX_RUNNER_FILES, Notes, PluginError, readRunnerFiles, withBudget, isDir, kindAt } from "./fs.ts";
import { type PluginFile } from "./runner-servers.ts";
import { Id } from "./common.ts";
import { marketplaceUrl } from "./names.ts";

export { marketplaceUrl };

export type MarketplaceRow = typeof marketplacesTable.$inferSelect;

/** Gives a new owner the built-in marketplaces, unsynced. */
export async function seedMarketplaces(tx: Tx, ownerId: string, workspaceId: string): Promise<void> {
  await tx
    .insert(marketplacesTable)
    .values(BUILT_IN_MARKETPLACES.map((m) => ({ id: newId("mkt"), ownerId, workspaceId, name: m.name, url: m.url, builtIn: true })));
}

/** A Git repository of skills is named after its repository: `https://host/acme/skills.git` is `skills`. */
function repoName(url: string): string {
  const last = new URL(url).pathname.replace(/\/+$/, "").split("/").pop() ?? "";
  return last.replace(/\.git$/, "").slice(0, 200) || new URL(url).hostname;
}

/**
 * Reads what a marketplace row lists. A skill site's index (`well-known`) is one entry; a Git
 * repository is a marketplace when it has `.claude-plugin/marketplace.json`, else a skill
 * repository (one entry, its `skills/` folder) when it has `skills/`, else a marketplace of one
 * plugin (its root) when it has `.claude-plugin/plugin.json`, else a skill repository of one skill
 * (its root) when it has a `SKILL.md`.
 */
async function readSource(
  kind: "git" | "well-known",
  url: string,
  allowFile: boolean,
): Promise<{ kind: MarketplaceKind; name: string; entries: MarketplaceEntry[] }> {
  if (kind === "well-known") {
    const skills = await readWellKnownIndex(url);
    const host = new URL(url).hostname;
    // Only names a skill can have reach the stored description.
    const names = skills
      .map((s) => s.name)
      .filter((n) => SKILL_NAME.test(n))
      .join(", ");
    const description = `${skills.length} ${skills.length === 1 ? "skill" : "skills"}: ${names}`;
    return {
      kind: "well-known",
      name: host,
      entries: [{ name: host, description: [...description].slice(0, 1000).join(""), source: { type: "well-known", url } }],
    };
  }
  const checkout = await fetchGit(url, { allowFile });
  try {
    const listed = await lstat(join(checkout.dir, ".claude-plugin", "marketplace.json")).catch(() => null);
    if (!listed && (await isDir(join(checkout.dir, "skills")))) {
      const name = repoName(url);
      return { kind: "skill-repo", name, entries: [{ name, description: `Skills from ${url}`, source: { type: "path", path: "." } }] };
    }
    if (!listed && (await kindAt(checkout.dir, ".claude-plugin/plugin.json")) === "file") {
      const name = repoName(url);
      return { kind: "marketplace", name, entries: [await onePlugin(await realpath(checkout.dir), name)] };
    }
    if (!listed && (await kindAt(checkout.dir, "SKILL.md")) === "file") {
      const name = repoName(url);
      // `.`: the repository's root is the skill (`readSkillFolders`).
      return { kind: "skill-repo", name, entries: [{ name, description: `A skill from ${url}`, source: { type: "path", path: "." }, skills: ["."] }] };
    }
    if (!listed) throw new MarketplaceError("marketplaceFile.neither");
    return { kind: "marketplace", ...(await parseMarketplace(checkout.dir)) };
  } finally {
    await checkout.cleanup();
  }
}

/** The whole plugin for a native revision, apart from the import: one past the read's budget has none, and still imports. */
async function nativeRead(root: string): Promise<PluginFile[] | null> {
  try {
    // Its root `.mcp.json` too, which a runner's stdio files never hold (`isNativePluginPath`).
    return await withBudget(() => readRunnerFiles(root, new Notes(), isNativePluginPath));
  } catch (err) {
    if (err instanceof PluginError) return null;
    throw err;
  }
}

/**
 * Every entry of a Git marketplace at its tip, each read as a workspace's sync and `readEntry` read it (same fetch limits
 * and refusals), with no database and no workspace: a server embedding Dispand can read the built-in marketplaces
 * (`BUILT_IN_MARKETPLACES`). An entry that can't be read is said, and the others still are. Skill sites are not read here.
 */
export async function* readMarketplace(
  url: string,
  allowFile = false,
): AsyncGenerator<{ entryName: string; sha: string; read: Awaited<ReturnType<typeof readEntry>> } | { entryName: string; failed: Text }> {
  const { kind, entries } = await readSource("git", url, allowFile);
  for (const entry of entries) {
    try {
      const read = await readEntry({ url, kind }, entry, allowFile);
      yield { entryName: entry.name, sha: read.sha, read };
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      yield { entryName: entry.name, failed: reasonOf(err) };
    }
  }
}

/**
 * One entry of a Git marketplace read at `sha`, under its listing at the tip, as `readEntry` reads it, with no database
 * and no workspace; null when the listing no longer names it. The commit is the caller's: a server reading again what it
 * read before.
 */
export async function readAt(url: string, entryName: string, sha: string, allowFile = false): Promise<Awaited<ReturnType<typeof readEntry>> | null> {
  const { kind, entries } = await readSource("git", url, allowFile);
  const entry = entries.find((e) => e.name === entryName);
  return entry ? readEntry({ url, kind }, entry, allowFile, sha) : null;
}

/** Where an entry's plugin is fetched from: its own repository, or its marketplace's for a relative path (a skill site has none). */
export const sourceUrl = (market: Pick<MarketplaceRow, "url">, entry: MarketplaceEntry) => (entry.source.type === "git" ? entry.source.url : market.url);

/**
 * Fetches an entry's plugin (from its own repository, or its marketplace's for a relative path) and reads it, as the
 * listing says or at `sha`, a commit the server chose (`plugins/scan-check.ts`'s `atCommit`), under today's listing.
 */
export async function readEntry(
  market: Pick<MarketplaceRow, "url" | "kind">,
  entry: MarketplaceEntry,
  allowFile: boolean,
  sha?: string,
): Promise<{
  contents: PluginContents;
  files?: PluginFile[];
  nativeFiles?: PluginFile[];
  url: string;
  sha: string;
  nativeRoot?: string;
  changelog?: string | null;
}> {
  const { source } = entry;
  if (source.type === "unsupported") {
    if (typeof source.reason === "string") throw new ORPCError("BAD_REQUEST", external(source.reason));
    throw new ORPCError("BAD_REQUEST", message(source.reason.key, source.reason.values));
  }
  if (source.type === "well-known") return { ...(await readWellKnownSkills(source.url)), url: source.url };
  const url = sourceUrl(market, entry);
  const checkout = await fetchGit(url, sha ? { sha, allowFile } : source.type === "git" ? { ref: source.ref, sha: source.sha, allowFile } : { allowFile });
  try {
    const root = await resolvePluginRoot(checkout.dir, source.path);
    // The repository's links under the plugin, as paths from its root.
    const prefix = relative(await realpath(checkout.dir), root);
    const links = checkout.links.flatMap((l) => (prefix === "" ? [l] : l.startsWith(`${prefix}/`) ? [l.slice(prefix.length + 1)] : []));
    const contents = await readPlugin(root, entry, links);
    // A standard plugin's stdio servers run its own files on a runner: Dispand keeps them to send.
    const stdio = contents.layout === "standard" ? contents.mcpServers.filter((s) => s.type === "stdio") : [];
    const notes = new Notes();
    const files = stdio.length ? await withBudget(() => readRunnerFiles(root, notes)) : undefined;
    // Too large for a runner: the plugin installs all the same, keeping none (adding such a server is refused, `noFiles`).
    if (files === null)
      for (const s of stdio) notes.push({ component: "mcp-server", name: s.name, reason: say("notImported.runnerTooLarge", { max: MAX_RUNNER_FILES }) });
    const read = { ...contents, notImported: [...contents.notImported, ...notes.list()] };
    // The whole plugin, as a container runner mounts it natively, read apart from the stdio files
    // (what it leaves out isn't the import's). Too large: none.
    const nativeFiles = market.kind === "skill-repo" ? undefined : await nativeRead(root);
    return {
      contents: read,
      ...(files ? { files } : {}),
      ...(nativeFiles ? { nativeFiles } : {}),
      url,
      sha: checkout.sha,
      nativeRoot: prefix || ".",
      changelog: await readChangelog(root),
    };
  } finally {
    await checkout.cleanup();
  }
}

/** A package name (`SKILL_NAME`) for a plugin's skills, from the plugin's name. */
export function packageName(plugin: string): string {
  const slug = plugin
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  return slug || "plugin";
}

const Url = z.string().trim().min(1).max(2000);

export const EntryRef = z.object({ marketplaceId: z.string().max(64), entryName: z.string().max(200) });

export async function findMarketplace(db: Db | Tx, workspaceId: string, id: string): Promise<MarketplaceRow> {
  const [row] = await db
    .select()
    .from(marketplacesTable)
    .where(and(eq(marketplacesTable.id, id), eq(marketplacesTable.workspaceId, workspaceId)));
  if (!row) throw new ORPCError("NOT_FOUND", message("plugins.marketplace.notFound"));
  return row;
}

export function findEntry(market: MarketplaceRow, entryName: string): MarketplaceEntry {
  const entry = market.entries.find((e) => e.name === entryName);
  if (!entry) throw new ORPCError("NOT_FOUND", message("plugins.marketplace.noPlugin", { marketplace: market.name, plugin: entryName }));
  return entry;
}

function marketplaceView(row: MarketplaceRow) {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    kind: row.kind,
    builtIn: row.builtIn,
    plugins: row.entries.length,
    syncedAt: row.syncedAt,
    syncError: row.syncError,
  };
}

/** Reads a marketplace again: new entries on success; on failure the previous ones stay and the reason is stored. */
export async function syncMarketplace(db: Db, row: MarketplaceRow, allowFile: boolean): Promise<MarketplaceRow> {
  let set: Partial<MarketplaceRow>;
  try {
    const { kind, name, entries } = await readSource(row.kind === "well-known" ? "well-known" : "git", row.url, allowFile);
    set = { kind, name, entries, syncedAt: new Date(), syncError: null };
  } catch (e) {
    if (!(e instanceof GitError || e instanceof MarketplaceError || e instanceof WellKnownError)) throw e;
    set = { syncError: e.stored };
  }
  const [updated] = await db.update(marketplacesTable).set(set).where(eq(marketplacesTable.id, row.id)).returning();
  return updated ?? row;
}

const listMarketplaces = memberProcedure.handler(async ({ context }) => {
  const rows = await context.db
    .select()
    .from(marketplacesTable)
    .where(eq(marketplacesTable.workspaceId, context.access.workspaceId))
    .orderBy(desc(marketplacesTable.builtIn), asc(marketplacesTable.name));
  return rows.map(marketplaceView);
});

const AddInput = z.object({ url: Url, kind: z.enum(["git", "well-known"]).default("git") });

const addMarketplace = managerProcedure.input(AddInput).handler(async ({ input, context }) => {
  const url = input.kind === "well-known" ? wellKnownIndexUrl(input.url) : marketplaceUrl(input.url);
  const { kind, name, entries } = await readSource(input.kind, url, !!context.gitFileUrls);
  const id = newId("mkt");
  try {
    await context.db
      .insert(marketplacesTable)
      .values({ id, ownerId: context.actorId, workspaceId: context.access.workspaceId, name, url, kind, entries, syncedAt: new Date() });
  } catch (err) {
    const e = err as { code?: unknown; cause?: { code?: unknown } };
    if (e.code === "23505" || e.cause?.code === "23505") throw new ORPCError("CONFLICT", message("plugins.marketplace.duplicate"));
    throw err;
  }
  return marketplaceView(await findMarketplace(context.db, context.access.workspaceId, id));
});

const removeMarketplace = managerProcedure.input(Id).handler(async ({ input, context }) => {
  await context.db.transaction(async (tx) => {
    const row = await findMarketplace(tx, context.access.workspaceId, input.id);
    if (row.builtIn) throw new ORPCError("FORBIDDEN", message("plugins.marketplace.builtIn"));
    const installed = await tx.select({ name: pluginsTable.name }).from(pluginsTable).where(eq(pluginsTable.marketplaceId, row.id));
    if (installed.length > 0) {
      throw new ORPCError("CONFLICT", message("plugins.marketplace.removeFirst", { plugins: installed.map((p) => p.name) }));
    }
    await tx.delete(marketplacesTable).where(eq(marketplacesTable.id, row.id));
  });
});

export const sync = managerProcedure.input(Id).handler(async ({ input, context }) => {
  const row = await findMarketplace(context.db, context.access.workspaceId, input.id);
  return marketplaceView(await syncMarketplace(context.db, row, !!context.gitFileUrls));
});

/** An entry as Discover shows it: without the manifest parts a `strict: false` entry carries. */
function entryView(entry: MarketplaceEntry) {
  return {
    name: entry.name,
    description: entry.description ?? "",
    version: entry.version ?? null,
    source:
      entry.source.type === "unsupported"
        ? { supported: false as const, reason: typeof entry.source.reason === "string" ? { text: entry.source.reason } : entry.source.reason }
        : { supported: true as const },
  };
}

export const discover = memberProcedure.input(z.object({ query: z.string().max(200).optional() })).handler(async ({ input, context }) => {
  const markets = await context.db
    .select()
    .from(marketplacesTable)
    .where(eq(marketplacesTable.workspaceId, context.access.workspaceId))
    .orderBy(asc(marketplacesTable.createdAt), asc(marketplacesTable.name));
  const installed = new Set(
    (await context.db.select().from(pluginsTable).where(eq(pluginsTable.workspaceId, context.access.workspaceId))).map(
      (p) => `${p.marketplaceId}\n${p.entryName}`,
    ),
  );
  const query = input.query?.trim().toLowerCase() ?? "";
  const scans = context.pluginScans;
  return Promise.all(
    markets.flatMap((m) =>
      m.entries
        .filter((e) => !query || e.name.toLowerCase().includes(query) || (e.description ?? "").toLowerCase().includes(query))
        .map(async (e) => ({
          marketplaceId: m.id,
          marketplace: m.name,
          entry: entryView(e),
          installed: installed.has(`${m.id}\n${e.name}`),
          // Only where the install scans plugins: without it, the rows are today's.
          ...(scans ? { blocked: await scans.blocked(m.url, e.name) } : {}),
        })),
    ),
  );
});

export const marketplaces = { list: listMarketplaces, add: addMarketplace, remove: removeMarketplace, sync };
