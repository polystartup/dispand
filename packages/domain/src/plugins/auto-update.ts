import { call, ORPCError } from "@orpc/server";
import { notesWait } from "./readings.ts";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { calledBy, recordAudit } from "../audit/record.ts";
import { pluginScanNotice } from "./scan-notices.ts";
import { plugins as pluginsTable } from "../db/schema.ts";
import { inScope } from "../db/scope.ts";
import type { Tx } from "../skills/procedures.ts";
import { errorKind } from "../log.ts";
import { message, reasonOf, type Text } from "../messages/index.ts";
import { type InitialContext, notJob, permittedTo } from "../rpc/context.ts";
import { recordError, tracer } from "../telemetry/index.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { refusePlugin } from "../data/managers-only.ts";
import { counts, findPlugin, Id, type PluginRow } from "./common.ts";
import { isDescendant } from "./git.ts";
import { findMarketplace } from "./marketplace-procedures.ts";
import type { PluginScans, ScanState } from "./scans.ts";
import { update, updatePreview } from "./update-procedures.ts";

/**
 * Update by itself: a manager may set an installed plugin to follow its newer versions, off by default. With plugin scans
 * it follows the latest scanned version; without, the commit its marketplace lists, which nobody checked. Each move
 * (`quietUpdate`) runs as that manager, through `updatePreview` and `update` themselves, and only when it needs no
 * decision: no conflict with the workspace's edits, nothing added, removed or widened, no table change, no agent's or
 * trigger's instructions changed. With plugin scans, also a finished scan no worse than the installed one's, and native
 * code moves; without, any change to what runs on runners (the native revision, hooks included, a server's files or
 * definition) waits, so the native approval stays the gate there. Skill text and silent changes move.
 */

/**
 * Why a newer version waits for a manager; `scan`: its read has no finished scan yet, so the next try may move; `code`:
 * without plugin scans, what runs on runners changes; `history`: without plugin scans, the listed commit isn't built on
 * the installed one (rewritten or another line); `reading`: Stem is set to read its release notes and hasn't finished;
 * `impact`: Stem drafted fixes for it, asked of their people once a manager installs it (`notesWait`).
 */
export type AutoWait = "rights" | "instructions" | "edited" | "warning" | "scan" | "code" | "history" | "reading" | "impact";
/** The installed commit and the newer one, of a version that moved or waits: where what follows an update hooks in. */
export type AutoStep = { from: string | null; to: string };
/**
 * What a move did. `off`: auto-update is off, or was just turned off because the manager who turned it on no longer
 * manages the workspace. `stopped`: with plugin scans, the installed version has no finished scan, or malware.
 * `current`: no newer version.
 */
export type AutoOutcome = "off" | "stopped" | "current" | ({ moved: true } & AutoStep) | ({ waits: AutoWait } & AutoStep) | { failed: Text };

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
  await pluginScanNotice(tx, row.workspaceId, row.id, "autoOff", 0);
}

/** What the app gives a move: the server's own context, without a request. */
type App = Omit<InitialContext, "headers" | "resHeaders" | "autoUpdate" | "job">;
type Place = { organizationId: string; workspaceId: string };

/** What of `updatePreview`'s answer says whether a move needs a decision. */
type Shown = {
  sha: string;
  additions: unknown[];
  removals: unknown[];
  tables: unknown[];
  conflicts: unknown[];
  changes: { class: string; kind: string }[];
  /** Each template's own change, whether or not an agent of it takes it. */
  templates: { class: string }[];
  runsNatively: { code: boolean };
  /** Its read's scan: one with its report (`ScanState`) is what a move compares, a shorter view is waited on. */
  scan?: { status: string } | ScanState | null;
};

/** The installed version's scan when it lets the plugin follow newer versions (finished, not malware, its digest kept), else null. */
export async function followedScan(scans: PluginScans, row: PluginRow): Promise<Extract<ScanState, { status: "scanned" }> | null> {
  const scan = await installedScan(scans, row);
  return followable(scan) && row.contentDigest ? scan : null;
}

