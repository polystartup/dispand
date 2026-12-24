import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { expect, test } from "vitest";
import { z } from "zod";
import { ShowInput } from "../artifacts/show.ts";
import { MAX_CONSULTS } from "../agents/consults.ts";
import { type EntryManifest, MAX_MARKETPLACE_BYTES } from "../plugins/marketplace.ts";
import { readPlugin } from "../plugins/read-plugin.ts";
import { MAX_REQUIRED_TOOLS, rebaseFiles } from "../skills/procedures.ts";
import { MAX_PAGES } from "../pages/procedures.ts";
import { KEPT_VERSIONS } from "../pages/versions.ts";
import { CELL_LIMITS } from "../data/fields.ts";
import { TRIGGER_KINDS } from "../db/schema.ts";
import { type Message, SayError } from "../messages/index.ts";
import { MAX_ITEM_BYTES } from "../tools/poll.ts";
import { MAX_POLL_ARGUMENTS } from "../triggers/model.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../triggers/webhooks.ts";
import { type MemoryArchive, memoryArchive } from "./entries.ts";
import {
  type ArchiveModel,
  FieldRecord,
  FileRecord,
  ID,
  type Kind,
  KINDS,
  MAX_LINE_BYTES,
  MAX_RECORD_BYTES,
  MAX_RECORD_VALUES,
  MAX_SETUP_BYTES,
  MAX_SETUP_VALUES,
  maxBytes,
  recordsEntry,
  RowRecord,
  SETUP_KINDS,
  type SetupKind,
  TableRecord,
} from "./format.ts";
import { DISTINCT, IDS, inCode } from "./ids.ts";
import { joined } from "./parts.ts";
import { readArchive } from "./read.ts";
import { SETUP, type SetupModel, type SetupRecord } from "./setup.ts";
import { all, decode, each, editManifest, forge, forgeRecord, manifestOf, problems } from "./test-support.ts";
import { writeArchive } from "./write.ts";

const T = (n: number) => `2026-03-0${n}T08:00:00.000Z`;
const SHA = "0123456789abcdef0123456789abcdef01234567";
/** Every secret of the fixture holds it. */
const MARK = "MARKER-do-not-tell";
const HASH = "ab".repeat(32);

const DATA: Omit<ArchiveModel, "rows" | "files"> = {
  workspace: "Acme",
  tables: [
    { id: "t1", ownerId: "p1", name: "Companies", primitive: true, parentFieldId: null, parentRequired: false },
    { id: "t2", ownerId: null, name: "Notes", primitive: false, parentFieldId: null, parentRequired: false },
  ],
  fields: [
    { id: "f1", ownerId: "p1", tableId: "t1", name: "Name", type: "text", choices: [], position: 0, referencesTableId: null },
    { id: "f2", ownerId: "p2", tableId: "t1", name: "Parent", type: "reference", choices: [], position: 1, referencesTableId: "t1" },
    { id: "f3", ownerId: "p1", tableId: "t1", name: "Logo", type: "attachment", choices: [], position: 2, referencesTableId: null },
    { id: "f4", ownerId: "p1", tableId: "t2", name: "Name", type: "text", choices: [], position: 0, referencesTableId: null },
  ],
};
const ROWS = [
  { id: "r1", tableId: "t1", ownerId: "p2", createdAt: "2026-01-02T03:04:05.123456Z", updatedAt: "2026-02-03T04:05:06.789Z", cells: { f1: "Acme" } },
];
const BYTES = new TextEncoder().encode("---\nname: greet\ndescription: Greets\n---\n");
const NOTES = new TextEncoder().encode("The plugin's notes, which its owner removed.");
const FILES = [
  { id: "a1", ownerId: "p1", name: "SKILL.md", mediaType: "application/octet-stream" as const, size: BYTES.length, bytes: each([BYTES]) },
  { id: "a2", ownerId: null, name: "notes.md", mediaType: "application/octet-stream" as const, size: NOTES.length, bytes: each([NOTES]) },
];

const configured = {
  name: "Greeter",
  description: "Greets companies",
  systemPrompt: "Greet.",
  bundles: ["data" as const],
  dataTables: ["t1"],
  selfLearning: ["agent" as const],
  skillPackageIds: ["sk1"],
  toolIds: ["tl1", "tl2"],
  consults: ["ag2"],
  consultMode: "whitelist" as const,
  escalateMode: "whitelist" as const,
  preferAgents: true,
};
const agent: SetupRecord<"agents"> = {
  id: "ag1",
  ownerId: "p1",
  builtIn: null,
  ...configured,
  harnessId: "h1",
  model: "opus",
  effort: "high",
  modelRule: { v: 1, class: ["frontier"], provider: ["anthropic"], billing: ["workspace"], harnessIds: ["h2", null], effort: null },
  escalations: ["p2"],
  nativePluginIds: ["pl1"],
  cliRules: [{ cli: "claude-code", rule: "Bash(git status)", decision: "allow" }],
  plugin: { pluginId: "pl1", component: "greeter", upstream: { ...configured, name: "Greeter (upstream)" }, overridden: ["name"] },
};
const trigger = (id: string, over: Partial<SetupRecord<"triggers">>): SetupRecord<"triggers"> => ({
  id,
  ownerId: "p1",
  agentId: "ag1",
  enabled: true,
  name: id,
  instructions: "Go.",
  concurrency: "parallel",
  rateCap: 60,
  config: { kind: "manual", placement: "button" },
  nextFireAt: null,
  lastCheckedAt: null,
  pollCursor: null,
  webhookUrlAt: null,
  webhookSignature: null,
  workspaceKey: false,
  changedById: "p2",
  createdAt: T(1),
  updatedAt: T(2),
  plugin: null,
  ...over,
});
const poll: SetupRecord<"triggers">["config"] = {
  kind: "poll",
  toolId: "tl1",
  action: "search",
  arguments: { query: "after:{{lastPollEpoch}}", nested: { list: [1, null, true] } },
  itemsPath: "messages",
  idPath: "id",
  interval: 300,
  continuation: { path: "next", argument: "page" },
};
const tool = {
  ownerId: "p1",
  actions: [{ name: "search", description: "Searches", inputSchema: { type: "object", properties: { query: { type: "string" } } }, readOnly: true as const }],
  actionsLeftOut: ["huge"],
  refreshedAt: T(3),
  disabled: ["send"],
  pollable: ["search"],
  catalog: null,
  plugin: null,
};
const http = { ...tool, kind: "http" as const, transport: "streamable-http" as const, oauthStatus: null, signedInAt: null };
const cli = { ownerId: "p1", effort: null, maxWorking: 5, runnerId: "rn1", model: null };
const cloud = {
  ownerId: null,
  effort: "low" as const,
  maxWorking: 5,
  model: "some-model",
  systemPrompt: "",
  maxTokens: 4000,
  temperature: null,
  addressChangedAt: null,
};
const plugin = { ownerId: "p1", description: "Greets", marketplaceId: "mk1", url: "https://example.com/plugins.git", sha: SHA, community: false };
const step = (id: string) => ({ id, key: id, name: id });
const from = { type: "output" as const, nodeId: "start", name: "text" };

