import { PGlite } from "@electric-sql/pglite";
import { expect, test, vi } from "vitest";
import { plugins } from "../db/schema.ts";
import { consequencesOf, MAX_BYTES, MAX_ITEMS } from "../platform/proposals.ts";
import { ownerContext } from "../runners/test-support.ts";
import type { PluginDefinitions } from "./definitions.ts";
import { type DraftPreview, MAX_NOTE, MAX_NOTES, previewDraft } from "./setup-draft.ts";
import { setupItems } from "./setup.ts";
import { workflowEffects } from "../workflows/model.ts";
import { MAX_PAGES } from "../pages/procedures.ts";

const HARNESS = "harness_1";
const harnessOf = () => HARNESS;

/** A law firm's setup: tables with a parent, a catalog tool, a tool by URL, a consult listed before its agent, and each kind of trigger. */
const draft = {
  business: "Acme Law",
  tables: [
    { name: "Clients", primitive: true, fields: [{ name: "Email", type: "text" } as { name: string; type: string; references?: string }] },
    {
      name: "Matters",
      primitive: true,
      fields: [
        { name: "Client", type: "reference", references: "Clients" },
        {
          name: "Stage",
          type: "single-select",
          choices: [
            { id: "open", label: "Open" },
            { id: "closed", label: "Closed" },
          ],
        },
      ],
      parent: { field: "Client", required: true },
    },
  ],
  tools: [{ name: "Case law", url: "https://case-law.example/mcp", transport: "streamable-http" }],
  agents: [
    {
      name: "Intake",
      description: "Opens matters.",
      systemPrompt: "Open a matter for each new client.",
      tables: ["Clients", "Matters"],
      tools: ["catalog:gmail"],
      consults: [{ agent: "Research" }],
    },
    { name: "Research", systemPrompt: "Find case law.", tools: ["Case law"] },
  ],
  triggers: [
    { name: "New client", agent: "Intake", config: { kind: "primitive", table: "Clients", operations: ["created"] } },
    { name: "Stage change", agent: "Intake", config: { kind: "primitive", table: "Matters", operations: ["updated"], fields: ["Stage"] } },
    { name: "Weekly", agent: "Research", config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } },
    { name: "Mail", agent: "Intake", config: { kind: "poll", catalog: "gmail", action: "search_threads", idPath: "id" } },
  ],
};

const ok = (preview: DraftPreview) => {
  if ("problems" in preview) throw new Error(JSON.stringify(preview.problems));
  return preview;
};
const problemsOf = (input: unknown) => {
  const preview = previewDraft(input, harnessOf);
  return "problems" in preview ? preview.problems : [];
};
const withDraft = (change: (d: typeof draft) => void) => {
  const d = structuredClone(draft);
  change(d);
  return d;
};

