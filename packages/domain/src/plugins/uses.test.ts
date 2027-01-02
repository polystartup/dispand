import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import * as schema from "../db/schema.ts";
import type { TriggerConfig } from "../triggers/model.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { harnessIn, ownerContext } from "../runners/test-support.ts";
import { REFERENCES } from "./closure.ts";
import { FOLLOWED, pluginUses, type UsesPlan } from "./uses.ts";
import { workflowOf } from "./readings.ts";

test("every reference to an element something may need it by is followed", () => {
  // `REFERENCES` is held to the schema: a reference added there must be classed, and if it `needs` an element, followed here.
  const needs = Object.entries(REFERENCES)
    .filter(([, kind]) => kind === "needs")
    .map(([key]) => key);
  expect([...FOLLOWED].sort()).toEqual([...needs, "triggers.agent_id"].sort());
});

/** A workspace with a plugin of an agent, a tool, a table (field "Status") and a skill package, and an agent of the owner's. */
async function setUp() {
  const ctx = await ownerContext();
  const { db, workspaceId, ownerId } = ctx;
  const { harnessId } = await harnessIn(db, workspaceId, ownerId);
  await db.insert(schema.plugins).values({ id: "plg", workspaceId, ownerId, name: "Law firm", description: "", components: {} as never });
  const agent = (id: string, extra: Partial<typeof schema.agents.$inferInsert> = {}) =>
    db.insert(schema.agents).values({ id, workspaceId, ownerId, name: id, harnessId, systemPrompt: "", ...extra });
  await agent("a_plugin", { pluginId: "plg", pluginComponent: "Drafting" });
  await agent("a_mine");
  await db.insert(schema.tools).values({ id: "t_plugin", workspaceId, ownerId, name: "Case law", kind: "http", pluginId: "plg" });
  await db.insert(schema.tables).values({ id: "tb_plugin", workspaceId, ownerId, name: "Matters", pluginId: "plg" });
  await db.insert(schema.fields).values({ id: "f_status", tableId: "tb_plugin", ownerId, name: "Status", type: "text", position: 1, pluginField: "Status" });
  await db.insert(schema.skillPackages).values({ id: "sp_plugin", workspaceId, ownerId, name: "legal-research", description: "", pluginId: "plg" });
  const trigger = (id: string, agentId: string, config: TriggerConfig, extra: Partial<typeof schema.triggers.$inferInsert> = {}) =>
    db.insert(schema.triggers).values({ id, ownerId, agentId, kind: config.kind, name: id, config, ...extra });
  const workflow = async (id: string, steps: unknown[]) => {
    await db.insert(schema.workflows).values({ id, workspaceId, ownerId, name: id, currentVersion: 1 });
    const def = { trigger: { type: "manual", field: { id: "n0", key: "start", type: "button", label: "Start" } }, steps, edges: [] } as unknown as WorkflowDef;
    await db.insert(schema.workflowVersions).values({ workflowId: id, version: 1, ownerId, def });
  };
  const uses = (plan: Partial<UsesPlan>) => pluginUses(db, workspaceId, "plg", { changes: [], conflicts: [], tables: [], ...plan });
  return { ctx, agent, trigger, workflow, uses };
}

const agentChanged = { changes: [{ kind: "agent", id: "a_plugin" }] };
const tableChanged: Partial<UsesPlan> = {
  tables: [{ tableId: "tb_plugin", changes: [{ field: "Status" }], fields: [{ id: "f_status", pluginField: "Status" }] }],
};
const use = (element: string, kind: string, id: string, via: string, edited = false) =>
  expect.objectContaining({ element, use: expect.objectContaining({ kind, id }), via, edited });

test("nothing used gives an empty list", async () => {
  const { uses } = await setUp();
  expect(await uses({ ...agentChanged, ...tableChanged, changes: [...agentChanged.changes, { kind: "skill", id: "sp_plugin" }] })).toEqual([]);
});

test("a skill package given to an agent", async () => {
  const { ctx, uses } = await setUp();
  await ctx.db.insert(schema.agentSkills).values({ agentId: "a_mine", packageId: "sp_plugin" });
  expect(await uses({ changes: [{ kind: "skill", id: "sp_plugin" }] })).toEqual([use("skill:sp_plugin", "agent", "a_mine", "skillPackageIds")]);
  // A change only to a skill its owner removed from the package reaches no agent.
  expect(await uses({ changes: [{ kind: "skill", id: "sp_plugin", removed: true }] })).toEqual([]);
});

