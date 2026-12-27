import { expect } from "vitest";
import { type Message, SayError } from "../messages/index.ts";
import { type MemoryArchive, memoryArchive } from "./entries.ts";
import { type ArchiveModel, recordsEntry, SETUP_KINDS, type SetupKind } from "./format.ts";
import { inCode } from "./ids.ts";
import { readArchive } from "./read.ts";
import type { Repair } from "./repairs.ts";
import type { SetupModel, SetupRecord } from "./setup.ts";
import { all, each, forge, forgeRecord, problems } from "./test-support.ts";
import { writeArchive } from "./write.ts";

// A setup with each kind of record, and what the tests do with it.

export const T = (n: number) => `2026-03-0${n}T08:00:00.000Z`;
const SHA = "0123456789abcdef0123456789abcdef01234567";
/** Every secret of the fixture holds it. */
export const MARK = "MARKER-do-not-tell";
export const HASH = "ab".repeat(32);

export const DATA: Omit<ArchiveModel, "rows" | "files"> = {
  workspace: "Acme",
  tables: [
    { id: "t1", ownerId: "p1", name: "Companies", primitive: true, parentFieldId: null, parentRequired: false, managersOnly: false },
    { id: "t2", ownerId: null, name: "Notes", primitive: false, parentFieldId: null, parentRequired: false, managersOnly: true },
  ],
  fields: [
    { id: "f1", ownerId: "p1", tableId: "t1", name: "Name", type: "text", choices: [], position: 0, referencesTableId: null },
    { id: "f2", ownerId: "p2", tableId: "t1", name: "Parent", type: "reference", choices: [], position: 1, referencesTableId: "t1" },
    { id: "f3", ownerId: "p1", tableId: "t1", name: "Logo", type: "attachment", choices: [], position: 2, referencesTableId: null },
    { id: "f4", ownerId: "p1", tableId: "t2", name: "Name", type: "text", choices: [], position: 0, referencesTableId: null },
  ],
};
export const ROWS = [
  {
    id: "r1",
    tableId: "t1",
    ownerId: "p2",
    createdAt: "2026-01-02T03:04:05.123456Z",
    updatedAt: "2026-02-03T04:05:06.789Z",
    version: 7,
    cells: { f1: "Acme" },
  },
];
const BYTES = new TextEncoder().encode("---\nname: greet\ndescription: Greets\n---\n");
const NOTES = new TextEncoder().encode("The plugin's notes, which its owner removed.");
export const FILES = [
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
  access: "workspace",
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
  access: "workspace",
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
  doneWhen: null,
  workspaceKey: false,
  changedById: "p2",
  createdAt: T(1),
  updatedAt: T(2),
  plugin: null,
  ...over,
});
export const poll: SetupRecord<"triggers">["config"] = {
  kind: "poll",
  toolId: "tl1",
  action: "search",
  arguments: JSON.stringify({ query: "after:{{lastPollEpoch}}", nested: { list: [1, null, true] } }),
  itemsPath: "messages",
  idPath: "id",
  interval: 300,
  continuation: { path: "next", argument: "page" },
};
const tool = {
  ownerId: "p1",
  actions: [
    {
      name: "search",
      description: "Searches",
      inputSchema: JSON.stringify({ type: "object", properties: { query: { type: "string" } } }),
      readOnly: true as const,
    },
  ],
  actionsLeftOut: ["huge"],
  refreshedAt: T(3),
  disabled: ["send"],
  pollable: ["search"],
  catalog: null,
  plugin: null,
};
const http = {
  ...tool,
  kind: "http" as const,
  transport: "streamable-http" as const,
  oauthStatus: null,
  signedInAt: null,
  signedInById: null,
  signInMode: "shared" as const,
  connectedById: null,
};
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
const plugin = {
  ownerId: "p1",
  description: "Greets",
  marketplaceId: "mk1",
  url: "https://example.com/plugins.git",
  sha: SHA,
  version: "1.2.0",
  community: false,
  contentDigest: HASH,
  autoUpdateById: null,
  updatedAt: T(2),
};
const step = (id: string) => ({ id, key: id, name: id });
const from = { type: "output" as const, nodeId: "start", name: "text" };

const sent = (id: string) => ({ id, toolId: "tl3" });

