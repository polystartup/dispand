import { call, ORPCError } from "@orpc/server";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "../db/client.ts";
import { plugins } from "../db/schema.ts";
import { hiddenTables, tableCaller } from "../data/table-access.ts";
import { message, sentence } from "../messages/index.ts";
import { followedScan, quietGate } from "../plugins/auto-update.ts";
import { inUse, privatelyUsed } from "../plugins/closure.ts";
import { findPlugin } from "../plugins/common.ts";
import { readDigest } from "../plugins/scans.ts";
import { notesWait } from "../plugins/readings.ts";
import { Choices, removalReview } from "../plugins/uninstall-procedures.ts";
import { can } from "../workspace/permissions.ts";
import type { ActPage, PageAct } from "./acts.ts";
import type { Powers } from "./powers.ts";
import type { PageRead } from "./reads.ts";

// What a page with manager rights does with the workspace's plugins (`managePlugins`): lists them, updates one to the newer
// version Dispand offers only when that needs no decision (as update by itself would move it, `plugins/auto-update.ts`), and
// uninstalls one with a stated keep or delete for each of its elements, through the plugins' own procedures and their checks,
// as the manager who has the page open, on their click. Never a native approval or a choice in a conflict. A page that installs
// (`installPlugins`) installs only the skills of the entries its approved version names, each as the card showed it.

/** The workspace's plugins, with the newer commit Dispand found for each (`offered`), what `plugins_update` takes. */
const pluginsList: PageRead = {
  name: "plugins_installed",
  input: z.object({}),
  output: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      version: z.string().nullable(),
      offered: z.string().nullable().describe("The newer version's commit Dispand offers, or null: give it to plugins_update"),
    }),
  ),
  read: (context) =>
    context.db
      .select({ id: plugins.id, name: plugins.name, description: plugins.description, version: plugins.version, offered: plugins.availableSha })
      .from(plugins)
      .where(eq(plugins.workspaceId, context.access.workspaceId))
      .orderBy(asc(plugins.name), asc(plugins.id)),
};

/** What uninstalling a plugin asks about, as the Plugins sheet shows it to a manager: each element, why, and what it needs if kept. */
const pluginRemoval: PageRead = {
  name: "plugin_removal",
  input: z.object({ pluginId: z.string().max(64) }),
  output: z.object({
    elements: z.array(
      z.object({
        key: z.string().describe("What a choice names"),
        kind: z.string(),
        name: z.string(),
        reasons: z.array(z.string()),
        needs: z.array(z.string()).describe("The keys of the elements it needs if kept"),
        keepOnly: z.string().nullable().describe("Why it can only be kept, or null"),
      }),
    ),
    reviewed: z.string().describe("What the page read, opaque: give it back to plugins_uninstall"),
    privateTriggers: z.string().nullable(),
  }),
  read: async (context, { pluginId }: { pluginId: string }) => {
    const { workspaceId } = context.access;
    const row = await findPlugin(context.db, workspaceId, pluginId);
    const caller = tableCaller({ actorId: context.actorId, access: context.access });
    const elements = await inUse(context.db, workspaceId, row.id, true, { hidden: await hiddenTables(context.db, caller) });
    const used = await privatelyUsed(context.db, workspaceId, elements);
    // shortcut: in English, as the page's other reads are; in the opener's language once a page is told it.
    return {
      elements: elements.map((e) => ({
        key: e.key,
        kind: e.kind,
        name: e.name,
        reasons: e.reasons.map(sentence),
        needs: e.needs,
        keepOnly: e.keepOnly && sentence(e.keepOnly),
      })),
      reviewed: removalReview(elements),
      privateTriggers: used && sentence(used),
    };
  },
};

/** The page's Audit row as the last statement of the procedure's transaction, while its opener holds the power's permission. */
const asOpener =
  (context: Parameters<PageAct["act"]>[0], page: Pick<ActPage, "hold" | "ok">, check: (tx: Tx, id: string) => Promise<Record<string, string | number>>) =>
  async (tx: Tx, id: string) => {
    await page.hold(tx);
    // The procedures admit a manager by the role they read first: whoever has the page open still holds the power's permission, read with the write's locks held.
    if (!(await can(tx, context.access.workspaceId, context.actorId, "plugins"))) throw new ORPCError("FORBIDDEN", message("pages.managersOnly"));
    await page.ok(tx, null, await check(tx, id));
  };

