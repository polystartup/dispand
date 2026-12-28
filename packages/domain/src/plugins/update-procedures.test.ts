import { call } from "@orpc/server";
import { say } from "../messages/index.ts";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { expect, onTestFinished, test } from "vitest";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import * as schema from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { permissionsOf } from "../agents/test-support.ts";
import { failingAudit, ownerContext } from "../runners/test-support.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { dyingAfter, fixtureRepo, installReviewed, lawFirm, lawFirmMarket, removePlugin, skillMd, updatePlugin } from "./test-support.ts";

const AGENTS = ["Intake and research", "Drafting", "Matter upkeep"];
const DRAFTING = "com.dispand/agents/drafting.md";
const UPKEEP = "com.dispand/agents/matter-upkeep.md";
const CHANGED = "com.dispand/triggers/matter-changed.json";
const INTAKE = "com.dispand/agents/intake-and-research.md";
const RESEARCH_TABLE = "com.dispand/primitives/research.json";

/** What a session is told between an agent's instructions and its additional instructions (`withAdditional`). */
const HEADING = "\n\n## Additional instructions\n\n".length;

/** The law-firm plugin installed and set up, with the way to publish a new version of some of its files. */
async function setUp() {
  const owner_ = await ownerContext();
  // What the plugin helpers called directly get from the member gate: the actor and the workspace.
  const ctx = { ...owner_, gitFileUrls: true, actorId: owner_.ownerId, access: { workspaceId: owner_.workspaceId } };
  // An action its server calls read-only: one a setup may start on Run.
  const server = await startFakeMcp([
    { name: "lookup", description: "Finds case law", inputSchema: { type: "object" }, annotations: { readOnlyHint: true }, call: () => ({ content: [] }) },
  ]);
  const fx = lawFirmMarket(server.url);
  const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: ctx });
  const { pluginId } = await installReviewed(ctx, { marketplaceId: market.id, entryName: "law-firm", skills: ["legal-research"] });
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context: ctx },
  );
  const pick = {
    primitives: ["Clients", "Matters", "Research"],
    agents: AGENTS.map((name) => ({ name, harnessId: harness.id })),
    triggers: ["Matter changed", "Research recorded"],
  };
  const { reviewed } = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: ctx });
  await call(router.plugins.setUp, { id: pluginId, pick, reviewed }, { context: ctx });
  const files = lawFirm();
  const agent = async (name: string) => {
    const [row] = await ctx.db.select().from(schema.agents).where(eq(schema.agents.pluginComponent, name));
    return call(router.agents.get, { id: row!.id }, { context: ctx });
  };
  const preview = () => call(router.plugins.updatePreview, { id: pluginId }, { context: ctx });
  return {
    ctx,
    pluginId,
    harness,
    files,
    agent,
    preview,
    publish: (changed: Record<string, string>, removed: string[] = []) => fx.plugin.commit(changed, removed),
    remove: () => {
      fx.remove();
      void server.close();
    },
  };
}

const edited = (file: string, from: string, to: string) => {
  if (!file.includes(from)) throw new Error(`fixture changed: ${from}`);
  return file.replace(from, to);
};

test("an update with nothing to show applies at once; a reworded agent stops on the screen and applies only once confirmed", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    // Nothing changed upstream: no entry, and it applies without a review.
    expect(await preview()).toMatchObject({ conflicts: [], changes: [] });
    await call(router.plugins.update, { id: pluginId }, { context: ctx });

    const sha = publish({
      [DRAFTING]: edited(files[DRAFTING]!, "Draft the reply to the client from the research recorded, as a draft in the mailbox.", "Draft the reply, briefly."),
    });
    const shown = await preview();
    expect(shown.sha).toBe(sha);
    expect(shown.changes).toMatchObject([{ kind: "agent", name: "Drafting", field: "systemPrompt", class: "wording", after: "Draft the reply, briefly." }]);
    // Not confirmed: refused, and the agent is told what it was.
    await expect(call(router.plugins.update, { id: pluginId }, { context: ctx })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await agent("Drafting")).systemPrompt).toContain("as a draft in the mailbox");
    expect(await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx })).toEqual({ sha });
    expect(await agent("Drafting")).toMatchObject({ systemPrompt: "Draft the reply, briefly." });
    expect((await preview()).changes).toEqual([]);
  } finally {
    remove();
  }
});

test("what an agent gains is listed as widening, what it only loses is silent, and each follows by id", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    const [research] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Research"));
    const [caseLaw] = await ctx.db.select().from(schema.tools).where(eq(schema.tools.pluginComponent, "case-law"));
    publish({
      // Matter upkeep gains a table, a tool and the right to change tables; Drafting loses a table.
      [UPKEEP]: edited(
        edited(files[UPKEEP]!, "bundles: [data]", "bundles: [data, configure]\ntools: [case-law]"),
        "tables: [Matters]",
        "tables: [Matters, Research]",
      ),
      [DRAFTING]: edited(files[DRAFTING]!, "tables: [Matters, Research]", "tables: [Matters]"),
      [CHANGED]: edited(files[CHANGED]!, '"operations": ["updated"]', '"operations": ["updated", "created"]'),
    });
    const shown = await preview();
    expect(
      shown.changes
        .filter((c) => c.class === "widening")
        .map((c) => `${c.name}.${c.field}`)
        .sort(),
    ).toEqual(["Matter changed.config", "Matter upkeep.bundles", "Matter upkeep.dataTables", "Matter upkeep.toolIds"]);
    expect(shown.changes.filter((c) => c.class === "silent").map((c) => `${c.name}.${c.field}`)).toEqual(["Drafting.dataTables"]);
    // The ids the screen shows read by name.
    expect(shown.names).toMatchObject({ [caseLaw!.id]: "case-law", [research!.id]: "Research" });
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });
    const upkeep = await agent("Matter upkeep");
    expect(upkeep).toMatchObject({ bundles: ["data", "configure"] });
    expect(upkeep.dataTables).toContain(research!.id);
    expect(upkeep.tools.map((t) => t.toolId)).toEqual([caseLaw!.id]);
    // The screen showed the tool gained, not which of its actions would run unasked: none does, though its server calls one read-only.
    expect((await permissionsOf(ctx.db, upkeep.id, caseLaw!.id)).unasked).toEqual([]);
    expect((await agent("Drafting")).dataTables).not.toContain(research!.id);
    const [trigger] = await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.pluginComponent, "Matter changed"));
    expect(trigger).toMatchObject({ config: { operations: ["updated", "created"] }, overridden: [] });
  } finally {
    remove();
  }
});

test("an owner's change of a plugin trigger's check is theirs: the plugin's next check is a conflict, not a change", async () => {
  const { ctx, pluginId, files, preview, publish, remove } = await setUp();
  try {
    const [trigger] = await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.pluginComponent, "Matter changed"));
    expect((await call(router.triggers.update, { id: trigger!.id, doneWhen: null }, { context: ctx })).overridden).toEqual(["doneWhen"]);
    publish({ [CHANGED]: edited(files[CHANGED]!, '"doneWhen": { "wroteIn": "Matters", ', '"doneWhen": { ') });
    const shown = await preview();
    expect(shown.changes).toEqual([]);
    expect(shown.conflicts).toMatchObject([{ name: "Matter changed", field: "doneWhen", mine: null }]);
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });
    expect((await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.id, trigger!.id)))[0]).toMatchObject({
      doneWhen: null,
      overridden: ["doneWhen"],
    });
  } finally {
    remove();
  }
});

test("deleting an agent leaves no conflict of its plugin triggers waiting", async () => {
  const { ctx, pluginId, remove } = await setUp();
  try {
    const [trigger] = await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.pluginComponent, "Matter changed"));
    // Given to Stem: it waits on the trigger.
    await ctx.db.insert(schema.pluginConflicts).values({
      id: "conflict_held",
      ownerId: ctx.ownerId,
      pluginId,
      kind: "trigger",
      elementId: trigger!.id,
      field: "instructions",
      old: null,
      mine: "Mine",
      next: "Next",
      status: "stem",
    });
    const held = () => ctx.db.select().from(schema.pluginConflicts).where(eq(schema.pluginConflicts.elementId, trigger!.id));
    expect(await held()).toHaveLength(1);
    await call(router.agents.delete, { id: trigger!.agentId }, { context: ctx });
    expect(await held()).toEqual([]);
  } finally {
    remove();
  }
});

test("an agent made from a template after the screen was shown makes the update look again: nothing reaches it unseen", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    publish({ [DRAFTING]: edited(files[DRAFTING]!, "as a draft in the mailbox.", "as a draft.") });
    const shown = await preview();
    const drafting = await agent("Drafting");
    const made = await call(
      router.agents.createFromTemplate,
      { pluginId, template: "Drafting", name: "Drafting, Paris", harnessId: drafting.harnessId },
      { context: ctx },
    );
    await expect(call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await ctx.db.select().from(schema.agents).where(eq(schema.agents.id, made.id)))[0]!.systemPrompt).toContain("as a draft in the mailbox");
    // Looked at again, it reaches both.
    await call(router.plugins.update, { id: pluginId, reviewed: (await preview()).reviewed }, { context: ctx });
    expect((await ctx.db.select().from(schema.agents).where(eq(schema.agents.id, made.id)))[0]!.systemPrompt).not.toContain("in the mailbox");
  } finally {
    remove();
  }
});

test("an agent whose update is refused gets the whole change again at the next look: a right the template drops goes then", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    const upkeep = await agent("Matter upkeep");
    // A second agent of the template: the agents of one template take a change together, or none does.
    const paris = await call(
      router.agents.createFromTemplate,
      { pluginId, template: "Matter upkeep", name: "Upkeep, Paris", harnessId: upkeep.harnessId },
      { context: ctx },
    );
    const bundlesOf = async (id: string) =>
      (await ctx.db.select({ bundles: schema.agents.bundles }).from(schema.agents).where(eq(schema.agents.id, id)))[0]!.bundles;
    const save = (extraInstructions: string) =>
      call(
        router.agents.update,
        {
          id: upkeep.id,
          name: upkeep.name,
          harnessId: upkeep.harnessId,
          systemPrompt: upkeep.systemPrompt,
          skillPackageIds: [],
          toolIds: [],
          extraInstructions,
        },
        { context: ctx },
      );
    // Its additional instructions leave no room for longer ones of the plugin's.
    await save("x".repeat(100_000 - upkeep.systemPrompt.length - HEADING));
    publish({
      [UPKEEP]: edited(files[UPKEEP]!, "bundles: [data]\n", "").replace(
        "Keep each matter's conclusions up to date.\n",
        "Keep each matter's conclusions up to date, and say when one changes.\n",
      ),
    });
    const result = await call(router.plugins.update, { id: pluginId, reviewed: (await preview()).reviewed }, { context: ctx });
    // The refusal, and that the template's other agents didn't take it either.
    expect(result.failed).toMatchObject([
      { name: "Matter upkeep", reason: { key: "agent.template.tooLong" } },
      { name: "Matter upkeep", reason: { key: "plugins.update.templateUndone" } },
    ]);
    expect(await agent("Matter upkeep")).toMatchObject({ bundles: ["data"], systemPrompt: upkeep.systemPrompt });
    expect(await bundlesOf(paris.id)).toEqual(["data"]);
    // Until every agent of it took the change, none is made from it: it would start from a version the next update doesn't work from.
    await expect(
      call(router.agents.createFromTemplate, { pluginId, template: "Matter upkeep", name: "Upkeep, Lyon", harnessId: upkeep.harnessId }, { context: ctx }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Room made, the same change is offered again, the right it drops included, and applies.
    await save("Mine.");
    const again = await preview();
    expect(
      again.changes
        .filter((c) => c.name === "Matter upkeep")
        .map((c) => c.field)
        .sort(),
    ).toEqual(["bundles", "systemPrompt"]);
    expect((await call(router.plugins.update, { id: pluginId, reviewed: again.reviewed }, { context: ctx })).failed).toBeUndefined();
    expect(await agent("Matter upkeep")).toMatchObject({
      bundles: [],
      systemPrompt: "Keep each matter's conclusions up to date, and say when one changes.",
      extraInstructions: "Mine.",
    });
    expect(await bundlesOf(paris.id)).toEqual([]);
  } finally {
    remove();
  }
});

