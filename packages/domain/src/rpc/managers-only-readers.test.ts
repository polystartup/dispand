import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import {
  attachments,
  pages,
  pageVersions,
  PERMISSIONS,
  pluginConflicts,
  proposals,
  questions,
  teamMembers,
  teamPermissions,
  teams,
  widgets,
} from "../db/schema.ts";
import { ALL_TOOLS, callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { readableFiles } from "../platform/files-read.ts";
import { rightsOf } from "../platform/rights.ts";
import { procedureOf, procedurePaths } from "../platform/tools.ts";
import { installReviewed, lawFirm, lawFirmMarket } from "../plugins/test-support.ts";
import { approveAs, jobIdentity, launchedStep, ownerContext, personContext } from "../runners/test-support.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { manager, permitted } from "./context.ts";
import { router } from "./router.ts";

// No procedure tells a member or a Read-only person of a table only managers open, and no tool an agent's Job that may not open
// it. Every one is listed here: called on such a table, or with why it reads none. A new one fails until it is.

type Context = Awaited<ReturnType<typeof ownerContext>>;
type Setup = Awaited<ReturnType<typeof setup>>;

/** What tells of the table: every name and value of it holds this word. */
const WORD = /zebra/i;

/** These answer a member, with the table left out; a manager reads it there. */
const LEFT_OUT: Record<string, (s: Setup) => unknown[]> = {
  "tables.list": () => [undefined],
  "rows.list": (s) => [{ tableId: s.research }],
  "rows.get": (s) => [{ id: s.linking }],
  "search.resources": () => [{ query: "zebra" }],
  "plugins.list": () => [undefined],
  "plugins.uninstallPreview": (s) => [{ id: s.pluginId }],
  "plugins.updatePreview": (s) => [{ id: s.pluginId }],
  "plugins.tableChanges": (s) => [{ id: s.pluginId }],
  "plugins.setupPreview": (s) => [{ id: s.pluginId, pick: { primitives: ["Matters"] } }],
  "triggers.list": (s) => [{ agentId: s.agent }],
  "triggers.get": (s) => [{ id: s.trigger }],
  "workflows.get": (s) => [{ id: s.workflow }],
  "pages.get": (s) => [{ id: "page_built" }, { id: s.ownPage }],
  "pages.versions": () => [{ id: "page_built" }],
  "questions.list": () => [{ status: "all" }],
  "runs.get": (s) => [{ runId: s.job.runId }],
  "runs.stream": (s) => [{ runId: s.job.runId }],
  "workspace.review": () => [undefined],
};

/** Those whose answer names the table by its id all the same: a link field's, a plugin's list of its elements. */
const BY_ID = ["rows.list", "rows.get", "plugins.uninstallPreview", "plugins.updatePreview"];

/** These refuse a member, naming nothing: a read of the table as an id of nothing, a save that names it or changes what does. */
const REFUSED: Record<string, (s: Setup) => unknown[]> = {
  "tables.get": (s) => [{ id: s.table }],
  "rows.list": (s) => [{ tableId: s.table }],
  "rows.summary": (s) => [{ tableId: s.table, measure: { op: "count" } }],
  "rows.get": (s) => [{ id: s.row }],
  "rows.stream": (s) => [{ tableIds: [s.table] }],
  "memories.list": (s) => [{ scope: "table", tableId: s.table }],
  "pages.use": (s) => [{ id: "page_built", version: 1, call: "rows_list", input: { tableId: s.table } }],
  "tables.rename": (s) => [{ id: s.table, name: "x" }],
  "tables.setPrimitive": (s) => [
    { id: s.table, primitive: false },
    { id: s.research, primitive: true, parent: { tableId: s.table, required: false } },
  ],
  "tables.setManagersOnly": (s) => [{ id: s.table, managersOnly: false }],
  "tables.uses": (s) => [{ id: s.table }],
  "tables.delete": (s) => [{ id: s.table }],
  "fields.create": (s) => [
    { tableId: s.table, name: "x", type: "text" },
    { tableId: s.research, name: "x", type: "reference", referencesTableId: s.table },
  ],
  "fields.update": (s) => [{ id: s.field, name: "x" }],
  "fields.reorder": (s) => [{ tableId: s.table, fieldIds: [s.field] }],
  "fields.retype": (s) => [{ id: s.field, type: "number", dryRun: true }],
  "fields.delete": (s) => [{ id: s.field }],
  "rows.create": (s) => [{ tableId: s.table }],
  "rows.update": (s) => [{ id: s.row, values: { [s.field]: "x" } }],
  "rows.editFiles": (s) => [{ id: s.row, fieldId: s.field, add: [], remove: [] }],
  "rows.delete": (s) => [{ ids: [s.row] }],
  "files.upload": (s) => [{ tableId: s.table, file: new File(["x"], "x.txt") }],
  "memories.write": (s) => [{ where: { scope: "table", tableId: s.table }, entry: s.entry }],
  "memories.move": (s) => [{ id: s.privateEntry, revision: 1, to: { scope: "table", tableId: s.table } }],
  "memories.remove": (s) => [{ id: s.memory }],
  "memories.accept": (s) => [{ id: s.memory, revision: 1 }],
  "memories.revert": (s) => [{ id: s.memory }],
  "memories.restore": (s) => [{ id: s.memory }],
  "agents.create": (s) => [{ ...s.agentInput, dataTables: [s.table] }],
  "agents.update": (s) => [{ ...s.agentInput, ...s.locked, id: s.agent }],
  "agents.setToolPermission": (s) => [{ agentId: s.agent, toolId: "tool_x", action: "x", permission: "off" }],
  "agents.setToolLimits": (s) => [{ agentId: s.agent, toolId: "tool_x", action: "x", schema: "{}", runWhen: [], neverWhen: [] }],
  "agents.removeCliRule": (s) => [{ id: s.agent, cli: "codex", rule: "x" }],
  "agents.delete": (s) => [{ id: s.free }],
  "triggers.create": (s) => [{ agentId: s.agent, name: "x", instructions: "x", config: { kind: "manual", placement: "button" } }],
  "triggers.update": (s) => [{ id: s.trigger, name: "x" }],
  "triggers.replaceUrl": (s) => [{ id: s.trigger }],
  "triggers.setSignature": (s) => [{ id: s.trigger, preset: null }],
  "triggers.delete": (s) => [{ id: s.ownTrigger }],
  "workflows.save": (s) => [{ name: "x", def: s.def }],
  "workflows.update": (s) => [{ id: s.workflow, name: "x", def: s.def }],
  "workflows.setScheduleEnabled": (s) => [{ id: s.workflow, enabled: false }],
  "workflows.delete": (s) => [{ id: s.workflow }],
  "widgets.create": (s) => [{ pageId: s.ownPage, type: "grid", tableId: s.table, config: { fieldIds: [s.field] } }],
  "widgets.update": (s) => [{ id: s.widget, title: "x" }],
  "pages.restore": () => [{ id: "page_built", version: 1, latest: 1 }],
  "rows.import": (s) => [{ tableId: s.table, dryRun: true, file: new File(["Zebra\nx"], "x.csv") }],
  "jobs.try": (s) => [{ triggerId: s.trigger }],
  "jobs.tryChanges": (s) => [{ triggerId: s.trigger }],
  "triggers.hold": (s) => [{ id: s.trigger }],
  "triggers.release": (s) => [{ id: s.trigger }],
  "triggers.dropWaiting": (s) => [{ id: s.trigger, expected: 0 }],
  "triggers.workList": (s) => [{ id: s.trigger }],
  "triggers.takeAgain": (s) => [{ id: s.trigger, rowId: "row_x" }],
  "triggers.listCount": (s) => [{ tableId: s.table }],
  "triggers.allowAccount": (s) => [{ id: s.ownTrigger, accounts: [], access: "workspace" }],
  "agents.privateCopy": (s) => [{ id: s.agent, name: "x" }],
  "agents.duplicate": (s) => [{ id: s.agent, name: "x" }],
};

const paths = (group: string, names: string) => names.split(" ").map((name) => `${group}.${name}`);

/** A manager's or the owner's alone, who opens every table, by the manager gate itself: a permission never stands for it (checked below). */
const MANAGERS_ALONE: string[] = [];

/**
 * These a permission opens, and they reach the table: a member who holds every permission is refused them, naming nothing
 * (`refusePlugin`, `refuseChange`), as are a member and a Read-only person by the gate.
 */
const HELD_REFUSED: Record<string, (s: Setup) => unknown[]> = {
  "plugins.update": (s) => [{ id: s.pluginId }],
  "plugins.uninstall": (s) => [{ id: s.pluginId, reviewed: NO_TOKEN, choices: {} }],
  "plugins.setUp": (s) => [{ id: s.pluginId, pick: { primitives: ["Matters"] }, reviewed: NO_TOKEN }],
  "plugins.applyTableChange": (s) => [{ id: s.pluginId, tableId: s.table, key: "x", reviewed: NO_TOKEN }],
  "plugins.resolveConflict": (s) => [{ id: s.conflict, choice: "accept", reviewed: NO_TOKEN }],
  "plugins.setAutoUpdate": (s) => [{ id: s.pluginId, on: true }],
  "agents.setNativePlugins": (s) => [{ agentId: s.agent, pluginIds: [] }],
  "agents.setCanWait": (s) => [{ agentId: s.agent, on: true }],
  "agents.setPushDefaultBranch": (s) => [{ agentId: s.agent, on: true }],
  "agents.setConsultSteering": (s) => [{ agentId: s.agent, keepsOwnSettings: true }],
};
const NO_TOKEN = "0".repeat(64);

/** These a permission opens and answer with the table left out, for a member who holds it as for anyone the table's own readers leave it out to. */
const HELD_LEFT_OUT: Record<string, (s: Setup) => unknown[]> = {
  "plugins.exportSetup": () => [{ business: "Firm" }],
  "audit.list": () => [{}],
  "audit.download": () => [{}],
};
/** These read no table's data: by why. */
const OTHERS: Record<string, string[]> = {
  "a plugin's install, its marketplaces, its servers and the notes on its updates: a table it makes or changes goes through that table's own procedure, and the notes leave out one the person who asked for them may not open":
    [...paths("plugins", "install addServer resetOverride approveNative setReleaseNotes"), ...paths("marketplaces", "add remove sync")],
  "which private agents, triggers, pages and skills others closed: ids, owners, an agent's, a page's and a skill's date, and a page's kind": [
    "agents.closed",
    "triggers.closed",
    "pages.closed",
    "skills.closed",
  ],
  "which tool accounts the reader can't use: ids, owners and dates": ["tools.closed"],
  "whom to ask for an account an agent or a trigger uses: people's names, and the account's only to who can use it": ["tools.askFor"],
  "the Jobs still going their overseer can't open, a managers' record only to who manages: ids, status and cost": ["runs.closed"],
  "other people's Private workflows, by id, owner and whether going, and stopping their runs: no step, no table": ["workflows.closed", "workflows.stopClosed"],
  "a table of its own that it makes, which every member opens": ["tables.create", "rows.importNew"],
  "an agent, with its tables by id alone": paths("agents", "list get toolAsk nativePlugins cliRules people assistant ensureAssistant chat draft opening"),
  "an agent's unlink from its plugin, which answers nothing": ["agents.unlink"],
  "an agent made from a plugin's template, which answers its id and, never by name, a table it was made without (`plugins/from-template.test.ts`)": [
    "agents.createFromTemplate",
  ],
  "a plugin's agent templates, and what one would make: names, tools and tables by id alone": ["agents.templates", "agents.templatePreview"],
  "the values of a plugin's element, a table among them by id alone": ["plugins.conflicts"],
  "what a marketplace publishes, not what the workspace made of it": ["plugins.discover", "plugins.preview", "plugins.nativePreview", "marketplaces.list"],
  "a run's record, or what a person says in one: what a Job was given of a table stays in it": [
    ...paths(
      "runs",
      "access moved agentUpdated instructions start sendChat addContext setChatSelection steerQueued editQueued removeQueued interruptChat stop stopHelper goOn changeDeadline",
    ),
    ...paths("runs", "share unshare list conversations failures acknowledge"),
    ...paths("jobs", "start def consults helpers helper list get did rerun continueOnSubscription continuePastPlanLimit"),
    ...paths("cases", "keep list forJob delete run results"),
    ...paths("notes", "list markRead"),
    ...paths("artifacts", "get consent setConsent"),
    ...paths(
      "questions",
      "notices pageRequests stopPageRequests resumePageRequests setups count stream answer answerTogether receivers pass takeOver consent acknowledge mute stopJobLimit",
    ),
    ...paths("tools", "setupReadiness tickSetupStep sendSetupStep postponeSetup"),
    "assistantCommands",
  ],
  "a workflow or a page by its own name, which holds no table's": [
    ...paths("workflows", "create list"),
    ...paths("pages", "list create rename setPinned delete"),
    ...paths("widgets", "delete saveLayout"),
    "triggers.forms",
  ],
  "a file held for a chat, of no table": ["files.hold"],
  "who has access to an item, of no kind that holds a table yet: its name, its list and the people a list may name": [
    ...paths("access", "get directory preview set"),
  ],
  "the automations hold, for a person who manages the workspace: the hold itself, and the triggers the release names as the reader may open them": [
    ...paths("workspace", "holdAutomations releaseAutomations"),
  ],
  "a move's hold, for the organization's owner, who manages every workspace: what is at work by kind and name, and the hold itself": [
    ...paths("organization", "holdWorkspace releaseWorkspace readyWorkspace stopAtWork cancelReadying markRunnerGone workLeft"),
    "workspace.held",
  ],
  "a move's export, for the organization's owner, who reads every table: their confirmation, and what the copy will hold, by kind": [
    ...paths("organization", "confirm confirmation exportPlan"),
  ],
  "a move's load, for the organization's owner, who reads every table: the copy's parts, what it holds, and loading it whole": [
    ...paths("organization", "importStatus importPart importDiscard importReview importRun"),
  ],
  "what a run's Browser shows, from the runner, never from a table": ["runs.browser"],
  "a Job's import of a file, which it reads as the table's rows (`readableFiles`, checked with the tools)": ["rows.importFile"],
  "whom the caller has private memory with": ["memories.mine"],
  "amounts, counts and the names of agents and triggers": paths(
    "spending",
    "workspace month job agent trigger waits mine usage shares periodTotals stopJobs prices pastJobLimit",
  ).concat(
    paths("questions", "away stuck summary"),
    ["agents.record", "questions.letGoOn", "runners.setPlanLimit", "audit.daily"],
    paths("spending", "setBudget setJobLimit setTimeZone setPrice dropItems topUp"),
  ),
  "tools and skills, which name no table": [
    ...paths("tools", "list get refresh authorize catalog pollable setPollable setActionEnabled"),
    ...paths("tools", "connect connectMailbox disconnectMine shareMine deleteMine"),
    ...paths("tools", "allowedAgents removeAllowedAgent"),
    ...paths("tools", "create add update delete installFromCatalog addFromCatalog fillSettings"),
    ...paths("skills", "create update delete list get setFile removeFile readFile"),
  ],
  "machines, models, people and settings": [
    ...paths(
      "runners",
      "setup pairing approvePairing refusePairing list update revoke installUpdate stopWaiting refreshClis startEnrollment subscriptions endSubscription",
    ),
    ...paths("runners", "move work"),
    ...paths("harnesses", "list get models detect limits"),
    ...paths("harnesses", "create update delete setLimit"),
    ...paths("workspace", "setCheckpoint setStrictPermissions"),
    ...paths("auth", "setup resetPassword status me"),
    ...paths("profile", "get update"),
    ...paths("push", "subscribe unsubscribe list refresh remove"),
    ...paths("help", "page pages"),
    ...paths("notifications", "get update"),
    ...paths("plugins", "releaseNotes scanOf"),
    ...["organization.disableTwoFactor", "starters.get", "triggers.checkPoll", "agents.previewRule", "spending.setPlanLimit"],
    ...paths("connectedApps", "list disconnect"),
    ...paths("workspace", "invite invitations invitation acceptInvitation registerInvitation registrationPreview revokeInvitation mine managed contacts"),
    ...paths(
      "workspace",
      "people removePerson ownedBy checkpoint filesLimit setFilesLimit strictPermissions create rename teams createTeam updateTeam deleteTeam",
    ),
    ...paths("workspace", "builtinTeams teamCandidates setTeamPermission updateAdmins setRole"),
    ...paths("organization", "directory workspaceDeletion deleteWorkspace rename assign unassign invite removeMember ownedBy archiveMember archived"),
    ...paths("organization", "restoreMember transferOwnership retention setRetention"),
    "workspace.invitationEmail",
    ...paths("workspace", "invitationProvider invitationReturn"),
    "profile.linkProvider",
    ...paths("accessTokens", "create list revoke"),
    "onboarding.status",
    "system.status",
    "audit.traceUrl",
  ],
};

test("managers only › every procedure is listed: called on such a table below, or with why it reads none", () => {
  const called = new Set([...Object.keys(LEFT_OUT), ...Object.keys(REFUSED), ...Object.keys(HELD_REFUSED), ...Object.keys(HELD_LEFT_OUT)]);
  expect(procedurePaths(router).sort()).toEqual([...called, ...MANAGERS_ALONE, ...Object.values(OTHERS).flat()].sort());
  expect(MANAGERS_ALONE.filter((path) => !gates(path).includes(manager))).toEqual([]);
});

const gates = (path: string) => (procedureOf(router, path)["~orpc"] as unknown as { middlewares: unknown[] }).middlewares;

/**
 * A plugin's three tables, agents and triggers, its Matters marked Managers only and all its names and values given the word,
 * with everything else that names it: a workflow, a built page, a person's own widget, a proposal of a Job, a link, memory.
 */
async function setup() {
  const owner = { ...(await ownerContext()), gitFileUrls: true };
  const server = await startFakeMcp([{ name: "lookup", description: "Finds case law", inputSchema: { type: "object" }, call: () => ({ content: [] }) }]);
  const market = lawFirmMarket(server.url);
  onTestFinished(() => {
    market.remove();
    void server.close();
  });
  const matters = "com.dispand/primitives/matters.json";
  const defined = (...names: string[]) => {
    const { fields, ...rest } = JSON.parse(lawFirm()[matters]!) as { fields: object[] };
    return JSON.stringify({ ...rest, fields: [...fields, ...names.map((name) => ({ name, type: "text" }))] });
  };
  market.plugin.commit({ [matters]: defined("Zebra stripes") });
  const { id: marketplaceId } = await call(router.marketplaces.add, { url: market.repo.url }, { context: owner });
  const { pluginId } = await installReviewed(owner, { marketplaceId, entryName: "law-firm" });
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context: owner },
  );
  const pick = {
    primitives: ["Clients", "Matters", "Research"],
    agents: ["Intake and research", "Drafting", "Matter upkeep"].map((name) => ({ name, harnessId: harness.id })),
    triggers: ["Matter changed"],
  };
  const { reviewed } = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: owner });
  await call(router.plugins.setUp, { id: pluginId, pick, reviewed }, { context: owner });
  const tables = await call(router.tables.list, undefined, { context: owner });
  const [table, research] = ["Matters", "Research"].map((name) => tables.find((t) => t.name === name)!.id) as [string, string];
  await call(router.tables.rename, { id: table, name: "Zebra files" }, { context: owner });
  const { fields } = await call(router.tables.get, { id: table }, { context: owner });
  const field = fields[0]!.id;
  // Dropped by its owner: a change the plugin offers again.
  await call(router.fields.delete, { id: fields.find((f) => f.name === "Zebra stripes")!.id }, { context: owner });
  await call(router.fields.update, { id: field, name: "Zebra name" }, { context: owner });
  market.plugin.commit({ [matters]: defined("Zebra stripes", "Zebra mane") });
  const { id: row } = await call(router.rows.create, { tableId: table, values: { [field]: "Zebra one" } }, { context: owner });
  const about = (await call(router.tables.get, { id: research }, { context: owner })).fields.find((f) => f.referencesTableId === table)!;
  const { id: linking } = await call(router.rows.create, { tableId: research, values: { [about.id]: row } }, { context: owner });
  const entry = { path: "zebra.md", name: "Zebra", description: "Zebra", type: "fact" as const, body: "Zebra" };
  const { id: memory } = await call(router.memories.write, { where: { scope: "table", tableId: table }, entry }, { context: owner });
  const member = await personContext(owner, "mem", "member");
  const reader = await personContext(owner, "rea", "reader");
  const triggerOf = async (tableId: string) => {
    for (const { id: agentId } of await call(router.agents.list, undefined, { context: owner }))
      for (const t of await call(router.triggers.list, { agentId }, { context: owner }))
        if (t.config.kind === "primitive" && t.config.tableId === tableId) return { trigger: t.id, agent: agentId };
    throw new Error("no trigger");
  };
  const { trigger, agent } = await triggerOf(table);
  const agentInput = { name: "Given", harnessId: harness.id, systemPrompt: "", skillPackageIds: [], toolIds: [], bundles: ["data" as const] };
  // The plugin gives its agents the workspace's tables by name or all of them: this one names it.
  const kept = await call(router.agents.get, { id: agent }, { context: owner });
  // What its plugin writes stays as the plugin wrote it.
  const locked = { systemPrompt: kept.systemPrompt, skillPackageIds: kept.skills.map((k) => k.packageId) };
  await call(router.agents.update, { ...agentInput, ...locked, id: agent, name: kept.name, dataTables: [table] }, { context: owner });
  const { id: free } = await call(router.agents.create, { ...agentInput, name: "Free", dataTables: [table] }, { context: member });
  const button = { kind: "manual" as const, placement: "button" as const };
  const { id: ownTrigger } = await call(router.triggers.create, { agentId: free, name: "Go", instructions: "Go.", config: button }, { context: member });
  const { id: privateEntry } = await call(
    router.memories.write,
    { where: { scope: "person", agentId: free }, entry: { path: "own.md", name: "Own", description: "Own", type: "fact", body: "Own" } },
    { context: member },
  );
  const def: WorkflowDef = {
    trigger: { type: "manual", field: { id: "start", key: "start", type: "button", label: "Start" } },
    steps: [
      {
        ...{ id: "write", key: "write", type: "data", name: "Write", tableId: table, action: "create-row" },
        inputs: [{ fieldId: field, source: { type: "value", value: "Zebra two" } }],
      } as never,
    ],
    edges: [{ from: "start", to: "write" }],
  };
  const { id: workflow } = await call(router.workflows.save, { name: "Filing", def }, { context: member });
  await owner.db.insert(pages).values({ id: "page_built", workspaceId: owner.workspaceId, title: "Files", access: "workspace" });
  await owner.db
    .insert(pageVersions)
    .values({ pageId: "page_built", version: 1, code: "<p>Zebra</p>", powers: { read: [table] }, agentId: agent, approvedBy: owner.ownerId });
  const pageOf = async (context: Context) => {
    const { id } = await call(router.pages.create, { title: "Mine" }, { context });
    await call(router.widgets.create, { pageId: id, type: "grid", tableId: table, config: { fieldIds: [field] } }, { context });
    return id;
  };
  const ownPage = await pageOf(member);
  const [widget] = await owner.db.select({ id: widgets.id }).from(widgets).where(eq(widgets.pageId, ownPage));
  // A Job in no conversation, which everyone reads, asks the member to approve what it would write there.
  const configurer = await call(router.agents.create, { ...agentInput, name: "Setup", bundles: ["data", "configure"], dataTables: "all" }, { context: owner });
  const job = await jobIdentity(owner, configurer.id);
  const items = [{ tool: "rows_create", input: { tableId: table, values: { [field]: "Zebra three" } } }];
  await owner.db.insert(proposals).values({
    id: "prop_1",
    ownerId: owner.ownerId,
    runId: job.runId,
    agentId: job.agentId,
    items: items as never,
    status: "asked" as never,
    questionId: "q_1",
  });
  const payload = { kind: "permission" as const, toolName: "request_approval", input: { message: "Write it" }, canAlwaysAllow: false };
  const step = await launchedStep(owner.db, job.runId);
  await owner.db.insert(questions).values({
    ...{ id: "q_1", ownerId: owner.ownerId, runId: job.runId, stepRunId: step.id, addresseeId: "mem", status: "pending" as const },
    ...{ placement: "notifications" as const, kind: "approval" as const, proposalId: "prop_1", payload },
  });
  // One no agent works on, for the review.
  const unread = await call(router.tables.create, { name: "Zebra unread" }, { context: owner });
  for (const id of [table, unread.id]) await call(router.tables.setManagersOnly, { id, managersOnly: true }, { context: owner });
  // A member who holds every permission, by a team of their own.
  const holder = await personContext(owner, "hol", "member");
  await owner.db.insert(teams).values({ id: "team_all", workspaceId: owner.workspaceId, name: "Every permission" });
  await owner.db.insert(teamMembers).values({ teamId: "team_all", userId: holder.ownerId });
  await owner.db.insert(teamPermissions).values(PERMISSIONS.map((permission) => ({ teamId: "team_all", permission })));
  // A change of the plugin's to the table, waiting for a decision.
  const conflict = "conflict_zebra";
  await owner.db
    .insert(pluginConflicts)
    .values({ id: conflict, ownerId: owner.ownerId, pluginId, kind: "table", elementId: table, field: "definition", status: "open" });
  const names = { owner, member, reader, holder, pluginId, table, research, field, row, linking, memory, entry, privateEntry, trigger, agent, free };
  return { ...names, conflict, ownTrigger, agentInput, locked, def, workflow, ownPage, widget: widget!.id, job };
}

