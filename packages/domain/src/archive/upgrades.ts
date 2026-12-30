import { GITHUB_FILE_WRITES } from "../git/floors.ts";
import type { Kind } from "./format.ts";

/** Reads one record, or the manifest, of a format as the next format has it. The record is still unchecked. */
type Upgrade = (kind: Kind | "manifest", record: unknown) => unknown;

type Record_ = Record<string, unknown>;

/**
 * Format 2: a GitHub tool's file writes and its server's merge start off. A tool of format 1 had them on by default, so it
 * comes with them off, as one installed now; a manager turns file writes back on on its page.
 */
const githubDefaults: Upgrade = (kind, record) => {
  const r = record as Record_;
  if (kind === "manifest") return { ...r, format: 2 };
  if (kind !== "tools" || r.kind !== "http" || r.catalog !== "github" || !Array.isArray(r.disabled)) return record;
  return { ...r, disabled: [...new Set([...(r.disabled as unknown[]), ...GITHUB_FILE_WRITES, "merge_pull_request"])] };
};

/**
 * Format 3: a native pin names the manifest files its review read; a format-2 pin names format 2's list.
 */
const nativeManifests: Upgrade = (kind, record) => {
  const r = record as Record_;
  if (kind === "manifest") return { ...r, format: 3 };
  if (kind !== "plugins" || r.source !== "git" || r.native === null || typeof r.native !== "object") return record;
  return { ...r, native: { ...r.native, manifests: [".codex-plugin/plugin.json", ".claude-plugin/plugin.json", "plugin.json"] } };
};

/**
 * Format 4: a page says who owns it and who opens it. One of format 3 that an agent built was the workspace's with no owner, and
 * a person's own page was theirs alone.
 */
const pageAccess: Upgrade = (kind, record) => {
  const r = record as Record_;
  if (kind === "manifest") return { ...r, format: 4 };
  // Each line is read as it comes: the record's last part, the one without `more`, takes them, once.
  if (r?.more === true) return record;
  if (kind === "pages") return { ...r, ownerId: null, access: "workspace" };
  if (kind === "ownPages") return { ...r, access: "private" };
  return record;
};

/** The step at `n` reads format `n + 1` as format `n + 2`. */
export const UPGRADES: Upgrade[] = [githubDefaults, nativeManifests, pageAccess];

/** A record of format `from` as the current format has it. */
export const upgraded = (kind: Kind | "manifest", record: unknown, from: number, steps = UPGRADES): unknown =>
  steps.slice(from - 1).reduce((record, step) => step(kind, record), record);
