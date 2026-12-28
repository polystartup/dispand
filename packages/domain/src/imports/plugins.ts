import { errorKind } from "../log.ts";
import type { SetupRecord } from "../archive/setup.ts";
import { componentsOf, type PluginContents } from "../plugins/read-plugin.ts";
import { NO_DEFINITIONS, type PluginDefinitions } from "../plugins/definitions.ts";
import type { MarketplaceEntry } from "../plugins/marketplace.ts";
import { readEntry } from "../plugins/marketplace-procedures.ts";
import type { PluginFile } from "../plugins/runner-servers.ts";
import { contentDigest } from "@dispand/runner-protocol/digest";
import { type SkillFile, validatePackage } from "../skills/package.ts";
import { emitLog } from "../telemetry/index.ts";

// What an import makes a plugin's row of, besides its record: what it offers and its files, read again where it came from, at the
// commit it was installed at (`docs/architecture/workspace-archive.md`). One that can't be read keeps what was made from it.

export type PluginRecord = SetupRecord<"plugins">;
type Installed = Exclude<PluginRecord, { source: "generated" }>;
type Git = Extract<PluginRecord, { source: "git" }>;

/** Its entry as its marketplace lists it, as far as the archive says: what the product reads until the marketplace is synced. */
export function entryOf(plugin: Installed): MarketplaceEntry {
  const about = { name: plugin.entryName, description: plugin.description, ...(plugin.version === null ? {} : { version: plugin.version }) };
  if (plugin.source === "site") return { ...about, source: { type: "well-known", url: plugin.url } };
  const { skills, manifest } = plugin.entry ?? {};
  return {
    ...about,
    source: { type: "git", url: plugin.url, sha: plugin.sha, ...(plugin.root === null ? {} : { path: plugin.root }) },
    ...(skills ? { skills } : {}),
    // Put back in its place, when it was an entry of its own (`write.ts`).
    ...(manifest === undefined ? {} : { manifest: JSON.parse(manifest as string) as object }),
  };
}

type Offered = {
  layout: PluginContents["layout"];
  components: ReturnType<typeof componentsOf>;
  definitions: PluginDefinitions;
  notImported: PluginContents["notImported"];
  /** What its stdio servers run on a runner. */
  files?: PluginFile[] | undefined;
};
const contentsOf = (contents: PluginContents, files?: PluginFile[]): Offered => ({
  ...{ layout: contents.layout, components: componentsOf(contents), definitions: contents.definitions, notImported: contents.notImported, files },
});
const nothing = { layout: "claude" as const, version: null, skills: [], mcpServers: [], agents: [], definitions: NO_DEFINITIONS, notImported: [] };

/** What a plugin offers: `unread` when its repository no longer gives it, until its next update does. */
export async function offeredBy(plugin: PluginRecord, files: SkillFile[], kind: "marketplace" | "skill-repo" | "well-known", allowFile: boolean) {
  if (plugin.source === "generated") return { offered: contentsOf({ ...nothing, definitions: { ...NO_DEFINITIONS, agents: plugin.drafts } }), unread: false };
  if (plugin.source === "site") {
    const { skills } = files.length > 0 ? validatePackage(files) : { skills: [] };
    return { offered: contentsOf({ ...nothing, skills: skills.map((s) => ({ ...s, files: [] })) }), unread: false };
  }
  const entry = entryOf(plugin);
  const read = await reading(() => readEntry({ url: plugin.url, kind }, entry, allowFile, plugin.sha));
  // The files in effect are those approved only while they are read there as they were.
  const native = plugin.native && (await nativeOf(plugin.native, plugin, entry, allowFile, read?.nativeFiles));
  // Its templates an update left pending stay so: their agents took the version kept, which the next update starts from.
  const left = Object.fromEntries(plugin.pending.map((d) => [d.name.toLowerCase(), d]));
  const pending = plugin.pending.length ? { pending: left } : {};
  // Unread, every template is pending: the tables it names aren't known without the rest of the plugin, so no agent is made from
  // one, nor copied following one, until an update reads it again (`definitions.pending`).
  const held = Object.fromEntries(plugin.templates.map((d) => [d.name.toLowerCase(), d]));
  if (!read)
    return {
      offered: contentsOf({ ...nothing, definitions: { ...NO_DEFINITIONS, agents: plugin.templates, pending: { ...held, ...left } } }),
      unread: true,
      native,
    };
  return { offered: contentsOf({ ...read.contents, definitions: { ...read.contents.definitions, ...pending } }, read.files), unread: false, native };
}

/** The approved native files, read again where they were; undefined when what is there has another digest than was approved, or nothing is. */
async function nativeOf(native: NonNullable<Git["native"]>, plugin: Git, entry: MarketplaceEntry, allowFile: boolean, read: PluginFile[] | undefined) {
  const { url } = native;
  if (url === null) return undefined;
  const same = url === plugin.url && native.sha === plugin.sha && native.root === plugin.root;
  const source = { type: "git" as const, url, ...(native.root === null ? {} : { path: native.root }) };
  const files = same ? read : (await reading(() => readEntry({ url, kind: "marketplace" }, { ...entry, source }, allowFile, native.sha)))?.nativeFiles;
  return files && contentDigest(files) === native.digest ? files : undefined;
}

/** What `read` gives, undefined when it fails: its source is someone else's, and may be gone. */
async function reading<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (err) {
    emitLog("workspace", "warn", "a plugin of an imported workspace not read again", { "error.type": errorKind(err) });
    return undefined;
  }
}