/** What the call answers: its value (a stream's first event), or its refusal. */
async function answer(context: Context, path: string, input: unknown): Promise<{ refused?: string; text: string }> {
  try {
    const out: unknown = await call(procedureOf(router, path) as never, input as never, { context: context as never });
    if (typeof (out as { next?: unknown } | undefined)?.next !== "function")
      // The plugin's own files, as its marketplace publishes them: what it defines, never what the workspace made of it.
      return { text: JSON.stringify(out, (key, value: unknown) => (key === "runsNatively" ? undefined : value)) ?? "" };
    const events = out as AsyncGenerator<unknown>;
    try {
      return { text: JSON.stringify((await events.next()).value) };
    } finally {
      await events.return(undefined);
    }
  } catch (err) {
    const { code, message, data } = err as { code?: string; message?: string; data?: unknown };
    return { refused: code ?? String(err), text: JSON.stringify({ message, data }) };
  }
}

test("managers only › no procedure tells a member or a Read-only person of it, and each that could tells a manager", async () => {
  const s = await setup();
  for (const [path, inputs] of Object.entries(LEFT_OUT))
    for (const input of inputs(s)) {
      const at = `${path} ${JSON.stringify(input)}`;
      const own = input !== null && typeof input === "object" && "id" in input && input.id === s.ownPage;
      const told = await answer(s.owner, path, input);
      // Its owner's questions and own page aren't theirs to list: what these tell is in the member's card and page.
      if (path !== "questions.list" && !own) expect(told.text.includes(s.table) || WORD.test(told.text), `${at} as its owner: ${told.text}`).toBe(true);
      const member = await answer(s.member, path, input);
      expect(member.refused, at).toBeUndefined();
      expect(member.text, at).not.toMatch(WORD);
      if (!BY_ID.includes(path)) expect(member.text, at).not.toContain(s.table);
      const reader = await answer(s.reader, path, input);
      expect(reader.text, `${at} as a reader`).not.toMatch(WORD);
      if (reader.refused) expect(reader.refused, at).toMatch(/^(FORBIDDEN|NOT_FOUND)$/);
    }
  for (const [path, inputs] of Object.entries(REFUSED))
    for (const input of inputs(s))
      for (const person of [s.member, s.reader]) {
        const at = `${path} ${JSON.stringify(input)} as ${person.ownerId}`;
        const told = await answer(person, path, input);
        expect(told.refused, `${at}: ${told.text}`).toMatch(/^(FORBIDDEN|NOT_FOUND)$/);
        expect(told.text, at).not.toMatch(WORD);
      }
  for (const [path, inputs] of Object.entries(HELD_REFUSED))
    for (const input of inputs(s))
      for (const person of [s.holder, s.member, s.reader]) {
        const at = `${path} ${JSON.stringify(input)} as ${person.ownerId}`;
        const told = await answer(person, path, input);
        expect(told.refused, `${at}: ${told.text}`).toMatch(/^(FORBIDDEN|NOT_FOUND)$/);
        expect(told.text, at).not.toMatch(WORD);
      }
  for (const [path, inputs] of Object.entries(HELD_LEFT_OUT))
    for (const input of inputs(s)) {
      const at = `${path} ${JSON.stringify(input)}`;
      const told = await answer(s.owner, path, input);
      expect(told.text.includes(s.table) || WORD.test(told.text), `${at} as its owner: ${told.text}`).toBe(true);
      const held = await answer(s.holder, path, input);
      expect(held.refused, `${at}: ${held.text}`).toBeUndefined();
      expect(held.text, at).not.toMatch(WORD);
      expect(held.text, at).not.toContain(s.table);
      for (const person of [s.member, s.reader])
        expect((await answer(person, path, input)).refused, `${at} as ${person.ownerId}`).toMatch(/^(FORBIDDEN|NOT_FOUND)$/);
    }
  // Nothing was changed by any of them.
  expect((await call(router.tables.get, { id: s.table }, { context: s.owner })).name).toBe("Zebra files");
});

