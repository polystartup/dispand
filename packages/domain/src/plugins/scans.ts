import { createHash } from "node:crypto";
import { canonicalHash } from "../platform/approvals.ts";
import type { readEntry } from "./marketplace-procedures.ts";

/**
 * Plugin scans: an option an install may give `buildApp` (`pluginScans`) that tells what a read of
 * a plugin's content was found to do. Previews show the scan of what they read, and every write
 * that stores a read checks the scan of that read's own digest (`scan-check.ts`). A scan grants
 * nothing: approvals, the runner's sandbox and community steering apply all the same. Without the
 * option nothing is asked or checked.
 *
 * What an install providing it implements and calls:
 * - `PluginScans` below, `malicious(digests)` included: the digests whose scan is confirmed malicious and not cleared by hand.
 * - The digests it is asked about are `readDigest`s: `plugins.content_digest` (the read installed or last updated from) and
 *   `plugins.native_scan_digest` (the read its native revision was pinned from). A scan finding malware reaches every plugin
 *   whose `content_digest` or `native_scan_digest` is that digest.
 * - `pluginScanNotice(db, workspaceId, pluginId, kind, count)` (`scan-notices.ts`, exported from `@dispand/domain`), in the
 *   workspace's scope, once it stores a scan that finished after the plugin was installed: `kind` `"lateWarnings"` or
 *   `"malware"`, `count` the findings of that severity. The third kind, `"autoOff"`, is opened here (`auto-update.ts`).
 */

/** What a finding is about, from a fixed list: the card words each kind; no free text reaches a screen or a Job. */
export const SCAN_KINDS = [
  "fetched",
  "obfuscated",
  "destructive",
  "persists",
  "credentials",
  "otherTools",
  "conversation",
  "unexplained",
  "tracker",
  "hide",
  "skipApproval",
  "leak",
  "offDescription",
  "aimedAtScan",
  "invisible",
  "vulnerable",
  "maliciousPackage",
  "unpinned",
  "newHost",
  "newRun",
  "newRead",
  // Signs of malware that no second check could confirm: always a warning, never malicious, shown first.
  "unconfirmedMalware",
] as const;
export type ScanKind = (typeof SCAN_KINDS)[number];
export type ScanArea = "runs" | "reads" | "sends" | "tells" | "packages" | "changed";
export type ScanSeverity = "note" | "warning" | "malicious";
/** The worst finding's severity, or `clean` when nothing was found (never a claim that the content is safe). */
export type ScanVerdict = "clean" | "notes" | "warnings" | "malicious";
/** `quote`: the line itself, copied from the file (the package's own text: never given to a Job). */
export type ScanFinding = { kind: ScanKind; severity: ScanSeverity; file: string; line: number; quote: string };
export type ScanFacts = { hooks: number; servers: number; contacts: string[]; reads: string[]; installs: string[]; scripts: string[] };
/** `sha256`: the file's bytes, so a later version's scan can tell a file not scanned that changed from one that didn't. */
export type NotChecked = { path: string; sha256: string; reason: "binary" | "tooLarge" | "notRead" } | { host: string; reason: "remote" };
export type ScanReport = { facts: ScanFacts; findings: ScanFinding[]; lookedFor: ScanKind[]; notChecked: NotChecked[]; partial: boolean };
/** `rescan: "moved"`, set by the host: this content can't be scanned again, its source moved (the managers' row says so). */
export type ScanState = (
  | { status: "scanned"; scanId: string; verdict: ScanVerdict; scanner: number; scannedAt: string; report: ScanReport }
  | { status: "pending" | "failed" | "limited" }
) & { rescan?: "moved" };

/** What a write says was accepted on the screen: the scan shown, or the manager's choice to go on without one. */
export type ScanAccepted = { scanId: string } | "unscanned";

/** A read of an entry, as `readEntry` returns it. */
export type EntryRead = Awaited<ReturnType<typeof readEntry>>;

/**
 * Where a read came from. `listed`: its commit came from the marketplace's own listing (the one
 * stored, or read right after a sync) or the tip of the entry's ref: never a commit a client asked
 * for (`atCommit`), never a skill site. `installed`: the digest of the
 * installed content, for what an update changes. `again`: asked again after a failure or a limit.
 */
export type ScanAsk = {
  organizationId: string;
  marketplaceUrl: string;
  entryName: string;
  sha: string;
  listed: boolean;
  installed?: string;
  again?: boolean;
};

export interface PluginScans {
  /** Who scans, as the card names them, and where a person reports a scan they think is wrong. */
  readonly by: { name: string; contact: string };
  /** The scan of this read's content; asks for one when there is none (or with `again`). */
  stateOf(digest: string, read: EntryRead, ask: ScanAsk): Promise<ScanState>;
  /** The scan of a digest, asking nothing: what a write checks. Null when none was ever asked for. */
  scanOf(digest: string): Promise<ScanState | null>;
  /**
   * The newest listed commit of this marketplace entry with a finished, non-malicious scan. With `after` (an update):
   * only one first seen later than that installed commit was (or, when it was never seen, than `at`, its install or
   * last update). The caller checks it descends from the installed commit. Null while the newest commit seen for this
   * entry has a malicious scan (its author's account may have been taken): every read at an offered commit asks again.
   */
  latestScanned(marketplaceUrl: string, entryName: string, after?: { sha: string; at: Date }): Promise<{ sha: string; digest: string } | null>;
  /**
   * Of these digests, those whose scan stands malicious now: confirmed, and not cleared by hand. One call for all a
   * session start needs; read at each start, so a hand clearing delivers the native revision again with nothing to undo.
   */
  malicious(digests: string[]): Promise<Set<string>>;
  /** Whether the entry's newest content seen in this marketplace has a malicious scan: Discover says "Blocked" in place of Install. */
  blocked(marketplaceUrl: string, entryName: string): Promise<boolean>;
}

const hashed = (files: { path: string; content: Uint8Array | string }[] | undefined) =>
  (files ?? []).map((f) => [f.path, createHash("sha256").update(f.content).digest("hex")] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * The content digest of a read: what installing it stores (the contents as merged with the
 * listing, the stdio files and the native files, each file by path and hash). Never its address,
 * commit, plugin root or changelog: the same content read anywhere has one digest.
 */
export function readDigest(read: Pick<EntryRead, "contents" | "files" | "nativeFiles">): string {
  const { contents } = read;
  return canonicalHash({
    contents: { ...contents, skills: contents.skills.map((s) => ({ ...s, files: hashed(s.files) })) },
    files: hashed(read.files),
    nativeFiles: hashed(read.nativeFiles),
  });
}

/** What a Job may read of a scan: its verdict and its findings' kinds, severities and places, never the quoted line. */
export function forJob(state: ScanState) {
  if (state.status !== "scanned") return { status: state.status };
  const { scanId, verdict, scanner, scannedAt, report } = state;
  return {
    status: state.status,
    scanId,
    verdict,
    scanner,
    scannedAt,
    findings: report.findings.map(({ kind, severity, file, line }) => ({ kind, severity, file, line })),
    partial: report.partial,
  };
}
