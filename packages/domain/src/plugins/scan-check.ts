import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { message } from "../messages/index.ts";
import { type EntryRead, forJob, type PluginScans, readDigest, type ScanAccepted, type ScanAsk } from "./scans.ts";

/** What a write's input says was accepted on the screen (`ScanAccepted`). */
export const ScanChoice = z.union([z.object({ scanId: z.string().max(64) }), z.literal("unscanned")]);

type ScanContext = { pluginScans?: PluginScans; job?: unknown; access: { organizationId: string } };
type Where = Omit<ScanAsk, "organizationId">;

/** What a preview adds of the scan of its read: nothing without the option; for a Job, no quoted line (`forJob`). */
export async function shownScan(context: ScanContext, read: EntryRead, where: Where) {
  if (!context.pluginScans) return {};
  const digest = readDigest(read);
  const scan = await context.pluginScans.stateOf(digest, read, { ...where, organizationId: context.access.organizationId });
  return { digest, scan: context.job ? forJob(scan) : scan };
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