test("managers only › a member given any one permission through a team is told nothing of it, and changes nothing of it, through what that permission opens", async () => {
  const s = await setup();
  const { id } = await call(router.workspace.createTeam, { name: "Given", people: ["mem"] }, { context: s.owner });
  const fields = async () => (await call(router.tables.get, { id: s.table }, { context: s.owner })).fields.map((f) => f.name);
  const before = await fields();
  /** An update as the member previewed it, with the plugin's change to the table ticked by its key: a write on the table if it went through. */
  const ticked = async () => {
    const shown = await call(router.plugins.tableChanges, { id: s.pluginId }, { context: s.owner });
    const { key } = shown.find((t) => t.tableId === s.table)!.changes[0]!;
    const { reviewed } = await call(router.plugins.updatePreview, { id: s.pluginId }, { context: s.member });
    return [{ id: s.pluginId, reviewed, tables: { [s.table]: [key] } }];
  };
  for (const permission of PERMISSIONS) {
    await call(router.workspace.setTeamPermission, { team: id, permission, held: true }, { context: s.owner });
    for (const path of procedurePaths(router).filter((p) => gates(p).includes(permitted[permission]))) {
      const inputs = path === "plugins.update" ? await ticked() : (HELD_REFUSED[path] ?? HELD_LEFT_OUT[path] ?? (() => [{}]))(s);
      for (const input of inputs) {
        const told = await answer(s.member, path, input);
        expect.soft(told.text, `${path} with ${permission}`).not.toMatch(WORD);
        expect.soft(told.text, `${path} with ${permission}`).not.toContain(s.table);
      }
    }
    await call(router.workspace.setTeamPermission, { team: id, permission, held: false }, { context: s.owner });
    expect.soft(await fields(), `the table's fields with ${permission}`).toEqual(before);
  }
});