test("a server the update drops and its owner keeps leaves the template's agents with it, even one whose write is refused", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    const intake = await agent("Intake and research");
    const [caseLaw] = await ctx.db.select().from(schema.tools).where(eq(schema.tools.pluginComponent, "case-law"));
    const toolsOf = async () =>
      (await ctx.db.select({ id: schema.agentTools.toolId }).from(schema.agentTools).where(eq(schema.agentTools.agentId, intake.id))).map((r) => r.id);
    expect(await toolsOf()).toContain(caseLaw!.id);
    // Its lookup runs without asking.
    const lookup = and(eq(schema.agentToolDecisions.agentId, intake.id), eq(schema.agentToolDecisions.toolId, caseLaw!.id));
    await ctx.db.delete(schema.agentToolDecisions).where(lookup);
    await ctx.db.insert(schema.agentToolDecisions).values({ agentId: intake.id, toolId: caseLaw!.id, action: "lookup", decision: "run" });
    // Its additional instructions leave no room for the longer ones of the new version: its write is refused.
    const room = (extraInstructions: string) => ctx.db.update(schema.agents).set({ extraInstructions }).where(eq(schema.agents.id, intake.id));
    await room("x".repeat(100_000 - intake.systemPrompt.length - HEADING));
    publish(
      {
        [INTAKE]: edited(files[INTAKE]!, 'tools: ["catalog:gmail", case-law]', 'tools: ["catalog:gmail"]').replace(
          "record what you found.",
          "record what you found, and when.",
        ),
      },
      ["mcp.json"],
    );
    const shown = await preview();
    const server = shown.removals.find((r) => r.kind === "tool")!;
    const result = await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed, choices: { [server.key]: "keep" } }, { context: ctx });
    expect(result.failed?.[0]).toMatchObject({ name: "Intake and research", reason: { key: "agent.template.tooLong" } });
    // Kept, the server is the owner's own; the template stopped naming it, so its agent lost it then: a later update can't name it.
    expect((await ctx.db.select().from(schema.tools).where(eq(schema.tools.id, caseLaw!.id)))[0]).toMatchObject({ pluginId: null });
    expect(await toolsOf()).not.toContain(caseLaw!.id);
    // Its loss is its own Audit row, though its write was refused.
    const rows = await ctx.db.select().from(schema.audit).where(eq(schema.audit.action, "agent.updated"));
    expect(rows.filter((r) => r.resourceId === intake.id).map((r) => r.details)).toContainEqual({ access: "changed" });
    // Its Run ended with it: given back, the tool asks again.
    expect((await ctx.db.select().from(schema.agentToolDecisions).where(lookup)).map((d) => d.decision)).toEqual(["ask"]);
    // Room made, the rest of the change applies, and the server stays away.
    await room("Mine.");
    expect((await call(router.plugins.update, { id: pluginId, reviewed: (await preview()).reviewed }, { context: ctx })).failed).toBeUndefined();
    expect(await agent("Intake and research")).toMatchObject({ systemPrompt: expect.stringContaining("and when.") as string });
    expect(await toolsOf()).not.toContain(caseLaw!.id);
  } finally {
    remove();
  }
});

test("a server the update drops and its owner keeps leaves the template's agents with the copy it gave, not one on another runner its owner gave", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    const intake = await agent("Intake and research");
    const [caseLaw] = await ctx.db.select().from(schema.tools).where(eq(schema.tools.pluginComponent, "case-law"));
    // A later copy of the same server, as one on another runner is, given to the agent by its owner.
    const other = { ...caseLaw!, id: "tool_other_copy", name: "case-law (Laptop)", createdAt: new Date(caseLaw!.createdAt.getTime() + 1000) };
    await ctx.db.insert(schema.tools).values(other);
    await ctx.db.insert(schema.agentTools).values({ agentId: intake.id, toolId: other.id });
    // Its lookup runs without asking.
    await ctx.db.insert(schema.agentToolDecisions).values({ agentId: intake.id, toolId: other.id, action: "lookup", decision: "run" });
    publish({ [INTAKE]: edited(files[INTAKE]!, 'tools: ["catalog:gmail", case-law]', 'tools: ["catalog:gmail"]') }, ["mcp.json"]);
    const shown = await preview();
    const choices = Object.fromEntries(shown.removals.filter((r) => r.kind === "tool").map((r) => [r.key, "keep" as const]));
    expect(Object.keys(choices)).toHaveLength(2);
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed, choices }, { context: ctx });
    const held = (await ctx.db.select({ id: schema.agentTools.toolId }).from(schema.agentTools).where(eq(schema.agentTools.agentId, intake.id))).map(
      (r) => r.id,
    );
    expect(held).toContain(other.id);
    expect(held).not.toContain(caseLaw!.id);
    // What its owner allowed on it stays, as no Audit row says it changed.
    const decided = await ctx.db.select().from(schema.agentToolDecisions).where(eq(schema.agentToolDecisions.toolId, other.id));
    expect(decided.map((d) => d.decision)).toEqual(["run"]);
  } finally {
    remove();
  }
});

test("a template and the server it names, both dropped and both kept, stay together: the agent keeps its tool", async () => {
  const { ctx, pluginId, agent, preview, publish, remove } = await setUp();
  try {
    const intake = await agent("Intake and research");
    const [caseLaw] = await ctx.db.select().from(schema.tools).where(eq(schema.tools.pluginComponent, "case-law"));
    publish({}, [INTAKE, "mcp.json"]);
    const shown = await preview();
    const choices = Object.fromEntries(shown.removals.map((r) => [r.key, "keep" as const]));
    expect(shown.removals.map((r) => r.kind)).toEqual(expect.arrayContaining(["agent", "tool"]));
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed, choices }, { context: ctx });
    const tools = await ctx.db.select().from(schema.agentTools).where(eq(schema.agentTools.agentId, intake.id));
    expect(tools.map((t) => t.toolId)).toContain(caseLaw!.id);
  } finally {
    remove();
  }
});

test("a consult the template drops goes whichever agent of it the owner chose; one it adds goes to the oldest", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    const drafting = await agent("Drafting");
    const paris = await call(
      router.agents.createFromTemplate,
      { pluginId, template: "Intake and research", name: "Intake, Paris", harnessId: drafting.harnessId },
      { context: ctx },
    );
    const consult = (agentIds: string[]) =>
      call(
        router.agents.update,
        {
          id: drafting.id,
          name: drafting.name,
          harnessId: drafting.harnessId,
          systemPrompt: drafting.systemPrompt,
          skillPackageIds: drafting.skills.map((k) => k.packageId),
          toolIds: drafting.tools.filter((t) => t.explicit).map((t) => t.toolId),
          consults: agentIds.map((agentId) => ({ agentId })),
        },
        { context: ctx },
      );
    await consult([paris.id]);
    const dropped = files[DRAFTING]!.replace(/consults:\n(  .*\n)+/, "");
    publish({ [DRAFTING]: dropped });
    await call(router.plugins.update, { id: pluginId, reviewed: (await preview()).reviewed }, { context: ctx });
    expect((await agent("Drafting")).consults).toEqual([]);
    // Asked for again: the oldest agent of the template.
    const [oldest] = await ctx.db.select({ id: schema.agents.id }).from(schema.agents).where(eq(schema.agents.name, "Intake and research"));
    publish({ [DRAFTING]: files[DRAFTING]! });
    await call(router.plugins.update, { id: pluginId, reviewed: (await preview()).reviewed }, { context: ctx });
    expect((await agent("Drafting")).consults).toMatchObject([{ agentId: oldest!.id }]);
  } finally {
    remove();
  }
});

test("an agent keeps the owner's table they renamed through updates; one they took off it, deleted, or the plugin stops naming doesn't stay", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    const table = (name: string) => call(router.tables.create, { name }, { context: ctx });
    const [contacts, leads, archive] = [await table("Contacts"), await table("Leads"), await table("Archive")];
    const upkeep = (names: string) => edited(files[UPKEEP]!, "tables: [Matters]", `tables: [Matters, ${names}]`);
    publish({ [UPKEEP]: upkeep("Contacts, Leads, Archive") });
    await updatePlugin(ctx, pluginId);
    await call(router.tables.rename, { id: contacts.id, name: "People" }, { context: ctx });
    await call(router.tables.rename, { id: archive.id, name: "Old" }, { context: ctx });
    expect((await preview()).changes).toEqual([]);
    await updatePlugin(ctx, pluginId);
    expect((await agent("Matter upkeep")).dataTables).toEqual(expect.arrayContaining([contacts.id, leads.id, archive.id]));

    // A table the new version stops naming goes, while the renamed ones stay.
    publish({ [UPKEEP]: upkeep("Contacts, Archive") });
    await updatePlugin(ctx, pluginId);
    expect((await agent("Matter upkeep")).dataTables).not.toContain(leads.id);
    // A version that adds a table of the old name: the renamed one stays until that one is set up.
    publish({ "com.dispand/primitives/contacts.json": NEW_TABLE.replace("Invoices", "Contacts") });
    await updatePlugin(ctx, pluginId);
    const upkeepAgent = await agent("Matter upkeep");
    expect(upkeepAgent.dataTables).toEqual(expect.arrayContaining([contacts.id, archive.id]));

    // Taken off the agent, or deleted: neither is given back.
    await call(
      router.agents.update,
      {
        id: upkeepAgent.id,
        name: upkeepAgent.name,
        harnessId: upkeepAgent.harnessId,
        systemPrompt: upkeepAgent.systemPrompt,
        dataTables: (upkeepAgent.dataTables as string[]).filter((id) => id !== contacts.id),
        skillPackageIds: upkeepAgent.skills.map((s) => s.packageId),
        toolIds: upkeepAgent.tools.filter((t) => t.explicit).map((t) => t.toolId),
      },
      { context: ctx },
    );
    await call(router.tables.delete, { id: archive.id }, { context: ctx });
    publish({ [UPKEEP]: `${upkeep("Contacts, Archive")}\nBe brief.\n` });
    expect((await updatePlugin(ctx, pluginId)).failed).toBeUndefined();
    const after = await agent("Matter upkeep");
    expect(after.systemPrompt).toContain("Be brief.");
    expect(after.dataTables).not.toContain(contacts.id);
    expect(after.dataTables).not.toContain(archive.id);
  } finally {
    remove();
  }
});

