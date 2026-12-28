import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, directorySkills, plugins, skillPackages, tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { installReviewed, lawFirm, lawFirmMarket } from "../plugins/test-support.ts";
import type { PluginScans, ScanState } from "../plugins/scans.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { buildPage } from "./build.ts";

// A page with manager rights updates and uninstalls the workspace's plugins, as the manager who has it open, on their click.

const SKILL = "skills/legal-research/SKILL.md";

test("a page updates a plugin only to the version offered with nothing to decide, and uninstalls it only with every element stated", async () => {
  const owner_ = await ownerContext();
  const owner = { ...owner_, gitFileUrls: true };
  const server = await startFakeMcp([{ name: "lookup", description: "Finds case law", inputSchema: { type: "object" }, call: () => ({ content: [] }) }]);
  const fx = lawFirmMarket(server.url);
  try {
    const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: owner });
    const { pluginId } = await installReviewed(owner, {
      marketplaceId: market.id,
      entryName: "law-firm",
      skills: ["legal-research"],
      mcpServers: ["case-law"],
    });
    const { runnerId } = await runnerWithClis(owner);
    const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
    const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: owner });
    const [pat, mia] = [await personContext(owner, "pat", "member"), await personContext(owner, "mia", "manager")];
    const { id } = await owner.db.transaction((tx) =>
      buildPage(tx, {
        workspaceId: owner.workspaceId,
        title: "Plugins",
        code: "<p>Plugins</p>",
        powers: { managePlugins: true },
        agentId: agent.id,
        approvedBy: owner.ownerId,
      }),
    );
    const use = (name: string, input: Record<string, unknown>, context: object = { ...mia, gitFileUrls: true }, clicked = true) =>
      call(router.pages.use, { id, version: 1, call: name, input, ...(clicked ? { clicked: true as const } : {}) }, { context: context as never });

    expect(await use("plugins_installed", {}, undefined, false)).toMatchObject([{ id: pluginId, name: "law-firm", offered: null }]);
    await expect(use("plugins_installed", {}, pat, false)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.managersOnly" } });

    // Skill text moves by itself: no decision.
    const files = lawFirm();
    const sha = fx.plugin.commit({ [SKILL]: `${files[SKILL]}\nCite the court.\n` });
    // Not offered yet: the sweep hasn't found it.
    await expect(use("plugins_update", { pluginId, sha })).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.pluginMoved" } });
    const offer = (commit: string) => owner.db.update(plugins).set({ availableSha: commit }).where(eq(plugins.id, pluginId));
    await offer(sha);
    expect(await use("plugins_installed", {}, undefined, false)).toMatchObject([{ id: pluginId, offered: sha }]);
    await expect(use("plugins_update", { pluginId, sha: "0".repeat(40) })).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.pluginMoved" } });
    const [before] = await owner.db.select({ nativeSha: plugins.nativeSha }).from(plugins).where(eq(plugins.id, pluginId));
    await use("plugins_update", { pluginId, sha });
    const [after] = await owner.db.select({ sha: plugins.sha, nativeSha: plugins.nativeSha }).from(plugins).where(eq(plugins.id, pluginId));
    // Without plugin scans nobody checked the new native revision: the approved one stays, as an update by itself leaves it.
    expect(after).toEqual({ sha, nativeSha: before!.nativeSha });

    // A version whose server moved needs a decision: made in Plugins, never by the page.
    const dropped = fx.plugin.commit({ "mcp.json": files["mcp.json"]!.replace("https://case-law.example.com/mcp", `${server.url}?moved`) });
    await offer(dropped);
    await expect(use("plugins_update", { pluginId, sha: dropped })).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.pluginReview" } });
    expect((await owner.db.select({ sha: plugins.sha }).from(plugins).where(eq(plugins.id, pluginId)))[0]!.sha).toBe(sha);

    const removal = (await use("plugin_removal", { pluginId }, undefined, false)) as { elements: { key: string }[]; reviewed: string };
    expect(removal.elements.length).toBeGreaterThan(0);
    // Every element stated, none deleted by default.
    await expect(use("plugins_uninstall", { pluginId, reviewed: removal.reviewed, choices: {} })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      data: { key: "pages.pluginChoices" },
    });
    const choices = Object.fromEntries(removal.elements.map((e) => [e.key, "delete"]));
    await expect(use("plugins_uninstall", { pluginId, reviewed: removal.reviewed, choices }, undefined, false)).rejects.toMatchObject({
      code: "FORBIDDEN",
      data: { key: "pages.needsClick" },
    });
    await use("plugins_uninstall", { pluginId, reviewed: removal.reviewed, choices });
    expect(await owner.db.select().from(plugins).where(eq(plugins.id, pluginId))).toEqual([]);

    const used = await owner.db
      .select({ actor: audit.actor, result: audit.result, details: audit.details })
      .from(audit)
      .where(and(eq(audit.resourceId, id), eq(audit.action, "page.used"), eq(audit.result, "ok")))
      .orderBy(audit.at);
    expect(used).toMatchObject([
      { actor: { type: "user", userId: "mia" }, details: { tool: "plugins_update", pluginName: "law-firm" } },
      { details: { tool: "plugins_uninstall", pluginName: "law-firm", kept: 0 } },
    ]);
  } finally {
    fx.remove();
    await server.close();
  }
});

