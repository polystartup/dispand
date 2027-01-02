import { placeBelow } from "@dispand/domain/pages/layout";
import type { Outputs } from "./fake-api.ts";

// Rows as the API answers them, each filled in so a test names only what it checks. A field the
// procedure renames or adds makes these stop compiling.

export const agentRow = (given: Partial<Outputs["agents"]["list"][number]> = {}): Outputs["agents"]["list"][number] => ({
  id: "agent_1",
  ownerId: "user_1",
  access: "workspace",
  name: "Clerk",
  description: "",
  harnessId: "harness_1",
  modelRule: null,
  systemPrompt: "",
  plugin: null,
  template: null,
  extraInstructions: "",
  bundles: [],
  dataTables: [],
  selfLearning: [],
  consultMode: "disabled",
  escalateMode: "disabled",
  preferAgents: false,
  canWait: true,
  pushDefaultBranch: false,
  keepsOwnSettings: false,
  ...given,
});

export const tableRow = (given: Partial<Outputs["tables"]["list"][number]> = {}): Outputs["tables"]["list"][number] => ({
  id: "tbl_1",
  name: "Clients",
  managersOnly: false,
  primitive: false,
  plugin: null,
  rowCount: 0,
  updatedAt: new Date("2026-11-12T10:00:00Z"),
  ...given,
});

export const runnerRow = (
  given: { id?: string; name?: string; tools?: string[]; kind?: "container" | "bare" | "unknown"; sandboxImages?: boolean } = {},
): Outputs["runners"]["list"][number] => ({
  id: "runner_1",
  name: "Workstation",
  access: "workspace",
  mine: false,
  paused: false,
  status: "online",
  kind: "container",
  sandboxImages: true,
  runnerUpdate: "current",
  draining: null,
  lastSeenAt: null,
  clis: { sandboxed: true },
  tools: [],
  planLimits: {},
  planCaps: {},
  disk: null,
  unheld: [],
  ...given,
});

type Plugin = Outputs["plugins"]["list"][number];
type PluginRow<Source extends Plugin["source"]> = Extract<Plugin, { source: Source }>;
const pluginParts = {
  packageId: null,
  id: "plugin_1",
  name: "law-firm",
  description: "",
  updatedAt: new Date("2026-11-12T10:00:00Z"),
  agents: [],
  tables: [],
  fields: [],
  triggers: [],
  definitions: { agents: [], primitives: [], triggers: [] },
  notImported: [],
  nativeBehind: false,
  community: false,
  autoUpdate: { by: null, scanned: false },
  availableSha: null,
  found: null,
  history: null,
};

export const marketplacePlugin = (given: Partial<PluginRow<"marketplace">> = {}): PluginRow<"marketplace"> => ({
  ...pluginParts,
  source: "marketplace",
  marketplace: "Tools",
  url: null,
  sha: null,
  skills: [],
  tools: [],
  available: { skills: [], mcpServers: [], agents: [] },
  ...given,
});

export const generatedPlugin = (given: Partial<PluginRow<"generated">> = {}): PluginRow<"generated"> => ({
  ...pluginParts,
  source: "generated",
  marketplace: null,
  url: null,
  sha: null,
  skills: [],
  tools: [],
  available: { skills: [], mcpServers: [], agents: [] },
  ...given,
});

type CloudHarness = Extract<Outputs["harnesses"]["list"][number], { type: "cloud" }>;

export const cloudHarness = (given: Partial<CloudHarness> = {}): CloudHarness => ({
  id: "harness_1",
  access: "workspace",
  mine: false,
  paused: false,
  name: "Claude API",
  type: "cloud",
  kind: "anthropic",
  model: "model-1",
  systemPrompt: "",
  apiKeySet: true,
  ...given,
});

export const rowView = (given: Partial<Outputs["rows"]["list"]["rows"][number]> = {}): Outputs["rows"]["list"]["rows"][number] => ({
  id: "row_1",
  tableId: "tbl_clients",
  values: {},
  createdAt: new Date("2026-11-12T10:00:00Z"),
  updatedAt: new Date("2026-11-12T10:00:00Z"),
  ...given,
});

