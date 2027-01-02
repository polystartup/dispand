import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { z } from "zod";
import { ensureAssistant } from "../agents/builtin.ts";
import { FIELD_TYPES } from "../data/fields.ts";
import type { TableView } from "../data/tables.ts";
import { agents, audit, pages, pageVersions, type ProposalItem, tools, workspaceSettings } from "../db/schema.ts";
import { MAX_ITEMS, resolveRefs } from "../platform/proposals.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { newId } from "../ids.ts";
import { MAX_NOTES, previewDraft, SetupDraft } from "./setup-draft.ts";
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

const exported = (context: object, pick?: string[], download?: boolean): Promise<SetupExport> =>
  call(router.plugins.exportSetup, { business: "Acme Law", ...(pick ? { pick } : {}), ...(download ? { download } : {}) }, { context: context as never });
/** The note a tool by URL carries: the file holds its address's origin only. */
const addressNote = (name: string) => `“${name}” arrives with only the start of its address: enter its full address on its page under Tools`;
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
  tools: [{ name: "Case law", url: "https://case-law.example/mcp", transport: "streamable-http" }],
  agents: [
    {
      name: "Research",
      description: "Finds case law.",
      systemPrompt: "Find case law.",
      tools: ["catalog:github", "Case law"],
      consultMode: "auto",
      canWait: false,
    },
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
  // The same items, but a tool by URL comes with its address's origin only (and a note to enter the rest).
  expect(itemsOf(result.draft)).toEqual(itemsOf({ ...rich, tools: rich.tools.map((t) => ({ ...t, url: new URL(t.url).origin })) }));
  expect(result.draft.notes).toContain(addressNote("Case law"));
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

test("a trigger held here arrives off: what reaches it would otherwise start its agent at once", async () => {
  const { context, harnessId } = await workspace();
  const { a } = await secondWorkspace(context);
  await apply(a, rich, harnessId);
  const research = (await call(router.agents.list, undefined, { context: a })).find((x) => x.name === "Research");
  const weekly = (await call(router.triggers.list, { agentId: research!.id }, { context: a })).find((t) => t.name === "Weekly");
  await call(router.triggers.hold, { id: weekly!.id }, { context: a });
  expect((await exported(a)).draft.triggers.find((t) => t.name === "Weekly")).toMatchObject({ enabled: false });
});

test("nothing private goes out: what a draft doesn't carry is left behind by name", async () => {
  const { context: owner } = await workspace();
  await personContext(owner, "zelda", "member");
  await call(router.workspace.createTeam, { name: "Payroll", people: ["zelda"] }, { context: owner });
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
  await db.insert(pages).values({ id: "page_1", workspaceId, ownerId: null, title: "Overview", access: "workspace" });
  // Built: a page counts as one when it has a version.
  await db.insert(pageVersions).values({ pageId: "page_1", version: 1, code: "<p>", powers: {}, agentId: agent.id, approvedBy: owner.ownerId });

  const result = await exported(owner);
  expect(result.problems).toEqual([]);
  // A tool by URL goes with its address's origin, and no header or key.
  expect(result.draft.tools).toEqual([{ name: "Billing", url: "https://billing.example", transport: "streamable-http" }]);
  expect(result.draft.agents).toMatchObject([{ name: "Clerk", tools: ["Billing", "catalog:gmail"], consults: [], escalateMode: "whitelist" }]);
  expect(leftBehind(result)).toEqual({
    signIns: ["Billing", "Gmail", "Other mailbox"],
    addresses: ["Billing"],
    urlTools: ["Unused"],
    consults: ["Clerk → Stem"],
    escalations: ["Clerk"],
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
    teams: ["Payroll"],
    harnesses: ["Models", "Elsewhere", "Elsewhere"],
  });

  expect(leftBehind(result).stem).toEqual(expect.arrayContaining(["Chat", "Review the workspace"]));

  const text = JSON.stringify(result.draft);
  const words = [
    "/mcp",
    "apiKey",
    "x-auth",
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
  expect(result.flags).toEqual([0, 1].map((i) => ({ path: `agents.${i}.systemPrompt`, kind: "key" })));
  expect(result.draft.agents.map((a) => a.systemPrompt)).toEqual(prompts);
});

test("a tool by URL goes out with its address's origin only, whatever the rest holds; an unticked one stays behind", async () => {
  const { context, harnessId } = await workspace();
  const add = (name: string, url: string, headers: Record<string, string> = {}) =>
    call(router.tools.create, { name, url, transport: "streamable-http", headers }, { context });
  // Short, letters-only words where vendors put a credential: no rule could tell them from a plain path.
  const byUrl = [
    await add("Path", "https://path.example/hooks/qzvkwpml/mcp"),
    await add("Port", "http://port.example:8443/v1/plmokn"),
    await add("Header", "https://header.example/mcp", { "x-xvbnrt": "wqazsx" }),
    await add("Fragment", "https://fragment.example/mcp#ujmyhn"),
    // Sealed: stored without its key, under a template of its address.
    await add("Sealed", "https://sealed.example/mcp?key=edcrfv"),
  ];
  const { id } = await call(router.agents.create, { name: "Clerk", harnessId, systemPrompt: "Work.", toolIds: byUrl.map((t) => t.id) }, { context });
  const hook = await call(router.triggers.create, { agentId: id, name: "Hook", instructions: "Go.", config: { kind: "webhook" } } as never, { context });
  const { path } = await call(router.triggers.replaceUrl, { id: hook.id }, { context });

  const result = await exported(context, undefined, true);
  const origins = ["https://path.example", "http://port.example:8443", "https://header.example", "https://fragment.example", "https://sealed.example"];
  expect(result).toMatchObject({ problems: [], flags: [] });
  expect(result.draft.tools.map((t) => t.url)).toEqual(origins);
  expect(result.draft.agents).toMatchObject([{ tools: byUrl.map((t) => t.name) }]);
  expect(result.items.flatMap((i) => (i.url === undefined ? [] : [i.url]))).toEqual(origins);
  expect(leftBehind(result)).toMatchObject({ addresses: byUrl.map((t) => t.name), webhooks: ["Hook"] });
  expect(result.draft.notes).toEqual(byUrl.map((t) => addressNote(t.name)));
  const everything = JSON.stringify([result, await context.db.select().from(audit)]);
  for (const word of ["qzvkwpml", "plmokn", "xvbnrt", "wqazsx", "ujmyhn", "edcrfv", "/mcp", path]) expect(everything, word).not.toContain(word);

  const unticked = await exported(context, [id]);
  expect(unticked).toMatchObject({ problems: [], draft: { tools: [], agents: [{ tools: [] }] } });
  expect(leftBehind(unticked).urlTools).toEqual(byUrl.map((t) => t.name));

  // The host goes as written, which the manager reads in full: highlighted when it looks like a key.
  const host = await add("Host", `https://${"a1b2c3d4".repeat(4)}.host.example/mcp`);
  await call(router.agents.create, { name: "Hosted", harnessId, systemPrompt: "Work.", toolIds: [host.id] }, { context });
  expect((await exported(context)).flags).toEqual([{ path: `tools.${byUrl.length}.url`, kind: "key" }]);
});

test("a key in base64 is flagged, and so is a row's id inside a text; a choice's id never is", async () => {
  const { context, harnessId } = await workspace();
  // Each run between two of +, / and = is short: only the whole reads as a key.
  const systemPrompt = "Use a1B2c3D4+e5F6g7H8/a1B2c3D4+e5F6g7H8== to sign in.";
  const row = newId("row");
  const prompts = [systemPrompt, `Start from https://dispand.example/tables/clients/${row}, whose {{find.row_id}} it is.`, `${systemPrompt} See ${row}.`];
  for (const [i, prompt] of prompts.entries())
    await call(router.agents.create, { name: `Agent ${i}`, harnessId, systemPrompt: prompt, bundles: ["data"] }, { context });
  const table = await call(router.tables.create, { name: "Matters" }, { context });
  const choice = "0b9c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3";
  await call(router.fields.create, { tableId: table.id, name: "Stage", type: "single-select", choices: [{ id: choice, label: "Open" }] }, { context });
  const result = await exported(context);
  expect(JSON.stringify(result.draft.tables)).toContain(choice);
  expect(result.flags).toEqual([
    { path: "agents.0.systemPrompt", kind: "key" },
    { path: "agents.1.systemPrompt", kind: "row" },
    { path: "agents.2.systemPrompt", kind: "key" },
  ]);
});

test("a poll's arguments are a person's own: an id among them that looks like a key is flagged", async () => {
  const { context, harnessId } = await workspace();
  const key = `sk-${"abcDEF".repeat(6)}`;
  const arguments_ = { query: "in:inbox", choices: [{ id: key }] };
  await apply(
    context,
    { ...rich, triggers: rich.triggers.map((t) => (t.name === "Mail" ? { ...t, config: { ...t.config, arguments: arguments_ } } : t)) },
    harnessId,
  );
  const { draft, flags } = await exported(context);
  const at = draft.triggers.findIndex((t) => t.name === "Mail");
  expect(flags).toEqual([{ path: `triggers.${at}.config.arguments.choices.0.id`, kind: "key" }]);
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
  // What goes out changed apart from what doesn't, and both in the file, for whoever loads it.
  const left = leftBehind(result);
  expect(left.rowConditions!.toSorted()).toEqual(["Checked", "One client", "Only it"]);
  expect(left.rowRefs!.toSorted()).toEqual(["Change", "Find"]);
  expect(result.draft.notes!.toSorted()).toEqual([
    "“Change” needs a chosen row, so it stayed behind: make it again here",
    ...["Checked"].map(lostCondition),
    "“Find” needs a chosen row, so it stayed behind: make it again here",
    ...["One client", "Only it"].map(lostCondition),
  ]);
});

const lostCondition = (name: string) => `“${name}” lost a condition on a chosen row, so it arrives off: choose the row again, then turn it on`;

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

test("an action that would be freer there is a line of its own, here and in the file: for an agent, everyone and polls", async () => {
  const o = await office();
  const add = (catalogId: string, name?: string) => call(router.tools.addFromCatalog, { catalogId, ...(name ? { name } : {}) }, o.at);
  const [mail, second, code] = [await add("microsoft-mail", "Support mailbox"), await add("microsoft-mail"), await add("github")];
  const byUrl = await call(router.tools.add, { name: "Case law", url: "https://case-law.example/mcp", transport: "streamable-http" }, o.at);
  const inputSchema = { type: "object", properties: { to: { type: "string" } } };
  const listed = ["read", "write"].map((name) => ({ name, description: "", inputSchema, ...(name === "read" ? { readOnly: true } : {}) }));
  await o.context.db
    .update(tools)
    .set({ actions: listed as never })
    .where(eq(tools.id, byUrl.id));
  const agent = await o.agent("Billing", { toolIds: [mail.id, code.id, byUrl.id] });
  const other = await o.agent("Sales", { toolIds: [second.id] });
  expect(leftBehind(await exported(o.context))).toMatchObject({ renamedTools: ["Support mailbox (Microsoft mail)"] });
  expect(leftBehind(await exported(o.context))).not.toHaveProperty("permissions");
  expect((await exported(o.context)).draft.notes).toEqual([addressNote("Case law")]);

  const set = (agentId: string, toolId: string, action: string, permission: "run" | "ask" | "off") =>
    call(router.agents.setToolPermission, { agentId, toolId, action, permission }, o.at);
  await set(agent.id, mail.id, "send_message", "off");
  await set(agent.id, mail.id, "create_draft", "ask");
  await set(agent.id, code.id, "get_me", "off");
  // A tool by URL with no key: a read-only action runs by default there, so its Ask is freer too.
  await set(agent.id, byUrl.id, "read", "ask");
  await set(agent.id, byUrl.id, "write", "off");
  // The entry's second tool is the same one there.
  await set(other.id, second.id, "get_message", "off");
  // Stricter there: nothing to say.
  await set(agent.id, code.id, "issue_write", "run");
  await call(router.tools.setPollable, { id: mail.id, action: "get_message", allowed: true }, o.at);
  await call(router.tools.setPollable, { id: mail.id, action: "search_messages", allowed: false }, o.at);
  await call(router.tools.setActionEnabled, { toolId: code.id, action: "search_code", enabled: false }, o.at);
  const lines = [
    "create_draft of Microsoft mail was Ask for Billing: set it again",
    "get_me of GitHub was Off for Billing: set it again",
    "get_message of Microsoft mail was Off for Sales: set it again",
    "read of Case law was Ask for Billing: set it again",
    "search_code of GitHub was Off for the whole workspace: set it again",
    "search_messages of Microsoft mail was Off for polls: set it again",
    "send_message of Microsoft mail was Off for Billing: set it again",
    "write of Case law was Off for Billing: set it again",
  ];
  const result = await exported(o.context);
  expect(result.problems).toEqual([]);
  expect(leftBehind(result).permissions!.toSorted()).toEqual(lines);
  expect(result.draft.notes!.toSorted()).toEqual([...lines, addressNote("Case law")]);
  expect(result.loosened).toHaveLength(lines.length);
  // An agent left out takes its lines with it.
  expect(leftBehind(await exported(o.context, [other.id, second.id])).permissions).toEqual([lines[2]]);

  // Limits stay behind too: what "never when" refuses here would ask or run there.
  const limited = (await call(router.agents.toolAsk, { id: agent.id }, o.at)).find((t) => t.toolId === byUrl.id)!.actions.find((a) => a.name === "read")!;
  const neverWhen = [{ argument: "to", operator: "endsWith" as const, value: "@example.com" }];
  await call(
    router.agents.setToolLimits,
    { agentId: agent.id, toolId: byUrl.id, action: "read", schema: limited.limits!.schema, runWhen: [], neverWhen },
    o.at,
  );
  expect(leftBehind(await exported(o.context)).permissions!.toSorted()).toEqual(
    [...lines, "read of Case law had limits that refuse calls for Billing: set them again"].toSorted(),
  );
});

/** What each stored choice below is about: an action its server still lists, one it no longer does, and one it lists under another name now. */
const LISTINGS: [string, (action: string) => string[]][] = [
  ["listed", (action) => [action]],
  ["no longer listed", () => ["another"]],
  ["renamed", (action) => [`${action}_v2`]],
];

test.each(LISTINGS)("a stored choice that would end up freer is a line, whatever its server lists now: %s", async (_, listing) => {
  const o = await office();
  const { db } = o.context;
  const mail = await call(router.tools.addFromCatalog, { catalogId: "microsoft-mail" }, o.at);
  const byUrl = await call(router.tools.add, { name: "Case law", url: "https://case-law.example/mcp", transport: "streamable-http" }, o.at);
  const action = (name: string) => ({ name, description: "", inputSchema: { type: "object" } });
  const lists = (id: string, names: string[]) =>
    db
      .update(tools)
      .set({ actions: names.map(action) as never })
      .where(eq(tools.id, id));
  await lists(byUrl.id, ["write", "file"]);
  const [off, ask] = [await o.agent("Intake", { toolIds: [mail.id, byUrl.id] }), await o.agent("Billing", { toolIds: [mail.id, byUrl.id] })];
  const set = (agentId: string, toolId: string, name: string, permission: "ask" | "off") =>
    call(router.agents.setToolPermission, { agentId, toolId, action: name, permission }, o.at);
  for (const name of ["send_message", "create_draft", "search_messages"]) {
    await set(off.id, mail.id, name, "off");
    await set(ask.id, mail.id, name, "ask");
  }
  await set(off.id, byUrl.id, "write", "off");
  await set(ask.id, byUrl.id, "write", "ask");
  await call(router.tools.setPollable, { id: mail.id, action: "search_messages", allowed: false }, o.at);
  await call(router.tools.setActionEnabled, { toolId: mail.id, action: "get_attachment", enabled: false }, o.at);
  await call(router.tools.setActionEnabled, { toolId: byUrl.id, action: "file", enabled: false }, o.at);
  await lists(mail.id, ["search_messages", "get_message", "get_attachment", "create_draft", "send_message"].flatMap(listing));
  await lists(byUrl.id, ["write", "file"].flatMap(listing));

  const result = await exported(o.context);
  // Not the Ask of send_message, nor of an action of the tool by URL: each asks there too.
  const lines = [
    "create_draft of Microsoft mail was Ask for Billing: set it again",
    "create_draft of Microsoft mail was Off for Intake: set it again",
    "file of Case law was Off for the whole workspace: set it again",
    "get_attachment of Microsoft mail was Off for the whole workspace: set it again",
    "search_messages of Microsoft mail was Ask for Billing: set it again",
    "search_messages of Microsoft mail was Off for Intake: set it again",
    "search_messages of Microsoft mail was Off for polls: set it again",
    "send_message of Microsoft mail was Off for Intake: set it again",
    "write of Case law was Off for Intake: set it again",
  ];
  expect(result.problems).toEqual([]);
  expect(leftBehind(result).permissions!.toSorted()).toEqual(lines);
  expect(result.draft.notes!.toSorted()).toEqual([...lines, addressNote("Case law")]);
});

test("a table only managers open goes as an ordinary one, and stays behind as managers only, to set again", async () => {
  const o = await office();
  const salaries = await o.table("Salaries");
  await o.table("Clients");
  await call(router.tables.setManagersOnly, { id: salaries.id, managersOnly: true }, o.at);
  const result = await exported(o.context);
  expect(result.draft.tables.map((t) => t.name).toSorted()).toEqual(["Clients", "Salaries"]);
  expect(leftBehind(result).managersOnly).toEqual(["Salaries"]);
});

test("an agent's Off on an action turned off for the whole workspace is a line of its own", async () => {
  const o = await office();
  const mail = await call(router.tools.addFromCatalog, { catalogId: "microsoft-mail" }, o.at);
  const { id } = await o.agent("Intake", { toolIds: [mail.id] });
  await call(router.agents.setToolPermission, { agentId: id, toolId: mail.id, action: "send_message", permission: "off" }, o.at);
  await call(router.tools.setActionEnabled, { toolId: mail.id, action: "send_message", enabled: false }, o.at);
  expect(leftBehind(await exported(o.context)).permissions).toEqual([
    "send_message of Microsoft mail was Off for Intake: set it again",
    "send_message of Microsoft mail was Off for the whole workspace: set it again",
  ]);
});

test("polls nobody chose for are no line, whichever of the entry's reads the server lists", async () => {
  const o = await office();
  const code = await call(router.tools.addFromCatalog, { catalogId: "github" }, o.at);
  await o.context.db
    .update(tools)
    .set({ actions: [{ name: "get_me", description: "", inputSchema: { type: "object" } }] })
    .where(eq(tools.id, code.id));
  await o.agent("Clerk", { toolIds: [code.id] });
  expect(pollLines(await exported(o.context))).toEqual([]);
  // A choice made since holds for every read the entry declares.
  await call(router.tools.setPollable, { id: code.id, action: "get_me", allowed: true }, o.at);
  expect(pollLines(await exported(o.context))).toContain("search_code of GitHub was Off for polls: set it again");
});
const pollLines = (out: SetupExport) => (leftBehind(out).permissions ?? []).filter((line) => line.includes("polls"));

test("a file holds at most the notes its reader takes, the last saying how many more there were", async () => {
  const o = await office();
  const mail = await call(router.tools.addFromCatalog, { catalogId: "gmail" }, o.at);
  const named = "a".repeat(100);
  const action = "b".repeat(200);
  const actions = Array.from({ length: MAX_NOTES + 5 }, (_, i) => ({ name: `${action.slice(3)}${100 + i}`, description: "", inputSchema: { type: "object" } }));
  await o.context.db
    .update(tools)
    .set({ actions: actions as never, disabled: actions.map((a) => a.name) })
    .where(eq(tools.id, mail.id));
  await o.agent(named, { toolIds: [mail.id] });
  const { draft, problems } = await exported(o.context);
  expect(problems).toEqual([]);
  expect(draft.notes).toHaveLength(MAX_NOTES);
  expect(draft.notes!.at(-1)).toBe("6 more notes didn't fit in this file");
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
  expect(leftBehind(result).renamedTriggers).toEqual(["Chat → Chat (2)"]);
});

test("a tool by URL named as a catalog tool that comes back under its own name is a problem, and can be left out", async () => {
  const o = await office();
  const code = await call(router.tools.addFromCatalog, { catalogId: "github", name: "GitHub work" }, o.at);
  const byUrl = await call(router.tools.add, { name: "GitHub", url: "https://github-tools.example/mcp", transport: "streamable-http" }, o.at);
  const { id } = await o.agent("Clerk", { toolIds: [code.id, byUrl.id] });
  expect((await exported(o.context)).problems).toEqual([
    { path: "tools.0.name", problem: "The catalog's “GitHub” comes under that name too: give this one another" },
  ]);
  const result = await exported(o.context, [id, code.id]);
  expect(result.problems).toEqual([]);
  const { b } = await secondWorkspace(o.context);
  await apply(b, result.draft, await harness(b));
});

test("what the draft's reader would refuse with no way out stays behind by name: a kept name, a deleted field, a parent made ordinary", async () => {
  const o = await office();
  const [kept, clients, matters] = [await o.table("Interaction"), await o.table("Clients"), await o.table("Matters")];
  await call(router.tables.setPrimitive, { id: matters.id, primitive: true, parent: { tableId: clients.id, required: true } }, o.at);
  const stage = await o.field(matters.id, "Stage", "text");
  const { id } = await o.agent("Clerk");
  const watch = (tableId: string, more: object = {}) => ({ kind: "primitive", tableId, operations: ["updated"], ...more });
  await o.trigger(id, "On kept name", watch(kept.id));
  // Off: a field can't go, nor a table become ordinary, while a trigger that is on watches it.
  await o.trigger(id, "On deleted field", watch(matters.id, { fields: [stage] }), { enabled: false });
  await o.trigger(id, "On matters", watch(matters.id));
  await o.trigger(id, "On clients", watch(clients.id), { enabled: false });
  await o.workflow("Stage it", {
    type: "data",
    action: "create-row",
    tableId: matters.id,
    inputs: [{ fieldId: stage, source: { type: "value", value: "Open" } }],
  });
  await call(router.fields.delete, { id: stage }, o.at);
  await call(router.tables.setPrimitive, { id: clients.id, primitive: false }, o.at);

  const result = await exported(o.context);
  expect(result.problems).toEqual([]);
  expect(result.draft.triggers.map((t) => t.name)).toEqual(["On matters"]);
  expect(leftBehind(result).remake!.toSorted()).toEqual(["Matters → Clients", "On clients", "On deleted field", "On kept name", "Stage it"]);
  expect(result.draft.tables.find((t) => t.name === "Matters")).not.toHaveProperty("parent");
  const { b } = await secondWorkspace(o.context);
  await apply(b, result.draft, await harness(b));
});

type Kind = SetupExport["leftBehind"][number]["kind"];
/**
 * Where each field a reader returns goes: into the draft, or a kind of `leftBehind`; or why it is no setting, or a grant only a
 * person gives on the agent's page (`person`), which a setup never carries: there it starts off.
 */
type Fate = "draft" | Kind | { not: "id" | "derived" | "history" | "person" };
const [ID, DERIVED, HISTORY, PERSON] = [{ not: "id" }, { not: "derived" }, { not: "history" }, { not: "person" }] as const;
type Of<P extends (...args: never[]) => unknown> = Awaited<ReturnType<P>>;

const FATES = {
  agent: {
    ...{ id: ID, ownerId: ID, builtIn: "stem", plugin: "plugins", template: "plugins", leftOut: DERIVED, access: "people", yours: DERIVED, edits: DERIVED },
    ...{ name: "draft", description: "draft", systemPrompt: "draft", extraInstructions: "draft", bundles: "draft", selfLearning: "draft", dataTables: "draft" },
    ...{ consultMode: "draft", escalateMode: "draft", preferAgents: "draft", consults: "consults", escalations: "escalations" },
    ...{ harnessId: "harnesses", model: "models", effort: "models", modelRule: "models", skills: "skills", tools: "urlTools", canWait: "draft" },
    pushDefaultBranch: PERSON,
    // A person sets it on the agent's page there: an agent made from a draft keeps asking after a consult steers it.
    keepsOwnSettings: PERSON,
  } satisfies Record<keyof Of<typeof getAgent>, Fate>,
  permission: { toolId: ID, name: DERIVED, actions: "permissions" } satisfies Record<keyof Of<typeof getPermissions>[number], Fate>,
  trigger: {
    ...{ id: ID, agentId: "draft", plugin: "plugins", overridden: DERIVED, edits: DERIVED, name: "renamedTriggers", kind: "draft", enabled: "draft" },
    ...{ instructions: "draft", concurrency: "draft", rateCap: "draft", config: "rowConditions", doneWhen: "rowConditions" },
    ...{ owner: "people", workspaceKey: "workspaceKeys", changedBy: HISTORY, nextFireAt: DERIVED, waitingForBudget: DERIVED },
    ...{ tryRefused: DERIVED, conditionProblem: "remake", doneWhenProblem: "remake", webhookUrlAt: "webhooks", webhookSignature: "webhooks" },
    ...{ lastFires: HISTORY, lastPolls: HISTORY, lastDeliveries: HISTORY, webhookFiltered: HISTORY, lastEvents: HISTORY, updatedAt: HISTORY },
    ...{ heldAt: "draft", heldBy: HISTORY, waiting: DERIVED, oldestWaiting: DERIVED, waitsFor: DERIVED },
    ...{ access: "people", information: DERIVED, withoutAccount: DERIVED, drops: DERIVED },
  } satisfies Record<keyof Of<typeof getTriggers>[number], Fate>,
  table: { id: ID, name: "draft", primitive: "draft", fields: "nameField", parent: "remake", managersOnly: "managersOnly" } satisfies Record<
    keyof Of<typeof getTable>,
    Fate
  >,
  field: {
    ...{ id: ID, tableId: ID, name: "draft", type: "draft", choices: "draft", position: "draft", referencesTableId: "draft" },
  } satisfies Record<keyof Of<typeof getTable>["fields"][number], Fate>,
  listedTable: {
    ...{ id: ID, name: "draft", primitive: "draft", plugin: "plugins", rowCount: "rows", updatedAt: HISTORY, managersOnly: "managersOnly" },
  } satisfies Record<keyof Of<typeof getTables>[number], Fate>,
  tool: {
    ...{ id: ID, name: "renamedTools", kind: "tools", catalogId: "draft", url: "addresses", urlSet: DERIVED, transport: "draft" },
    ...{ headerNames: "signIns", auth: "signIns", oauthStatus: "signIns", enteredClientId: "signIns", providedClient: DERIVED },
    ...{ signIn: "signIns", signInPath: DERIVED, reviewed: DERIVED, overridden: DERIVED, plugin: "plugins", pluginServer: "tools" },
    ...{ actions: DERIVED, actionsError: DERIVED, actionsLeftOut: DERIVED, refreshedAt: HISTORY, disabled: "permissions" },
    ...{ signInMode: "signIns", mine: "signIns", people: "signIns", connectedByMe: DERIVED },
    ...{ serverName: DERIVED, everConnected: DERIVED, needsAddress: DERIVED, askToSignIn: DERIVED },
    ...{ runnerId: "tools", runnerTool: "tools", createdAt: HISTORY },
  } satisfies Record<keyof Of<typeof getTools>[number], Fate>,
  polled: {
    ...{ name: DERIVED, readOnly: DERIVED, allowed: "permissions", askedBy: DERIVED, pollable: DERIVED, disabled: "permissions" },
  } satisfies Record<keyof Of<typeof getPolled>[number], Fate>,
  workflow: {
    ...{
      id: ID,
      name: "draft",
      access: "people",
      version: HISTORY,
      def: "rowRefs",
      updatedAt: HISTORY,
      archived: DERIVED,
      schedule: "draft",
      fires: HISTORY,
      edits: DERIVED,
    },
  } satisfies Record<keyof Of<typeof getWorkflow>, Fate>,
  schedule: {
    ...{ enabled: "draft", nextFireAt: DERIVED, workspaceKey: "workspaceKeys", owner: "people", changedBy: HISTORY, waitsFor: DERIVED },
  } satisfies Record<keyof NonNullable<Of<typeof getWorkflow>["schedule"]>, Fate>,
  settings: {
    workspaceId: ID,
    checkpoint: "workspaceSettings",
    strictPermissions: "workspaceSettings",
    budgetTimeZone: "workspaceSettings",
    releaseNotesBy: "workspaceSettings",
  } satisfies Record<keyof typeof workspaceSettings.$inferSelect, Fate>,
};
const getAgent = (o: Office, id: string) => call(router.agents.get, { id }, o.at);
const getPermissions = (o: Office, id: string) => call(router.agents.toolAsk, { id }, o.at);
const getTriggers = (o: Office, agentId: string) => call(router.triggers.list, { agentId }, o.at);
const getTable = (o: Office, id: string) => call(router.tables.get, { id }, o.at);
const getTables = (o: Office) => call(router.tables.list, undefined, o.at);
const getTools = (o: Office) => call(router.tools.list, undefined, o.at);
const getPolled = (o: Office, id: string) => call(router.tools.pollable, { id }, o.at);
const getWorkflow = (o: Office, id: string) => call(router.workflows.get, { id }, o.at);
type Office = Awaited<ReturnType<typeof office>>;

test("every field of what is exported goes into the draft or is listed as left behind: a new one is decided here", async () => {
  const o = await office();
  const { db, workspaceId } = o.context;
  const table = await o.table("Clients");
  const mail = await call(router.tools.addFromCatalog, { catalogId: "gmail" }, o.at);
  const rule = { v: 1, class: ["frontier"], provider: [], billing: [], harness: [] };
  const plain = await o.agent("Plain");
  const agent = await o.agent("Tuned", { toolIds: [mail.id], model: "special-model" });
  const tagged = await o.agent("Tagged");
  const eager = await o.agent("Eager");
  await db
    .update(agents)
    .set({ modelRule: rule as never })
    .where(eq(agents.id, tagged.id));
  await db.update(agents).set({ effort: "high" }).where(eq(agents.id, eager.id));
  const cron = { cron: "0 9 * * 1", timezone: "UTC" };
  await o.trigger(agent.id, "Weekly", { kind: "schedule", ...cron }, { workspaceKey: true });
  await o.trigger(agent.id, "Own key", { kind: "schedule", ...cron });
  await o.trigger(agent.id, "New", { kind: "primitive", tableId: table.id, operations: ["created"], conditions: [{ fieldId: table.nameId, op: "not-empty" }] });
  await o.trigger(agent.id, "Check", { kind: "manual", placement: "button" }, { doneWhen: { wroteIn: table.id } });
  await o.trigger(agent.id, "Hook", { kind: "webhook" });
  const def = {
    trigger: { type: "schedule", field: { id: "t", key: "night", type: "schedule", label: "Night", ...cron } },
    steps: [{ id: "a", key: "sum", type: "agent", name: "Sum up", agentId: agent.id, prompt: "Sum up." }],
    edges: [{ from: "t", to: "a" }],
  };
  const nightly = await call(router.workflows.save, { name: "Nightly", def, workspaceKey: true } as never, o.at);
  await db.insert(workspaceSettings).values({ workspaceId, strictPermissions: true, checkpoint: 7, budgetTimeZone: "Europe/Paris" });

  const [settings] = await db.select().from(workspaceSettings);
  const workflow = await getWorkflow(o, nightly.id);
  const read: Record<keyof typeof FATES, object[]> = {
    agent: [await getAgent(o, plain.id), await getAgent(o, agent.id), await getAgent(o, eager.id)],
    permission: await getPermissions(o, agent.id),
    trigger: await getTriggers(o, agent.id),
    table: [await getTable(o, table.id)],
    field: (await getTable(o, table.id)).fields,
    listedTable: await getTables(o),
    tool: await getTools(o),
    polled: await getPolled(o, mail.id),
    workflow: [workflow],
    schedule: [workflow.schedule!],
    settings: [settings!],
  };
  for (const [reader, rows] of Object.entries(read)) {
    const fields = new Set(rows.flatMap((r) => Object.keys(r)));
    expect(fields.size, reader).toBeGreaterThan(0);
    const decided = Object.keys(FATES[reader as keyof typeof FATES]);
    expect(
      [...fields].filter((f) => !decided.includes(f)),
      `${reader}: a field nobody decided on`,
    ).toEqual([]);
  }

  const result = await exported(o.context);
  expect(result.problems).toEqual([]);
  expect(leftBehind(result)).toMatchObject({
    models: ["Tuned", "Tagged", "Eager"],
    workspaceKeys: ["Weekly", "Nightly"],
    workspaceSettings: ["strictPermissions", "checkpoint", "budgetTimeZone"],
  });
  // On here, off there.
  expect(workflow.schedule).toMatchObject({ enabled: true });
  expect(result.draft.workflows).toMatchObject([{ name: "Nightly", enabled: false }]);
});

/**
 * What each free value a draft may hold is, by its path: a new one is decided here. `address` the file holds the origin of only;
 * `text` a person's own, shown in full under Text that goes out and checked for what looks like a key; `name` an item's name or a
 * name that points at one; `chosen` one of the values Dispand offers; `id` made by the app.
 */
const DRAFT_VALUES: Record<"address" | "text" | "name" | "chosen" | "id", string> = {
  address: "tools.*.url",
  text: [
    "business notes.* agents.*.description agents.*.systemPrompt pages.*.purpose pages.*.title tables.*.fields.*.choices.*.label",
    "triggers.*.instructions triggers.*.config.arguments.{} triggers.*.config.conditions.*.value triggers.*.doneWhen.rowMeets.*.value",
    "triggers.*.config.continuation.argument triggers.*.config.continuation.path triggers.*.config.continuation.query",
    "triggers.*.config.cron triggers.*.config.timezone triggers.*.config.idPath triggers.*.config.itemsPath triggers.*.config.filterFields.*",
    "workflows.*.def.steps.*.prompt workflows.*.def.steps.*.operand workflows.*.def.steps.*.filters.*.value.value",
    "workflows.*.def.steps.*.inputs.*.source.value workflows.*.def.steps.*.rowId.value workflows.*.def.trigger.field.cron",
    "workflows.*.def.trigger.field.label workflows.*.def.trigger.field.prompt workflows.*.def.trigger.field.timezone",
  ].join(" "),
  name: [
    "agents.*.name agents.*.consults.*.agent agents.*.tables.* agents.*.tools.* agents.*.communitySkills.*.repository",
    "agents.*.communitySkills.*.skill pages.*.tables.* pages.*.powers.addRows.* pages.*.powers.changeRows.* pages.*.powers.changeTables.*",
    "pages.*.powers.deleteRows.* pages.*.powers.deleteTables.* pages.*.powers.read.* tables.*.name tables.*.fields.*.name",
    "tables.*.fields.*.references tables.*.parent.field tools.*.name triggers.*.name triggers.*.agent triggers.*.config.action",
    "triggers.*.config.catalog triggers.*.config.server triggers.*.config.table triggers.*.config.fields.* triggers.*.config.conditions.*.fieldId",
    "triggers.*.doneWhen.rowMeets.*.fieldId triggers.*.doneWhen.wroteIn workflows.*.name workflows.*.def.steps.*.name",
    "workflows.*.def.steps.*.agentId workflows.*.def.steps.*.tableId workflows.*.def.steps.*.toolId workflows.*.def.steps.*.filters.*.fieldId",
    "workflows.*.def.steps.*.inputs.*.fieldId workflows.*.def.steps.*.inputs.*.param workflows.*.def.steps.*.filters.*.value.name",
    "workflows.*.def.steps.*.inputs.*.source.name workflows.*.def.steps.*.list.name workflows.*.def.steps.*.rowId.name",
    "workflows.*.def.steps.*.value.name workflows.*.def.trigger.field.agentId",
  ].join(" "),
  chosen: [
    "agents.*.tables agents.*.bundles.* agents.*.selfLearning.* agents.*.consultMode agents.*.escalateMode agents.*.harness tables.*.fields.*.type",
    "tools.*.transport triggers.*.concurrency triggers.*.config.kind triggers.*.config.operations.* triggers.*.config.placement",
    "triggers.*.config.conditions.*.op triggers.*.doneWhen.rowMeets.*.op workflows.*.def.edges.*.branch workflows.*.def.steps.*.action",
    "workflows.*.def.steps.*.type workflows.*.def.steps.*.op workflows.*.def.steps.*.filters.*.op workflows.*.def.steps.*.filters.*.value.type",
    "workflows.*.def.steps.*.inputs.*.source.type workflows.*.def.steps.*.list.type workflows.*.def.steps.*.rowId.type",
    "workflows.*.def.steps.*.value.type workflows.*.def.trigger.type workflows.*.def.trigger.field.type",
  ].join(" "),
  id: [
    "tables.*.fields.*.choices.*.id workflows.*.def.edges.*.from workflows.*.def.edges.*.to workflows.*.def.steps.*.id",
    "workflows.*.def.steps.*.key workflows.*.def.steps.*.loopId workflows.*.def.steps.*.filters.*.value.nodeId",
    "workflows.*.def.steps.*.inputs.*.source.nodeId workflows.*.def.steps.*.list.nodeId workflows.*.def.steps.*.rowId.nodeId",
    "workflows.*.def.steps.*.value.nodeId workflows.*.def.trigger.field.id workflows.*.def.trigger.field.key",
  ].join(" "),
};

/** The path of each text, or value of any type, a draft may hold: `*` an array's item, `{}` an object's key. */
function freeValues(): string[] {
  const schema = z.toJSONSchema(SetupDraft, { io: "input", unrepresentable: "any" }) as JsonNode;
  const out = new Set<string>();
  const walk = (node: JsonNode | boolean | undefined, path: string[]): void => {
    if (node === undefined || node === false) return;
    if (node === true || Object.keys(node).every((k) => k === "description" || k === "default")) return void out.add(path.join("."));
    if (node.$ref) return walk(schema.$defs?.[node.$ref.split("/").pop()!], path);
    if (node.type === "string") out.add(path.join("."));
    for (const inner of [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])]) walk(inner, path);
    for (const [key, inner] of Object.entries(node.properties ?? {})) walk(inner, [...path, key]);
    walk(node.items, [...path, "*"]);
    walk(node.additionalProperties, [...path, "{}"]);
  };
  walk(schema, []);
  return [...out];
}
type JsonNode = {
  $ref?: string;
  $defs?: Record<string, JsonNode>;
  type?: unknown;
  anyOf?: JsonNode[];
  oneOf?: JsonNode[];
  allOf?: JsonNode[];
  properties?: Record<string, JsonNode>;
  items?: JsonNode;
  additionalProperties?: JsonNode | boolean;
};