test("with plugin scans a page updates only to the latest scanned version, no worse than the installed one's, and keeps what it is told to", async () => {
  const owner_ = await ownerContext();
  const fx = lawFirmMarket();
  try {
    const states: Record<string, ScanState> = {};
    const offer: { latest: { sha: string; digest: string } | null } = { latest: null };
    const scans: PluginScans = {
      by: { name: "Scanner", contact: "scans@example.com" },
      stateOf: async (digest) => states[digest] ?? { status: "pending" },
      scanOf: async (digest) => states[digest] ?? null,
      latestScanned: async () => offer.latest,
      malicious: async () => new Set(),
      blocked: async () => false,
    };
    // Installed before scans, as `auto-update.test.ts` does; scanned from then on.
    const plain = { ...owner_, gitFileUrls: true };
    const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: plain });
    const { pluginId } = await installReviewed(plain, { marketplaceId: market.id, entryName: "law-firm", skills: ["legal-research"] });
    const owner = { ...plain, pluginScans: scans };
    const { runnerId } = await runnerWithClis(owner);
    const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
    const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: owner });
    const mia = { ...(await personContext(owner, "mia", "manager")), gitFileUrls: true, pluginScans: scans };
    const { id } = await owner.db.transaction((tx) =>
      buildPage(tx, {
        workspaceId: owner.workspaceId,
        title: "Plugins",
        code: "<p>Plugins</p>",
        powers: { managePlugins: true },
        agentId: agent.id,
        approvedBy: owner.ownerId,
      }),
    );
    const use = (name: string, input: Record<string, unknown>, clicked = true) =>
      call(router.pages.use, { id, version: 1, call: name, input, ...(clicked ? { clicked: true as const } : {}) }, { context: mia as never });
    const row = async () => (await owner.db.select().from(plugins).where(eq(plugins.id, pluginId)))[0]!;
    const files = lawFirm();
    const publish = async (text: string, scan: ScanState) => {
      const sha = fx.plugin.commit({ [SKILL]: `${files[SKILL]}\n${text}\n` });
      offer.latest = { sha, digest: "unknown" };
      const { digest } = await call(router.plugins.updatePreview, { id: pluginId, sha }, { context: owner });
      offer.latest = { sha, digest: digest! };
      states[digest!] = scan;
      await owner.db.update(plugins).set({ availableSha: sha }).where(eq(plugins.id, pluginId));
      return sha;
    };

    // The installed version was never scanned: nothing to compare with, so a manager decides in Plugins.
    const first = await publish("Cite the court.", scanned("next"));
    await expect(use("plugins_update", { pluginId, sha: first })).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.pluginReview" } });
    states[(await row()).contentDigest!] = scanned("installed");
    const installedSha = (await row()).sha;
    // A newer version with a warning the installed one hadn't waits for a manager too.
    const warned = scanned("bad");
    warned.verdict = "warnings";
    warned.report.findings = [{ kind: "fetched", severity: "warning", file: "run.sh", line: 1, quote: "" }];
    const bad = await publish("Cite the court, twice.", warned);
    await expect(use("plugins_update", { pluginId, sha: bad })).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.pluginReview" } });
    expect((await row()).sha).toBe(installedSha);
    const good = await publish("Cite the court, once.", scanned("good"));
    expect(await use("plugins_update", { pluginId, sha: good })).toEqual({ ok: true });
    expect((await row()).sha).toBe(good);

    // Kept, the skill package stays the workspace's own.
    const removal = (await use("plugin_removal", { pluginId }, false)) as { elements: { key: string }[]; reviewed: string };
    const choices = Object.fromEntries(removal.elements.map((e) => [e.key, "keep"]));
    await use("plugins_uninstall", { pluginId, reviewed: removal.reviewed, choices });
    expect(await owner.db.select().from(plugins).where(eq(plugins.id, pluginId))).toEqual([]);
    expect(await owner.db.select({ pluginId: skillPackages.pluginId }).from(skillPackages).where(eq(skillPackages.workspaceId, owner.workspaceId))).toEqual([
      { pluginId: null },
    ]);
  } finally {
    fx.remove();
  }
});

