import { call, ORPCError } from "@orpc/server";
import { eq } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { expect, onTestFinished, test } from "vitest";
import * as schema from "../db/schema.ts";
import { forced } from "../db/test-support.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { rendered, say } from "../messages/index.ts";
import { buildPage } from "../pages/build.ts";
import type { Powers } from "../pages/powers.ts";
import { addVersion } from "../pages/versions.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, recordingDb } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { checkChoices, inUse, REFERENCES, type Element } from "./closure.ts";
import { lockElements } from "./uninstall-procedures.ts";
import { lawFirmMarket, installReviewed } from "./test-support.ts";

const ELEMENT_TABLES = ["agents", "tools", "skill_packages", "tables", "fields", "triggers"];

test("every foreign key to an element's table is one the uninstall knows what to do about", () => {
  // A reference added later must be classed here, or an uninstall could delete under it unseen.
  const found: Record<string, string> = {};
  for (const table of Object.values(schema)) {
    if (!(table instanceof PgTable)) continue;
    const config = getTableConfig(table);
    for (const fk of config.foreignKeys) {
      const to = getTableConfig(fk.reference().foreignTable).name;
      if (ELEMENT_TABLES.includes(to))
        found[
          `${config.name}.${fk
            .reference()
            .columns.map((c) => c.name)
            .join(",")}`
        ] = fk.onDelete ?? "no action";
    }
  }
  expect(Object.keys(found).sort()).toEqual(Object.keys(REFERENCES).sort());
  // What a deletion would take with it is the element's own part, its history, or what an uninstall asks about first: content, or a reference something that stays needs.
  for (const [key, onDelete] of Object.entries(found))
    if (onDelete === "cascade") expect(["part", "history", "content", "needs"], key).toContain(REFERENCES[key]);
  // Content is never cascaded away unasked: each such reference makes an uninstall ask.
  expect(
    Object.entries(REFERENCES)
      .filter(([, kind]) => kind === "content")
      .map(([key]) => key)
      .sort(),
  ).toEqual(["attachments.table_id", "memories.agent_id", "memories.table_id", "rows.table_id"]);
});

const AGENTS = ["Intake and research", "Drafting", "Matter upkeep"];

/** The law-firm plugin installed and all set up on a cloud harness, with its case-law server as a tool. */
async function setUp() {
  const ctx = { ...(await ownerContext()), gitFileUrls: true };
  const server = await startFakeMcp([{ name: "lookup", description: "Finds case law", inputSchema: { type: "object" }, call: () => ({ content: [] }) }]);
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
  const { outcomes } = await call(router.plugins.setUp, { id: pluginId, pick, reviewed }, { context: ctx });
  expect(outcomes.filter((o) => o.outcome !== "made")).toEqual([]);
  // Every agent is asked about (the first test): what else makes one asked about is what these tests look at.
  const elements = async () =>
    (await inUse(ctx.db, ctx.workspaceId, pluginId, true)).map((e) => ({ ...e, reasons: e.reasons.filter((r) => r.key !== "plugins.reason.agent") }));
  const named = async (name: string) => (await elements()).find((e) => e.name === name)!;
  // An agent the test doesn't choose for goes.
  const uninstall = async (choices: Record<string, "keep" | "delete"> = {}) => {
    const preview = await call(router.plugins.uninstallPreview, { id: pluginId }, { context: ctx });
    const agents = (await elements()).filter((e) => e.kind === "agent" && !(e.key in choices)).map((e) => [e.key, "delete"] as const);
    return call(
      router.plugins.uninstall,
      { id: pluginId, reviewed: preview.reviewed, choices: { ...Object.fromEntries(agents), ...choices } },
      { context: ctx },
    );
  };
  return {
    ctx,
    pluginId,
    harness,
    elements,
    named,
    uninstall,
    remove: () => {
      fx.remove();
      void server.close();
    },
  };
}