test("a table the template gave, renamed since, goes when a version stops naming it; one its owner gave stays, one they took off stays off", async () => {
  const { ctx, pluginId, files, agent, publish, remove } = await setUp();
  try {
    const table = (name: string) => call(router.tables.create, { name }, { context: ctx });
    const [contacts, notes] = [await table("Contacts"), await table("Notes")];
    const upkeep = (names: string) => edited(files[UPKEEP]!, "tables: [Matters]", `tables: [${names}]`);
    publish({ [UPKEEP]: upkeep("Matters, Contacts") });
    await updatePlugin(ctx, pluginId);
    const before = await agent("Matter upkeep");
    expect(before.dataTables).toContain(contacts.id);
    // Its owner gives it a table of their own, then renames the template's.
    await call(
      router.agents.update,
      {
        id: before.id,
        name: before.name,
        harnessId: before.harnessId,
        systemPrompt: before.systemPrompt,
        dataTables: [...(before.dataTables as string[]), notes.id],
        skillPackageIds: before.skills.map((s) => s.packageId),
        toolIds: before.tools.filter((t) => t.explicit).map((t) => t.toolId),
      },
      { context: ctx },
    );
    await call(router.tables.rename, { id: contacts.id, name: "People" }, { context: ctx });
    // A duplicate follows the same template with the same tables from it.
    const copy = await call(router.agents.duplicate, { id: before.id, name: "Upkeep 2" }, { context: ctx });

    publish({ [UPKEEP]: upkeep("Matters") });
    await updatePlugin(ctx, pluginId);
    for (const id of [before.id, copy.id]) {
      const { dataTables } = await call(router.agents.get, { id }, { context: ctx });
      expect(dataTables).not.toContain(contacts.id);
      expect(dataTables).toContain(notes.id);
    }

    // A table its template still names, taken off the agent by its owner, doesn't come back with a later version.
    const now = await call(router.agents.get, { id: before.id }, { context: ctx });
    const matters = (now.dataTables as string[]).find((id) => id !== notes.id)!;
    await call(
      router.agents.update,
      {
        id: now.id,
        name: now.name,
        harnessId: now.harnessId,
        systemPrompt: now.systemPrompt,
        dataTables: [notes.id],
        skillPackageIds: now.skills.map((s) => s.packageId),
        toolIds: now.tools.filter((t) => t.explicit).map((t) => t.toolId),
      },
      { context: ctx },
    );
    publish({ [UPKEEP]: `${upkeep("Matters")}\nBe brief.\n` });
    await updatePlugin(ctx, pluginId);
    expect((await call(router.agents.get, { id: before.id }, { context: ctx })).dataTables).toEqual([notes.id]);
    expect((await call(router.agents.get, { id: copy.id }, { context: ctx })).dataTables).toContain(matters);
  } finally {
    remove();
  }
});

test("a table the template gave, renamed, stays when another is made under its old name; the newcomer isn't given", async () => {
  const { ctx, pluginId, files, agent, publish, remove } = await setUp();
  try {
    const contacts = await call(router.tables.create, { name: "Contacts" }, { context: ctx });
    const upkeep = edited(files[UPKEEP]!, "tables: [Matters]", "tables: [Matters, Contacts]");
    publish({ [UPKEEP]: upkeep });
    await updatePlugin(ctx, pluginId);
    expect((await agent("Matter upkeep")).dataTables).toContain(contacts.id);
    await call(router.tables.rename, { id: contacts.id, name: "People" }, { context: ctx });
    const newcomer = await call(router.tables.create, { name: "Contacts" }, { context: ctx });
    publish({ [UPKEEP]: `${upkeep}\nBe brief.\n` });
    await updatePlugin(ctx, pluginId);
    const after = await agent("Matter upkeep");
    expect(after.systemPrompt).toContain("Be brief.");
    expect(after.dataTables).toContain(contacts.id);
    expect(after.dataTables).not.toContain(newcomer.id);
  } finally {
    remove();
  }
});

test("a table the template gave, renamed, goes when the next version names only another its owner took off; neither comes back", async () => {
  const { ctx, pluginId, files, agent, publish, remove } = await setUp();
  try {
    const table = (name: string) => call(router.tables.create, { name }, { context: ctx });
    const [contacts, leads] = [await table("Contacts"), await table("Leads")];
    const upkeep = (names: string) => edited(files[UPKEEP]!, "tables: [Matters]", `tables: [${names}]`);
    publish({ [UPKEEP]: upkeep("Matters, Contacts, Leads") });
    await updatePlugin(ctx, pluginId);
    const before = await agent("Matter upkeep");
    expect(before.dataTables).toEqual(expect.arrayContaining([contacts.id, leads.id]));
    await call(router.tables.rename, { id: contacts.id, name: "People" }, { context: ctx });
    await call(
      router.agents.update,
      {
        id: before.id,
        name: before.name,
        harnessId: before.harnessId,
        systemPrompt: before.systemPrompt,
        dataTables: (before.dataTables as string[]).filter((id) => id !== leads.id),
        skillPackageIds: before.skills.map((s) => s.packageId),
        toolIds: before.tools.filter((t) => t.explicit).map((t) => t.toolId),
      },
      { context: ctx },
    );
    publish({ [UPKEEP]: `${upkeep("Matters, Leads")}\nBe brief.\n` });
    await updatePlugin(ctx, pluginId);
    const after = await agent("Matter upkeep");
    expect(after.systemPrompt).toContain("Be brief.");
    expect(after.dataTables).not.toContain(contacts.id);
    expect(after.dataTables).not.toContain(leads.id);
  } finally {
    remove();
  }
});

test("a table change that waited is taken later, from the tables the agent had: one dropped meanwhile still goes", async () => {
  const { ctx, pluginId, files, agent, publish, remove } = await setUp();
  try {
    const table = (name: string) => call(router.tables.create, { name }, { context: ctx });
    const [contacts, leads] = [await table("Contacts"), await table("Leads")];
    const upkeep = (names: string) => edited(files[UPKEEP]!, "tables: [Matters]", `tables: [${names}]`);
    const CONTACTS = "com.dispand/primitives/contacts.json";
    publish({ [UPKEEP]: upkeep("Matters, Contacts, Leads") });
    await updatePlugin(ctx, pluginId);
    expect((await agent("Matter upkeep")).dataTables).toEqual(expect.arrayContaining([contacts.id, leads.id]));
    // Contacts becomes the plugin's, not set up yet: the agent's tables wait, Leads with them.
    publish({ [UPKEEP]: upkeep("Matters, Contacts"), [CONTACTS]: NEW_TABLE.replace("Invoices", "Contacts") });
    await updatePlugin(ctx, pluginId);
    expect((await agent("Matter upkeep")).dataTables).toContain(leads.id);
    // The next version names the owner's Contacts again: Leads, still marked as the template's, goes with the change taken now.
    publish({ [UPKEEP]: `${upkeep("Matters, Contacts")}\nBe brief.\n` }, [CONTACTS]);
    await updatePlugin(ctx, pluginId);
    const after = await agent("Matter upkeep");
    expect(after.systemPrompt).toContain("Be brief.");
    expect(after.dataTables).toContain(contacts.id);
    expect(after.dataTables).not.toContain(leads.id);
  } finally {
    remove();
  }
});

test("a template going from every table to some, while a table it names waits, narrows its agents once that table is read", async () => {
  const { ctx, pluginId, files, agent, publish, remove } = await setUp();
  try {
    const INVOICES = "com.dispand/primitives/invoices.json";
    publish({ [UPKEEP]: edited(files[UPKEEP]!, "tables: [Matters]", "tables: all") });
    await updatePlugin(ctx, pluginId);
    expect((await agent("Matter upkeep")).dataTables).toBe("all");
    // Its Invoices file can't be read: the agent keeps every table meanwhile.
    publish({ [UPKEEP]: files[UPKEEP]!.replace("tables: [Matters]", "tables: [Matters, Invoices]"), [INVOICES]: "{" });
    await updatePlugin(ctx, pluginId);
    expect((await agent("Matter upkeep")).dataTables).toBe("all");
    publish({ [UPKEEP]: `${files[UPKEEP]!}\nBe brief.\n` }, [INVOICES]);
    await updatePlugin(ctx, pluginId);
    const after = await agent("Matter upkeep");
    expect(after.systemPrompt).toContain("Be brief.");
    expect(after.dataTables).toEqual([expect.any(String)]);
  } finally {
    remove();
  }
});

test("an update applies only what was shown: a version published after the screen is refused, and nothing of it is applied", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    publish({ [DRAFTING]: edited(files[DRAFTING]!, "as a draft in the mailbox.", "as a draft.") });
    const shown = await preview();
    // A widening change the owner never saw arrives before they confirm.
    publish({ [UPKEEP]: edited(files[UPKEEP]!, "bundles: [data]", "bundles: [data, configure]") });
    await expect(call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await agent("Matter upkeep")).bundles).toEqual(["data"]);
    expect((await agent("Drafting")).systemPrompt).toContain("as a draft in the mailbox");
  } finally {
    remove();
  }
});

test("a change an element's own checks refuse is reported and offered again by the next update", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    // The trigger would watch a table its agent may not work on.
    // Its check on the row moves with it.
    publish({ [CHANGED]: edited(files[CHANGED]!, '"table": "Matters"', '"table": "Clients"').replaceAll('"Conclusions"', '"Email"') });
    const shown = await preview();
    expect(shown.changes).toMatchObject([
      { kind: "trigger", name: "Matter changed", field: "config", class: "widening" },
      { kind: "trigger", name: "Matter changed", field: "doneWhen", class: "widening" },
    ]);
    const result = await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });
    expect(result.failed).toMatchObject([{ name: "Matter changed" }]);
    const [matters] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Matters"));
    const [clients] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Clients"));
    const [trigger] = await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.pluginComponent, "Matter changed"));
    expect(trigger).toMatchObject({ config: { tableId: matters!.id }, overridden: [] });

    // The owner lets the agent work on that table: the same change is shown again, and applies.
    const upkeep = await agent("Matter upkeep");
    await call(
      router.agents.update,
      {
        id: upkeep.id,
        name: upkeep.name,
        harnessId: upkeep.harnessId,
        systemPrompt: upkeep.systemPrompt,
        skillPackageIds: [],
        toolIds: [],
        dataTables: [matters!.id, clients!.id],
      },
      { context: ctx },
    );
    const again = await preview();
    expect(again.changes).toMatchObject([
      { kind: "trigger", field: "config" },
      { kind: "trigger", field: "doneWhen" },
    ]);
    expect((await call(router.plugins.update, { id: pluginId, reviewed: again.reviewed }, { context: ctx })).failed).toBeUndefined();
    expect((await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.id, trigger!.id)))[0]).toMatchObject({
      config: { tableId: clients!.id },
      doneWhen: { wroteIn: matters!.id, rowMeets: [{ op: "not-empty" }] },
      overridden: [],
    });
  } finally {
    remove();
  }
});