test("a page installs only the skills of the entries its card named, each as read then, on a manager's click", async () => {
  const owner = { ...(await ownerContext()), gitFileUrls: true };
  const fx = lawFirmMarket();
  try {
    const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: owner });
    const entry = { marketplaceId: market.id, entryName: "law-firm" };
    const { runnerId } = await runnerWithClis(owner);
    const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
    const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: owner });
    const [pat, mia] = [await personContext(owner, "pat", "member"), { ...(await personContext(owner, "mia", "manager")), gitFileUrls: true }];
    const page = async () => {
      const { reviewed } = await call(router.plugins.preview, entry, { context: owner });
      const { id } = await owner.db.transaction((tx) =>
        buildPage(tx, {
          workspaceId: owner.workspaceId,
          title: "Install",
          code: "<p>Install</p>",
          powers: { installPlugins: { plugins: [{ ...entry, reviewed, skills: ["legal-research"] }] } },
          agentId: agent.id,
          approvedBy: owner.ownerId,
        }),
      );
      return (name: string, input: Record<string, unknown>, context: object = mia, clicked = true) =>
        call(router.pages.use, { id, version: 1, call: name, input, ...(clicked ? { clicked: true as const } : {}) }, { context: context as never });
    };
    const stale = await page();
    // Its marketplace lists something else now: not what the manager approved.
    fx.plugin.commit({ [SKILL]: `${lawFirm()[SKILL]}\nCite the court.\n` });
    await expect(stale("plugin_add", entry)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.pluginMoved" } });

    const use = await page();
    expect(await use("plugins_available", {}, mia, false)).toEqual([{ ...entry, skills: ["legal-research"], installed: false }]);
    await expect(use("plugin_add", entry, pat)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.managersOnly" } });
    await expect(use("plugin_add", entry, mia, false)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.needsClick" } });
    await expect(use("plugin_add", { ...entry, entryName: "other" })).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.notAllowed" } });
    // From a repository the skill directory found since: its files are reviewed where they are shown, never on the page's card.
    const listed = { workspaceId: owner.workspaceId, skillId: "acme/law-firm/legal-research", name: "legal-research", page: "https://skills.example/x" };
    await owner.db.insert(directorySkills).values({ ...listed, repository: fx.repo.url, installs: 1, audits: [] });
    await expect(use("plugin_add", entry)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.pluginInstallReview" } });
    // Found between the act's read and the install's own, the install refuses it as well.
    const { reviewed } = await call(router.plugins.preview, entry, { context: owner });
    const fromPage = { ...mia, pageAct: async () => {} } as never;
    await expect(call(router.plugins.install, { ...entry, skills: ["legal-research"], reviewed }, { context: fromPage })).rejects.toMatchObject({
      code: "CONFLICT",
      data: { key: "pages.pluginInstallReview" },
    });
    await owner.db.delete(directorySkills).where(eq(directorySkills.workspaceId, owner.workspaceId));
    expect(await use("plugin_add", entry)).toEqual({ ok: true });
    // Its skills alone: never its MCP server.
    const [made] = await owner.db.select({ id: plugins.id, ownerId: plugins.ownerId }).from(plugins).where(eq(plugins.workspaceId, owner.workspaceId));
    expect(made).toMatchObject({ ownerId: "mia" });
    expect(await owner.db.select({ pluginId: skillPackages.pluginId }).from(skillPackages).where(eq(skillPackages.workspaceId, owner.workspaceId))).toEqual([
      { pluginId: made!.id },
    ]);
    expect(await owner.db.select({ id: tools.id }).from(tools).where(eq(tools.workspaceId, owner.workspaceId))).toEqual([]);
    expect(await use("plugins_available", {}, mia, false)).toMatchObject([{ installed: true }]);
    await expect(use("plugin_add", entry)).rejects.toMatchObject({ code: "CONFLICT" });
    const used = await owner.db
      .select({ actor: audit.actor, details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, "page.used"), eq(audit.result, "ok")));
    expect(used).toMatchObject([{ actor: { type: "user", userId: "mia" }, details: { tool: "plugin_add", pluginName: "law-firm" } }]);
  } finally {
    fx.remove();
  }
});