test("nothing of the plugin's but its agents is asked about when its owner changed nothing and nothing of theirs uses it, and it all goes", async () => {
  const { ctx, pluginId, elements, uninstall, remove } = await setUp();
  try {
    const all = await elements();
    expect(all.map((e) => e.kind).sort()).toEqual(["agent", "agent", "agent", "skill", "table", "table", "table", "tool"]);
    expect(all.filter((e) => e.reasons.length)).toEqual([]);
    // An agent is its owner's as much as the plugin's: each is asked about, whatever became of it.
    const asked = (await inUse(ctx.db, ctx.workspaceId, pluginId, true)).filter((e) => e.reasons.length);
    expect(asked.map((e) => [e.kind, e.reasons])).toEqual(all.filter((e) => e.kind === "agent").map(() => ["agent", [say("plugins.reason.agent")]]));
    await uninstall();
    expect(await ctx.db.select({ id: schema.plugins.id }).from(schema.plugins).where(eq(schema.plugins.source, "marketplace"))).toEqual([]);
    for (const table of [schema.agents, schema.tables, schema.triggers, schema.skillPackages] as const) {
      const left = await ctx.db.select().from(table);
      expect(left.filter((row) => !("builtIn" in row && row.builtIn)).map((row) => row.name)).toEqual([]);
    }
    // The catalog's Gmail is the owner's own: it stays.
    expect((await ctx.db.select({ name: schema.tools.name, catalogId: schema.tools.catalogId }).from(schema.tools)).map((t) => t.catalogId)).toEqual(["gmail"]);
  } finally {
    remove();
  }
});

test("each kind of change the owner made is a reason to ask", async () => {
  const { ctx, named, remove } = await setUp();
  try {
    const drafting = await named("Drafting");
    const agent = await call(router.agents.get, { id: drafting.id }, { context: ctx });
    await call(
      router.agents.update,
      {
        id: agent.id,
        name: agent.name,
        harnessId: agent.harnessId,
        systemPrompt: agent.systemPrompt,
        extraInstructions: "Mine.",
        skillPackageIds: agent.skills.map((s) => s.packageId),
        toolIds: agent.tools.filter((t) => t.explicit).map((t) => t.toolId),
      },
      { context: ctx },
    );
    // Asked about as every agent is, and for nothing more: what it holds of the plugin's is the plugin's.
    expect((await named("Drafting")).reasons).toEqual([]);

    // A change of one of its triggers counts for the agent, which the trigger goes with.
    const [trigger] = await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.name, "Matter changed"));
    await call(router.triggers.update, { id: trigger!.id, instructions: "Mine." }, { context: ctx });
    expect((await named("Matter upkeep")).reasons).toEqual([say("plugins.reason.changedTrigger", { name: "Matter changed" })]);

    const skill = await named("law-firm");
    expect(skill.kind).toBe("skill");
    await call(
      router.skills.setFile,
      { packageId: skill.id, path: "legal-research/notes.md", base64: Buffer.from("Mine.").toString("base64") },
      { context: ctx },
    );
    expect((await named("law-firm")).reasons).toEqual([say("plugins.reason.changedFiles")]);

    const tool = await named("case-law");
    await call(router.tools.update, { id: tool.id, name: "Case law" }, { context: ctx });
    expect((await named("Case law")).reasons).toEqual([say("plugins.reason.changed")]);

    // A table: a field of the owner's, rows, or memory.
    const clients = await named("Clients");
    await call(router.fields.create, { tableId: clients.id, name: "Phone", type: "text" }, { context: ctx });
    expect((await named("Clients")).reasons).toEqual([say("plugins.reason.changedFields")]);
    // A rename of the table itself, or of its first field, is a change too.
    await call(router.tables.rename, { id: clients.id, name: "Customers" }, { context: ctx });
    expect((await named("Customers")).reasons).toEqual([say("plugins.reason.renamed"), say("plugins.reason.changedFields")]);
    const research = await named("Research");
    await ctx.db.insert(schema.memories).values({
      id: "mem_1",
      ownerId: ctx.ownerId,
      workspaceId: ctx.workspaceId,
      scope: "table",
      tableId: research.id,
      path: "notes.md",
      name: "Notes",
      description: "",
      type: "reference",
      body: "x",
      author: { kind: "user" },
      revision: 1,
    } as never);
    expect((await named("Research")).reasons).toEqual([say("plugins.reason.memory")]);
    const matters = await named("Matters");
    await call(router.rows.create, { tableId: matters.id, values: {} }, { context: ctx });
    expect((await named("Matters")).reasons[0]).toEqual(say("plugins.reason.rows", { count: 1 }));
  } finally {
    remove();
  }
});