/** Updates a plugin to the commit `plugins_installed` offered, only when it needs no decision; else the page is told to use Plugins. */
const pluginsUpdate: PageAct = {
  name: "plugins_update",
  applies: "token",
  input: z.object({ pluginId: z.string().max(64), sha: z.string().max(64) }),
  act: async (context, input: { pluginId: string; sha: string }, page) => {
    const { workspaceId } = context.access;
    const { router } = await import("../rpc/router.ts");
    const row = await findPlugin(context.db, workspaceId, input.pluginId);
    // Only the commit the page read as offered: none offered, or offered no longer, is refused.
    if (!row.availableSha || row.availableSha !== input.sha) throw new ORPCError("CONFLICT", message("pages.pluginMoved"));
    const scans = context.pluginScans;
    const installed = scans ? await followedScan(scans, row) : undefined;
    const review = () => new ORPCError("CONFLICT", message("pages.pluginReview", { plugin: row.name }));
    if (installed === null) throw review();
    // With plugin scans, the offered commit, checked again as the latest scanned one; without, the one its marketplace lists now.
    const shown = await call(router.plugins.updatePreview, { id: row.id, ...(scans ? { sha: input.sha } : {}) }, { context });
    if (shown.sha !== input.sha) throw new ORPCError("CONFLICT", message("pages.pluginMoved"));
    const gate = await quietGate(row, shown, installed, !!context.gitFileUrls, () => notesWait(context.db, workspaceId, row.id, shown.sha));
    if ("waits" in gate) throw review();
    const pageAct = asOpener(context, page, async (tx, id) => {
      // The commit it installed is the one the page offered: one listed since, even with nothing to decide, is refused.
      const [now] = await tx.select({ name: plugins.name, sha: plugins.sha, version: plugins.version }).from(plugins).where(eq(plugins.id, id));
      if (now?.sha !== input.sha) throw new ORPCError("CONFLICT", message("pages.pluginMoved"));
      return { pluginName: now.name, ...(now.version ? { version: now.version } : {}) };
    });
    const { failed } = await call(
      router.plugins.update,
      { id: row.id, ...(scans ? { sha: input.sha } : {}), reviewed: shown.reviewed, ...(gate.scan ? { scan: gate.scan } : {}) },
      // The installed version the checks above passed on: another update since, and nothing moves.
      // What it writes, exactly as the preview the checks above passed on (`asPreviewed`): a marketplace serving anything else since is refused.
      {
        context: { ...context, pageAct, pluginFrom: { sha: row.sha, contentDigest: row.contentDigest }, asPreviewed: true } as never,
        path: ["plugins", "update"],
      },
    );
    // shortcut: told committed once the procedure returns, as an agent's change is (`agent-acts.ts`).
    page.committed();
    // Installed, but an element whose own procedure refused its write keeps its values: the person looks at it in Plugins.
    return { ok: true, ...(failed ? { failed: failed.map((f) => ({ name: f.name, reason: sentence(f.reason) })) } : {}) };
  },
};

/** Uninstalls a plugin with a stated keep or delete for each element `plugin_removal` listed, only as it read them. */
const pluginsUninstall: PageAct = {
  name: "plugins_uninstall",
  applies: "token",
  input: z.object({ pluginId: z.string().max(64), reviewed: z.string().length(64), choices: Choices }),
  act: async (context, input: { pluginId: string; reviewed: string; choices: Record<string, "keep" | "delete"> }, page) => {
    const { router } = await import("../rpc/router.ts");
    const row = await findPlugin(context.db, context.access.workspaceId, input.pluginId);
    // Every element stated, none left to go by default: the procedure checks in its transaction that they are the ones read (`reviewed`).
    const elements = await inUse(context.db, context.access.workspaceId, row.id, true);
    if (elements.some((e) => !input.choices[e.key])) throw new ORPCError("BAD_REQUEST", message("pages.pluginChoices"));
    const pageAct = asOpener(context, page, async () => ({
      pluginName: row.name,
      kept: Object.values(input.choices).filter((c) => c === "keep").length,
    }));
    await call(
      router.plugins.uninstall,
      { id: row.id, reviewed: input.reviewed, choices: input.choices },
      { context: { ...context, pageAct } as never, path: ["plugins", "uninstall"] },
    );
    page.committed();
    return { ok: true };
  },
};

