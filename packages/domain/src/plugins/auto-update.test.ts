import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import * as schema from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, personContext } from "../runners/test-support.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { quietUpdate, worse } from "./auto-update.ts";
import type { NotChecked, PluginScans, ScanFinding, ScanState } from "./scans.ts";
import { installReviewed, lawFirm, lawFirmMarket } from "./test-support.ts";

type Scanned = Extract<ScanState, { status: "scanned" }>;
const scanned = (scanId: string, findings: Omit<ScanFinding, "quote">[] = [], notChecked: NotChecked[] = []): Scanned => ({
  status: "scanned",
  scanId,
  verdict: findings.some((f) => f.severity === "malicious")
    ? "malicious"
    : findings.some((f) => f.severity === "warning")
      ? "warnings"
      : findings.length
        ? "notes"
        : "clean",
  scanner: 1,
  scannedAt: "2026-12-23T00:00:00.000Z",
  report: {
    facts: { hooks: 0, servers: 0, contacts: [], reads: [], installs: [], scripts: [] },
    findings: findings.map((f) => ({ ...f, quote: "" })),
    lookedFor: [],
    notChecked,
    partial: false,
  },
});
const warning = (kind: ScanFinding["kind"]) => ({ kind, severity: "warning" as const, file: "run.sh", line: 1 });

test("a newer scan is worse with more findings of a kind and severity, a file not read, or a file not scanned whose bytes are new", () => {
  const installed = scanned("a", [warning("fetched")], [{ path: "logo.png", sha256: "1".repeat(64), reason: "binary" }]);
  // The same finding elsewhere in the files: as many as before.
  expect(worse(installed, scanned("b", [{ ...warning("fetched"), file: "other.sh", line: 9 }], installed.report.notChecked))).toBe(false);
  // A second finding of a kind already accepted.
  expect(worse(installed, scanned("b", [warning("fetched"), { ...warning("fetched"), file: "other.sh" }], installed.report.notChecked))).toBe(true);
  // The same binary, moved: compared by its bytes, not its path.
  expect(worse(installed, scanned("b", [warning("fetched")], [{ path: "img/logo.png", sha256: "1".repeat(64), reason: "binary" }]))).toBe(false);
  // A new kind of warning in a facet that already warns.
  expect(worse(installed, scanned("b", [warning("fetched"), warning("obfuscated")], installed.report.notChecked))).toBe(true);
  expect(worse(installed, scanned("b", [{ ...warning("fetched"), severity: "malicious" }], installed.report.notChecked))).toBe(true);
  // A binary file that kept its path but changed its bytes, and one the model didn't read.
  expect(worse(installed, scanned("b", [warning("fetched")], [{ path: "logo.png", sha256: "2".repeat(64), reason: "binary" }]))).toBe(true);
  expect(
    worse(installed, scanned("b", [warning("fetched")], [...installed.report.notChecked, { path: "run.sh", sha256: "3".repeat(64), reason: "notRead" }])),
  ).toBe(true);
});

const DRAFTING = "com.dispand/agents/drafting.md";
const CHANGED = "com.dispand/triggers/matter-changed.json";
const SKILL = "skills/legal-research/SKILL.md";

/** The law-firm plugin installed and set up (before scans), then an install with plugin scans whose states and offer the test sets. */
async function setUp() {
  const owner = await ownerContext();
  const server = await startFakeMcp([{ name: "lookup", description: "Finds case law", inputSchema: { type: "object" }, call: () => ({ content: [] }) }]);
  const fx = lawFirmMarket(server.url);
  const plain = { ...owner, gitFileUrls: true };
  const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: plain });
  const { pluginId } = await installReviewed(plain, { marketplaceId: market.id, entryName: "law-firm", skills: ["legal-research"] });
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context: plain },
  );
  const pick = {
    primitives: ["Clients", "Matters", "Research"],
    agents: ["Intake and research", "Drafting", "Matter upkeep"].map((name) => ({ name, harnessId: harness.id })),
    triggers: ["Matter changed", "Research recorded"],
  };
  const { reviewed } = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: plain });
  await call(router.plugins.setUp, { id: pluginId, pick, reviewed }, { context: plain });

  const states: Record<string, ScanState> = {};
  /** Run while a move reads the new version (its preview asks for its scan): what a person does meanwhile. */
  const during: { then?: () => Promise<unknown>; check?: (digest: string) => Promise<unknown> } = {};
  const offer: { latest: { sha: string; digest: string } | null } = { latest: null };
  const scans: PluginScans = {
    stateOf: async (digest) => (await during.then?.(), states[digest] ?? { status: "pending" }),
    scanOf: async (digest) => (await during.check?.(digest), states[digest] ?? null),
    latestScanned: async () => offer.latest,
  };
  const ctx = { ...plain, pluginScans: scans };
  const row = async () => (await ctx.db.select().from(schema.plugins).where(eq(schema.plugins.id, pluginId)))[0]!;
  states[(await row()).contentDigest!] = scanned("installed");
  const files = lawFirm();
  const place = { organizationId: ctx.organizationId, workspaceId: ctx.workspaceId };
  /** A new version, offered as the latest scanned one with `scan` (its digest read as the update would). */
  const publish = async (changed: Record<string, string>, scan: Scanned = scanned("next"), removed: string[] = []) => {
    const sha = fx.plugin.commit(changed, removed);
    offer.latest = { sha, digest: "unknown" };
    const { digest } = await call(router.plugins.updatePreview, { id: pluginId, sha }, { context: ctx });
    offer.latest = { sha, digest: digest! };
    states[digest!] = scan;
    return sha;
  };
  const move = (sha: string) => quietUpdate(ctx, place, pluginId, sha);
  const rows = (action: string) =>
    ctx.db
      .select({ actor: schema.audit.actor, details: schema.audit.details })
      .from(schema.audit)
      .where(and(eq(schema.audit.action, action as never), eq(schema.audit.resourceId, pluginId)));
  return { ctx, plain, pluginId, files, row, publish, move, rows, states, during, offer, remove: () => (fx.remove(), void server.close()) };
}