const RECORDS: Omit<SetupModel, "items" | "changes"> & { items: SetupRecord<"items">[]; changes: SetupRecord<"changes">[] } = {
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
      autoUpdateById: "p1",
      native: { sha: SHA, digest: `sha256:${HASH}`, scanDigest: HASH, url: null, root: null, files: [{ path: ".mcp.json", fileId: "a2" }] },
      created: {
        tables: [{ tableId: "t1", from: "primitive:Companies" }],
        fields: [{ fieldId: "f2", from: "field:Companies.Parent" }],
        agents: [{ agentId: "ag1", from: "agent:greeter" }],
        triggers: [{ triggerId: "tr1", from: null }],
        tools: [{ toolId: "tl2", from: "server:files" }],
      },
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
      files: [{ path: "greet/SKILL.md", fileId: "a1" }],
    },
    {
      id: "pl3",
      ownerId: "p1",
      name: "Generated: sales",
      description: "What approved proposals created for sales",
      source: "generated",
      created: { tables: [], fields: [], agents: [], triggers: [], tools: [] },
      drafts: [
        { name: "Builder", description: "", systemPrompt: "Build.", harness: "cli", bundles: ["data"], skills: [], tools: [], tables: "all", consults: [] },
      ],
    },
  ],
  pluginTables: [
    {
      ...{ id: "pt1", pluginId: "pl1", tableId: "t1", component: "Companies", fields: [{ fieldId: "f1", name: "Name" }] },
      // As an update keeps it while its parent waits for a table that isn't there yet.
      definition: { name: "Companies", primitive: true, fields: [{ name: "Name", type: "text" }], parent: { field: "Account", required: false } },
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
    {
      ...http,
      id: "tl3",
      name: "Calendar",
      url: "https://calendar.example.com/mcp",
      auth: "oauth",
      oauthStatus: "connected",
      signedInAt: T(2),
      signedInById: "p2",
      connectedById: "p2",
    },
    { ...http, id: "tl4", name: "Search", url: "https://search.example.com/mcp?key=${key}", auth: "none" },
    {
      ...{ ...http, id: "tl7", name: "docs", url: "https://docs.example.com/mcp", auth: "none" },
      plugin: {
        ...{ pluginId: "pl1", component: "docs", overridden: ["url"] },
        upstream: { name: "docs", url: "https://docs.example.com/mcp?design=${design}", transport: "streamable-http" },
      },
    },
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
      config: {
        ...{ kind: "primitive", tableId: "t1", operations: ["created", "updated"], fieldIds: ["f1"] },
        conditions: [
          { fieldId: "f1", op: "is", value: "Acme" },
          { fieldId: null, op: "not-empty", value: null },
        ],
      },
      doneWhen: { wroteIn: { tableId: "t2" }, rowMeets: [{ fieldId: "f1", op: "contains", value: "A" }] },
      plugin: {
        pluginId: "pl1",
        component: "watch",
        upstream: {
          name: "tr3",
          config: { kind: "primitive", tableId: "t1", operations: ["created"], fieldIds: ["f1"], conditions: [{ fieldId: "f1", op: "empty", value: null }] },
          doneWhen: { wroteIn: { tableId: "t1" }, rowMeets: [{ fieldId: "f1", op: "not-empty", value: null }] },
        },
        overridden: ["config"],
      },
    }),
    trigger("tr4", { config: { kind: "job", operations: ["failed"] }, enabled: false }),
    trigger("tr5", {
      config: poll,
      nextFireAt: T(9),
      lastCheckedAt: T(3),
      pollCursor: { lastPoll: T(3), startedAt: T(4), nextPage: "page-2", cutShort: 1, tokenLost: 0 },
      plugin: { pluginId: "pl1", component: "mail", upstream: { config: poll }, overridden: [] },
    }),
    trigger("tr6", { config: { kind: "webhook", events: ["push"] }, webhookUrlAt: T(4), webhookSignature: "hmac" }),
    // What it watched is gone.
    trigger("tr7", {
      config: { kind: "primitive", tableId: null, operations: ["deleted"], fieldIds: [], conditions: null },
      doneWhen: { wroteIn: { tableId: null }, rowMeets: null },
      enabled: false,
    }),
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
      rowVersion: 7,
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
      rowVersion: null,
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
          powers: {
            read: "all",
            addRows: ["t1"],
            startAgents: ["tr1"],
            startWorkflows: ["w1"],
            switchTriggers: { triggers: ["tr1"], agents: ["ag1"] },
            askApproval: { to: ["p2"], changes: { addRows: ["t1"], changeRows: ["t1"], deleteRows: ["t1"] } },
            createTables: true,
          },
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
  settings: [{ id: "st1", checkpoint: 50, strictPermissions: true, budgetTimeZone: "Europe/Paris", budgetsSince: null, releaseNotesById: "p1" }],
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
    { id: "d1", agentId: "ag1", toolId: "tl1", action: "search", decision: "run", strict: true, limits: null },
    {
      id: "d2",
      agentId: "ag1",
      toolId: "tl1",
      action: "send",
      decision: "off",
      strict: false,
      limits: { runWhen: [], neverWhen: [{ argument: "to", operator: "endsWith", value: "@example.com" }], ended: "input" },
    },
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
        current: "https://auth.example.com",
        signIn: "sign-in-1",
        entered: { client_id: "dispand", client_secret: MARK, issuer: null },
        provided: null,
      },
    },
    { ...sent("s11"), field: "oauthClient", issuer: "https://auth.example.com", value: JSON.stringify({ client_id: "dispand", client_secret: MARK }) },
    {
      ...{ ...sent("s12"), field: "oauthTokens", issuer: "https://auth.example.com" },
      value: JSON.stringify({ access_token: MARK, refresh_token: MARK, token_type: "Bearer" }),
    },
    { ...sent("s13"), field: "oauthDiscovery", value: JSON.stringify({ authorizationServerUrl: "https://auth.example.com" }) },
    { id: "s10", toolId: "tl7", field: "pluginUrl", value: `https://docs.example.com/mcp?design=${MARK}` },
    { id: "s7", triggerId: "tr6", field: "signingSecret", value: MARK },
    { id: "s8", triggerId: "tr6", field: "webhookUrlHash", value: HASH },
  ],
};
/** A setup with each kind, and each form of the kinds that have several: its caller's own to change, no two records sharing a list. */
export const setup = () => JSON.parse(JSON.stringify(RECORDS)) as typeof RECORDS;
export type Setup = ReturnType<typeof setup>;

