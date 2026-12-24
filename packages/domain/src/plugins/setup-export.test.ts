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
    {
      name: "Stage change",
      agent: "Intake",
      instructions: "Close it.",
      rateCap: 5,
      config: {
        kind: "primitive",
        table: "Matters",
        operations: ["updated"],
        fields: ["Stage", "Due"],
        conditions: [
          { fieldId: "Stage", op: "is", value: "closed" },
          { fieldId: "Notes", op: "not-empty" },
        ],
      },
      doneWhen: { wroteIn: "Clients", rowMeets: [{ fieldId: "Notes", op: "contains", value: "Closed" }] },
    },
    {
      name: "Mail",
      agent: "Intake",
      instructions: "Read it.",
      config: { kind: "poll", catalog: "gmail", action: "search_threads", arguments: { query: "after:{{lastPollEpoch}}" }, itemsPath: "threads", idPath: "id" },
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

  await apply(b, result.draft, await harness(b));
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
    tools: ["Other mailbox", "Unused", "Local files"],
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
    triggers: 4,
    workflows: 1,
    leftBehind: result.leftBehind.reduce((n, l) => n + l.names.length, 0),
    flagged: 0,
  });
});
