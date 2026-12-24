import { execFileSync } from "node:child_process";
import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, plugins as pluginsTable } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext } from "../runners/test-support.ts";
import { checkScan } from "./scan-check.ts";
import { type EntryRead, forJob, type PluginScans, readDigest, type ScanAsk, type ScanState } from "./scans.ts";
import { fixtureRepo, lawFirm } from "./test-support.ts";

const REPORT = { facts: { hooks: 0, servers: 0, contacts: [], reads: [], installs: [], scripts: [] }, lookedFor: [], notChecked: [], partial: false };

const scanned = (verdict: "clean" | "notes" | "warnings" | "malicious", scanId = `scan-${verdict}`): ScanState => ({
  status: "scanned",
  scanId,
  verdict,
  scanner: 1,
  scannedAt: "2026-12-23T00:00:00.000Z",
  report: { ...REPORT, findings: verdict === "clean" ? [] : [{ kind: "unexplained", severity: "note", file: "a.sh", line: 1, quote: "curl secret-quote" }] },
});

/** An install's plugin scans: a state per digest (pending for any other), and every ask it was given. */
function fakeScans(states: Record<string, ScanState> = {}) {
  const asked: { digest: string; ask: ScanAsk }[] = [];
  const scans: PluginScans = {
    stateOf: async (digest, _read, ask) => (asked.push({ digest, ask }), states[digest] ?? { status: "pending" }),
    scanOf: async (digest) => states[digest] ?? null,
    latestScanned: async () => null,
    malicious: async (digests) => new Set(digests.filter((d) => states[d]?.status === "scanned" && states[d].verdict === "malicious")),
    blocked: async () => false,
    by: { name: "Scanner", contact: "scans@example.com" },
  };
  return { scans, states, asked };
}

const STDIO = JSON.stringify({ mcpServers: { notes: { type: "stdio", command: "./server.mjs" } } });

/** The law-firm fixture in a marketplace of the owner's, under an install with `scans` (none: today's install). */
async function market(scans?: PluginScans, owner?: Awaited<ReturnType<typeof ownerContext>>, at = "law-firm") {
  const ctx = { ...(owner ?? (await ownerContext())), gitFileUrls: true, ...(scans ? { pluginScans: scans } : {}) };
  const plugin = fixtureRepo({ ...lawFirm(), "mcp.json": STDIO, "server.mjs": "console.log(1);\n" });
  const repo = fixtureRepo({
    ".claude-plugin/marketplace.json": JSON.stringify({ name: "firms", plugins: [{ name: at, source: { source: "url", url: plugin.url } }] }),
  });
  const { id: marketplaceId } = await call(router.marketplaces.add, { url: repo.url }, { context: ctx });
  const ref = { marketplaceId, entryName: at };
  const preview = (scanAgain = false) => call(router.plugins.preview, { ...ref, scanAgain }, { context: ctx });
  const install = async (scan?: { scanId: string } | "unscanned", reviewed?: string) =>
    call(router.plugins.install, { ...ref, reviewed: reviewed ?? (await preview()).reviewed, ...(scan ? { scan } : {}) }, { context: ctx });
  const row = async (id: string) => (await ctx.db.select().from(pluginsTable).where(eq(pluginsTable.id, id)))[0]!;
  const unscannedRows = async (id: string) =>
    ctx.db
      .select({ details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, "plugin.unscanned"), eq(audit.resourceId, id)));
  // A new commit with the same content: an update with nothing to review (no token asked).
  const sameContent = () => {
    const env = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "same"], { cwd: plugin.dir, env }); // NOSONAR: a test runs the developer's own git
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: plugin.dir, encoding: "utf8" }).trim(); // NOSONAR: as above
  };
  return { ctx, plugin, repo, ref, preview, install, row, unscannedRows, sameContent, remove: () => (plugin.remove(), repo.remove()) };
}

const read = (over: Partial<EntryRead> = {}): EntryRead => ({
  contents: {
    layout: "standard",
    version: "1.0.0",
    skills: [{ name: "brief", description: "Briefs.", files: [{ path: "brief/SKILL.md", content: new TextEncoder().encode("# Brief") }] }],
    mcpServers: [{ name: "notes", type: "stdio", command: "./server.mjs", args: [], env: {} } as never],
    agents: [],
    definitions: { agents: [], primitives: [], triggers: [] },
    notImported: [],
  },
  files: [{ path: "server.mjs", content: new TextEncoder().encode("1") }],
  nativeFiles: [{ path: "hooks/a.sh", content: new TextEncoder().encode("echo") }],
  url: "https://example.com/a.git",
  sha: "a".repeat(40),
  nativeRoot: ".",
  changelog: "## 1.0.0",
  ...over,
});