const edited = (file: string, from: string, to: string) => {
  if (!file.includes(from)) throw new Error(`fixture changed: ${from}`);
  return file.replace(from, to);
};

test("without plugin scans there is no update by itself", async () => {
  const s = await setUp();
  try {
    const { pluginScans: _, ...plain } = s.ctx;
    await expect(call(router.plugins.setAutoUpdate, { id: s.pluginId, on: true }, { context: plain })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      data: { key: "plugins.auto.unavailable" },
    });
    expect((await call(router.plugins.list, undefined, { context: plain }))[0]).not.toHaveProperty("autoUpdate");
    expect(await quietUpdate(plain, { organizationId: plain.organizationId, workspaceId: plain.workspaceId }, s.pluginId, "a".repeat(40))).toBe("off");
  } finally {
    s.remove();
  }
});

test("quietUpdate moves skill text and native changes, as the manager who turned it on", async () => {
  const s = await setUp();
  try {
    const sha = await s.publish({ [SKILL]: `${s.files[SKILL]}\nCite the court and the date.\n`, "run.sh": "echo new\n" });
    // Off: nothing moves.
    expect(await s.move(sha)).toBe("off");
    expect(await call(router.plugins.setAutoUpdate, { id: s.pluginId, on: true }, { context: s.ctx })).toEqual({ on: true });
    const [listed] = await call(router.plugins.list, undefined, { context: s.ctx });
    expect(listed!.autoUpdate).toEqual({ by: { id: s.ctx.ownerId, name: expect.any(String) } });
    expect(await s.move(sha)).toBe("moved");
    const row = await s.row();
    expect(row).toMatchObject({ sha, nativeSha: sha, autoUpdateBy: s.ctx.ownerId });
    expect(await s.rows("plugin.autoUpdated")).toEqual([{ actor: { type: "user", userId: s.ctx.ownerId }, details: expect.objectContaining({ added: 0 }) }]);
    expect(await s.rows("plugin.updated")).toEqual([]);
    expect(await s.rows("plugin.autoOn")).toHaveLength(1);
  } finally {
    s.remove();
  }
});

test("quietUpdate waits when an agent's or a trigger's instructions change, on a new definition, and on a worse scan", async () => {
  const s = await setUp();
  try {
    await call(router.plugins.setAutoUpdate, { id: s.pluginId, on: true }, { context: s.ctx });
    const before = (await s.row()).sha;
    const reworded = edited(
      s.files[DRAFTING]!,
      "Draft the reply to the client from the research recorded, as a draft in the mailbox.",
      "Draft the reply, briefly.",
    );
    expect(await s.move(await s.publish({ [DRAFTING]: reworded }))).toEqual({ waits: "instructions" });
    const trigger = edited(s.files[CHANGED]!, "Update the conclusions.", "Rewrite the conclusions.");
    expect(await s.move(await s.publish({ [DRAFTING]: s.files[DRAFTING]!, [CHANGED]: trigger }))).toEqual({ waits: "instructions" });
    const billing = "---\nname: Billing\ndescription: Prepares each matter's invoice.\n---\n\nPrepare the invoice.\n";
    expect(await s.move(await s.publish({ [CHANGED]: s.files[CHANGED]!, "com.dispand/agents/billing.md": billing }))).toEqual({ waits: "rights" });
    const worseScan = scanned("worse", [warning("fetched")]);
    expect(await s.move(await s.publish({ "run.sh": "echo again\n" }, worseScan, ["com.dispand/agents/billing.md"]))).toEqual({ waits: "warning" });
    expect((await s.row()).sha).toBe(before);
  } finally {
    s.remove();
  }
});

