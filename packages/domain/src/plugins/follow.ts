import { and, eq, isNotNull, isNull, lt, or } from "drizzle-orm";
import { marketplaces, plugins, workspaces } from "../db/schema.ts";
import { eachScope, inScope, SYSTEM } from "../db/scope.ts";
import { errorKind, logError } from "../log.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { notHeld } from "../workspace/gate.ts";
import { type AutoOutcome, quietUpdate } from "./auto-update.ts";
import { counts } from "./common.ts";
import { readEntry, syncMarketplace } from "./marketplace-procedures.ts";
import { offered } from "./scan-check.ts";
import { readNotes } from "./release-notes-job.ts";

type App = Parameters<typeof quietUpdate>[0];
type Place = Parameters<typeof quietUpdate>[1];
type Market = typeof marketplaces.$inferSelect;
type Plugin = typeof plugins.$inferSelect;

/** How often a plugin's newer version is looked for, at most: its marketplace's fetch with it. */
export const FOLLOW_EVERY_MS = 24 * 60 * 60 * 1000;

const traces = tracer("plugins");

/** Installed plugins from a marketplace not looked at since `before`; generated ones (no entry) left out, and a held workspace's. */
const due = (before: Date) =>
  and(
    notHeld(plugins.workspaceId),
    isNotNull(plugins.marketplaceId),
    isNotNull(plugins.entryName),
    or(isNull(plugins.checkedAt), lt(plugins.checkedAt, before)),
  );

/** The workspaces with such a plugin, read under SYSTEM from ids and times only. */
const dueScopes = (app: App, before: Date) => () =>
  inScope(SYSTEM, () =>
    app.db
      .selectDistinct({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
      .from(plugins)
      .innerJoin(workspaces, eq(workspaces.id, plugins.workspaceId))
      .where(due(before)),
  );

/**
 * One plugin's newer version, after its marketplace's sync: the commit a person would update to, stored in
 * `plugins.available_sha`. With plugin scans, the latest scanned one they offer after the installed commit; without, the
 * commit its marketplace lists. Null when that is the installed one, or a skill site (no commits).
 */
async function availableOf(app: App, market: Market, row: Plugin, organizationId: string): Promise<string | null> {
  const entry = market.entries?.find((e) => e.name === row.entryName);
  if (!entry || entry.source.type === "well-known" || market.kind === "well-known") return null;
  const allowFile = !!app.gitFileUrls;
  const sha = app.pluginScans
    ? (await offered({ pluginScans: app.pluginScans, gitFileUrls: allowFile, access: { organizationId } }, market, entry, { sha: row.sha, at: row.updatedAt }))
        ?.sha
    : (await readEntry(market, entry, allowFile)).sha;
  return sha && sha !== row.sha ? sha : null;
}

export type Followed = { place: Place; pluginId: string; outcome: AutoOutcome };

/**
 * The sweep's pass over installed plugins (run hourly by the app; each plugin at most once a day, `FOLLOW_EVERY_MS`), per
 * workspace (`eachScope`; once, on a single-tenant database): it syncs each marketplace of a plugin due, once, then records
 * every due plugin's newer version (`availableOf`), auto-update on or not, and its `checked_at`. A sync or read that
 * fails keeps the version recorded before. Then each plugin set to update by itself moves to it, or says why it waits
 * (`quietUpdate`): the outcome, with the installed and newer commits, is what anything that follows an update reads.
 * A span for the pass, a counter per plugin by outcome.
 */
export function followPlugins(app: App, now: Date): Promise<Followed[]> {
  return inSpan(traces, "plugins.follow", {}, errorKind, async (span) => {
    const before = new Date(now.getTime() - FOLLOW_EVERY_MS);
    const moves: Followed[] = [];
    let seen = 0;
    await eachScope(app.db, dueScopes(app, before), async () => {
      const rows = await app.db
        .select({ plugin: plugins, market: marketplaces, organizationId: workspaces.organizationId })
        .from(plugins)
        .innerJoin(marketplaces, eq(marketplaces.id, plugins.marketplaceId))
        .innerJoin(workspaces, eq(workspaces.id, plugins.workspaceId))
        .where(due(before));
      const synced = new Map<string, Promise<Market | null>>();
      for (const { plugin, market, organizationId } of rows) {
        seen++;
        const place = { organizationId, workspaceId: plugin.workspaceId };
        let available: string | null | undefined;
        try {
          if (!synced.has(market.id))
            synced.set(
              market.id,
              inScope(place, () => syncMarketplace(app.db, market, !!app.gitFileUrls)).then((m) => (m.syncError ? null : m)),
            );
          const listed = await synced.get(market.id)!;
          if (listed) available = await inScope(place, () => availableOf(app, listed, plugin, organizationId));
        } catch (err) {
          logError("plugins.follow failed", err);
        }
        // Looked at, whether or not it could read: the next try is in a day. Only while still at the commit it compared
        // with: an update meanwhile cleared what it found, and the next look starts from the new one.
        const kept = await inScope(place, () =>
          app.db
            .update(plugins)
            .set({ checkedAt: now, ...(available === undefined ? {} : { availableSha: available }) })
            .where(and(eq(plugins.id, plugin.id), plugin.sha ? eq(plugins.sha, plugin.sha) : isNull(plugins.sha)))
            .returning({ id: plugins.id }),
        );
        if (!kept.length) continue;
        counts.counter("dispand.plugins.available").add(1, { "dispand.result": available === undefined ? "failed" : available ? "newer" : "current" });
        if (!available) continue;
        // Read before any move, when the workspace set Stem to: the move waits on what it finds.
        await readNotes(app, place, plugin.id, available).catch((err: unknown) => logError("plugins.notesRead failed", err));
        if (!plugin.autoUpdateBy) continue;
        try {
          // Without plugin scans the move reads its marketplace's listed commit again itself.
          moves.push({ place, pluginId: plugin.id, outcome: await quietUpdate(app, place, plugin.id, app.pluginScans ? available : undefined) });
        } catch (err) {
          logError("plugins.autoUpdate failed", err);
        }
      }
    });
    span.setAttribute("dispand.plugins", seen);
    return moves;
  });
}