const NEW_AGENT = `---
name: Billing
description: Prepares each matter's invoice.
harness: cloud
bundles: [data]
tables: [Matters, Invoices]
---

Prepare the invoice of each matter.
`;
const NEW_TABLE = JSON.stringify({ name: "Invoices", primitive: true, fields: [{ name: "Amount", type: "number" }] });
const NEW_TRIGGER = JSON.stringify({
  agent: "Billing",
  name: "Invoice due",
  instructions: "Prepare it.",
  config: { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" },
});

test("an update cut after any of its writes offers what it left when the plugin is updated again, and never takes it for applied", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    publish({
      [DRAFTING]: edited(files[DRAFTING]!, "as a draft in the mailbox.", "as a draft."),
      // A right it drops too (consulting other agents): cut before its agent took it, the next update still takes it away. Not its
      // data bundle, which its trigger's table needs.
      [UPKEEP]: edited(files[UPKEEP]!, "consultMode: auto\n", "").trimEnd() + "\n\nBe brief.\n",
      [CHANGED]: edited(files[CHANGED]!, "Update the conclusions.", "Update the conclusions now."),
    });
    // One more write committed in each process, until one ends by itself.
    for (let left = 1; ; left++) {
      expect(left).toBeLessThan(20);
      const { reviewed } = await preview();
      const cut = await call(router.plugins.update, { id: pluginId, reviewed }, { context: { ...ctx, db: dyingAfter(ctx.db, left) } }).then(
        () => false,
        (error: Error) => {
          expect(error.message).toBe("the process ended");
          return true;
        },
      );
      if (!cut) break;
      if (!(await preview()).changes.length) break;
    }
    expect((await agent("Drafting")).systemPrompt).toContain("as a draft.");
    expect(await agent("Matter upkeep")).toMatchObject({
      systemPrompt: expect.stringContaining("Be brief."),
      template: "Matter upkeep",
      consultMode: "disabled",
    });
    const [trigger] = await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.pluginComponent, "Matter changed"));
    expect(trigger).toMatchObject({ instructions: "Update the conclusions now.", overridden: [] });
  } finally {
    remove();
  }
});

test("what a new version adds is named on the update's screen, made by none of it, and set up afterwards with its grants shown", async () => {
  const { ctx, pluginId, harness, preview, publish, remove } = await setUp();
  try {
    publish({
      "com.dispand/agents/billing.md": NEW_AGENT,
      "com.dispand/primitives/invoices.json": NEW_TABLE,
      "com.dispand/triggers/invoice-due.json": NEW_TRIGGER,
    });
    const shown = await preview();
    expect(shown.additions.map((a) => a.key).sort()).toEqual(["agent:Billing", "primitive:Invoices", "trigger:Invoice due"]);
    expect(shown.additions.find((a) => a.kind === "agent")).toMatchObject({ name: "Billing", detail: { text: "Prepares each matter's invoice." } });
    // What it names is what the owner saw: without the screen's token, nothing is applied.
    await expect(call(router.plugins.update, { id: pluginId }, { context: ctx })).rejects.toMatchObject({ code: "CONFLICT" });
    // The update makes nothing new: it has no way to be told to.
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });
    expect(await ctx.db.select().from(schema.agents).where(eq(schema.agents.pluginComponent, "Billing"))).toEqual([]);
    expect((await preview()).additions).toEqual([]);

    // From the plugin's Set up: the items say what the agent may do, and are what is made.
    const pick = { primitives: ["Invoices"], agents: [{ name: "Billing", harnessId: harness.id }], triggers: ["Invoice due"] };
    const setup = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: ctx });
    expect(setup.items.find((i) => i.tool === "agents_create")).toMatchObject({
      input: { name: "Billing", bundles: ["data"], systemPrompt: expect.stringContaining("Prepare the invoice") },
    });
    const { outcomes } = await call(router.plugins.setUp, { id: pluginId, pick, reviewed: setup.reviewed }, { context: ctx });
    expect(outcomes.filter((o) => o.outcome !== "made")).toEqual([]);
    const [billing] = await ctx.db.select().from(schema.agents).where(eq(schema.agents.pluginComponent, "Billing"));
    expect(billing).toMatchObject({ pluginId, harnessId: harness.id });
    expect(await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.pluginComponent, "Invoice due"))).toMatchObject([
      { agentId: billing!.id, pluginId },
    ]);
  } finally {
    remove();
  }
});

test("what a new version drops goes with the update when nothing uses it, and is asked about when the owner has something to lose", async () => {
  const { ctx, pluginId, harness, agent, preview, publish, remove } = await setUp();
  try {
    // Research holds a row; Matter upkeep is untouched; its trigger goes with it.
    const [research] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Research"));
    await call(router.rows.create, { tableId: research!.id, values: {} }, { context: ctx });
    const upkeep = await agent("Matter upkeep");
    // The new version has neither the Research table, nor Matter upkeep and its trigger, and Drafting no longer names Research.
    publish(
      {
        [DRAFTING]: edited(lawFirm()[DRAFTING]!, "tables: [Matters, Research]", "tables: [Matters]"),
        [INTAKE]: edited(lawFirm()[INTAKE]!, "tables: [Clients, Matters, Research]", "tables: [Clients, Matters]"),
      },
      [RESEARCH_TABLE, UPKEEP, CHANGED, "com.dispand/triggers/research-recorded.json"],
    );
    const shown = await preview();
    expect(shown.removals.map((r) => [r.kind, r.name, r.reasons]).sort()).toEqual([
      // An agent is always asked about: keep it, unlinked, or delete it.
      ["agent", "Matter upkeep", [say("plugins.reason.agent")]],
      ["table", "Research", [say("plugins.reason.rows", { count: 1 })]],
      ["trigger", "Research recorded", []],
    ]);
    // The table has a row: without a choice for it, nothing is applied.
    await expect(call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await ctx.db.select().from(schema.agents).where(eq(schema.agents.id, upkeep.id))).toHaveLength(1);
    const table = shown.removals.find((r) => r.kind === "table")!;
    const dropped = shown.removals.find((r) => r.kind === "agent")!;
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed, choices: { [table.key]: "keep", [dropped.key]: "delete" } }, { context: ctx });
    // Kept, the table is the owner's own; the agent nothing used is gone with its trigger, and so is the dropped trigger of an agent that stays.
    expect((await ctx.db.select().from(schema.tables).where(eq(schema.tables.id, research!.id)))[0]).toMatchObject({ pluginId: null, name: "Research" });
    expect(await ctx.db.select().from(schema.agents).where(eq(schema.agents.id, upkeep.id))).toEqual([]);
    expect((await ctx.db.select({ name: schema.triggers.name }).from(schema.triggers)).map((t) => t.name)).toEqual([]);
    expect((await preview()).removals).toEqual([]);
    void harness;
  } finally {
    remove();
  }
});

test("an update that drops a table with the trigger watching it deletes both, and one whose trigger stays on is refused", async () => {
  const { ctx, pluginId, preview, publish, remove } = await setUp();
  try {
    const research = () => ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Research"));
    const [table] = await research();
    const mine = await call(
      router.agents.create,
      { name: "Mine", harnessId: (await ctx.db.select().from(schema.harnesses))[0]!.id, systemPrompt: "", bundles: ["data"] },
      { context: ctx },
    );
    const trigger = await call(
      router.triggers.create,
      { agentId: mine.id, name: "Recorded", instructions: "Look.", config: { kind: "primitive", tableId: table!.id, operations: ["created"] } },
      { context: ctx },
    );
    publish(
      {
        [DRAFTING]: edited(lawFirm()[DRAFTING]!, "tables: [Matters, Research]", "tables: [Matters]"),
        [INTAKE]: edited(lawFirm()[INTAKE]!, "tables: [Clients, Matters, Research]", "tables: [Clients, Matters]"),
      },
      [RESEARCH_TABLE, "com.dispand/triggers/research-recorded.json"],
    );
    const apply = async () => {
      const shown = await preview();
      const choices = { [`table:${table!.id}`]: "delete" as const };
      return call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed, choices }, { context: ctx });
    };
    await expect(apply()).rejects.toMatchObject({
      message: "“Research” is watched by the trigger Recorded (Mine). Change what it watches or turn it off first.",
    });
    expect(await research()).toHaveLength(1);
    await call(router.triggers.delete, { id: trigger.id }, { context: ctx });
    // The plugin's own trigger on it is on, and leaves with it.
    await apply();
    expect(await research()).toEqual([]);
    expect((await ctx.db.select({ name: schema.triggers.name }).from(schema.triggers)).map((t) => t.name)).toEqual(["Matter changed"]);
  } finally {
    remove();
  }
});

test("an update leaves one row naming how many elements it dropped and kept, in its transaction", async () => {
  const { ctx, pluginId, agent, preview, publish, remove } = await setUp();
  try {
    const [research] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Research"));
    await call(router.rows.create, { tableId: research!.id, values: {} }, { context: ctx });
    const upkeep = await agent("Matter upkeep");
    publish(
      {
        [DRAFTING]: edited(lawFirm()[DRAFTING]!, "tables: [Matters, Research]", "tables: [Matters]"),
        [INTAKE]: edited(lawFirm()[INTAKE]!, "tables: [Clients, Matters, Research]", "tables: [Clients, Matters]"),
      },
      [RESEARCH_TABLE, UPKEEP, CHANGED, "com.dispand/triggers/research-recorded.json"],
    );
    const shown = await preview();
    const key = (kind: string) => shown.removals.find((r) => r.kind === kind)!.key;
    const input = { id: pluginId, reviewed: shown.reviewed, choices: { [key("table")]: "keep" as const, [key("agent")]: "delete" as const } };
    const failing = failingAudit(ctx.db, "plugin.updated");
    try {
      await expect(call(router.plugins.update, input, { context: ctx })).rejects.toThrow("plugin.updated not written");
    } finally {
      failing.mockRestore();
    }
    // Rolled back with its row: the agent and the table are still the plugin's.
    expect(await ctx.db.select().from(schema.agents).where(eq(schema.agents.id, upkeep.id))).toHaveLength(1);
    expect((await ctx.db.select().from(schema.tables).where(eq(schema.tables.id, research!.id)))[0]).toMatchObject({ pluginId });
    await call(router.plugins.update, input, { context: ctx });
    const rows = await ctx.db.select().from(schema.audit).where(eq(schema.audit.action, "plugin.updated"));
    expect(rows.map((r) => [r.resourceType, r.resourceId, r.details])).toEqual([
      ["plugin", pluginId, { pluginName: expect.any(String), added: 0, dropped: 2, kept: 1, version: expect.any(String) }],
    ]);
  } finally {
    remove();
  }
});

test("a trigger a new version drops while its agent stays is asked about when the owner changed it, and kept, becomes theirs", async () => {
  const { ctx, pluginId, preview, publish, remove } = await setUp();
  try {
    const [trigger] = await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.pluginComponent, "Matter changed"));
    await call(router.triggers.update, { id: trigger!.id, instructions: "Mine." }, { context: ctx });
    publish({}, [CHANGED]);
    const shown = await preview();
    expect(shown.removals).toMatchObject([{ kind: "trigger", name: "Matter changed", reasons: [say("plugins.reason.changed")] }]);
    await expect(call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed, choices: { [shown.removals[0]!.key]: "keep" } }, { context: ctx });
    expect((await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.id, trigger!.id)))[0]).toMatchObject({
      pluginId: null,
      instructions: "Mine.",
      overridden: [],
    });
    expect(await call(router.triggers.get, { id: trigger!.id }, { context: ctx })).toMatchObject({ plugin: null });
    // No longer the plugin's: its setup record forgets it, so a definition of that name could be set up again.
    const [plugin] = await ctx.db.select({ created: schema.plugins.created }).from(schema.plugins).where(eq(schema.plugins.id, pluginId));
    expect(JSON.stringify(plugin!.created)).not.toContain(trigger!.id);
  } finally {
    remove();
  }
});