/**
 * Whether the newer version `updatePreview` showed moves with no decision, and with plugin scans the scan its update names; else
 * why it waits. `installed`: with plugin scans, the installed version's scan (`followedScan`). `notes`: whether Stem's reading holds it.
 */
export async function quietGate(
  row: PluginRow,
  shown: Shown,
  installed: Extract<ScanState, { status: "scanned" }> | undefined,
  gitFileUrls: boolean,
  notes: () => Promise<AutoWait | null>,
): Promise<{ waits: AutoWait } | { scan?: { scanId: string } }> {
  // With plugin scans `atCommit` checked it already.
  if (!installed && !(row.sha && row.url && (await isDescendant(row.url, row.sha, shown.sha, gitFileUrls)))) return { waits: "history" };
  // A template's own change counts as an element's does, even with no agent of it yet.
  const widens = [...shown.changes, ...shown.templates].some((c) => c.class === "widening");
  if (shown.additions.length || shown.removals.length || shown.tables.length || widens) return { waits: "rights" };
  if (shown.changes.some((c) => c.class === "wording" && c.kind !== "skill") || shown.templates.some((c) => c.class === "wording"))
    return { waits: "instructions" };
  if (shown.conflicts.length) return { waits: "edited" };
  const held = await notes();
  if (held) return { waits: held };
  if (installed) {
    const next = shown.scan;
    if (next?.status !== "scanned" || !("report" in next)) return { waits: "scan" };
    if (worse(installed, next)) return { waits: "warning" };
    return { scan: { scanId: next.scanId } };
  }
  if (shown.runsNatively.code || shown.changes.some((c) => c.kind === "tool")) return { waits: "code" };
  return {};
}

async function attempt(app: App, place: Place, pluginId: string, sha: string | undefined): Promise<AutoOutcome> {
  const scans = app.pluginScans;
  const row = await inScope(place, () => findPlugin(app.db, place.workspaceId, pluginId));
  if (!row.autoUpdateBy) return "off";
  let installed: Extract<ScanState, { status: "scanned" }> | undefined;
  if (scans) {
    // Nothing scanned is newer.
    if (!sha) return "current";
    const scan = await followedScan(scans, row);
    if (!scan) return "stopped";
    installed = scan;
  }
  // As the manager who turned it on, in this workspace: `member` and `manager` read their role there live at each call.
  const headers = new Headers({ [ORGANIZATION_HEADER]: place.organizationId, [WORKSPACE_HEADER]: place.workspaceId });
  // The update checks under its lock that both still hold: turned off, or updated by hand since, nothing moves.
  const auto = { by: row.autoUpdateBy, contentDigest: row.contentDigest };
  const context = { ...app, autoUpdate: auto, headers, resHeaders: new Headers() };
  const refused = async (err: unknown): Promise<AutoOutcome> => {
    if (!(err instanceof ORPCError)) throw err;
    const key = (err.data as { key?: string } | undefined)?.key;
    if (key !== "workspace.managerOnly" && key !== "workspace.membershipNotFound") return { failed: reasonOf(err) };
    await inScope(place, () => app.db.transaction((tx) => turnedOff(tx, row)));
    return "off";
  };
  let shown;
  try {
    // With plugin scans, at the offered commit: `atCommit` checks again that it is the latest scanned one and descends
    // from the installed one. Without, the commit the marketplace lists, after a sync.
    shown = await call(updatePreview, { id: pluginId, ...(scans ? { sha } : {}) }, { context });
  } catch (err) {
    return refused(err);
  }
  if (shown.sha === row.sha) return "current";
  const step = { from: row.sha, to: shown.sha };
  const gate = await quietGate(row, shown, installed, !!app.gitFileUrls, () => inScope(place, () => notesWait(app.db, place.workspaceId, pluginId, shown.sha)));
  if ("waits" in gate) return { waits: gate.waits, ...step };
  const { scan } = gate;
  try {
    // What was looked at, and nothing else: its commit, its token, and with plugin scans its digest's scan, checked again at use.
    await call(
      update,
      { id: pluginId, ...(scans ? { sha } : {}), reviewed: shown.reviewed, ...(scan ? { scan } : {}) },
      {
        context: { ...context, autoUpdate: { ...auto, to: shown.sha }, asPreviewed: true },
      },
    );
  } catch (err) {
    return refused(err);
  }
  return { moved: true, ...step };
}