test("what a kept agent needs is known from the start, a set that drops it unasked is refused, and force delete is allowed when stated", async () => {
  const { ctx, harness, named, uninstall, remove } = await setUp();
  try {
    // The owner's own agent consults Drafting, which consults Intake and research, which uses the skill, the case-law tool and the tables.
    const drafting = await named("Drafting");
    await call(
      router.agents.create,
      { name: "Mine", harnessId: harness.id, systemPrompt: "", skillPackageIds: [], toolIds: [], consults: [{ agentId: drafting.id }] },
      { context: ctx },
    );
    expect((await named("Drafting")).reasons).toEqual([say("plugins.reason.consulted", { agent: "Mine" })]);
    const intake = await named("Intake and research");
    expect((await named("Drafting")).needs).toContain(intake.key);
    const [skill, tool, clients] = [await named("law-firm"), await named("case-law"), await named("Clients")];
    expect(intake.needs).toEqual(expect.arrayContaining([skill.key, tool.key, clients.key]));
    expect(intake.reasons).toEqual([]);

    // Keeping Drafting without saying what becomes of what it needs is refused; nothing is removed.
    await expect(uninstall({ [drafting.key]: "keep" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await ctx.db.select({ id: schema.plugins.id }).from(schema.plugins).where(eq(schema.plugins.source, "marketplace"))).toHaveLength(1);

    // Kept with its consulted agent and what that one needs, the tool force deleted: said, so allowed.
    const all = await inUse(ctx.db, ctx.ownerId, (await ctx.db.select().from(schema.plugins).where(eq(schema.plugins.source, "marketplace")))[0]!.id, true);
    const closure = new Set<string>();
    const walk = (key: string) => {
      for (const n of all.find((e) => e.key === key)!.needs)
        if (!closure.has(n)) {
          closure.add(n);
          walk(n);
        }
    };
    walk(drafting.key);
    const choices: Record<string, "keep" | "delete"> = { [drafting.key]: "keep" };
    for (const key of closure) choices[key] = key === tool.key ? "delete" : "keep";
    await uninstall(choices);

    const kept = await call(router.agents.get, { id: intake.id }, { context: ctx });
    expect(kept).toMatchObject({ plugin: null, template: null });
    expect(kept.tools.map((t) => t.name)).not.toContain("case-law");
    expect(kept.skills.map((s) => s.packageId)).toEqual([skill.id]);
    expect(await ctx.db.select().from(schema.tools).where(eq(schema.tools.id, tool.id))).toEqual([]);
    expect((await ctx.db.select().from(schema.tables).where(eq(schema.tables.id, clients.id)))[0]).toMatchObject({ pluginId: null, definition: null });
    // Matter upkeep was nobody's need: gone, with its trigger.
    expect((await ctx.db.select({ name: schema.agents.name }).from(schema.agents)).map((a) => a.name)).not.toContain("Matter upkeep");
    expect((await ctx.db.select({ name: schema.triggers.name }).from(schema.triggers)).map((t) => t.name)).toEqual(["Research recorded"]);
  } finally {
    remove();
  }
});

test("an uninstall applies only what was shown: a stale review is refused and nothing is removed", async () => {
  const { ctx, pluginId, named, remove } = await setUp();
  try {
    const preview = await call(router.plugins.uninstallPreview, { id: pluginId }, { context: ctx });
    const matters = await named("Matters");
    await call(router.rows.create, { tableId: matters.id, values: {} }, { context: ctx });
    await expect(call(router.plugins.uninstall, { id: pluginId, reviewed: preview.reviewed, choices: {} }, { context: ctx })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await ctx.db.select().from(schema.tables).where(eq(schema.tables.id, matters.id))).toHaveLength(1);
  } finally {
    remove();
  }
});

test("deleting a plugin's table with it keeps the files a conversation carries", async () => {
  const { ctx, named, uninstall, remove } = await setUp();
  try {
    const { db, ownerId, workspaceId } = ctx;
    const matters = await named("Matters");
    const receipt = await call(router.files.hold, { file: new File(["x"], "receipt.txt") }, { context: ctx });
    await db.insert(schema.runs).values({ id: "chat", workspaceId, ownerId, version: 0, status: "succeeded", source: "agent" });
    await db.insert(schema.stepRuns).values({ id: "step", runId: "chat", nodeId: "chat", status: "succeeded" });
    await db
      .insert(schema.messages)
      .values({ id: "m", ownerId, runId: "chat", stepRunId: "step", role: "user", text: "", files: [{ id: receipt.id, name: receipt.name }] });
    await db.update(schema.attachments).set({ jobId: "chat", tableId: matters.id }).where(eq(schema.attachments.id, receipt.id));
    await uninstall();
    expect(await db.select().from(schema.tables).where(eq(schema.tables.id, matters.id))).toEqual([]);
    expect(await db.select({ id: schema.attachments.id, tableId: schema.attachments.tableId }).from(schema.attachments)).toEqual([
      { id: receipt.id, tableId: null },
    ]);
  } finally {
    remove();
  }
});

test("a built page that reads a plugin's table or presses its agent's button is a reason to ask, its latest version only", async () => {
  const { ctx, pluginId, named, uninstall, remove } = await setUp();
  try {
    const [upkeep, matters, clients] = [await named("Matter upkeep"), await named("Matters"), await named("Clients")];
    const [trigger] = await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.name, "Matter changed"));
    const build = (powers: Powers) =>
      ctx.db.transaction((tx) =>
        buildPage(tx, { workspaceId: ctx.workspaceId, title: "Desk", code: "<p>Desk</p>", powers, agentId: upkeep.id, approvedBy: ctx.ownerId }),
      );
    const page = await build({ read: [matters.id], startAgents: [trigger!.id] });
    expect((await named("Matter upkeep")).reasons).toEqual([say("plugins.reason.pageTrigger", { name: "Matter changed" })]);
    expect((await named("Matters")).reasons).toEqual([say("plugins.reason.pageUses")]);
    expect((await named("Clients")).reasons).toEqual([]);
    // Called a page, as the web app calls it: said of the agent, of the table, and of the trigger when an update drops it alone.
    const [dropped] = await inUse(ctx.db, ctx.workspaceId, pluginId, true, { leaving: new Set([`trigger:${trigger!.id}`]) });
    const reasons = [...(await named("Matter upkeep")).reasons, ...(await named("Matters")).reasons, ...dropped!.reasons];
    const said = (language: "en" | "fr") => reasons.map((r) => rendered(language, r.key, r.values));
    expect(said("en")).toEqual(["A page starts its trigger “Matter changed”.", "A page uses it.", "A page starts it."]);
    expect(said("fr")).toEqual(["Une page lance son déclencheur « Matter changed ».", "Une page l’utilise.", "Une page le lance."]);
    await expect(uninstall()).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Its next version uses neither.
    await ctx.db.transaction((tx) =>
      addVersion(tx, ctx.workspaceId, {
        pageId: page.id,
        version: 2,
        code: "<p>Desk</p>",
        powers: { addRows: [clients.id] },
        agentId: null,
        approvedBy: ctx.ownerId,
      }),
    );
    expect((await named("Matter upkeep")).reasons).toEqual([]);
    expect((await named("Matters")).reasons).toEqual([]);
    expect((await named("Clients")).reasons).toEqual([say("plugins.reason.pageUses")]);

    await build({ read: "all" });
    expect((await named("Matters")).reasons).toEqual([say("plugins.reason.pageUses")]);
  } finally {
    remove();
  }
});