/** Tools a Job calls on the table: one that may not open it gets "Not found", as for an id of nothing. In the order the Job that may calls them: each leaves the next its subject. */
const ON_IT: Record<string, (s: Given) => unknown> = {
  tables_get: (s) => ({ id: s.table }),
  rows_list: (s) => ({ tableId: s.table }),
  rows_summary: (s) => ({ tableId: s.table, measure: { op: "count" } }),
  files_search: (s) => ({ query: "zebra", tableId: s.table }),
  rows_get: (s) => ({ id: s.row }),
  rows_create: (s) => ({ tableId: s.table, values: { [s.field]: "Zebra four" } }),
  rows_update: (s) => ({ id: s.row, values: { [s.field]: "Zebra five" } }),
  rows_delete: (s) => ({ ids: [s.spareRow] }),
  tables_rename: (s) => ({ id: s.table, name: "Zebra papers" }),
  tables_set_primitive: (s) => ({ id: s.table, primitive: true }),
  fields_create: (s) => ({ tableId: s.table, name: "Zebra note", type: "text" }),
  fields_update: (s) => ({ id: s.spareField, name: "Zebra spot" }),
  fields_reorder: (s) => ({ tableId: s.spare, fieldIds: s.spareFields }),
  fields_retype: (s) => ({ id: s.spareField, type: "number", dryRun: true }),
  fields_delete: (s) => ({ id: s.spareField }),
  triggers_create: (s) => ({
    ...{ agentId: s.given, name: "Zebra watch", instructions: "Look." },
    config: { kind: "primitive", tableId: s.table, operations: ["created"] },
  }),
  triggers_update: (s) => ({ id: s.trigger, name: "On a new file" }),
  triggers_hold: (s) => ({ id: s.trigger }),
  triggers_release: (s) => ({ id: s.trigger }),
  triggers_delete: (s) => ({ id: s.spareTrigger }),
  workflows_save: (s) => ({ name: "Again", def: s.def }),
  memory_read: (s) => ({ scope: "table", tableId: s.table }),
  memory_add: (s) => ({ scope: "table", tableId: s.table, ...s.entry, path: "stripes.md" }),
  memory_update: (s) => ({ scope: "table", tableId: s.table, ...s.entry, path: "stripes.md", body: "Zebra stripes" }),
  memory_remove: (s) => ({ scope: "table", tableId: s.table, path: "stripes.md" }),
  pages_get: () => ({ id: "page_built" }),
  tables_delete: (s) => ({ id: s.spare }),
};