export const runRow = (given: Partial<Outputs["runs"]["list"][number]> = {}): Outputs["runs"]["list"][number] => ({
  id: "run_1",
  startedBy: null,
  spend: { estimatedMicros: 0, subscriptionMicros: 0 },
  paused: null,
  source: "agent",
  workflowId: null,
  workflowName: null,
  version: 0,
  agentId: "agent_1",
  deletedAgentName: null,
  triggerId: null,
  status: "succeeded",
  trigger: { type: "manual" },
  trial: false,
  error: null,
  createdAt: new Date("2026-11-12T10:00:00Z"),
  finishedAt: null,
  queued: false,
  unchanged: false,
  proofWord: null,
  title: null,
  waitingOn: null,
  consultedBy: null,
  ...given,
});

export const triggerRow = (given: Partial<Outputs["triggers"]["list"][number]> = {}): Outputs["triggers"]["list"][number] => ({
  edits: true,
  waitingForBudget: false,
  id: "trigger_1",
  agentId: "agent_1",
  name: "Morning mail",
  kind: "manual",
  enabled: true,
  instructions: "",
  concurrency: "parallel",
  rateCap: 10,
  config: { kind: "manual", placement: "button" },
  doneWhen: null,
  updatedAt: new Date("2026-11-12T10:00:00Z"),
  plugin: null,
  overridden: [],
  lastFires: [],
  lastPolls: [],
  lastEvents: [],
  ...given,
});

type CliHarness = Extract<Outputs["harnesses"]["list"][number], { kind: "claude-code" }>;

export const cliHarness = (given: Partial<CliHarness> = {}): CliHarness => ({
  id: "harness_cli",
  access: "workspace",
  mine: false,
  paused: false,
  name: "Claude Code",
  type: "cli",
  kind: "claude-code",
  permissionMode: "default",
  runnerId: "runner_1",
  ...given,
});

export const questionRow = (given: Partial<Outputs["questions"]["list"][number]> = {}): Outputs["questions"]["list"][number] => ({
  id: "q_1",
  runId: "run_1",
  stepRunId: null,
  placement: "notifications",
  kind: "question",
  status: "pending",
  payload: { kind: "confirm-outputs", values: {} },
  answer: null,
  createdAt: new Date("2026-11-12T10:00:00Z"),
  answeredAt: null,
  answeredBy: null,
  orphaned: false,
  workflow: null,
  agent: null,
  trigger: null,
  cause: null,
  trial: false,
  outcome: null,
  soFar: { tools: [], others: 0 },
  run: { id: "run_1" },
  step: { name: "Draft" },
  proposal: null,
  update: null,
  escalation: null,
  consultRunId: null,
  consults: [],
  about: null,
  proposalId: null,
  publish: null,
  rootId: null,
  ...given,
});

export const attachment = (given: Partial<Outputs["files"]["hold"]> = {}): Outputs["files"]["hold"] => ({
  id: "att_1",
  name: "notes.txt",
  mime: "text/plain",
  size: 2,
  image: false,
  ...given,
});

type Def = Outputs["jobs"]["def"];

/** A graph that starts at a chat, as `jobs.def` and `workflows.get` answer it. */
export const chatDef = (nodeId = "n_chat", agentId = "agent_1"): Def => ({
  trigger: { type: "manual", field: { id: nodeId, key: "chat", type: "chat", label: "Chat", agentId, prompt: "" } },
  steps: [],
  edges: [],
});

/** A graph that starts at a button. */
export const buttonDef = (nodeId = "n_go", label = "Go"): Def => ({
  trigger: { type: "manual", field: { id: nodeId, key: "go", type: "button", label } },
  steps: [],
  edges: [],
});

export const workflowView = (given: Partial<Outputs["workflows"]["get"]> = {}): Outputs["workflows"]["get"] => ({
  id: "wf_1",
  name: "Chat",
  access: "workspace",
  version: 1,
  def: chatDef(),
  updatedAt: new Date("2026-11-12T10:00:00Z"),
  archived: false,
  schedule: null,
  fires: [],
  edits: true,
  ...given,
});