test("a table a trigger that stays on watches can only be kept, one turned off holds nothing back, and a kept agent's trigger counts too", async () => {
  const { ctx, harness, named, uninstall, remove } = await setUp();
  try {
    const [clients, matters, upkeep] = [await named("Clients"), await named("Matters"), await named("Matter upkeep")];
    const mine = await call(router.agents.create, { name: "Mine", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context: ctx });
    const trigger = await call(
      router.triggers.create,
      { agentId: mine.id, name: "New client", instructions: "Welcome them.", config: { kind: "primitive", tableId: clients.id, operations: ["created"] } },
      { context: ctx },
    );
    const refusal = say("data.table.watched", { count: 1, table: "Clients", triggers: "New client (Mine)" });
    expect(await named("Clients")).toMatchObject({ reasons: [refusal], keepOnly: refusal });
    await expect(uninstall({ [clients.key]: "delete" })).rejects.toMatchObject({
      message: "“Clients” is watched by the trigger New client (Mine). Change what it watches or turn it off first.",
    });
    await call(router.triggers.update, { id: trigger.id, enabled: false }, { context: ctx });
    expect(await named("Clients")).toMatchObject({ reasons: [say("plugins.reason.triggerWatches", { trigger: "New client" })], keepOnly: null });
    // The plugin's own agent, kept with its trigger on, needs the table that trigger watches.
    const choices = { [clients.key]: "delete", [upkeep.key]: "keep" } as const;
    await expect(uninstall({ ...choices, [matters.key]: "delete" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "“Matters” is watched by the trigger Matter changed (Matter upkeep). Change what it watches or turn it off first.",
    });
    expect(await ctx.db.select().from(schema.tables).where(eq(schema.tables.id, clients.id))).toHaveLength(1);
    const [changed] = await ctx.db.select().from(schema.triggers).where(eq(schema.triggers.name, "Matter changed"));
    await call(router.triggers.update, { id: changed!.id, enabled: false }, { context: ctx });
    await uninstall({ ...choices, [matters.key]: "delete" });
    expect(await ctx.db.select().from(schema.tables)).toEqual([]);
  } finally {
    remove();
  }
});

test("choices are checked as a whole", () => {
  const element = (key: string, more: Partial<Element> = {}): Element => ({
    key,
    kind: "agent",
    id: key,
    name: key.split(":")[1]!,
    reasons: [],
    needs: [],
    keepOnly: null,
    ...more,
  });
  const elements = [
    element("agent:a", { reasons: [say("plugins.reason.changed")], needs: ["tool:t"] }),
    element("tool:t", { kind: "tool" }),
    element("agent:w", { reasons: [say("plugins.reason.workflowAgent")], keepOnly: say("plugins.reason.workflowAgent") }),
  ];
  const refused = (choices: Record<string, "keep" | "delete">) => {
    try {
      checkChoices(elements, choices);
      return null;
    } catch (err) {
      return err instanceof ORPCError ? err.message : expect.unreachable();
    }
  };
  expect(refused({})).toBe("Choose what becomes of a.");
  expect(refused({ "agent:a": "keep", "agent:w": "keep" })).toBe("Choose what becomes of t, which a needs.");
  expect(refused({ "agent:a": "keep", "tool:t": "delete", "agent:w": "delete" })).toBe("A workflow uses this agent.");
  expect(refused({ "agent:a": "delete", "agent:w": "keep", "nope:x": "keep" })).toBe("This is not an element of the plugin.");
  expect(refused({ "agent:a": "delete", "agent:w": "keep" })).toBeNull();
  expect(refused({ "agent:a": "keep", "tool:t": "keep", "agent:w": "keep" })).toBeNull();
});

test("a table can't be deleted while a table that stays names its rows: the uninstall says which field, and removes nothing", async () => {
  const { ctx, pluginId, named, uninstall, remove } = await setUp();
  try {
    const clients = await named("Clients");
    const mine = await call(router.tables.create, { name: "Invoices" }, { context: ctx });
    await call(router.fields.create, { tableId: mine.id, name: "Client", type: "reference", referencesTableId: clients.id }, { context: ctx });
    expect(await named("Clients")).toMatchObject({
      reasons: [say("plugins.reason.fieldNames", { field: "Client", table: "Invoices" })],
      keepOnly: say("plugins.reason.fieldNamesFirst", { field: "Client", table: "Invoices" }),
    });
    // Matters names Clients' rows too: kept without Clients, it would name a table that is gone.
    const matters = await named("Matters");
    expect(matters.needs).toContain(clients.key);
    await call(
      router.fields.delete,
      { id: (await call(router.tables.get, { id: mine.id }, { context: ctx })).fields.find((f) => f.name === "Client")!.id },
      { context: ctx },
    );
    await expect(uninstall({ [matters.key]: "keep", [clients.key]: "delete" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Matters names the rows of Clients: keep both, or delete both.",
    });
    expect(await ctx.db.select({ id: schema.plugins.id }).from(schema.plugins).where(eq(schema.plugins.id, pluginId))).toHaveLength(1);
  } finally {
    remove();
  }
});

test(
  "a removal takes the consult lock, then locks every element of the plugin, agents before triggers and triggers before their skills and tools",
  { tags: ["pglite-only"] },
  async () => {
    const { ctx, pluginId, remove } = await setUp();
    try {
      const recording = await recordingDb(ctx.db);
      await recording.db.transaction((tx) => lockElements(tx, ctx.workspaceId, pluginId));
      expect(recording.statements[0]).toContain("pg_advisory_xact_lock");
      const locked = recording.statements.flatMap((q) => {
        const row = /^select .* from "(\w+)".* for (no key update|update)/s.exec(q);
        return row ? [`${row[1]} ${row[2]}`] : [];
      });
      // Its own agents only: the cascade takes a table it deletes out of other agents' lists (`agent_tables`).
      expect(locked).toEqual(["tables update", "agents update", "triggers update", "skill_packages update", "tools update"]);
      expect(recording.statements.find((q) => /^select .* from "tables"/s.test(q))).toContain('collate "C"');
      // The triggers of the agents it deletes in the same pass as its own: a person's trigger on one of them too.
      expect(recording.statements.find((q) => /^select .* from "triggers"/s.test(q))).toContain('"agent_id" in');
    } finally {
      remove();
    }
  },
);

// On PostgreSQL behind a pool only: PGlite's one connection never interleaves two transactions.
test.skipIf(!onPostgres)(
  "a removal never deadlocks with a tick firing a person's trigger on an agent it deletes: it locks that trigger with the plugin's",
  async () => {
    const { ctx, pluginId, elements, named, remove } = await setUp();
    try {
      const intake = await named("Intake and research");
      const clients = await named("Clients");
      const scheduler = new Scheduler(ctx.db, ctx.engine);
      const t = await captureTelemetry();
      onTestFinished(() => stopTelemetry());
      await call(
        router.triggers.create,
        { agentId: intake.id, name: "New client", instructions: "Welcome them.", config: { kind: "primitive", tableId: clients.id, operations: ["created"] } },
        { context: ctx },
      );
      await scheduler.claim();
      await call(router.rows.create, { tableId: clients.id, values: {} }, { context: ctx });
      const choices = Object.fromEntries((await elements()).filter((e) => e.kind === "agent" || e.reasons.length).map((e) => [e.key, "delete" as const]));
      const { reviewed } = await call(router.plugins.uninstallPreview, { id: pluginId }, { context: ctx });
      // The order that deadlocked: the removal, holding the agent, waits for the plugin's tool; the
      // tick, holding the person's trigger, waits for the agent; once the tool is let go, the removal
      // would wait for that trigger.
      const results = await forced(
        ctx.db,
        (tx) => tx.select({ id: schema.tools.id }).from(schema.tools).where(eq(schema.tools.pluginId, pluginId)).for("update"),
        () => call(router.plugins.uninstall, { id: pluginId, reviewed, choices }, { context: ctx }),
        () => scheduler.claim(),
      );
      expect(results).toEqual([null, null]);
      expect(await ctx.db.select({ id: schema.agents.id }).from(schema.agents).where(eq(schema.agents.id, intake.id))).toEqual([]);
      // Nor a deadlock's victim the tick logs and goes on from (a fire, a claim).
      expect(t.logs().filter((r) => r.attributes["db.response.status_code"] === "40P01")).toEqual([]);
    } finally {
      remove();
    }
  },
);
