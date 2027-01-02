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

/**
 * Format 5: queue_merge follows an agent's settings, where before it asked before every call whatever was stored. A Run or a
 * "run when" rule an older file holds for it was never a choice to merge unasked, so it comes as asking. By the action's name
 * alone, as a record doesn't say its tool's entry: another tool's action of that name asks too, which a person may undo.
 */
const mergeAsks: Upgrade = (kind, record) => {
  const r = record as Record_;
  if (kind === "manifest") return { ...r, format: 5 };
  if (kind !== "decisions" || r.action !== "queue_merge") return record;
  const limits = r.limits as Record_ | null | undefined;
  const never = Array.isArray(limits?.neverWhen) && limits.neverWhen.length > 0;
  return { ...r, decision: r.decision === "run" ? "ask" : r.decision, strict: false, ...(limits ? { limits: never ? { ...limits, runWhen: [] } : null } : {}) };
};

/** Format 6: a page may be open to its owner and a list (`custom`). One of format 5 never is: each reads as it was. */
const customPages: Upgrade = (kind, record) => (kind === "manifest" ? { ...(record as Record_), format: 6 } : record);

/** Format 7: a workflow, a deleted one too, says who opens it. Every one of format 6 was the workspace's. */
const workflowAccess: Upgrade = (kind, record) => {
  const r = record as Record_;
  if (kind === "manifest") return { ...r, format: 7 };
  if (r?.more === true) return record;
  return kind === "workflows" || kind === "deletedWorkflows" ? { ...r, access: "workspace" } : record;
};

/** Format 8: a skill says who opens it. Every skill of format 7 was the workspace's. */
const skillAccess: Upgrade = (kind, record) => {
  const r = record as Record_;
  if (kind === "manifest") return { ...r, format: 8 };
  if (r?.more === true) return record;
  return kind === "skills" ? { ...r, access: "workspace" } : record;
};

/** Format 9: an agent or a trigger may be open to its owner and a list (`custom`). One of format 8 never is: each reads as it was. */
const customAgents: Upgrade = (kind, record) => (kind === "manifest" ? { ...(record as Record_), format: 9 } : record);
/**
 * Format 10: a workflow may be open to its owner and a list (`custom`). One of format 9 never is: each reads as it was. A Job says
 * whether a Private workflow started it; one of format 9 is told by its limits as it is restored (`privateStart` null).
 */
const customWorkflows: Upgrade = (kind, record) => {
  const r = record as Record_;
  if (kind === "manifest") return { ...r, format: 10 };
  if (r?.more === true) return record;
  return kind === "jobs" ? { ...r, privateStart: null } : record;
};

/** The step at `n` reads format `n + 1` as format `n + 2`. */
export const UPGRADES: Upgrade[] = [
  githubDefaults,
  nativeManifests,
  pageAccess,
  mergeAsks,
  customPages,
  workflowAccess,
  skillAccess,
  customAgents,
  customWorkflows,
];

/** A record of format `from` as the current format has it. */
export const upgraded = (kind: Kind | "manifest", record: unknown, from: number, steps = UPGRADES): unknown =>
  steps.slice(from - 1).reduce((record, step) => step(kind, record), record);