/** Tools that answer a Job which may not open it, with the table left out, and tell the one that may. Called before `ON_IT`, which changes what they tell. */
const LEAVES_OUT: Record<string, (s: Given) => unknown> = {
  tables_list: () => ({}),
  // A row of another table that links to one of it.
  rows_list: (s) => ({ tableId: s.research }),
  rows_get: (s) => ({ id: s.linking }),
  triggers_list: (s) => ({ agentId: s.agent }),
  triggers_get: (s) => ({ id: s.trigger }),
  workflows_get: (s) => ({ id: s.workflow }),
  plugins_list: () => ({}),
  audit_list: (s) => ({ resourceType: "table", resourceId: s.table }),
};

/** These read no table's data, or none of its own: by why. */
const OTHER_TOOLS: Record<string, string[]> = {
  "a table of its own that it makes, which every member opens": ["tables_create"],
  "an agent, with its tables by id alone": ["agents_list", "agents_get", "agents_tool_ask"],
  "an agent's save, whose tables its approver gives (`data/managers-only-agents.test.ts`)": [
    ...["agents_create", "agents_update", "agents_delete", "agents_draft", "agents_set_tool_permission"],
  ],
  "an agent made from a plugin's template, or a copy, whose tables are its template's or its original's as a person would make it (`plugins/from-template.test.ts`); an unlink, which answers nothing":
    ["agents_create_from_template", "agents_duplicate", "agents_unlink"],
  "each item it lists is one of the tools here, checked as that one when proposed and when made": ["propose", "setup_propose", "proposal_apply"],
  "a signal on a table no agent works on: a Job opens none its agent doesn't name, so none is told": ["workspace_review"],
  "a run's record, which no other Job reads once it used the table (`managers-only-runs.test.ts`)": [
    ...["jobs_list", "jobs_get", "jobs_def", "jobs_show", "jobs_wait", "questions_list", "questions_get", "questions_answer"],
    ...["spending_job", "setup_readiness", "setup_steps"],
  ],
  "a workflow or a page by its own name, which holds no table's": ["workflows_list", "pages_list"],
  "a file of a table, which a Job reads as its rows (`readableFiles`, checked below)": ["files_read", "files_save", "rows_import_file"],
  "what the Job tells its person, in its own run's record": ["jobs_did", "notes_leave", "report_proof", "notes_propose", "settle_call"],
  "its trigger's own check, run on its branch and recorded on its own run: no table": ["check_now"],
  "a decision on the check of the Job it was opened for, recorded on that Job's proof and Question: no table": ["decide_check"],
  "skills and starters, which name no table": ["skills_read", "skills_write", "starters_get"],
  "what the Job itself wrote": ["artifact_show", "pages_build"],
  "a plugin's own files, as its marketplace publishes them, or the field a manager handed to Stem": [
    ...["plugins_discover", "plugins_preview", "plugins_install", "plugin_decide", "marketplaces_add", "skills_search"],
  ],
  "people and teams": ["workspace_teams", "workspace_create_team", "workspace_update_team", "workspace_delete_team"],
  "amounts, limits, tools and harnesses": [
    ...["harnesses_limits", "harnesses_set_limit", "workspace_checkpoint", "workspace_set_checkpoint", "spending_month", "spending_agent"],
    ...["agents_record", "spending_set_plan_limit", "spending_set_runner_plan_limit"],
    ...["spending_trigger", "spending_set_budget", "spending_set_job_limit", "spending_set_price", "spending_set_time_zone"],
    ...["tools_list", "tools_get", "tools_catalog", "tools_add_from_catalog", "tools_add", "tools_delete"],
  ],
};