/** A setup with each kind, and each form of the kinds that have several. */
const setup = (): Omit<SetupModel, "items" | "changes"> & { items: SetupRecord<"items">[]; changes: SetupRecord<"changes">[] } => ({
  people: [
    { id: "p1", name: "Ada Example", email: "ada@example.com", role: "manager", description: "Billing and refunds." },
    // Someone who left, and is still named.
    { id: "p2", name: "Bob Example", email: "bob@example.com", role: null, description: null },
  ],
  invitations: [{ id: "in1", email: "eve@example.com", role: "member", inviterId: "p1", expiresAt: T(9) }],
  runners: [{ id: "rn1", name: "Office machine" }],
  harnesses: [
    { ...cli, id: "h1", name: "Claude Code", kind: "claude-code", permissionMode: "acceptEdits" },
    { ...cli, id: "h2", name: "Codex", kind: "codex", permissionMode: "default" },
    { ...cloud, id: "h3", name: "Anthropic", kind: "anthropic", baseUrl: null },
    { ...cloud, id: "h4", name: "OpenAI", kind: "openai", baseUrl: null },
    { ...cloud, id: "h5", name: "Gateway", kind: "openai-compatible", baseUrl: "https://models.example.com/v1", temperature: 0.5, addressChangedAt: T(1) },
  ],
  marketplaces: [
    { id: "mk1", ownerId: "p1", name: "Acme plugins", url: "https://example.com/plugins.git", kind: "marketplace", builtIn: false },
    { id: "mk2", ownerId: null, name: "Skills", url: "https://example.com/.well-known/skills/index.json", kind: "well-known", builtIn: false },
  ],
  plugins: [
    {
      ...plugin,
      id: "pl1",
      name: "greeter",
      entryName: "greeter",
      source: "git",
      root: "plugins/greeter",
      entry: { skills: ["./skills/greet"], manifest: JSON.stringify({ mcpServers: { crm: { type: "http", url: "https://crm.example.com/mcp" } } }) },
      native: { sha: SHA, digest: `sha256:${HASH}`, url: null, root: null, files: [{ path: ".mcp.json", fileId: "a2" }] },
      created: {
        tables: [{ tableId: "t1", from: "primitive:Companies" }],
        fields: [{ fieldId: "f2", from: "field:Companies.Parent" }],
        agents: [{ agentId: "ag1", from: "agent:greeter" }],
        triggers: [{ triggerId: "tr1", from: null }],
        tools: [{ toolId: "tl2", from: "server:files" }],
      },
      tables: [
        {
          tableId: "t1",
          component: "Companies",
          definition: { name: "Companies", primitive: true, fields: [{ name: "Name", type: "text" }] },
          fields: [{ fieldId: "f1", name: "Name" }],
        },
      ],
    },
    {
      ...plugin,
      id: "pl2",
      name: "site",
      marketplaceId: "mk2",
      entryName: "example.com",
      source: "site",
      community: true,
      created: { tables: [], fields: [], agents: [], triggers: [], tools: [] },
      tables: [],
      files: [{ path: "greet/SKILL.md", fileId: "a1" }],
    },
    {
      id: "pl3",
      ownerId: "p1",
      name: "Generated: sales",
      description: "What approved proposals created for sales",
      source: "generated",
      created: { tables: [], fields: [], agents: [], triggers: [], tools: [] },
      tables: [],
      drafts: [
        { name: "Builder", description: "", systemPrompt: "Build.", harness: "cli", bundles: ["data"], skills: [], tools: [], tables: "all", consults: [] },
      ],
    },
  ],
  tools: [
    { ...http, id: "tl1", name: "Mail", url: "https://mcp.example.com/mcp", auth: "headers" },
    {
      ...tool,
      id: "tl2",
      name: "files",
      kind: "runner",
      runnerId: "rn1",
      runnerTool: null,
      plugin: { pluginId: "pl1", component: "files", upstream: { name: "files" }, overridden: [] },
    },
    { ...http, id: "tl3", name: "Calendar", url: "https://calendar.example.com/mcp", auth: "oauth", oauthStatus: "connected", signedInAt: T(2) },
    { ...http, id: "tl4", name: "Search", url: "https://search.example.com/mcp?key=${key}", auth: "none" },
    { ...http, id: "tl5", name: "ada@example.com", url: "mail+imap://imap.example.com:993?smtp=smtp.example.com:465", auth: "headers", catalog: "imap" },
  ],
  skills: [
    {
      id: "sk1",
      ownerId: "p1",
      name: "greet",
      description: "Greets",
      pluginId: "pl2",
      builtIn: false,
      community: true,
      requiredToolIds: ["tl1"],
      files: [{ path: "greet/SKILL.md", fileId: "a1" }],
      upstream: [
        { path: "greet/SKILL.md", fileId: "a1" },
        { path: "greet/notes.md", fileId: "a2" },
      ],
    },
    {
      id: "sk2",
      ownerId: null,
      name: "dispand-platform",
      description: "Platform",
      pluginId: null,
      builtIn: true,
      community: false,
      requiredToolIds: [],
      files: [],
      upstream: [],
    },
  ],
  agents: [agent, { ...agent, id: "ag2", builtIn: "assistant", name: "Stem", ownerId: null, dataTables: "all", consults: [], modelRule: null, plugin: null }],
  triggers: [
    trigger("tr1", {}),
    trigger("tr2", { config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" }, nextFireAt: T(9), lastCheckedAt: T(2) }),
    trigger("tr3", {
      config: { kind: "primitive", tableId: "t1", operations: ["created", "updated"], fieldIds: ["f1"] },
      plugin: {
        pluginId: "pl1",
        component: "watch",
        upstream: { name: "tr3", config: { kind: "primitive", tableId: "t1", operations: ["created"], fieldIds: ["f1"] } },
        overridden: ["config"],
      },
    }),
    trigger("tr4", { config: { kind: "job", operations: ["failed"] }, enabled: false }),
    trigger("tr5", {
      config: poll,
      nextFireAt: T(9),
      lastCheckedAt: T(3),
      pollCursor: { lastPoll: T(3), startedAt: T(4), nextPage: "page-2" },
      plugin: { pluginId: "pl1", component: "mail", upstream: { config: poll }, overridden: [] },
    }),
    trigger("tr6", { config: { kind: "webhook" }, webhookUrlAt: T(4), webhookSignature: "hmac" }),
    // What it watched is gone.
    trigger("tr7", { config: { kind: "primitive", tableId: null, operations: ["deleted"], fieldIds: [] }, enabled: false }),
  ],
  items: [
    { id: "it1", triggerId: "tr5", key: "m-1", content: "", firstSeen: T(3), status: "baseline", message: null, startedAt: null, contentRemovedAt: T(9) },
    {
      id: "it2",
      triggerId: "tr5",
      key: "m-2",
      content: '{"id":"m-2"}',
      firstSeen: T(4),
      status: "started",
      message: null,
      startedAt: T(5),
      contentRemovedAt: null,
    },
    {
      id: "it3",
      triggerId: "tr5",
      key: "m-3",
      content: '{"id":"m-3"}',
      firstSeen: T(5),
      status: "deferred",
      message: null,
      startedAt: null,
      contentRemovedAt: null,
    },
    {
      id: "it4",
      triggerId: "tr6",
      key: "key:42",
      content: '{"contentType":"text/plain","body":"hi"}',
      firstSeen: T(5),
      status: "deferred",
      message: null,
      startedAt: null,
      contentRemovedAt: null,
    },
  ],
  changes: [
    {
      id: "ch1",
      ownerId: "p1",
      tableId: "t1",
      rowId: "r1",
      operation: "updated",
      changedFieldIds: ["f1", "f2"],
      before: { f1: "Old", f2: null },
      after: { f1: "Acme", f2: "r1", f3: ["a1"] },
      personId: "p2",
      agentId: null,
      createdAt: T(5),
      matched: false,
      waitingTriggerIds: [],
    },
    {
      id: "ch2",
      ownerId: null,
      tableId: "t1",
      rowId: null,
      operation: "deleted",
      changedFieldIds: [],
      before: { f1: "Gone" },
      after: {},
      personId: null,
      agentId: "ag2",
      createdAt: T(6),
      matched: true,
      waitingTriggerIds: ["tr3"],
    },
  ],
  workflows: [
    {
      id: "w1",
      ownerId: "p1",
      name: "Every step",
      version: 3,
      savedById: "p2",
      def: {
        trigger: { type: "manual", field: { ...{ id: "start", key: "start", label: "Start" }, type: "chat", agentId: "ag1", prompt: "Hello" } },
        steps: [
          { ...step("ask"), type: "agent", agentId: "ag2", prompt: "{{start.text}}" },
          { ...step("if"), type: "condition", value: from, op: "equals", operand: "x" },
          { ...step("each"), type: "loop", list: from, maxIterations: 5 },
          { ...step("call"), type: "tool", toolId: "tl1", action: "search", inputs: [{ param: "query", source: from }], loopId: "each" },
          { ...step("add"), type: "data", action: "create-row", tableId: "t1", inputs: [{ fieldId: "f1", source: { type: "value", value: "x" } }] },
          { ...step("set"), type: "data", action: "update-row", tableId: "t1", rowId: from, inputs: [{ fieldId: null, source: from }] },
          { ...step("find"), type: "data", action: "find-rows", tableId: "t1", filters: [{ fieldId: "f1", op: "is", value: from }], limit: 20 },
          { ...step("todo"), type: "agent", agentId: null, prompt: "" },
        ],
        edges: [
          { from: "start", to: "ask" },
          { from: "if", to: "each", branch: "then" },
        ],
      },
      schedule: null,
    },
    {
      id: "w2",
      ownerId: "p1",
      name: "Weekly",
      version: 1,
      savedById: null,
      def: {
        trigger: { type: "schedule", field: { id: "at", key: "at", type: "schedule", label: "Mondays", cron: "0 9 * * 1", timezone: "UTC" } },
        steps: [],
        edges: [],
      },
      schedule: { ownerId: "p2", enabled: true, workspaceKey: true, nextFireAt: T(9), lastCheckedAt: T(2) },
    },
  ],
  pages: [
    {
      id: "pg1",
      title: "Companies",
      createdAt: T(1),
      approvals: [
        {
          version: 1,
          code: `<script>list("${inCode("t1")}", "${inCode("f1")}", "${inCode("r1")}")</script>`,
          powers: { read: "all", addRows: ["t1"], startAgents: ["tr1"], startWorkflows: ["w1"], createTables: true },
          agentId: "ag1",
          approvedById: "p1",
          approvedAt: T(2),
        },
        {
          version: 2,
          code: "<p>Hi</p>",
          powers: { read: ["t1"], deleteTables: ["t1"], deleteRows: ["t1"], changeTables: ["t1"], changeRows: ["t1"] },
          agentId: null,
          approvedById: null,
          approvedAt: T(3),
        },
      ],
    },
  ],
  memories: (["workspace", "table", "agent"] as const).map((scope, i) => ({
    id: `me${i + 1}`,
    ownerId: "p1",
    tableId: scope === "table" ? "t1" : null,
    agentId: scope === "agent" ? "ag1" : null,
    path: "sales/terms.md",
    name: "Terms",
    description: "Payment terms",
    type: "business" as const,
    body: "30 days",
    writtenBy: scope === "agent" ? { agentId: "ag1", configure: false } : null,
    acceptedAt: scope === "agent" ? T(4) : null,
    removedAt: scope === "table" ? T(5) : null,
    updatedAt: T(4),
  })),
  settings: [{ id: "st1", checkpoint: 50, strictPermissions: true, budgetTimeZone: "Europe/Paris", budgetsSince: null }],
  budgets: [
    { id: "b1", kind: "budget", agentId: null, triggerId: null, period: "month", cents: null, setById: "p1" },
    { id: "b2", kind: "budget", agentId: "ag1", triggerId: null, period: "day", cents: 500, setById: null },
    { id: "b3", kind: "jobLimit", agentId: null, triggerId: "tr5", period: null, cents: 100, setById: "p1" },
  ],
  prices: [
    { id: "pr1", harnessId: "h5", model: "some-model", rates: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, setById: "p1" },
    { id: "pr2", harnessId: "h5", model: "free-model", rates: null, setById: "p1" },
  ],
  decisions: [
    { id: "d1", agentId: "ag1", toolId: "tl1", action: "search", decision: "run", strict: true },
    { id: "d2", agentId: "ag1", toolId: "tl1", action: "send", decision: "off", strict: false },
  ],
  secrets: [
    { id: "s1", harnessId: "h3", field: "apiKey", value: MARK },
    { id: "s2", harnessId: "h5", field: "baseUrl", value: `https://ada:${MARK}@models.example.com/v1` },
    { id: "s3", toolId: "tl1", field: "header", name: "authorization", origin: "https://mcp.example.com", value: `Bearer ${MARK}` },
    {
      id: "s4",
      toolId: "tl5",
      field: "header",
      name: "password",
      origin: "mail+imap://imap.example.com:993?smtp=smtp.example.com:465",
      value: MARK,
    },
    { id: "s5", toolId: "tl4", field: "url", value: { url: `https://search.example.com/mcp?key=${MARK}`, secrets: [MARK] } },
    {
      id: "s6",
      toolId: "tl3",
      field: "oauth",
      value: {
        issuers: [
          {
            issuer: "https://auth.example.com",
            client: { client_id: "dispand", client_secret: MARK },
            tokens: { access_token: MARK, refresh_token: MARK, token_type: "Bearer" },
          },
        ],
        current: "https://auth.example.com",
        signIn: "sign-in-1",
        discovery: { authorizationServerUrl: "https://auth.example.com" },
        entered: { client_id: "dispand", client_secret: MARK, issuer: null },
        provided: null,
      },
    },
    { id: "s7", triggerId: "tr6", field: "signingSecret", value: MARK },
    { id: "s8", triggerId: "tr6", field: "webhookUrlHash", value: HASH },
  ],
});
type Setup = ReturnType<typeof setup>;

async function written(over: Partial<Setup> = {}, fields: ArchiveModel["fields"] = [], archive = memoryArchive()): Promise<MemoryArchive> {
  const { items, changes, ...held } = { ...setup(), ...over };
  await writeArchive(
    archive,
    { ...DATA, fields: [...DATA.fields, ...fields], rows: each(ROWS), files: FILES, ...held, items: each(items), changes: each(changes) },
    "dispand 0.1.0",
  );
  return archive;
}

async function readBack(archive: MemoryArchive): Promise<Setup> {
  const read = await readArchive(archive);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const { model } = read;
  return {
    ...(Object.fromEntries(SETUP_KINDS.map((kind) => [kind, model[kind]])) as unknown as Setup),
    items: await all(model.items),
    changes: await all(model.changes),
  };
}

type Forged = Parameters<Parameters<typeof forgeRecord>[3]>[0];
/**
 * The problems once one record of the setup is changed as `edit` does. The writer, given that record, stops on one of them
 * before it writes anything; or `mends` it, where the product can store such a one, and what it writes is read.
 */
async function forged(kind: SetupKind, id: string, edit: (record: Forged) => void, mends = false) {
  const archive = await written();
  forgeRecord(archive, kind, id, edit);
  const found = await problems(archive);
  // Through JSON, so that two records share no list.
  const over = JSON.parse(JSON.stringify(setup())) as Setup;
  edit(over[kind].find((record) => record.id === id) as unknown as Forged);
  // It never writes a key the format doesn't have.
  if (mends) await readBack(await written(over));
  else if (found[0]!.key !== "archive.unknownKey") expect(found).toContainEqual(await refusal(over));
  return found;
}
/** What the writer says of a setup it refuses, with nothing written. */
async function refusal(over: Partial<Setup>): Promise<Message> {
  const archive = memoryArchive();
  const err: unknown = await written(over, [], archive).catch((err: unknown) => err);
  if (!(err instanceof SayError)) throw new Error("the archive was written", { cause: err });
  expect([...archive.bytes.keys()]).toEqual([]);
  return err.say;
}
/** Sets what a path like `config.tableId` or `approvals.0.code` names. */
function put(record: object, path: string, value: unknown) {
  const steps = path.split(".");
  const last = steps.pop()!;
  steps.reduce((at, name) => at[name] as Record<string, unknown>, record as Record<string, unknown>)[last] = value;
}

test("a workspace's setup reads back as written, every kind and form of it", async () => {
  const model = setup();
  for (const kind of SETUP_KINDS) expect(model[kind].length, kind).toBeGreaterThan(0);
  // Each form of the kinds that have several.
  expect(new Set(model.triggers.map((t) => (t.config.kind === "job" ? "primitive" : t.config.kind)))).toEqual(new Set(TRIGGER_KINDS));
  for (const [kind, key] of [
    ["harnesses", "kind"],
    ["plugins", "source"],
    ["tools", "kind"],
    ["secrets", "field"],
  ] as const) {
    const { out } = SETUP[kind].def as unknown as { out: z.ZodDiscriminatedUnion };
    const forms = out.options.flatMap((o) => [...o._zod.propValues![key]!]);
    expect(new Set(model[kind].map((r) => (r as unknown as Record<string, string>)[key])), kind).toEqual(new Set(forms));
  }
  expect(await readBack(await written())).toEqual(model);
});

test("each trigger keeps its times: what was on, where a poll was and what still waits", async () => {
  const { triggers, items, changes, workflows } = await readBack(await written());
  const timing = ({ enabled, nextFireAt, lastCheckedAt, pollCursor, createdAt }: SetupRecord<"triggers">) => [
    enabled,
    nextFireAt,
    lastCheckedAt,
    pollCursor,
    createdAt,
  ];
  expect(triggers.map(timing)).toEqual([
    [true, null, null, null, T(1)],
    [true, T(9), T(2), null, T(1)],
    [true, null, null, null, T(1)],
    [false, null, null, null, T(1)],
    [true, T(9), T(3), { lastPoll: T(3), startedAt: T(4), nextPage: "page-2" }, T(1)],
    [true, null, null, null, T(1)],
    [false, null, null, null, T(1)],
  ]);
  expect(items.filter((i) => i.status === "deferred").map((i) => i.key)).toEqual(["m-3", "key:42"]);
  expect(changes.map((c) => [c.matched, c.waitingTriggerIds])).toEqual([
    [false, []],
    [true, ["tr3"]],
  ]);
  expect(workflows[1]!.schedule).toMatchObject({ enabled: true, nextFireAt: T(9), lastCheckedAt: T(2) });
});

test("an archive with none of the setup's entries reads as a workspace without one; a kind's count and entry go together", async () => {
  const before = await written();
  for (const kind of SETUP_KINDS) before.bytes.delete(recordsEntry(kind));
  // Nobody is left to own anything.
  for (const kind of ["tables", "fields", "rows", "files"] as const)
    forge(before, recordsEntry(kind), (text) => text.replaceAll(/"ownerId":"p\d"/g, '"ownerId":null'));
  editManifest(before, (m) => {
    m.entries = m.entries.filter((e) => before.bytes.has(e.name));
    for (const kind of SETUP_KINDS) delete m.counts[kind];
  });
  expect(manifestOf(before).format).toBe(1);
  expect(await readBack(before)).toEqual(Object.fromEntries(SETUP_KINDS.map((kind) => [kind, []])));
  const uncounted = await written();
  editManifest(uncounted, (m) => delete m.counts.agents);
  expect(await problems(uncounted)).toEqual([{ key: "archive.count", values: { entry: "workspace/agents.jsonl", listed: 0 } }]);
  const gone = await written();
  gone.bytes.delete("workspace/agents.jsonl");
  editManifest(gone, (m) => (m.entries = m.entries.filter((e) => e.name !== "workspace/agents.jsonl")));
  expect(await problems(gone)).toEqual([{ key: "archive.missing", values: { entry: "workspace/agents.jsonl" } }]);
});

const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
/** For each kind: a record, a place whose id then names nothing (none for a kind that names nothing), and a value over a limit. */
const HOSTILE: Record<SetupKind, { id: string; named?: [at: string, id: string, inMap?: string]; over: [at: string, value: unknown, max: number] }> = {
  people: { id: "p1", over: ["email", "x".repeat(255), 254] },
  invitations: { id: "in1", named: ["inviterId", "p9"], over: ["email", "x".repeat(255), 254] },
  runners: { id: "rn1", over: ["name", "x".repeat(101), 100] },
  harnesses: { id: "h1", named: ["runnerId", "rn9"], over: ["maxWorking", 101, 100] },
  marketplaces: { id: "mk1", named: ["ownerId", "p9"], over: ["url", "x".repeat(2001), 2000] },
  plugins: { id: "pl1", named: ["marketplaceId", "mk9"], over: ["description", "x".repeat(1025), 1024] },
  tools: { id: "tl2", named: ["runnerId", "rn9"], over: ["actionsLeftOut", Array(201).fill("a"), 200] },
  skills: {
    id: "sk1",
    named: ["files.0.fileId", "a9", "files[].fileId"],
    over: ["requiredToolIds", ids("tl", MAX_REQUIRED_TOOLS + 1), MAX_REQUIRED_TOOLS],
  },
  agents: { id: "ag1", named: ["consults.0", "ag9", "consults[]"], over: ["consults", ids("ag", MAX_CONSULTS + 1), MAX_CONSULTS] },
  triggers: { id: "tr5", named: ["config.toolId", "tl9"], over: ["rateCap", 1001, 1000] },
  items: { id: "it2", named: ["triggerId", "tr9"], over: ["message", "x".repeat(4001), 4000] },
  changes: { id: "ch1", named: ["rowId", "r9"], over: ["changedFieldIds", ids("f", 201), 200] },
  workflows: { id: "w1", named: ["def.steps.3.toolId", "tl9", "def.steps[].toolId"], over: ["def.edges", Array(201).fill({}), 200] },
  pages: {
    id: "pg1",
    named: ["approvals.0.powers.startAgents.0", "tr9", "approvals[].powers.startAgents[]"],
    over: ["approvals.0.code", "x".repeat(200_001), 200_000],
  },
  memories: { id: "me3", named: ["agentId", "ag9"], over: ["body", "x".repeat(8001), 8000] },
  settings: { id: "st1", over: ["checkpoint", 100_001, 100_000] },
  budgets: { id: "b3", named: ["triggerId", "tr9"], over: ["cents", 100_000_001, 100_000_000] },
  prices: { id: "pr1", named: ["harnessId", "h9"], over: ["rates.input", 1e12 + 1, 1e12] },
  decisions: { id: "d1", named: ["toolId", "tl9"], over: ["action", "x".repeat(201), 200] },
  secrets: { id: "s1", named: ["harnessId", "h9"], over: ["value", "x".repeat(4001), 4000] },
};

test(
  "in each kind, an id that names nothing, a value over its limit and a key the format doesn't have are each their own problem",
  { timeout: 120_000 },
  async () => {
    for (const kind of SETUP_KINDS) {
      const { id, named, over } = HOSTILE[kind];
      if (named)
        expect(await forged(kind, id, (r) => put(r, named[0], named[1])), kind).toContainEqual({
          key: "archive.noRecord",
          values: { record: id, at: named[2] ?? named[0], id: named[1] },
        });
      else expect(Object.keys(IDS[kind]), kind).toEqual([]);
      // Fields of a change that aren't there are left out, however many.
      expect(await forged(kind, id, (r) => put(r, over[0], over[1]), kind === "changes"), kind).toEqual([
        { key: "archive.limit", values: { record: id, at: over[0], max: over[2] } },
      ]);
      expect(await forged(kind, id, (r) => (r.somethingElse = 1)), kind).toEqual([{ key: "archive.unknownKey", values: { record: id, key: "somethingElse" } }]);
    }
  },
);

test("an unknown key is refused at any depth, and an id of another kind isn't one", async () => {
  expect(await forged("workflows", "w1", (r) => put(r, "def.steps.4.inputs.0.rowId", "r1"))).toEqual([
    { key: "archive.unknownKey", values: { record: "w1", key: "rowId" } },
  ]);
  expect(await forged("agents", "ag1", (r) => put(r, "plugin.upstream.harnessId", "h1"))).toEqual([
    { key: "archive.unknownKey", values: { record: "ag1", key: "harnessId" } },
  ]);
  expect(await forged("agents", "ag1", (r) => (r.harnessId = "ag1"))).toEqual([{ key: "archive.record", values: { record: "ag1", at: "harnessId" } }]);
  expect(await forged("triggers", "tr1", (r) => put(r, "config.kind", "chat"))).toEqual([
    { key: "archive.record", values: { record: "tr1", at: "config.kind" } },
  ]);
});

test("each id a record holds is checked: every place of the map, set to one that isn't there", { timeout: 120_000 }, async () => {
  const model = setup();
  for (const kind of SETUP_KINDS) {
    for (const [at, to] of Object.entries(IDS[kind])) {
      // The first record that holds an id there, and where in it.
      const places = (value: unknown, [step, ...rest]: string[], path: string[] = []): string[] => {
        if (step === undefined) return typeof value === "string" ? [path.join(".")] : [];
        const list = step.endsWith("[]");
        const name = list ? step.slice(0, -2) : step;
        const next = (value as Record<string, unknown> | null | undefined)?.[name];
        if (list) return Array.isArray(next) ? next.flatMap((v, i) => places(v, rest, [...path, name, String(i)])) : [];
        return places(next, rest, [...path, name]);
      };
      const found = (model[kind] as { id: string }[]).map((r) => [r.id, places(r, at.split("."))[0]] as const).find(([, path]) => path !== undefined);
      if (!found) throw new Error(`the fixture holds no id at ${kind} ${at}`);
      const missing = ID[to].source.slice(1, 3).replace("[", "") + "99";
      // An edit of a table leaves the ids of a field that is gone where they are.
      expect(await forged(kind, found[0], (r) => put(r, found[1]!, missing), to === "fields"), `${kind} ${at}`).toContainEqual(
        to === "tables"
          ? { key: "archive.noTable", values: { record: found[0], id: missing } }
          : { key: "archive.noRecord", values: { record: found[0], at, id: missing } },
      );
    }
  }
});

test("each table, field, row and file keeps whose it is, a person of the archive or nobody", async () => {
  const read = await readArchive(await written());
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const { tables, fields, rows, files } = read.model;
  const owners = (records: { ownerId: string | null }[]) => records.map((r) => r.ownerId);
  expect([owners(tables), owners(fields), owners(await all(rows)), owners(files)]).toEqual([["p1", null], ["p1", "p2", "p1", "p1"], ["p2"], ["p1", null]]);
  for (const [kind, id] of [
    ["tables", "t2"],
    ["fields", "f4"],
    ["rows", "r1"],
    ["files", "a2"],
  ] as const) {
    const archive = await written();
    forgeRecord(archive, kind, id, (r) => (r.ownerId = "p9"));
    expect(await problems(archive)).toEqual([{ key: "archive.noRecord", values: { record: id, at: "ownerId", id: "p9" } }]);
    const model = { ...DATA, rows: each(ROWS), files: FILES, people: setup().people };
    const owned = <R extends { id: string }>(records: R[]) => records.map((r) => (r.id === id ? { ...r, ownerId: "p9" } : r));
    const over = { tables: owned(model.tables), fields: owned(model.fields), rows: each(owned(ROWS)), files: owned(FILES) };
    await expect(writeArchive(memoryArchive(), { ...model, ...over }, "dispand 0.1.0")).rejects.toMatchObject({
      say: { key: "archive.noRecord", values: { record: id, at: "ownerId", id: "p9" } },
    });
  }
});

test("a change's cells and a page's code name what is there", async () => {
  expect(await forged("changes", "ch1", (r) => put(r, "after.f2", "r9"), true)).toEqual([
    { key: "archive.noRow", values: { record: "ch1", field: "Parent", id: "r9" } },
  ]);
  expect(await forged("changes", "ch1", (r) => put(r, "after.f3", ["a9"]), true)).toEqual([
    { key: "archive.noFile", values: { record: "ch1", field: "Logo", id: "a9" } },
  ]);
  expect(await forged("changes", "ch2", (r) => put(r, "before.f4", "x"), true)).toEqual([{ key: "archive.noField", values: { record: "ch2", id: "f4" } }]);
  for (const id of ["t9", "f9", "r9", "zz1"])
    expect(await forged("pages", "pg1", (r) => put(r, "approvals.1.code", inCode(id)), true)).toEqual([
      { key: "archive.noRecord", values: { record: "pg1", at: "approvals[].code", id } },
    ]);
});

test("a plugin an entry of another repository defines is read again as it was, and its next update still merges what its owner changed", async () => {
  const read = await readArchive(await written());
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const git = read.model.plugins[0] as Extract<SetupRecord<"plugins">, { source: "git" }>;
  const root = await mkdtemp(join(tmpdir(), "dispand-archive-entry-"));
  try {
    // The repository at the commit: nothing in it says which folder is a skill, or that there is a server.
    await mkdir(join(root, "greeting"));
    await writeFile(join(root, "greeting/SKILL.md"), "---\nname: greeting\ndescription: Greets\n---\nHi");
    const { skills, manifest } = { ...git.entry!, skills: ["./greeting"] };
    const contents = await readPlugin(root, {
      name: git.entryName,
      source: { type: "path", path: "." },
      skills,
      manifest: JSON.parse(manifest!) as EntryManifest,
    });
    expect(contents.skills.map((s) => s.name)).toEqual(["greeting"]);
    expect(contents.mcpServers.map((s) => s.name)).toEqual(["crm"]);
  } finally {
    await rm(root, { recursive: true });
  }
  const bytes = new Map(await Promise.all(read.model.files.map(async (f) => [f.id, Buffer.concat(await all(f.bytes))] as const)));
  const { files, upstream } = read.model.skills[0]!;
  const of = (list: typeof files) => list.map(({ path, fileId }) => ({ path, content: bytes.get(fileId)! }));
  const v2 = [{ path: "greet/SKILL.md", content: Buffer.from("v2") }, of(upstream)[1]!];
  // The file its owner left alone follows the plugin, the one they removed stays gone. Without the plugin's own copy, v1 would stay.
  expect(rebaseFiles(of(files), of(upstream), v2)).toEqual([v2[0]]);
  expect(rebaseFiles(of(files), [], v2)[0]).toEqual(of(files)[0]);
});

test("a secret names a record that has it, and the address it was kept for", async () => {
  const noSuch = (record: string, id: string, field: string) => [{ key: "archive.secretField", values: { record, id, field } }];
  // A CLI has no key, a runner's tool no header, a tool without a sign-in no tokens, a schedule no URL.
  expect(await forged("secrets", "s1", (r) => (r.harnessId = "h1"))).toEqual(noSuch("s1", "h1", "apiKey"));
  expect(await forged("secrets", "s3", (r) => (r.toolId = "tl2"))).toEqual(noSuch("s3", "tl2", "header"));
  expect(await forged("secrets", "s6", (r) => (r.toolId = "tl1"))).toEqual(noSuch("s6", "tl1", "oauth"));
  expect(await forged("secrets", "s8", (r) => (r.triggerId = "tr2"))).toEqual(noSuch("s8", "tr2", "webhookUrlHash"));
  expect(await forged("triggers", "tr6", (r) => (r.webhookSignature = null))).toEqual(noSuch("s7", "tr6", "signingSecret"));
  expect(await forged("secrets", "s1", (r) => (r.field = "password"))).toEqual([{ key: "archive.record", values: { record: "s1", at: "field" } }]);
  const elsewhere = (record: string, id: string) => [{ key: "archive.secretOrigin", values: { record, id } }];
  expect(await forged("secrets", "s3", (r) => (r.origin = "https://elsewhere.example.com"))).toEqual(elsewhere("s3", "tl1"));
  expect(await forged("secrets", "s5", (r) => put(r, "value.url", "https://elsewhere.example.com/mcp"))).toEqual(elsewhere("s5", "tl4"));
  // A model's is the address its harness shows, with a user name or a password: prompts and the key go to no other.
  for (const value of [
    `https://ada:${MARK}@elsewhere.example.com/v1`,
    `https://ada:${MARK}@models.example.com/v2`,
    `http://ada:${MARK}@models.example.com/v1`,
    "https://models.example.com.elsewhere.example.com/v1",
  ])
    expect(await forged("secrets", "s2", (r) => (r.value = value)), value).toEqual(elsewhere("s2", "h5"));
  expect(await forged("harnesses", "h5", (r) => (r.baseUrl = null))).toEqual(elsewhere("s2", "h5"));
  for (const value of ["not a url", "file:///etc/passwd"])
    expect(await forged("secrets", "s2", (r) => (r.value = value)), value).toEqual([{ key: "archive.record", values: { record: "s2", at: "value" } }]);
});

test("tokens, codes and sessions have no place in an archive, and a secret none outside its entry", async () => {
  for (const [kind, id, keys] of [
    ["runners", "rn1", ["token", "tokenHash", "pairingCode"]],
    ["people", "p1", ["userId", "password", "session", "invitationToken"]],
    ["invitations", "in1", ["token", "tokenHash", "invited"]],
    ["harnesses", "h3", ["apiKey", "apiKeySealed"]],
    ["triggers", "tr6", ["webhookSecretHash", "webhookSigningSecretSealed"]],
    ["changes", "ch1", ["runId", "tokenHash"]],
  ] as const)
    for (const key of keys) expect(await forged(kind, id, (r) => (r[key] = "x"))).toEqual([{ key: "archive.unknownKey", values: { record: id, key } }]);
  for (const field of ["runnerToken", "pairingCode", "invitationToken", "jobToken", "session"])
    expect(await forged("secrets", "s1", (r) => (r.field = field))).toEqual([{ key: "archive.record", values: { record: "s1", at: "field" } }]);
  // A sign-in under way names a person, their conversation and this install's callback.
  expect(await forged("secrets", "s6", (r) => put(r, "value.pending", { state: "x", userId: "u" }))).toEqual([
    { key: "archive.unknownKey", values: { record: "s6", key: "pending" } },
  ]);
  // An address holding one is a secret itself: the writer puts its name in its place, as the product shows it.
  expect(await forged("tools", "tl4", (r) => (r.url = `https://search.example.com/mcp?key=${MARK}`), true)).toEqual([
    { key: "archive.record", values: { record: "tl4", at: "url" } },
  ]);
  expect(await forged("harnesses", "h5", (r) => (r.baseUrl = `https://ada:${MARK}@models.example.com`))).toEqual([
    { key: "archive.record", values: { record: "h5", at: "baseUrl" } },
  ]);
});

/** Every string of a value, by its path. */
function strings(value: unknown, path: string[] = []): string[][] {
  if (typeof value === "string") return [path];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, v]) => strings(v, [...path, key]));
}

