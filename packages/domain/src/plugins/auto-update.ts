import { call, ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { calledBy, recordAudit } from "../audit/record.ts";
import { plugins as pluginsTable } from "../db/schema.ts";
import { inScope } from "../db/scope.ts";
import type { Tx } from "../skills/procedures.ts";
import { errorKind } from "../log.ts";
import { message, reasonOf, type Text } from "../messages/index.ts";
import { type InitialContext, managerProcedure, notJob } from "../rpc/context.ts";
import { recordError, tracer } from "../telemetry/index.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { counts, findPlugin, Id, type PluginRow } from "./common.ts";
import { findMarketplace } from "./marketplace-procedures.ts";
import type { PluginScans, ScanState } from "./scans.ts";
import { update, updatePreview } from "./update-procedures.ts";

/**
 * Update by itself: with plugin scans, a manager may set an installed plugin to follow its latest scanned version. Each
 * move (`quietUpdate`) runs as that manager, through `updatePreview` and `update` themselves, and only when it needs no
 * decision: no conflict with the workspace's edits, nothing added, removed or widened, no table change, no agent's or
 * trigger's instructions changed, and a finished scan no worse than the installed one's. Skill text, silent changes and
 * native code move. Without the option none of this exists.
 */

/** Why a newer scanned version waits for a manager; `scan`: its read has no finished scan yet, so the next try may move. */
export type AutoWait = "rights" | "instructions" | "edited" | "warning" | "scan";
/**
 * What a move did. `off`: nothing to do (no option, or auto-update off), or it was just turned off because the manager
 * who turned it on no longer manages the workspace. `stopped`: the installed version has no finished scan, or malware.
 */
export type AutoOutcome = "moved" | "off" | "stopped" | { waits: AutoWait } | { failed: Text };

const traces = tracer("plugins");

/** Whether the installed version's scan lets it follow newer versions: finished, and not malware. */
const followable = (scan: ScanState | null): scan is Extract<ScanState, { status: "scanned" }> => scan?.status === "scanned" && scan.verdict !== "malicious";

/** The installed version's scan, asking nothing. */
const installedScan = (scans: PluginScans, row: PluginRow) => (row.contentDigest ? scans.scanOf(row.contentDigest) : Promise.resolve(null));

/**
 * Whether a newer version's scan is worse than the installed one's: malware, more findings of any (kind, severity) than
 * the installed scan had (a new kind, and a second finding of a kind the manager already accepted), a file the model
 * didn't read, or a file not scanned (binary, too large) that is new or whose bytes changed (by hash, not by path).
 * Finding text never counts.
 */
export function worse(installed: Extract<ScanState, { status: "scanned" }>, next: Extract<ScanState, { status: "scanned" }>): boolean {
  if (next.verdict === "malicious") return true;
  const counted = (s: typeof next) => {
    const n = new Map<string, number>();
    for (const f of s.report.findings) n.set(`${f.kind}:${f.severity}`, (n.get(`${f.kind}:${f.severity}`) ?? 0) + 1);
    return n;
  };
  const had = counted(installed);
  if ([...counted(next)].some(([pair, n]) => n > (had.get(pair) ?? 0))) return true;
  const kept = new Set(installed.report.notChecked.flatMap((n) => ("path" in n ? [n.sha256] : [])));
  return next.report.notChecked.some((n) => n.reason === "notRead" || ("path" in n && !kept.has(n.sha256)));
}

/**
 * Turns auto-update off once its manager no longer manages the workspace, only while it is still set as them (another
 * manager may have turned it on since): a row naming them (by id), no one acting.
 */
async function turnedOff(tx: Tx, row: PluginRow) {
  const off = await tx
    .update(pluginsTable)
    .set({ autoUpdateBy: null })
    .where(and(eq(pluginsTable.id, row.id), eq(pluginsTable.autoUpdateBy, row.autoUpdateBy!)))
    .returning({ id: pluginsTable.id });
  if (!off.length) return;
  await recordAudit(tx, {
    ownerId: null,
    actor: { type: "scheduler" },
    workspaceId: row.workspaceId,
    action: "plugin.autoOff",
    resource: { type: "plugin", id: row.id },
    details: { userId: row.autoUpdateBy!, reason: "manager_left" },
  });
}

/** What the app gives a move: the server's own context, without a request. */
type App = Omit<InitialContext, "headers" | "resHeaders" | "autoUpdate" | "job">;
type Place = { organizationId: string; workspaceId: string };

async function attempt(app: App, place: Place, pluginId: string, sha: string): Promise<AutoOutcome> {
  const scans = app.pluginScans;
  if (!scans) return "off";
  const row = await inScope(place, () => findPlugin(app.db, place.workspaceId, pluginId));
  if (!row.autoUpdateBy) return "off";
  const installed = await installedScan(scans, row);
  if (!followable(installed) || !row.contentDigest) return "stopped";
  // As the manager who turned it on, in this workspace: `member` and `manager` read their role there live at each call.
  const headers = new Headers({ [ORGANIZATION_HEADER]: place.organizationId, [WORKSPACE_HEADER]: place.workspaceId });
  // The update checks under its lock that both still hold: turned off, or updated by hand since, nothing moves.
  const context = { ...app, autoUpdate: { by: row.autoUpdateBy, contentDigest: row.contentDigest }, headers, resHeaders: new Headers() };
  const refused = async (err: unknown): Promise<AutoOutcome> => {
    if (!(err instanceof ORPCError)) throw err;
    const key = (err.data as { key?: string } | undefined)?.key;
    if (key !== "workspace.managerOnly" && key !== "workspace.membershipNotFound") return { failed: reasonOf(err) };
    await inScope(place, () => app.db.transaction((tx) => turnedOff(tx, row)));
    return "off";
  };
  let shown;
  try {
    // At the offered commit: `atCommit` checks again that it is the latest scanned one and descends from the installed one.
    shown = await call(updatePreview, { id: pluginId, sha }, { context });
  } catch (err) {
    return refused(err);
  }
  if (shown.additions.length || shown.removals.length || shown.tables.length || shown.changes.some((c) => c.class === "widening")) return { waits: "rights" };
  if (shown.changes.some((c) => c.class === "wording" && c.kind !== "skill")) return { waits: "instructions" };
  if (shown.conflicts.length) return { waits: "edited" };
  const next = shown.scan;
  if (next?.status !== "scanned" || !("report" in next)) return { waits: "scan" };
  if (worse(installed, next)) return { waits: "warning" };
  try {
    // What was looked at, and nothing else: its token, and its digest's scan, checked again at use.
    await call(update, { id: pluginId, sha, reviewed: shown.reviewed, scan: { scanId: next.scanId } }, { context });
  } catch (err) {
    return refused(err);
  }
  return "moved";
}

const resultOf = (outcome: AutoOutcome | undefined) =>
  outcome === undefined ? "error" : typeof outcome === "string" ? outcome : "waits" in outcome ? `waits.${outcome.waits}` : "failed";

/**
 * Moves an installed plugin set to update by itself to `sha`, the latest scanned version its install's `pluginScans`
 * offers after the installed commit, when nothing about it needs a decision; else says why it waits. Run per workspace
 * by the install, outside any request. A span and a counter per move, by outcome only.
 */
export function quietUpdate(app: App, place: Place, pluginId: string, sha: string): Promise<AutoOutcome> {
  return traces.startActiveSpan("plugins.autoUpdate", { attributes: { "dispand.plugin.id": pluginId } }, async (span) => {
    let outcome: AutoOutcome | undefined;
    try {
      outcome = await attempt(app, place, pluginId, sha);
      return outcome;
    } catch (err) {
      recordError(span, errorKind(err));
      throw err;
    } finally {
      span.setAttribute("dispand.result", resultOf(outcome));
      span.end();
      counts.counter("dispand.plugins.auto_updates").add(1, { "dispand.result": resultOf(outcome) });
    }
  });
}

/**
 * Turns a plugin's update by itself on or off, a manager's own act. On needs plugin scans, a marketplace's versions (not
 * a skill site's, not a generated plugin's) and a finished scan of the installed version that isn't malware.
 */
export const setAutoUpdate = managerProcedure
  .use(notJob)
  .input(Id.extend({ on: z.boolean() }))
  .handler(async ({ input, context }) => {
    const scans = context.pluginScans;
    if (!scans) throw new ORPCError("BAD_REQUEST", message("plugins.auto.unavailable"));
    const row = await findPlugin(context.db, context.access.workspaceId, input.id);
    if (input.on) {
      if (row.source === "generated" || !row.marketplaceId) throw new ORPCError("BAD_REQUEST", message("plugins.update.generated", { plugin: row.name }));
      if ((await findMarketplace(context.db, context.access.workspaceId, row.marketplaceId)).kind === "well-known")
        throw new ORPCError("BAD_REQUEST", message("plugins.auto.site", { plugin: row.name }));
      if (!followable(await installedScan(scans, row))) throw new ORPCError("BAD_REQUEST", message("plugins.auto.needsScan", { plugin: row.name }));
    }
    await context.db.transaction(async (tx) => {
      const locked = await findPlugin(tx, context.access.workspaceId, row.id, true);
      // Already so: nothing changes, no row (on stays as whoever turned it on).
      if (!!locked.autoUpdateBy === input.on) return;
      await tx
        .update(pluginsTable)
        .set({ autoUpdateBy: input.on ? context.actorId : null })
        .where(eq(pluginsTable.id, row.id));
      await recordAudit(tx, {
        ...calledBy(context),
        action: input.on ? "plugin.autoOn" : "plugin.autoOff",
        resource: { type: "plugin", id: row.id },
        details: {},
      });
    });
    return { on: input.on };
  });

/**
 * A plugin's update by itself as its row shows it, with plugin scans only: who turned it on, and why it can't be turned
 * on (a skill site or a generated plugin has no versions; the installed version has no finished scan, or malware).
 */
export async function autoUpdateOf(scans: PluginScans, row: PluginRow, siteOrGenerated: boolean, names: Map<string, string>) {
  const scan = await installedScan(scans, row);
  const unavailable = siteOrGenerated
    ? "site"
    : scan?.status === "scanned" && scan.verdict === "malicious"
      ? "stopped"
      : followable(scan)
        ? undefined
        : "needsScan";
  return { by: row.autoUpdateBy ? { id: row.autoUpdateBy, name: names.get(row.autoUpdateBy) ?? "" } : null, ...(unavailable ? { unavailable } : {}) };
}