/** An archive of the fixture so changed; what the writer changed in it is added to `repaired`. */
export async function written(
  over: Partial<Setup> = {},
  fields: ArchiveModel["fields"] = [],
  archive = memoryArchive(),
  repaired: Repair[] = [],
): Promise<MemoryArchive> {
  const { items, changes, ...held } = { ...setup(), ...over };
  const { repairs } = await writeArchive(
    archive,
    { ...DATA, fields: [...DATA.fields, ...fields], rows: each(ROWS), files: FILES, ...held, items: each(items), changes: each(changes) },
    "dispand 0.1.0",
  );
  repaired.push(...repairs);
  return archive;
}

export async function readBack(archive: MemoryArchive): Promise<Setup> {
  const read = await readArchive(archive);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const lists = await Promise.all(SETUP_KINDS.map(async (kind) => [kind, await all(read.model[kind] as AsyncIterable<unknown>)] as const));
  return Object.fromEntries(lists) as unknown as Setup;
}

export type Forged = Parameters<Parameters<typeof forgeRecord>[3]>[0];
/**
 * The problems once one record of the setup is changed as `edit` does. The writer, given that record, stops on one of them
 * before it writes anything; or `mends` it, where the product can store such a one, and what it writes is read.
 */
export async function forged(kind: SetupKind, id: string, edit: (record: Forged) => void, mends = false) {
  const archive = await written();
  forgeRecord(archive, kind, id, edit);
  const found = await problems(archive);
  const over = setup();
  edit(over[kind].find((record) => record.id === id) as unknown as Forged);
  // It never writes a key the format doesn't have.
  if (mends) await readBack(await written(over));
  else if (found[0]!.key !== "archive.unknownKey") expect(found).toContainEqual(await refusal(over));
  return found;
}
/** What the writer says of a setup it refuses, with nothing written. */
export async function refusal(over: Partial<Setup>): Promise<Message> {
  const archive = memoryArchive();
  const err: unknown = await written(over, [], archive).catch((err: unknown) => err);
  if (!(err instanceof SayError)) throw new Error("the archive was written", { cause: err });
  expect([...archive.bytes.keys()]).toEqual([]);
  return err.say;
}
/** Sets what a path like `config.tableId` or `approvals.0.code` names. */
export function put(record: object, path: string, value: unknown) {
  const steps = path.split(".");
  const last = steps.pop()!;
  steps.reduce((at, name) => at[name] as Record<string, unknown>, record as Record<string, unknown>)[last] = value;
}

/** The problems of an archive whose kinds are these records, as someone building one by hand would write them. */
export async function handmade(over: Partial<Setup>): Promise<Message[]> {
  const archive = await written();
  for (const [kind, records] of Object.entries(over))
    forge(archive, recordsEntry(kind as SetupKind), () => records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  return problems(archive);
}