const resultOf = (outcome: AutoOutcome | undefined) =>
  outcome === undefined
    ? "error"
    : typeof outcome === "string"
      ? outcome
      : "waits" in outcome
        ? `waits.${outcome.waits}`
        : "moved" in outcome
          ? "moved"
          : "failed";

/**
 * Moves an installed plugin set to update by itself to its newer version, when nothing about it needs a decision; else
 * says why it waits. With plugin scans that is `sha`, the latest scanned version they offer after the installed commit
 * (none: `current`); without, `sha` is not used and the version is the one its marketplace lists now. Run per workspace by
 * the sweep (`plugins/follow.ts`'s `followPlugins`), outside any request. A span and a counter per move, by outcome only.
 */
export function quietUpdate(app: App, place: Place, pluginId: string, sha?: string): Promise<AutoOutcome> {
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
 * Turns a plugin's update by itself on or off, a manager's own act. On needs a marketplace's versions (not a skill site's,
 * not a generated plugin's) and, with plugin scans, a finished scan of the installed version that isn't malware.
 */
export const setAutoUpdate = permittedTo("plugins")
  .use(notJob)
  .input(Id.extend({ on: z.boolean() }))
  .handler(async ({ input, context }) => {
    const scans = context.pluginScans;
    const row = await findPlugin(context.db, context.access.workspaceId, input.id);
    if (input.on) {
      if (row.source === "generated" || !row.marketplaceId) throw new ORPCError("BAD_REQUEST", message("plugins.update.generated", { plugin: row.name }));
      if ((await findMarketplace(context.db, context.access.workspaceId, row.marketplaceId)).kind === "well-known")
        throw new ORPCError("BAD_REQUEST", message("plugins.auto.site", { plugin: row.name }));
      if (scans && !followable(await installedScan(scans, row))) throw new ORPCError("BAD_REQUEST", message("plugins.auto.needsScan", { plugin: row.name }));
    }
    await context.db.transaction(async (tx) => {
      const locked = await findPlugin(tx, context.access.workspaceId, row.id, true);
      // Updates by themselves run as this person: one who may not open a table the plugin reaches never turns them on.
      if (input.on) await refusePlugin(tx, context, locked.created);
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
 * A plugin's update by itself as its row shows it: who turned it on; `scanned`, whether the versions it follows are
 * scanned (false: nobody checks them, the switch says so); and why it can't be turned on (a skill site or a generated
 * plugin has no versions; with plugin scans, the installed version has no finished scan, or malware).
 */
export async function autoUpdateOf(scans: PluginScans | undefined, row: PluginRow, siteOrGenerated: boolean, names: Map<string, string>) {
  const scan = scans && !siteOrGenerated ? await installedScan(scans, row) : null;
  const unavailable = siteOrGenerated
    ? "site"
    : !scans
      ? undefined
      : scan?.status === "scanned" && scan.verdict === "malicious"
        ? "stopped"
        : followable(scan)
          ? undefined
          : "needsScan";
  return {
    by: row.autoUpdateBy ? { id: row.autoUpdateBy, name: names.get(row.autoUpdateBy) ?? "" } : null,
    scanned: !!scans,
    ...(unavailable ? { unavailable } : {}),
  };
}