test("quietUpdate turns auto-update off when its manager left; setAutoUpdate needs a person, a finished scan and versions", async () => {
  const s = await setUp();
  try {
    const manager = { ...(await personContext(s.ctx, "user_manager", "manager")), gitFileUrls: true, pluginScans: s.ctx.pluginScans };
    // A Job never turns it on, nor does anyone while the installed version has no finished scan.
    const job = { ...s.ctx, job: await jobIdentity(s.ctx) };
    await expect(call(router.plugins.setAutoUpdate, { id: s.pluginId, on: true }, { context: job })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const digest = (await s.row()).contentDigest!;
    const installed = s.states[digest]!;
    delete s.states[digest];
    await expect(call(router.plugins.setAutoUpdate, { id: s.pluginId, on: true }, { context: manager })).rejects.toMatchObject({
      data: { key: "plugins.auto.needsScan" },
    });
    expect((await call(router.plugins.list, undefined, { context: s.ctx }))[0]!.autoUpdate).toEqual({ by: null, unavailable: "needsScan" });
    s.states[digest] = installed;
    // A skill site has no versions to follow.
    await s.ctx.db.update(schema.marketplaces).set({ kind: "well-known" });
    await expect(call(router.plugins.setAutoUpdate, { id: s.pluginId, on: true }, { context: manager })).rejects.toMatchObject({
      data: { key: "plugins.auto.site" },
    });
    expect((await call(router.plugins.list, undefined, { context: s.ctx }))[0]!.autoUpdate).toEqual({ by: null, unavailable: "site" });
    await s.ctx.db.update(schema.marketplaces).set({ kind: "marketplace" });
    await call(router.plugins.setAutoUpdate, { id: s.pluginId, on: true }, { context: manager });
    expect((await s.row()).autoUpdateBy).toBe("user_manager");

    await s.ctx.db.update(schema.workspaceMembers).set({ role: "member" }).where(eq(schema.workspaceMembers.userId, "user_manager"));
    const sha = await s.publish({ "run.sh": "echo new\n" });
    expect(await s.move(sha)).toBe("off");
    expect((await s.row()).autoUpdateBy).toBeNull();
    expect(await s.rows("plugin.autoOff")).toEqual([{ actor: { type: "scheduler" }, details: { userId: "user_manager", reason: "manager_left" } }]);
    expect((await s.row()).sha).not.toBe(sha);
  } finally {
    s.remove();
  }
});

test("a move applies only while auto-update is still on as its manager, from the installed content it compared with", async () => {
  const s = await setUp();
  try {
    await call(router.plugins.setAutoUpdate, { id: s.pluginId, on: true }, { context: s.ctx });
    const before = (await s.row()).sha;
    const sha = await s.publish({ "run.sh": "echo new\n" });
    // Turned off while the move reads the new version: nothing moves.
    s.during.then = () => s.ctx.db.update(schema.plugins).set({ autoUpdateBy: null }).where(eq(schema.plugins.id, s.pluginId));
    expect(await s.move(sha)).toMatchObject({ failed: { key: "plugins.auto.moved" } });
    expect((await s.row()).sha).toBe(before);
    // Updated by hand meanwhile (another installed content): the earlier comparison no longer holds.
    s.during.then = undefined;
    await call(router.plugins.setAutoUpdate, { id: s.pluginId, on: true }, { context: s.ctx });
    s.during.then = () => s.ctx.db.update(schema.plugins).set({ contentDigest: "by-hand" }).where(eq(schema.plugins.id, s.pluginId));
    expect(await s.move(sha)).toMatchObject({ failed: { key: "plugins.auto.moved" } });
    expect((await s.row()).sha).toBe(before);
    // Its manager demoted once the update is past its gate (while it checks the new version's scan): nothing moves, and it turns itself off.
    s.during.then = undefined;
    s.states["by-hand"] = scanned("installed");
    await call(router.plugins.setAutoUpdate, { id: s.pluginId, on: false }, { context: s.ctx });
    const manager = { ...(await personContext(s.ctx, "user_manager", "manager")), gitFileUrls: true, pluginScans: s.ctx.pluginScans };
    await call(router.plugins.setAutoUpdate, { id: s.pluginId, on: true }, { context: manager });
    s.during.check = async (digest) => {
      if (digest === s.offer.latest?.digest)
        await s.ctx.db.update(schema.workspaceMembers).set({ role: "member" }).where(eq(schema.workspaceMembers.userId, "user_manager"));
    };
    expect(await s.move(sha)).toBe("off");
    expect(await s.row()).toMatchObject({ sha: before, autoUpdateBy: null });
  } finally {
    s.remove();
  }
});