test("no problem, and nothing the writer throws, holds a secret's value", { timeout: 120_000 }, async () => {
  const { secrets } = setup();
  expect(secrets.filter((s) => JSON.stringify(s).includes(MARK))).toHaveLength(7);
  const holds = (text: string) => text.includes(MARK) || text.includes(HASH);
  // Each value broken where it is, still holding the marker: too long, of another type, of a form its place doesn't take.
  const breaks = [(v: string) => `${v}${MARK}`.repeat(400), (v: string) => [v, MARK], (v: string) => ({ [v]: MARK }), (v: string) => `${v}\n\u0000${MARK}`];
  const tried = secrets.flatMap((secret) =>
    strings(secret)
      .filter(([key]) => key !== "id")
      .flatMap((path) =>
        breaks.map((make) => {
          const was = path.reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], secret) as string;
          return { id: secret.id, edit: (r: Forged) => (r.id === secret.id ? put(r, path.join("."), make(was)) : undefined) };
        }),
      ),
  );
  expect(tried.length).toBeGreaterThan(100);
  let refused = 0;
  for (const { id, edit } of tried) {
    const archive = await written();
    forgeRecord(archive, "secrets", id, edit);
    const read = await readArchive(archive);
    if (read.ok) continue;
    refused++;
    expect(holds(JSON.stringify(read.problems)), `${id}`).toBe(false);
    // The writer, given the same record.
    const broken = structuredClone(secrets).map((s) => (edit(s as unknown as Forged), s));
    const thrown = await written({ secrets: broken }).then(
      () => null,
      (err: Error) => err,
    );
    if (thrown) expect(holds(`${thrown.message} ${thrown.stack} ${JSON.stringify(thrown)}`), id).toBe(false);
  }
  expect(refused).toBeGreaterThan(50);
  // A line cut short, two secrets for one place, and a record that isn't there.
  const cut = await written();
  forge(cut, "secrets/secrets.jsonl", (text) => text.replaceAll('"}\n', "\n"));
  expect(holds(JSON.stringify(await problems(cut)))).toBe(false);
  expect(await repeated("secrets", { ...secrets[0]!, id: "s9" })).toEqual([{ key: "archive.oneOnly", values: { record: "s9", at: "field" } }]);
});