test("every free value a draft may hold is decided, and the only address is a tool's, of which the file holds the origin", async () => {
  const decided = Object.values(DRAFT_VALUES).flatMap((paths) => paths.split(" "));
  expect(new Set(decided).size, "a path decided twice").toBe(decided.length);
  expect(freeValues().toSorted()).toEqual(decided.toSorted());

  const { context, harnessId } = await workspace();
  await apply(context, rich, harnessId);
  const { draft } = await exported(context);
  expect(draft.tools.length).toBeGreaterThan(0);
  for (const { url } of draft.tools) expect(url).toBe(new URL(url).origin);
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
  // Reading again at each tick writes nothing: only a download does.
  expect(await rows()).toHaveLength(before);
  await exported(mia, undefined, true);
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

test("the items to tick: every exportable item with its id, picked or not, and never what is always left behind", async () => {
  const { context, harnessId } = await workspace();
  await apply(context, rich, harnessId);
  const all = await exported(context);
  expect(all.items.every((i) => i.picked)).toBe(true);
  const count = (kind: string) => all.items.filter((i) => i.kind === kind).length;
  expect([count("table"), count("tool"), count("agent"), count("trigger"), count("workflow")]).toEqual([
    all.draft.tables.length,
    all.draft.tools.length + all.draft.agents.flatMap((a) => a.tools).filter((n) => n.startsWith("catalog:")).length,
    all.draft.agents.length,
    all.draft.triggers.length,
    all.draft.workflows.length,
  ]);
  expect(all.items.flatMap((i) => (i.url === undefined ? [] : [[i.name, i.url]]))).toEqual([["Case law", "https://case-law.example"]]);
  // Stem is never an item.
  expect(all.items.map((i) => i.name)).not.toContain("Stem");
  const agent = all.items.find((i) => i.kind === "agent")!;
  const rest = await exported(
    context,
    all.items.filter((i) => i.id !== agent.id).map((i) => i.id),
  );
  expect(rest.items.map((i) => i.id)).toEqual(all.items.map((i) => i.id));
  // A tool nothing picked uses goes with it.
  expect(rest.items.filter((i) => !i.picked).map((i) => i.id)).toContain(agent.id);
  expect(rest.items.filter((i) => !i.picked).every((i) => i.kind === "agent" || i.kind === "tool")).toBe(true);
});

test("a catalog entry's item goes when any of its tools is used, and a tool by URL is one item with its address's origin", async () => {
  const o = await office();
  const add = (name: string) => call(router.tools.addFromCatalog, { catalogId: "gmail", name }, o.at);
  const [one, two] = [await add("Gmail"), await add("Other mailbox")];
  const byUrl = await call(router.tools.add, { name: "Query", url: "https://query.example/mcp?mode=fast", transport: "streamable-http" }, o.at);
  await o.agent("First", { toolIds: [one.id] });
  const second = await o.agent("Second", { toolIds: [two.id, byUrl.id] });
  const result = await exported(o.context, [one.id, second.id]);
  expect(result.draft.agents).toMatchObject([{ name: "Second", tools: ["catalog:gmail"] }]);
  expect(result.items.filter((i) => i.kind === "tool")).toEqual([
    { id: one.id, kind: "tool", name: "Gmail", picked: true },
    { id: byUrl.id, kind: "tool", name: "Query", picked: false, url: "https://query.example" },
  ]);
});
