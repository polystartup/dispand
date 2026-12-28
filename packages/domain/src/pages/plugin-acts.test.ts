import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, plugins } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { installReviewed, lawFirm, lawFirmMarket } from "../plugins/test-support.ts";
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
