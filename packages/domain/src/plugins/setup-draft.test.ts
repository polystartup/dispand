import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { plugins } from "../db/schema.ts";
import { consequencesOf, MAX_BYTES, MAX_ITEMS } from "../platform/proposals.ts";
import { ownerContext } from "../runners/test-support.ts";
import type { PluginDefinitions } from "./definitions.ts";
import { type DraftPreview, previewDraft } from "./setup-draft.ts";
import { setupItems } from "./setup.ts";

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
    vi.spyOn(pg.Client.prototype, "query").mockImplementation(refuse),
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
  expect(preview.consequences).toEqual(expect.arrayContaining(["access", "information", "running"]));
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
  expect(problemsOf({ business: "Acme" })).toEqual([{ path: "draft", problem: "It makes nothing: draft at least one table, agent or trigger" }]);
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
        triggers: [{ name: "Changed", agent: "Clerk", config: { kind: "primitive", table: "A.B", operations: ["updated"], fields: ["C"] } }],
      },
      harnessOf,
    ),
  );
  expect(dotted.items.at(-1)!.input).toMatchObject({ config: { tableId: { $item: 0 }, fields: [{ $item: 2 }] } });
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