test("a draft is checked and mapped with a database and a fetch that throw", () => {
  const refuse = () => {
    throw new Error("touched");
  };
  const spies = [
    vi.spyOn(globalThis, "fetch").mockImplementation(refuse),
    vi.spyOn(PGlite.prototype, "query").mockImplementation(refuse),
    vi.spyOn(PGlite.prototype, "exec").mockImplementation(refuse),
    vi.spyOn(PGlite.prototype, "transaction").mockImplementation(refuse),
  ];
  try {
    const preview = ok(previewDraft(draft, harnessOf));
    expect(preview.plugin).toBe("Acme Law");
    expect(preview.items.map((i) => i.tool)).toEqual([
      "tables_create",
      "tables_create",
      "fields_create",
      "fields_create",
      "fields_create",
      "tables_set_primitive",
      "tables_set_primitive",
      "tools_add",
      "tools_add_from_catalog",
      "agents_create",
      "agents_create",
      "triggers_create",
      "triggers_create",
      "triggers_create",
      "triggers_create",
    ]);
    // Research is made before Intake, which consults it; the tool by URL is added as Stem proposes one.
    expect(preview.items[7]!.input).toEqual({ name: "Case law", url: "https://case-law.example/mcp", transport: "streamable-http" });
    expect(preview.items[10]!.input).toMatchObject({ name: "Intake", consults: [{ agentId: { $item: 9 } }], toolIds: [{ $item: 8 }] });
    expect(problemsOf({ ...draft, business: "" })).not.toEqual([]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test("the mapping equals setupItems for the same definitions", async () => {
  const ctx = await ownerContext();
  // The same setup as a plugin defines it: catalog tools only, since a plugin's own servers are added as plugin servers.
  const catalogOnly = withDraft((d) => {
    d.tools = [];
    d.agents[1]!.tools = ["catalog:github"];
  });
  const definitions: PluginDefinitions = {
    primitives: catalogOnly.tables as PluginDefinitions["primitives"],
    agents: catalogOnly.agents.map((a) => ({ description: "", consults: [], skills: [], ...a })) as PluginDefinitions["agents"],
    triggers: catalogOnly.triggers.map((t) => ({ instructions: "", concurrency: "parallel", rateCap: 60, ...t })) as PluginDefinitions["triggers"],
  };
  await ctx.db.insert(plugins).values({
    id: "plugin_draft",
    ownerId: ctx.ownerId,
    workspaceId: ctx.workspaceId,
    name: "Acme Law",
    description: "",
    sha: "a".repeat(40),
    components: { skills: [], mcpServers: [], agents: [] },
    definitions,
  });
  const pick = {
    primitives: ["Clients", "Matters"],
    agents: catalogOnly.agents.map((a) => ({ name: a.name, harnessId: HARNESS })),
    triggers: catalogOnly.triggers.map((t) => t.name),
  };
  const { items, waiting } = await setupItems(ctx.db, ctx.workspaceId, "plugin_draft", pick);
  expect(waiting).toEqual([]);
  // `from` records the plugin's definitions and `toolPermissions` is the workspace's snapshot, both added by the live setup only.
  const live = items.map(({ tool, input }) => ({ tool, input }));
  expect(ok(previewDraft(catalogOnly, harnessOf)).items).toEqual(live);
});

test("the summary's classes are consequencesOf on the items", () => {
  const preview = ok(previewDraft(draft, harnessOf));
  const kinds = new Set(consequencesOf(preview.items).map((c) => c.kind));
  expect(new Set(preview.consequences)).toEqual(kinds);
  // Its triggers are made off: nothing starts running until a person turns them on.
  expect(preview.consequences).toEqual(expect.arrayContaining(["access", "information"]));
  expect(kinds.has("running")).toBe(false);
  expect(kinds.has("unclassified")).toBe(false);
});

test("each name, catalog id and URL that doesn't hold gives its problem", () => {
  expect(problemsOf(withDraft((d) => d.agents[0]!.tools.push("catalog:nope")))).toEqual([
    { path: "agents.0.tools.1", problem: "“catalog:nope” isn't an entry of Dispand's catalog: call tools_catalog for their ids" },
  ]);
  expect(problemsOf(withDraft((d) => d.agents[0]!.tools.push("catalog:fetch")))).toEqual([
    { path: "agents.0.tools.1", problem: "“catalog:fetch” runs on a person's machine: a setup can't add it" },
  ]);
  expect(problemsOf(withDraft((d) => (d.agents[0]!.tables = ["Clients", "Invoices"])))).toEqual([
    { path: "agents.0.tables.1", problem: "“Invoices” isn't one of the draft's tables" },
  ]);
  expect(problemsOf(withDraft((d) => (d.triggers[0]!.config = { kind: "primitive", table: "Invoices", operations: ["created"] })))).toEqual([
    { path: "triggers.0.config.table", problem: "“Invoices” isn't one of the draft's tables" },
  ]);
  expect(problemsOf(withDraft((d) => (d.tables[1]!.fields[0]!.references = "Invoices")))).toEqual(
    expect.arrayContaining([{ path: "tables.1.fields.0", problem: "“Invoices” isn't one of the draft's tables" }]),
  );
  expect(problemsOf(withDraft((d) => (d.agents[1]!.name = "intake")))).toEqual(
    expect.arrayContaining([{ path: "agents.1.name", problem: "Another of the draft's agents is called “intake”" }]),
  );
  expect(problemsOf(withDraft((d) => d.tables.push({ name: "clients", primitive: false, fields: [] })))).toEqual([
    { path: "tables.2.name", problem: "Another of the draft's tables is called “clients”" },
  ]);
  for (const url of ["not a url", "ftp://case-law.example/mcp", "https://user:secret@case-law.example/mcp"]) {
    const problems = problemsOf(withDraft((d) => (d.tools[0]!.url = url)));
    expect(new Set(problems.map((p) => p.path))).toEqual(new Set(["tools.0.url"]));
  }
  expect(problemsOf(withDraft((d) => d.tables[0]!.fields.push({ name: "Name", type: "text" } as never)))).toEqual([
    { path: "tables.0.fields.1", problem: "Every table starts with its Name field: leave it out" },
  ]);
  expect(problemsOf(withDraft((d) => d.tools.push({ name: "Unused", url: "https://unused.example/mcp", transport: "streamable-http" })))).toEqual([
    { path: "tools.1", problem: "No agent uses “Unused”" },
  ]);
  expect(problemsOf(withDraft((d) => (d.triggers[3]!.config = { kind: "poll", server: "Case law", action: "search", idPath: "id" } as never)))).toEqual([
    { path: "triggers.3.config.server", problem: "A tool the setup adds by URL lists its actions only once it is added: poll it afterwards" },
  ]);
  expect(problemsOf(withDraft((d) => (d.agents[1] = { ...d.agents[1]!, consults: [{ agent: "Intake" }] } as never)))).toEqual([
    { path: "agents", problem: "“Intake”, “Research” consult each other in a loop: one setup can't make every consult. Leave one out" },
  ]);
});

test("a draft is capped as a proposal is: 64 KiB as JSON, and its items 60 and 64 KiB", () => {
  // The prompt padded so that `measure` of the result is `bytes`: each "x" is one byte in both.
  const padded = (bytes: number, measure: (d: typeof draft) => number) => {
    const d = withDraft((d) => (d.agents[1]!.systemPrompt = ""));
    d.agents[1]!.systemPrompt = "x".repeat(bytes - measure(d));
    return d;
  };
  const itemBytes = (d: typeof draft) => Buffer.byteLength(JSON.stringify(ok(previewDraft(d, harnessOf)).items));
  expect(itemBytes(padded(MAX_BYTES, itemBytes))).toBe(MAX_BYTES);
  expect(problemsOf(padded(MAX_BYTES + 1, itemBytes))).toEqual([
    { path: "draft", problem: `Its items are ${MAX_BYTES + 1} bytes as JSON: a setup is at most ${MAX_BYTES}. Shorten it` },
  ]);
  const draftBytes = (d: typeof draft) => Buffer.byteLength(JSON.stringify(d));
  expect(problemsOf(padded(MAX_BYTES + 1, draftBytes))).toEqual([
    { path: "draft", problem: `It is ${MAX_BYTES + 1} bytes as JSON: a draft is at most ${MAX_BYTES}. Shorten it` },
  ]);

  // Each bare table is one item.
  const tables = (n: number) => ({ business: "Acme", tables: Array.from({ length: n }, (_, i) => ({ name: `T${i}`, primitive: false })) });
  expect(ok(previewDraft(tables(MAX_ITEMS), harnessOf)).items).toHaveLength(MAX_ITEMS);
  expect(problemsOf({ ...tables(MAX_ITEMS), tables: [...tables(MAX_ITEMS).tables.slice(1), { name: "P", primitive: true }] })).toEqual([
    { path: "draft", problem: `It makes ${MAX_ITEMS + 1} items: a setup makes at most ${MAX_ITEMS}. Split it` },
  ]);
  expect(problemsOf({ business: "Acme" })).toEqual([{ path: "draft", problem: "It makes nothing: draft at least one table, agent, trigger or workflow" }]);
});

test("names are matched as setupItems matches them: case aside, and a dot is no separator", () => {
  // Two agents naming one tool by URL in two cases share one item.
  const shared = ok(
    previewDraft(
      withDraft((d) => d.agents[0]!.tools.push("case LAW")),
      harnessOf,
    ),
  );
  expect(shared.items.filter((i) => i.tool === "tools_add")).toHaveLength(1);
  // A table "A.B" with field "C" and a table "A" with field "B.C": the trigger watches its own table's field.
  const dotted = ok(
    previewDraft(
      {
        business: "Acme",
        tables: [
          { name: "A.B", primitive: true, fields: [{ name: "C", type: "text" }] },
          { name: "A", primitive: true, fields: [{ name: "B.C", type: "text" }] },
        ],
        agents: [{ name: "Clerk", systemPrompt: "" }],
        triggers: [
          {
            name: "Changed",
            agent: "Clerk",
            config: { kind: "primitive", table: "A.B", operations: ["updated"], fields: ["C"], conditions: [{ fieldId: "c", op: "is", value: "x" }] },
            doneWhen: { wroteIn: "a.b", rowMeets: [{ fieldId: "C", op: "not-empty" }] },
          },
        ],
      },
      harnessOf,
    ),
  );
  expect(dotted.items.at(-1)!.input).toMatchObject({
    config: { tableId: { $item: 0 }, fields: [{ $item: 2 }], conditions: [{ fieldId: { $item: 2 }, op: "is", value: "x" }] },
    doneWhen: { wroteIn: { $item: 0 }, rowMeets: [{ fieldId: { $item: 2 }, op: "not-empty" }] },
  });
});

test("a trigger's condition on a field its table doesn't have is a problem", () => {
  const draft = withDraft((d) => {
    (d.triggers[1]!.config as { conditions?: unknown }).conditions = [
      { fieldId: "Stage", op: "not-empty" },
      { fieldId: "Phone", op: "not-empty" },
    ];
  });
  expect(problemsOf(draft)).toEqual([{ path: "triggers.1.config.conditions.1.fieldId", problem: "“Phone” isn't a field of “Matters”" }]);
});

test("a trigger watches, conditions on and checks the Name field its table is made with", () => {
  const d = withDraft((x) => {
    const named = { fieldId: "name", op: "not-empty" };
    x.triggers[1] = {
      ...x.triggers[1]!,
      config: { kind: "primitive", table: "Matters", operations: ["updated"], fields: ["Name", "Stage"], conditions: [named] },
      doneWhen: { rowMeets: [named] },
    } as never;
  });
  const { items } = ok(previewDraft(d, harnessOf));
  const at = (tool: string, name: string) => items.findIndex((i) => i.tool === tool && (i.input as { name?: string }).name === name);
  const name = { $item: at("tables_create", "Matters"), $field: "Name" };
  expect(items[at("triggers_create", "Stage change")]!.input).toMatchObject({
    config: { fields: [name, { $item: at("fields_create", "Stage") }], conditions: [{ fieldId: name }] },
    doneWhen: { rowMeets: [{ fieldId: name }] },
  });
});

test("a tool by URL can't take the name of a catalog tool the draft uses, whatever uses it", () => {
  const named = (name: string) => withDraft((d) => ((d.tools[0]!.name = name), (d.agents[1]!.tools = [name])));
  expect(problemsOf(named("gmail"))).toEqual([{ path: "tools.0.name", problem: "The catalog's “gmail” comes under that name too: give this one another" }]);
  // Only its poll uses the entry.
  const polled = named("Gmail");
  polled.agents[0]!.tools = [];
  expect(problemsOf(polled)).toContainEqual({ path: "tools.0.name", problem: "The catalog's “Gmail” comes under that name too: give this one another" });
  expect(problemsOf(named("GitHub"))).toEqual([]);
});

test("a draft's notes come back with its preview, change none of its items, and are capped", () => {
  const plain = ok(previewDraft(draft, harnessOf));
  expect(plain.notes).toEqual([]);
  const noted = (notes: unknown) => ({ ...draft, notes });
  const preview = ok(previewDraft(noted(["Turn it on once you've tried it."]), harnessOf));
  expect(preview.notes).toEqual(["Turn it on once you've tried it."]);
  expect(preview.items).toEqual(plain.items);
  expect(ok(previewDraft(noted(Array(MAX_NOTES).fill("x".repeat(MAX_NOTE))), harnessOf)).notes).toHaveLength(MAX_NOTES);
  for (const wrong of [Array(MAX_NOTES + 1).fill("x"), ["x".repeat(MAX_NOTE + 1)], [" "], "x"]) expect(problemsOf(noted(wrong))).not.toEqual([]);
});

test("a workflow drafted off is saved with its schedule paused; on or left out, its item doesn't say", () => {
  const saved = (enabled?: boolean) =>
    ok(
      previewDraft(
        withWorkflow((w) => Object.assign(w, enabled === undefined ? {} : { enabled })),
        harnessOf,
      ),
    ).items.at(-1)!.input as { enabled?: boolean };
  expect(saved(false).enabled).toBe(false);
  expect(saved(true)).not.toHaveProperty("enabled");
  expect(saved()).not.toHaveProperty("enabled");
});

test("a trigger's check names one of the draft's tables, and on the row only a field of its table and only on a Table change", () => {
  const draft = withDraft((d) => {
    (d.triggers[1]!.config as { conditions?: unknown }).conditions = undefined;
    (d.triggers[1] as { doneWhen?: unknown }).doneWhen = { wroteIn: "Invoices", rowMeets: [{ fieldId: "Fax", op: "not-empty" }] };
    (d.triggers[2] as { doneWhen?: unknown }).doneWhen = { rowMeets: [{ fieldId: "Stage", op: "not-empty" }] };
  });
  expect(problemsOf(draft)).toEqual([
    { path: "triggers.1.doneWhen.rowMeets.0.fieldId", problem: "“Fax” isn't a field of “Matters”" },
    { path: "triggers.1.doneWhen.wroteIn", problem: "“Invoices” isn't one of the draft's tables" },
    { path: "triggers.2.doneWhen.rowMeets", problem: "Only a Table change of created or changed rows checks the row that started the Job" },
  ]);
  const chat = withDraft((d) => {
    (d.triggers as unknown[]).push({ name: "Ask", agent: "Intake", config: { kind: "manual", placement: "chat" }, doneWhen: { wroteIn: "Matters" } });
  });
  expect(problemsOf(chat)).toEqual([{ path: "triggers.4.doneWhen", problem: "A chat has no check on its result" }]);
});

test("a parent the setup can't make is a problem, never a throw", () => {
  expect(problemsOf(withDraft((d) => delete (d.tables[1]!.fields[0] as { references?: string }).references))).toEqual([
    { path: "tables.1.fields.0", problem: "A reference field, and only it, names the table it references" },
  ]);
  const second = withDraft((d) => {
    d.tables[1]!.fields.push({ name: "Billed", type: "reference", references: "Clients" } as never);
    d.tables[1]!.parent = { field: "Billed", required: true };
  });
  const afterIncomplete = withDraft((d) => d.tables[1]!.fields.unshift({ name: "Firm", type: "reference" } as never));
  expect(problemsOf(afterIncomplete)).toEqual([{ path: "tables.1.fields.0", problem: "A reference field, and only it, names the table it references" }]);
  expect(problemsOf(withDraft((d) => (d.tools[0]!.name = "Catalog:gmail")))).toEqual(
    expect.arrayContaining([{ path: "tools.0.name", problem: "A tool by URL isn't named catalog:…: rename it" }]),
  );
  expect(problemsOf(second)).toEqual([{ path: "tables.1.parent", problem: "Its parent “Billed” must be its first field referencing “Clients”" }]);
});

/** A weekly workflow: Research runs, its answer becomes a client (Name and Email), a Gmail draft, and a matter's stage update. */
const workflow = {
  name: "Weekly digest",
  def: {
    trigger: { type: "schedule", field: { id: "t", key: "weekly", type: "schedule", label: "Weekly", cron: "0 9 * * 1", timezone: "Europe/Paris" } },
    steps: [
      { id: "a", key: "research", type: "agent", name: "Research", agentId: "research", prompt: "Find this week's rulings." },
      {
        id: "c",
        key: "client",
        type: "data",
        name: "Client",
        action: "create-row",
        tableId: "Clients",
        inputs: [
          { fieldId: "Name", source: { type: "output", nodeId: "a", name: "answer" } },
          { fieldId: "email", source: { type: "value", value: "a@example.com" } },
        ],
      },
      {
        id: "m",
        key: "mail",
        type: "tool",
        name: "Mail",
        toolId: "catalog:gmail",
        action: "create_draft",
        inputs: [{ param: "body", source: { type: "output", nodeId: "a", name: "answer" } }],
      },
      {
        id: "u",
        key: "stage",
        type: "data",
        name: "Stage",
        action: "update-row",
        tableId: "Matters",
        rowId: { type: "value", value: "row_1" },
        inputs: [{ fieldId: "Stage", source: { type: "value", value: "closed" } }],
      },
    ],
    edges: [
      { from: "t", to: "a" },
      { from: "a", to: "c" },
      { from: "c", to: "m" },
      { from: "m", to: "u" },
    ],
  },
};
const withWorkflow = (change: (w: typeof workflow) => void = () => {}) => {
  const w = structuredClone(workflow);
  change(w);
  return { ...structuredClone(draft), workflows: [w] };
};

test("a workflow is saved after the agents and tools it uses, its names as references", () => {
  const preview = ok(previewDraft(withWorkflow(), harnessOf));
  const at = (tool: string, name?: string) =>
    preview.items.findIndex((i) => i.tool === tool && (name === undefined || (i.input as { name?: string }).name === name));
  const saved = preview.items.at(-1)!;
  expect(saved.tool).toBe("workflows_save");
  expect(at("workflows_save")).toBeGreaterThan(at("triggers_create"));
  const def = (saved.input as { def: { trigger: unknown; steps: Record<string, unknown>[] } }).def;
  expect(def.steps[0]).toMatchObject({ agentId: { $item: at("agents_create", "Research") } });
  // A table's Name field is made with it: its item stands for it.
  expect(def.steps[1]).toMatchObject({
    tableId: { $item: at("tables_create", "Clients") },
    inputs: [{ fieldId: { $item: at("tables_create", "Clients"), $field: "Name" } }, { fieldId: { $item: at("fields_create", "Email") } }],
  });
  expect(def.steps[2]).toMatchObject({ toolId: { $item: at("tools_add_from_catalog") } });
  expect(def.steps[3]).toMatchObject({ tableId: { $item: at("tables_create", "Matters") }, inputs: [{ fieldId: { $item: at("fields_create", "Stage") } }] });
  expect(saved.input).toMatchObject({ name: "Weekly digest", def: { trigger: workflow.def.trigger, edges: workflow.def.edges } });
});

test("a workflow's item has the classes its definition has", () => {
  const preview = ok(previewDraft(withWorkflow(), harnessOf));
  const saved = preview.items.filter((i) => i.tool === "workflows_save");
  const kinds = new Set(consequencesOf(saved).map((c) => c.kind));
  expect(kinds).toEqual(new Set(workflowEffects(workflow.def as never).map((e) => e.kind)));
  expect(kinds).toEqual(new Set(["running", "access", "information", "loss"]));
  expect(new Set(preview.consequences)).toEqual(new Set(consequencesOf(preview.items).map((c) => c.kind)));
});

test("a tool only a workflow uses is added for it", () => {
  const d = withWorkflow();
  d.agents[0]!.tools = [];
  const preview = ok(previewDraft(d, harnessOf));
  expect(preview.items.filter((i) => i.tool === "tools_add_from_catalog")).toEqual([{ tool: "tools_add_from_catalog", input: { catalogId: "gmail" } }]);
});

test("a workflow step that sets a field twice is a problem naming the field, as the editor refuses it", () => {
  expect(problemsOf(withWorkflow((w) => ((w.def.steps[1]!.inputs![1] as { fieldId: string }).fieldId = "name")))).toEqual([
    { path: "workflows.0.def", problem: "“Name” is set twice" },
  ]);
});

test("each agent, table, field, tool and action a workflow names that doesn't hold gives its problem, as does a definition the editor refuses", () => {
  const at = "workflows.0.def";
  expect(problemsOf(withWorkflow((w) => (w.def.steps[0]!.agentId = "Clerk")))).toEqual([
    { path: `${at}.steps.0.agentId`, problem: "“Clerk” isn't one of the draft's agents" },
  ]);
  expect(
    problemsOf(
      withWorkflow(
        (w) => (w.def.trigger = { type: "manual", field: { id: "t", key: "chat", type: "chat", label: "Ask", agentId: "Clerk", prompt: "" } } as never),
      ),
    ),
  ).toEqual([{ path: `${at}.trigger.field.agentId`, problem: "“Clerk” isn't one of the draft's agents" }]);
  expect(problemsOf(withWorkflow((w) => (w.def.steps[1]!.tableId = "Invoices")))).toEqual([
    { path: `${at}.steps.1.tableId`, problem: "“Invoices” isn't one of the draft's tables" },
  ]);
  expect(problemsOf(withWorkflow((w) => ((w.def.steps[1]!.inputs![1] as { fieldId: string }).fieldId = "Phone")))).toEqual([
    { path: `${at}.steps.1.inputs.1.fieldId`, problem: "“Phone” isn't a field of “Clients”" },
  ]);
  expect(problemsOf(withWorkflow((w) => (w.def.steps[2]!.toolId = "catalog:nope")))).toEqual([
    { path: `${at}.steps.2.toolId`, problem: "“catalog:nope” isn't an entry of Dispand's catalog: call tools_catalog for their ids" },
  ]);
  expect(problemsOf(withWorkflow((w) => (w.def.steps[2]!.action = "send_message")))).toEqual([
    { path: `${at}.steps.2.action`, problem: "“send_message” isn't one of the actions of “catalog:gmail”" },
  ]);
  expect(problemsOf(withWorkflow((w) => (w.def.steps[2]!.toolId = "Case law")))).toEqual([
    { path: `${at}.steps.2.toolId`, problem: "A tool the setup adds by URL lists its actions only once it is added: add this step afterwards" },
  ]);
  const [bad] = problemsOf(withWorkflow((w) => (w.def.trigger.field.cron = "every monday")));
  expect(bad?.path).toBe(at);
  expect(problemsOf(withWorkflow((w) => w.def.edges.push({ from: "u", to: "gone" })))).toEqual([{ path: at, problem: expect.any(String) }]);
  expect(problemsOf(withWorkflow((w) => w.def.edges.push({ from: "u", to: "a" })))).toEqual([{ path: at, problem: expect.any(String) }]);
});

test("a community skill adds its repository and installs it before its agent, and its agent follows third-party instructions", () => {
  const d = structuredClone(draft) as typeof draft & { agents: { communitySkills?: { repository: string; skill: string }[] }[] };
  const both = [
    { repository: "acme/legal-skills", skill: "case-law" },
    { repository: "acme/legal-skills", skill: "intake" },
  ];
  d.agents[1]!.communitySkills = both;
  // Spelled in another case and order: the same repository and skills.
  d.agents[0]!.communitySkills = [
    { repository: "Acme/legal-skills", skill: "intake" },
    { repository: "acme/legal-skills", skill: "case-law" },
  ];
  const preview = ok(previewDraft(d, harnessOf));
  const added = preview.items.findIndex((i) => i.tool === "marketplaces_add");
  // One repository: added once, its skills installed once, before any agent.
  const community = preview.items.filter((i) => i.tool === "marketplaces_add" || i.tool === "plugins_install");
  expect(community).toEqual([
    { tool: "marketplaces_add", input: { url: "acme/legal-skills", kind: "git" } },
    { tool: "plugins_install", input: expect.objectContaining({ marketplaceId: { $item: added }, entryName: "legal-skills", skills: ["case-law", "intake"] }) },
  ]);
  expect(added + 1).toBeLessThan(preview.items.findIndex((i) => i.tool === "agents_create"));
  expect(preview.thirdParty).toEqual([
    { agent: "Intake", repository: "Acme/legal-skills", skill: "intake" },
    { agent: "Intake", repository: "acme/legal-skills", skill: "case-law" },
    { agent: "Research", repository: "acme/legal-skills", skill: "case-law" },
    { agent: "Research", repository: "acme/legal-skills", skill: "intake" },
  ]);
  // The card's classes for the two: what the repository's address tells, and what the install gives.
  expect(consequencesOf(community).map((c) => c.kind)).toEqual(["information", "access"]);
  expect(preview.consequences).toEqual(expect.arrayContaining(["information", "access"]));
  expect(ok(previewDraft(draft, harnessOf)).thirdParty).toEqual([]);
});

test("agents taking different skills from one repository are a problem: it installs once, for both", () => {
  const d = withDraft((d) => {
    (d.agents[0] as { communitySkills?: unknown[] }).communitySkills = [{ repository: "acme/legal-skills", skill: "intake" }];
    (d.agents[1] as { communitySkills?: unknown[] }).communitySkills = [{ repository: "Acme/legal-skills", skill: "case-law" }];
  });
  expect(problemsOf(d)).toEqual([
    {
      path: "agents.1.communitySkills",
      problem:
        "“Research” and “Intake” take different skills from acme/legal-skills, installed once for both: give them the same skills from it (intake), or leave it out of one",
    },
  ]);
});

test("a community skill named out of shape, or twice for one agent, is a problem", () => {
  const named = (skills: unknown[]) => withDraft((d) => ((d.agents[1] as { communitySkills?: unknown[] }).communitySkills = skills));
  for (const repository of ["acme", "https://github.com/acme/legal", "acme/legal.git", "acme/legal/skills", "../legal"])
    expect(problemsOf(named([{ repository, skill: "case-law" }])).map((p) => p.path)).toEqual(["agents.1.communitySkills.0.repository"]);
  for (const skill of ["Case Law", "../x", ""])
    expect(problemsOf(named([{ repository: "acme/legal", skill }])).map((p) => p.path)).toEqual(["agents.1.communitySkills.0.skill"]);
  expect(problemsOf(named([{ repository: "acme/legal", skill: "x", url: "https://evil.example" }])).map((p) => p.path)).toEqual(["agents.1.communitySkills.0"]);
  expect(
    problemsOf(
      named([
        { repository: "acme/legal", skill: "case-law" },
        { repository: "ACME/legal", skill: "case-law" },
      ]),
    ),
  ).toEqual([{ path: "agents.1.communitySkills.1", problem: "“Research” already has case-law from ACME/legal" }]);
});

/** An intake page: it lists the clients and their matters, and adds clients. */
const page = {
  title: "Intake desk",
  purpose: "Lists clients and their matters, and adds a client.",
  tables: ["Clients", "Matters"],
  powers: { read: ["Clients", "Matters"], addRows: ["Clients"] },
};
const withPages = (...pages: unknown[]) => ({ ...structuredClone(draft), pages });

test("each page follows the setup as a pages_build of its own, in the draft's order, its tables as the setup's items", () => {
  const preview = ok(previewDraft(withPages(page, { title: "Notes", purpose: "A scratch pad." }), harnessOf));
  // The setup's items are the draft's without pages: a page is a proposal of its own.
  expect(preview.items).toEqual(ok(previewDraft(draft, harnessOf)).items);
  const table = (name: string) => ({ $item: preview.items.findIndex((i) => i.tool === "tables_create" && (i.input as { name: string }).name === name) });
  expect(preview.pages).toEqual([
    { tool: "pages_build", input: { title: "Intake desk", powers: { read: [table("Clients"), table("Matters")], addRows: [table("Clients")] } } },
    { tool: "pages_build", input: { title: "Notes", powers: {} } },
  ]);
});

test("what a drafted page's card says is what Stem's own proposal of that page says", () => {
  const preview = ok(previewDraft(withPages({ ...page, powers: { ...page.powers, deleteRows: ["Clients", "Matters"] } }), harnessOf));
  // Once the setup is applied, each `{ "$item": n }` is the table its item made.
  const { powers } = preview.pages[0]!.input as { powers: Record<string, unknown> };
  const own = {
    tool: "pages_build",
    input: { artifactId: "artifact_1", title: "Intake desk", powers: JSON.parse(JSON.stringify(powers).replace(/\{"\$item":(\d+)\}/g, '"table_$1"')) },
  };
  expect(own.input.powers).toEqual({ read: ["table_0", "table_1"], addRows: ["table_0"], deleteRows: ["table_0", "table_1"] });
  expect(consequencesOf(preview.pages)).toEqual(consequencesOf([own]));
  expect(new Set(consequencesOf(preview.pages).map((c) => c.kind))).toEqual(new Set(["information", "loss"]));
});

test("a page naming a table or a power the draft doesn't have is a problem", () => {
  expect(problemsOf(withPages({ ...page, tables: ["Invoices"] }))).toEqual([
    { path: "pages.0.tables.0", problem: "“Invoices” isn't one of the draft's tables" },
  ]);
  expect(problemsOf(withPages({ ...page, powers: { changeRows: ["Clients", "Invoices"] } }))).toEqual([
    { path: "pages.0.powers.changeRows.1", problem: "“Invoices” isn't one of the draft's tables" },
  ]);
  // Never every table of the workspace, nor what the draft doesn't place.
  for (const powers of [{ read: "all" }, { startWorkflows: ["Weekly digest"] }, { createTables: true }, { publish: ["Clients"] }])
    expect(problemsOf(withPages({ ...page, powers })).map((p) => p.path)[0]).toMatch(/^pages\.0\.powers/);
  // Deleting a client clears its matters' Client cells: Matters must be named too, as a page's proposal refuses it.
  expect(problemsOf(withPages({ ...page, powers: { deleteRows: ["Clients"] } }))).toEqual([
    { path: "pages.0.powers.deleteRows", problem: "Deleting these rows clears the cells of “Matters” that name them: add “Matters” to deleteRows" },
  ]);
  expect(problemsOf(withPages({ ...page, title: "" })).map((p) => p.path)).toEqual(["pages.0.title"]);
});

test("a draft holds at most as many pages as a workspace", () => {
  const notes = (n: number) => withPages(...Array.from({ length: n }, (_, i) => ({ title: `Notes ${i}`, purpose: "A scratch pad." })));
  expect(ok(previewDraft(notes(MAX_PAGES), harnessOf)).pages).toHaveLength(MAX_PAGES);
  expect(problemsOf(notes(MAX_PAGES + 1)).map((p) => p.path)).toEqual(["pages"]);
});