test("secrets are in their own entry and nowhere else", async () => {
  const archive = await written();
  const holding = [...archive.bytes].filter(([, bytes]) => decode(bytes).includes(MARK) || decode(bytes).includes(HASH.slice(0, 40) + HASH.slice(40)));
  // A plugin's content digest is as long as a hash.
  expect(holding.map(([name]) => name)).toEqual(["workspace/plugins.jsonl", "secrets/secrets.jsonl"]);
  expect(decode(archive.bytes.get("workspace/plugins.jsonl"))).not.toContain(MARK);
  expect(decode(archive.bytes.get("README.txt"))).toContain("secrets/secrets.jsonl");
});

/** `value` with properties no record has on every object of it, but in what someone else defines. */
function withExtras(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map((v) => withExtras(v));
  if (typeof value !== "object" || value === null || ["arguments", "inputSchema", "manifest", "before", "after", "client", "tokens", "discovery"].includes(key))
    return value;
  return { ...Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withExtras(v, k)])), workspaceId: "ws_extra", tokenHash: "extra" };
}

test("properties a record doesn't have are never written, at any depth", async () => {
  const archive = await written(withExtras(setup()) as Setup);
  for (const [name, bytes] of archive.bytes) expect(decode(bytes), name).not.toMatch(/workspaceId|tokenHash|extra/);
  expect(await readBack(archive)).toEqual(setup());
});