test("readDigest is the content's: the same at another address, commit, root or changelog, another when any stored file or merged server changes", () => {
  const base = read();
  expect(readDigest(read({ url: "https://example.org/b.git", sha: "b".repeat(40), nativeRoot: "sub", changelog: null }))).toBe(readDigest(base));
  const bytes = (s: string) => new TextEncoder().encode(s);
  const changed = [
    read({ files: [{ path: "server.mjs", content: bytes("2") }] }),
    read({ nativeFiles: [{ path: "hooks/a.sh", content: bytes("rm -rf") }] }),
    read({ contents: { ...base.contents, skills: [{ ...base.contents.skills[0]!, files: [{ path: "brief/SKILL.md", content: bytes("# Other") }] }] } }),
    read({ contents: { ...base.contents, mcpServers: [{ ...base.contents.mcpServers[0]!, command: "./other.mjs" } as never] } }),
  ].map(readDigest);
  expect(new Set([readDigest(base), ...changed]).size).toBe(5);
});

test("forJob drops every quoted line", () => {
  const state = scanned("warnings");
  expect(JSON.stringify(forJob(state))).not.toContain("secret-quote");
  expect(forJob(state)).toMatchObject({ verdict: "warnings", findings: [{ kind: "unexplained", severity: "note", file: "a.sh", line: 1 }] });
});

test("without plugin scans, previews show no scan and every write goes on as before", async () => {
  const m = await market();
  try {
    const shown = await m.preview();
    expect(shown).not.toHaveProperty("scan");
    expect(shown).not.toHaveProperty("digest");
    // `unscanned` is ignored: nothing is checked and no row says so.
    const { pluginId } = await m.install("unscanned");
    expect(await m.unscannedRows(pluginId)).toEqual([]);
    expect(await call(router.plugins.updatePreview, { id: pluginId }, { context: m.ctx })).not.toHaveProperty("scan");
    // An update with nothing to review applies with no scan at all.
    const sha = m.sameContent();
    expect((await call(router.plugins.update, { id: pluginId }, { context: m.ctx })).sha).toBe(sha);
  } finally {
    m.remove();
  }
});

test("two copies of one plugin at different addresses read as one digest", async () => {
  const { scans, asked } = fakeScans();
  const a = await market(scans);
  const b = await market(scans, a.ctx, "law-firm-copy");
  try {
    const [one, two] = [await a.preview(), await b.preview()];
    expect(one.digest).toBe(two.digest);
    expect(asked[0]!.ask.marketplaceUrl).not.toBe(asked[1]!.ask.marketplaceUrl);
  } finally {
    a.remove();
    b.remove();
  }
});

test("a preview asks for the scan of what it read, from the stored listing; a Job sees no quoted line", async () => {
  const { scans, states, asked } = fakeScans();
  const m = await market(scans);
  try {
    const shown = await m.preview();
    expect(shown.scan).toEqual({ status: "pending" });
    expect(asked).toEqual([
      {
        digest: shown.digest,
        ask: { organizationId: m.ctx.organizationId, marketplaceUrl: m.repo.url, entryName: "law-firm", sha: m.plugin.sha, listed: true },
      },
    ]);
    await m.preview(true);
    expect(asked[1]!.ask.again).toBe(true);
    states[shown.digest!] = scanned("warnings");
    const job = { ...m.ctx, job: await jobIdentity(m.ctx) };
    const forAJob = await call(router.plugins.preview, m.ref, { context: job });
    expect(JSON.stringify(forAJob.scan)).not.toContain("secret-quote");
    expect(JSON.stringify((await m.preview()).scan)).toContain("secret-quote");
  } finally {
    m.remove();
  }
});

test("an install stores the digest of its own read, and needs that read's scan as shown", async () => {
  const { scans, states } = fakeScans();
  const m = await market(scans);
  try {
    const first = await m.preview();
    states[first.digest!] = scanned("clean", "scan-1");
    // The content changed since: a fresh token, but the scan shown was of the earlier content.
    m.plugin.commit({ "server.mjs": "console.log('changed');\n" });
    await call(router.marketplaces.sync, { id: m.ref.marketplaceId }, { context: m.ctx });
    const again = await m.preview();
    expect(again.digest).not.toBe(first.digest);
    await expect(m.install({ scanId: "scan-1" }, again.reviewed)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "plugins.scan.changed" } });
    // No choice at all is refused too.
    await expect(m.install(undefined, again.reviewed)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "plugins.scan.changed" } });
    states[again.digest!] = scanned("notes", "scan-2");
    const { pluginId } = await m.install({ scanId: "scan-2" }, again.reviewed);
    expect((await m.row(pluginId)).contentDigest).toBe(again.digest);
    expect(await m.unscannedRows(pluginId)).toEqual([]);
  } finally {
    m.remove();
  }
});