test("with plugin scans a page installs only on a finished clean scan: anything else is the person's to decide in Plugins", async () => {
  const fx = lawFirmMarket();
  try {
    const states: Record<string, ScanState> = {};
    const scans: PluginScans = {
      by: { name: "Scanner", contact: "scans@example.com" },
      stateOf: async (digest) => states[digest] ?? { status: "pending" },
      scanOf: async (digest) => states[digest] ?? null,
      latestScanned: async () => null,
      malicious: async () => new Set(),
      blocked: async () => false,
    };
    const owner = { ...(await ownerContext()), gitFileUrls: true, pluginScans: scans };
    const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: owner });
    const entry = { marketplaceId: market.id, entryName: "law-firm" };
    const { reviewed, digest } = await call(router.plugins.preview, entry, { context: owner });
    const { runnerId } = await runnerWithClis(owner);
    const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
    const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: owner });
    const mia = { ...(await personContext(owner, "mia", "manager")), gitFileUrls: true, pluginScans: scans };
    const { id } = await owner.db.transaction((tx) =>
      buildPage(tx, {
        workspaceId: owner.workspaceId,
        title: "Install",
        code: "<p>Install</p>",
        powers: { installPlugins: { plugins: [{ ...entry, reviewed, skills: ["legal-research"] }] } },
        agentId: agent.id,
        approvedBy: owner.ownerId,
      }),
    );
    const add = () => call(router.pages.use, { id, version: 1, call: "plugin_add", input: entry, clicked: true }, { context: mia as never });
    const review = { code: "CONFLICT", data: { key: "pages.pluginInstallReview" } };
    // Not scanned yet, then with notes: a decision.
    await expect(add()).rejects.toMatchObject(review);
    states[digest!] = { ...scanned("notes"), verdict: "notes" };
    await expect(add()).rejects.toMatchObject(review);
    expect(await owner.db.select().from(plugins)).toEqual([]);
    states[digest!] = scanned("clean");
    expect(await add()).toEqual({ ok: true });
    // Its history names each entry's marketplace; the commit is the one its token binds.
    const history = await call(router.pages.versions, { id }, { context: mia as never });
    expect(history.versions[0]!.page.shown).toMatchObject({ plugins: [{ entryName: "law-firm", marketplace: fx.repo.url }] });
    // Its skills, never its native revision: that waits for its own review, scans or not.
    expect(await owner.db.select({ contentDigest: plugins.contentDigest, nativeSha: plugins.nativeSha }).from(plugins)).toEqual([
      { contentDigest: digest, nativeSha: null },
    ]);
  } finally {
    fx.remove();
  }
});

const scanned = (scanId: string): Extract<ScanState, { status: "scanned" }> => ({
  status: "scanned",
  scanId,
  verdict: "clean",
  scanner: 1,
  scannedAt: "2026-12-23T00:00:00.000Z",
  report: { facts: { hooks: 0, servers: 0, contacts: [], reads: [], installs: [], scripts: [] }, findings: [], lookedFor: [], notChecked: [], partial: false },
});

test("an update made only as previewed holds to that preview whatever it changes: content read anything else since is refused", async () => {
  const owner = { ...(await ownerContext()), gitFileUrls: true };
  const server = await startFakeMcp([{ name: "lookup", description: "Finds case law", inputSchema: { type: "object" }, call: () => ({ content: [] }) }]);
  const fx = lawFirmMarket(server.url);
  try {
    const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: owner });
    const { pluginId } = await installReviewed(owner, {
      marketplaceId: market.id,
      entryName: "law-firm",
      skills: ["legal-research"],
      mcpServers: ["case-law"],
    });
    // Skill text moves by itself: an update with nothing to decide, which needs no token otherwise.
    const sha = fx.plugin.commit({ [SKILL]: `${lawFirm()[SKILL]}\nCite the court.\n` });
    const shown = await call(router.plugins.updatePreview, { id: pluginId }, { context: owner });
    const previewed = { ...owner, asPreviewed: true } as never;
    // Another preview's token, as content read again differently gives: refused, nothing moves.
    await expect(call(router.plugins.update, { id: pluginId, reviewed: "0".repeat(64) }, { context: previewed })).rejects.toMatchObject({
      code: "CONFLICT",
      data: { key: "plugins.update.changed" },
    });
    expect((await owner.db.select({ sha: plugins.sha }).from(plugins).where(eq(plugins.id, pluginId)))[0]!.sha).not.toBe(sha);
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: previewed });
    expect((await owner.db.select({ sha: plugins.sha }).from(plugins).where(eq(plugins.id, pluginId)))[0]!.sha).toBe(sha);
  } finally {
    fx.remove();
    await server.close();
  }
});
