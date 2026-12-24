import { execFileSync } from "node:child_process";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { plugins as pluginsTable } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext } from "../runners/test-support.ts";
import type { MarketplaceRow } from "./marketplace-procedures.ts";
import { atCommit } from "./scan-check.ts";
import type { PluginScans, ScanAsk, ScanState } from "./scans.ts";
import { fixtureRepo, lawFirm } from "./test-support.ts";

const REPORT = { facts: { hooks: 0, servers: 0, contacts: [], reads: [], installs: [], scripts: [] }, lookedFor: [], notChecked: [], partial: false };
const scanned = (verdict: "clean" | "malicious", scanId: string): ScanState => ({
  status: "scanned",
  scanId,
  verdict,
  scanner: 1,
  scannedAt: "2026-12-23T00:00:00.000Z",
  report: { ...REPORT, findings: [] },
});

/** Plugin scans with a state per digest (pending for any other), a settable latest scanned version, and what was asked of them. */
function fakeScans() {
  const states: Record<string, ScanState> = {};
  const asked: ScanAsk[] = [];
  const after: ({ sha: string; at: Date } | undefined)[] = [];
  const offer: { latest: { sha: string; digest: string } | null } = { latest: null };
  const scans: PluginScans = {
    by: { name: "Scanner", contact: "scans@example.com" },
    stateOf: async (digest, _read, ask) => (asked.push(ask), states[digest] ?? { status: "pending" }),
    scanOf: async (digest) => states[digest] ?? null,
    latestScanned: async (_url, _entry, since) => (after.push(since), offer.latest),
    malicious: async () => new Set(),
    blocked: async () => false,
  };
  return { scans, states, asked, after, offer };
}

/** The law-firm plugin in a marketplace of the owner's, under an install with `scans` (none: today's install). */
async function market(scans?: PluginScans) {
  const ctx = { ...(await ownerContext()), gitFileUrls: true, ...(scans ? { pluginScans: scans } : {}) };
  const plugin = fixtureRepo(lawFirm());
  const repo = fixtureRepo({
    ".claude-plugin/marketplace.json": JSON.stringify({ name: "firms", plugins: [{ name: "law-firm", source: { source: "url", url: plugin.url } }] }),
  });
  const { id: marketplaceId } = await call(router.marketplaces.add, { url: repo.url }, { context: ctx });
  const ref = { marketplaceId, entryName: "law-firm" };
  const preview = (sha?: string) => call(router.plugins.preview, { ...ref, ...(sha ? { sha } : {}) }, { context: ctx });
  const install = async (scan: { scanId: string } | "unscanned", sha?: string) =>
    call(router.plugins.install, { ...ref, reviewed: (await preview(sha)).reviewed, scan, ...(sha ? { sha } : {}) }, { context: ctx });
  const row = async (id: string) => (await ctx.db.select().from(pluginsTable).where(eq(pluginsTable.id, id)))[0]!;
  // A new version: its skill reads differently, so its content has another digest.
  let n = 0;
  const next = () =>
    plugin.commit({ "skills/legal-research/SKILL.md": `---\nname: legal-research\ndescription: Researches case law, take ${++n}.\n---\n\n# Legal research\n` });
  return { ctx, plugin, ref, preview, install, row, next, remove: () => (plugin.remove(), repo.remove()) };
}

test("without plugin scans, no version is offered and no commit can be asked for", async () => {
  const m = await market();
  try {
    const first = m.plugin.sha;
    m.next();
    expect(await m.preview()).not.toHaveProperty("scannedVersion");
    await expect(m.preview(first)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "plugins.scan.notOffered" } });
    await expect(m.install("unscanned", first)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "plugins.scan.notOffered" } });
    const { pluginId } = await m.install("unscanned");
    expect((await m.row(pluginId)).sha).not.toBe(first);
    expect(await call(router.plugins.updatePreview, { id: pluginId }, { context: m.ctx })).not.toHaveProperty("scannedVersion");
    await expect(call(router.plugins.update, { id: pluginId, sha: first }, { context: m.ctx })).rejects.toMatchObject({
      data: { key: "plugins.scan.notOffered" },
    });
  } finally {
    m.remove();
  }
});