test("a manager's unscanned install goes on while the scan is pending, says so, and still asks for the scan", async () => {
  const { scans, states, asked } = fakeScans();
  const m = await market(scans);
  try {
    const shown = await m.preview();
    const { pluginId } = await m.install("unscanned");
    expect(await m.unscannedRows(pluginId)).toEqual([{ details: { action: "install" } }]);
    expect(asked.filter((a) => a.digest === shown.digest).length).toBeGreaterThanOrEqual(2);
    // Once finished with a warning, the manager must see it first (checked before anything is stored).
    states[shown.digest!] = scanned("warnings");
    await expect(m.install("unscanned")).rejects.toMatchObject({ code: "CONFLICT", data: { key: "plugins.scan.changed" } });
    // Malware is refused whatever was accepted.
    states[shown.digest!] = scanned("malicious", "bad");
    await expect(m.install({ scanId: "bad" })).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "plugins.scan.blocked" } });
  } finally {
    m.remove();
  }
});

test("updates check the scan of the read they store, a silent one included; a native approval needs a finished scan", async () => {
  const { scans, states, asked } = fakeScans();
  const m = await market(scans);
  try {
    const shown = await m.preview();
    states[shown.digest!] = scanned("clean", "first");
    const { pluginId } = await m.install({ scanId: "first" });
    const same = m.sameContent();
    const quiet = await call(router.plugins.updatePreview, { id: pluginId }, { context: m.ctx });
    expect(asked.at(-1)!).toEqual({
      digest: shown.digest,
      ask: { organizationId: m.ctx.organizationId, marketplaceUrl: m.repo.url, entryName: "law-firm", sha: same, listed: true, installed: shown.digest },
    });
    // Nothing to review: no token is asked, the scan still is.
    await expect(call(router.plugins.update, { id: pluginId }, { context: m.ctx })).rejects.toMatchObject({
      code: "CONFLICT",
      data: { key: "plugins.scan.changed" },
    });
    expect((await call(router.plugins.update, { id: pluginId, scan: { scanId: "first" } }, { context: m.ctx })).sha).toBe(quiet.sha);

    const sha = m.plugin.commit({ "server.mjs": "console.log(2);\n" });
    const next = await call(router.plugins.updatePreview, { id: pluginId }, { context: m.ctx });
    expect(next.digest).not.toBe(shown.digest);
    await call(router.plugins.update, { id: pluginId, reviewed: next.reviewed, scan: "unscanned" }, { context: m.ctx });
    expect((await m.row(pluginId)).contentDigest).toBe(next.digest);
    expect(await m.unscannedRows(pluginId)).toEqual([{ details: { action: "update" } }]);

    const native = await call(router.plugins.nativePreview, { id: pluginId }, { context: m.ctx });
    const approve = (scan?: { scanId: string }) =>
      call(router.plugins.approveNative, { id: pluginId, sha, reviewed: native.reviewed, ...(scan ? { scan } : {}) }, { context: m.ctx });
    await expect(approve()).rejects.toMatchObject({ code: "CONFLICT", data: { key: "plugins.scan.changed" } });
    states[native.digest!] = scanned("notes", "native");
    expect(await approve({ scanId: "native" })).toEqual({ ok: true });
    // The pin keeps the digest of the read it came from: found malicious later, its native revision is withheld, read at use.
    expect((await m.row(pluginId)).nativeScanDigest).toBe(native.digest);
    const listed = async () => (await call(router.plugins.list, undefined, { context: m.ctx })).find((p) => p.id === pluginId)!;
    expect((await listed()).nativeWithheld).toBe(false);
    states[native.digest!] = scanned("malicious", "late");
    expect((await listed()).nativeWithheld).toBe(true);
    // Cleared by hand: nothing to undo.
    states[native.digest!] = scanned("notes", "cleared");
    expect((await listed()).nativeWithheld).toBe(false);
  } finally {
    m.remove();
  }
});

test("a Job's write never carries unscanned, and passes only with a finished scan that isn't malware", async () => {
  const { scans, states } = fakeScans();
  const r = read();
  const digest = readDigest(r);
  const where = { marketplaceUrl: "https://example.com/m.git", entryName: "a", sha: r.sha, listed: false };
  const job = { pluginScans: scans, job: { runId: "run" }, access: { organizationId: "org" } };
  states[digest] = scanned("clean");
  await expect(checkScan(job, r, where, "unscanned", "a")).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "plugins.scan.jobUnscanned" } });
  expect(await checkScan(job, r, where, undefined, "a")).toEqual({ digest, unscanned: false });
  states[digest] = { status: "pending" };
  await expect(checkScan(job, r, where, undefined, "a")).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "plugins.scan.wait" } });
  states[digest] = scanned("malicious");
  await expect(checkScan(job, r, where, { scanId: "scan-malicious" }, "a")).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "plugins.scan.blocked" } });
});

