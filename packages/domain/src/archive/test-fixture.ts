import { expect } from "vitest";
import { PLUGIN_MANIFESTS } from "@dispand/runner-protocol";
import { PERMISSIONS } from "../db/schema.ts";
import { type Message, SayError } from "../messages/index.ts";
import { type MemoryArchive, memoryArchive } from "./entries.ts";
import { type ArchiveModel, type InstallKind, LATER_KINDS, type LaterKind, recordsEntry, SETUP_KINDS, type SetupKind } from "./format.ts";
import type { HistoryRecord, RecordOf, WorkspaceModel } from "./history.ts";
import { inCode } from "./ids.ts";
import type { InstallRecord } from "./install.ts";
import { readArchive } from "./read.ts";
import type { Repair } from "./repairs.ts";
import type { SetupModel, SetupRecord } from "./setup.ts";
import { all, each, forge, forgeRecord, problems } from "./test-support.ts";
import { type Model, writeArchive } from "./write.ts";

// The workspace the archive's tests write: a setup, and a history. Each test changes what it needs of them.

export const T = (n: number) => `2026-03-0${n}T08:00:00.000Z`;
export const SHA = "0123456789abcdef0123456789abcdef01234567";
/** Every secret of the fixture holds it. */
export const MARK = "MARKER-do-not-tell";
export const HASH = "ab".repeat(32);