test("install at a scanned commit stores that commit and checks its digest", async () => {
  const { scans, states, asked, offer } = fakeScans();
  const m = await market(scans);
  try {
    const first = m.plugin.sha;
    const old = await m.preview();
    states[old.digest!] = scanned("clean", "first");
    m.next();
    // The newest's scan isn't finished: the latest scanned version is offered beside it, with its scan.
    expect(await m.preview()).not.toHaveProperty("scannedVersion");
    offer.latest = { sha: first, digest: old.digest! };
    const shown = await m.preview();
    expect(shown.scan).toEqual({ status: "pending" });
    expect(shown.scannedVersion).toMatchObject({ sha: first, scan: { scanId: "first" } });
    // Read at that commit: its own scan, asked as not listed (a client named the commit), and nothing more offered.
    const at = await m.preview(first);
    expect(at).toMatchObject({ digest: old.digest, scan: { scanId: "first" } });
    expect(at).not.toHaveProperty("scannedVersion");
    expect(asked.at(-1)).toMatchObject({ sha: first, listed: false });
    // Only the commit offered now.
    await expect(m.preview("f".repeat(40))).rejects.toMatchObject({ code: "CONFLICT", data: { key: "plugins.scan.notOffered" } });
    const { pluginId } = await m.install({ scanId: "first" }, first);
    expect(await m.row(pluginId)).toMatchObject({ sha: first, contentDigest: old.digest });
    // A Job's install at that commit still needs a finished scan of what it reads.
    delete states[old.digest!];
    const job = { ...m.ctx, job: await jobIdentity(m.ctx) };
    await expect(
      call(router.plugins.install, { ...m.ref, sha: first, reviewed: at.reviewed, skills: ["legal-research"] }, { context: job }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  } finally {
    m.remove();
  }
});

test("a commit that reads as another digest under today's listing is unscanned", async () => {
  const { scans, states, offer } = fakeScans();
  const m = await market(scans);
  try {
    const first = m.plugin.sha;
    m.next();
    // Scanned as another content (another listing then): its scan is offered, the read at that commit is not it.
    states.elsewhere = scanned("clean", "elsewhere");
    offer.latest = { sha: first, digest: "elsewhere" };
    expect((await m.preview()).scannedVersion).toMatchObject({ sha: first });
    const at = await m.preview(first);
    expect(at.digest).not.toBe("elsewhere");
    expect(at.scan).toEqual({ status: "pending" });
    await expect(m.install({ scanId: "elsewhere" }, first)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "plugins.scan.changed" } });
  } finally {
    m.remove();
  }
});

test("no scanned version is offered when the newest is malicious", async () => {
  const { scans, states, offer } = fakeScans();
  const m = await market(scans);
  try {
    const first = m.plugin.sha;
    const old = await m.preview();
    states[old.digest!] = scanned("clean", "first");
    m.next();
    offer.latest = { sha: first, digest: old.digest! };
    const newest = await m.preview();
    states[newest.digest!] = scanned("malicious", "malware");
    expect(await m.preview()).not.toHaveProperty("scannedVersion");
  } finally {
    m.remove();
  }
});

test("an update offers only a later descendant of the installed commit, and checks it again when it applies", async () => {
  const { scans, states, after, offer } = fakeScans();
  const m = await market(scans);
  try {
    const parent = m.plugin.sha;
    const installed = m.next();
    const { pluginId } = await m.install("unscanned");
    const row = await m.row(pluginId);
    const later = m.next();
    m.next();
    const preview = () => call(router.plugins.updatePreview, { id: pluginId }, { context: m.ctx });
    // Never one first seen before the installed commit: the installed commit and its time are given as `after`.
    expect(await preview()).not.toHaveProperty("scannedVersion");
    expect(after.at(-1)).toEqual({ sha: installed, at: row.updatedAt });
    // The installed commit itself is never offered.
    offer.latest = { sha: installed, digest: row.contentDigest! };
    states[row.contentDigest!] = scanned("clean", "installed");
    expect(await preview()).not.toHaveProperty("scannedVersion");

    states.later = scanned("clean", "later");
    offer.latest = { sha: later, digest: "later" };
    expect((await preview()).scannedVersion).toMatchObject({ sha: later, scan: { scanId: "later" } });
    const at = await call(router.plugins.updatePreview, { id: pluginId, sha: later }, { context: m.ctx });
    expect(at.sha).toBe(later);
    states[at.digest!] = scanned("clean", "later-read");
    offer.latest = { sha: later, digest: at.digest! };
    const moved = await call(router.plugins.update, { id: pluginId, sha: later, reviewed: at.reviewed, scan: { scanId: "later-read" } }, { context: m.ctx });
    expect(moved.sha).toBe(later);

    // The line reset to before the installed commit: a commit on it isn't a descendant, so it is neither offered nor taken.
    execFileSync("git", ["checkout", "-q", "-B", "main", parent], { cwd: m.plugin.dir });
    const reset = m.next();
    m.next();
    states.reset = scanned("clean", "reset");
    offer.latest = { sha: reset, digest: "reset" };
    expect(await preview()).not.toHaveProperty("scannedVersion");
    await expect(call(router.plugins.update, { id: pluginId, sha: reset, scan: { scanId: "reset" } }, { context: m.ctx })).rejects.toMatchObject({
      code: "CONFLICT",
      data: { key: "plugins.scan.notOffered" },
    });
  } finally {
    m.remove();
  }
});

test("a skill site has no versions to take", async () => {
  const { scans } = fakeScans();
  const ctx = { pluginScans: scans, access: { organizationId: "org" } };
  const site = { name: "example.com", description: "", source: { type: "well-known" as const, url: "https://example.com" } };
  await expect(atCommit(ctx, { url: "https://example.com" } as MarketplaceRow, site, "a".repeat(40))).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "plugins.scan.noVersions" },
  });
});