test("a private trigger stays as its owner has it when a new version drops or changes it, and the update's screen says nothing of it", async () => {
  const { ctx, pluginId, files, preview, publish, remove } = await setUp();
  try {
    const trigger = async () => (await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.pluginComponent, "Matter changed")))[0]!;
    await call(router.triggers.update, { id: (await trigger()).id, access: "private" }, { context: ctx });
    const before = await trigger();
    for (const publishing of [
      () => publish({ [CHANGED]: edited(files[CHANGED]!, '"operations": ["updated"]', '"operations": ["updated", "created"]') }),
      () => publish({}, [CHANGED]),
    ]) {
      publishing();
      const shown = await preview();
      expect([shown.changes, shown.removals]).toEqual([[], []]);
      await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });
      expect(await trigger()).toEqual(before);
    }
  } finally {
    remove();
  }
});

test("the update's screen gives the new version's changelog section when it has one, and the two commits either way", async () => {
  const { files, preview, publish, remove } = await setUp();
  try {
    const before = await preview();
    expect(before.releaseNotes).toMatchObject({ version: "1.0.0", text: null });
    const sha = publish({
      "plugin.json": files["plugin.json"]!.replace('"version": "1.0.0"', '"version": "1.1.0"'),
      "CHANGELOG.md": "# Changelog\n\n## 1.1.0\n\n- Drafting writes shorter replies.\n\n## 1.0.0\n\n- First.\n",
    });
    expect((await preview()).releaseNotes).toEqual({ from: before.sha, to: sha, version: "1.1.0", text: "## 1.1.0\n\n- Drafting writes shorter replies." });
  } finally {
    remove();
  }
});

const MATTERS = "com.dispand/primitives/matters.json";
const CLIENTS = "com.dispand/primitives/clients.json";

test("a table's changes are listed with their ticks, only the ticked ones apply, and a declined one isn't offered again", async () => {
  const { ctx, pluginId, files, preview, publish, remove } = await setUp();
  try {
    const [matters] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Matters"));
    const definition = JSON.parse(files[MATTERS]!) as { fields: { name: string; type: string }[] };
    definition.fields = [...definition.fields.filter((f) => f.name !== "Conclusions"), { name: "Fee", type: "number" }];
    publish({ [MATTERS]: JSON.stringify(definition) });
    const shown = await preview();
    expect(shown.tables).toEqual([
      {
        tableId: matters!.id,
        name: "Matters",
        changes: [
          { key: "add:Fee", kind: "add", field: "Fee", ticked: true },
          { key: "remove:Conclusions", kind: "remove", field: "Conclusions", ticked: false },
        ],
      },
    ]);
    // A table change needs the screen's token.
    await expect(call(router.plugins.update, { id: pluginId }, { context: ctx })).rejects.toMatchObject({ code: "CONFLICT" });
    // A key that isn't one of the table's changes is refused.
    await expect(
      call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed, tables: { [matters!.id]: ["remove:Clients"] } }, { context: ctx }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed, tables: { [matters!.id]: ["add:Fee"] } }, { context: ctx });
    const fields = await ctx.db.select().from(schema.fields).where(eq(schema.fields.tableId, matters!.id));
    expect(fields.map((f) => [f.name, f.pluginField]).sort()).toEqual([
      ["Clients", "Clients"],
      ["Conclusions", "Conclusions"],
      ["Fee", "Fee"],
      ["Name", null],
    ]);
    // The removal was declined: the table keeps the field, and the next update doesn't ask again.
    expect((await preview()).tables).toEqual([]);
  } finally {
    remove();
  }
});

/**
 * Rewrites each row of `table` in place, last first, then analyzes it as autovacuum would: a read
 * with no order then scans the table rather than an index, and returns its rows the other way round.
 */
async function reverseRows(db: Db, table: string, column: string) {
  const { rows } = (await db.execute(sql.raw(`select ctid::text as at from ${table} order by ctid desc`))) as unknown as { rows: { at: string }[] };
  for (const { at } of rows) await db.execute(sql`update ${sql.raw(table)} set ${sql.raw(column)} = ${sql.raw(column)} where ctid = ${at}::tid`);
  await db.execute(sql.raw(`analyze ${table}`));
}

test("the update's and the uninstall's tokens don't depend on the order the database returns rows in", async () => {
  const { ctx, pluginId, files, preview, publish, remove } = await setUp();
  try {
    // Two files of the owner's in the plugin's skill.
    const [pkg] = await ctx.db.select().from(schema.skillPackages).where(eq(schema.skillPackages.pluginId, pluginId));
    for (const name of ["cases", "notes"])
      await call(
        router.skills.setFile,
        { packageId: pkg!.id, path: `legal-research/${name}.md`, base64: Buffer.from(name).toString("base64") },
        { context: ctx },
      );
    const add = (file: string, name: string) => {
      const definition = JSON.parse(files[file]!) as { fields: { name: string; type: string }[] };
      return JSON.stringify({ ...definition, fields: [...definition.fields, { name, type: "text" }] });
    };
    // Two tables and three agents changed; two triggers dropped while their agents stay.
    publish(
      {
        [CLIENTS]: add(CLIENTS, "Phone"),
        [MATTERS]: add(MATTERS, "Fee"),
        [DRAFTING]: `${files[DRAFTING]!}\nBriefly.\n`,
        [UPKEEP]: `${files[UPKEEP]!}\nBriefly.\n`,
        [INTAKE]: edited(files[INTAKE]!, 'tools: ["catalog:gmail", case-law]', "tools: [case-law]"),
      },
      [CHANGED, "com.dispand/triggers/research-recorded.json"],
    );
    const shown = await preview();
    expect(shown.tables).toHaveLength(2);
    expect(shown.removals.map((r) => r.kind)).toEqual(["trigger", "trigger"]);
    expect(shown.changes.find((c) => c.name === "Intake and research" && c.field === "toolIds")!.before).toHaveLength(2);
    const uninstall = await call(router.plugins.uninstallPreview, { id: pluginId }, { context: ctx });
    const read = async () => (await ctx.db.select({ id: schema.tables.id }).from(schema.tables).where(eq(schema.tables.pluginId, pluginId))).map((t) => t.id);
    const before = await read();
    for (const [table, column] of [
      ["tables", "id"],
      ["fields", "id"],
      ["agents", "id"],
      ["tools", "id"],
      ["triggers", "id"],
      ["skill_files", "path"],
      ["agent_skills", "package_id"],
      ["agent_tools", "tool_id"],
      ["agent_consults", "consulted_id"],
    ] as const)
      await reverseRows(ctx.db, table, column);
    expect(await read()).not.toEqual(before);
    expect((await preview()).reviewed).toBe(shown.reviewed);
    expect((await call(router.plugins.uninstallPreview, { id: pluginId }, { context: ctx })).reviewed).toBe(uninstall.reviewed);
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });
  } finally {
    remove();
  }
});

test("a parent naming a field the owner didn't add is refused and offered again: the table keeps its parent", async () => {
  const { ctx, pluginId, files, preview, publish, remove } = await setUp();
  try {
    const [matters] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Matters"));
    const definition = JSON.parse(files[MATTERS]!) as {
      fields: { name: string; type: string; references?: string }[];
      parent: { field: string; required: boolean };
    };
    const before = definition.parent.field;
    const referencing = definition.fields.find((f) => f.name === before)!;
    definition.fields.push({ ...referencing, name: "Client" });
    definition.parent = { ...definition.parent, field: "Client" };
    publish({ [MATTERS]: JSON.stringify(definition) });
    const shown = await preview();
    const result = await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed, tables: { [matters!.id]: ["parent"] } }, { context: ctx });
    expect(result.failed).toMatchObject([{ name: "Matters" }]);
    const [table] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.id, matters!.id));
    const [parentField] = await ctx.db.select().from(schema.fields).where(eq(schema.fields.id, table!.parentFieldId!));
    expect(parentField!.pluginField).toBe(before);
    expect((await preview()).tables[0]!.changes.map((c) => c.key)).toEqual(["add:Client", "parent"]);
  } finally {
    remove();
  }
});

test("a table change that fails is reported and offered again; a field an update adds is recorded like a setup's", async () => {
  const { ctx, pluginId, files, preview, publish, remove } = await setUp();
  try {
    const [matters] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Matters"));
    const definition = JSON.parse(files[MATTERS]!) as { fields: { name: string; type: string }[]; parent: { field: string; required: boolean } };
    // Every row must name its client now; this one names none, so the change is refused.
    await call(router.rows.create, { tableId: matters!.id, values: {} }, { context: ctx });
    definition.parent = { ...definition.parent, required: true };
    definition.fields.push({ name: "Fee", type: "number" });
    publish({ [MATTERS]: JSON.stringify(definition) });
    const shown = await preview();
    const result = await call(
      router.plugins.update,
      { id: pluginId, reviewed: shown.reviewed, tables: { [matters!.id]: ["add:Fee", "parent"] } },
      { context: ctx },
    );
    expect(result.failed).toMatchObject([{ name: "Matters" }]);
    // The parent change is still offered; the field added isn't, and is the plugin's on record.
    expect((await preview()).tables).toMatchObject([{ tableId: matters!.id, changes: [{ key: "parent" }] }]);
    const [fee] = await ctx.db.select().from(schema.fields).where(eq(schema.fields.name, "Fee"));
    const [plugin] = await ctx.db.select({ created: schema.plugins.created }).from(schema.plugins).where(eq(schema.plugins.id, pluginId));
    expect(plugin!.created.from).toMatchObject({ "field:Matters.Fee": fee!.id });
    expect(plugin!.created.field).toContain(fee!.id);
  } finally {
    remove();
  }
});

test("a private agent that has the plugin's skill is named nowhere on the update's screen, and stays as its owner has it", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    const [skill] = await ctx.db.select().from(schema.skillPackages).where(eq(schema.skillPackages.pluginId, pluginId));
    const { harnessId } = await agent("Drafting");
    const fields = { name: "Orchid", harnessId, systemPrompt: "", skillPackageIds: [skill!.id], access: "private" as const };
    const { id } = await call(router.agents.create, fields, { context: ctx });
    const row = async () => (await ctx.db.select().from(schema.agents).where(eq(schema.agents.id, id)))[0]!;
    const before = await row();
    const SKILL = "skills/legal-research/SKILL.md";
    publish({ [SKILL]: `${files[SKILL]!}\nCite the court.\n` });
    const shown = await preview();
    expect(JSON.stringify(shown)).not.toContain("Orchid");
    expect(JSON.stringify(shown)).not.toContain(id);
    // The screen's token still matches what the update reads under its locks.
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });
    expect(await row()).toEqual(before);
  } finally {
    remove();
  }
});

test("a skill's file the plugin rewords names, on the update's screen, every agent its text reaches", async () => {
  const { pluginId, files, preview, publish, remove } = await setUp();
  try {
    const SKILL = "skills/legal-research/SKILL.md";
    publish({ [SKILL]: `${files[SKILL]!}\nCite the court and the year.\n` });
    const shown = await preview();
    expect(shown.changes).toContainEqual(
      expect.objectContaining({ kind: "skill", field: "file:legal-research/SKILL.md", class: "wording", reaches: ["Intake and research"] }),
    );
    expect(pluginId).toBeDefined();
  } finally {
    remove();
  }
});