test("a plugin agent's trigger, and an agent consulting it", async () => {
  const { ctx, trigger, uses } = await setUp();
  await trigger("tr_mine", "a_plugin", { kind: "manual" } as TriggerConfig);
  // The plugin's own trigger follows it, unless its owner changed it.
  await trigger("tr_plugin", "a_plugin", { kind: "manual" } as TriggerConfig, { pluginId: "plg" });
  await trigger("tr_edited", "a_plugin", { kind: "manual" } as TriggerConfig, { pluginId: "plg", overridden: ["instructions"] });
  await ctx.db.insert(schema.agentConsults).values({ agentId: "a_mine", consultedId: "a_plugin" });
  expect(await uses(agentChanged)).toEqual([
    use("agent:a_plugin", "agent", "a_mine", "consults"),
    use("agent:a_plugin", "trigger", "tr_edited", "agentId", true),
    use("agent:a_plugin", "trigger", "tr_mine", "agentId"),
  ]);
});

test("a workflow step naming an agent, a tool or a table", async () => {
  const { workflow, uses } = await setUp();
  await workflow("wf", [
    { id: "s1", key: "draft", type: "agent", name: "Draft", agentId: "a_plugin", prompt: "" },
    { id: "s2", key: "look", type: "tool", name: "Look", toolId: "t_plugin", action: "lookup", inputs: [] },
    { id: "s3", key: "save", type: "data", name: "Save", action: "create-row", tableId: "tb_plugin", inputs: [] },
  ]);
  expect(await uses({ ...agentChanged, ...tableChanged })).toEqual([
    use("agent:a_plugin", "workflow", "wf", "step"),
    use("table:tb_plugin", "workflow", "wf", "step"),
    use("tool:t_plugin", "workflow", "wf", "step"),
  ]);
});

test("someone's Private workflow follows no update: its steps go into no notes", async () => {
  const { ctx, workflow, uses } = await setUp();
  await workflow("wf", [{ id: "s1", key: "draft", type: "agent", name: "Draft", agentId: "a_plugin", prompt: "Their own words." }]);
  await ctx.db.update(schema.workflows).set({ access: "private" }).where(eq(schema.workflows.id, "wf"));
  expect(await uses(agentChanged)).toEqual([]);
  expect(await workflowOf(ctx.db, "wf")).toBeNull();
});

test("a table-change trigger's field, a poll's tool, and a table whose field names the changed one", async () => {
  const { ctx, trigger, uses } = await setUp();
  const { db, workspaceId, ownerId } = ctx;
  await trigger("tr_field", "a_mine", { kind: "primitive", tableId: "tb_plugin", fields: ["f_status"] } as TriggerConfig);
  await trigger("tr_table", "a_mine", { kind: "primitive", tableId: "tb_plugin" } as TriggerConfig);
  await trigger("tr_poll", "a_mine", { kind: "poll", toolId: "t_plugin" } as TriggerConfig);
  await db.insert(schema.tables).values({ id: "tb_mine", workspaceId, ownerId, name: "Invoices" });
  await db
    .insert(schema.fields)
    .values({ id: "f_matter", tableId: "tb_mine", ownerId, name: "Matter", type: "reference", position: 1, referencesTableId: "tb_plugin" });
  // On another of the plugin's tables: its own reference field follows it, one its owner added is their edit.
  await db.insert(schema.tables).values({ id: "tb_clients", workspaceId, ownerId, name: "Clients", pluginId: "plg" });
  await db.insert(schema.fields).values([
    {
      id: "f_plugin_ref",
      tableId: "tb_clients",
      ownerId,
      name: "Main matter",
      type: "reference",
      position: 1,
      referencesTableId: "tb_plugin",
      pluginField: "Main matter",
    },
    { id: "f_owner_ref", tableId: "tb_clients", ownerId, name: "Last matter", type: "reference", position: 2, referencesTableId: "tb_plugin" },
  ]);
  expect(await uses(tableChanged)).toEqual([
    use("table:tb_plugin", "table", "tb_clients", "field", true),
    use("table:tb_plugin", "table", "tb_mine", "field"),
    use("table:tb_plugin", "trigger", "tr_field", "config.fields"),
    use("table:tb_plugin", "trigger", "tr_table", "config.tableId"),
    use("tool:t_plugin", "trigger", "tr_poll", "config.toolId"),
  ]);
});