const RECORDS: Record<Kind, z.core.$ZodType> = { tables: TableRecord, fields: FieldRecord, rows: RowRecord, files: FileRecord, ...SETUP };
/** Every place of a schema with the schema there, each form of a union included, the paths as the map writes them. */
function* placesOf(schema: z.core.$ZodType, path = ""): Generator<{ path: string; schema: z.core.$ZodType }> {
  if (schema instanceof z.core.$ZodPipe)
    return yield* placesOf(schema._zod.def.in instanceof z.core.$ZodTransform ? schema._zod.def.out : schema._zod.def.in, path);
  if (schema instanceof z.core.$ZodOptional || schema instanceof z.core.$ZodNullable || schema instanceof z.core.$ZodDefault)
    return yield* placesOf(schema._zod.def.innerType, path);
  yield { path, schema };
  if (schema instanceof z.core.$ZodUnion) for (const option of schema._zod.def.options) yield* placesOf(option, path);
  if (schema instanceof z.core.$ZodArray) yield* placesOf(schema._zod.def.element, `${path}[]`);
  if (schema instanceof z.core.$ZodObject)
    for (const [key, value] of Object.entries(schema._zod.def.shape)) yield* placesOf(value as z.core.$ZodType, path === "" ? key : `${path}.${key}`);
}
const patternsOf = (schema: z.core.$ZodType) => (schema._zod.def.checks ?? []).flatMap((c) => ("pattern" in c._zod.def ? [String(c._zod.def.pattern)] : []));

/** Places called an id that hold none of the archive's: a choice's and a step's, which are their record's own. */
const OWN_IDS = new Set([
  "fields choices[].id",
  "plugins tables[].definition.fields[].choices[].id",
  "workflows def.trigger.field.id",
  "workflows def.steps[].id",
  "workflows def.steps[].loopId",
  "workflows def.steps[].value.nodeId",
  "workflows def.steps[].list.nodeId",
  "workflows def.steps[].inputs[].source.nodeId",
  "workflows def.steps[].filters[].value.nodeId",
  "workflows def.steps[].rowId.nodeId",
  "workflows def.steps[].rowId",
  "secrets value.entered.client_id",
]);
/** Places whose content no schema says: `checkCells` reads cells, and the others are someone else's JSON. */
const OPAQUE = [
  "changes after",
  "changes before",
  "rows cells",
  "secrets value.discovery",
  "secrets value.issuers[].client",
  "secrets value.issuers[].tokens",
  "tools actions[].inputSchema",
  "tools actions[].outputSchema",
  "triggers config.arguments",
  "triggers plugin.upstream.config.arguments",
];

test("the id map has every place of every record schema that holds an archive id, and no other", () => {
  const found: Record<string, Record<string, Kind>> = {};
  const opaque = new Set<string>();
  for (const kind of KINDS) {
    found[kind] = {};
    for (const { path, schema } of placesOf(RECORDS[kind])) {
      const to = KINDS.find((k) => patternsOf(schema).includes(String(ID[k])));
      if (to && path !== "id") found[kind][path] = to;
      if (path === "id") expect(to, kind).toBe(kind);
      // An id that isn't declared as one of the archive's would escape the check.
      else if (/(^|[._])id$|Ids?(\[\])?$/i.test(path) && !(schema instanceof z.core.$ZodArray) && !to)
        expect(OWN_IDS, `${kind} ${path}`).toContain(`${kind} ${path}`);
      const { type } = schema._zod.def;
      if (type === "unknown" || type === "any" || type === "custom") opaque.add(`${kind} ${path}`);
      else expect(["object", "array", "union", "string", "number", "int", "boolean", "enum", "literal", "null"], `${kind} ${path}`).toContain(type);
    }
  }
  expect(found).toEqual(IDS);
  expect([...opaque].sort()).toEqual(OPAQUE);
  // The walk sees a new field, wherever it is.
  const grown = z.array(z.union([z.literal("all"), z.strictObject({ deep: z.strictObject({ newId: z.string().regex(ID.agents) }).nullable() })]));
  expect([...placesOf(grown, "x")].map((p) => p.path)).toContain("x[].deep.newId");
});

test("every list of every record has a maximum, which refuses a longer one before its items are read", () => {
  for (const kind of KINDS)
    for (const { path, schema } of placesOf(RECORDS[kind])) {
      if (!(schema instanceof z.core.$ZodArray)) continue;
      const max = (schema._zod.def.checks ?? []).map((c) => (c._zod.def as { maximum?: number }).maximum).find((m) => m !== undefined);
      expect(max, `${kind} ${path}`).toBeGreaterThan(0);
      const long = Array(max! + 1).fill(Symbol("not read"));
      expect(z.core.safeParse(schema, long).error?.issues, `${kind} ${path}`).toMatchObject([{ code: "too_big", maximum: max }]);
    }
});

/** The problems of an archive with one more record of a kind. The writer says the same, before it writes anything, but of a tool, to which it gives a name of its own. */
async function repeated<K extends SetupKind>(kind: K, record: Setup[K][number]) {
  const archive = await written();
  forge(archive, recordsEntry(kind), (text) => `${text}${JSON.stringify(record)}\n`);
  const found = await problems(archive);
  const over = { [kind]: [...setup()[kind], record] };
  if (kind === "tools") expect((await readBack(await written(over))).tools.at(-1)!.name).toBe("MAIL (2)");
  else expect(found).toContainEqual(await refusal(over));
  return found;
}

test("what a workspace has one of is refused twice", async () => {
  const { people, invitations, tools, skills, agents, items, memories, settings, budgets, prices, decisions, marketplaces, plugins, triggers, secrets } =
    setup();
  for (const [found, record, at] of [
    [await repeated("people", { ...people[0]!, id: "p3" }), "p3", "email"],
    [await repeated("invitations", { ...invitations[0]!, id: "in2" }), "in2", "email"],
    [await repeated("marketplaces", { ...marketplaces[0]!, id: "mk3" }), "mk3", "url"],
    [await repeated("plugins", { ...plugins[0]!, id: "pl4", tables: [] }), "pl4", "entryName"],
    [await repeated("tools", { ...tools[0]!, id: "tl6", name: "MAIL" }), "tl6", "name"],
    [await repeated("skills", { ...skills[1]!, id: "sk3", name: "another" }), "sk3", "builtIn"],
    [await repeated("agents", { ...agents[1]!, id: "ag3" }), "ag3", "builtIn"],
    [await repeated("items", { ...items[0]!, id: "it5" }), "it5", "key"],
    [await repeated("memories", { ...memories[0]!, id: "me4" }), "me4", "path"],
    [await repeated("budgets", { ...budgets[0]!, id: "b4" }), "b4", "kind"],
    [await repeated("prices", { ...prices[0]!, id: "pr3" }), "pr3", "model"],
    [await repeated("decisions", { ...decisions[0]!, id: "d3" }), "d3", "action"],
  ] as const)
    expect(found, record).toEqual([{ key: "archive.oneOnly", values: { record, at } }]);
  // Two webhooks answering one address.
  const twin = [
    { ...triggers[5]!, id: "tr8" },
    { ...secrets[7]!, id: "s9", triggerId: "tr8" },
  ];
  const archive = await written();
  for (const [i, kind] of (["triggers", "secrets"] as const).entries()) forge(archive, recordsEntry(kind), (text) => `${text}${JSON.stringify(twin[i])}\n`);
  const found = [{ key: "archive.oneOnly", values: { record: "s9", at: "webhookUrlHash" } }];
  expect(await problems(archive)).toEqual(found);
  expect([
    await refusal({ triggers: [...triggers, twin[0] as (typeof triggers)[number]], secrets: [...secrets, twin[1] as (typeof secrets)[number]] }),
  ]).toEqual(found);
  expect(await repeated("settings", { ...settings[0]!, id: "st2" })).toEqual([
    { key: "archive.tooManyRecords", values: { entry: "workspace/settings.jsonl", max: 1 } },
  ]);
  // The same id, in a kind held whole and in each stream.
  for (const kind of ["agents", "items", "changes"] as const)
    expect(await repeated(kind, setup()[kind][0]!)).toContainEqual({ key: "archive.twice", values: { record: setup()[kind][0]!.id } });
});

test("a table is of one plugin at most, and its name is its own among the tables of that plugin, or of none", async () => {
  const [git, site, ...rest] = setup().plugins as [Setup["plugins"][number], ...Setup["plugins"]];
  const twin = [{ ...site!, tables: [{ ...git.tables[0]!, fields: [] }] }] as Setup["plugins"];
  const archive = await written();
  forge(archive, recordsEntry("plugins"), () => [git, ...twin, ...rest].map((p) => `${JSON.stringify(p)}\n`).join(""));
  const say = { key: "archive.oneOnly", values: { record: "pl2", at: "tables[].tableId" } };
  expect(await problems(archive)).toEqual([say]);
  expect(await refusal({ plugins: [git, ...twin, ...rest] })).toEqual(say);
  // t1 is the plugin's, t2 the workspace's own: the same name twice.
  const named = await written();
  forgeRecord(named, "tables", "t2", (r) => (r.name = "COMPANIES"));
  expect((await readArchive(named)).ok).toBe(true);
  forgeRecord(named, "plugins", "pl1", (r) => (r.tables = []));
  expect(await problems(named)).toEqual([{ key: "archive.oneOnly", values: { record: "t2", at: "name" } }]);
});

test("the writer refuses a setup past the ceiling of an entry before it writes anything", async () => {
  const generated = setup().plugins[2] as Extract<SetupRecord<"plugins">, { source: "generated" }>;
  const drafts = Array(100).fill({ ...generated.drafts[0]!, systemPrompt: wide.repeat(100_000) }) as typeof generated.drafts;
  const plugins = [...setup().plugins, ...["pl4", "pl5"].map((id) => ({ ...generated, id, name: id, drafts }))];
  expect(await refusal({ plugins })).toEqual({ key: "archive.tooLarge", values: { entry: "workspace/plugins.jsonl", max: 64 * 1024 * 1024 } });
});