test("a skill an agent gains with a new version is on the update's screen whole: its files, under the screen's token", async () => {
  const { files, preview, publish, remove } = await setUp();
  try {
    // The same release rewords the skill: what the agent gets is the new text.
    const SKILL = "skills/legal-research/SKILL.md";
    publish({
      [DRAFTING]: edited(files[DRAFTING]!, 'tools: ["catalog:gmail"]', 'tools: ["catalog:gmail"]\nskills: [legal-research]'),
      [SKILL]: `${files[SKILL]!}\nCite the court and the year.\n`,
    });
    const shown = await preview();
    const change = shown.changes.find((c) => c.name === "Drafting" && c.field === "skillPackageIds") as
      { class: string; gained?: { name: string; files: { path: string; text: string | null }[] }[] } | undefined;
    expect(change?.class).toBe("widening");
    expect(change!.gained![0]!.files.map((f) => f.path)).toContain("legal-research/SKILL.md");
    expect(change!.gained![0]!.files.find((f) => f.path === "legal-research/SKILL.md")!.text).toContain("Cite the court and the year.");
  } finally {
    remove();
  }
});

test("the update's screen says what a definition names that only arrives later: an element this version adds, a catalog tool the owner lacks", async () => {
  const { ctx, pluginId, files, preview, publish, remove } = await setUp();
  try {
    publish({
      "com.dispand/agents/billing.md": NEW_AGENT,
      "com.dispand/primitives/invoices.json": NEW_TABLE,
      [DRAFTING]: edited(
        edited(files[DRAFTING]!, 'tools: ["catalog:gmail"]', 'tools: ["catalog:gmail", "catalog:github"]'),
        "    ask: false\n",
        "    ask: false\n  - agent: Billing\n    ask: true\n",
      ),
    });
    const shown = await preview();
    expect(shown.later).toEqual([
      say("plugins.update.laterCatalog", { element: "Drafting", tool: "GitHub" }),
      say("plugins.update.laterAdded", { element: "Drafting", name: "Billing" }),
    ]);
    // The update links neither: they join at the update after the owner adds the tool and sets Billing up.
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });
    expect((await preview()).later).toEqual([say("plugins.update.laterCatalog", { element: "Drafting", tool: "GitHub" })]);
  } finally {
    remove();
  }
});

test("a definition's names are said once each, whether a catalog tool, a server or a table this version adds", async () => {
  const { files, preview, publish, remove } = await setUp();
  try {
    publish({
      "mcp.json": edited(files["mcp.json"]!, '"case-law":', '"extra": { "type": "streamable-http", "url": "https://extra.example.com/mcp" },\n    "case-law":'),
      "com.dispand/primitives/invoices.json": NEW_TABLE,
      [DRAFTING]: edited(
        edited(files[DRAFTING]!, 'tools: ["catalog:gmail"]', 'tools: ["catalog:gmail", "catalog:github", "catalog:github", extra]'),
        "tables: [Matters, Research]",
        "tables: [Matters, Research, Invoices]",
      ),
    });
    expect((await preview()).later).toEqual([
      say("plugins.update.laterCatalog", { element: "Drafting", tool: "GitHub" }),
      say("plugins.update.laterAdded", { element: "Drafting", name: "extra" }),
      say("plugins.update.laterAdded", { element: "Drafting", name: "Invoices" }),
    ]);
  } finally {
    remove();
  }
});

test("Set up says an agent is made without a catalog tool that runs on the owner's machine", async () => {
  const { ctx, pluginId, harness, preview, publish, remove } = await setUp();
  try {
    const MAILER = '---\nname: Mailer\ndescription: Sends mail.\nharness: cloud\ntools: ["catalog:gmail-runner"]\n---\n\nSend the mail.\n';
    publish({ "com.dispand/agents/mailer.md": MAILER });
    await call(router.plugins.update, { id: pluginId, reviewed: (await preview()).reviewed }, { context: ctx });
    const setup = await call(router.plugins.setupPreview, { id: pluginId, pick: { agents: [{ name: "Mailer", harnessId: harness.id }] } }, { context: ctx });
    expect(setup.waiting).toContainEqual({ definition: "agent:Mailer", reason: say("plugins.setup.waiting.noCatalogTool", { tool: "Gmail (on a runner)" }) });
  } finally {
    remove();
  }
});

test("a value written to a field after the update's screen was read refuses its removal: the screen is shown again", async () => {
  const { ctx, pluginId, files, preview, publish, remove } = await setUp();
  try {
    const [matters] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Matters"));
    const conclusions = (await ctx.db.select().from(schema.fields).where(eq(schema.fields.tableId, matters!.id))).find((f) => f.name === "Conclusions")!;
    const row = await call(router.rows.create, { tableId: matters!.id, values: { [conclusions.id]: "Settled." } }, { context: ctx });
    const definition = JSON.parse(files[MATTERS]!) as { fields: { name: string }[] };
    definition.fields = definition.fields.filter((f) => f.name !== "Conclusions");
    publish({ [MATTERS]: JSON.stringify(definition) });
    const shown = await preview();
    expect(shown.tables[0]!.changes).toMatchObject([{ key: "remove:Conclusions", loses: 1 }]);
    // A Job writes to that field meanwhile: the screen counted what was there, not this.
    await call(router.rows.update, { id: (row as { id: string }).id, values: { [conclusions.id]: "Settled, then appealed." } }, { context: ctx });
    await expect(
      call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed, tables: { [matters!.id]: ["remove:Conclusions"] } }, { context: ctx }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await ctx.db.select().from(schema.fields).where(eq(schema.fields.id, conclusions.id))).length).toBe(1);
    // Read again, it applies.
    const again = await preview();
    await call(router.plugins.update, { id: pluginId, reviewed: again.reviewed, tables: { [matters!.id]: ["remove:Conclusions"] } }, { context: ctx });
    expect(await ctx.db.select().from(schema.fields).where(eq(schema.fields.id, conclusions.id))).toEqual([]);
  } finally {
    remove();
  }
});

test("a field removal names, on the update's screen, the workflows whose data step uses the field", async () => {
  const { ctx, files, agent, preview, publish, remove } = await setUp();
  try {
    const [matters] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Matters"));
    const conclusions = (await ctx.db.select().from(schema.fields).where(eq(schema.fields.tableId, matters!.id))).find((f) => f.name === "Conclusions")!;
    const drafting = await agent("Drafting");
    const workflow = await call(router.workflows.create, { name: "Close matter" }, { context: ctx });
    const def = {
      trigger: { type: "manual", field: { id: "n_chat", key: "brief", type: "chat", label: "Brief", agentId: drafting.id, prompt: "Ask what was decided." } },
      steps: [
        {
          id: "n_data",
          key: "record",
          type: "data",
          name: "Record",
          action: "create-row",
          tableId: matters!.id,
          inputs: [{ fieldId: conclusions.id, source: { type: "output", nodeId: "n_chat", name: "decision" } }],
        },
      ],
      edges: [{ from: "n_chat", to: "n_data" }],
    };
    await call(router.workflows.update, { id: workflow.id, name: "Close matter", def } as never, { context: ctx });
    const definition = JSON.parse(files[MATTERS]!) as { fields: { name: string }[] };
    definition.fields = definition.fields.filter((f) => f.name !== "Conclusions");
    publish({ [MATTERS]: JSON.stringify(definition) });
    expect((await preview()).tables[0]!.changes).toMatchObject([{ key: "remove:Conclusions", stops: ["Close matter"] }]);
  } finally {
    remove();
  }
});

test("install, update and uninstall are one span and one count each, with the plugin's id and never its name", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const { ctx, pluginId, remove } = await setUp();
  try {
    await call(router.plugins.update, { id: pluginId }, { context: ctx });
    await expect(call(router.plugins.update, { id: "missing" }, { context: ctx })).rejects.toBeDefined();
    await removePlugin(ctx, pluginId);
    const spans = t.spans().filter((x) => /^plugins\.(install|update|uninstall)$/.test(x.name));
    expect(spans.map((x) => [x.name, x.attributes["dispand.result"]])).toEqual([
      ["plugins.install", "done"],
      ["plugins.update", "done"],
      ["plugins.update", "failed"],
      ["plugins.uninstall", "done"],
    ]);
    expect(spans[1]!.attributes).toMatchObject({ "dispand.plugin.action": "update", "dispand.plugin.id": pluginId });
    const actions = (await t.metrics()).filter((m) => m.name === "dispand.plugins.actions").map((m) => m.attributes);
    expect(actions).toEqual(
      expect.arrayContaining([
        { "dispand.plugin.action": "install", "dispand.result": "done" },
        { "dispand.plugin.action": "update", "dispand.result": "failed" },
        { "dispand.plugin.action": "uninstall", "dispand.result": "done" },
      ]),
    );
    const everything = JSON.stringify(spans.map((x) => [x.attributes, x.events]));
    for (const sentinel of ["acme", "Drafting", "Intake and research", "law"]) expect(everything).not.toContain(sentinel);
  } finally {
    remove();
  }
});

/** Matters published with a field added and one removed, and updated with neither ticked. */
async function declined(s: Awaited<ReturnType<typeof setUp>>) {
  const [matters] = await s.ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Matters"));
  const definition = JSON.parse(s.files[MATTERS]!) as { fields: { name: string; type: string }[] };
  definition.fields = [...definition.fields.filter((f) => f.name !== "Conclusions"), { name: "Fee", type: "number" }];
  s.publish({ [MATTERS]: JSON.stringify(definition) });
  await call(router.plugins.update, { id: s.pluginId, reviewed: (await s.preview()).reviewed }, { context: s.ctx });
  const shown = () => call(router.plugins.tableChanges, { id: s.pluginId }, { context: s.ctx });
  return { matters: matters!, definition, shown };
}

test("a table change declined in an update shows on the plugin's row, and Apply makes it as the update would", async () => {
  const s = await setUp();
  try {
    const { matters, shown } = await declined(s);
    const row = await shown();
    // Only what was declined: the tables as set up match their definitions.
    expect(row).toEqual([
      {
        tableId: matters.id,
        name: "Matters",
        changes: [
          { key: "add:Fee", kind: "add", field: "Fee", ticked: true, reviewed: expect.stringMatching(/^[0-9a-f]{64}$/) },
          { key: "remove:Conclusions", kind: "remove", field: "Conclusions", ticked: false, reviewed: expect.stringMatching(/^[0-9a-f]{64}$/) },
        ],
      },
    ]);
    const fee = row[0]!.changes[0]!;
    expect(
      await call(router.plugins.applyTableChange, { id: s.pluginId, tableId: matters.id, key: fee.key, reviewed: fee.reviewed }, { context: s.ctx }),
    ).toEqual({});
    const fields = await s.ctx.db.select().from(schema.fields).where(eq(schema.fields.tableId, matters.id));
    expect(fields.find((f) => f.name === "Fee")).toMatchObject({ type: "number", pluginField: "Fee" });
    // Recorded as the update records a field it adds.
    const [plugin] = await s.ctx.db.select({ created: schema.plugins.created }).from(schema.plugins).where(eq(schema.plugins.id, s.pluginId));
    expect(plugin!.created.from).toMatchObject({ "field:Matters.Fee": fields.find((f) => f.name === "Fee")!.id });
    expect((await shown())[0]!.changes.map((c) => c.key)).toEqual(["remove:Conclusions"]);
    // The update's screen still has nothing to offer: the definition kept is the plugin's.
    expect((await s.preview()).tables).toEqual([]);
  } finally {
    s.remove();
  }
});