test("a table in an agent's scope, and on a page", async () => {
  const { ctx, uses } = await setUp();
  const { db, workspaceId, ownerId } = ctx;
  await db.insert(schema.agentTables).values({ agentId: "a_mine", tableId: "tb_plugin" });
  await db.insert(schema.pages).values({ id: "pg", workspaceId, ownerId, title: "Board" });
  await db.insert(schema.pageVersions).values({ pageId: "pg", version: 1, code: "", powers: { read: ["tb_plugin"] } });
  expect(await uses(tableChanged)).toEqual([use("table:tb_plugin", "agent", "a_mine", "dataTables"), use("table:tb_plugin", "page", "pg", "powers")]);
});

test("a changed trigger or table on a page, a skill package requiring a plugin tool, and a table naming itself", async () => {
  const { ctx, trigger, uses } = await setUp();
  const { db, workspaceId, ownerId } = ctx;
  await trigger("tr_plugin", "a_plugin", { kind: "manual" } as TriggerConfig, { pluginId: "plg" });
  await db.insert(schema.pages).values({ id: "pg", workspaceId, ownerId, title: "Board" });
  await db.insert(schema.widgets).values([
    { id: "w_start", ownerId, pageId: "pg", type: "trigger-form", title: "Start", triggerId: "tr_plugin", layout: {} as never },
    { id: "w_grid", ownerId, pageId: "pg", type: "grid", title: "Matters", tableId: "tb_plugin", config: {} as never, layout: {} as never },
  ]);
  // Only the latest approved version counts: the first one's table is no longer on the page.
  await db.insert(schema.pageVersions).values([
    { pageId: "pg", version: 1, code: "", powers: { read: ["tb_plugin"] } },
    { pageId: "pg", version: 2, code: "", powers: { startAgents: ["tr_plugin"] } },
  ]);
  await db.insert(schema.skillPackages).values({ id: "sp_mine", workspaceId, ownerId, name: "billing", description: "" });
  await db.insert(schema.skillPackageTools).values({ packageId: "sp_mine", toolId: "t_plugin" });
  await db
    .insert(schema.fields)
    .values({ id: "f_parent", tableId: "tb_plugin", ownerId, name: "Parent", type: "reference", position: 2, referencesTableId: "tb_plugin" });
  expect(await uses({ changes: [{ kind: "trigger", id: "tr_plugin" }], ...tableChanged })).toEqual([
    use("table:tb_plugin", "page", "pg", "widget"),
    use("tool:t_plugin", "skill", "sp_mine", "requiredTools"),
    use("trigger:tr_plugin", "page", "pg", "powers"),
    use("trigger:tr_plugin", "page", "pg", "widget"),
  ]);
  // A Private skill is named to nobody but its owner: no update's notes name it.
  await db.update(schema.skillPackages).set({ access: "private" }).where(eq(schema.skillPackages.id, "sp_mine"));
  expect((await uses({ changes: [{ kind: "trigger", id: "tr_plugin" }], ...tableChanged })).map((u) => u.use.id)).not.toContain("sp_mine");
});

test("a plugin tool used by an agent counts though the plan doesn't change it", async () => {
  const { ctx, uses } = await setUp();
  await ctx.db.insert(schema.agentTools).values({ agentId: "a_mine", toolId: "t_plugin" });
  await ctx.db.insert(schema.agentTools).values({ agentId: "a_plugin", toolId: "t_plugin" });
  expect(await uses({})).toEqual([use("tool:t_plugin", "agent", "a_mine", "toolIds")]);
});

test("a conflict is left out", async () => {
  const { trigger, uses } = await setUp();
  await trigger("tr_mine", "a_plugin", { kind: "manual" } as TriggerConfig);
  expect(await uses({ ...agentChanged, conflicts: [{ kind: "agent", id: "a_plugin" }] })).toEqual([]);
});
