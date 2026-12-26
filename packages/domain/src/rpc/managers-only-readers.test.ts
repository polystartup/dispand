import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { pages, pageVersions, proposals, questions, widgets } from "../db/schema.ts";
import { procedureOf, procedurePaths } from "../platform/tools.ts";
import { installReviewed, lawFirm, lawFirmMarket } from "../plugins/test-support.ts";
import { jobIdentity, launchedStep, ownerContext, personContext } from "../runners/test-support.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { manager } from "./context.ts";
import { router } from "./router.ts";

// No procedure tells a member or a Read-only person of a table only managers open. Every one is listed here: called on such
// a table, or with why it reads none. A new one fails until it is.
// The agents' tools get the same listing beside this one when a Job may open such a table; until then `reachOf` refuses each
// call on one (`data/managers-only.test.ts`, "no Job opens one yet").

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
  "agents.update": (s) => [{ ...s.agentInput, id: s.agent }],
  "agents.setToolPermission": (s) => [{ agentId: s.agent, toolId: "tool_x", action: "x", permission: "off" }],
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
};

const paths = (group: string, names: string) => names.split(" ").map((name) => `${group}.${name}`);
/** These read no table's data: by why. */
const OTHERS: Record<string, string[]> = {
  "a manager's or the owner's alone, who opens every table (checked below)": [
    ...paths("plugins", "install uninstall update setUp resetOverride addServer resolveConflict applyTableChange approveNative"),
    ...paths("marketplaces", "add remove sync"),
    ...paths("audit", "list daily download"),
    ...paths("plugins", "exportSetup setAutoUpdate setReleaseNotes"),
    "runners.setPlanLimit",
    ...paths("tools", "create add update delete installFromCatalog addFromCatalog fillSettings"),
    ...paths("harnesses", "create update delete setLimit"),
    ...paths("spending", "setBudget setJobLimit setTimeZone setPrice dropItems topUp"),
    "agents.setNativePlugins",
    "questions.letGoOn",
    ...paths("workspace", "setCheckpoint setStrictPermissions"),
  ],
  "a table of its own that it makes, which every member opens": ["tables.create", "rows.importNew"],
  "an agent, with its tables by id alone": paths("agents", "list get toolAsk nativePlugins cliRules people assistant ensureAssistant chat draft"),
  "the values of a plugin's element, a table among them by id alone": ["plugins.conflicts"],
  "what a marketplace publishes, not what the workspace made of it": ["plugins.discover", "plugins.preview", "plugins.nativePreview", "marketplaces.list"],
  "a run's record, or what a person says in one: what a Job was given of a table stays in it": [
    ...paths("runs", "access moved agentUpdated instructions start sendChat setChatSelection steerQueued editQueued removeQueued interruptChat stop"),
    ...paths("runs", "share unshare list conversations failures acknowledge"),
    ...paths("jobs", "start def consults list get did rerun continueOnSubscription continuePastPlanLimit"),
    ...paths("cases", "keep list forJob delete run results"),
    ...paths("notes", "list markRead"),
    ...paths("artifacts", "get consent setConsent"),
    ...paths("questions", "notices setups count stream answer receivers pass takeOver consent acknowledge mute stopJobLimit"),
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
  "a Job's import of a file, which it reads as the table's rows (`readableFiles`, checked with the tools)": ["rows.importFile"],
  "whom the caller has private memory with": ["memories.mine"],
  "amounts, counts and the names of agents and triggers": paths(
    "spending",
    "workspace month job agent trigger waits mine usage shares periodTotals stopJobs prices pastJobLimit",
  ).concat(paths("questions", "away stuck summary"), ["agents.record"]),
  "tools and skills, which name no table": [
    ...paths("tools", "list get refresh authorize catalog pollable setPollable setActionEnabled"),
    ...paths("skills", "create update delete list get setFile removeFile readFile"),
  ],
  "machines, models, people and settings": [
    ...paths(
      "runners",
      "setup pairing approvePairing refusePairing list update revoke installUpdate refreshClis startEnrollment subscriptions endSubscription",
    ),
    ...paths("runners", "move work"),
    ...paths("harnesses", "list get models detect limits"),
    ...paths("auth", "setup resetPassword status me"),
    ...paths("profile", "get update"),
    ...paths("push", "subscribe unsubscribe list refresh remove"),
    ...paths("help", "page pages"),
    ...paths("notifications", "get update"),
    ...paths("plugins", "releaseNotes scanOf"),
    ...["organization.disableTwoFactor", "starters.get", "triggers.checkPoll", "agents.previewRule", "spending.setPlanLimit"],
    ...paths("connectedApps", "list disconnect"),
    ...paths("workspace", "invite invitations invitation acceptInvitation registerInvitation registrationPreview revokeInvitation mine managed contacts"),
    ...paths("workspace", "people removePerson checkpoint filesLimit setFilesLimit strictPermissions create rename"),
    ...paths("organization", "directory workspaceDeletion deleteWorkspace rename assign unassign invite removeMember archiveMember archived"),
    ...paths("organization", "restoreMember transferOwnership retention setRetention"),
    "workspace.invitationEmail",
    "onboarding.status",
    "system.status",
    "audit.traceUrl",
  ],
};

test("managers only › every procedure is listed: called on such a table below, or with why it reads none", () => {
  const called = new Set([...Object.keys(LEFT_OUT), ...Object.keys(REFUSED)]);
  expect(procedurePaths(router).sort()).toEqual([...called, ...Object.values(OTHERS).flat()].sort());
  const gates = (path: string) => (procedureOf(router, path)["~orpc"] as unknown as { middlewares: unknown[] }).middlewares;
  expect(Object.values(OTHERS)[0]!.filter((path) => !gates(path).includes(manager))).toEqual([]);
});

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
  await call(router.agents.update, { ...agentInput, id: agent, name: kept.name, dataTables: [table] }, { context: owner });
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
  await owner.db.insert(pages).values({ id: "page_built", workspaceId: owner.workspaceId, title: "Files" });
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
  const names = { owner, member, reader, pluginId, table, research, field, row, linking, memory, entry, privateEntry, trigger, agent, free };
  return { ...names, ownTrigger, agentInput, def, workflow, ownPage, widget: widget!.id, job };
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
  // Nothing was changed by any of them.
  expect((await call(router.tables.get, { id: s.table }, { context: s.owner })).name).toBe("Zebra files");
});