test("Apply's token covers the table and the plugin's version: one read before a table edit, or before an update changing that table, is refused", async () => {
  const s = await setUp();
  try {
    const { matters, definition, shown } = await declined(s);
    const tokenOf = async (key: string) => (await shown())[0]!.changes.find((c) => c.key === key)!.reviewed;
    const apply = (key: string, reviewed: string) =>
      call(router.plugins.applyTableChange, { id: s.pluginId, tableId: matters.id, key, reviewed }, { context: s.ctx });

    const beforeEdit = await tokenOf("add:Fee");
    await call(router.fields.create, { tableId: matters.id, name: "Notes", type: "text" }, { context: s.ctx });
    await expect(apply("add:Fee", beforeEdit)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "plugins.table.changedSince" } });

    const beforeUpdate = await tokenOf("add:Fee");
    // The new version makes the fee a long text: the same key, another change.
    s.publish({ [MATTERS]: JSON.stringify({ ...definition, fields: definition.fields.map((f) => (f.name === "Fee" ? { ...f, type: "long-text" } : f)) }) });
    await call(router.plugins.update, { id: s.pluginId, reviewed: (await s.preview()).reviewed }, { context: s.ctx });
    await expect(apply("add:Fee", beforeUpdate)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await s.ctx.db.select().from(schema.fields).where(eq(schema.fields.tableId, matters.id))).some((f) => f.name === "Fee")).toBe(false);

    await apply("add:Fee", await tokenOf("add:Fee"));
    expect((await s.ctx.db.select().from(schema.fields).where(eq(schema.fields.tableId, matters.id))).find((f) => f.name === "Fee")).toMatchObject({
      type: "long-text",
    });
  } finally {
    s.remove();
  }
});

test("an order the owner changed shows as a move Apply restores, unless a plugin field is first: the first field stays first", async () => {
  const s = await setUp();
  try {
    const [matters] = await s.ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Matters"));
    const shown = () => call(router.plugins.tableChanges, { id: s.pluginId }, { context: s.ctx });
    const byName = async () =>
      Object.fromEntries((await s.ctx.db.select().from(schema.fields).where(eq(schema.fields.tableId, matters!.id))).map((f) => [f.name, f.id]));
    const ids = await byName();
    const order = async (names: string[]) => call(router.fields.reorder, { tableId: matters!.id, fieldIds: names.map((n) => ids[n]!) }, { context: s.ctx });

    await order(["Conclusions", "Name", "Clients"]);
    const [blocked] = (await shown())[0]!.changes;
    expect(blocked).toMatchObject({ key: "move", stale: say("plugins.table.order") });
    await expect(
      call(router.plugins.applyTableChange, { id: s.pluginId, tableId: matters!.id, key: "move", reviewed: blocked!.reviewed }, { context: s.ctx }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await order(["Name", "Conclusions", "Clients"]);
    const [move] = (await shown())[0]!.changes;
    expect(move).toMatchObject({ key: "move", ticked: true });
    expect(move!.stale).toBeUndefined();
    await call(router.plugins.applyTableChange, { id: s.pluginId, tableId: matters!.id, key: "move", reviewed: move!.reviewed }, { context: s.ctx });
    const now = await s.ctx.db.select().from(schema.fields).where(eq(schema.fields.tableId, matters!.id)).orderBy(schema.fields.position);
    expect(now.map((f) => f.name)).toEqual(["Name", "Clients", "Conclusions"]);
    expect(await shown()).toEqual([]);
  } finally {
    s.remove();
  }
});

test("an update whose table file isn't read moves no trigger, agent or field to the owner's own table of that name", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    const { id } = await call(router.tables.create, { name: "Invoices" }, { context: ctx });
    await call(router.tables.setPrimitive, { id, primitive: true }, { context: ctx });
    const matters = JSON.parse(files[MATTERS]!) as { fields: object[] };
    publish({
      "com.dispand/primitives/invoices.json": NEW_TABLE.replace('"number"', '"money"'),
      [CHANGED]: edited(files[CHANGED]!, '"table": "Matters"', '"table": "Invoices"'),
      [UPKEEP]: edited(files[UPKEEP]!, "tables: [Matters]", "tables: [Matters, Invoices]"),
      [MATTERS]: JSON.stringify({ ...matters, fields: [...matters.fields, { name: "Invoice", type: "reference", references: "Invoices" }] }),
    });
    const shown = await preview();
    expect(shown.changes).toEqual([]);
    expect(shown.tables.flatMap((t) => t.changes)).toMatchObject([{ key: "add:Invoice", ticked: false, waiting: "Invoices" }]);
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });
    expect((await agent("Matter upkeep")).dataTables).not.toContain(id);
  } finally {
    remove();
  }
});

const STAGES = [
  { id: "won", label: "Won" },
  { id: "lost", label: "Lost" },
];

test("a text field a new version makes a single select takes the plugin's choices, and its cells keep their values under them", async () => {
  const { ctx, pluginId, files, preview, publish, remove } = await setUp();
  try {
    const [clients] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Clients"));
    const fieldNow = async (name: string) =>
      (await ctx.db.select().from(schema.fields).where(eq(schema.fields.pluginField, name))).find((f) => f.pluginField === name)!;
    const row = async (values: Record<string, unknown>) =>
      (await call(router.rows.create, { tableId: clients!.id, values } as never, { context: ctx })) as { id: string; values: Record<string, unknown> };
    const [email, conclusions] = [await fieldNow("Email"), await fieldNow("Conclusions")];
    const won = await row({ [email.id]: "won" });
    const other = await row({ [email.id]: "Paused" });
    const select = (file: string, name: string) => {
      const definition = JSON.parse(file) as { fields: { name: string }[] };
      return JSON.stringify({
        ...definition,
        fields: definition.fields.map((f) => (f.name === name ? { name, type: "single-select", choices: STAGES } : f)),
      });
    };
    publish({ [CLIENTS]: select(files[CLIENTS]!, "Email"), [MATTERS]: select(files[MATTERS]!, "Conclusions") });
    const shown = await preview();
    const tables = Object.fromEntries(shown.tables.map((t) => [t.tableId, t.changes.map((c) => c.key)]));
    expect(Object.values(tables).sort()).toEqual([["retype:Conclusions"], ["retype:Email"]]);
    expect((await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed, tables }, { context: ctx })).failed).toBeUndefined();
    // An empty table gets them too: its agents have values to write.
    expect((await fieldNow("Conclusions")).choices).toEqual(STAGES);
    expect(conclusions.id).toBe((await fieldNow("Conclusions")).id);
    // A value that is none of the plugin's stays, as a choice of its own.
    const after = await fieldNow("Email");
    expect(after.choices).toEqual([...STAGES, { id: expect.any(String), label: "Paused" }]);
    const values = Object.fromEntries((await ctx.db.select().from(schema.rows)).map((r) => [r.id, r.values[email.id]]));
    expect(values).toEqual({ [won.id]: "won", [other.id]: after.choices[2]!.id });
    await row({ [email.id]: "lost" });
  } finally {
    remove();
  }
});

test("a trigger naming a field its owner renamed follows the plugin, on the field made from that name", async () => {
  const { ctx, pluginId, files, preview, publish, remove } = await setUp();
  try {
    const [conclusions] = await ctx.db.select().from(schema.fields).where(eq(schema.fields.pluginField, "Conclusions"));
    await call(router.fields.update, { id: conclusions!.id, name: "Outcome" }, { context: ctx });
    // A field of the owner's own that took the name since isn't the plugin's.
    await call(router.fields.create, { tableId: conclusions!.tableId, name: "Conclusions", type: "text" }, { context: ctx });
    publish({ [CHANGED]: edited(files[CHANGED]!, '"operations": ["updated"]', '"operations": ["updated"], "fields": ["Conclusions"]') });
    const shown = await preview();
    expect(shown.changes).toMatchObject([{ kind: "trigger", field: "config", after: { fields: [conclusions!.id] } }]);
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });
    const [trigger] = await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.pluginComponent, "Matter changed"));
    expect(trigger!.config).toMatchObject({ fields: [conclusions!.id] });
  } finally {
    remove();
  }
});

test("Set up makes a trigger naming a field its owner renamed, on the field made from that name", async () => {
  const { ctx, pluginId, files, preview, publish, remove } = await setUp();
  try {
    const [conclusions] = await ctx.db.select().from(schema.fields).where(eq(schema.fields.pluginField, "Conclusions"));
    await call(router.fields.update, { id: conclusions!.id, name: "Outcome" }, { context: ctx });
    await call(router.fields.create, { tableId: conclusions!.tableId, name: "Conclusions", type: "text" }, { context: ctx });
    publish({
      "com.dispand/triggers/concluded.json": edited(
        edited(files[CHANGED]!, '"name": "Matter changed"', '"name": "Matter concluded"'),
        '"operations": ["updated"]',
        '"operations": ["updated"], "fields": ["Conclusions"]',
      ),
    });
    await call(router.plugins.update, { id: pluginId, reviewed: (await preview()).reviewed }, { context: ctx });
    const shown = await call(router.plugins.setupPreview, { id: pluginId, pick: { triggers: ["Matter concluded"] } }, { context: ctx });
    expect(shown.waiting).toEqual([]);
    expect(shown.items).toMatchObject([{ tool: "triggers_create", input: { config: { fields: [conclusions!.id] } } }]);
  } finally {
    remove();
  }
});

/** A plugin installed with its two skills: `a`, and `b`, which has a script too. */
async function twoSkills() {
  const ctx = { ...(await ownerContext()), gitFileUrls: true };
  const plugin = fixtureRepo({
    ".claude-plugin/plugin.json": JSON.stringify({ name: "pair" }),
    "skills/a/SKILL.md": skillMd("a"),
    "skills/b/SKILL.md": skillMd("b"),
    "skills/b/run.py": "print(1)\n",
  });
  const repo = fixtureRepo({
    ".claude-plugin/marketplace.json": JSON.stringify({ name: "m", plugins: [{ name: "pair", source: { source: "url", url: plugin.url } }] }),
  });
  onTestFinished(() => (plugin.remove(), repo.remove()));
  const market = await call(router.marketplaces.add, { url: repo.url }, { context: ctx });
  const { pluginId } = await installReviewed(ctx, { marketplaceId: market.id, entryName: "pair", skills: ["a", "b"] });
  const [pkg] = await ctx.db.select().from(schema.skillPackages).where(eq(schema.skillPackages.pluginId, pluginId));
  const packageId = pkg!.id;
  const view = async () => {
    const { files, removed } = await call(router.skills.get, { packageId }, { context: ctx });
    return { files: files.map((f) => f.path), removed };
  };
  return {
    ctx,
    pluginId,
    packageId,
    plugin,
    view,
    preview: () => call(router.plugins.updatePreview, { id: pluginId }, { context: ctx }),
    write: (path: string, text: string) => call(router.skills.setFile, { packageId, path, base64: Buffer.from(text).toString("base64") }, { context: ctx }),
    remove: (path: string) => call(router.skills.removeFile, { packageId, path }, { context: ctx }),
    reset: (path: string) => call(router.plugins.resetOverride, { kind: "skill", id: packageId, field: `file:${path}` }, { context: ctx }),
  };
}

