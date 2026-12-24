import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { ensureAssistant } from "../agents/builtin.ts";
import { FIELD_TYPES } from "../data/fields.ts";
import type { TableView } from "../data/tables.ts";
import { audit, pages, type ProposalItem, tools } from "../db/schema.ts";
import { MAX_ITEMS, resolveRefs } from "../platform/proposals.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { previewDraft } from "./setup-draft.ts";
import type { SetupExport } from "./setup-export.ts";

type Context = Awaited<ReturnType<typeof ownerContext>>;

/** The owner's context, whose tool servers answer nothing, with a cloud harness. */
async function workspace() {
  const base = await ownerContext();
  const refused = () => Promise.reject(new Error("no network"));
  const context = { ...base, tools: { ...base.tools, listActions: refused } } as Context;
  return { context, harnessId: await harness(context) };
}

const harness = async (context: Context) =>
  (
    await call(
      router.harnesses.create,
      { type: "cloud", name: "Models", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
      { context },
    )
  ).id;

const itemsOf = (draft: unknown, harnessId = "harness_any") => {
  const preview = previewDraft(draft, () => harnessId);
  if ("problems" in preview) throw new Error(JSON.stringify(preview.problems));
  return preview.items;
};

const PROCEDURES: Record<string, unknown> = {
  tables_create: router.tables.create,
  fields_create: router.fields.create,
  tables_set_primitive: router.tables.setPrimitive,
  tools_add: router.tools.add,
  tools_add_from_catalog: router.tools.addFromCatalog,
  agents_create: router.agents.create,
  triggers_create: router.triggers.create,
  workflows_save: router.workflows.save,
};

/** Makes a draft's items in order, as its approved proposal would. */
async function apply(context: Context, draft: unknown, harnessId: string) {
  const made: ProposalItem[] = [];
  for (const item of itemsOf(draft, harnessId)) {
    const output = (await call(PROCEDURES[item.tool] as never, resolveRefs(made, item.input) as never, { context: context as never })) as TableView;
    made.push({ ...item, createdId: output.id, ...(item.tool === "tables_create" ? { nameFieldId: output.fields[0]!.id } : {}) });
  }
}

const exported = (context: object, pick?: string[]): Promise<SetupExport> =>
  call(router.plugins.exportSetup, { business: "Acme Law", ...(pick ? { pick } : {}) }, { context: context as never });
const leftBehind = (result: SetupExport) => Object.fromEntries(result.leftBehind.map((l) => [l.kind, l.names]));

/** A setup with every field type, kind of tool, trigger the draft takes, and kind of step. */
const rich = {
  business: "Acme Law",
  tables: [
    { name: "Clients", primitive: true, fields: [{ name: "Email", type: "text" }] },
    {
      name: "Matters",
      primitive: true,
      fields: [
        { name: "Client", type: "reference", references: "Clients" },
        { name: "Notes", type: "long-text" },
        { name: "Fee", type: "number" },
        { name: "Urgent", type: "checkbox" },
        { name: "Due", type: "date" },
        { name: "Link", type: "url" },
        { name: "Files", type: "attachment" },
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
    { name: "Archive", primitive: false, fields: [] },
  ],
  tools: [{ name: "Case law", url: "https://case-law.example/mcp?mode=fast", transport: "streamable-http" }],
  agents: [
    { name: "Research", description: "Finds case law.", systemPrompt: "Find case law.", tools: ["catalog:github", "Case law"], consultMode: "auto" },
    {
      name: "Intake",
      systemPrompt: "Open a matter for each new client.",
      bundles: ["data"],
      selfLearning: ["agent"],
      tables: ["Clients", "Matters"],
      tools: ["catalog:gmail"],
      consults: [{ agent: "Research" }],
      escalateMode: "auto",
      preferAgents: true,
      harness: "cloud",
    },
  ],
  triggers: [
    { name: "Ask", agent: "Research", config: { kind: "manual", placement: "chat" } },
    {
      name: "Weekly",
      agent: "Research",
      instructions: "Digest.",
      concurrency: "one-at-a-time",
      config: { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" },
    },
    { name: "Paused", agent: "Research", instructions: "Digest.", enabled: false, config: { kind: "schedule", cron: "0 9 * * 2", timezone: "UTC" } },
    { name: "Tidy", agent: "Research", instructions: "Tidy up.", config: { kind: "manual", placement: "button" } },
    { name: "Old button", agent: "Research", instructions: "Tidy up.", enabled: false, config: { kind: "manual", placement: "button" } },
    { name: "Old chat", agent: "Research", enabled: false, config: { kind: "manual", placement: "chat" } },
    {
      name: "Stage change",
      agent: "Intake",
      instructions: "Close it.",
      rateCap: 5,
      config: {
        kind: "primitive",
        table: "Matters",
        operations: ["updated"],
        fields: ["Name", "Stage", "Due"],
        conditions: [
          { fieldId: "Stage", op: "is", value: "closed" },
          { fieldId: "Notes", op: "not-empty" },
          { fieldId: "Name", op: "contains", value: "2026" },
        ],
      },
      doneWhen: {
        wroteIn: "Clients",
        rowMeets: [
          { fieldId: "Notes", op: "contains", value: "Closed" },
          { fieldId: "Name", op: "not-empty" },
        ],
      },
    },
    {
      name: "Mail",
      agent: "Intake",
      instructions: "Read it.",
      config: {
        kind: "poll",
        catalog: "gmail",
        action: "search_threads",
        arguments: { query: "after:{{lastPollEpoch}}" },
        itemsPath: "threads",
        idPath: "id",
        interval: 900,
      },
    },
  ],
  workflows: [
    {
      name: "Digest",
      def: {
        trigger: { type: "manual", field: { id: "t", key: "brief", type: "chat", label: "Brief", agentId: "Intake", prompt: "Which client?" } },
        steps: [
          {
            id: "f",
            key: "find",
            type: "data",
            name: "Find",
            action: "find-rows",
            tableId: "Matters",
            limit: 5,
            filters: [{ fieldId: "Stage", op: "is", value: { type: "value", value: "open" } }],
          },
          { id: "l", key: "each", type: "loop", name: "Each", list: { type: "output", nodeId: "f", name: "rows" }, maxIterations: 5 },
          { id: "a", key: "sum", type: "agent", name: "Sum up", agentId: "Research", prompt: "Sum up {{each.item}}.", loopId: "l" },
          { id: "i", key: "if", type: "condition", name: "If", value: { type: "output", nodeId: "l", name: "count" }, op: "equals", operand: "0" },
          {
            id: "c",
            key: "client",
            type: "data",
            name: "Client",
            action: "create-row",
            tableId: "Clients",
            inputs: [{ fieldId: "Name", source: { type: "output", nodeId: "t", name: "client" } }],
          },
          {
            id: "u",
            key: "upd",
            type: "data",
            name: "Email",
            action: "update-row",
            tableId: "Clients",
            rowId: { type: "output", nodeId: "c", name: "row_id" },
            inputs: [{ fieldId: "Email", source: { type: "value", value: "a@example.com" } }],
          },
          {
            id: "m",
            key: "mail",
            type: "tool",
            name: "Mail",
            toolId: "catalog:gmail",
            action: "create_draft",
            inputs: [{ param: "body", source: { type: "output", nodeId: "t", name: "client" } }],
          },
        ],
        edges: [
          { from: "t", to: "f" },
          { from: "f", to: "l" },
          { from: "l", to: "i" },
          { from: "i", to: "c", branch: "then" },
          { from: "c", to: "u" },
          { from: "i", to: "m", branch: "else" },
        ],
      },
    },
    {
      name: "Nightly",
      enabled: false,
      def: {
        trigger: { type: "schedule", field: { id: "t", key: "night", type: "schedule", label: "Night", cron: "0 2 * * *", timezone: "UTC" } },
        steps: [{ id: "a", key: "sum", type: "agent", name: "Sum up", agentId: "Research", prompt: "Sum up the day." }],
        edges: [{ from: "t", to: "a" }],
      },
    },
  ],
};

test("a setup exported gives back the items that made it, and makes the same setup in another workspace", async () => {
  expect(new Set(rich.tables.flatMap((t) => t.fields.map((f) => f.type)))).toEqual(new Set(FIELD_TYPES));
  const { context, harnessId } = await workspace();
  const { a, b } = await secondWorkspace(context);
  await apply(a, rich, harnessId);
  const result = await exported(a);
  expect(result).toMatchObject({ problems: [], limits: [], flags: [] });
  expect(itemsOf(result.draft)).toEqual(itemsOf(rich));
  // The hint of the harness each ran on, which no item holds.
  expect(result.draft.agents.map((x) => x.harness)).toEqual(["cloud", "cloud"]);
  // Off here is off in the file; on here, the file doesn't say.
  expect(result.draft.triggers.filter((t) => t.enabled !== undefined).map((t) => [t.name, t.enabled])).toEqual([
    ["Paused", false],
    ["Old button", false],
    ["Old chat", false],
  ]);

  await apply(b, result.draft, await harness(b));
  const [nightly] = (await call(router.workflows.list, undefined, { context: b })).filter((w) => w.name === "Nightly");
  expect((await call(router.workflows.get, { id: nightly!.id }, { context: b })).schedule).toMatchObject({ enabled: false });
  expect((await exported(b)).draft).toEqual(result.draft);
});

test("nothing private goes out: what a draft doesn't carry is left behind by name", async () => {
  const { context: owner } = await workspace();
  await personContext(owner, "zelda", "member");
  const { workspaceId, ownerId, db } = owner;
  const { harnessId, runnerId } = await harnessIn(db, workspaceId, ownerId);
  const stem = await ensureAssistant(db, ownerId, harnessId, workspaceId);
  const table = await call(router.tables.create, { name: "Clients" }, { context: owner });
  const file = await call(router.fields.create, { tableId: table.id, name: "Scan", type: "attachment" }, { context: owner });
  const held = await call(router.files.upload, { tableId: table.id, file: new File(["filewords"], "passport-scan.txt") } as never, { context: owner });
  const attachmentId = (held as { id: string }).id;
  await call(router.rows.create, { tableId: table.id, values: { [table.fields[0]!.id]: "Rowvalue", [file.id]: [attachmentId] } }, { context: owner });

  const sealed = await call(
    router.tools.create,
    { name: "Billing", url: "https://billing.example/mcp?apiKey=urlsecret&x=1", transport: "streamable-http", headers: { "x-auth": "headersecret" } },
    { context: owner },
  );
  const mail = await call(router.tools.addFromCatalog, { catalogId: "gmail" }, { context: owner });
  const second = await call(router.tools.addFromCatalog, { catalogId: "gmail", name: "Other mailbox" }, { context: owner });
  await call(router.tools.create, { name: "Unused", url: "https://unused.example/mcp", transport: "streamable-http", headers: {} }, { context: owner });
  await db.insert(tools).values({ id: "tool_local", workspaceId, ownerId, name: "Local files", kind: "runner", runnerId, runnerTool: "files" });
  await db.update(tools).set({ oauthStatus: "connected", oauthSealed: "sealedtokens", oauthClientId: "clientnumber" }).where(eq(tools.id, mail.id));
  const skill = await call(
    router.skills.create,
    { name: "house-style", description: "Skillwords.", instructions: "Skillwords.", requiredToolIds: [] },
    { context: owner },
  );

  const agent = await call(
    router.agents.create,
    {
      name: "Clerk",
      harnessId,
      systemPrompt: "Bill.",
      bundles: ["data", "configure"],
      selfLearning: ["agent"],
      toolIds: [sealed.id, mail.id, second.id, "tool_local"],
      skillPackageIds: [skill.packageId],
      escalateMode: "whitelist",
      escalations: [{ userId: "zelda" }],
      consultMode: "whitelist",
      consults: [{ agentId: stem.agentId }],
    },
    { context: owner },
  );
  const trigger = (name: string, config: object) =>
    call(router.triggers.create, { agentId: agent.id, name, instructions: "Go.", config } as never, { context: owner });
  const hook = await trigger("Payment hook", { kind: "webhook" });
  const { path } = await call(router.triggers.replaceUrl, { id: hook.id }, { context: owner });
  await trigger("Job failed", { kind: "primitive", tableId: "job", operations: ["failed"] });
  const entry = (word: string) => ({ path: `${word}.md`, name: `${word} name`, description: `${word} description`, type: "fact", body: `${word} body` });
  await call(router.memories.write, { where: { scope: "workspace" }, entry: entry("shared") } as never, { context: owner });
  await call(router.memories.write, { where: { scope: "person", agentId: agent.id }, entry: entry("private") } as never, { context: owner });
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { cents: 1234, period: "month" } } as never, { context: owner });
  await db.insert(pages).values({ id: "page_1", workspaceId, ownerId: null, title: "Overview" });

  const result = await exported(owner);
  expect(result.problems).toEqual([]);
  expect(result.draft.tools).toEqual([{ name: "Billing", url: "https://billing.example/mcp?apiKey=${apiKey}&x=1", transport: "streamable-http" }]);
  expect(result.draft.agents).toMatchObject([{ name: "Clerk", tools: ["Billing", "catalog:gmail"], consults: [], escalateMode: "whitelist" }]);
  expect(leftBehind(result)).toEqual({
    signIns: ["Billing", "Gmail", "Other mailbox"],
    addresses: ["Billing"],
    urlTools: ["Unused"],
    tools: ["Other mailbox", "Local files"],
    skills: ["house-style"],
    pages: ["Overview"],
    webhooks: ["Payment hook"],
    jobTriggers: ["Job failed"],
    // Its two triggers are made at one time.
    stem: ["Stem", expect.any(String), expect.any(String)],
    budgets: ["Stem", "Clerk"],
    memory: ["shared name"],
    rows: ["Clients"],
    people: ["Ada", "zelda"],
    harnesses: ["Models", "Elsewhere", "Elsewhere"],
  });

  expect(leftBehind(result).stem).toEqual(expect.arrayContaining(["Chat", "Review the workspace"]));

  const text = JSON.stringify(result.draft);
  const words = [
    "urlsecret",
    "headersecret",
    "sealedtokens",
    "clientnumber",
    "Rowvalue",
    "passport",
    "filewords",
    "Skillwords",
    "house-style",
    "shared",
    "private",
  ];
  const ids = [workspaceId, ownerId, table.id, file.id, attachmentId, sealed.id, mail.id, agent.id, stem.agentId, hook.id, harnessId, runnerId, path];
  for (const word of [...words, ...ids, "zelda", "Ada", "1234", "Overview", "hook"]) expect(text, word).not.toContain(word);
  // Another person's or the caller's own private memory isn't named to whoever exports.
  expect(JSON.stringify(result)).not.toContain("private");
});

test("a value that looks like a key is flagged with its path, its text unchanged; long words and plain URLs are not", async () => {
  const { context, harnessId } = await workspace();
  const prompts = [
    `Use sk-${"abcDEF".repeat(6)} to sign in.`,
    `Use ${"a1B2c3D4".repeat(5)} to sign in.`,
    `Ask the risk-averse task-force about ${"Donaudampfschifffahrts".repeat(2)}, see https://example.com/help/getting-started?page=2.`,
  ];
  for (const [i, systemPrompt] of prompts.entries()) await call(router.agents.create, { name: `Agent ${i}`, harnessId, systemPrompt }, { context });
  const result = await exported(context);
  expect(result.flags).toEqual([{ path: "agents.0.systemPrompt" }, { path: "agents.1.systemPrompt" }]);
  expect(result.draft.agents.map((a) => a.systemPrompt)).toEqual(prompts);
});

test("a key in base64 is flagged, and so is a tool's address with a token in its path", async () => {
  const { context, harnessId } = await workspace();
  const add = (name: string, url: string) => call(router.tools.add, { name, url, transport: "streamable-http" }, { context });
  const plain = await add("Plain", "https://plain.example/v1/mcp");
  const token = await add("Token", "https://token.example/s/a1B2c3D4e5F6g7H8/mcp");
  // Each run between two of +, / and = is short: only the whole reads as a key.
  const systemPrompt = "Use a1B2c3D4+e5F6g7H8/a1B2c3D4+e5F6g7H8== to sign in.";
  await call(router.agents.create, { name: "Clerk", harnessId, systemPrompt, toolIds: [plain.id, token.id] }, { context });
  expect((await exported(context)).flags).toEqual([{ path: "tools.1.url" }, { path: "agents.0.systemPrompt" }]);
});

/** A workspace with an agent on every table, and what makes triggers, workflows and fields in it. */
async function office() {
  const { context, harnessId } = await workspace();
  const at = { context };
  const agent = (name: string, more: object = {}) =>
    call(router.agents.create, { name, harnessId, systemPrompt: "Work.", bundles: ["data"], dataTables: "all", ...more } as never, at);
  const trigger = (agentId: string, name: string, config: object, more: object = {}) =>
    call(router.triggers.create, { agentId, name, instructions: "Go.", config, ...more } as never, at);
  const table = async (name: string, more: object = {}) => {
    const made = await call(router.tables.create, { name }, at);
    await call(router.tables.setPrimitive, { id: made.id, primitive: true, ...more }, at);
    return { id: made.id, nameId: made.fields[0]!.id };
  };
  const field = async (tableId: string, name: string, type: string, more: object = {}) =>
    (await call(router.fields.create, { tableId, name, type, ...more } as never, at)).id;
  /** A workflow of one step after a button. */
  const workflow = (name: string, step: object) =>
    call(
      router.workflows.save,
      {
        name,
        def: {
          trigger: { type: "manual", field: { id: "t", key: "go", type: "button", label: "Go" } },
          steps: [{ id: "s", key: "step", name: "Step", ...step }],
          edges: [{ from: "t", to: "s" }],
        },
      } as never,
      at,
    );
  return { context, at, harnessId, agent, trigger, table, field, workflow };
}

test("a row named by its id never goes out: its condition stays behind and its trigger arrives off, and a workflow stays whole", async () => {
  const o = await office();
  const clients = await o.table("Clients");
  const matters = await o.table("Matters");
  const client = await o.field(matters.id, "Client", "reference", { referencesTableId: clients.id });
  const row = await call(router.rows.create, { tableId: clients.id, values: { [clients.nameId]: "Acme" } }, o.at);
  const { id } = await o.agent("Clerk");
  const watch = { kind: "primitive", tableId: matters.id, operations: ["created"] };
  const isRow = { fieldId: client, op: "is", value: row.id };
  const named = { fieldId: matters.nameId, op: "not-empty" };
  await o.trigger(id, "One client", { ...watch, conditions: [isRow, named] });
  await o.trigger(id, "Only it", { ...watch, conditions: [isRow] });
  await o.trigger(id, "Checked", watch, { doneWhen: { rowMeets: [isRow] } });
  await o.trigger(id, "Any", { ...watch, conditions: [named] });
  const value = { type: "value", value: row.id };
  await o.workflow("Find", { type: "data", action: "find-rows", tableId: matters.id, limit: 5, filters: [{ fieldId: client, op: "is", value }] });
  await o.workflow("Change", { type: "data", action: "update-row", tableId: clients.id, rowId: value, inputs: [] });
  await o.workflow("Ask", { type: "agent", agentId: id, prompt: "Go." });

  const result = await exported(o.context);
  expect(result.problems).toEqual([]);
  expect(JSON.stringify(result)).not.toContain(row.id);
  const kept = { fieldId: "Name", op: "not-empty" };
  const config = { kind: "primitive", table: "Matters", operations: ["created"] };
  expect(result.draft.triggers.map((t) => [t.name, t.enabled, t.config, t.doneWhen])).toEqual([
    ["One client", false, { ...config, conditions: [kept] }, undefined],
    ["Only it", false, config, undefined],
    ["Checked", false, config, undefined],
    ["Any", undefined, { ...config, conditions: [kept] }, undefined],
  ]);
  expect(result.draft.workflows.map((w) => w.name)).toEqual(["Ask"]);
  const refs = leftBehind(result).rowRefs!;
  expect(refs.toSorted()).toEqual(["Change", "Checked", "Find", "One client", "Only it"]);
});

test("a table whose first field isn't Name as made is listed, and what is on a Name of another type stays behind", async () => {
  const o = await office();
  const [renamed, retyped, moved, deleted] = [await o.table("Renamed"), await o.table("Retyped"), await o.table("Moved"), await o.table("Deleted")];
  await o.table("Plain");
  const { id } = await o.agent("Clerk");
  await call(router.fields.update, { id: renamed.nameId, name: "Client" }, o.at);
  await call(router.fields.retype, { id: retyped.nameId, type: "number", dryRun: false }, o.at);
  const other = await o.field(moved.id, "Code", "text");
  await call(router.fields.reorder, { tableId: moved.id, fieldIds: [other, moved.nameId] }, o.at);
  await o.field(deleted.id, "Code", "text");
  await call(router.fields.delete, { id: deleted.nameId }, o.at);
  const on = (tableId: string, condition: object) => ({ kind: "primitive", tableId, operations: ["created"], conditions: [condition] });
  await o.trigger(id, "New client", on(renamed.id, { fieldId: renamed.nameId, op: "contains", value: "x" }));
  await o.trigger(id, "Large", on(retyped.id, { fieldId: retyped.nameId, op: ">", value: "10" }));
  await o.workflow("Number", {
    type: "data",
    action: "create-row",
    tableId: retyped.id,
    inputs: [{ fieldId: retyped.nameId, source: { type: "value", value: "1" } }],
  });

  const result = await exported(o.context);
  expect(result.problems).toEqual([]);
  expect(leftBehind(result)).toMatchObject({ nameField: ["Renamed", "Retyped", "Moved", "Deleted"], remake: ["Large", "Number"] });
  expect(result.draft.tables.map((t) => t.fields.map((f) => f.name))).toEqual([["Client"], [], ["Code"], ["Code"], []]);
  expect(result.draft.triggers).toMatchObject([{ name: "New client", config: { conditions: [{ fieldId: "Client" }] } }]);
});

test("choices about actions that aren't the defaults are listed by agent and tool", async () => {
  const o = await office();
  const add = (catalogId: string, name?: string) => call(router.tools.addFromCatalog, { catalogId, ...(name ? { name } : {}) }, o.at);
  const [mail, code] = [await add("gmail", "Support mailbox"), await add("github")];
  await o.agent("As made", { toolIds: [mail.id, code.id] });
  const off = await o.agent("Off", { toolIds: [mail.id] });
  const ask = await o.agent("Ask", { toolIds: [code.id] });
  expect(leftBehind(await exported(o.context))).toMatchObject({ renamedTools: ["Support mailbox (Gmail)"] });
  expect(leftBehind(await exported(o.context))).not.toHaveProperty("permissions");

  await call(router.agents.setToolPermission, { agentId: off.id, toolId: mail.id, action: "create_draft", permission: "off" }, o.at);
  await call(router.agents.setToolPermission, { agentId: ask.id, toolId: code.id, action: "get_me", permission: "ask" }, o.at);
  await call(router.tools.setPollable, { id: mail.id, action: "get_thread", allowed: true }, o.at);
  expect(leftBehind(await exported(o.context)).permissions).toEqual(["Off", "Ask", "Support mailbox"]);
  await call(router.tools.setPollable, { id: mail.id, action: "get_thread", allowed: false }, o.at);
  await call(router.tools.setActionEnabled, { toolId: code.id, action: "issue_write", enabled: false }, o.at);
  expect(leftBehind(await exported(o.context)).permissions).toEqual(["Off", "Ask", "GitHub"]);
});

test("picking some items keeps a second tool of an entry and what nothing uses as they are with all of them", async () => {
  const o = await office();
  const table = await o.table("Clients");
  const add = (name: string) => call(router.tools.addFromCatalog, { catalogId: "gmail", name }, o.at);
  const [one, two] = [await add("Gmail"), await add("Other mailbox")];
  await call(router.tools.add, { name: "Unused", url: "https://unused.example/mcp", transport: "streamable-http" }, o.at);
  const { id } = await o.agent("Clerk", { toolIds: [one.id, two.id] });
  const all = await exported(o.context);
  expect(leftBehind(all)).toMatchObject({ tools: ["Other mailbox"], urlTools: ["Unused"] });
  // The two tools an export never offers to pick aren't named.
  expect(await exported(o.context, [table.id, one.id, id])).toEqual(all);
  expect((await exported(o.context, [table.id, id])).problems).not.toEqual([]);
});

test("agents that consult each other in a loop go out without the later-made one's consult that closes it", async () => {
  const o = await office();
  const [one, two, three] = [await o.agent("One"), await o.agent("Two"), await o.agent("Three")];
  const consult = (a: typeof one, ids: string[]) =>
    call(
      router.agents.update,
      {
        id: a.id,
        name: a.name,
        harnessId: a.harnessId,
        systemPrompt: "",
        skillPackageIds: [],
        toolIds: [],
        consultMode: "whitelist",
        consults: ids.map((agentId) => ({ agentId })),
      },
      o.at,
    );
  await consult(one, [two.id]);
  await consult(two, [one.id, three.id]);
  await consult(three, [one.id]);
  const result = await exported(o.context);
  expect(result.problems).toEqual([]);
  expect(result.draft.agents.map((a) => a.consults)).toEqual([[{ agent: "Two" }], [{ agent: "Three" }], []]);
  expect(leftBehind(result).consults).toEqual(["Two → One", "Three → One"]);
});

test("triggers and workflows the other workspace would refuse stay behind by name, with the URL tool only they used", async () => {
  const o = await office();
  const { db } = o.context;
  const stem = await ensureAssistant(db, o.context.ownerId, o.harnessId, o.context.workspaceId);
  const clients = await o.table("Clients");
  const mail = await call(router.tools.addFromCatalog, { catalogId: "gmail" }, o.at);
  const used = await call(router.tools.add, { name: "Case law", url: "https://case-law.example/mcp", transport: "streamable-http" }, o.at);
  const alone = await call(router.tools.add, { name: "Rates", url: "https://rates.example/mcp", transport: "streamable-http" }, o.at);
  for (const { id } of [used, alone])
    await db
      .update(tools)
      .set({ actions: [{ name: "latest", description: "", inputSchema: { type: "object" }, readOnly: true }] })
      .where(eq(tools.id, id));
  await call(router.tools.setPollable, { id: mail.id, action: "get_thread", allowed: true }, o.at);
  const { id } = await o.agent("Clerk", { toolIds: [mail.id, used.id] });
  const poll = (toolId: string, action: string) => ({ kind: "poll", toolId, action, idPath: "id", interval: 600 });
  await o.trigger(id, "Threads", poll(mail.id, "search_threads"));
  await o.trigger(id, "Allowed here", poll(mail.id, "get_thread"));
  await o.trigger(id, "Cases", poll(used.id, "latest"));
  await o.trigger(id, "New client", { kind: "primitive", tableId: clients.id, operations: ["created"] });
  await o.trigger(id, "Writes", { kind: "manual", placement: "button" }, { doneWhen: { wroteIn: clients.id } });
  await o.workflow("Rate", { type: "tool", toolId: alone.id, action: "latest", inputs: [] });
  await o.workflow("Ask Stem", { type: "agent", agentId: stem.agentId, prompt: "Go." });
  // Its tables narrowed since: the two on Clients no longer hold.
  const { name, harnessId } = await call(router.agents.get, { id }, o.at);
  await call(
    router.agents.update,
    { id, name, harnessId, systemPrompt: "", skillPackageIds: [], toolIds: [mail.id, used.id], bundles: ["data"], dataTables: [] },
    o.at,
  );

  const result = await exported(o.context);
  expect(result.problems).toEqual([]);
  expect(result.draft.triggers).toMatchObject([{ name: "Threads", config: { catalog: "gmail", interval: 600 } }]);
  expect(result.draft.workflows).toEqual([]);
  expect(result.draft.tools.map((t) => t.name)).toEqual(["Case law"]);
  const left = leftBehind(result);
  expect(left.remake!.toSorted()).toEqual(["Allowed here", "Cases", "New client", "Rate", "Writes"]);
  expect(left.urlTools).toEqual(["Rates"]);
  expect(left.stem).toContain("Ask Stem");
  // What goes out is taken there.
  const { b } = await secondWorkspace(o.context);
  await apply(b, result.draft, await harness(b));
});

test("a parent field goes before the table's other references to the same table", async () => {
  const o = await office();
  const clients = await o.table("Clients");
  const matters = await o.table("Matters");
  await o.field(matters.id, "Notes", "text");
  const first = await o.field(matters.id, "Client", "reference", { referencesTableId: clients.id });
  await call(router.tables.setPrimitive, { id: matters.id, primitive: true, parent: { tableId: clients.id, required: true } }, o.at);
  const second = await o.field(matters.id, "Referred by", "reference", { referencesTableId: clients.id });
  const notes = (await call(router.tables.get, { id: matters.id }, o.at)).fields.find((f) => f.name === "Notes")!.id;
  await call(router.fields.reorder, { tableId: matters.id, fieldIds: [matters.nameId, notes, second, first] }, o.at);
  const result = await exported(o.context);
  expect(result.problems).toEqual([]);
  expect(result.draft.tables[1]).toMatchObject({ fields: [{ name: "Notes" }, { name: "Client" }, { name: "Referred by" }], parent: { field: "Client" } });
});

test("unticking what another item needs is the reader's own problem; unticking the rest exports what is left", async () => {
  const { context, harnessId } = await workspace();
  await apply(context, rich, harnessId);
  const at = { context };
  const named = async (rows: Promise<{ id: string; name: string }[]>) => new Map((await rows).map((r) => [r.name, r.id]));
  const [tables, agents, toolIds, workflows] = await Promise.all([
    named(call(router.tables.list, undefined, at)),
    named(call(router.agents.list, undefined, at)),
    named(call(router.tools.list, undefined, at)),
    named(call(router.workflows.list, undefined, at)),
  ]);
  const triggers = new Map<string, string>();
  for (const agentId of agents.values()) for (const t of await call(router.triggers.list, { agentId }, at)) triggers.set(t.name, t.id);
  const all = [tables, agents, toolIds, workflows, triggers].flatMap((m) => [...m.values()]);
  expect((await exported(context, all)).draft).toEqual((await exported(context)).draft);
  const without = (id: string | undefined) =>
    exported(
      context,
      all.filter((other) => other !== id),
    );

  expect((await without(tables.get("Clients"))).problems).toContainEqual({ path: "agents.1.tables.0", problem: "“Clients” isn't one of the draft's tables" });
  expect((await without(toolIds.get("Gmail"))).problems).toContainEqual({
    path: "agents.1.tools.0",
    problem: "“Gmail” is neither one of the draft's tools nor catalog:<id>",
  });
  const rest = await without(tables.get("Archive"));
  expect(rest.problems).toEqual([]);
  expect(rest.draft).toEqual({ ...(await exported(context)).draft, tables: rest.draft.tables });
  expect(rest.draft.tables.map((t) => t.name)).toEqual(["Clients", "Matters"]);
});

test("two agents' chats of one name both go out, the second renamed", async () => {
  const { context, harnessId } = await workspace();
  for (const name of ["One", "Two"]) {
    const { id } = await call(router.agents.create, { name, harnessId, systemPrompt: "" }, { context });
    await call(router.agents.chat, { agentId: id }, { context });
  }
  const result = await exported(context);
  expect(result.problems).toEqual([]);
  expect(result.draft.triggers.map((t) => [t.agent, t.name])).toEqual([
    ["One", "Chat"],
    ["Two", "Chat (2)"],
  ]);
});

test("a setup over the draft's items or bytes says which", async () => {
  const { context, harnessId } = await workspace();
  // One table is an item, and each field one: at the limit, then past it.
  const table = await call(router.tables.create, { name: "Wide" }, { context });
  const field = (i: number) => call(router.fields.create, { tableId: table.id, name: `F${i}`, type: "text" }, { context });
  for (let i = 1; i < MAX_ITEMS; i++) await field(i);
  expect(await exported(context)).toMatchObject({ problems: [], limits: [] });
  await field(MAX_ITEMS);
  const over = await exported(context);
  expect(over.limits).toEqual(["items"]);
  expect(over.problems).toEqual([{ path: "draft", problem: expect.stringContaining(`It makes ${MAX_ITEMS + 1} items`) }]);

  await call(router.agents.create, { name: "Long", harnessId, systemPrompt: "long words ".repeat(7000) }, { context });
  expect((await exported(context)).limits).toEqual(["items", "bytes"]);
  const { id } = (await call(router.agents.list, undefined, { context }))[0]!;
  expect((await exported(context, [id])).limits).toEqual(["bytes"]);
});

test("only a manager exports, which writes one Audit row of counts and changes nothing else", async () => {
  const { context: owner, harnessId } = await workspace();
  await apply(owner, rich, harnessId);
  const mia = { ...(await personContext(owner, "mia", "manager")), tools: owner.tools };
  const pat = { ...(await personContext(owner, "pat", "member")), tools: owner.tools };
  const rows = () => owner.db.select().from(audit);
  const before = (await rows()).length;
  await expect(exported(pat)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await rows()).toHaveLength(before);
  const result = await exported(mia);
  expect(await rows()).toHaveLength(before + 1);
  const [row] = await owner.db.select().from(audit).where(eq(audit.action, "setup.exported"));
  expect(row).toMatchObject({ actor: { type: "user", userId: "mia" }, resourceType: "workspace", resourceId: owner.workspaceId });
  expect(row!.details).toEqual({
    tables: 3,
    tools: 3,
    agents: 2,
    triggers: 8,
    workflows: 2,
    leftBehind: result.leftBehind.reduce((n, l) => n + l.names.length, 0),
    flagged: 0,
  });
});