test("a change's file is of its table's rows only, to the reader and to the writer", async () => {
  const over = {
    changes: setup().changes.map((c) => (c.id === "ch1" ? { ...c, tableId: "t2", rowId: null, changedFieldIds: [], before: {}, after: { f5: ["a1"] } } : c)),
  };
  const logo = { id: "f5", ownerId: null, tableId: "t2", name: "Logo", type: "attachment" as const, choices: [], position: 1, referencesTableId: null };
  const say = { key: "archive.fileOfOther", values: { record: "ch1", field: "Logo", id: "a1" } };
  const model = (rows: ArchiveModel["rows"], { items, changes, ...held }: Setup) => ({
    ...{ ...DATA, fields: [...DATA.fields, logo], rows, ...held, items: each(items), changes: each(changes) },
    files: FILES,
  });
  const rows = each([{ ...ROWS[0]!, cells: { f1: "Acme", f3: ["a1"] } }]);
  const archive = memoryArchive();
  await expect(writeArchive(archive, model(rows, { ...setup(), ...over }), "dispand 0.1.0")).rejects.toMatchObject({ say });
  expect(archive.bytes.size).toBe(0);
  const valid = { ...setup(), changes: over.changes.map((c) => (c.id === "ch1" ? { ...c, after: {} } : c)) };
  await writeArchive(archive, model(rows, valid), "dispand 0.1.0");
  forgeRecord(archive, "changes", "ch1", (r) => (r.after = { f5: ["a1"] }));
  expect(await problems(archive)).toEqual([say]);
});

test("a stream that can be read once only is refused, never written empty", async () => {
  async function* once<T>(items: T[]) {
    yield* items;
  }
  const { items, changes, ...held } = setup();
  const model = { ...DATA, rows: each(ROWS), files: FILES, ...held, items: each(items), changes: each(changes) };
  for (const over of [{ rows: once(ROWS) }, { items: once(items) }, { changes: once(changes) }]) {
    const archive = memoryArchive();
    await expect(writeArchive(archive, { ...model, ...over }, "dispand 0.1.0")).rejects.toThrow(TypeError);
    expect(archive.bytes.size).toBe(0);
  }
  // Rows nothing of the setup names are read once.
  await writeArchive(memoryArchive(), { ...DATA, rows: once(ROWS), files: FILES, people: setup().people }, "dispand 0.1.0");
});

test("a stream whose passes give different records stops the writer: spent, changed, one added or one gone", async () => {
  const { items, changes, ...held } = setup();
  const model = { ...DATA, rows: each(ROWS), files: FILES, ...held, items: each(items), changes: each(changes) };
  /** Gives each pass its own records, the last ones from then on. */
  const passes = <T>(...given: T[][]): AsyncIterable<T> => {
    let pass = 0;
    return {
      async *[Symbol.asyncIterator]() {
        yield* given[Math.min(pass++, given.length - 1)]!;
      },
    };
  };
  /** Its iterator isn't the stream itself, though it gives its records once. */
  const wrapped = <T>(records: T[]): AsyncIterable<T> => {
    const left = [...records];
    return {
      async *[Symbol.asyncIterator]() {
        while (left.length > 0) yield left.shift()!;
      },
    };
  };
  const extra = { ...items[0]!, id: "it9", key: "m-9" };
  const other = { ...items[1]!, content: "changed" };
  const cases: [string, Partial<typeof model>][] = [
    ["items", { items: Readable.from(items.slice(0, 2)) }],
    ["items", { items: wrapped(items) }],
    ["items", { items: passes(items, [...items, extra]) }],
    ["items", { items: passes(items, items.slice(1)) }],
    ["items", { items: passes(items, items.with(1, other)) }],
    // As many records, in another order.
    ["items", { items: passes(items, items.toReversed()) }],
    ["changes", { changes: Readable.from(changes) }],
    // Only the last of three passes differs.
    ["changes", { changes: passes(changes, changes, changes.slice(1)) }],
    ["rows", { rows: wrapped(ROWS) }],
    // The row a change names is gone when the rows are written.
    ["rows", { rows: passes(ROWS, []) }],
  ];
  for (const [i, [kind, over]] of cases.entries()) {
    const archive = memoryArchive();
    await expect(writeArchive(archive, { ...model, ...over }, "dispand 0.1.0"), `${i}`).rejects.toThrow(`The archive's ${kind} changed`);
    expect(archive.bytes.has("manifest.json")).toBe(false);
  }
});

test("the parts of a record go together", async () => {
  for (const [kind, id, path, value, at] of [
    ["workflows", "w1", "schedule", { ownerId: null, enabled: true, workspaceKey: false, nextFireAt: T(1), lastCheckedAt: T(1) }, "schedule"],
    ["workflows", "w2", "schedule", null, "schedule"],
    ["pages", "pg1", "approvals.1.version", 1, "approvals"],
    ["pages", "pg1", "approvals", [], "approvals"],
    ["memories", "me2", "agentId", "ag1", "agentId"],
    ["budgets", "b1", "period", "day", "period"],
    ["budgets", "b3", "period", "day", "period"],
    ["decisions", "d2", "strict", true, "strict"],
    ["changes", "ch1", "agentId", "ag1", "agentId"],
    ["changes", "ch1", "matched", true, "waitingTriggerIds"],
    ["skills", "sk1", "files", [], "files"],
    // Native files are read again somewhere, or are there.
    ["plugins", "pl1", "native.files", [], "native.files"],
    ["plugins", "pl1", "native.url", "https://example.com/plugins.git", "native.files"],
    ["plugins", "pl1", "native.root", "plugins/greeter", "native.root"],
    ["skills", "sk1", "files.0.path", "../SKILL.md", "files.0.path"],
  ] as const)
    expect(await forged(kind, id, (r) => put(r, path, value)), `${id} ${path}`).toEqual([{ key: "archive.record", values: { record: id, at } }]);
});

test("every time of the setup is one the database stores", async () => {
  let times = 0;
  for (const kind of SETUP_KINDS)
    for (const { path, schema } of placesOf(RECORDS[kind])) {
      if ((schema._zod.def as { format?: string }).format !== "datetime") continue;
      times++;
      for (const [time, taken] of [
        [T(1), true],
        ["2026-03-01T08:00:00.123456Z", true],
        ["0000-01-01T00:00:00.000Z", false],
        ["0999-12-31T23:59:59.000Z", false],
      ] as const)
        expect(z.core.safeParse(schema, time).success, `${kind} ${path} ${time}`).toBe(taken);
    }
  expect(times).toBeGreaterThan(20);
  expect(await forged("triggers", "tr1", (r) => (r.createdAt = "0000-01-01T00:00:00.000Z"))).toEqual([
    { key: "archive.record", values: { record: "tr1", at: "createdAt" } },
  ]);
});

test("as many full pages as the product allows fit the archive", () => {
  const full = "x".repeat(200_000);
  expect([full, `${full}x`].map((code) => ShowInput.shape.code.safeParse(code).success)).toEqual([true, false]);
  const most = MAX_PAGES * KEPT_VERSIONS * full.length;
  expect(most).toBeLessThan(maxBytes(recordsEntry("pages")));
  expect(maxBytes(recordsEntry("pages"))).toBeLessThan(MAX_SETUP_BYTES);
});

test("the setup's entries have a ceiling together, checked before any is read", async () => {
  const archive = await written();
  const held = SETUP_KINDS.filter((kind) => kind !== "items" && kind !== "changes" && kind !== "pages");
  editManifest(archive, (m) => {
    for (const kind of held) m.entries.find((e) => e.name === recordsEntry(kind))!.size = Math.ceil(MAX_SETUP_BYTES / held.length) + 1;
  });
  expect(await problems(archive)).toEqual([{ key: "archive.tooLargeSetup", values: { max: MAX_SETUP_BYTES } }]);
});

test("JSON nested past what can be measured is a problem, not a crash", async () => {
  const archive = await written();
  const deep = `{"a":${"[".repeat(100_000)}${"]".repeat(100_000)}}`;
  forge(archive, "secrets/secrets.jsonl", (text) => text.replace('{"authorizationServerUrl":"https://auth.example.com"}', () => deep));
  expect(await problems(archive)).toEqual([{ key: "archive.notJson", values: { record: "s6" } }]);
});

/** The most bytes a string or someone else's JSON takes in a record, each character escaped in six; null where the schema's own form keeps it short. */
function mostBytes(at: string, schema: z.core.$ZodType): number | null {
  // In bytes, by the procedures and `setup.ts`; a cell is a long text at most.
  if (at === "plugins entry.manifest") return MAX_MARKETPLACE_BYTES;
  if (OPAQUE.includes(at)) return Math.max(6 * CELL_LIMITS["long-text"] + 2, 1000 * 1024);
  const checks = (schema._zod.def.checks ?? []).map((c) => c._zod.def as { maximum?: number });
  const max = checks.find((c) => c.maximum !== undefined)?.maximum;
  return schema._zod.def.type === "string" && max !== undefined ? 6 * max + 2 : null;
}

test("only an item's content, a page's code and an entry's manifest may pass the ceiling of a line alone, and all are read from pieces", () => {
  const large = KINDS.flatMap((kind) =>
    [...placesOf(RECORDS[kind])].flatMap(({ path, schema }) => ((mostBytes(`${kind} ${path}`, schema) ?? 0) > MAX_LINE_BYTES ? [`${kind} ${path}`] : [])),
  );
  expect(large).toEqual(["plugins entry.manifest", "items content", "pages approvals[].code"]);
  const pieces = { ...setup().items[1]!, content: ["a", "", "b"] };
  expect(SETUP.items.parse(pieces).content).toBe("ab");
  expect(SETUP.items.safeParse({ ...pieces, content: ["a", 1] }).success).toBe(false);
});

const linesOf = (archive: MemoryArchive, kind: Kind) =>
  decode(archive.bytes.get(recordsEntry(kind)))
    .split("\n")
    .slice(0, -1);
const wide = "\u0001";