test("a skill its owner removed from the package stays removed through updates, with no conflict, and Reset still brings it back", async () => {
  const s = await twoSkills();
  await s.remove("b/run.py");
  await s.remove("b/SKILL.md");
  s.plugin.commit({ "skills/a/SKILL.md": skillMd("a", "Does a, better.") });
  const first = await s.preview();
  expect(first.conflicts).toEqual([]);
  await call(router.plugins.update, { id: s.pluginId, reviewed: first.reviewed }, { context: s.ctx });
  expect(await s.view()).toEqual({ files: ["a/SKILL.md"], removed: ["b/SKILL.md", "b/run.py"] });

  // The plugin works on that skill: a file it changes or adds there comes back only with the skill.
  s.plugin.commit({ "skills/b/run.py": "print(2)\n", "skills/b/more.md": "More.\n" });
  const second = await s.preview();
  // Reset would bring these texts back: the screen shows them, with nothing to decide and no agent they reach.
  const removed = { kind: "skill", class: "wording", reaches: [], removed: true };
  expect(second).toMatchObject({
    conflicts: [],
    changes: [
      { ...removed, field: "file:b/more.md", before: null, after: "More.\n" },
      { ...removed, field: "file:b/run.py", before: "print(1)\n", after: "print(2)\n" },
    ],
  });
  await expect(call(router.plugins.update, { id: s.pluginId }, { context: s.ctx })).rejects.toMatchObject({ code: "CONFLICT" });
  await call(router.plugins.update, { id: s.pluginId, reviewed: second.reviewed }, { context: s.ctx });
  expect(await s.view()).toEqual({ files: ["a/SKILL.md"], removed: ["b/SKILL.md", "b/more.md", "b/run.py"] });
  await s.reset("b/SKILL.md");
  await s.reset("b/run.py");
  expect((await s.view()).files).toEqual(["a/SKILL.md", "b/SKILL.md", "b/run.py"]);
  await s.remove("b/run.py");
  await s.remove("b/SKILL.md");

  // The plugin drops it as well: both agree, nothing to ask.
  s.plugin.commit({}, ["skills/b/SKILL.md", "skills/b/run.py", "skills/b/more.md"]);
  expect(await s.preview()).toMatchObject({ conflicts: [], changes: [] });
  await updatePlugin(s.ctx, s.pluginId);
  expect(await s.view()).toEqual({ files: ["a/SKILL.md"], removed: [] });
});

test.each([
  ["added", "b/notes.md"],
  ["edited", "b/run.py"],
])("a skill a new version drops where its owner %s a file is asked about once: kept whole, or gone with that file", async (_how, path) => {
  const s = await twoSkills();
  await s.write(path, "Mine.\n");
  const before = (await s.view()).files;
  s.plugin.commit({ "skills/a/SKILL.md": skillMd("a", "Does a, better.") }, ["skills/b/SKILL.md", "skills/b/run.py"]);
  const shown = await s.preview();
  const key = `skill:${s.packageId}:folder:b`;
  expect(shown.conflicts).toMatchObject([{ key, kind: "skill", field: "folder:b", old: ["b/SKILL.md", "b/run.py"], mine: [path], next: null }]);
  // The question is the skill's as a whole: none of its files is listed beside it.
  expect(shown.changes.map((c) => c.field)).toEqual(["file:a/SKILL.md"]);
  // Stem decides on a file's text, not on a whole skill.
  await expect(call(router.plugins.update, { id: s.pluginId, reviewed: shown.reviewed, stem: [key] }, { context: s.ctx })).rejects.toMatchObject({
    data: { key: "plugins.update.stemScope" },
  });

  // Keep mine, the default: the whole skill stays, the owner's own from now on, and isn't asked about again.
  await call(router.plugins.update, { id: s.pluginId, reviewed: shown.reviewed }, { context: s.ctx });
  expect(await s.view()).toEqual({ files: before, removed: [] });
  s.plugin.commit({ "skills/a/SKILL.md": skillMd("a", "Does a, best.") });
  expect((await s.preview()).conflicts).toEqual([]);
  await updatePlugin(s.ctx, s.pluginId);
  expect((await s.view()).files).toEqual(before);
});

test("a dropped skill's owner may take the plugin's side: it goes, with the files they put in it", async () => {
  const s = await twoSkills();
  await s.write("b/notes.md", "Mine.\n");
  s.plugin.commit({}, ["skills/b/SKILL.md", "skills/b/run.py"]);
  await updatePlugin(s.ctx, s.pluginId, [`skill:${s.packageId}:folder:b`]);
  expect(await s.view()).toEqual({ files: ["a/SKILL.md"], removed: [] });
});

test("an agent that still names a table the new version drops gets its other tables, and keeps no trace of the one that went", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    // Its trigger on the table goes with it: one that stayed on would hold the table back.
    publish({ [DRAFTING]: edited(files[DRAFTING]!, "tables: [Matters, Research]", "tables: [Matters, Research, Clients]") }, [
      RESEARCH_TABLE,
      "com.dispand/triggers/research-recorded.json",
    ]);
    const shown = await preview();
    const choices = Object.fromEntries(shown.removals.map((r) => [r.key, "delete" as const]));
    const result = await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed, choices }, { context: ctx });
    expect(result.failed).toBeUndefined();
    const ids = Object.fromEntries((await ctx.db.select().from(schema.tables)).map((t) => [t.name, t.id]));
    expect(Object.keys(ids).sort()).toEqual(["Clients", "Matters"]);
    const both = [ids.Clients, ids.Matters].sort();
    for (const name of ["Drafting", "Intake and research"]) {
      const { dataTables } = await agent(name);
      expect([...dataTables].sort()).toEqual(both);
    }
  } finally {
    remove();
  }
});

test("a new table file that isn't read takes no table of the owner's away from an agent working on it", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    const { id } = await call(router.tables.create, { name: "Contacts" }, { context: ctx });
    const upkeep = edited(files[UPKEEP]!, "tables: [Matters]", "tables: [Matters, Contacts]");
    publish({ [UPKEEP]: upkeep });
    await updatePlugin(ctx, pluginId);
    expect((await agent("Matter upkeep")).dataTables).toContain(id);

    publish({ "com.dispand/primitives/invoices.json": "{ not JSON", [UPKEEP]: `${upkeep}\nBe brief.\n` });
    const shown = await preview();
    expect(shown.changes.map((c) => [c.name, c.field, c.class])).toEqual([["Matter upkeep", "systemPrompt", "wording"]]);
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });
    expect(await agent("Matter upkeep")).toMatchObject({ dataTables: expect.arrayContaining([id]), systemPrompt: expect.stringContaining("Be brief.") });

    // The file fixed: nothing to give back.
    publish({ "com.dispand/primitives/invoices.json": NEW_TABLE });
    expect((await preview()).changes).toEqual([]);
  } finally {
    remove();
  }
});

test("a table a new version adds is never the owner's own of that name: what names it joins at the update after its setup", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    const { id: own } = await call(router.tables.create, { name: "Invoices" }, { context: ctx });
    await call(router.tables.setPrimitive, { id: own, primitive: true }, { context: ctx });
    const matters = JSON.parse(files[MATTERS]!) as { fields: object[] };
    const changed = JSON.parse(files[CHANGED]!) as { config: object; doneWhen: object };
    publish({
      "com.dispand/primitives/invoices.json": NEW_TABLE,
      // Its condition and its check were on a field of Matters, which Invoices lacks.
      [CHANGED]: JSON.stringify({
        ...changed,
        config: { ...changed.config, table: "Invoices", conditions: undefined },
        doneWhen: { ...changed.doneWhen, rowMeets: [{ fieldId: "Amount", op: "not-empty" }] },
      }),
      [UPKEEP]: edited(files[UPKEEP]!, "tables: [Matters]", "tables: [Matters, Invoices]"),
      [MATTERS]: JSON.stringify({ ...matters, fields: [...matters.fields, { name: "Invoice", type: "reference", references: "Invoices" }] }),
    });
    const shown = await preview();
    expect(shown.changes).toEqual([]);
    expect(shown.tables.flatMap((t) => t.changes)).toMatchObject([{ key: "add:Invoice", ticked: false, waiting: "Invoices" }]);
    expect(shown.later).toEqual(["Matter upkeep", "Matter changed"].map((element) => say("plugins.update.laterAdded", { element, name: "Invoices" })));
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });

    const pick = { primitives: ["Invoices"] };
    const { reviewed } = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: ctx });
    await call(router.plugins.setUp, { id: pluginId, pick, reviewed }, { context: ctx });
    const [made] = await ctx.db.select().from(schema.tables).where(eq(schema.tables.pluginComponent, "Invoices"));
    // The agent's tables are its owner's grants: the template asked for Invoices before, and asks for the same now. Its owner gives it.
    await ctx.db.insert(schema.agentTables).values({ agentId: (await agent("Matter upkeep")).id, tableId: made!.id });
    expect((await preview()).changes.map((c) => [c.name, c.field, c.class])).toEqual([
      ["Matter changed", "config", "widening"],
      ["Matter changed", "doneWhen", "widening"],
    ]);
    expect((await updatePlugin(ctx, pluginId)).failed).toBeUndefined();
    const [trigger] = await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.pluginComponent, "Matter changed"));
    expect(trigger!.config).toMatchObject({ tableId: made!.id });
  } finally {
    remove();
  }
});

test("an agent working on the owner's table keeps it when a new version adds a table of that name, until that one is set up", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    const { id: own } = await call(router.tables.create, { name: "Invoices" }, { context: ctx });
    publish({ [UPKEEP]: edited(files[UPKEEP]!, "tables: [Matters]", "tables: [Matters, Invoices]") });
    await updatePlugin(ctx, pluginId);
    publish({ "com.dispand/primitives/invoices.json": NEW_TABLE });
    expect((await preview()).changes).toEqual([]);
    await updatePlugin(ctx, pluginId);
    expect((await agent("Matter upkeep")).dataTables).toContain(own);
  } finally {
    remove();
  }
});

test("a broken table file is noticed however many notes a package causes: what names its table still waits", async () => {
  const { ctx, pluginId, files, agent, preview, publish, remove } = await setUp();
  try {
    const { id } = await call(router.tables.create, { name: "Invoices" }, { context: ctx });
    // More notes than the list keeps, all before the table file's.
    const padding = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`com.dispand/primitives/a-${String(i).padStart(3, "0")}.txt`, "x"]));
    publish({
      ...padding,
      "com.dispand/primitives/invoices.json": NEW_TABLE.replace('"number"', '"money"'),
      [UPKEEP]: edited(files[UPKEEP]!, "tables: [Matters]", "tables: [Matters, Invoices]"),
    });
    const shown = await preview();
    expect(shown.changes).toEqual([]);
    await call(router.plugins.update, { id: pluginId, reviewed: shown.reviewed }, { context: ctx });
    expect((await agent("Matter upkeep")).dataTables).not.toContain(id);
  } finally {
    remove();
  }
});
