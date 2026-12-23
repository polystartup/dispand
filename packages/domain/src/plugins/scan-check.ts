import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { message } from "../messages/index.ts";
import { isDescendant } from "./git.ts";
import type { MarketplaceEntry } from "./marketplace.ts";
import { type MarketplaceRow, sourceUrl } from "./marketplace-procedures.ts";
import { type EntryRead, forJob, type PluginScans, readDigest, type ScanAccepted, type ScanAsk } from "./scans.ts";

/** What a write's input says was accepted on the screen (`ScanAccepted`). */
export const ScanChoice = z.union([z.object({ scanId: z.string().max(64) }), z.literal("unscanned")]);

/** A commit a client names: only ever one the server offered (`atCommit`). */
export const Commit = z.string().regex(/^[0-9a-f]{40}$/);

export type ScanContext = { pluginScans?: PluginScans; job?: unknown; gitFileUrls?: boolean; access: { organizationId: string } };
/** An installed plugin's commit (null: none kept) and when it was installed or last updated: what an update may move on from. */
type Installed = { sha: string | null; at: Date };
type Where = Omit<ScanAsk, "organizationId">;

/** What a preview adds of the scan of its read: nothing without the option; for a Job, no quoted line (`forJob`). */
export async function shownScan(context: ScanContext, read: EntryRead, where: Where) {
  if (!context.pluginScans) return {};
  const digest = readDigest(read);
  const scan = await context.pluginScans.stateOf(digest, read, { ...where, organizationId: context.access.organizationId });
  return { digest, scan: context.job ? forJob(scan) : scan, by: context.pluginScans.by };
}

/**
 * Whether a write may store this read, checked on the read it stores (never the preview's): its
 * digest needs the scan shown, still current, or, from a person, the explicit `unscanned` choice
 * while it has no finished scan or one of notes at most. A Job's write (from an approved item)
 * needs a finished scan and never carries `unscanned`; malware is refused to everyone. An unscanned
 * write asks for its own digest's scan, so it is still made, and is judged on what that ask returns. Without the option nothing is checked.
 */
export async function checkScan(context: ScanContext, read: EntryRead, where: Where, accepted: ScanAccepted | undefined, plugin: string) {
  const digest = readDigest(read);
  const scans = context.pluginScans;
  if (!scans) return { digest, unscanned: false };
  if (context.job && accepted === "unscanned") throw new ORPCError("FORBIDDEN", message("plugins.scan.jobUnscanned", { plugin }));
  // `unscanned` asks for the scan of its own digest, so it is still made, and is judged on the state that ask returns.
  const now =
    accepted === "unscanned" ? await scans.stateOf(digest, read, { ...where, organizationId: context.access.organizationId }) : await scans.scanOf(digest);
  const finished = now?.status === "scanned" ? now : null;
  if (finished?.verdict === "malicious") throw new ORPCError("FORBIDDEN", message("plugins.scan.blocked", { plugin }));
  if (finished && (context.job || (typeof accepted === "object" && accepted.scanId === finished.scanId))) return { digest, unscanned: false };
  if (!context.job && accepted === "unscanned" && (!finished || finished.verdict === "clean" || finished.verdict === "notes"))
    return { digest, unscanned: !finished };
  // A Job waits for a finished scan; a person looks at the scan as it is now.
  throw context.job
    ? new ORPCError("FORBIDDEN", message("plugins.scan.wait", { plugin }))
    : new ORPCError("CONFLICT", message("plugins.scan.changed", { plugin }));
}

/**
 * The commit of this entry that plugin scans offer now: its latest scanned one. For an update (`installed`), only one
 * first seen after the installed commit that descends from it, so it never goes back or onto another line. A skill site
 * has no commits; without the option, nothing is offered.
 */
export async function offered(context: ScanContext, market: MarketplaceRow, entry: MarketplaceEntry, installed?: Installed) {
  if (!context.pluginScans || entry.source.type === "well-known" || installed?.sha === null) return null;
  const after = installed ? { sha: installed.sha, at: installed.at } : undefined;
  const latest = await context.pluginScans.latestScanned(market.url, entry.name, after);
  if (!latest || latest.sha === after?.sha) return null;
  if (after && !(await isDescendant(sourceUrl(market, entry), after.sha, latest.sha, !!context.gitFileUrls))) return null;
  return latest;
}

/**
 * The commit a client asks to read an entry at: only the one offered now, checked again at every read (a client never
 * chooses a commit), else `CONFLICT`; a skill site has none. Undefined: the commit the listing says.
 */
export async function atCommit(context: ScanContext, market: MarketplaceRow, entry: MarketplaceEntry, sha: string | undefined, installed?: Installed) {
  if (sha === undefined) return undefined;
  if (entry.source.type === "well-known") throw new ORPCError("BAD_REQUEST", message("plugins.scan.noVersions", { plugin: entry.name }));
  if ((await offered(context, market, entry, installed))?.sha !== sha)
    throw new ORPCError("CONFLICT", message("plugins.scan.notOffered", { plugin: entry.name }));
  return sha;
}

/**
 * Beside a read whose own scan isn't finished: the latest scanned version, its commit and scan, to take instead. Never
 * when the read's scan is malicious (the newest being malware often means the author's account was taken), nor for a
 * read at an offered commit. Its digest's scan is asked of no one: the read at that commit is scanned on its own.
 */
export async function scannedVersion(
  context: ScanContext,
  market: MarketplaceRow,
  entry: MarketplaceEntry,
  newest: { sha: string; scan?: { status: string } },
  installed?: Installed,
) {
  if (!context.pluginScans || !newest.scan || newest.scan.status === "scanned") return {};
  const latest = await offered(context, market, entry, installed);
  if (!latest || latest.sha === newest.sha) return {};
  const state = await context.pluginScans.scanOf(latest.digest);
  if (state?.status !== "scanned" || state.verdict === "malicious") return {};
  return { scannedVersion: { sha: latest.sha, scan: context.job ? forJob(state) : state } };
}