/** For each kind whose record may pass the ceiling of a line, one that does by far, and what it is long by. */
function large(): Partial<Setup> {
  const { plugins, tools, agents, triggers, items, changes, workflows, pages, secrets } = setup();
  const prompt = wide.repeat(100_000);
  const texts = Array.from({ length: 6 }, (_, i) => `f${i + 10}`);
  const cells = (n: number) => Object.fromEntries(texts.slice(0, n).map((id) => [id, prompt]));
  const schema = { type: "object", description: "漢".repeat(60_000) };
  const choices = Array.from({ length: 100 }, (_, i) => ({ id: `c${i}`, label: `${i}${wide.repeat(90)}` }));
  const jwt = { access_token: "x".repeat(250_000) };
  return {
    plugins: [
      {
        ...plugins[0]!,
        tables: [
          {
            tableId: "t1",
            component: "Companies",
            definition: {
              name: "Companies",
              primitive: true,
              fields: Array.from({ length: 40 }, (_, i) => ({ name: `F${i}`, type: "single-select" as const, choices })),
            },
            fields: [],
          },
        ],
      },
      plugins[1]!,
      {
        ...(plugins[2] as Extract<SetupRecord<"plugins">, { source: "generated" }>),
        drafts: Array(4).fill({ name: "Builder", description: "", systemPrompt: prompt, skills: [], tools: [], consults: [] }),
      },
    ],
    tools: [{ ...tools[0]!, actions: Array.from({ length: 30 }, (_, i) => ({ name: `a${i}`, description: "", inputSchema: schema })) }, ...tools.slice(1)],
    agents: [
      {
        ...agents[0]!,
        systemPrompt: prompt,
        cliRules: Array.from({ length: 800 }, (_, i) => ({ cli: "codex" as const, rule: `${i}${wide.repeat(900)}`, decision: "allow" as const })),
        plugin: { ...agents[0]!.plugin!, upstream: { ...agents[0]!.plugin!.upstream, systemPrompt: prompt } },
      },
      agents[1]!,
    ],
    triggers: triggers.map((t) =>
      t.id === "tr3" ? { ...t, instructions: prompt, plugin: { ...t.plugin!, upstream: { ...t.plugin!.upstream, instructions: prompt } } } : t,
    ),
    items: items.map((i) => (i.id === "it4" ? { ...i, content: JSON.stringify({ contentType: "text/plain", body: wide.repeat(MAX_WEBHOOK_BODY_BYTES) }) } : i)),
    changes: [{ ...changes[0]!, before: cells(6), after: { ...cells(5), f3: ["a1"] } }, changes[1]!],
    workflows: [
      {
        ...workflows[0]!,
        def: {
          ...workflows[0]!.def,
          steps: workflows[0]!.def.steps.map((s) =>
            s.type === "data" && s.action === "create-row"
              ? { ...s, inputs: Array(200).fill({ fieldId: "f1", source: { type: "value", value: "漢".repeat(10_000) } }) }
              : s,
          ),
        },
      },
      workflows[1]!,
    ],
    pages: [
      {
        ...pages[0]!,
        approvals: Array.from({ length: 3 }, (_, i) => ({
          ...pages[0]!.approvals[i % 2]!,
          version: i + 1,
          code: `${wide}${"\u{1F600}".repeat(9)}`.padEnd(200_000, wide),
        })),
      },
    ],
    secrets: secrets.map((s) =>
      s.field === "oauth"
        ? { ...s, value: { ...s.value, issuers: Array.from({ length: 6 }, (_, i) => ({ issuer: `https://${i}.example.com`, client: null, tokens: jwt })) } }
        : s,
    ),
  };
}
const TEXTS = Array.from({ length: 6 }, (_, i) => ({
  ...{ id: `f${i + 10}`, ownerId: null, tableId: "t1", name: `Text ${i}`, type: "long-text" as const, choices: [], position: i + 3, referencesTableId: null },
}));

test("each kind whose record may pass the ceiling of a line is written in parts, and reads back whole", { timeout: 60_000 }, async () => {
  const over = large();
  const archive = await written(over, TEXTS);
  for (const kind of Object.keys(over) as SetupKind[]) {
    const lines = linesOf(archive, kind);
    expect(Math.max(...lines.map((line) => Buffer.byteLength(line) + 1)), kind).toBeLessThanOrEqual(MAX_LINE_BYTES);
    const parts = lines.map((line) => JSON.parse(line) as { id: string; more?: true });
    expect(parts.length, kind).toBeGreaterThan(over[kind]!.length);
    expect(manifestOf(archive).counts[kind], kind).toBe(parts.length);
    // One after the other: all of a record's have `more` but its last.
    for (const [i, { id, more }] of parts.entries()) expect(more, `${kind} ${i}`).toBe(parts[i + 1]?.id === id ? true : undefined);
  }
  const read = await readBack(archive);
  // Not `toEqual`: a difference would print megabytes.
  for (const kind of SETUP_KINDS) expect(isDeepStrictEqual(read[kind], { ...setup(), ...over }[kind]), kind).toBe(true);
});

test("what the setup caps by its size is counted in bytes, with room for what the product counts in characters", async () => {
  // Two bytes a character, so half as many characters as bytes.
  const over = (max: number) => "é".repeat(max / 2 + 1);
  const content = 6 * MAX_WEBHOOK_BODY_BYTES + 2000;
  const long = setup().items.map((i) => (i.id === "it2" ? { ...i, content: over(content) } : i));
  await expect(written({ items: long })).rejects.toMatchObject({ say: { key: "archive.limit", values: { record: "it2", at: "content", max: content } } });
  expect(await forged("items", "it2", (r) => (r.key = over(16_384)))).toEqual([{ key: "archive.limit", values: { record: "it2", at: "key", max: 16_384 } }]);
  expect(await forged("secrets", "s6", (r) => put(r, "value.discovery", { a: over(256 * 1024) }))).toEqual([
    { key: "archive.record", values: { record: "s6", at: "value.discovery" } },
  ]);
  expect(await forged("triggers", "tr5", (r) => put(r, "config.arguments", { a: over(3 * MAX_POLL_ARGUMENTS) }))).toEqual([
    { key: "archive.record", values: { record: "tr5", at: "config.arguments" } },
  ]);
  // The longest a poll keeps, and the most arguments it has: three bytes a character.
  const { items, triggers } = setup();
  const query = { query: "漢".repeat(MAX_POLL_ARGUMENTS - 20) };
  const longest = {
    items: items.map((i) => (i.id === "it2" ? { ...i, key: "漢".repeat(500), content: JSON.stringify("漢".repeat(MAX_ITEM_BYTES - 2)) } : i)),
    triggers: triggers.map((t) => (t.config.kind === "poll" ? { ...t, config: { ...t.config, arguments: query } } : t)),
  };
  const read = await readBack(await written(longest));
  expect(isDeepStrictEqual([read.items, read.triggers], [longest.items, longest.triggers])).toBe(true);
});

/** The problems once the line of a record is these parts. */
async function inParts(kind: SetupKind, id: string, ...parts: object[]) {
  const archive = await written();
  forge(archive, recordsEntry(kind), (text) => text.replace(new RegExp(`^{"id":"${id}",.*$`, "m"), () => parts.map((part) => JSON.stringify(part)).join("\n")));
  return archive;
}

test("the parts of a setup's record are refused as a row's are", async () => {
  const { id, before, after, ...change } = setup().changes[0]!;
  const { approvals, ...page } = setup().pages[0]!;
  const [first, second] = approvals as [object, object];
  const good = await inParts("changes", id, { id, ...change, before: { f1: "Old" }, more: true }, { id, before: { f2: null }, more: true }, { id, after });
  expect((await readBack(good)).changes).toEqual(setup().changes);
  // A list goes on, and its last item where that one has more too.
  const { code, ...rest } = second as { code: string };
  const nested = await inParts(
    "pages",
    "pg1",
    { ...page, approvals: [first, { ...rest, more: true }], more: true },
    { id: "pg1", approvals: [{ code: [code.slice(0, 2)], more: true }], more: true },
    { id: "pg1", approvals: [{ code: [code.slice(2)] }] },
  );
  expect((await readBack(nested)).pages).toEqual(setup().pages);

  const whole = { id, ...change, before };
  const other = { ...setup().changes[1]!, id: "ch3" };
  for (const [parts, found] of [
    [[{ ...whole, more: true }], { key: "archive.partsApart", values: { record: id } }],
    [[{ ...whole, more: true }, other], { key: "archive.partsApart", values: { record: id } }],
    [[{ ...whole, more: true }, { id }], { key: "archive.partEmpty", values: { record: id } }],
    [
      [
        { id, more: true },
        { ...whole, after },
      ],
      { key: "archive.partEmpty", values: { record: id } },
    ],
    [
      [
        { ...whole, more: true },
        { id, before: { f1: "Old" }, after },
      ],
      { key: "archive.partTwice", values: { record: id, at: "before.f1" } },
    ],
    [
      [
        { ...whole, after: { f3: ["a1"] }, more: true },
        { id, after: { f3: ["a1"] } },
      ],
      { key: "archive.partTwice", values: { record: id, at: "after.f3" } },
    ],
    [
      [
        { ...whole, more: true },
        { id, tableId: "t1", after },
      ],
      { key: "archive.partTwice", values: { record: id, at: "tableId" } },
    ],
    [[{ ...whole, after, more: false }], { key: "archive.record", values: { record: id, at: "more" } }],
    [
      [
        { ...whole, more: true },
        { id, after, __proto__x: 1 },
      ],
      { key: "archive.unknownKey", values: { record: id, key: "__proto__x" } },
    ],
  ] as [object[], Message][])
    expect(await problems(await inParts("changes", id, ...parts)), JSON.stringify(found)).toEqual([found]);
  expect(await problems(await inParts("pages", "pg1", { ...page, approvals: [first], more: true }))).toEqual([
    { key: "archive.partMissing", values: { record: "pg1" } },
  ]);
  // An item said to go on that doesn't.
  expect(await problems(await inParts("pages", "pg1", { ...page, approvals: [{ ...first, more: true }] }))).toEqual([
    { key: "archive.unknownKey", values: { record: "pg1", key: "more" } },
  ]);
  expect(await problems(await inParts("pages", "pg1", { ...page, approvals: [{ ...first, more: true }], more: true }, { id: "pg1", approvals: [{}] }))).toEqual(
    [{ key: "archive.partEmpty", values: { record: "pg1" } }],
  );
  const proto = await inParts("changes", id, { ...whole, more: true }, { id, after });
  forge(proto, "workspace/changes.jsonl", (text) => text.replace('"after":{"f1"', '"__proto__":{},"after":{"f1"'));
  expect(await problems(proto)).toEqual([{ key: "archive.unknownKey", values: { record: id, key: "__proto__" } }]);
});

test("the parts of one record have a ceiling together, and JSON nested deep in two parts is a problem, not a crash", async () => {
  const found: Message[] = [];
  const attempt = (check: () => void) => {
    try {
      check();
    } catch (err) {
      if (!(err instanceof SayError)) throw err;
      found.push(err.say);
    }
  };
  const part = (raw: object, size: number) => ({ read: () => raw, size, values: 1, at: "x:1" });
  const half = MAX_RECORD_BYTES / 2;
  const [one, two, last] = [
    { id: "ch1", matched: true },
    { id: "ch1", operation: "created" },
    { id: "ch1", createdAt: T(1) },
  ];
  const parts = [part({ ...one, more: true }, half), part({ ...two, more: true }, half), part(last, 1)];
  expect(await all(joined("changes", each([parts[0]!, part(two, half)]), attempt))).toHaveLength(1);
  expect(await all(joined("changes", each(parts), attempt))).toEqual([]);
  const deep = `{"d":`.repeat(50_000) + "1" + "}".repeat(50_000);
  const nested = (more: object) => part({ id: "s1", value: JSON.parse(deep) as object, ...more }, 1);
  expect(await all(joined("secrets", each([nested({ more: true }), nested({})]), attempt))).toEqual([]);
  expect(found.map((p) => p.key)).toEqual(["archive.recordTooLarge", "archive.partTwice"]);
});