export const tableView = (given: Partial<Outputs["tables"]["get"]> = {}): Outputs["tables"]["get"] => ({
  id: "tbl_1",
  name: "Clients",
  primitive: false,
  managersOnly: false,
  parent: null,
  fields: [],
  ...given,
});

export const toolEntry = (given: Partial<Outputs["agents"]["get"]["tools"][number]> = {}): Outputs["agents"]["get"]["tools"][number] => ({
  toolId: "tool_mail",
  name: "Mail",
  kind: "http",
  explicit: true,
  lockedBy: [],
  ...given,
});

export const pollAction = (given: Partial<Outputs["tools"]["pollable"][number]> = {}): Outputs["tools"]["pollable"][number] => ({
  name: "list_mail",
  readOnly: true,
  allowed: true,
  askedBy: [],
  pollable: true,
  ...given,
});

export const auditRow = (given: Partial<Outputs["audit"]["list"]["rows"][number]> = {}): Outputs["audit"]["list"]["rows"][number] => ({
  id: "aud_1",
  workspaceId: "ws_1",
  ownerId: "user_1",
  at: "2026-11-12T10:00:00.123456Z",
  actor: { type: "job", runId: "run_1" },
  actorAgentId: "agent_1",
  agentName: "Writer",
  actorName: null,
  byYou: false,
  jobId: "run_1",
  action: "job.started",
  resourceType: "job",
  resourceId: "run_1",
  result: "ok",
  details: { harnessId: "hrn_1", harnessName: "Claude" },
  traceId: "0af7651916cd43dd8448eb211c80319c",
  openable: ["run_1"],
  inPrivate: [],
  ...given,
});

export const agentDetail = (given: Partial<Extract<Outputs["agents"]["get"], { consults: unknown }>> = {}): Outputs["agents"]["get"] => ({
  ...agentRow(),
  edits: true,
  consults: [],
  escalations: [],
  skills: [],
  tools: [],
  ...given,
});

export const toolRow = (given: Partial<Outputs["tools"]["list"][number]> = {}): Outputs["tools"]["list"][number] => ({
  id: "tool_mail",
  name: "Mail",
  kind: "http",
  url: "https://mail.example.com/mcp",
  urlSet: false,
  transport: "streamable-http",
  reviewed: "as-opened",
  headerNames: [],
  overridden: [],
  auth: "none",
  oauthStatus: null,
  enteredClientId: null,
  providedClient: false,
  signInMode: "shared",
  serverName: "Mail",
  everConnected: false,
  needsAddress: false,
  askToSignIn: null,
  connectedByMe: false,
  signIn: "none",
  signInPath: "/settings/tools/tool_mail",
  actions: [],
  disabled: [],
  actionsError: null,
  actionsLeftOut: [],
  refreshedAt: null,
  catalogId: null,
  runnerId: null,
  runnerTool: null,
  plugin: null,
  pluginServer: null,
  createdAt: new Date("2026-11-12T10:00:00Z"),
  ...given,
});

export const widgetRow = (): Outputs["widgets"]["create"] => ({
  type: "trigger-form",
  triggerId: "trigger_1",
  id: "w1",
  pageId: "page_home",
  title: "Mail",
  layout: placeBelow([], "button"),
});

/** A budget that holds nothing now, in counts (`Waiting`). */
export const NO_WORK = { jobs: 0, chats: 0, consults: 0, workflowRuns: 0, pollItems: 0, tableChanges: 0 };

type Spending = Outputs["spending"]["workspace"];

/** The workspace's limits as `spending.workspace` reads them, its budget set by a person or not. */
export const limits = (budgetSet: boolean, budget: Spending["budget"] = { cents: 5000, period: "month" }): Spending => ({
  timeZone: "UTC",
  timeZoneSet: true,
  budget,
  budgetSet,
  jobLimitCents: 500,
  month: {
    start: new Date("2026-12-01T00:00:00Z"),
    end: new Date("2027-01-01T00:00:00Z"),
    since: null,
    spentMicros: 0,
    estimatedMicros: 0,
    subscriptionMicros: 0,
    limitMicros: budget ? budget.cents * 10_000 : null,
    leftMicros: budget ? budget.cents * 10_000 : null,
    reached: false,
  },
});