export const DATA: Omit<ArchiveModel, "rows" | "files"> = {
  workspace: "Acme",
  address: "https://dispand.example.com",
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
export const BYTES = new TextEncoder().encode("---\nname: greet\ndescription: Greets\n---\n");
export const NOTES = new TextEncoder().encode("The plugin's notes, which its owner removed.");
export const FILES = [
  { id: "a1", ownerId: "p1", jobId: null, name: "SKILL.md", mediaType: "application/octet-stream" as const, size: BYTES.length, bytes: each([BYTES]) },
  { id: "a2", ownerId: null, jobId: null, name: "notes.md", mediaType: "application/octet-stream" as const, size: NOTES.length, bytes: each([NOTES]) },
];

export const configured = {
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
export const agent: SetupRecord<"agents"> = {
  id: "ag1",
  ownerId: "p1",
  access: "workspace",
  builtIn: null,
  ...configured,
  canWait: false,
  pushDefaultBranch: true,
  harnessId: "h1",
  model: "opus",
  effort: "high",
  modelRule: { v: 1, class: ["frontier"], provider: ["anthropic"], billing: ["workspace"], harnessIds: ["h2", null], effort: null },
  escalations: ["p2"],
  nativePluginIds: ["pl1"],
  cliRules: [{ cli: "claude-code", rule: "Bash(git status)", decision: "allow" }],
  extraInstructions: "Sign as the front desk.",
  plugin: { pluginId: "pl1", component: "greeter", tables: [{ tableId: "t1", name: "Companies" }] },
};
export const trigger = (id: string, over: Partial<SetupRecord<"triggers">>): SetupRecord<"triggers"> => ({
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
  webhookFiltered: [],
  heldAt: null,
  heldById: null,
  heldByAgent: false,
  doneWhen: null,
  workspaceKey: false,
  changedById: "p2",
  createdAt: T(1),
  updatedAt: T(2),
  plugin: null,
  ...over,
});
export const poll: Extract<SetupRecord<"triggers">["config"], { kind: "poll" }> = {
  kind: "poll",
  toolId: "tl1",
  action: "search",
  arguments: JSON.stringify({ query: "after:{{lastPollEpoch}}", nested: { list: [1, null, true] } }),
  itemsPath: "messages",
  idPath: "id",
  interval: 300,
  continuation: { path: "next", argument: "page" },
  filterFields: ["from.address", "labels"],
};
const tool = {
  ownerId: "p1",
  access: "workspace" as const,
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
export const cli = { ownerId: "p1", effort: null, maxWorking: 5, runnerId: "rn1", model: null };
export const cloud = {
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
export const person = {
  ...{ organizationRole: null, emailVerified: true, image: null, language: "fr" as const, lastHere: false, archived: null, tokens: [] as string[] },
  ...{ createdAt: T(1), updatedAt: T(2) },
};
/** A setup with each kind, and each form of the kinds that have several. */
const SETUP: Omit<SetupModel, "items" | "changes" | "takes"> & {
  items: SetupRecord<"items">[];
  changes: SetupRecord<"changes">[];
  takes: SetupRecord<"takes">[];
} = {
  people: [
    {
      id: "p1",
      name: "Ada Example",
      email: "ada@example.com",
      role: "manager",
      description: "Billing and refunds.",
      ...person,
      organizationRole: "owner",
      lastHere: true,
      tokens: ["Monthly report"],
    },
    // Someone who left, and is still named.
    {
      id: "p2",
      name: "Bob Example",
      email: "bob@example.com",
      role: null,
      description: null,
      ...person,
      image: "data:image/png;base64,AA==",
      archived: { at: T(5), here: true },
    },
  ],
  invitations: [{ id: "in1", email: "eve@example.com", role: "member", inviterId: "p1", expiresAt: T(9), fromPage: true }],
  teams: [
    {
      id: "tm3",
      name: "Admins",
      description: null,
      builtin: "admins",
      permissions: [],
      memberIds: [],
      createdAt: "2026-03-01T07:00:00.000Z",
      updatedAt: T(1),
    },
    {
      id: "tm4",
      name: "Managers",
      description: null,
      builtin: "managers",
      permissions: PERMISSIONS.toSorted(),
      memberIds: [],
      createdAt: "2026-03-01T07:00:01.000Z",
      updatedAt: T(1),
    },
    {
      id: "tm5",
      name: "Members",
      description: null,
      builtin: "members",
      permissions: [],
      memberIds: [],
      createdAt: "2026-03-01T07:00:02.000Z",
      updatedAt: T(1),
    },
    { id: "tm1", name: "Finance", description: "Who pays", builtin: null, permissions: [], memberIds: ["p1", "p2"], createdAt: T(1), updatedAt: T(2) },
    { id: "tm2", name: "Support", description: null, builtin: null, permissions: [], memberIds: [], createdAt: T(2), updatedAt: T(2) },
  ],
  runners: [
    {
      id: "rn1",
      ownerId: "p1",
      name: "Office machine",
      lastSeq: 42,
      createdAt: T(1),
      revokedAt: null,
      planCaps: { "claude-code": [], codex: [{ window: "10080", percent: 80 }] },
    },
  ],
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
      templates: [
        { name: "Greeter", description: "", systemPrompt: "Greet warmly.", bundles: [], skills: ["greet"], tools: [], tables: ["Companies"], consults: [] },
      ],
      // An update didn't bring its template to every agent of it: they took this version.
      pending: [{ name: "Greeter", description: "", systemPrompt: "Greet.", bundles: [], skills: ["greet"], tools: [], tables: ["Companies"], consults: [] }],
      entry: { skills: ["./skills/greet"], manifest: JSON.stringify({ mcpServers: { crm: { type: "http", url: "https://crm.example.com/mcp" } } }) },
      autoUpdateById: "p1",
      native: {
        sha: SHA,
        digest: `sha256:${HASH}`,
        scanDigest: HASH,
        url: null,
        root: null,
        files: [{ path: ".mcp.json", fileId: "a2" }],
        manifests: PLUGIN_MANIFESTS,
      },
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
      access: "workspace",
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
      access: "workspace",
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
    trigger("tr2", {
      config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" },
      nextFireAt: T(9),
      lastCheckedAt: T(2),
      heldAt: T(5),
      heldById: "p2",
    }),
    trigger("tr3", {
      config: {
        ...{ kind: "primitive", tableId: "t1", operations: ["created", "updated"], fieldIds: ["f1"], take: { byPriority: true, priorityFieldId: "f1" } },
        conditions: [
          { fieldId: "f1", op: "is", value: "Acme" },
          { fieldId: null, op: "not-empty", value: null },
        ],
      },
      doneWhen: {
        wroteIn: { tableId: "t2" },
        rowMeets: [{ fieldId: "f1", op: "contains", value: "A" }],
        // A command is read, never restored (`imports/values.ts`).
        passes: null,
      },
      plugin: {
        pluginId: "pl1",
        component: "watch",
        upstream: {
          name: "tr3",
          config: {
            kind: "primitive",
            tableId: "t1",
            operations: ["created"],
            fieldIds: ["f1"],
            conditions: [{ fieldId: "f1", op: "empty", value: null }],
            take: { byPriority: true, priorityFieldId: "f1" },
          },
          doneWhen: { wroteIn: { tableId: "t1" }, rowMeets: [{ fieldId: "f1", op: "not-empty", value: null }], passes: null },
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
    trigger("tr6", {
      config: { kind: "webhook", events: ["push"], filterFields: ["action"] },
      webhookUrlAt: T(4),
      webhookSignature: "hmac",
      webhookFiltered: [
        { name: "", count: 1, at: T(4) },
        { name: "issues", count: 3, at: T(5) },
      ],
      ...{ heldAt: T(5), heldByAgent: true },
    }),
    // What it watched is gone.
    trigger("tr7", {
      config: { kind: "primitive", tableId: null, operations: ["deleted"], fieldIds: [], conditions: null, take: null },
      doneWhen: { wroteIn: { tableId: null }, rowMeets: null, passes: null },
      enabled: false,
    }),
  ],
  items: [
    {
      id: "it1",
      triggerId: "tr5",
      key: "m-1",
      content: "",
      firstSeen: T(3),
      status: "baseline",
      message: null,
      jobId: null,
      startedAt: null,
      contentRemovedAt: T(9),
    },
    {
      id: "it2",
      triggerId: "tr5",
      key: "m-2",
      content: '{"id":"m-2"}',
      firstSeen: T(4),
      status: "started",
      message: null,
      jobId: "j1",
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
      jobId: null,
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
      jobId: null,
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
      jobId: null,
      stepId: null,
      rootId: null,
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
      jobId: "j1",
      stepId: "sr5",
      rootId: "ro1",
      createdAt: T(6),
      matched: true,
      waitingTriggerIds: ["tr3"],
    },
  ],
  takes: [
    {
      ...{ id: "tk1", triggerId: "tr3", tableId: "t1", rowId: "r1", state: "done", version: 7, waitingSince: T(6) },
      ...{ eventId: "ch1", jobId: "j1", takenAt: T(5), declinedJobId: null },
    },
    // Declined chains' decisions: one by a Job in the copy, one by a Job gone from it.
    {
      ...{ id: "tk2", triggerId: "tr1", tableId: "t1", rowId: "r1", state: "stopped", version: 7, waitingSince: T(6) },
      ...{ eventId: "ch1", jobId: null, takenAt: null, declinedJobId: "j1" },
    },
    {
      ...{ id: "tk3", triggerId: "tr2", tableId: "t1", rowId: "r1", state: "stopped", version: 7, waitingSince: T(6) },
      ...{ eventId: null, jobId: null, takenAt: null, declinedJobId: "x1" },
    },
  ],
  workflows: [
    {
      id: "w1",
      ownerId: "p1",
      access: "workspace",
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
          {
            ...step("change"),
            type: "wait",
            waitFor: "event",
            tableId: "t1",
            operation: "updated",
            filters: [{ fieldId: null, op: "is", value: from }],
            deadlineHours: 24,
          },
          { ...step("row"), type: "wait", waitFor: "row", tableId: "t1", rowId: from, filters: [{ fieldId: "f1", op: "is", value: from }], deadlineHours: 168 },
          { ...step("until"), type: "wait", waitFor: "time", at: from },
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
      access: "private",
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
      ownerId: "p1",
      access: "workspace",
      title: "Companies",
      createdAt: T(1),
      approvals: [
        {
          version: 1,
          code: `<script>list("${inCode("t1")}", "${inCode("f1")}", "${inCode("r1")}")</script>`,
          powers: {
            read: "all",
            addRows: ["t1"],
            seeWorkLists: ["t1"],
            seeTriggerEvents: true,
            seeTimeline: ["t1"],
            startAgents: ["tr1"],
            startWorkflows: ["w1"],
            switchTriggers: { triggers: ["tr1"], agents: ["ag1"] },
            askApproval: { to: ["p2"], teams: ["tm1"], changes: { addRows: ["t1"], changeRows: ["t1"], deleteRows: ["t1"] } },
            createTables: true,
          },
          agentId: "ag1",
          approvedById: "p1",
          approvedAt: T(2),
        },
        {
          version: 2,
          code: "<p>Hi</p>",
          powers: {
            ...{ read: ["t1"], deleteTables: ["t1"], deleteRows: ["t1"], changeTables: ["t1"], changeRows: ["t1"] },
            invitePeople: { people: [{ email: "ana@example.com", role: "member" }] },
            installPlugins: { plugins: [{ marketplaceId: "mk1", entryName: "greeter", reviewed: "r", skills: ["greet"] }] },
          },
          agentId: null,
          approvedById: null,
          approvedAt: T(3),
        },
      ],
    },
  ],
  // A Custom item's list, one of each subject.
  grants: [
    { id: "gr1", item: { kind: "agent", id: "ag1" }, subject: { kind: "person", personId: "p1" }, level: "manage", createdAt: T(2) },
    { id: "gr2", item: { kind: "table", id: "t1" }, subject: { kind: "team", teamId: "tm1" }, level: "edit", createdAt: T(2) },
    { id: "gr3", item: { kind: "agent", id: "ag1" }, subject: { kind: "everyone" }, level: "view", createdAt: T(3) },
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
  settings: [
    {
      id: "st1",
      checkpoint: 50,
      strictPermissions: true,
      budgetTimeZone: "Europe/Paris",
      budgetsSince: null,
      releaseNotesById: "p1",
      automationsHeldAt: T(4),
      automationsHeldById: "p2",
    },
  ],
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
    // Limits that hold: bound to the action's input and its strict target as they are where it loads.
    {
      ...{ id: "d1", agentId: "ag1", toolId: "tl1", action: "search", decision: "run", strict: true },
      limits: { runWhen: [{ argument: "query", operator: "endsWith", value: "@example.com" }], neverWhen: [], ended: null },
    },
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
    { id: "s14", runnerId: "rn1", field: "runnerTokenHash", value: HASH },
    { id: "s8", triggerId: "tr6", field: "webhookUrlHash", value: HASH },
  ],
};
/** Its caller's own to change, no two records sharing a list. */
export const setup = () => JSON.parse(JSON.stringify(SETUP)) as typeof SETUP;
export type Setup = ReturnType<typeof setup>;

/** The picture a person sent in a private conversation, whose Job's it is. */
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 1]);
const PHOTO = { id: "a3", ownerId: "p2", jobId: "j1", name: "photo.png", mediaType: "image/png" as const, size: PNG.length, bytes: each([PNG]) };
const photo = { fileId: "a3", name: "photo.png", image: true };

export type History = { [K in LaterKind]: RecordOf<K>[] };
type Install = { [K in InstallKind]: InstallRecord<K>[] };
const isLater = (kind: SetupKind | LaterKind): kind is LaterKind => (LATER_KINDS as readonly string[]).includes(kind);
const subject = { kind: "tool" as const, agentId: "ag1", toolId: "tl1", action: "send", current: true, strict: false };
const snapshot: NonNullable<HistoryRecord<"jobs">["agent"]> = {
  agentId: "ag1",
  name: "Greeter",
  harnessId: "h3",
  systemPrompt: "Greet.",
  model: "some-model",
  effort: "high",
  modelRule: { v: 1, class: ["frontier"], provider: [], billing: [], harnessIds: ["h3", "x8"], effort: null },
  catalog: "2026-03",
  skills: [{ skillId: "sk1", name: "greet" }],
  invokedSkillIds: ["sk1"],
  tools: [{ toolId: "tl1", name: "Mail" }],
  bundles: ["data"],
  dataTables: ["t1", "x9"],
  selfLearning: ["agent"],
  consults: ["ag2"],
  escalations: ["p1"],
  only: null,
  current: true,
};
const chat = (agentId: string): HistoryRecord<"jobs">["def"] => ({
  trigger: { type: "manual", field: { id: "tr1", key: "trigger", label: "Chat", type: "chat", agentId, prompt: "Hello" } },
  steps: [],
  edges: [],
});
const button: HistoryRecord<"jobs">["def"] = {
  trigger: { type: "manual", field: { id: "go", key: "trigger", label: "Go", type: "button" } },
  steps: [{ ...step("job"), type: "agent", agentId: "ag1", prompt: "Go." }],
  edges: [{ from: "go", to: "job" }],
};
/** A Job of the workspace's: in no conversation, everyone reads it. */
const job = (id: string, over: Partial<HistoryRecord<"jobs">> = {}): HistoryRecord<"jobs"> => ({
  id,
  ownerId: "p1",
  source: "agent",
  workflowId: null,
  version: 0,
  agentId: "ag1",
  agentName: null,
  triggerId: null,
  madeBy: null,
  def: button,
  agent: null,
  remembered: { allow: [], deny: [] },
  cause: { kind: "user", depth: 0 },
  trigger: { type: "manual", timezone: null, own: false },
  trial: false,
  doneWhen: null,
  rerunOfId: null,
  byOther: false,
  rootId: null,
  status: "succeeded",
  error: null,
  createdAt: T(3),
  finishedAt: T(4),
  failureSeenAt: null,
  failureSeenById: null,
  contentRemovedAt: null,
  steeredAt: null,
  conversationId: null,
  sharedAt: null,
  shareVersion: 0,
  managersOnly: false,
  privateStart: false,
  agentChanged: null,
  setupWakeAt: null,
  setupPostponedAt: null,
  planOverrideUntil: null,
  caseId: null,
  wouldHave: null,
  proof: null,
  ...over,
});
const start: HistoryRecord<"sessions">["start"] = {
  sessionId: "cs1",
  runKey: "run-1",
  systemPrompt: "Greet.",
  prompt: "Hello",
  initialContext: null,
  expectedOutputs: [{ name: "result", description: "What was done" }],
  interactive: true,
  restricted: false,
  steered: false,
  recap: false,
  askTargets: [
    { kind: "agent", agentId: "ag2", name: "Stem", description: "" },
    { kind: "person", personId: "p1", name: "Ada Example", description: "Billing" },
  ],
  escalate: true,
  preferAgents: false,
  asksNobody: false,
  resume: { cliSession: null, sessionId: "cs1" },
  files: [{ fileId: "a3", path: "files/photo.png" }],
};
const stepOf = (id: string, jobId: string, over: Partial<HistoryRecord<"steps">> = {}): HistoryRecord<"steps"> => ({
  id,
  jobId,
  nodeId: "job",
  iteration: 0,
  status: "succeeded",
  sessionId: null,
  chatSelection: null,
  harness: null,
  runsOn: null,
  start: null,
  startDeliveredAt: null,
  lastActivityAt: null,
  idleSince: null,
  resume: null,
  shareVersion: 0,
  resumeAfter: null,
  eventSeq: 0,
  inputsNumbered: 0,
  inputsReceived: 0,
  startInput: null,
  carryFrom: null,
  outputs: null,
  error: null,
  startedAt: T(3),
  finishedAt: T(4),
  harnessId: null,
  matched: null,
  candidates: null,
  working: false,
  turnStatus: "unknown",
  turnId: null,
  interruptible: false,
  interruptedAfter: null,
  codexInputId: null,
  workerStartedForId: null,
  queuedAt: null,
  queueClass: null,
  pendingAction: null,
  wait: null,
  placement: null,
  nativePlugins: null,
  narrowed: null,
  tokens: { input: null, output: null, cacheRead: null, cacheWrite: null },
  ...over,
});
const message = (id: string, over: Partial<HistoryRecord<"messages">> = {}): HistoryRecord<"messages"> => ({
  id,
  jobId: "j1",
  stepId: "sr1",
  authorId: "p2",
  role: "tool",
  text: "shown",
  files: [],
  toolCall: null,
  shown: null,
  args: null,
  createdAt: T(3),
  endedAt: null,
  doneAt: null,
  denied: false,
  deliveredAt: null,
  writtenAt: null,
  input: null,
  carriedIn: null,
  ...over,
});
const question = (id: string, over: Partial<HistoryRecord<"questions">>): HistoryRecord<"questions"> => ({
  id,
  ownerId: null,
  jobId: null,
  spendingId: null,
  pluginId: null,
  stepId: null,
  sessionId: null,
  sessionQuestion: null,
  placement: "notifications",
  kind: "notice",
  payload: { kind: "notice", notice: "upgrade", budgetCents: 10_000, jobLimitCents: 500 },
  remember: null,
  status: "answered",
  answer: null,
  outcome: null,
  createdAt: T(3),
  answeredAt: null,
  answeredBy: null,
  about: null,
  proposalId: null,
  consumedAt: null,
  deliveredAt: null,
  input: null,
  carriedIn: null,
  orphaned: false,
  apart: false,
  rootId: null,
  consultJobId: null,
  addresseeAgentId: null,
  addresseeId: null,
  route: null,
  answerBy: null,
  grantId: null,
  consent: null,
  ...over,
});
const month = { start: "2026-03-01T00:00:00.000Z", end: "2026-04-01T00:00:00.000Z", timeZone: "Europe/Paris" };
const spent = { estimatedMicros: 900_000, subscriptionMicros: 0 };
const spendingOf = (id: string, over: Partial<HistoryRecord<"spending">>): HistoryRecord<"spending"> => ({
  id,
  scope: "workspace",
  agentId: null,
  triggerId: null,
  jobId: null,
  period: null,
  periodStart: month.start,
  periodEnd: month.end,
  settledMicros: 900_000,
  reachedAt: null,
  topUpCents: 0,
  toppedUpById: null,
  muted: false,
  ...over,
});
const audited = (id: string, over: Partial<HistoryRecord<"audit">>): HistoryRecord<"audit"> => ({
  id,
  ownerId: "p2",
  at: "2026-03-03T08:00:00.123456Z",
  actor: { type: "scheduler" },
  agentId: null,
  jobId: null,
  action: "job.created",
  resource: "job",
  resourceId: null,
  result: "ok",
  details: {},
  ...over,
});
const conflicted = {
  ownerId: "p1",
  pluginId: "pl1",
  old: '"Old"',
  mine: `["${inCode("tl1")}"]`,
  next: '"New"',
  merged: null,
  status: "approval" as const,
  jobId: "j9",
  createdAt: T(3),
};
const at = (x: number) => ({ x, y: 0, w: 1, h: 4 });
const widget = { pageId: "op1", layout: { lg: at(0), md: at(1), sm: at(0) }, createdAt: T(3) };
const made = { path: "tone.md", name: "Tone", description: "How they like it", type: "practice" as const, body: "Short." };

/**
 * A history with each kind, each form of the kinds that have several, and an id at each place that holds one. `p2` has a private
 * conversation (`j1`, which consulted `j3`), a private memory and a page of their own; `p1` shared one (`j2`).
 */
const effect = (id: string, state: HistoryRecord<"toolEffects">["state"], settledAt: string | null): HistoryRecord<"toolEffects"> => ({
  ...{
    id,
    jobId: "j1",
    toolId: "tl1",
    action: "send",
    state,
    personal: false,
    personId: null,
    stepId: null,
    questionId: null,
    settledBy: null,
    settledById: null,
  },
  ...{ startedAt: T(2), settledAt },
});
const HISTORY: Omit<History, InstallKind> = {
  deletedWorkflows: [{ id: "dw1", ownerId: "p1", access: "private", name: "Old weekly", version: 2, createdAt: T(1), deletedAt: T(5) }],
  versions: [
    { id: "v1", workflowId: "w1", version: 2, savedById: "p2", def: setup().workflows[0]!.def, createdAt: T(1) },
    { id: "v2", workflowId: "dw1", version: 2, savedById: null, def: setup().workflows[1]!.def, createdAt: T(1) },
    { id: "v3", workflowId: "w1", version: 1, savedById: "p1", def: setup().workflows[1]!.def, createdAt: T(1) },
  ],
  roots: [
    { id: "ro1", ownerId: "p2", kind: "chat", jobId: "j1", jobs: 3, countedFrom: 0, state: "going", dontAsk: false, declinedJobId: null, createdAt: T(3) },
    { id: "ro2", ownerId: null, kind: "event", jobId: "x1", jobs: 100, countedFrom: 0, state: "paused", dontAsk: false, declinedJobId: null, createdAt: T(3) },
    // Stopped by declined checkpoints: one asked on a Job in the copy, one on a Job gone from it.
    { id: "ro3", ownerId: null, kind: "event", jobId: "j1", jobs: 2, countedFrom: 0, state: "stopped", dontAsk: false, declinedJobId: "j1", createdAt: T(3) },
    { id: "ro4", ownerId: null, kind: "event", jobId: "x1", jobs: 2, countedFrom: 0, state: "stopped", dontAsk: false, declinedJobId: "x1", createdAt: T(3) },
  ],
  jobs: [
    job("j1", {
      ownerId: "p2",
      triggerId: "tr1",
      madeBy: { triggerId: "tr1", name: "Chat", limitCents: null },
      def: chat("ag1"),
      agent: snapshot,
      remembered: {
        allow: [subject, { kind: "cli", agentId: "ag1", cli: "codex", rule: "git status" }],
        deny: [{ ...subject, action: "delete" }],
      },
      rootId: "ro1",
      status: "waiting",
      finishedAt: null,
      conversationId: "j1",
      agentChanged: false,
    }),
    job("j2", {
      def: setup().workflows[0]!.def,
      status: "running",
      finishedAt: null,
      conversationId: "j2",
      sharedAt: T(4),
      shareVersion: 1,
      setupWakeAt: T(5),
    }),
    job("j3", {
      ownerId: "p2",
      agentId: "ag2",
      cause: { kind: "consult", questionId: "qu2", jobId: "j1", depth: 1 },
      trigger: { type: "consult", questionId: "qu2", outputs: [{ name: "question", value: "Which tone?" }] },
      conversationId: "j1",
    }),
    job("j4", {
      ...{ source: "workflow", workflowId: "dw1", version: 2, agentId: null, def: null, cause: null, status: "failed", error: "It failed" },
      trigger: { type: "schedule", scheduledFor: T(2) },
      failureSeenAt: T(5),
      failureSeenById: "p1",
    }),
    // A workflow's chat, which is a conversation too.
    job("j5", { source: "workflow", workflowId: "w1", version: 2, agentId: null, def: null, cause: null, contentRemovedAt: T(9), conversationId: "j5" }),
    job("j6", {
      cause: { kind: "event", eventId: "ch2", jobId: "j2", rootJobId: "j2", depth: 1 },
      trigger: { type: "event", eventId: "ev1", outputs: [{ name: "row_id", value: inCode("r1") }] },
    }),
    job("j7", {
      cause: { kind: "poll", triggerId: "tr5", itemId: "it2", depth: 0 },
      trigger: { type: "poll", triggerId: "tr5", itemId: "it2", toolId: "tl1", action: "search", current: true, outputs: [] },
      caseId: "sc1",
      wouldHave: { kind: "change", items: [{ tool: "Mail", action: "send", input: `{"to":"${inCode("r1")}"}` }] },
      ...{
        steeredAt: T(3),
        trial: true,
        doneWhen: {
          wroteInId: "t1",
          rowMeets: [{ fieldId: "f1", op: "is", value: "Acme" }],
          // Read, never restored (`imports/values.ts`): what was checked stays in its proof below.
          passes: null,
        },
      },
      proof: [
        { kind: "claim", text: "Ran the tests: 12 passed.", at: T(4) },
        { kind: "published", repository: "acme/shop", branch: "fix/login", sha: "c".repeat(40), confirmed: false, at: T(4) },
        { kind: "wrote", tableId: "t1", passed: true, at: T(5) },
        { kind: "row", passed: false, gone: false, at: T(5) },
        {
          ...{ kind: "check", runnerId: "rn1", repository: "https://github.com/acme/shop", branch: "fix/login", sha: "b".repeat(40), passed: false },
          // A check of the branch its Job publishes: the commit it had to find.
          expected: "b".repeat(40),
          ...{ exitCode: 1, timedOut: false, error: null, output: "1 test failed", startedAt: T(5), at: T(6), github: null },
          // Accepted without proof by its person at the end of its tries, after one more given; the Question it waited on (any of
          // the archive's, for its id's place).
          ...{ corrected: false, retried: false, more: 1, askingId: "qu4", decided: { outcome: "accepted" as const, personId: "p1", at: T(7) } },
          early: false,
        },
      ],
    }),
    job("j8", {
      cause: { kind: "webhook", triggerId: "tr6", itemId: "it4", depth: 0 },
      trigger: { type: "webhook", triggerId: "tr6", itemId: "it4", outputs: [] },
      // Its agent and its trigger are gone.
      ...{ agentId: null, agentName: "Old clerk", madeBy: { triggerId: "x3", name: "Old hook", limitCents: 200 } },
      // Of a case deleted since.
      ...{ trial: true, caseId: "x13", wouldHave: { kind: "question", questions: ["Which one?"] } },
    }),
    job("j9", { agentId: "ag2", cause: { kind: "stem", pluginId: "pl1", depth: 0 }, trigger: { type: "stem", pluginId: "pl1", outputs: [] } }),
    job("j10", { cause: { kind: "page", pageId: "pg1", depth: 0 }, trigger: { type: "manual", timezone: "Europe/Paris", own: true } }),
    job("j11", { ownerId: "p2", def: chat("ag2"), conversationId: "j11", trigger: { type: "connector", grantId: "cg1" } }),
    job("j12", { cause: { kind: "schedule", scheduledFor: T(2), depth: 0 }, trigger: { type: "schedule", scheduledFor: T(2) }, status: "failed" }),
    job("j14", {
      ...{ agentId: "ag2", cause: { kind: "notes", pluginId: "pl1", depth: 0 }, planOverrideUntil: T(9) },
      trigger: { type: "notes", pluginId: "pl1", readingId: "rl1", outputs: [{ name: "notes", value: "## 1.3.0" }] },
    }),
    // What it failed at is run again, by someone else.
    job("j13", {
      ...{ cause: { kind: "schedule", scheduledFor: T(2), depth: 0 }, trigger: { type: "schedule", scheduledFor: T(2) } },
      ...{ rerunOfId: "j12", byOther: true, doneWhen: { wroteInId: "x9", rowMeets: null, passes: null } },
    }),
  ],
  cases: [
    {
      ...{ id: "sc1", agentId: "ag1", input: { kind: "poll", itemId: "it2", content: '{"id":"m-2"}' }, title: '{"id":"m-2"}', note: null },
      ...{ jobId: null, keptById: "p1", createdAt: T(4), contentUntil: T(9) },
    },
    {
      ...{ id: "sc2", agentId: "ag1", title: "Acme", note: "The odd one", jobId: "j6", keptById: "p2", createdAt: T(5), contentUntil: T(9) },
      input: { kind: "event", eventId: "ev1", outputs: [{ name: "row_id", value: inCode("r1") }] },
    },
    {
      ...{ id: "sc3", agentId: "ag2", title: "hi", note: null, jobId: "j8", keptById: null, createdAt: T(5), contentUntil: T(9) },
      input: { kind: "webhook", itemId: "it4", outputs: [{ name: "body", value: "hi" }] },
    },
  ],
  steps: [
    stepOf("sr1", "j1", {
      nodeId: "tr1",
      status: "waiting",
      sessionId: "cs1",
      chatSelection: { harnessId: "h3", model: null, effort: null, pending: true },
      harness: { harnessId: "h3", kind: "anthropic", runnerId: null, permissionMode: null, model: "some-model", effort: "low" },
      runsOn: "cloud",
      start,
      resume: { cliSession: null, sessionId: "cs1" },
      resumeAfter: { sessionId: "cs1", ended: true },
      finishedAt: null,
      harnessId: "h3",
      matched: { harnessId: "h3", model: null, effort: null, billing: "workspace" },
      turnStatus: "running",
      turnId: "turn-1",
      interruptible: true,
      interruptedAfter: { messageId: "m1" },
      workerStartedForId: "m1",
      queuedAt: T(4),
      queueClass: "person",
      pendingAction: {
        kind: "deliver",
        paused: "budget",
        need: 1000,
        call: { tokens: 10, cap: 20, model: "some-model" },
        by: { scope: "agent", agentId: "ag1", triggerId: null, period: "day", name: "Greeter", never: false },
        plan: null,
      },
      placement: { kind: "workspace" },
      tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
    }),
    stepOf("sr2", "j2", {
      nodeId: "start",
      status: "running",
      // A runner's session has no record: its question names it alike.
      sessionId: "x2",
      harness: { harnessId: "h1", kind: "claude-code", runnerId: "rn1", permissionMode: "acceptEdits", model: null, effort: null },
      runsOn: "rn1",
      resume: { cliSession: "0f6b", sessionId: null },
      resumeAfter: { sessionId: "x12", ended: true },
      inputsNumbered: 3,
      inputsReceived: 2,
      startInput: 1,
      harnessId: "h1",
      codexInputId: "qu3",
      pendingAction: {
        ...{ kind: "resume", paused: "jobLimit", need: null, call: null },
        by: { scope: "trigger", agentId: null, triggerId: "tr5", period: "month", name: null, never: true },
        plan: null,
      },
      placement: { kind: "personal", enrollmentId: "en1", personId: "p1" },
      nativePlugins: [{ pluginId: "pl1", name: "greeter" }],
      narrowed: [{ server: "files", unasked: ["read"], denied: null }],
    }),
    stepOf("sr3", "j3", { outputs: [{ name: "result", value: "Short." }] }),
    stepOf("sr4", "j4", { nodeId: "each", iteration: 2, status: "failed", error: "It failed" }),
    // Its runner's login is at the limit a manager set.
    stepOf("sr7", "j14", {
      ...{ status: "pending", startedAt: null, finishedAt: null },
      pendingAction: {
        ...{ kind: "start", paused: "planLimit", need: null, call: null, by: null },
        plan: { harness: "codex", window: "10080", until: T(9), runnerId: "rn1" },
      },
    }),
    // Every connection its rule matched is taken.
    stepOf("sr6", "j13", {
      ...{ status: "pending", startedAt: null, finishedAt: null, queuedAt: T(4), queueClass: "new" },
      candidates: [
        { harnessId: "h1", model: "opus", effort: null, billing: "workspace", runnerId: "rn1", bypass: false },
        { harnessId: "h3", model: null, effort: "low", billing: "workspace", runnerId: null, bypass: false },
      ],
    }),
    stepOf("sr5", "j1", { nodeId: "add" }),
  ],
  messages: [
    message("m1", { role: "user", text: `Look at ${inCode("t1")}`, files: [photo], deliveredAt: T(3), writtenAt: T(3), input: 1, carriedIn: 1 }),
    message("m2", { role: "assistant", text: "I will. {{name}}", endedAt: T(4) }),
    message("m3", {
      text: "rows_get",
      toolCall: { callId: "call-1", turnId: "turn-1", asked: inCode("r1") },
      shown: {
        ...{ kind: "record", callId: "call-1", turnId: "turn-1", asked: inCode("r1"), tableId: "t1", rowId: "r1" },
        fields: [
          { fieldId: "f1", name: "Name", type: "text", value: "r99" },
          { fieldId: "f2", name: "Parent", type: "reference", rowId: "r1" },
          { fieldId: "f3", name: "Logo", type: "attachment", fileIds: ["a1"] },
          { fieldId: "x6", name: "Size", type: "number", value: 3 },
        ],
      },
      args: [{ name: "id", value: inCode("r1"), cut: false }],
      doneAt: T(4),
    }),
    message("m4", { shown: { kind: "artifact", artifactId: "ar2", title: "Chart", format: "svg", size: 11, replacesId: "ar1" } }),
    message("m5", { shown: { kind: "job", jobId: "j6" } }),
    message("m6", { shown: { kind: "setup" } }),
    message("m7", { role: "user", text: "", shown: { kind: "signed-in", toolId: "tl1", name: "Mail" } }),
    message("m8", { role: "user", text: "", shown: { kind: "model-connected", harnessId: "h3", name: "Anthropic" } }),
    message("m9", { role: "user", text: "", shown: { kind: "agent-set-up", agentId: "ag1", name: "Greeter" } }),
    message("m10", { role: "user", text: "", shown: { kind: "steps-changed" } }),
    message("m15", { role: "user", text: "", shown: { kind: "answer-may-have-run", questionId: "qu1" } }),
    message("m14", {
      role: "user",
      text: "",
      shown: { kind: "switch", from: { harness: "Claude Code", model: null }, to: { harness: "Codex", model: "gpt-5" } },
    }),
    message("m11", { jobId: "j2", stepId: "sr2", authorId: "p1", role: "user", text: "Everyone may read this" }),
    message("m13", { files: [photo], shown: { kind: "file", fileId: photo.fileId, name: photo.name, size: 4 }, denied: true }),
    message("m12", { jobId: "j11", stepId: null, role: "assistant", text: "From an AI app" }),
  ],
  artifacts: [
    {
      id: "ar1",
      jobId: "j1",
      stepId: "sr1",
      messageId: "m4",
      title: "Chart",
      format: "svg",
      code: "<svg></svg>",
      replacesId: null,
      createdAt: T(3),
      runsForIds: ["p2"],
    },
    {
      id: "ar2",
      jobId: "j1",
      stepId: "sr1",
      messageId: "m4",
      title: "Chart",
      format: "svg",
      code: "<svg/>",
      replacesId: "ar1",
      createdAt: T(3),
      runsForIds: [],
    },
  ],
  reads: [
    { id: "rd1", conversationId: "j1", source: { kind: "conversation", jobId: "j11" } },
    { id: "rd2", conversationId: "j1", source: { kind: "memory" } },
    { id: "rd3", conversationId: "j11", source: { kind: "before" } },
    { id: "rd4", conversationId: "j1", source: { kind: "ranOn", runnerId: "rn1" } },
  ],
  // What restricts who may read a run: an item in the copy, and one gone from it.
  limits: [
    { id: "lm1", jobId: "j1", item: { kind: "agent", id: "ag1" }, createdAt: T(4) },
    { id: "lm2", jobId: "j1", item: { kind: "table", id: "x2" }, createdAt: T(4) },
  ],
  queued: [
    {
      ...{ id: "q1", authorId: "p2", jobId: "j1", stepId: "sr1", state: "pending", text: "And then?", skillId: "sk1", files: [photo], error: null },
      ...{ steerTurn: null, messageId: null, acknowledgedAt: null, createdAt: T(4), updatedAt: T(4) },
    },
    {
      ...{ id: "q2", authorId: "p2", jobId: "j1", stepId: "sr1", state: "dispatched", text: "", skillId: null, files: [], error: null },
      ...{ steerTurn: "turn-1", messageId: "m1", acknowledgedAt: T(4), createdAt: T(3), updatedAt: T(3) },
    },
  ],
  sessions: [
    {
      ...{ id: "cs1", stepId: "sr1", harnessId: "h3", model: null, effort: null, start, status: "waiting", turnId: "turn-1" },
      queued: [{ text: "One more thing", files: [photo], messageId: "m7" }],
      pending: {
        ...{ sessionQuestion: "ask-1", callId: "call-2", tool: { toolId: "tl1", action: "send", current: true } },
        payload: {
          kind: "permission",
          toolName: "Mail send",
          input: `{"to":"eve@example.com","row":"${inCode("r1")}"}`,
          canAlwaysAllow: true,
          remembers: null,
        },
      },
      approved: { callId: "call-1", tool: { toolId: "tl1", action: "search", current: false } },
      running: null,
      ...{ reminded: false, seq: 7, lastEvent: '{"type":"tool","name":"Mail send","status":"started"}', createdAt: T(3) },
    },
    {
      ...{
        id: "cs2",
        stepId: "sr3",
        harnessId: "h3",
        model: "some-model",
        effort: "low",
        start: { ...start, sessionId: "cs2", resume: null },
        status: "done",
        turnId: null,
      },
      ...{ queued: [], pending: { sessionQuestion: "ask-2", callId: "call-9", payload: { kind: "consult", agentId: "ag2", question: "Which?" }, tool: null } },
      ...{ approved: null, running: { callId: "call-8", tool: { toolId: "tl1", action: "search", current: true } } },
      ...{ reminded: true, seq: 1, lastEvent: null, createdAt: T(3) },
    },
  ],
  transcript: [
    { id: "ti1", sessionId: "cs1", role: "user", text: `Look at ${inCode("t1")}`, files: [photo], messageId: "m1" },
    {
      ...{ id: "ti2", sessionId: "cs1", role: "assistant", text: "" },
      toolCalls: [{ callId: "call-2", name: "mail_send", args: `{"row":"${inCode("r1")}"}` }],
      raw: '[{"type":"thinking","thinking":"Hm","signature":"c2ln"}]',
    },
    { id: "ti3", sessionId: "cs1", role: "tool", callId: "call-1", name: "mail_search", result: "[]", isError: false },
  ],
  spending: [
    spendingOf("sp1", { toppedUpById: "p1", topUpCents: 100, reachedAt: T(4) }),
    spendingOf("sp2", { scope: "agent", agentId: "ag1", period: "month" }),
    spendingOf("sp3", { scope: "trigger", triggerId: "tr5", period: "day" }),
    // Of a deleted trigger, whose budget still holds its Jobs.
    spendingOf("sp4", { scope: "trigger", triggerId: "x3", period: "month" }),
    spendingOf("sp5", { scope: "jobLimit", jobId: "j7", periodStart: null, periodEnd: null, settledMicros: 0 }),
  ],
  calls: [
    {
      ...{
        id: "ca1",
        at: T(3),
        jobId: "j1",
        stepId: "sr1",
        harnessId: "h3",
        model: "some-model",
        agentId: "ag1",
        agentName: "Greeter",
        triggerId: "tr1",
        triggerName: "Chat",
      },
      ...{ inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 5, costMicros: 900_000, valueMicros: 900_000 },
      ...{ priceNotSet: false, estimated: false, planLogin: false, personal: false, personId: null, enrollmentId: null, provider: "anthropic" },
    },
    // Of a Job retention has removed, and a deleted agent, on a person's own subscription.
    {
      ...{
        id: "ca2",
        at: T(2),
        jobId: "x1",
        stepId: "x10",
        harnessId: null,
        model: "opus",
        agentId: "x7",
        agentName: "Old clerk",
        triggerId: "x3",
        triggerName: "Old hook",
      },
      ...{ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 1, costMicros: 0, valueMicros: null },
      ...{ priceNotSet: true, estimated: true, planLogin: true, personal: true, personId: "p2", enrollmentId: "en1", provider: null },
    },
  ],
  toolEffects: [
    { ...effect("te1", "done", T(3)), stepId: "sr5" },
    // A deleted tool's, made with a person's own account, whose answer was lost: loaded, it is declined by nobody.
    { ...effect("te2", "uncertain", null), toolId: "x5", action: "create_issue", personal: true, personId: "p2" },
    // Settled by a person asked, and by its agent.
    { ...effect("te3", "happened", T(4)), questionId: "qu1", settledBy: "person", settledById: "p1" },
    { ...effect("te4", "notHappened", T(4)), settledBy: "agent" },
  ],
  helpers: [
    {
      ...{ id: "hl1", jobId: "j1", stepId: "sr5", key: "task_1", parentKey: null, status: "completed", description: "Read the tests" },
      ...{ prompt: "Read every test file.", text: "Three failed.", toolCalls: 4, durationMs: 3000, startedAt: T(2), endedAt: T(3) },
      usage: [{ model: "claude-haiku-4-5", input: 100, cacheRead: 50, cacheWrite: 0, cacheWrite1h: 0, output: 40, calls: 2 }],
    },
    // Started by the first, in the same session; stopped with its Job.
    {
      ...{ id: "hl2", jobId: "j1", stepId: "sr5", key: "task_2/run_1", parentKey: "task_1", status: "stopped", description: "" },
      ...{ prompt: "", text: "", toolCalls: 0, durationMs: 0, usage: [], startedAt: T(2), endedAt: null },
    },
  ],
  endedBudgets: [{ id: "eb1", kind: "budget", triggerId: "x3", name: "Old hook", period: "month", cents: 500, setById: "p1", endsAt: month.end }],
  questions: [
    question("qu1", {
      ...{ ownerId: "p2", jobId: "j1", stepId: "sr1", sessionId: "cs1", sessionQuestion: "ask-1", placement: "chat", kind: "approval", status: "pending" },
      payload: { kind: "permission", toolName: "Mail send", input: '{"to":"eve@example.com"}', canAlwaysAllow: false, remembers: null },
      remember: { scopes: ["run", "always"], subject, decisions: null, marked: true },
      about: { tool: "Mail", action: "send", description: "Sends", toolId: "tl1", limit: { why: "ended" } },
      ...{ proposalId: "pp1", addresseeId: "p2", grantId: "ps1" },
    }),
    question("qu2", {
      ...{
        ownerId: "p2",
        jobId: "j1",
        stepId: "sr1",
        sessionId: "cs1",
        sessionQuestion: "ask-0",
        kind: "consult",
        consultJobId: "j3",
        addresseeAgentId: "ag2",
      },
      payload: { kind: "consult", agentId: "ag2", question: "Which tone?" },
      answer: { kind: "consult", outcome: "answered", text: "Short." },
      answeredBy: { type: "agent", agentId: "ag2", jobId: "j3", name: "Stem" },
      answeredAt: T(4),
    }),
    question("qu3", {
      ...{ ownerId: "p1", jobId: "j2", stepId: "sr2", sessionId: "x2", sessionQuestion: "q-1", kind: "question", addresseeId: "p1" },
      payload: { kind: "choice", questions: [{ question: "Which?", header: "Pick", options: [{ label: "A", description: null }], multiSelect: true }] },
      answer: { kind: "choice", answers: [{ question: "Which?", picked: ["A"] }] },
      answeredBy: { type: "user", personId: "p1", replied: false },
      answeredAt: T(4),
      route: { hop: 1, reason: "passed", byId: "p1", triedIds: ["p2", "x11"], left: "timeout" },
      consent: { state: "given", enrollmentId: "en1", personId: "p1", at: T(4) },
    }),
    question("qu4", { jobId: "j4", kind: "question", payload: { kind: "confirm-outputs", values: [{ name: "result", value: "x" }] }, status: "expired" }),
    question("qu5", {
      ...{ jobId: "j6", kind: "approval", status: "pending", rootId: "ro2" },
      payload: { kind: "permission", toolName: "checkpoint", input: '{"jobs":100}', canAlwaysAllow: true, remembers: null },
      consent: { state: "awaiting", enrollmentId: "en1" },
    }),
    question("qu6", { spendingId: "sp1", answer: { kind: "notice", action: "acknowledged" }, answeredBy: { type: "nobody" } }),
    question("qu7", { spendingId: "sp1", payload: { kind: "notice", notice: "warned", ...month, limitCents: 100, ...spent }, status: "pending" }),
    question("qu8", {
      spendingId: "sp2",
      payload: {
        ...{ kind: "notice", notice: "reached", scope: "agent", agentId: "ag1", triggerId: null, period: "month", name: "Greeter", agentName: null, ...month },
        ...{ reachedAt: T(4), budgetCents: 100, amounts: { limitCents: 100, ...spent, reserveMicros: null } },
        reopened: { kind: "chat", since: T(4), personId: "p2", jobId: "j1" },
      },
      answer: { kind: "notice", action: "raised", budget: { cents: 200, period: "month" } },
    }),
    question("qu9", {
      spendingId: "sp3",
      payload: {
        ...{
          kind: "notice",
          notice: "reached",
          scope: "trigger",
          agentId: null,
          triggerId: "tr5",
          period: "day",
          name: "New mail",
          agentName: "Greeter",
          ...month,
        },
        ...{ reachedAt: T(4), budgetCents: 100, amounts: { limitCents: 100, ...spent, reserveMicros: 10 }, reopened: null },
      },
      answer: { kind: "notice", action: "muted", until: month.end },
    }),
    question("qu10", {
      spendingId: "sp5",
      payload: { kind: "notice", notice: "jobLimit", source: { kind: "job", jobId: "j7" }, agentName: "Greeter", openedAt: T(4) },
      answer: { kind: "notice", action: "let-go-on", cents: 100 },
    }),
    question("qu11", {
      spendingId: "sp4",
      payload: { kind: "notice", notice: "jobLimit", source: { kind: "trigger", triggerId: "tr5", name: null }, agentName: null, openedAt: T(4) },
      answer: { kind: "notice", action: "topped-up", cents: 100 },
    }),
    question("qu12", { pluginId: "pl1", payload: { kind: "notice", notice: "pluginScan", scan: "lateWarnings", count: 2, byId: "p1" }, status: "pending" }),
    question("qu13", { spendingId: "sp1", payload: { kind: "notice", notice: "exported", personId: "p1", at: T(4), purpose: "move" }, addresseeId: "p2" }),
    question("qu14", { spendingId: "sp1", payload: { kind: "notice", notice: "imported", personId: "p1", at: T(4) }, addresseeId: "p2" }),
    question("qu15", {
      spendingId: "sp1",
      payload: { kind: "notice", notice: "automationsHeld", personId: "p1" },
      answer: { kind: "notice", action: "released" },
    }),
    question("qu20", {
      spendingId: "sp1",
      payload: {
        kind: "notice",
        notice: "accessHeld",
        source: { kind: "workflow", workflowId: "w1" },
        closed: { kind: "agent", id: "ag1" },
        askId: "p1",
        openedAt: T(4),
      },
      addresseeId: "p2",
      status: "pending",
    }),
    question("qu21", {
      spendingId: "sp1",
      payload: {
        kind: "notice",
        notice: "accessHeld",
        source: { kind: "trigger", triggerId: "tr5" },
        closed: { kind: "trigger", id: "tr5" },
        askId: null,
        openedAt: T(4),
      },
      addresseeId: "p2",
      answer: { kind: "notice", action: "released" },
    }),
    question("qu22", {
      spendingId: "sp1",
      payload: {
        kind: "notice",
        notice: "accessHeld",
        source: { kind: "trigger", triggerId: "tr5" },
        closed: { kind: "account", id: "tl1" },
        askId: "p1",
        openedAt: T(4),
      },
      addresseeId: "p2",
      answer: { kind: "notice", action: "released" },
    }),
  ],
  proposals: [
    {
      ...{
        id: "pp1",
        ownerId: "p2",
        jobId: "j1",
        agentId: "ag1",
        plugin: "Acme Law",
        outcome: "Route requests",
        difference: "They reach On-call.",
        status: "asked",
      },
      items: [
        {
          ...{
            tool: "tools_create",
            input: '{"name":"Mail"}',
            from: null,
            usedAt: T(4),
            pending: false,
            failed: true,
            interrupted: true,
            reason: '{"key":"triggers.moved"}',
            overHold: T(4),
            contentRemoved: false,
          },
          ...{ created: inCode("tl1"), nameField: null, toolPermissions: null, shown: null },
        },
        {
          ...{
            tool: "agents_create",
            input: '{"toolIds":[{"$item":0}]}',
            from: "agent:greeter",
            usedAt: null,
            pending: false,
            failed: false,
            interrupted: false,
            reason: null,
            overHold: null,
            contentRemoved: false,
          },
          ...{ created: null, nameField: null, shown: '{"rights":[]}' },
          toolPermissions: [
            { toolId: "tl1", unasked: ["search"], current: true, strict: false },
            { toolId: { $item: 0 }, unasked: [], current: true, strict: false },
          ],
        },
      ],
      groups: [{ name: "Route", items: [0, 1] }],
      notes: null,
      setupNotes: [`Turn on ${inCode("tr2")} last`],
      ...{ questionId: "qu1", createdAt: T(3), settledAt: null },
    },
    // A fix of its reading of a plugin's newer version, for whom owns what it changes.
    {
      ...{ id: "pp2", ownerId: "p1", jobId: "j14", agentId: "ag2", plugin: null, outcome: "Greet as before", difference: "The tool has another name." },
      items: [
        {
          ...{ tool: "agents_update", input: `{"id":"${inCode("ag1")}"}`, from: null, usedAt: null, pending: false, failed: false, interrupted: false },
          ...{ reason: null, overHold: null },
          ...{ contentRemoved: false, created: null, nameField: null, toolPermissions: null, shown: null },
        },
      ],
      groups: null,
      notes: {
        ...{ readingId: "rl1", pluginId: "pl1", sha: "b".repeat(40), toId: "p2" },
        edits: [
          {
            ...{ kind: "agent", useId: "ag1", field: "instructions", before: "Greet.", after: "Greet with `files`.", answers: `tool:${inCode("tl2")}` },
            mark: "files",
          },
        ],
      },
      setupNotes: null,
      ...{ status: "draft", questionId: null, createdAt: T(4), settledAt: null },
    },
  ],
  setupSteps: [
    {
      ...{ id: "ss1", jobId: "j1", title: "Add a sender", note: "Or no mail goes out", instructions: ["Open the settings"], otherwise: "I will use yours" },
      ...{ required: true, state: "done", createdAt: T(3), changedAt: T(4), manager: null },
    },
    {
      ...{
        id: "ss2",
        jobId: "j1",
        title: "A manager adds a tool",
        note: null,
        instructions: [],
        otherwise: null,
        required: true,
        state: "open",
        createdAt: T(3),
        changedAt: null,
      },
      manager: {
        items: [{ tool: "tools_create", input: '{"name":"Mail"}', current: { version: 2, name: "Weekly" }, overHold: T(4) }],
        fromId: "pp1",
        plugin: null,
        notes: ["Ask Ada"],
        proposalId: "pp1",
        toId: "p1",
        stopped: false,
      },
    },
  ],
  conflicts: [
    { ...conflicted, id: "cf1", kind: "tool", toolId: "tl2", field: "url" },
    { ...conflicted, id: "cf2", kind: "tool", toolId: "tl2", field: "name" },
    { ...conflicted, id: "cf3", kind: "trigger", triggerId: "tr3", field: "config" },
    { ...conflicted, id: "cf4", kind: "table", tableId: "t1", field: "changes" },
    { ...conflicted, id: "cf5", kind: "skill_file", skillId: "sk1", field: "file:greet/SKILL.md", mine: null },
  ],
  releaseNotes: [
    {
      ...{ id: "rl1", pluginId: "pl1", sha: "b".repeat(40), version: "1.3.0", jobId: "j14", status: "drafted", reason: null },
      uses: [{ element: `tool:${inCode("tl2")}`, kind: "agent", user: inCode("ag1"), name: "Greeter", ownerId: "p2", via: "toolIds", edited: true }],
      ...{ changed: [`tool:${inCode("tl2")}`], shown: [{ text: `agent:${inCode("ag1")}|instructions`, digest: HASH }], noNotes: false, createdAt: T(4) },
    },
    {
      ...{ id: "rl2", pluginId: "pl2", sha: SHA, version: null, jobId: null, status: "failed", reason: "harness" },
      ...{ uses: [], changed: [], shown: null, noNotes: true, createdAt: T(4) },
    },
  ],
  fires: [
    { id: "fi1", ownerId: "p1", triggerId: "tr2", workflowId: null, scheduledFor: T(2), status: "started", jobId: "j12", message: null, createdAt: T(2) },
    { id: "fi2", ownerId: "p1", triggerId: null, workflowId: "dw1", scheduledFor: T(2), status: "refused", jobId: null, message: "Off", createdAt: T(2) },
  ],
  events: [
    {
      ...{
        id: "ev1",
        ownerId: "p1",
        operation: "updated",
        actor: { type: "user", personId: "p2" },
        agentId: null,
        rootId: "ro2",
        createdAt: T(3),
        processedAt: T(3),
        contentRemovedAt: null,
      },
      about: {
        ...{ kind: "row", tableId: "t1", rowId: "r1", rowVersion: 6, changedFieldIds: ["f1", "x6"] },
        before: [{ fieldId: "f1", value: "Old" }],
        after: [
          { fieldId: "f1", value: "Acme" },
          { fieldId: "x6", value: 3 },
        ],
      },
    },
    {
      ...{
        id: "ev2",
        ownerId: "p2",
        operation: "created",
        actor: { type: "job", jobId: "j1" },
        agentId: "ag1",
        rootId: "ro1",
        createdAt: T(3),
        processedAt: T(3),
        contentRemovedAt: null,
      },
      about: { kind: "question", questionId: "qu1", asked: "approval", jobId: "j1", agentId: "ag1", stepId: "sr1" },
    },
    // A trigger on Jobs still has to see it.
    {
      ...{
        id: "ev3",
        ownerId: "p1",
        operation: "failed",
        actor: { type: "step", jobId: "j5", stepId: "sr4" },
        agentId: null,
        rootId: null,
        createdAt: T(4),
        processedAt: null,
        contentRemovedAt: null,
      },
      about: { kind: "job", jobId: "j7", agentId: "ag1", triggerId: "tr5", cause: "poll", status: "failed" },
    },
  ],
  eventFires: [
    {
      id: "ef1",
      ownerId: "p1",
      triggerId: "tr3",
      eventId: "ev1",
      status: "started",
      jobId: "j6",
      message: null,
      heldBy: null,
      createdAt: T(3),
      startedAt: T(3),
    },
    {
      ...{ id: "ef2", ownerId: "p1", triggerId: "tr4", eventId: "ev3", status: "deferred", jobId: null, message: null, createdAt: T(4), startedAt: null },
      heldBy: { scope: "agent", agentId: "ag1", triggerId: null, period: "day" },
    },
    {
      ...{ id: "ef3", ownerId: null, triggerId: "tr7", eventId: "ch2", status: "stopped", jobId: null, message: null, createdAt: T(4), startedAt: null },
      heldBy: { scope: "trigger", agentId: null, triggerId: "tr7", period: "month" },
    },
  ],
  notes: [{ id: "no1", jobId: "j6", addresseeId: "p1", text: "3 drafts wait in your mail.", createdAt: T(4), readAt: null, emailedAt: T(5) }],
  polls: [{ id: "po1", ownerId: "p1", triggerId: "tr5", at: T(3), status: "polled", found: 3, fresh: 1, message: null }],
  audit: [
    audited("au1", {
      ...{ actor: { type: "job", jobId: "j1" }, agentId: "ag1", jobId: "j1", resourceId: "j1" },
      details: {
        ...{
          agentId: "ag1",
          agentName: "Greeter",
          harnessId: "h3",
          triggerId: "tr1",
          rootId: "ro1",
          questionId: "qu1",
          consultedJobId: "j3",
          proposalId: "pp1",
          helperId: "hl1",
        },
        ...{
          toolId: "tl1",
          tableId: "t1",
          rowId: "r1",
          eventId: "ev1",
          grantId: "cg1",
          enrollmentId: "en1",
          setupStepId: "ss1",
          rerunOfJobId: "j12",
          writerJobId: "j3",
          noteId: "no1",
          messageId: "m4",
          attachmentId: "a3",
          elementId: "ag1",
          to: "p1",
          from: "p2",
          addedUserIds: ["p1"],
          removedUserIds: ["p2"],
        },
        ...{ causeKind: "user", limit: 500, reason: "jobLimit" },
      },
    }),
    audited("au2", {
      ...{ actor: { type: "user", personId: "p2" }, action: "memory.written", resource: "memory", resourceId: "pm1" },
      details: { memoryId: "pm1", scope: "person", userId: "p2", runnerId: "rn1", workspaceId: "x12", grantId: "ps1" },
    }),
    audited("au3", {
      ownerId: null,
      actor: { type: "agent", agentId: "ag1" },
      action: "event.recorded",
      resource: "table",
      resourceId: "job",
      details: { tableId: "job" },
    }),
    // As an earlier version recorded, and this one no longer does.
    audited("au4", { action: { earlier: "job.retired" }, result: "refused" }),
  ],
  privateMemories: [
    {
      id: "pm1",
      personId: "p2",
      agentId: "ag1",
      ownerId: "p2",
      ...made,
      writtenBy: { agentId: "ag1", configure: false },
      acceptedAt: null,
      removedAt: null,
      updatedAt: T(4),
    },
  ],
  revisions: [
    { id: "rv1", memoryId: "me1", revision: 1, ...made, removed: false, author: { type: "user" }, createdAt: T(3) },
    {
      id: "rv2",
      memoryId: "pm1",
      revision: 1,
      ...made,
      removed: false,
      author: { type: "agent", agentId: "ag1", jobId: "j1", configure: false },
      createdAt: T(4),
    },
  ],
  ownPages: [{ id: "op1", ownerId: "p2", access: "private", title: "Mine", createdAt: T(3) }],
  widgets: [
    { ...widget, id: "wi1", title: "Every step", type: "workflow-form", workflowId: "w1" },
    { ...widget, id: "wi2", title: "Chat", type: "trigger-form", triggerId: "tr1" },
    { ...widget, id: "wi3", title: "Companies", type: "grid", tableId: "t1", fieldIds: ["f1", "f2"], coverFieldId: "f3" },
    { ...widget, id: "wi4", title: "Companies", type: "table", tableId: "t1", fieldIds: ["f1"], sort: { fieldId: "f1", dir: "desc" } },
    {
      ...widget,
      id: "wi5",
      title: "Count",
      type: "number",
      tableId: "t1",
      filters: [{ fieldId: "f1", op: "not-empty", value: null }],
      measure: { op: "count" },
    },
    {
      ...widget,
      id: "wi6",
      title: "By week",
      type: "chart",
      tableId: "t1",
      filters: [],
      measure: { op: "sum", fieldId: "f2" },
      groupBy: { fieldId: "f1", step: "week" },
      showAs: "line",
    },
  ],
  pins: [
    { id: "pi1", pageId: "pg1", personId: "p1", createdAt: T(3) },
    { id: "pi2", pageId: "op1", personId: "p2", createdAt: T(4) },
  ],
};
const app = { disabled: false, skipConsent: null, enableEndSession: null, subjectType: null, scopes: ["offline_access"], clientCredentialsScopes: [] };
const issued = {
  ...{ clientId: "cl1", connectionId: "cg1", inSession: true, code: HASH, resources: ["https://dispand.example.com/mcp"], requestedUserInfoClaims: null },
  ...{ expiresAt: T(9), createdAt: T(3), revoked: null, confirmation: null, scopes: ["offline_access"] },
};
/** A pair of the curve's, made for the tests alone. */
export const PAIR = {
  publicKey: "BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU",
  privateKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAE",
};
/** What a token's hash looks like, one for each letter. */
export const hashOf = (letter: string) => letter.repeat(43);
const INSTALL: Install = {
  accounts: [
    {
      ...{ id: "ac1", personId: "p1", providerId: "credential", accountId: null, password: `${MARK}:hash`, scope: null, createdAt: T(1), updatedAt: T(1) },
      twoFactor: { secret: `${MARK}-totp`, backupCodes: `${MARK}-codes`, verified: true },
    },
    {
      ...{ id: "ac2", personId: "p1", providerId: "somewhere", accountId: "1234", password: null, scope: "email", createdAt: T(2), updatedAt: T(3) },
      twoFactor: null,
    },
  ],
  organizations: [{ id: "or1", name: "Acme", filesQuotaBytes: null, personRetentionDays: 30, auditRetentionDays: 365, contentRetentionDays: 60 }],
  enrollments: [
    {
      ...{
        id: "en1",
        enrolledAs: "enr_1",
        runnerId: "rn1",
        personId: "p1",
        harness: "claude-code",
        identity: `sha256:${"cd".repeat(32)}`,
        signInNeeded: true,
        createdAt: T(2),
      },
      limits: { windows: [{ minutes: 300, usedPercent: 12.5, resetsAt: 1_800_000_000_000, model: null, reportedAt: T(2) }], reached: false, reportedAt: T(3) },
    },
    {
      ...{
        id: "en2",
        enrolledAs: "enr_2",
        runnerId: "rn1",
        personId: "p2",
        harness: "codex",
        identity: `sha256:${"ef".repeat(32)}`,
        signInNeeded: false,
        createdAt: T(2),
      },
      limits: null,
    },
  ],
  personalGrants: [
    { id: "ps1", stepId: "sr2", runnerId: "rn1", enrollmentId: "en1", personId: "p1", expiresAt: T(4), createdAt: T(3) },
    // Its enrollment was replaced since.
    { id: "ps2", stepId: "sr1", runnerId: "rn1", enrollmentId: "x20", personId: "x21", expiresAt: T(4), createdAt: T(3) },
  ],
  planCaps: [
    {
      ...{ id: "pc1", personId: "p2", harness: "claude-code", updatedAt: T(3) },
      caps: [
        { window: "300", percent: 90 },
        { window: "10080:Opus", percent: 50 },
      ],
    },
  ],
  clients: [
    {
      ...{ ...app, id: "cl1", identifier: "https://app.example.com/client.json", secret: `${MARK}-client`, discoveryId: "cimd", personId: "p1" },
      ...{ createdAt: T(1), updatedAt: null, name: "An app", uri: null, icon: null, contacts: ["help@example.com"], tos: null, policy: null },
      ...{ softwareId: "app", softwareVersion: "1", softwareStatement: null, redirectUris: ["https://app.example.com/callback"] },
      ...{ postLogoutRedirectUris: null, backchannelLogoutUri: null, backchannelLogoutSessionRequired: null, tokenEndpointAuthMethod: "none" },
      ...{ applicationType: "web", jwks: '{"keys":[]}', jwksUri: null, grantTypes: ["authorization_code"], responseTypes: ["code"], requirePKCE: true },
      ...{ dpopBoundAccessTokens: false, metadata: '{"more":1}' },
    },
  ],
  resources: [
    {
      ...{ id: "rs1", identifier: "https://dispand.example.com/mcp", name: "MCP", accessTokenTtl: 3600, refreshTokenTtl: null, signingAlgorithm: null },
      ...{ signingKeyId: null, allowedScopes: ["offline_access"], customClaims: null, dpopBoundAccessTokensRequired: false, disabled: false },
      ...{ createdAt: T(1), updatedAt: T(1), policyVersion: 1, metadata: null },
    },
  ],
  clientResources: [{ id: "cr1", clientId: "cl1", resourceId: "rs1", metadata: null, createdAt: T(1) }],
  connections: [
    { id: "cg1", personId: "p1", clientId: "cl1", label: "app.example.com", createdAt: T(3), endedAt: null, endReason: null },
    { id: "cg2", personId: "p2", clientId: "x22", label: "Claude", createdAt: T(2), endedAt: T(3), endReason: "access-lost" },
  ],
  refreshTokens: [
    { ...issued, id: "rt1", hash: hashOf("a"), personId: "p1", revoked: T(4), rotatedAt: T(4), rotationReplayExpiresAt: T(5), authTime: T(3) },
    { ...issued, id: "rt2", hash: hashOf("b"), personId: "p1", rotatedAt: null, rotationReplayExpiresAt: null, authTime: T(3) },
  ],
  accessTokens: [
    { ...issued, id: "at1", hash: hashOf("c"), personId: "p1", refreshTokenId: "rt2", confirmation: '{"jkt":"x"}' },
    { ...issued, id: "at2", hash: null, personId: null, connectionId: null, inSession: false, refreshTokenId: null },
  ],
  consents: [
    {
      ...{ id: "cn1", clientId: "cl1", personId: "p1", connectionId: "cg1", resources: null, requestedUserInfoClaims: null },
      ...{ scopes: ["offline_access"], createdAt: T(3), updatedAt: T(3) },
    },
  ],
  assertions: [{ id: "as1", digest: "ZGlnZXN0", expiresAt: T(4) }],
  pushKeys: [{ id: "pk1", ...PAIR, createdAt: T(1) }],
  pushSubscriptions: [
    {
      ...{ id: "pb1", personId: "p1", endpoint: `https://push.example.com/${MARK}`, keys: { p256dh: `${MARK}-p`, auth: `${MARK}-s` } },
      ...{ label: "Firefox on Linux", language: "en", createdAt: T(1) },
    },
  ],
  pushDeliveries: [
    { id: "pd1", aboutId: "qu1", subscriptionId: "pb1", sentAt: T(3) },
    { id: "pd2", aboutId: "j12", subscriptionId: "pb1", sentAt: T(5) },
    { id: "pd3", aboutId: "no1", subscriptionId: "pb1", sentAt: T(5) },
  ],
  notificationSettings: [
    {
      id: "ns1",
      personId: "p1",
      waiting: true,
      jobFailed: false,
      note: true,
      push: true,
      email: true,
      emailOnAt: T(2),
      updatedAt: T(2),
      ...{ summaryHour: 8, summaryTimeZone: "Europe/Paris" },
    },
    {
      id: "ns2",
      personId: "p2",
      waiting: true,
      jobFailed: true,
      note: false,
      push: false,
      email: false,
      emailOnAt: null,
      updatedAt: T(3),
      ...{ summaryHour: null, summaryTimeZone: null },
    },
  ],
  summaries: [
    { id: "ms1", personId: "p1", on: "2026-03-05", from: T(4), at: T(5) },
    { id: "ms2", personId: "p2", on: "2026-03-04", from: null, at: null },
  ],
  emailSends: [{ id: "es1", personId: "p1", sentAt: T(5) }],
  emailDeliveries: [
    { id: "ed1", aboutId: "qu1", personId: "p1", sentAt: T(4) },
    { id: "ed2", aboutId: "j12", personId: "p1", sentAt: T(5) },
  ],
};
/** The history, and what is bound to the install, which each names of the other. */
export const history = (): History => structuredClone({ ...HISTORY, ...INSTALL });

/** The least history the setup names: what an item started, and who changed a row. */
export const past = () => ({ roots: [history().roots[0]!], jobs: [history().jobs[0]!], steps: [history().steps.at(-1)!] });

/** The fixture's archive with what `over` changes of it: its setup with the least history, or the whole history. What the writer changed in it is added to `repaired`. */
export async function written(
  over: Partial<Setup & History> = {},
  fields: ArchiveModel["fields"] = [],
  archive = memoryArchive(),
  repaired: Repair[] = [],
  what = past(),
): Promise<MemoryArchive> {
  const held: Record<string, unknown> = { ...setup(), ...what, ...over };
  const streams = Object.fromEntries((["items", "changes", "takes", ...LATER_KINDS] as const).map((kind) => [kind, each((held[kind] ?? []) as unknown[])]));
  const model = { ...DATA, fields: [...DATA.fields, ...fields], rows: each(ROWS), files: FILES, ...held, ...streams } as unknown as Model;
  const { repairs } = await writeArchive(archive, model, "dispand 0.1.0");
  repaired.push(...repairs);
  return archive;
}
/** The fixture's archive with its whole history. */
export const withHistory = (over: Partial<Setup & History> = {}, archive = memoryArchive(), repaired: Repair[] = []) =>
  written({ files: [...FILES, PHOTO], ...over } as Partial<Setup & History>, [], archive, repaired, history());

export async function readModel(archive: MemoryArchive): Promise<WorkspaceModel> {
  const read = await readArchive(archive);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  return read.model;
}
export async function readBack(archive: MemoryArchive): Promise<Setup> {
  const model = await readModel(archive);
  const lists = await Promise.all(SETUP_KINDS.map(async (kind) => [kind, await all(model[kind] as AsyncIterable<unknown>)] as const));
  return Object.fromEntries(lists) as unknown as Setup;
}
export async function readHistory(archive: MemoryArchive): Promise<History> {
  const model = await readModel(archive);
  const found: Record<string, unknown[]> = {};
  for (const kind of LATER_KINDS) found[kind] = await all<unknown>(model[kind]);
  return found as unknown as History;
}

export type Forged = Parameters<Parameters<typeof forgeRecord>[3]>[0];
/**
 * The problems once one record is changed as `edit` does. The writer, given that record, stops on one of them, for one of
 * the setup before it writes anything; or `mends` it, where the product can store such a one, and what it writes is read.
 */
export async function forged(kind: SetupKind | LaterKind, id: string, edit: (record: Forged) => void, mends = false) {
  const past = isLater(kind);
  const archive = await (past ? withHistory() : written());
  forgeRecord(archive, kind, id, edit);
  const found = await problems(archive);
  // Through JSON, so that two records share no list.
  const over = JSON.parse(JSON.stringify(past ? history() : setup())) as Setup & History;
  edit((over[kind] as { id: string }[]).find((record) => record.id === id) as unknown as Forged);
  // It never writes a key the format doesn't have.
  if (mends) await readModel(await (past ? withHistory(over) : written(over)));
  else if (found[0]!.key !== "archive.unknownKey") expect(found).toContainEqual(await refusal(over, past));
  return found;
}
/** What the writer says of what it refuses, with nothing written but before its history. */
export async function refusal(over: Partial<Setup & History>, past = false): Promise<Message> {
  const archive = memoryArchive();
  const err: unknown = await (past ? withHistory(over, archive) : written(over, [], archive)).catch((err: unknown) => err);
  if (!(err instanceof SayError)) throw new Error("the archive was written", { cause: err });
  if (!past) expect([...archive.bytes.keys()]).toEqual([]);
  expect([...archive.bytes.keys()]).not.toContain("manifest.json");
  return err.say;
}
/** Sets what a path like `config.tableId` or `approvals.0.code` names. */
export function put(record: object, path: string, value: unknown) {
  const steps = path.split(".");
  const last = steps.pop()!;
  steps.reduce((at, name) => at[name] as Record<string, unknown>, record as Record<string, unknown>)[last] = value;
}

/** The problems of an archive whose kinds are these records, as someone building one by hand would write them. */
export async function handmade(over: Partial<Setup & History>): Promise<Message[]> {
  const kinds = Object.entries(over) as [SetupKind | LaterKind, object[]][];
  const archive = await (kinds.some(([kind]) => isLater(kind)) ? withHistory() : written());
  for (const [kind, records] of kinds) forge(archive, recordsEntry(kind), () => records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  return problems(archive);
}
