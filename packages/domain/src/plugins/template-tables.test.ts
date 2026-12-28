import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { tables as tablesTable } from "../db/schema.ts";
import { say } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext } from "../runners/test-support.ts";
import { installReviewed, lawFirmMarket } from "./test-support.ts";

test("a member's agent from a template makes the plugin's table it works on, its field and parent on a table only managers open waiting, said", async () => {
  const owner = { ...(await ownerContext()), gitFileUrls: true };
  const fx = lawFirmMarket();
  try {
    const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: owner });
    const { pluginId } = await installReviewed(owner, { marketplaceId: market.id, entryName: "law-firm", skills: ["legal-research"] });
    const harness = await call(
      router.harnesses.create,
      { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
      { context: owner },
    );
    // Clients is made and only managers open it; Matters, which names it, isn't made yet.
    const pick = { primitives: ["Clients"] };
    const preview = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: owner });
    await call(router.plugins.setUp, { id: pluginId, pick, reviewed: preview.reviewed }, { context: owner });
    const [clients] = await owner.db.select({ id: tablesTable.id }).from(tablesTable).where(eq(tablesTable.name, "Clients"));
    await call(router.tables.setManagersOnly, { id: clients!.id, managersOnly: true }, { context: owner });
    const member = { ...(await personContext(owner, "mia", "member")), gitFileUrls: true };
    const made = await call(
      router.agents.createFromTemplate,
      { pluginId, harnessId: harness.id, template: "Matter upkeep", name: "Upkeep" },
      { context: member },
    );
    // As if Clients weren't there: Matters is made without the field and the parent that name it, each said as waiting for it.
    const noClients = say("plugins.setup.waiting.noTable", { table: "Clients" });
    expect(made.waiting).toEqual(expect.arrayContaining([noClients]));
    expect(made.waiting.filter((w) => JSON.stringify(w) === JSON.stringify(noClients)).length).toBeGreaterThanOrEqual(2);
    const [matters] = await owner.db.select().from(tablesTable).where(eq(tablesTable.name, "Matters"));
    expect(matters).toMatchObject({ parentFieldId: null });
  } finally {
    fx.remove();
  }
});