test("managers only › every tool of an agent is listed: called on such a table below, or with why it reads none", () => {
  const called = new Set([...Object.keys(ON_IT), ...Object.keys(LEAVES_OUT)]);
  expect(ALL_TOOLS.map((t) => t.name).sort()).toEqual([...called, ...Object.values(OTHER_TOOLS).flat()].sort());
});

type Given = Awaited<ReturnType<typeof givenSetup>>;

/** The same, with an agent given the table by name and one on every table, a Job of each working for a member or a manager, and a second such table to change and delete. */
async function givenSetup() {
  const s = await setup();
  const manager = await personContext(s.owner, "man", "manager");
  const spare = await call(router.tables.create, { name: "Zebra spare" }, { context: s.owner });
  const { id: spareField } = await call(router.fields.create, { tableId: spare.id, name: "Zebra dot", type: "text" }, { context: s.owner });
  await call(router.tables.setManagersOnly, { id: spare.id, managersOnly: true }, { context: s.owner });
  const { id: spareRow } = await call(router.rows.create, { tableId: s.table }, { context: s.owner });
  const input = { ...s.agentInput, bundles: ["data" as const, "configure" as const], selfLearning: ["data" as const] };
  const given = await call(router.agents.create, { ...input, name: "Named", dataTables: [s.table, s.research, spare.id] }, { context: s.owner });
  const roaming = await call(router.agents.create, { ...input, name: "Roaming", dataTables: "all" }, { context: s.owner });
  const start = async (context: Context, agentId: string): Promise<JobIdentity> => {
    const config = { kind: "manual" as const, placement: "button" as const };
    const { id: triggerId } = await call(router.triggers.create, { agentId, name: "Start", instructions: "Go.", config }, { context: s.owner });
    const { runId } = await call(router.jobs.start, { triggerId }, { context });
    return { runId, ownerId: context.ownerId, workspaceId: s.owner.workspaceId, agentId };
  };
  // The plugin's trigger goes with the plugin alone: one of the workspace's own.
  const config = { kind: "primitive" as const, tableId: s.table, operations: ["created" as const] };
  const { id: spareTrigger } = await call(router.triggers.create, { agentId: given.id, name: "Spare", instructions: "Look.", config }, { context: s.owner });
  const names = { spareTrigger, given: given.id, spare: spare.id, spareField, spareFields: [spareField, spare.fields[0]!.id], spareRow };
  return { ...s, ...names, opens: await start(manager, given.id), closed: [await start(s.member, given.id), await start(manager, roaming.id)] };
}