test("an unscanned write is judged on the state its own ask returns, a scan that just finished included", async () => {
  const r = read();
  const where = { marketplaceUrl: "https://example.com/m.git", entryName: "a", sha: r.sha, listed: false };
  // No scan when looked up, malware by the time the write asks for one.
  const scans: PluginScans = {
    stateOf: async () => scanned("malicious"),
    scanOf: async () => null,
    latestScanned: async () => null,
    malicious: async () => new Set(),
    blocked: async () => false,
    by: { name: "S", contact: "s@example.com" },
  };
  await expect(checkScan({ pluginScans: scans, access: { organizationId: "org" } }, r, where, "unscanned", "a")).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "plugins.scan.blocked" },
  });
});

test("scanOf reads a digest's scan without asking: quotes for people, none for a Job, nothing without plugin scans", async () => {
  const { scans, states, asked } = fakeScans();
  const m = await market(scans);
  try {
    const { digest, by } = await m.preview();
    expect(by).toEqual({ name: "Scanner", contact: "scans@example.com" });
    const before = asked.length;
    expect(await call(router.plugins.scanOf, { digest: digest! }, { context: m.ctx })).toEqual({ scan: null, by });
    states[digest!] = scanned("warnings");
    expect(JSON.stringify(await call(router.plugins.scanOf, { digest: digest! }, { context: m.ctx }))).toContain("secret-quote");
    const job = { ...m.ctx, job: await jobIdentity(m.ctx) };
    expect(JSON.stringify(await call(router.plugins.scanOf, { digest: digest! }, { context: job }))).not.toContain("secret-quote");
    expect(asked.length).toBe(before);
    expect(await call(router.plugins.scanOf, { digest: digest! }, { context: { ...m.ctx, pluginScans: undefined } })).toEqual({ scan: null, by: null });
  } finally {
    m.remove();
  }
});

test("forJob carries possible malware no second check confirmed, without its line", () => {
  const state = scanned("warnings");
  if (state.status !== "scanned") throw new Error("scanned");
  const unconfirmed = { kind: "unconfirmedMalware" as const, severity: "warning" as const, file: "lib/x.js", line: 1, quote: "secret-quote" };
  const job = forJob({ ...state, report: { ...state.report, findings: [unconfirmed] } });
  expect(JSON.stringify(job)).not.toContain("secret-quote");
  expect(job).toMatchObject({ findings: [{ kind: "unconfirmedMalware", severity: "warning", file: "lib/x.js", line: 1 }] });
});

test("Discover says which entries are blocked, only where the install scans plugins", async () => {
  const { scans } = fakeScans();
  const asked: string[] = [];
  const m = await market({ ...scans, blocked: async (url, entryName) => (asked.push(url), entryName === "law-firm") });
  try {
    const rows = await call(router.plugins.discover, {}, { context: m.ctx });
    expect(rows.map((r) => [r.entry.name, r.blocked])).toEqual([["law-firm", true]]);
    expect(asked).toEqual([m.repo.url]);
    const today = await call(router.plugins.discover, {}, { context: { ...m.ctx, pluginScans: undefined } });
    expect(today.every((r) => !("blocked" in r))).toBe(true);
  } finally {
    m.remove();
  }
});

test("the installed row carries its version's scan for a person, asking nothing; none for a Job, nothing without plugin scans", async () => {
  const { scans, states, asked } = fakeScans();
  const m = await market(scans);
  try {
    const shown = await m.preview();
    states[shown.digest!] = scanned("notes", "scan-1");
    const { pluginId } = await m.install({ scanId: "scan-1" });
    const before = asked.length;
    const rowOf = async (ctx: object) => (await call(router.plugins.list, undefined, { context: ctx as typeof m.ctx })).find((p) => p.id === pluginId)!;
    const row = await rowOf(m.ctx);
    expect(row).toMatchObject({ scan: { status: "scanned", scanId: "scan-1" }, scannedBy: { name: "Scanner" }, availableSha: null });
    expect(JSON.stringify(row)).toContain("secret-quote");
    const forJob = await rowOf({ ...m.ctx, job: await jobIdentity(m.ctx) });
    expect(forJob).not.toHaveProperty("scan");
    expect(JSON.stringify(forJob)).not.toContain("secret-quote");
    expect(asked.length).toBe(before);
    // Installed before scans: no digest kept, none read.
    await m.ctx.db.update(pluginsTable).set({ contentDigest: null }).where(eq(pluginsTable.id, pluginId));
    expect(await rowOf(m.ctx)).toHaveProperty("scan", null);
    expect(await rowOf({ ...m.ctx, pluginScans: undefined })).not.toHaveProperty("scan");
  } finally {
    m.remove();
  }
});