type Offered = NonNullable<Powers["installPlugins"]>["plugins"];

/** The entry as the approved version names it; any other is refused. */
function declaredEntry(given: unknown, marketplaceId: string, entryName: string): Offered[number] {
  const found = (given as { plugins: Offered }).plugins.find((p) => p.marketplaceId === marketplaceId && p.entryName === entryName);
  if (!found) throw new ORPCError("FORBIDDEN", message("pages.notAllowed"));
  return found;
}

/** Each entry the page may install, and whether the workspace has it installed already. */
const pluginsAvailable: PageRead = {
  name: "plugins_available",
  input: z.object({}),
  output: z.array(z.object({ marketplaceId: z.string(), entryName: z.string(), skills: z.array(z.string()), installed: z.boolean() })),
  read: async (context) => {
    const offered = (context.given as { plugins: Offered }).plugins;
    const there = await context.db
      .select({ marketplaceId: plugins.marketplaceId, entryName: plugins.entryName })
      .from(plugins)
      .where(eq(plugins.workspaceId, context.access.workspaceId));
    return offered.map(({ marketplaceId, entryName, skills }) => ({
      ...{ marketplaceId, entryName, skills },
      installed: there.some((p) => p.marketplaceId === marketplaceId && p.entryName === entryName),
    }));
  },
};

/**
 * Installs the skills of an entry the approved version names, exactly as the card showed it (its `reviewed` token: the commit and
 * the files), with a clean scan where Dispand scans plugins; anything else, the person installs it in Plugins.
 */
const pluginAdd: PageAct = {
  name: "plugin_add",
  applies: "token",
  input: z.object({ marketplaceId: z.string().max(64), entryName: z.string().max(200) }),
  act: async (context, input: { marketplaceId: string; entryName: string }, page) => {
    const { marketplaceId, entryName, reviewed, skills } = declaredEntry(context.given, input.marketplaceId, input.entryName);
    const [{ router }, { readForReview }] = await Promise.all([import("../rpc/router.ts"), import("../plugins/procedures.ts")]);
    const { read, preview } = await readForReview(context.db, context.access.workspaceId, { marketplaceId, entryName }, !!context.gitFileUrls);
    // What its marketplace lists now is no longer what the manager approved: the page is refused, the person looks in Plugins.
    if (preview.reviewed !== reviewed) throw new ORPCError("CONFLICT", message("pages.pluginMoved"));
    // A community plugin's files are reviewed where they are shown, never on a page's card (`pageShown`).
    if (preview.community) throw new ORPCError("CONFLICT", message("pages.pluginInstallReview", { plugin: entryName }));
    const scans = context.pluginScans;
    const scan = scans ? await scans.scanOf(readDigest(read)) : null;
    // Only a finished, clean scan: one still running, with notes, warnings or worse is a decision, the person's in Plugins.
    if (scans && (scan?.status !== "scanned" || scan.verdict !== "clean"))
      throw new ORPCError("CONFLICT", message("pages.pluginInstallReview", { plugin: entryName }));
    const pageAct = asOpener(context, page, async () => ({ pluginName: entryName }));
    await call(
      router.plugins.install,
      { marketplaceId, entryName, skills, reviewed, ...(scan?.status === "scanned" ? { scan: { scanId: scan.scanId } } : {}) },
      { context: { ...context, pageAct } as never, path: ["plugins", "install"] },
    );
    // shortcut: told committed once the procedure returns, as an agent's change is (`agent-acts.ts`).
    page.committed();
    return { ok: true };
  },
};

export const PLUGIN_READS: PageRead[] = [pluginsList, pluginRemoval, pluginsAvailable];
export const PLUGIN_ACTS: PageAct[] = [pluginsUpdate, pluginsUninstall, pluginAdd];