test("managers only › no tool tells a Job of it that wasn't given it by name or works for a member, and each works for one given it, for a manager", async () => {
  const s = await givenSetup();
  const run = (job: JobIdentity, name: string, input: unknown) => callPlatformTool(s.owner, job, name, input);
  /** The call by the Job; one that needs an approval, as the item of a proposal a manager approved. */
  const made = async (job: JobIdentity, name: string, input: unknown) => {
    const direct = await run(job, name, input);
    if (direct.ok || !direct.error.includes("needs the owner's approval")) return direct;
    const proposed = await run(job, "propose", { outcome: "One change", difference: "It.", items: [{ tool: name, input }] });
    if (!proposed.ok) return proposed;
    const { proposalId } = proposed.output as { proposalId: string };
    await approveAs(s.owner.db, proposalId, "man");
    const applied = await run(job, "proposal_apply", { proposalId });
    return JSON.stringify(applied).includes("Every item is made.") ? applied : { ok: false as const, error: JSON.stringify(applied) };
  };
  for (const job of s.closed) {
    const who = `for ${job.ownerId}`;
    for (const [name, input] of Object.entries(LEAVES_OUT)) {
      const told = await run(job, name, input(s));
      // The Audit is a manager's to read, whatever it holds.
      if (!(name === "audit_list" && job.ownerId === "mem")) expect(told, `${name} ${who}`).toMatchObject({ ok: true });
      expect(JSON.stringify(told), `${name} ${who}`).not.toMatch(WORD);
      expect(JSON.stringify(told), `${name} ${who}`).not.toContain(s.table);
    }
    for (const [name, input] of Object.entries(ON_IT)) {
      expect(await run(job, name, input(s)), `${name} ${who}`).toEqual({ ok: false, error: "Not found" });
      if (name !== "pages_get" && ALL_TOOLS.some((t) => t.name === name && (t.grant || t.write))) {
        const proposed = await run(job, "propose", { outcome: "One change", difference: "It.", items: [{ tool: name, input: input(s) }] });
        expect(proposed, `${name} proposed ${who}`).toMatchObject({ ok: false, error: `Item 1 (${name}): Not found` });
      }
    }
  }
  for (const [name, input] of Object.entries(LEAVES_OUT)) {
    const told = await run(s.opens, name, input(s));
    expect(told, name).toMatchObject({ ok: true });
    expect(WORD.test(JSON.stringify(told)) || JSON.stringify(told).includes(s.table), `${name}: ${JSON.stringify(told)}`).toBe(true);
  }
  for (const [name, input] of Object.entries(ON_IT)) {
    const done = await made(s.opens, name, input(s));
    expect(done, `${name}: ${JSON.stringify(done)}`).toMatchObject({ ok: true });
  }
  // A file of its rows, as `files_read`, `files_save` and `rows_import_file` find it.
  const file = { id: "att_zebra", workspaceId: s.owner.workspaceId, ownerId: s.owner.ownerId, tableId: s.table };
  await s.owner.db.insert(attachments).values({ ...file, name: "zebra.csv", mime: "text/csv", size: 1, image: false });
  const files = async (job: JobIdentity) => (await readableFiles(s.owner.db, job, (await rightsOf(s.owner.db, job))!, [file.id])).map((f) => f.id);
  for (const job of s.closed) expect(await files(job), `files for ${job.ownerId}`).toEqual([]);
  expect(await files(s.opens)).toEqual([file.id]);
});