/** A list of empty objects, of about this many bytes: each takes three, and fifty of memory. */
const empties = (bytes: number) => `[${"{},".repeat(bytes / 3 - 1)}{}]`;

test("a record of more values than one may have is refused before its parts are joined, in every kind", { timeout: 60_000 }, async () => {
  const list = empties(MAX_LINE_BYTES - 100);
  const key = { changes: "waitingTriggerIds", tools: "actions", rows: "cells" };
  for (const kind of ["changes", "tools", "rows"] as const) {
    const archive = await written();
    const id = ID[kind].source.slice(1, 3).replace("[", "") + "1";
    const head = kind === "rows" ? `"id":"${id}","tableId":"t1"` : `"id":"${id}"`;
    // A row's lists are fewer: flat keys.
    const value = (i: number) => (kind === "rows" ? `{${Array.from({ length: 70_000 }, (_, n) => `"k${i}_${n}":0`).join()}}` : list);
    const times = `"ownerId":null,"createdAt":${JSON.stringify(T(1))},"updatedAt":${JSON.stringify(T(1))},`;
    // Under what the setup may hold in all, where the kind counts towards it.
    const parts = kind === "tools" ? 5 : 16;
    const lines = Array.from(
      { length: parts },
      (_, i) => `{${head},${kind === "rows" && i === 0 ? times : ""}"${key[kind]}":${value(i)}${i < parts - 1 ? ',"more":true' : ""}}\n`,
    );
    forge(archive, recordsEntry(kind), () => lines.join(""));
    // Joined, it is refused for something else: a value its schema doesn't take.
    expect(await problems(archive), kind).toEqual([{ key: "archive.tooManyValues", values: { record: id, max: MAX_RECORD_VALUES } }]);
  }
  // The writer, given such a record.
  const actions = Array.from({ length: 26 }, (_, i) => ({ name: `a${i}`, description: "", inputSchema: { a: Array(20_000).fill({}) } }));
  expect(await refusal({ tools: [{ ...setup().tools[0]!, actions }, ...setup().tools.slice(1)] })).toEqual({
    key: "archive.tooManyValues",
    values: { record: "tl1", max: MAX_RECORD_VALUES },
  });
});

test("the setup held whole has a ceiling of values together, each entry and record within its own", { timeout: 60_000 }, async () => {
  const schema = { a: Array(19_000).fill({}) };
  const tools = Array.from({ length: 140 }, (_, i) => ({
    ...(setup().tools[0] as Extract<SetupRecord<"tools">, { kind: "http" }>),
    ...{ id: `tl${i + 10}`, name: `t${i}`, actions: [{ name: "a", description: "", inputSchema: schema }] },
  }));
  const archive = await written();
  forge(archive, recordsEntry("tools"), (text) => `${text}${tools.map((t) => `${JSON.stringify(t)}\n`).join("")}`);
  const say = { key: "archive.tooManySetupValues", values: { max: MAX_SETUP_VALUES } };
  expect(await problems(archive)).toEqual([say]);
  expect(await refusal({ tools: [...setup().tools, ...tools] })).toEqual(say);
  // Each trigger's arguments and each sign-in's JSON count too: together they pass it, alone none does.
  const half = Math.ceil(MAX_SETUP_VALUES / 2 / 38_000);
  expect(await refusal({ tools: [...setup().tools, ...tools.slice(0, half)], triggers: manyArguments(half) })).toEqual(say);
});
/** Triggers whose arguments hold about 31,000 values each. */
const manyArguments = (tools: number) => [
  ...setup().triggers,
  ...Array.from({ length: Math.ceil((tools * 38_000) / 31_000) }, (_, i) =>
    trigger(`tr${i + 100}`, { config: { ...poll, arguments: { a: Array(15_500).fill({}) } } }),
  ),
];

test("a key no form of the record has is refused at the part that has it, whatever the parts after it hold", async () => {
  const archive = await written();
  forge(archive, recordsEntry("tools"), (text) =>
    text.replace(/^{"id":"tl1",/m, (start) => `${start}"extra":[],"kind":"http","more":true}\n${start}"kind":"http",`),
  );
  expect(await problems(archive)).toEqual([{ key: "archive.unknownKey", values: { record: "tl1", key: "extra" } }]);
});

test("what the product stored past a limit is repaired as it is written, never refused", async () => {
  const { people, tools, agents } = setup();
  const old = Array.from({ length: 200 }, (_, i) => `old_${i}`);
  const [mail, ...others] = tools as [(typeof tools)[number], ...typeof tools];
  const named = (id: string, name: string, email: string) => ({ id, name, email, role: "member" as const, description: null });
  const long = [
    ...people,
    named("p3", "x".repeat(250), "long@example.com"),
    named("p4", "", "empty@example.com"),
    named("p5", " \t", `${"e".repeat(210)}@example.com`),
    named("p6", `${"x".repeat(199)}\u{1F600}`, "half@example.com"),
  ];
  const read = await readBack(
    await written({
      people: long,
      // A name twice, as two that held the address's secret are once it is masked.
      tools: [{ ...mail, disabled: ["search", ...old, "huge", "huge"], pollable: [...old, "search"] }, ...others],
      agents: [{ ...agents[0]!, toolIds: tools.slice(0, 2).map((t) => t.id) }, agents[1]!],
    }),
  );
  expect(read.people.slice(2).map((p) => p.name)).toEqual(["x".repeat(200), "empty", "e".repeat(200), "x".repeat(199)]);
  // What it offers stays off, too large to call included, then the latest of the others.
  expect(read.tools[0]!.disabled).toEqual(["search", ...old.slice(2), "huge"]);
  expect(read.tools[0]!.pollable).toEqual([...old.slice(1), "search"]);
  expect(SETUP.agents.parse({ ...agents[0]!, toolIds: Array.from({ length: 100 }, (_, i) => `tl${i + 1}`) }).toolIds).toHaveLength(100);
});

test("an entry's manifest is as large as the marketplace file it was in, and one that outgrew it is left out", async () => {
  const [git, ...others] = setup().plugins as [Extract<SetupRecord<"plugins">, { source: "git" }>, ...Setup["plugins"]];
  const manifestOf = async (manifest: string, entry: object = {}) => {
    const { plugins } = await readBack(await written({ plugins: [{ ...git, entry: { ...entry, manifest } }, ...others] }));
    return (plugins[0] as typeof git).entry;
  };
  const most = JSON.stringify({ hooks: "x".repeat(MAX_MARKETPLACE_BYTES - 12) });
  expect(Buffer.byteLength(most)).toBe(MAX_MARKETPLACE_BYTES);
  expect((await manifestOf(most))!.manifest === most).toBe(true);
  // A number of four characters there takes 21 as JSON.
  expect(SETUP.plugins.safeParse({ ...git, entry: { manifest: `${most} ` } }).success).toBe(false);
  const outgrown = JSON.stringify({ hooks: Array(300_000).fill(1e20) });
  expect(await manifestOf(outgrown)).toBeNull();
  expect(await manifestOf(outgrown, { skills: ["./greet"] })).toEqual({ skills: ["./greet"] });
  for (const manifest of ["[]", "{", JSON.stringify({ hooks: "\0" })])
    expect(await forged("plugins", "pl1", (r) => put(r, "entry.manifest", manifest), true)).toEqual([
      { key: "archive.record", values: { record: "pl1", at: "entry.manifest" } },
    ]);
});

/** Places of a list's items that name a record, or a path, more than once may: what the items say of it differs. */
const REPEATABLE = new Set([
  // One content at two paths.
  "plugins files[].fileId",
  "plugins native.files[].fileId",
  "skills files[].fileId",
  "skills upstream[].fileId",
  "workflows def.steps[].agentId",
  "workflows def.steps[].toolId",
  "workflows def.steps[].tableId",
  "workflows def.steps[].inputs[].fieldId",
  "workflows def.steps[].filters[].fieldId",
  "pages approvals[].agentId",
  "pages approvals[].approvedById",
]);

test("every list of ids or of files' paths refuses a repeat, whichever record it is in", { timeout: 60_000 }, async () => {
  const listed: string[] = [];
  for (const kind of KINDS)
    for (const { path, schema } of placesOf(RECORDS[kind])) {
      // The item of a list, or a key of its items.
      const named = KINDS.some((k) => patternsOf(schema).includes(String(ID[k])));
      if (/\[\](\.\w+)?$/.test(path) && (named || path.endsWith("[].path")) && !REPEATABLE.has(`${kind} ${path}`)) listed.push(`${kind} ${path}`);
    }
  expect(
    Object.entries(DISTINCT)
      .flatMap(([kind, places]) => places.map((at) => `${kind} ${at}`))
      .sort(),
  ).toEqual([...new Set(listed)].sort());

  for (const kind of SETUP_KINDS)
    for (const at of DISTINCT[kind]) {
      const cut = at.lastIndexOf("[]");
      // The first list a record has there that holds something.
      const list = (record: unknown) =>
        at
          .slice(0, cut)
          .split(".")
          .reduce<unknown[]>(
            (values, step) =>
              values.flatMap((value) => {
                const next = (value as Record<string, unknown> | null | undefined)?.[step.replace("[]", "")];
                return step.endsWith("[]") && Array.isArray(next) ? (next as unknown[]) : [next];
              }),
            [record],
          )
          .find((found): found is unknown[] => Array.isArray(found) && found.length > 0);
      const over = structuredClone({ ...setup() }) as Setup;
      const record = (over[kind] as { id: string }[]).find((r) => list(r) !== undefined);
      if (!record) throw new Error(`the fixture has no list at ${kind} ${at}`);
      const archive = await written();
      forgeRecord(archive, kind, record.id, (r) => list(r)!.push(list(r)![0]));
      const item = list(record)![0];
      const id = typeof item === "string" ? item : (item as Record<string, string>)[at.slice(cut + 3)];
      const say = { key: "archive.repeated", values: { record: record.id, at, id } };
      expect(await problems(archive), `${kind} ${at}`).toEqual([say]);
      // The writer names each id once, as the product may have kept it twice; it can't tell which of two files is a path's.
      list(record)!.push(item);
      if (at.endsWith("path")) expect(await refusal({ [kind]: over[kind] })).toEqual(say);
      else expect((await readBack(await written({ [kind]: over[kind] })))[kind], `${kind} ${at}`).toEqual(setup()[kind]);
    }
});

test("a plugin and a skill from the skill directory stay marked, so an import needs no list of the directory's own", async () => {
  const { plugins, skills } = await readBack(await written());
  expect(plugins.map((p) => p.source !== "generated" && p.community)).toEqual([false, true, false]);
  expect(skills.map((s) => s.community)).toEqual([true, false]);
  // Never left out: an import can't take one for the workspace's own.
  for (const [kind, id] of [
    ["plugins", "pl2"],
    ["skills", "sk1"],
  ] as const)
    expect(await problems(await unmarked(kind, id))).toEqual([{ key: "archive.record", values: { record: id, at: "community" } }]);
});
async function unmarked(kind: SetupKind, id: string) {
  const archive = await written();
  forgeRecord(archive, kind, id, (r) => delete r.community);
  return archive;
}
