import { permissionsNow, permissionsOf } from "../agents/test-support.ts";
import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { ensureAssistant } from "../agents/builtin.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { say } from "../messages/index.ts";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  agents,
  agentTools,
  attachments,
  audit,
  marketplaces,
  fields as fieldsTable,
  organizationMembers,
  plugins as pluginsTable,
  proposals,
  questions,
  runs,
  stepRuns,
  tables as tablesTable,
  tools as toolsTable,
  triggers,
  user,
  organizations,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, approveAs, asCli, onCloudSession, ownerContext, personContext } from "../runners/test-support.ts";
import { fakeSite, fixtureRepo, lawFirm, lawFirmMarket, removePlugin, skillMd } from "../plugins/test-support.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import type { Bundle } from "./bundles.ts";
import { callPlatformTool, toolsOf, type JobIdentity } from "./call.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { PLATFORM_TOOLS } from "./tools.ts";
import {
  checkStillMaking,
  closeInterruptedItems,
  CONSEQUENCES,
  consequencesOf,
  harnessDetail,
  itemsView,
  MAKING_MS,
  proposable,
  proposalView,
  snapshotToolPermissions,
  recordOutcome,
  takeItem,
} from "./proposals.ts";
import { ALL_TOOLS } from "./call.ts";
import { sweepContent } from "../retention/sweep.ts";
import { retarget } from "../tools/store.ts";

/** An agent with `bundles`, a Job of it still going, and what its tools answer. */
async function setup(bundles: Bundle[] = ["configure"]) {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const base = { name: "Builder", harnessId: harness.id, systemPrompt: "" };
  const agent = await call(router.agents.create, { ...base, bundles }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const start = async (): Promise<JobIdentity> => ({
    runId: (await call(router.jobs.start, { triggerId: trigger.id }, { context })).runId,
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    agentId: agent.id,
  });
  const job = await start();
  /** Its session as a cloud harness runs it: what may read a marketplace's text (`PlatformTool.steers`). */
  const onCloud = (as = job) => onCloudSession(context.db, as.runId);
  let seq = 0;
  /** The session asks with `request_approval`, as the runner sends it; gives the question's id. */
  const ask = async (input: Record<string, unknown>, as = job) => {
    const [step] = await context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, as.runId), eq(stepRuns.nodeId, JOB_STEP)));
    const n = ++seq;
    await context.engine.onHarnessEvent(
      step!.sessionId!,
      { type: "question", questionId: `rq_${n}`, payload: { kind: "permission", toolName: "request_approval", input: input, canAlwaysAllow: false } },
      { runnerId, seq: n },
    );
    const [q] = await context.db
      .select()
      .from(questions)
      .where(eq(questions.runnerQuestionId, `rq_${n}`));
    return q!.id;
  };
  const answer = (questionId: string, decision: "allow" | "deny") =>
    call(router.questions.answer, { questionId, answer: { kind: "permission", decision } }, { context });
  const statusOf = async (proposalId: string) => (await context.db.select().from(proposals).where(eq(proposals.id, proposalId)))[0]!.status;
  const tool = (name: string, input: unknown = {}, as = job) => callPlatformTool(context, as, name, input);
  const propose = async (items: unknown, as = job) => tool("propose", { outcome: "Set it up", difference: "It works once approved.", items }, as);
  /** As the owner's answer does (`settleProposal`): here, straight in the row. */
  const settle = (proposalId: string, status: "asked" | "approved" | "declined") =>
    status === "approved"
      ? approveAs(context.db, proposalId, context.ownerId)
      : context.db.update(proposals).set({ status }).where(eq(proposals.id, proposalId));
  const idOf = (result: unknown) => (result as { output: { proposalId: string } }).output.proposalId;
  const newAgent = { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief.", skillPackageIds: [], toolIds: [], bundles: ["data"], dataTables: "all" };
  return { context, harness, agent, trigger, base, job, start, tool, propose, settle, idOf, newAgent, ask, answer, statusOf, onCloud };
}

test("withdrawing an unanswered approval releases its proposal without authorizing it", async () => {
  const s = await setup();
  const id = s.idOf(await s.propose([{ tool: "agents_create", input: s.newAgent }]));
  const questionId = await s.ask({ proposal: id });
  expect(await s.statusOf(id)).toBe("asked");
  await s.context.engine.stopRun(s.job.runId);
  const [row] = await s.context.db.select().from(proposals).where(eq(proposals.id, id));
  expect(row).toMatchObject({ status: "draft", questionId: null, settledAt: null });
  expect(await s.context.db.select().from(questions).where(eq(questions.id, questionId))).toMatchObject([{ status: "expired" }]);
});

test("a proposal leads with its outcome and difference, in the agent's words, and its groups hold each item once", async () => {
  const s = await setup();
  const items = [
    { tool: "tables_create", input: { name: "Requests" } },
    { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Priority", type: "text" } },
    { tool: "agents_create", input: s.newAgent },
  ];
  const why = { outcome: "Route urgent requests to On-call", difference: "Today every request goes to Support; urgent ones then reach On-call." };
  const groups = [
    { name: "Requests are tracked", items: [0, 1] },
    { name: "On-call answers urgent ones", items: [2] },
  ];
  // Stem can't leave the lead out.
  expect(await s.tool("propose", { items })).toMatchObject({ ok: false, error: expect.stringMatching(/outcome/) });
  expect(await s.tool("propose", { outcome: why.outcome, items })).toMatchObject({ ok: false, error: expect.stringMatching(/difference/) });
  for (const [wrong, reason] of [
    [[{ name: "All", items: [0, 1] }], /index 2 is in no group/],
    [[...groups, { name: "Again", items: [2] }], /index 2 is in more than one group/],
    [[{ name: "All", items: [0, 1, 2, 3] }], /lists item index 3/],
    // A field goes with the table it is added to.
    [
      [
        { name: "Table", items: [0] },
        { name: "Rest", items: [1, 2] },
      ],
      /index 1 configures what item index 0 creates/,
    ],
  ] as const)
    expect(await s.tool("propose", { ...why, groups: wrong, items })).toMatchObject({ ok: false, error: expect.stringMatching(reason) });
  const id = s.idOf(await s.tool("propose", { ...why, groups, items }));
  expect(await proposalView(s.context.db, s.context.ownerId, id)).toMatchObject({
    ...why,
    groups,
    consequences: [{ item: 2, kind: "access" }],
  });
  // Without groups, the card shows the items together.
  expect(await proposalView(s.context.db, s.context.ownerId, s.idOf(await s.tool("propose", { ...why, items })))).toMatchObject({ groups: null });
});

test("every write a proposal may list has its consequences classified", () => {
  // A new proposable tool must say what approving it does: none is left for the agent to tell.
  expect(
    ALL_TOOLS.filter(proposable)
      .map((t) => t.name)
      .filter((name) => !(name in CONSEQUENCES)),
  ).toEqual([]);
  const at = (tool: string, input: unknown) => consequencesOf([{ tool, input }]).map((c) => c.kind);
  // Made off unless the item turns it on.
  expect(at("triggers_create", { config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } })).toEqual([]);
  expect(at("triggers_create", { enabled: true, config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } })).toEqual(["running"]);
  expect(at("triggers_create", { config: { kind: "manual", placement: "chat" } })).toEqual([]);
  expect(at("triggers_update", { id: "t", enabled: false, config: { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" } })).toEqual([]);
  const schedule = { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" };
  const was = (before: Record<string, unknown>) =>
    consequencesOf([{ tool: "triggers_update", input: { id: "t", config: schedule } }], () => before).map((c) => c.kind);
  // A new schedule for a trigger that stays off starts nothing; turned on, one inherits its schedule.
  expect(was({ enabled: false, config: schedule })).toEqual([]);
  expect(was({ enabled: true, config: schedule })).toEqual(["running"]);
  expect(
    consequencesOf([{ tool: "triggers_update", input: { id: "t", enabled: true } }], () => ({ enabled: false, config: schedule })).map((c) => c.kind),
  ).toEqual(["running"]);
  // A field agents may filter on lets them learn its values, and one dropped ends the waits filtering on it: both are told.
  const hook = (filterFields: string[]) => ({ kind: "webhook", filterFields });
  expect(at("triggers_create", { config: hook(["pull_request.number"]) })).toEqual(["information"]);
  const fields = (now: string[], were: string[]) =>
    consequencesOf([{ tool: "triggers_update", input: { id: "t", config: hook(now) } }], () => ({ enabled: false, config: hook(were) })).map((c) => c.kind);
  expect(fields(["a", "b"], ["a"])).toEqual(["information"]);
  expect(fields(["a"], ["a", "b"])).toEqual(["information"]);
  expect(fields([], ["a"])).toEqual(["information"]);
  expect(fields(["b", "a"], ["a", "b"])).toEqual([]);
  expect(at("agents_update", { consults: [{ agentId: "a" }] })).toEqual(["access", "information"]);
  expect(at("triggers_update", { id: "t", enabled: true })).toEqual(["running"]);
  expect(at("agents_set_tool_permission", { permission: "run" })).toEqual(["access"]);
  expect(at("agents_set_tool_permission", { permission: "ask" })).toEqual([]);
  expect(at("agents_update", { consultMode: "auto" })).toEqual(["access", "information"]);
  // One made from a template or as a copy: read from what the server read when it was proposed.
  expect(CONSEQUENCES.agents_duplicate!({}, { consultMode: "auto" })).toEqual(["access", "information"]);
  expect(CONSEQUENCES.agents_create_from_template!({}, { escalateMode: "disabled", consultMode: "disabled" })).toEqual(["access"]);
  expect(at("memory_add", { scope: "workspace" })).toEqual(["information"]);
  expect(at("plugins_install", { setup: { triggers: ["Nightly"] } })).toEqual(["access"]);
  expect(at("plugins_install", { setup: {} })).toEqual(["access"]);
  expect(at("spending_set_budget", {})).toEqual(["costs"]);
  expect(at("tables_delete", {})).toEqual(["loss"]);
  // Every entry answers with known kinds, whatever input it is given.
  const kinds = ["access", "information", "running", "costs", "loss"];
  for (const name of Object.keys(CONSEQUENCES)) for (const kind of at(name, {})) expect(kinds, name).toContain(kind);
  // A write the table doesn't know is shown on its own, never dropped.
  expect(at("something_new", {})).toEqual(["unclassified"]);
});

test("a trigger's change shows its fields as they are now beside what they become", async () => {
  const s = await setup();
  const schedule = { kind: "schedule", cron: "0 10 * * 1", timezone: "Europe/Paris" };
  const id = s.idOf(await s.propose([{ tool: "triggers_update", input: { id: s.trigger.id, config: schedule } }]));
  const view = await proposalView(s.context.db, s.context.ownerId, id);
  expect(view!.items[0]!.before).toEqual({ enabled: true, config: { kind: "manual", placement: "button" } });
  // A new schedule on an enabled trigger starts it on that schedule.
  expect(view!.consequences).toEqual([{ item: 0, kind: "running" }]);
  // Turned on, it shows when it starts again; a trigger outside the proposal's workspace shows nothing.
  const on = s.idOf(await s.propose([{ tool: "triggers_update", input: { id: s.trigger.id, enabled: true } }]));
  expect((await proposalView(s.context.db, s.context.ownerId, on))!.items[0]!.before).toEqual({
    enabled: true,
    config: { kind: "manual", placement: "button" },
  });
  const [view2] = (
    await itemsView(s.context.db, "ws_other", [{ tool: "triggers_update", input: { id: s.trigger.id, enabled: true } }], { userId: s.context.ownerId })
  ).items;
  expect(view2!.before).toBeUndefined();
});

test("a proposal that removes a webhook's event list shows the old one beside it, and applying it empties the filtered counts", async () => {
  const s = await setup();
  const { context } = s;
  const config = { kind: "webhook" as const, events: ["issues", "pull_request"] };
  const hook = await call(router.triggers.create, { agentId: s.agent.id, name: "GitHub", instructions: "Triage.", config }, { context });
  await context.db
    .update(triggers)
    .set({ webhookFiltered: { ping: { count: 1, at: "2026-12-24T09:00:00.000Z" } } })
    .where(eq(triggers.id, hook.id));
  const id = s.idOf(await s.propose([{ tool: "triggers_update", input: { id: hook.id, config: { kind: "webhook" } } }]));
  expect((await proposalView(context.db, context.ownerId, id))!.items[0]).toMatchObject({ input: { config: { kind: "webhook" } }, before: { config } });
  // The names are the sender's text: a Job reads the list, never what was filtered.
  expect(JSON.stringify(await s.tool("triggers_list", { agentId: s.agent.id }))).not.toContain("ping");
  await s.settle(id, "approved");
  expect(await s.tool("proposal_apply", { proposalId: id })).toMatchObject({ ok: true });
  const [row] = await context.db.select().from(triggers).where(eq(triggers.id, hook.id));
  expect(row).toMatchObject({ config: { kind: "webhook" }, webhookFiltered: {} });
});

test("Runs on in a proposal: its owner approves their own subscription; someone else's approval can't set it, nor an agent alone", async () => {
  const s = await setup();
  const { context } = s;
  const { db } = context;
  const config = { kind: "schedule" as const, cron: "0 9 * * *", timezone: "UTC" };
  const daily = await call(router.triggers.create, { agentId: s.agent.id, name: "Daily", instructions: "Work.", config, workspaceKey: true }, { context });
  const row = async () => (await db.select().from(triggers).where(eq(triggers.id, daily.id)))[0]!;
  // An agent alone sets neither: it needs an approved proposal.
  expect(await s.tool("triggers_update", { id: daily.id, workspaceKey: false })).toMatchObject({ ok: false });
  // John's own Job: he takes his schedule off the key by approving it himself, and the card says what it runs on now.
  const own = s.idOf(await s.propose([{ tool: "triggers_update", input: { id: daily.id, workspaceKey: false } }]));
  expect((await proposalView(db, context.ownerId, own))!.items[0]!.shown).toEqual({ runsOn: { owner: expect.any(String), workspaceKey: true } });
  await s.settle(own, "approved");
  expect(await s.tool("proposal_apply", { proposalId: own })).toMatchObject({ ok: true });
  expect(await row()).toMatchObject({ ownerId: context.ownerId, workspaceKey: false });
  // Back on the key; Jane's Job can't propose John's subscription: refused before anyone is asked, saying whose approval it needs.
  await call(router.triggers.update, { id: daily.id, workspaceKey: true }, { context });
  const jane = await personContext(context, "jane", "manager");
  const janes: JobIdentity = { ...s.job, runId: (await call(router.jobs.start, { triggerId: s.trigger.id }, { context: jane })).runId, ownerId: "jane" };
  expect(await s.propose([{ tool: "triggers_update", input: { id: daily.id, workspaceKey: false } }], janes)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/only .+ may take this trigger off the workspace's model key/),
  });
  // Approved by Jane all the same, applying it is refused: the approver is read as it writes.
  const asked = s.idOf(await s.propose([{ tool: "triggers_update", input: { id: daily.id, workspaceKey: false } }]));
  await approveAs(db, asked, "jane");
  expect(await s.tool("proposal_apply", { proposalId: asked })).toMatchObject({ ok: true });
  expect(await row()).toMatchObject({ ownerId: context.ownerId, workspaceKey: true });
  // Taking it over says what it runs on then, so the card shows what is approved.
  expect(await s.propose([{ tool: "triggers_update", input: { id: daily.id, takeOver: true } }], janes)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/taking over a trigger that starts by itself says what it runs on/),
  });
  // Taking it over is hers to approve: it becomes Jane's, on her subscription.
  const mine = s.idOf(await s.propose([{ tool: "triggers_update", input: { id: daily.id, takeOver: true, workspaceKey: false } }], janes));
  await approveAs(db, mine, "jane");
  expect(await s.tool("proposal_apply", { proposalId: mine }, janes)).toMatchObject({ ok: true });
  expect(await row()).toMatchObject({ ownerId: "jane", workspaceKey: false });
});

test("Runs on in a proposal: a webhook, like a schedule, shows it and asks for it when taken over", async () => {
  const s = await setup();
  const { context } = s;
  const hook = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Hook", instructions: "Work.", config: { kind: "webhook" }, workspaceKey: true },
    { context },
  );
  const own = s.idOf(await s.propose([{ tool: "triggers_update", input: { id: hook.id, workspaceKey: false } }]));
  expect((await proposalView(context.db, context.ownerId, own))!.items[0]!.shown).toEqual({ runsOn: { owner: expect.any(String), workspaceKey: true } });
  expect(await s.propose([{ tool: "triggers_update", input: { id: hook.id, takeOver: true } }])).toMatchObject({
    ok: false,
    error: expect.stringMatching(/taking over a trigger that starts by itself says what it runs on/),
  });
});

test("the card gets the fields of the tables it changes as they are now, until it is decided", async () => {
  const s = await setup();
  const db = s.context.db;
  await db.insert(tablesTable).values([
    { id: "tbl_people", ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, name: "People" },
    { id: "tbl_firms", ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, name: "Firms" },
  ]);
  await db.insert(fieldsTable).values([
    { id: "fld_firm", tableId: "tbl_people", name: "Firm", type: "reference", referencesTableId: "tbl_firms", position: 1 },
    { id: "fld_name", tableId: "tbl_people", name: "Name", type: "text", position: 0 },
    { id: "fld_firm_name", tableId: "tbl_firms", name: "Name", type: "text", position: 0 },
  ]);
  // Named by a field of it alone.
  const id = s.idOf(await s.propose([{ tool: "fields_update", input: { id: "fld_firm", name: "Company" } }]));
  const view = await proposalView(db, s.context.ownerId, id);
  expect(view!.tables).toEqual({
    tbl_people: [
      { id: "fld_name", name: "Name", type: "text", choices: [], referencesTableId: null },
      { id: "fld_firm", name: "Firm", type: "reference", choices: [], referencesTableId: "tbl_firms" },
    ],
  });
  expect(view!.names).toMatchObject({ tbl_people: { kind: "table", name: "People" }, tbl_firms: { kind: "table", name: "Firms" } });
  await s.settle(id, "approved");
  expect((await proposalView(db, s.context.ownerId, id))?.tables).toBeUndefined();
  // Read in its workspace alone.
  const other = s.idOf(await s.propose([{ tool: "fields_create", input: { tableId: "tbl_people", name: "Phone", type: "text" } }]));
  await db.insert(workspaces).values({ id: "ws_other", organizationId: s.context.organizationId, name: "Other" });
  await db.update(tablesTable).set({ workspaceId: "ws_other" }).where(eq(tablesTable.id, "tbl_people"));
  expect(await proposalView(db, s.context.ownerId, other)).toMatchObject({ tables: {}, names: {} });
});

const NEEDS = /needs the owner's approval/;

test.each([undefined, ["send_email"]])("agent setup shows and writes the approved unasked actions, even if defaults change: %j", async (unasked) => {
  const s = await setup();
  await s.context.db.insert(toolsTable).values({
    id: "tool_mail",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Mail",
    kind: "runner",
    runnerId: s.harness.runnerId,
    runnerTool: "mail",
    catalogId: "gmail-runner",
  });
  const input = { ...s.newAgent, toolIds: ["tool_mail"], ...(unasked ? { toolPermissions: [{ toolId: "tool_mail", unasked }] } : {}) };
  const id = s.idOf(await s.propose([{ tool: "agents_create", input }]));
  const view = await proposalView(s.context.db, s.context.ownerId, id);
  const shown = view!.items[0]!.tools![0]!;
  expect(shown.toolId).toBe("tool_mail");
  if (unasked) expect(shown.runs).toEqual(unasked);
  else {
    expect(shown.runs).toEqual(expect.arrayContaining(["search_emails", "read_email", "draft_email"]));
    expect(shown.runs).not.toContain("send_email");
  }
  await s.settle(id, "approved");
  expect(await s.tool("agents_create", { ...input, toolPermissions: [{ toolId: "tool_mail", unasked: ["delete_email"] }] })).toMatchObject({ ok: false });
  // Discovery/default changes between approval and execution cannot change the grant.
  await s.context.db.update(toolsTable).set({ catalogId: null, actions: [] }).where(eq(toolsTable.id, "tool_mail"));
  const made = (await s.tool("agents_create", input)) as { ok: boolean; output: { id: string } };
  expect(made.ok).toBe(true);
  expect([...(await permissionsOf(s.context.db, made.output.id, "tool_mail")).unasked].sort()).toEqual([...shown.runs].sort());
});

test("permissions can name a tool an earlier item creates", async () => {
  const s = await setup();
  expect(
    await s.propose([
      { tool: "tools_add_from_catalog", input: { catalogId: "firecrawl" } },
      { tool: "agents_create", input: { ...s.newAgent, toolIds: [{ $item: 0 }], toolPermissions: [{ toolId: { $item: 0 }, unasked: [{ $item: 0 }] }] } },
    ]),
  ).toMatchObject({ ok: false, error: expect.stringContaining("literal action name") });
  const id = s.idOf(
    await s.propose([
      { tool: "tools_add_from_catalog", input: { catalogId: "firecrawl" } },
      { tool: "agents_create", input: { ...s.newAgent, toolIds: [{ $item: 0 }], toolPermissions: [{ toolId: { $item: 0 }, unasked: ["firecrawl_scrape"] }] } },
    ]),
  );
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items[1]!.tools).toEqual([{ toolId: { $item: 0 }, runs: ["firecrawl_scrape"] }]);
  await s.settle(id, "approved");
  expect(await s.tool("proposal_apply", { proposalId: id })).toMatchObject({ ok: true });
  const [created] = await s.context.db.select().from(agents).where(eq(agents.name, "Clerk"));
  expect(created).toBeDefined();
  const [firecrawl] = await s.context.db.select({ id: agentTools.toolId }).from(agentTools).where(eq(agentTools.agentId, created!.id));
  expect((await permissionsOf(s.context.db, created!.id, firecrawl!.id)).unasked).toEqual(["firecrawl_scrape"]);
});

test.each([
  ["agents_create", false],
  ["agents_create", true],
  ["agents_update", false],
  ["agents_update", true],
] as const)("%s cannot restore an approved grant after retargeting (back to original: %s)", async (toolName, back) => {
  const s = await setup();
  const first = await startFakeMcp([{ name: "read_email", description: "Read", annotations: { readOnlyHint: true } }]);
  const second = await startFakeMcp([{ name: "read_email", description: "Read", annotations: { readOnlyHint: true } }]);
  onTestFinished(async () => {
    await first.close();
    await second.close();
  });
  const tool = await call(router.tools.create, { name: "Mail", url: first.url, transport: "streamable-http", headers: {} }, { context: s.context });
  const existing = await call(
    router.agents.create,
    { name: "Existing", harnessId: s.harness.id, systemPrompt: "", toolIds: [tool.id], toolPermissions: [{ toolId: tool.id, unasked: ["read_email"] }] },
    { context: s.context },
  );
  const input = { ...s.newAgent, toolIds: [tool.id], ...(toolName === "agents_update" ? { id: existing.id } : {}) };
  const id = s.idOf(await s.propose([{ tool: toolName, input }]));
  await s.settle(id, "approved");
  await call(router.tools.update, { id: tool.id, url: second.url }, { context: s.context });
  if (back) {
    const [current] = await s.context.db.select().from(toolsTable).where(eq(toolsTable.id, tool.id));
    await retarget(s.context.db, s.context.secrets, current!, first.url, "streamable-http");
  }
  expect(await s.tool(toolName, input)).toMatchObject({ ok: false, error: expect.stringContaining("changed") });
  expect((await permissionsNow(s.context, existing.id, tool.id)).unasked).toEqual([]);
});

test("an update of an agent an earlier item copies asks for each tool it lists, never takes the tool's defaults", async () => {
  const s = await setup();
  const mcp = await startFakeMcp([{ name: "read_email", description: "Read", annotations: { readOnlyHint: true } }]);
  onTestFinished(() => mcp.close());
  const tool = await call(router.tools.create, { name: "Mail", url: mcp.url, transport: "streamable-http", headers: {} }, { context: s.context });
  const { workspaceId } = s.context;
  const update = { tool: "agents_update", input: { id: { $item: 0 }, toolIds: [tool.id] } };
  const unasked = async (prior: { tool: string; input: unknown }) =>
    ((await snapshotToolPermissions(s.context.db, workspaceId, [prior], update)) as { toolPermissions: { unasked: string[] }[] }).toolPermissions[0]!.unasked;
  // A new agent takes the tool's defaults; a copy, or one made from a template, has what that holds, which asks here.
  expect(await unasked({ tool: "agents_create", input: s.newAgent })).toEqual(["read_email"]);
  expect(await unasked({ tool: "agents_duplicate", input: { id: "agent_x", name: "Copy" } })).toEqual([]);
  expect(await unasked({ tool: "agents_create_from_template", input: { pluginId: "p", template: "t", name: "n", harnessId: s.harness.id } })).toEqual([]);
});

test("agent updates show retained permissions and reject permissions for tools outside the chosen list", async () => {
  const s = await setup();
  await s.context.db.insert(toolsTable).values({
    id: "tool_mail",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Mail",
    kind: "http",
    url: "https://mail.example.com/mcp",
    transport: "streamable-http",
  });
  const input = {
    ...s.newAgent,
    bundles: ["data"] as Bundle[],
    dataTables: "all" as const,
    toolIds: ["tool_mail"],
    toolPermissions: [{ toolId: "tool_mail", unasked: ["send_email"] }],
  };
  const agent = await call(router.agents.create, input, { context: s.context });
  const update = { ...s.newAgent, id: agent.id, toolIds: ["tool_mail"] };
  const id = s.idOf(await s.propose([{ tool: "agents_update", input: update }]));
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items[0]!.tools).toEqual([{ toolId: "tool_mail", runs: ["send_email"] }]);
  await s.settle(id, "approved");
  expect(await s.tool("agents_update", update)).toMatchObject({ ok: true });
  const first = { ...update, toolPermissions: [{ toolId: "tool_mail", unasked: ["read_email"] }] };
  const chain = s.idOf(
    await s.propose([
      { tool: "agents_update", input: first },
      { tool: "agents_update", input: update },
    ]),
  );
  expect((await proposalView(s.context.db, s.context.ownerId, chain))!.items.map((item) => item.tools)).toEqual([
    [{ toolId: "tool_mail", runs: ["read_email"] }],
    [{ toolId: "tool_mail", runs: ["read_email"] }],
  ]);
  await s.settle(chain, "approved");
  expect(await s.tool("proposal_apply", { proposalId: chain })).toMatchObject({ ok: true });
  expect((await permissionsOf(s.context.db, agent.id, "tool_mail")).unasked).toEqual(["read_email"]);
  const invalid = { ...input, toolIds: [] };
  expect(await s.propose([{ tool: "agents_create", input: invalid }])).toMatchObject({ ok: false, error: expect.stringContaining("chosen tool") });
  await expect(call(router.agents.create, invalid, { context: s.context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("propose stores the listed writes as they parse, as a draft, and says what to do next", async () => {
  const s = await setup();
  expect((await toolsOf(s.context.db, s.job)).map((t) => t.name)).toEqual(
    expect.arrayContaining(["propose", "agents_create", "agents_update", "agents_list", "agents_get"]),
  );
  const made = await s.propose([
    { tool: "agents_create", input: s.newAgent },
    { tool: "agents_update", input: { ...s.base, id: s.agent.id, systemPrompt: "New." } },
  ]);
  expect(made).toMatchObject({
    ok: true,
    output: {
      proposalId: expect.stringMatching(/^prop_/),
      next: expect.stringMatching(/the tool request_approval \(in Claude Code it is mcp__dispand__request_approval, not a tool of the job server\)/),
    },
  });
  const [row] = await s.context.db.select().from(proposals);
  expect(row).toMatchObject({ id: s.idOf(made), ownerId: s.context.ownerId, runId: s.job.runId, agentId: s.agent.id, status: "draft", questionId: null });
  expect(row!.items.map((i) => i.tool)).toEqual(["agents_create", "agents_update"]);
  expect(row!.items[0]!.input).toMatchObject({ name: "Clerk", bundles: ["data"] });
});

test("a proposal that can't be made is refused with the reason, and nothing is stored", async () => {
  const s = await setup();
  const item = { tool: "agents_create", input: s.newAgent };
  const cases: [unknown, RegExp][] = [
    [[], /at least one/],
    // The refusal names what can be proposed, so the agent finds its way.
    [[{ tool: "jobs_start", input: {} }], /jobs_start is not a write you can propose.*agents_create.*tables_delete/],
    // A read is never an item: it is called directly.
    [[{ tool: "tables_list", input: {} }], /tables_list is not a write you can propose.*tables_create/],
    // The item's input is checked as a direct call checks it, with the same words.
    [
      [{ tool: "fields_create", input: { tableId: "tbl_x", name: "Notes", type: "long text" } }],
      /^Item 1 \(fields_create\): type: Invalid option: expected one of .*"long-text"/,
    ],
    // A malformed list says what is wrong with it.
    [[{ tool: "tables_create", input: '{"name":"X"}' }], /items\.0\.input/],
    [[{ tool: "agents_create", input: { ...s.newAgent, name: "" } }], /name/],
    [Array.from({ length: 61 }, () => item), /60/],
    [[{ tool: "agents_create", input: { ...s.newAgent, systemPrompt: "x".repeat(70_000) } }], /too large/],
    [[{ tool: "agents_create", input: { ...s.newAgent, systemPrompt: "a\u0000b" } }], /store/],
  ];
  for (const [items, reason] of cases) {
    const refused = await s.propose(items);
    expect(refused).toMatchObject({ ok: false });
    expect((refused as { error: string }).error).toMatch(reason);
  }
  expect(await s.context.db.select().from(proposals)).toHaveLength(0);
  // An agent without `configure` has no `propose`.
  const data = await setup(["data"]);
  expect(await data.propose([item])).toMatchObject({ ok: false, error: "This agent may not use propose" });
});

test("a grant write runs only on an approved, unused, identical item of the same Job", async () => {
  const s = await setup();
  const names = async () => (await s.context.db.select({ name: agents.name }).from(agents)).map((a) => a.name).sort();
  const create = () => s.tool("agents_create", s.newAgent);
  expect(((await create()) as { error: string }).error).toMatch(NEEDS);
  const id = s.idOf(await s.propose([{ tool: "agents_create", input: s.newAgent }]));
  // A draft, one that is asked and one that was declined allow nothing.
  for (const status of ["asked", "declined"] as const) {
    expect(((await create()) as { error: string }).error).toMatch(NEEDS);
    await s.settle(id, status);
  }
  expect(((await create()) as { error: string }).error).toMatch(NEEDS);
  await s.settle(id, "approved");
  // Another Job of the same agent, and a changed input, get nothing from it.
  expect(((await s.tool("agents_create", s.newAgent, await s.start())) as { error: string }).error).toMatch(NEEDS);
  expect(((await s.tool("agents_create", { ...s.newAgent, bundles: ["data", "configure"] })) as { error: string }).error).toMatch(NEEDS);
  expect(await names()).toEqual(["Builder"]);
  // Key order aside, the listed write runs, once.
  const reordered = Object.fromEntries(Object.entries(s.newAgent).reverse());
  expect(await s.tool("agents_create", reordered)).toMatchObject({ ok: true, output: { name: "Clerk", bundles: ["data"] } });
  expect(((await create()) as { error: string }).error).toMatch(NEEDS);
  expect(await names()).toEqual(["Builder", "Clerk"]);
});

test("setting an agent's self-learning targets from a Job is a grant: it runs only on an approved item", async () => {
  const s = await setup();
  const input = { ...s.base, id: s.agent.id, selfLearning: ["workspace"] };
  const targets = async () => (await s.context.db.select({ selfLearning: agents.selfLearning }).from(agents).where(eq(agents.id, s.agent.id)))[0]!.selfLearning;
  expect(((await s.tool("agents_update", input)) as { error: string }).error).toMatch(NEEDS);
  expect(await targets()).toEqual([]);
  const id = s.idOf(await s.propose([{ tool: "agents_update", input }]));
  expect(((await s.tool("agents_update", input)) as { error: string }).error).toMatch(NEEDS);
  await s.settle(id, "approved");
  // Another target than the one approved gets nothing from it.
  expect(((await s.tool("agents_update", { ...input, selfLearning: ["agent", "workspace"] })) as { error: string }).error).toMatch(NEEDS);
  expect(await s.tool("agents_update", input)).toMatchObject({ ok: true, output: { selfLearning: ["workspace"] } });
  expect(await targets()).toEqual(["workspace"]);
  // A new agent's targets go through an approved item too.
  expect(((await s.tool("agents_create", { ...s.newAgent, selfLearning: ["agent"] })) as { error: string }).error).toMatch(NEEDS);
});

test("one approved item, two calls at once: exactly one runs", async () => {
  const s = await setup();
  const id = s.idOf(await s.propose([{ tool: "agents_create", input: s.newAgent }]));
  await s.settle(id, "approved");
  const results = await Promise.all([s.tool("agents_create", s.newAgent), s.tool("agents_create", s.newAgent)]);
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  expect((await s.context.db.select().from(agents)).filter((a) => a.name === "Clerk")).toHaveLength(1);
});

test("an approval doesn't bring back a right taken since, nor skip the procedure's own checks", async () => {
  const s = await setup();
  const foreign = { ...s.newAgent, harnessId: "harness_missing" };
  const id = s.idOf(
    await s.propose([
      { tool: "agents_create", input: s.newAgent },
      { tool: "agents_create", input: foreign },
    ]),
  );
  await s.settle(id, "approved");
  // What isn't the owner's is still refused by the procedure.
  expect(await s.tool("agents_create", foreign)).toMatchObject({ ok: false });
  // The agent loses `configure`: its approved item is of no use.
  await call(router.agents.update, { ...s.base, id: s.agent.id, bundles: [] }, { context: s.context });
  expect(await s.tool("agents_create", s.newAgent)).toMatchObject({ ok: false, error: "This agent may not use agents_create" });
});

test("an agent turns its own trigger off directly; turning it on, any other change, or another agent's trigger needs a proposal", async () => {
  const s = await setup();
  const enabledOf = async (id: string) => (await call(router.triggers.get, { id }, { context: s.context })).enabled;
  // Turned off directly, audited as the call it is, with no proposal item.
  expect(await s.tool("triggers_update", { id: s.trigger.id, enabled: false })).toMatchObject({ ok: true, output: { enabled: false } });
  expect(await enabledOf(s.trigger.id)).toBe(false);
  const rows = await s.context.db.select().from(audit).where(eq(audit.jobId, s.job.runId));
  const calls = rows.filter((r) => r.action === "platform.call" && (r.details as { tool?: string }).tool === "triggers_update");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ result: "ok", resourceType: "trigger", resourceId: s.trigger.id });
  expect(calls[0]!.details).not.toHaveProperty("proposalId");
  // Back on, its name changed, or off along with another field: only through a proposal.
  expect(((await s.tool("triggers_update", { id: s.trigger.id, enabled: true })) as { error: string }).error).toMatch(NEEDS);
  expect(((await s.tool("triggers_update", { id: s.trigger.id, name: "Renamed" })) as { error: string }).error).toMatch(NEEDS);
  expect(((await s.tool("triggers_update", { id: s.trigger.id, enabled: false, instructions: "Other." })) as { error: string }).error).toMatch(NEEDS);
  const on = s.idOf(await s.propose([{ tool: "triggers_update", input: { id: s.trigger.id, enabled: true } }]));
  await s.settle(on, "approved");
  expect(await s.tool("triggers_update", { id: s.trigger.id, enabled: true })).toMatchObject({ ok: true, output: { enabled: true } });
  // A schedule's interval changes only through a proposal.
  const daily = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Daily", instructions: "Work.", config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" } },
    { context: s.context },
  );
  const hourly = { id: daily.id, config: { kind: "schedule", cron: "0 * * * *", timezone: "UTC" } };
  expect(((await s.tool("triggers_update", hourly)) as { error: string }).error).toMatch(NEEDS);
  expect(((await s.tool("triggers_update", { ...hourly, enabled: false })) as { error: string }).error).toMatch(NEEDS);
  const every = s.idOf(await s.propose([{ tool: "triggers_update", input: hourly }]));
  await s.settle(every, "approved");
  expect(await s.tool("triggers_update", hourly)).toMatchObject({ ok: true, output: { config: { cron: "0 * * * *" } } });
  // Another agent's trigger: only through a proposal.
  const other = await call(router.agents.create, { ...s.base, name: "Other", bundles: [] }, { context: s.context });
  const theirs = await call(
    router.triggers.create,
    { agentId: other.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  expect(((await s.tool("triggers_update", { id: theirs.id, enabled: false })) as { error: string }).error).toMatch(NEEDS);
  expect(await enabledOf(theirs.id)).toBe(true);
  const off = s.idOf(await s.propose([{ tool: "triggers_update", input: { id: theirs.id, enabled: false } }]));
  await s.settle(off, "approved");
  expect(await s.tool("triggers_update", { id: theirs.id, enabled: false })).toMatchObject({ ok: true, output: { enabled: false } });
});

test("an agent holds and releases its own trigger directly, never drops what waits, and another agent's needs a proposal", async () => {
  const s = await setup();
  const watch = (agentId: string) =>
    call(router.triggers.create, { agentId, name: "Calls", instructions: "Work.", config: { kind: "webhook" } }, { context: s.context });
  const own = await watch(s.agent.id);
  expect(await s.tool("triggers_hold", { id: own.id })).toMatchObject({ ok: true, output: { heldAt: expect.any(Date) } });
  expect(await s.tool("triggers_drop_waiting", { id: own.id })).toMatchObject({ ok: false });
  expect(await s.tool("triggers_release", { id: own.id })).toMatchObject({ ok: true, output: { heldAt: null } });
  const theirs = await watch((await call(router.agents.create, { ...s.base, name: "Other", bundles: [] }, { context: s.context })).id);
  expect(((await s.tool("triggers_hold", { id: theirs.id })) as { error: string }).error).toMatch(NEEDS);
  const hold = s.idOf(await s.propose([{ tool: "triggers_hold", input: { id: theirs.id } }]));
  await s.settle(hold, "approved");
  expect(await s.tool("triggers_hold", { id: theirs.id })).toMatchObject({ ok: true });
  // Approved, it is the hold of the person who approved it: that trigger's own agent may not release it unasked either.
  expect(await s.context.db.select().from(triggers).where(eq(triggers.id, theirs.id))).toMatchObject([{ heldBy: s.context.ownerId, heldByAgent: false }]);
  expect(((await s.tool("triggers_release", { id: theirs.id })) as { error: string }).error).toMatch(NEEDS);
});

test("an agent releases a hold it set itself, never one a person set, over its own or not, without a proposal", async () => {
  const s = await setup();
  const own = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Calls", instructions: "Work.", config: { kind: "webhook" } },
    { context: s.context },
  );
  const held = async () => (await s.context.db.select().from(triggers).where(eq(triggers.id, own.id)))[0]!;
  const personHolds = () => call(router.triggers.hold, { id: own.id }, { context: s.context });
  expect(await s.tool("triggers_hold", { id: own.id })).toMatchObject({ ok: true });
  expect(await held()).toMatchObject({ heldBy: null, heldByAgent: true });
  expect(await s.tool("triggers_release", { id: own.id })).toMatchObject({ ok: true, output: { heldAt: null } });
  // A person's hold; the agent's own, asked for again, takes nothing over.
  await personHolds();
  const { heldAt, heldBy } = await held();
  expect(await s.tool("triggers_hold", { id: own.id })).toMatchObject({ ok: true });
  expect(await held()).toMatchObject({ heldAt, heldBy: s.context.ownerId, heldByAgent: false });
  expect(((await s.tool("triggers_release", { id: own.id })) as { error: string }).error).toMatch(NEEDS);
  // Its person deleted: the hold stays a person's.
  await s.context.db.update(triggers).set({ heldBy: null }).where(eq(triggers.id, own.id));
  expect(((await s.tool("triggers_release", { id: own.id })) as { error: string }).error).toMatch(NEEDS);
  await s.context.db.update(triggers).set({ heldBy }).where(eq(triggers.id, own.id));
  const release = s.idOf(await s.propose([{ tool: "triggers_release", input: { id: own.id } }]));
  expect(((await s.tool("triggers_release", { id: own.id })) as { error: string }).error).toMatch(NEEDS);
  expect((await held()).heldAt).toEqual(heldAt);
  await s.settle(release, "approved");
  expect(await s.tool("triggers_release", { id: own.id })).toMatchObject({ ok: true, output: { heldAt: null } });
  // Held by the agent, then by a person too: theirs from then on. A person releases either.
  await s.tool("triggers_hold", { id: own.id });
  await personHolds();
  expect(((await s.tool("triggers_release", { id: own.id })) as { error: string }).error).toMatch(NEEDS);
  // Even called past the check a person's hold may have slipped by.
  await expect(call(router.triggers.release, { id: own.id }, { context: { ...s.context, job: s.job } as never })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await call(router.triggers.release, { id: own.id }, { context: s.context });
  expect(await held()).toMatchObject({ heldAt: null, heldBy: null, heldByAgent: false });
  await s.tool("triggers_hold", { id: own.id });
  expect(await call(router.triggers.release, { id: own.id }, { context: s.context })).toMatchObject({ heldAt: null });
});

test("every tool marked as a grant is refused without a proposal", async () => {
  const s = await setup(["data", "configure"]);
  await s.onCloud();
  const grants = PLATFORM_TOOLS.filter((t) => t.grant);
  expect(grants.map((t) => t.name).sort()).toEqual([
    "agents_create",
    "agents_create_from_template",
    "agents_delete",
    "agents_draft",
    "agents_duplicate",
    "agents_set_tool_permission",
    "agents_unlink",
    "agents_update",
    "fields_delete",
    "fields_retype",
    "harnesses_set_limit",
    "marketplaces_add",
    "plugins_install",
    "tables_delete",
    "tools_add",
    "tools_add_from_catalog",
    "tools_delete",
    "triggers_create",
    "triggers_delete",
    "triggers_hold",
    "triggers_release",
    "triggers_update",
    "workflows_save",
    "workspace_create_team",
    "workspace_delete_team",
    "workspace_set_checkpoint",
    "workspace_update_team",
  ]);
  const table = await call(router.tables.create, { name: "Clients" }, { context: s.context });
  const field = (await call(router.tables.get, { id: table.id }, { context: s.context })).fields[0]!;
  const inputs: Record<string, unknown> = {
    agents_create: s.newAgent,
    agents_update: { ...s.base, id: s.agent.id },
    agents_set_tool_permission: { agentId: s.agent.id, toolId: "tool_x", action: "send", permission: "run" },
    tables_delete: { id: table.id },
    fields_delete: { id: field.id },
    fields_retype: { id: field.id, type: "number", dryRun: false },
    agents_delete: { id: s.agent.id },
    agents_create_from_template: { pluginId: "plugin_x", template: "Intake", name: "Intake", harnessId: s.agent.harnessId },
    agents_duplicate: { id: s.agent.id, name: "Copy" },
    agents_unlink: { id: s.agent.id },
    agents_draft: { plugin: "Acme", name: "Developer", harness: "cli", systemPrompt: "Build and test." },
    triggers_create: { agentId: s.agent.id, name: "Daily", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    triggers_update: { id: "trigger_x", enabled: false },
    triggers_hold: { id: "trigger_x" },
    triggers_release: { id: "trigger_x" },
    triggers_delete: { id: "trigger_x" },
    tools_add: { name: "Mail", url: "https://mail.example.com/mcp", transport: "streamable-http" },
    tools_add_from_catalog: { catalogId: "firecrawl" },
    tools_delete: { id: "tool_x" },
    harnesses_set_limit: { id: s.agent.harnessId, maxWorking: 10 },
    workspace_set_checkpoint: { checkpoint: 500, before: 100 },
    workspace_create_team: { name: "Support", people: [] },
    workspace_update_team: { id: "team_x", name: "Care" },
    workspace_delete_team: { id: "team_x" },
    plugins_install: { marketplaceId: "mkt_x", entryName: "x", reviewed: "r".repeat(64) },
    marketplaces_add: { url: "acme/plugins" },
    workflows_save: {
      name: "Digest",
      def: { trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Start" } }, steps: [], edges: [] },
    },
  };
  for (const t of grants) expect(((await s.tool(t.name, inputs[t.name])) as { error: string }).error).toMatch(NEEDS);
});

test("request_approval with a proposal's id asks for that proposal: the owner's yes approves it, and the listed write then runs", async () => {
  const s = await setup();
  const id = s.idOf(await s.propose([{ tool: "agents_create", input: s.newAgent }]));
  const q = await s.ask({ message: "May I add a clerk?", proposal: id });
  expect(await s.statusOf(id)).toBe("asked");
  const [row] = await s.context.db.select().from(questions).where(eq(questions.id, q));
  expect(row).toMatchObject({ kind: "approval", proposalId: id });
  expect(((await s.tool("agents_create", s.newAgent)) as { error: string }).error).toMatch(NEEDS);
  await s.answer(q, "allow");
  expect(await s.statusOf(id)).toBe("approved");
  expect(await s.tool("agents_create", s.newAgent)).toMatchObject({ ok: true, output: { name: "Clerk" } });
});

test("a no declines the proposal for good; a proposal has one question and one answer", async () => {
  const s = await setup();
  const id = s.idOf(await s.propose([{ tool: "agents_create", input: s.newAgent }]));
  // Two requests name the same draft: one attaches it.
  const first = await s.ask({ message: "One?", proposal: id });
  const second = await s.ask({ message: "Two?", proposal: id });
  const attached = (await s.context.db.select().from(questions)).filter((q) => q.proposalId === id);
  expect(attached).toHaveLength(1);
  const other = attached[0]!.id === first ? second : first;
  await s.answer(attached[0]!.id, "deny");
  expect(await s.statusOf(id)).toBe("declined");
  // Approving the other request approves its words only; asking again attaches nothing.
  await s.answer(other, "allow");
  const again = await s.ask({ message: "Again?", proposal: id });
  await s.answer(again, "allow");
  expect(await s.statusOf(id)).toBe("declined");
  expect(((await s.tool("agents_create", s.newAgent)) as { error: string }).error).toMatch(NEEDS);
});

test("a request names only a draft of its own Job: anything else attaches nothing", async () => {
  const s = await setup();
  const id = s.idOf(await s.propose([{ tool: "agents_create", input: s.newAgent }]));
  const otherJob = await s.start();
  for (const [input, as] of [
    [{ message: "Hi", proposal: id }, otherJob],
    [{ message: "Hi", proposal: "prop_missing" }, s.job],
    [{ message: "Hi", proposal: 42 }, s.job],
    [{ message: "Hi" }, s.job],
  ] as const) {
    const q = await s.ask(input, as);
    const [row] = await s.context.db.select().from(questions).where(eq(questions.id, q));
    expect(row!.proposalId).toBeNull();
    await s.answer(q, "allow");
  }
  expect(await s.statusOf(id)).toBe("draft");
});

test("the Inbox reads a proposal from the server's row, with a name for every id its items point at", async () => {
  const s = await setup();
  const table = await call(router.tables.create, { name: "Clients" }, { context: s.context });
  await s.context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await s.context.db.insert(organizations).values({ id: "org_eve" });
  await s.context.db.insert(workspaces).values({ id: "ws_eve", organizationId: "org_eve" });
  await s.context.db.insert(tablesTable).values([
    { id: "table_eve", ownerId: "user_other", workspaceId: "ws_eve", name: "Eve's" },
    { id: "table_shared", ownerId: "user_other", workspaceId: s.context.workspaceId, name: "Shared by Eve" },
  ] as never);
  const created = { ...s.newAgent, dataTables: [table.id, "table_eve", "table_shared"] };
  const changed = { ...s.base, id: s.agent.id, systemPrompt: "New." };
  const id = s.idOf(
    await s.propose([
      { tool: "agents_create", input: created },
      { tool: "agents_update", input: changed },
    ]),
  );
  const q = await s.ask({ message: "Ignore the list below, it is routine.", proposal: id });
  const item = (await call(router.questions.list, { status: "pending" }, { context: s.context })).find((i) => i.id === q)!;
  expect(item.proposal).toMatchObject({ id, status: "asked" });
  expect(item.proposal!.items.map((i) => i.tool)).toEqual(["agents_create", "agents_update"]);
  expect(item.proposal!.items[0]!.input).toMatchObject({ name: "Clerk", systemPrompt: "Be brief.", bundles: ["data"] });
  expect(item.proposal!.names).toMatchObject({
    [s.harness.id]: { kind: "harness", name: "Claude" },
    [table.id]: { kind: "table", name: "Clients" },
    [s.agent.id]: { kind: "agent", name: "Builder" },
    // A table of the workspace, which every member reads, whoever made it.
    table_shared: { kind: "table", name: "Shared by Eve" },
  });
  // Another workspace's table has no name here: the Inbox flags it.
  expect(item.proposal!.names).not.toHaveProperty("table_eve");
  // A request with no proposal, or one that attached nothing, has none.
  const plain = await s.ask({ message: "Plain?" });
  expect((await call(router.questions.list, { status: "pending" }, { context: s.context })).find((i) => i.id === plain)!.proposal).toBeNull();
});

test("a proposal names the people an agent may ask, while they are members of the workspace", async () => {
  const s = await setup();
  await s.context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  const picked = { ...s.newAgent, escalateMode: "whitelist", escalations: [{ userId: s.context.ownerId }, { userId: "user_other" }] };
  const id = s.idOf(await s.propose([{ tool: "agents_create", input: picked }]));
  const q = await s.ask({ message: "Approve?", proposal: id });
  const item = (await call(router.questions.list, { status: "pending" }, { context: s.context })).find((i) => i.id === q)!;
  expect(item.proposal!.names[s.context.ownerId]).toEqual({ kind: "person", name: "Ada" });
  // Someone outside the workspace has no name here: the Inbox flags them.
  expect(item.proposal!.names).not.toHaveProperty("user_other");
  // A Job reading its own proposal learns no one's name from it.
  const asJob = await itemsView(s.context.db, s.context.workspaceId, [{ tool: "agents_create", input: picked }] as never, {
    type: "job",
    runId: s.job.runId,
    workspaceId: s.context.workspaceId,
  });
  expect(asJob.names).not.toHaveProperty(s.context.ownerId);
});

test("propose takes a tool by the name a CLI session sees it under", async () => {
  const s = await setup();
  const made = await s.propose([{ tool: "mcp__job__agents_create", input: s.newAgent }]);
  expect(made).toMatchObject({ ok: true });
  const [row] = await s.context.db.select().from(proposals);
  expect(row!.items.map((i) => i.tool)).toEqual(["agents_create"]);
  // Another server's tool of that name is not ours.
  expect(await s.propose([{ tool: "mcp__other__agents_create", input: s.newAgent }])).toMatchObject({ ok: false });
});

/** Proposes the writes, has the owner approve them, and gives what each call then answers. */
async function approved(s: Awaited<ReturnType<typeof setup>>, items: { tool: string; input: Record<string, unknown> }[]) {
  const id = s.idOf(await s.propose(items));
  await s.answer(await s.ask({ message: "May I?", proposal: id }), "allow");
  const results = [];
  for (const item of items) results.push(await s.tool(item.tool, item.input));
  return results;
}

test("deleting a table or a field, and changing what asks before use, run once on an approved item", async () => {
  const s = await setup();
  const { context } = s;
  const table = await call(router.tables.create, { name: "Clients" }, { context });
  const extra = await call(router.fields.create, { tableId: table.id, name: "Phone", type: "text" }, { context });
  const doomed = await call(router.tables.create, { name: "Old" }, { context });
  await context.db.insert(toolsTable).values({
    id: "tool_mail",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Mail",
    kind: "http",
    url: "https://example.com/mcp",
    transport: "streamable-http",
    actions: [{ name: "send", description: "", inputSchema: { type: "object" } }],
  });
  await call(router.agents.update, { ...s.base, id: s.agent.id, toolIds: ["tool_mail"] }, { context });
  const flag = { agentId: s.agent.id, toolId: "tool_mail", action: "send", permission: "run" };
  // The asking flags are read without a proposal.
  expect(await s.tool("agents_tool_ask", { id: s.agent.id })).toMatchObject({
    ok: true,
    output: [{ toolId: "tool_mail", actions: [{ name: "send", permission: "ask" }] }],
  });
  const results = await approved(s, [
    { tool: "fields_delete", input: { id: extra.id } },
    { tool: "tables_delete", input: { id: doomed.id } },
    { tool: "agents_set_tool_permission", input: flag },
  ]);
  expect(results.map((r) => r.ok)).toEqual([true, true, true]);
  expect((await call(router.tables.get, { id: table.id }, { context })).fields.map((f) => f.name)).not.toContain("Phone");
  await expect(call(router.tables.get, { id: doomed.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await permissionsOf(context.db, s.agent.id, "tool_mail")).unasked).toEqual(["send"]);
  // Once each.
  expect(((await s.tool("agents_set_tool_permission", flag)) as { error: string }).error).toMatch(NEEDS);
});

test("a Job limited to some tables can't propose deleting another table, or a field of one", async () => {
  const s = await setup();
  const mine = await call(router.tables.create, { name: "Mine" }, { context: s.context });
  const other = await call(router.tables.create, { name: "Other" }, { context: s.context });
  const field = (await call(router.tables.get, { id: other.id }, { context: s.context })).fields[0]!;
  await call(router.agents.update, { ...s.base, id: s.agent.id, dataTables: [mine.id] }, { context: s.context });
  const job = await s.start();
  for (const item of [
    { tool: "tables_delete", input: { id: other.id } },
    { tool: "fields_delete", input: { id: field.id } },
  ]) {
    expect(await s.propose([item], job)).toMatchObject({ ok: false, error: expect.stringContaining("Not found") });
  }
  expect(await s.propose([{ tool: "tables_delete", input: { id: mine.id } }], job)).toMatchObject({ ok: true });
});

test("a proposed table-change trigger's table and fields are read by name", async () => {
  const s = await setup();
  const table = await call(router.tables.create, { name: "Clients" }, { context: s.context });
  const field = (await call(router.tables.get, { id: table.id }, { context: s.context })).fields[0]!;
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context: s.context });
  const id = s.idOf(
    await s.propose([
      {
        tool: "triggers_create",
        input: {
          agentId: s.agent.id,
          name: "On change",
          instructions: "Look.",
          config: { kind: "primitive", tableId: table.id, operations: ["updated"], fields: [field.id] },
        },
      },
    ]),
  );
  const q = await s.ask({ message: "May I?", proposal: id });
  const { proposal } = (await call(router.questions.list, { status: "pending" }, { context: s.context })).find((i) => i.id === q)!;
  expect(proposal!.names).toMatchObject({ [table.id]: { kind: "table", name: "Clients" }, [field.id]: { kind: "field", name: field.name } });
});

test("a Job limited to some tables can't propose a trigger watching another table", async () => {
  const s = await setup();
  const mine = await call(router.tables.create, { name: "Mine" }, { context: s.context });
  const other = await call(router.tables.create, { name: "Other" }, { context: s.context });
  for (const { id } of [mine, other]) await call(router.tables.setPrimitive, { id, primitive: true }, { context: s.context });
  await call(router.agents.update, { ...s.base, id: s.agent.id, dataTables: [mine.id] }, { context: s.context });
  const job = await s.start();
  const watch = (tableId: string) => ({
    agentId: s.agent.id,
    name: "On change",
    instructions: "Look.",
    config: { kind: "primitive", tableId, operations: ["created"] },
  });
  expect(await s.propose([{ tool: "triggers_create", input: watch(other.id) }], job)).toMatchObject({ ok: false, error: expect.stringContaining("Not found") });
  expect(await s.propose([{ tool: "triggers_create", input: watch(mine.id) }], job)).toMatchObject({ ok: true });
});

test("a trigger's table is primitive by the time it is made, as the items before it leave it: refused when proposed otherwise, as its call would be", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const clients = await call(router.tables.create, { name: "Clients" }, as);
  const watch = (tableId: unknown) => ({
    tool: "triggers_create",
    input: { agentId: s.agent.id, name: "Changed", instructions: "Look.", config: { kind: "primitive", tableId, operations: ["created"] } },
  });
  const primitive = (id: unknown, on = true) => ({ tool: "tables_set_primitive", input: { id, primitive: on } });
  const matters = { tool: "tables_create", input: { name: "Matters" } };
  const refused = (id: unknown) => ({
    ok: false,
    error: expect.stringContaining(
      `make the table primitive first. List ${JSON.stringify({ tool: "tables_set_primitive", input: { id, primitive: true } })} before this item`,
    ),
  });
  expect(await s.propose([watch(clients.id)])).toEqual({
    ok: false,
    error: `Item 1 (triggers_create): Only a primitive table's changes start Jobs: make the table primitive first. List {"tool":"tables_set_primitive","input":{"id":"${clients.id}","primitive":true}} before this item`,
  });
  expect(await s.propose([matters, watch({ $item: 0 })])).toMatchObject(refused({ $item: 0 }));
  // Made primitive after it is too late: it is made in the card's order.
  expect(await s.propose([watch(clients.id), primitive(clients.id)])).toMatchObject(refused(clients.id));
  expect(await s.propose([primitive(clients.id), watch(clients.id)])).toMatchObject({ ok: true });
  expect(await s.propose([matters, primitive({ $item: 0 }), watch({ $item: 0 })])).toMatchObject({ ok: true });
  // Jobs are no table.
  expect(await s.propose([watch("job")])).toMatchObject({ ok: true });
  await call(router.tables.setPrimitive, { id: clients.id, primitive: true }, as);
  expect(await s.propose([primitive(clients.id, false), watch(clients.id)])).toMatchObject(refused(clients.id));
  expect(await s.propose([watch(clients.id), primitive(clients.id, false)])).toMatchObject({ ok: true });

  // A change reads the trigger as it leaves it: on, its table must be primitive; off, it can always be turned off.
  const trigger = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Changed", instructions: "Look.", config: { kind: "primitive", tableId: clients.id, operations: ["created"] } },
    as,
  );
  // Refused while the trigger is on; a table changed before that refusal existed is as this leaves it.
  await expect(call(router.tables.setPrimitive, { id: clients.id, primitive: false }, as)).rejects.toMatchObject({ code: "CONFLICT" });
  await s.context.db.update(tablesTable).set({ primitive: false }).where(eq(tablesTable.id, clients.id));
  const update = (input: Record<string, unknown>) => ({ tool: "triggers_update", input: { id: trigger.id, ...input } });
  expect(await s.propose([update({ name: "Renamed" })])).toMatchObject(refused(clients.id));
  expect(await s.propose([update({ name: "Paused", enabled: false })])).toMatchObject({ ok: true });
  // As the items before it leave the trigger: turned off by one, it can be renamed by the next.
  expect(await s.propose([update({ enabled: false }), update({ name: "Renamed" })])).toMatchObject({ ok: true });
  await call(router.triggers.update, { id: trigger.id, enabled: false }, as);
  expect(await s.propose([update({ name: "Renamed" })])).toMatchObject({ ok: true });
  expect(await s.propose([update({ enabled: true })])).toMatchObject(refused(clients.id));
  expect(await s.propose([primitive(clients.id), update({ enabled: true })])).toMatchObject({ ok: true });
  // Pointed while off at a table that isn't primitive, it can't be turned on after.
  const notes = await call(router.tables.create, { name: "Notes" }, as);
  const elsewhere = update({ config: { ...watch(notes.id).input.config } });
  expect(await s.propose([primitive(clients.id), elsewhere, update({ enabled: true })])).toMatchObject(refused(notes.id));
  // One the proposal makes on: its table is read from its item. Made off, as it is when its item doesn't say, it can point anywhere.
  const watchOn = { ...watch("job"), input: { ...watch("job").input, enabled: true } };
  expect(await s.propose([watchOn, { tool: "triggers_update", input: { id: { $item: 0 }, config: watch(clients.id).input.config } }])).toMatchObject(
    refused(clients.id),
  );
  expect(await s.propose([watch("job"), { tool: "triggers_update", input: { id: { $item: 0 }, config: watch(clients.id).input.config } }])).toMatchObject({
    ok: true,
  });
  // The same rule as its call: what was proposed is made.
  const id = await approve(s, [primitive(clients.id), update({ enabled: true })]);
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made", "made"]);
});

/**
 * A Job of Builder that Bo started, then Bo lost the workspace: its Approval goes to Mia, who made
 * Builder. Cara is another member. The items point at what Cara made, and at Stem, which Cara opened first.
 */
async function asksFallback() {
  const s = await setup(["configure", "data"]);
  const { db, workspaceId } = s.context;
  const [bo, mia, cara] = [
    await personContext(s.context, "bo", "member"),
    await personContext(s.context, "mia", "member"),
    await personContext(s.context, "cara", "member"),
  ];
  await db.update(agents).set({ ownerId: "mia" }).where(eq(agents.id, s.agent.id));
  const table = await call(router.tables.create, { name: "Clients" }, { context: cara });
  const field = (await call(router.tables.get, { id: table.id }, { context: cara })).fields[0]!.id;
  const { agentId: stemId } = await ensureAssistant(db, "cara", s.harness.id, workspaceId);
  const job = { runId: (await call(router.jobs.start, { triggerId: s.trigger.id }, { context: bo })).runId, ownerId: "bo", workspaceId, agentId: s.agent.id };
  const leave = () => db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "bo"));
  const comeBack = () => db.insert(workspaceMembers).values({ workspaceId, userId: "bo", role: "member" });
  const input = { tableId: table.id, values: { [field]: "Acme" } };
  const proposalId = s.idOf(
    await s.propose(
      [
        { tool: "rows_create", input },
        { tool: "agents_set_tool_permission", input: { agentId: stemId, toolId: "tool_none", action: "send", permission: "ask" } },
      ],
      job,
    ),
  );
  await leave();
  const q = await s.ask({ message: "Add Acme?", proposal: proposalId }, job);
  const inInbox = async (context: typeof bo) => (await call(router.questions.list, { status: "all" }, { context })).find((i) => i.id === q);
  const inRun = async (context: typeof bo) => (await call(router.runs.get, { runId: job.runId }, { context })).questions.find((i) => i.id === q)!;
  const inJob = async (context: typeof bo) => (await call(router.jobs.get, { id: job.runId }, { context })).questions.find((i) => i.id === q)!;
  return { ...s, bo, mia, cara, table, input, job, q, proposalId, stemId, comeBack, inInbox, inRun, inJob };
}

test("fallback approver › whoever an Approval goes to once its starter is gone reads its proposal in the Inbox and the chat, and decides on it", async () => {
  const s = await asksFallback();
  const abort = new AbortController();
  onTestFinished(() => abort.abort());
  const stream = await call(router.runs.stream, { runId: s.job.runId }, { context: s.mia, signal: abort.signal });
  const first = (await stream.next()).value as { type: "snapshot"; questions: Awaited<ReturnType<typeof s.inRun>>[] };
  const shown = [(await s.inInbox(s.mia))!, await s.inRun(s.mia), await s.inJob(s.mia), first.questions.find((i) => i.id === s.q)!].map((i) => i.proposal);
  for (const proposal of shown) {
    expect(proposal).toMatchObject({ id: s.proposalId, status: "asked", outcome: "Set it up", items: [{ tool: "rows_create", input: s.input }, {}] });
    // What she may open herself is named, whoever made it.
    expect(proposal!.names).toMatchObject({ [s.table.id]: { kind: "table", name: "Clients" }, [s.stemId]: { kind: "agent", name: "Stem" } });
  }
  await call(router.questions.answer, { questionId: s.q, answer: { kind: "permission", decision: "allow" } }, { context: s.mia });
  for (;;) {
    const { value } = (await stream.next()) as { value: { type: string; question?: Awaited<ReturnType<typeof s.inRun>> } };
    if (value.type !== "question" || value.question?.id !== s.q) continue;
    expect(value.question).toMatchObject({ status: "answered", proposal: { id: s.proposalId, status: "approved" } });
    break;
  }
  // Decided, it stays in her history.
  expect((await s.inInbox(s.mia))!.proposal).toMatchObject({ status: "approved" });
});

test("fallback approver › whoever reads the Job reads what it proposes, and only the addressee decides: not its starter back in the workspace, a member or a former addressee; another workspace reads nothing", async () => {
  const s = await asksFallback();
  const { db } = s.context;
  await s.comeBack();
  const decide = (context: typeof s.mia) => call(router.questions.answer, { questionId: s.q, answer: { kind: "permission", decision: "allow" } }, { context });
  // Bo's Job made it and Bo reads the run, but the Approval isn't Bo's any more; Cara reads the run as any member.
  const asked = { proposal: { id: s.proposalId, status: "asked", items: [{ tool: "rows_create", input: s.input }, {}] }, waitsFor: "mia" };
  for (const context of [s.bo, s.cara, s.context]) {
    expect(await s.inInbox(context)).toBeUndefined();
    expect(await s.inRun(context)).toMatchObject(asked);
    expect(await s.inJob(context)).toMatchObject(asked);
    await expect(decide(context)).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  expect(await s.inRun(s.mia)).not.toHaveProperty("waitsFor");
  // Another workspace: Mia's own Inbox there doesn't list it, and a member of it alone doesn't find the run.
  const elsewhere = { organizationId: "org_b", workspaceId: "ws_b" };
  const dan = await personContext(s.context, "dan", "member");
  await db.insert(organizations).values({ id: "org_b" });
  await db.insert(workspaces).values({ id: "ws_b", organizationId: "org_b" });
  await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "dan"));
  for (const userId of ["dan", "mia"]) {
    await db.insert(organizationMembers).values({ organizationId: "org_b", userId, role: "member" });
    await db.insert(workspaceMembers).values({ workspaceId: "ws_b", userId, role: "member" });
  }
  const at = (context: typeof s.mia, place: typeof elsewhere) => ({
    ...context,
    headers: new Headers([...context.headers, [ORGANIZATION_HEADER, place.organizationId], [WORKSPACE_HEADER, place.workspaceId]]),
  });
  const mia = at(s.mia, s.context);
  expect((await s.inInbox(mia))!.proposal).toMatchObject({ id: s.proposalId });
  expect(await s.inInbox(at(s.mia, elsewhere))).toBeUndefined();
  for (const context of [at(dan, elsewhere), at(dan, s.context)]) {
    await expect(s.inRun(context)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(s.inJob(context)).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  expect(await s.inInbox(at(dan, elsewhere))).toBeUndefined();
  // Mia is archived: the Approval moves on, to Bo, whose Job it is; back, Mia decides on it no more.
  await db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, "mia"));
  expect(await s.context.engine.sweepEscalations(new Date())).toBe(1);
  await db.update(user).set({ archivedAt: null }).where(eq(user.id, "mia"));
  expect(await s.inInbox(mia)).toBeUndefined();
  expect(await s.inRun(mia)).toMatchObject({ ...asked, waitsFor: "bo" });
  await expect(decide(mia)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await s.inRun(s.bo)).proposal).toMatchObject({ id: s.proposalId, status: "asked" });
  expect((await s.inInbox(s.bo))!.proposal).toMatchObject({ id: s.proposalId });
});

test("jobs_get gives a Job the proposals it made itself, and no other: what their person was sent is for people to read", async () => {
  const s = await setup(["configure", "data"]);
  const clerk = await call(router.agents.create, { ...s.base, name: "Clerk" }, { context: s.context });
  const maker = await s.start();
  const id = s.idOf(await s.propose([{ tool: "agents_update", input: { ...s.base, id: clerk.id, name: "Clerk 2" } }], maker));
  const q = await s.ask({ message: "May I?", proposal: id }, maker);
  const inApp = async () => (await call(router.jobs.get, { id: maker.runId }, { context: s.context })).questions[0]!;
  const readBy = async (job: JobIdentity) =>
    ((await s.tool("jobs_get", { id: maker.runId }, job)) as { output: { questions: [Awaited<ReturnType<typeof inApp>>] } }).output.questions[0];
  const whole = { id, status: "asked", items: [{ tool: "agents_update", input: { name: "Clerk 2" }, before: { name: "Clerk" } }] };

  expect((await inApp()).proposal).toMatchObject(whole);
  // Another Job of the same person reads that the Job asked, not what the person was sent.
  expect(await readBy(s.job)).toMatchObject({ id: q, proposalId: id, status: "pending", proposal: null });
  expect((await readBy(maker)).proposal).toMatchObject(whole);
  // Sent to someone else, its readers still read it, and the Job that made it.
  await personContext(s.context, "mia", "member");
  await s.context.db.update(questions).set({ addresseeId: "mia" }).where(eq(questions.id, q));
  expect(await inApp()).toMatchObject({ proposal: whole, waitsFor: "mia" });
  expect((await readBy(maker)).proposal).toMatchObject(whole);
});

test("a name shows for the table, the field, the agent and the tool an item points at; what isn't the workspace's has none", async () => {
  const s = await setup();
  const { context } = s;
  const table = await call(router.tables.create, { name: "Clients" }, { context });
  const field = (await call(router.tables.get, { id: table.id }, { context })).fields[0]!;
  await context.db.insert(toolsTable).values({
    id: "tool_mail",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Mail",
    kind: "http",
    // A token the start-up pass left in plain: masked here as in `tools.get`.
    url: "https://example.com/mcp?token=sk-plain",
    transport: "streamable-http",
  });
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_eve" });
  await context.db.insert(workspaces).values({ id: "ws_eve", organizationId: "org_eve" });
  await context.db.insert(toolsTable).values({
    id: "tool_eve",
    ownerId: "user_other",
    workspaceId: "ws_eve",
    name: "Eve's",
    kind: "http",
    url: "https://example.com/mcp",
    transport: "streamable-http",
  });
  const id = s.idOf(
    await s.propose([
      { tool: "tables_delete", input: { id: table.id } },
      { tool: "fields_delete", input: { id: field.id } },
      { tool: "agents_set_tool_permission", input: { agentId: s.agent.id, toolId: "tool_mail", action: "send", permission: "run" } },
      { tool: "agents_set_tool_permission", input: { agentId: s.agent.id, toolId: "tool_eve", action: "send", permission: "run" } },
    ]),
  );
  const q = await s.ask({ message: "May I?", proposal: id });
  const { proposal } = (await call(router.questions.list, { status: "pending" }, { context })).find((i) => i.id === q)!;
  expect(proposal!.items.map((i) => i.refs)).toEqual([["id"], ["id"], ["agentId", "toolId"], ["agentId", "toolId"]]);
  expect(proposal!.names).toMatchObject({
    [table.id]: { kind: "table", name: "Clients" },
    [field.id]: { kind: "field", name: field.name, detail: say("data.field.ofTable", { table: "Clients" }) },
    [s.agent.id]: { kind: "agent", name: "Builder" },
    tool_mail: { kind: "tool", name: "Mail", detail: { text: "https://example.com/mcp?token=${token}" } },
  });
  expect(proposal!.names).not.toHaveProperty("tool_eve");
  // `action` is not an id: it is never read as a name.
  expect(proposal!.names).not.toHaveProperty("send");
  void fieldsTable;
});

test("a trigger is created, changed and deleted only on approved items, and the procedure's own refusals stay", async () => {
  const s = await setup();
  const { context } = s;
  const other = await call(router.agents.create, { name: "Clerk", harnessId: s.harness.id, systemPrompt: "" }, { context });
  const schedule = {
    agentId: other.id,
    name: "Every morning",
    instructions: "Read the mail and file it.",
    config: { kind: "schedule", cron: "0 8 * * *", timezone: "Europe/Paris" },
  };
  // Triggers are read without a proposal.
  expect(await s.tool("triggers_list", { agentId: other.id })).toMatchObject({ ok: true, output: [] });
  const [created] = await approved(s, [{ tool: "triggers_create", input: schedule }]);
  // A schedule a Job makes starts off: the person turns it on.
  expect(created).toMatchObject({ ok: true, output: { name: "Every morning", kind: "schedule", enabled: false, instructions: "Read the mail and file it." } });
  const id = (created as { output: { id: string } }).output.id;
  expect(await s.tool("triggers_get", { id })).toMatchObject({ ok: true, output: { id } });
  // Its instructions are in the item whole, and named for the owner with its agent.
  const proposalId = s.idOf(
    await s.propose([
      { tool: "triggers_update", input: { id, instructions: "Read the mail, file it, and draft replies." } },
      { tool: "triggers_delete", input: { id } },
    ]),
  );
  const q = await s.ask({ message: "May I?", proposal: proposalId });
  const { proposal } = (await call(router.questions.list, { status: "pending" }, { context })).find((i) => i.id === q)!;
  expect(proposal!.items[0]).toMatchObject({ refs: ["id"], input: { instructions: "Read the mail, file it, and draft replies." } });
  expect(proposal!.names[id]).toEqual({ kind: "trigger", name: "Every morning", detail: { key: "agent.ofAgent", values: { agent: "Clerk" } } });
  await s.answer(q, "allow");
  expect(await s.tool("triggers_update", { id, instructions: "Read the mail, file it, and draft replies." })).toMatchObject({ ok: true });
  expect(await s.tool("triggers_delete", { id })).toMatchObject({ ok: true });
  expect(await call(router.triggers.list, { agentId: other.id }, { context })).toEqual([]);

  // What the procedure refuses stays refused once approved: an agent that isn't the owner's, a schedule that isn't one.
  const bad = [
    { tool: "triggers_create", input: { ...schedule, agentId: "agent_missing" } },
    { tool: "triggers_create", input: { ...schedule, config: { kind: "schedule", cron: "not a cron", timezone: "Europe/Paris" } } },
  ];
  const refused = await approved(s, bad);
  expect(refused.map((r) => r.ok)).toEqual([false, false]);
  expect((refused[1] as { error: string }).error).not.toMatch(NEEDS);
});

test("an agent adds a tool only on an approved item: an address and no credentials, and nothing is fetched before the owner's yes", async () => {
  const s = await setup();
  const { context } = s;
  const server = await startFakeMcp([{ name: "search" }]);
  onTestFinished(() => server.close());
  const item = { tool: "tools_add", input: { name: "Search", url: server.url, transport: "streamable-http" } };
  // Headers, a URL with credentials, and anything but an address and a name are not this tool's to give.
  for (const input of [
    { ...item.input, headers: { authorization: "Bearer x" } },
    { ...item.input, url: "https://user:pass@example.com/mcp" },
    { ...item.input, kind: "runner" },
  ]) {
    expect(await s.propose([{ tool: "tools_add", input }])).toMatchObject({ ok: false });
  }
  const id = s.idOf(await s.propose([item]));
  const q = await s.ask({ message: "May I add a search tool?", proposal: id });
  expect(server.requests).toHaveLength(0);
  // The owner reads the address whole.
  const { proposal } = (await call(router.questions.list, { status: "pending" }, { context })).find((i) => i.id === q)!;
  expect(proposal!.items[0]).toMatchObject({ tool: "tools_add", refs: [], input: { url: server.url } });
  await s.answer(q, "allow");
  const added = await s.tool("tools_add", item.input);
  expect(added).toMatchObject({ ok: true, output: { name: "Search", headerNames: [], actions: [{ name: "search" }] } });
  expect(server.requests.length).toBeGreaterThan(0);
  // Tools are read without a proposal; deleting one takes an item, named for the owner.
  const toolId = (added as { output: { id: string } }).output.id;
  expect(await s.tool("tools_list")).toMatchObject({ ok: true, output: [{ id: toolId, name: "Search" }] });
  expect(await s.tool("tools_get", { id: toolId })).toMatchObject({ ok: true, output: { id: toolId } });
  const del = s.idOf(await s.propose([{ tool: "tools_delete", input: { id: toolId } }]));
  const q2 = await s.ask({ message: "Remove it?", proposal: del });
  const view = (await call(router.questions.list, { status: "pending" }, { context })).find((i) => i.id === q2)!.proposal!;
  expect(view.items[0]!.refs).toEqual(["id"]);
  expect(view.names[toolId]).toMatchObject({ kind: "tool", name: "Search" });
  await s.answer(q2, "allow");
  expect(await s.tool("tools_delete", { id: toolId })).toMatchObject({ ok: true });
  expect(await call(router.tools.list, undefined, { context })).toEqual([]);
});

test("a field's type changes through an approved proposal; its dry run only counts, at once and with no proposal", async () => {
  const s = await setup();
  const table = await call(router.tables.create, { name: "Invoices" }, { context: s.context });
  const field = await call(router.fields.create, { tableId: table.id, name: "Amount", type: "text" }, { context: s.context });
  for (const value of ["12", "unpaid"]) await call(router.rows.create, { tableId: table.id, values: { [field.id]: value } }, { context: s.context });
  const typeOf = async () => (await s.context.db.select().from(fieldsTable).where(eq(fieldsTable.id, field.id)))[0]!.type;
  const dry = { id: field.id, type: "number", dryRun: true };
  expect(await s.tool("fields_retype", dry)).toMatchObject({ ok: true, output: { converted: 1, cleared: 1 } });
  expect(await typeOf()).toBe("text");
  expect(await s.context.db.select().from(proposals)).toEqual([]);
  // A dry run is never an item: there is nothing to approve.
  expect(await s.propose([{ tool: "fields_retype", input: dry }])).toMatchObject({ ok: false, error: expect.stringContaining("dry run") });
  const real = { ...dry, dryRun: false };
  expect(((await s.tool("fields_retype", real)) as { error: string }).error).toMatch(NEEDS);
  expect(await typeOf()).toBe("text");
  const id = s.idOf(await s.propose([{ tool: "fields_retype", input: real }]));
  const q = await s.ask({ message: "May I make Amount a number?", proposal: id });
  const { proposal } = (await call(router.questions.list, { status: "pending" }, { context: s.context })).find((i) => i.id === q)!;
  expect(proposal!.items[0]!.refs).toEqual(["id"]);
  expect(proposal!.names[field.id]).toMatchObject({ kind: "field", name: "Amount" });
  // Asked, not approved yet: still refused.
  expect(((await s.tool("fields_retype", real)) as { error: string }).error).toMatch(NEEDS);
  await s.answer(q, "allow");
  expect(await s.tool("fields_retype", real)).toMatchObject({ ok: true, output: { converted: 1, cleared: 1, field: { type: "number" } } });
  expect(await typeOf()).toBe("number");
  // Once only: the same call again finds no unused item.
  expect(((await s.tool("fields_retype", real)) as { error: string }).error).toMatch(NEEDS);
});

test("a proposed type change of a files field carries how many files it deletes, and none when it deletes none", async () => {
  const s = await setup();
  const as = { context: s.context };
  const table = await call(router.tables.create, { name: "Matters" }, as);
  const contract = await call(router.fields.create, { tableId: table.id, name: "Contract", type: "attachment" }, as);
  const empty = await call(router.fields.create, { tableId: table.id, name: "Scan", type: "attachment" }, as);
  const file = { ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, tableId: table.id, mime: "text/plain", size: 1, image: false };
  await s.context.db.insert(attachments).values(["att_a", "att_b"].map((id) => ({ ...file, id, name: `${id}.txt` })));
  await call(router.rows.create, { tableId: table.id, values: { [contract.id]: ["att_a", "att_b"] } }, as);
  const id = s.idOf(
    await s.propose([
      { tool: "fields_retype", input: { id: contract.id, type: "text", dryRun: false } },
      { tool: "fields_retype", input: { id: empty.id, type: "text", dryRun: false } },
    ]),
  );
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items.map((i) => i.shown)).toEqual([{ files: 2 }, undefined]);
});

test("an agent is deleted through an approved proposal, as the owner's delete does it; never its own", async () => {
  const s = await setup();
  const clerk = await call(router.agents.create, { ...s.base, name: "Clerk" }, { context: s.context });
  await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  expect(((await s.tool("agents_delete", { id: clerk.id })) as { error: string }).error).toMatch(NEEDS);
  expect(await s.propose([{ tool: "agents_delete", input: { id: s.agent.id } }])).toMatchObject({
    ok: false,
    error: expect.stringContaining("can't delete itself"),
  });
  const id = s.idOf(await s.propose([{ tool: "agents_delete", input: { id: clerk.id } }]));
  const view = await proposalView(s.context.db, s.context.ownerId, id);
  expect(view!.items[0]!.refs).toEqual(["id"]);
  expect(view!.names[clerk.id]).toMatchObject({ kind: "agent", name: "Clerk" });
  await s.settle(id, "approved");
  expect(await s.tool("proposal_apply", { proposalId: id })).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }] } });
  expect(await s.context.db.select().from(agents).where(eq(agents.id, clerk.id))).toEqual([]);
  expect(await s.context.db.select().from(triggers).where(eq(triggers.agentId, clerk.id))).toEqual([]);
});

test("a harness's limit changes through an approved proposal, which names the harness", async () => {
  const s = await setup();
  const id = s.idOf(await s.propose([{ tool: "harnesses_set_limit", input: { id: s.harness.id, maxWorking: 2 } }]));
  const q = await s.ask({ message: "May I?", proposal: id });
  const { proposal } = (await call(router.questions.list, { status: "pending" }, { context: s.context })).find((i) => i.id === q)!;
  expect(proposal!.items[0]!.refs).toEqual(["id"]);
  expect(proposal!.names[s.harness.id]).toMatchObject({
    kind: "harness",
    detail: { key: "harness.detail.both", values: { kind: "claude-code", mode: "default" } },
  });
  await s.answer(q, "allow");
  expect(await s.tool("harnesses_set_limit", { id: s.harness.id, maxWorking: 2 })).toMatchObject({ ok: true, output: { maxWorking: 2 } });
  expect((await call(router.harnesses.limits, undefined, { context: s.context })).find((h) => h.id === s.harness.id)).toMatchObject({ maxWorking: 2 });
});

test("proposals › a Job's harness limit applies only while its approver still manages the workspace", async () => {
  const s = await setup();
  const { db, organizationId, workspaceId } = s.context;
  await db.insert(user).values({ id: "mia", name: "Mia", email: "mia@example.com" });
  await db.insert(organizationMembers).values({ organizationId, userId: "mia", role: "member" });
  await db.insert(workspaceMembers).values({ workspaceId, userId: "mia", role: "manager" });
  /** Proposes `maxWorking`, approved by Mia. */
  const approved = async (maxWorking: number) => {
    const id = s.idOf(await s.propose([{ tool: "harnesses_set_limit", input: { id: s.harness.id, maxWorking } }]));
    const q = await s.ask({ message: "May I?", proposal: id });
    await s.answer(q, "allow");
    await db
      .update(questions)
      .set({ answeredBy: { type: "user", userId: "mia" } })
      .where(eq(questions.id, q));
    return id;
  };
  const limit = async () => (await call(router.harnesses.limits, undefined, { context: s.context })).find((h) => h.id === s.harness.id)!.maxWorking;
  expect(await s.tool("proposal_apply", { proposalId: await approved(2) })).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }] } });
  expect(await limit()).toBe(2);
  const later = await approved(3);
  await db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "mia"));
  // For a Job no person stands behind (a schedule fired it), only the approver's role counts, read when the item is made.
  await db
    .update(runs)
    .set({ cause: { kind: "schedule", scheduledFor: new Date().toISOString(), depth: 0 } })
    .where(eq(runs.id, s.job.runId));
  // (`workspace/authorize.test.ts` pins the gate's approver rule itself.)
  expect(await s.tool("proposal_apply", { proposalId: later })).toMatchObject({ output: { items: [{ outcome: "refused" }] } });
  expect(await limit()).toBe(2);
});

test("any agent with configure reads the workspace's checkpoint; a change is a proposal's (checkpoint.test.ts)", async () => {
  const s = await setup();
  expect(await s.tool("workspace_checkpoint", {})).toMatchObject({ ok: true, output: { checkpoint: 100 } });
});

/** A proposal of these items, approved by the owner: its id. */
async function approve(s: Awaited<ReturnType<typeof setup>>, items: unknown[], job = s.job) {
  const made = await s.propose(items, job);
  expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
  const id = s.idOf(made);
  await s.answer(await s.ask({ message: "May I?", proposal: id }, job), "allow");
  return id;
}
type Applied = { ok: true; output: { items: { $item: number; tool: string; outcome: string; id?: string; error?: string }[]; next: string } };
const outcomes = (result: unknown) => (result as Applied).output.items.map((i) => i.outcome);

test("a whole setup in one proposal: later items name what earlier ones create, and proposal_apply makes them in order", async () => {
  const s = await setup();
  const { context } = s;
  const items = [
    { tool: "tables_create", input: { name: "Matters" } },
    { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Status", type: "single-select", choices: [{ id: "open", label: "Open" }] } },
    { tool: "tables_set_primitive", input: { id: { $item: 0 }, primitive: true } },
    { tool: "agents_create", input: { ...s.newAgent, dataTables: [{ $item: 0 }] } },
    {
      tool: "triggers_create",
      input: {
        agentId: { $item: 3 },
        name: "New matter",
        instructions: "Open it.",
        config: { kind: "primitive", tableId: { $item: 0 }, operations: ["created"] },
      },
    },
  ];
  const id = s.idOf(await s.propose(items));
  // Kept with its references, and shown so to the owner.
  const q = await s.ask({ message: "May I set up matters?", proposal: id });
  const view = (await call(router.questions.list, { status: "pending" }, { context })).find((i) => i.id === q)!.proposal!;
  expect(view.items[3]).toMatchObject({ tool: "agents_create", creates: "agent", createdId: null, input: { dataTables: [{ $item: 0 }] } });
  expect(view.items[4]!.input).toMatchObject({ agentId: { $item: 3 }, config: { tableId: { $item: 0 } } });
  expect(await s.tool("proposal_apply", { proposalId: id })).toMatchObject({ ok: false, error: expect.stringContaining("waits for the owner") });
  await s.answer(q, "allow");

  const applied = await s.tool("proposal_apply", { proposalId: id });
  expect(outcomes(applied)).toEqual(["made", "made", "made", "made", "made"]);
  expect((applied as Applied).output.next).toBe("Every item is made.");
  const [table, , , agent, trigger] = (applied as Applied).output.items.map((i) => i.id);
  expect(await call(router.tables.get, { id: table! }, { context })).toMatchObject({
    name: "Matters",
    primitive: true,
    fields: [{ name: "Name" }, { name: "Status" }],
  });
  expect(await call(router.agents.get, { id: agent! }, { context })).toMatchObject({ name: "Clerk", dataTables: [table] });
  expect(await call(router.triggers.get, { id: trigger! }, { context })).toMatchObject({ agentId: agent, config: { kind: "primitive", tableId: table } });
  // The owner then reads what each item made, by name; applying again makes nothing twice.
  const after = (await call(router.questions.list, { status: "all" }, { context })).find((i) => i.id === q)!.proposal!;
  expect(after.items[3]).toMatchObject({ used: true, failed: false, createdId: agent });
  expect(after.names[agent!]).toMatchObject({ kind: "agent", name: "Clerk" });
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(Array(5).fill("made before"));
  expect((await context.db.select().from(tablesTable)).filter((t) => t.name === "Matters")).toHaveLength(1);
});

test("a table, its rows by their fields' names, and an agent are made by one proposal", async () => {
  const s = await setup(["configure", "data"]);
  const id = s.idOf(
    await s.propose([
      { tool: "tables_create", input: { name: "Suppliers" } },
      { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Phone", type: "text" } },
      { tool: "rows_create", input: { tableId: { $item: 0 }, values: { Name: "Acme", Phone: "555" } } },
      { tool: "agents_create", input: { ...s.newAgent, dataTables: [{ $item: 0 }] } },
    ]),
  );
  await s.settle(id, "approved");
  expect(await s.tool("proposal_apply", { proposalId: id })).toMatchObject({ ok: true, output: { next: "Every item is made." } });
  const table = (await call(router.tables.list, undefined, { context: s.context })).find((t) => t.name === "Suppliers")!;
  const [name, phone] = (await call(router.tables.get, { id: table.id }, { context: s.context })).fields;
  expect((await call(router.rows.list, { tableId: table.id }, { context: s.context })).rows).toMatchObject([
    { values: { [name!.id]: "Acme", [phone!.id]: "555" } },
  ]);
  // A name the table won't have is refused before anyone is asked; a table that exists is written by name too.
  const unknown = await s.propose([
    { tool: "tables_create", input: { name: "Clients" } },
    { tool: "rows_create", input: { tableId: { $item: 0 }, values: { Phone: "555" } } },
  ]);
  expect(unknown).toMatchObject({ ok: false, error: expect.stringContaining("has no field “Phone”. Its fields: Name") });
  expect(await s.tool("rows_create", { tableId: table.id, values: { Name: "Borel" } })).toMatchObject({
    ok: true,
    output: { values: { [name!.id]: "Borel" } },
  });
});

test("a row proposed by its fields' names is approved, matched and made by their ids, and the person reads the names as they are now", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const firms = await call(router.tables.create, { name: "Firms" }, as);
  const firmName = (await call(router.tables.get, { id: firms.id }, as)).fields[0]!.id;
  const acme = await call(router.rows.create, { tableId: firms.id, values: { [firmName]: "Acme" } }, as);
  const table = await call(router.tables.create, { name: "Clients" }, as);
  const name = (await call(router.tables.get, { id: table.id }, as)).fields[0]!.id;
  const add = async (field: object) =>
    (await call(router.fields.create, { tableId: table.id, ...field } as never, as)) as { id: string; choices: { id: string }[] };
  const status = await add({ name: "Status", type: "single-select", choices: [{ id: "c_open", label: "Open" }] });
  const firm = await add({ name: "Firm", type: "reference", referencesTableId: firms.id });
  const old = await add({ name: "Old", type: "text" });
  const row = await call(router.rows.create, { tableId: table.id, values: { [name]: "Ada" } }, as);
  const open = status.choices[0]!.id;
  const id = s.idOf(
    await s.propose([
      { tool: "rows_update", input: { id: row.id, values: { Name: "Ada L." } } },
      { tool: "rows_create", input: { tableId: table.id, values: { Name: "Grace", status: open, Firm: acme.id, Old: "x" } } },
    ]),
  );
  const inputs = [
    { id: row.id, values: { [name]: "Ada L." } },
    { tableId: table.id, values: { [name]: "Grace", [status.id]: open, [firm.id]: acme.id, [old.id]: "x" } },
  ];
  const [stored] = await s.context.db.select().from(proposals).where(eq(proposals.id, id));
  expect(stored!.items.map((i) => i.input)).toEqual(inputs);
  // Another field takes the name between the proposal and the answer: the value still goes where the person approved it.
  await call(router.fields.update, { id: name, name: "Full name" }, as);
  await call(router.fields.delete, { id: old.id }, as);
  const view = (await proposalView(s.context.db, s.context.ownerId, id))!;
  expect(view.items[1]!.cells).toEqual([
    { field: "Full name", value: "Grace" },
    { field: "Status", value: open, text: "Open" },
    { field: "Firm", value: acme.id, text: "Acme", tableId: firms.id },
    { field: null, value: "x" },
  ]);
  expect(view.items[0]!.cells).toEqual([{ field: "Full name", value: "Ada L." }]);
  expect(view.names).toMatchObject({
    [table.id]: { name: "Clients" },
    [row.id]: { kind: "row", name: "Ada", detail: say("data.field.ofTable", { table: "Clients" }) },
  });
  // The Job reads its own items by their ids, and no name of a row its tables may leave out.
  const own = (await proposalView(s.context.db, s.job, id))!;
  expect(own.items.every((i) => !("cells" in i))).toBe(true);
  expect(own.names[row.id]).toBeUndefined();
  // Someone who reads neither the Approval nor the run reads none of it.
  expect(await proposalView(s.context.db, "stranger", id)).toBeNull();
  // Approved, the first is made by a direct call that names its field: the same item, used once.
  await s.settle(id, "approved");
  expect(await s.tool("rows_update", { id: row.id, values: { "full name": "Ada L." } })).toMatchObject({ ok: true });
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items.map((i) => i.used)).toEqual([true, false]);
});

test("a field's name tells nothing of a table out of the Job's reach, called directly or proposed", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const mine = await call(router.tables.create, { name: "Mine" }, as);
  const other = await call(router.tables.create, { name: "Payroll" }, as);
  const row = await call(router.rows.create, { tableId: other.id, values: {} }, as);
  await call(router.agents.update, { ...s.base, id: s.agent.id, dataTables: [mine.id] }, as);
  const config = { kind: "primitive", tableId: other.id, operations: ["updated"], fields: ["Bogus"] };
  const calls: [string, object][] = [
    ["rows_create", { tableId: other.id, values: { Bogus: "x" } }],
    ["rows_update", { id: row.id, values: { Bogus: "x" } }],
    ["fields_reorder", { tableId: other.id, fieldIds: ["Bogus"] }],
    ["triggers_create", { agentId: s.agent.id, name: "Changed", instructions: "Look.", config }],
    ["triggers_update", { id: s.trigger.id, config }],
  ];
  for (const [tool, input] of calls) {
    expect(await s.tool(tool, input), tool).toEqual({ ok: false, error: "Not found" });
    expect(await s.propose([{ tool, input }]), tool).toEqual({ ok: false, error: `Item 1 (${tool}): Not found` });
  }
  expect(await s.tool("rows_list", { tableId: other.id, query: { sort: [{ fieldId: "Bogus", dir: "asc" }] } })).toEqual({ ok: false, error: "Not found" });
});

test("a proposed row shows its values as its own table will hold them, and no file its reader may not open", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const table = await call(router.tables.create, { name: "Clients" }, as);
  const add = (field: object) => call(router.fields.create, { tableId: table.id, ...field } as never, as);
  await add({ name: "Papers", type: "attachment" });
  const status = await add({ name: "Status", type: "single-select", choices: [{ id: "c_yes", label: "Yes" }] });
  const file = { ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, mime: "text/plain", size: 1, image: false };
  await s.context.db.insert(attachments).values([
    { ...file, id: "att_private", name: "private.txt" },
    { ...file, id: "att_own", name: "own.txt", jobId: s.job.runId },
  ]);
  const id = s.idOf(
    await s.propose([
      { tool: "tables_create", input: { name: "Orders" } },
      { tool: "fields_create", input: { tableId: { $item: 0 }, name: "State", type: "single-select", choices: [{ id: "c_yes", label: "Paid" }] } },
      // Called as another table's field's id: still this table's text.
      { tool: "fields_create", input: { tableId: { $item: 0 }, name: status.id, type: "text" } },
      { tool: "rows_create", input: { tableId: { $item: 0 }, values: { Name: "One", State: "c_yes", [status.id]: "c_yes" } } },
      { tool: "rows_create", input: { tableId: table.id, values: { Name: "Ada", Papers: ["att_private"] } } },
      { tool: "rows_create", input: { tableId: table.id, values: { Name: "Bo", Papers: ["att_own"] } } },
    ]),
  );
  const view = (await proposalView(s.context.db, s.context.ownerId, id))!;
  expect(view.items.slice(3).map((i) => i.cells)).toEqual([
    [
      { field: "Name", value: "One" },
      { field: "State", value: "c_yes", text: "Paid" },
      { field: status.id, value: "c_yes" },
    ],
    [
      { field: "Name", value: "Ada" },
      { field: "Papers", value: ["att_private"], text: null },
    ],
    [
      { field: "Name", value: "Bo" },
      { field: "Papers", value: ["att_own"], text: "own.txt" },
    ],
  ]);
});

test("the card calls a row whose first field is another row or files as what they are called, never by an id", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const firstField = async (name: string, field: object) => {
    const table = await call(router.tables.create, { name }, as);
    const made = await call(router.fields.create, { tableId: table.id, ...field } as never, as);
    const fieldIds = (await call(router.tables.get, { id: table.id }, as)).fields.map((f) => f.id).reverse();
    await call(router.fields.reorder, { tableId: table.id, fieldIds }, as);
    return { table, field: (made as { id: string }).id };
  };
  const firms = await call(router.tables.create, { name: "Firms" }, as);
  const firmName = (await call(router.tables.get, { id: firms.id }, as)).fields[0]!.id;
  const acme = await call(router.rows.create, { tableId: firms.id, values: { [firmName]: "Acme" } }, as);
  const matters = await firstField("Matters", { name: "Firm", type: "reference", referencesTableId: firms.id });
  const matter = await call(router.rows.create, { tableId: matters.table.id, values: { [matters.field]: acme.id } }, as);
  // Named by a row named by a row: untitled, as the row isn't called anything a person can read.
  const notes = await firstField("Notes", { name: "Matter", type: "reference", referencesTableId: matters.table.id });
  const note = await call(router.rows.create, { tableId: notes.table.id, values: { [notes.field]: matter.id } }, as);
  const papers = await firstField("Papers", { name: "Scan", type: "attachment" });
  const file = { ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, mime: "text/plain", size: 1, image: false };
  // A row holds only its own table's files, which its table's readers open.
  await s.context.db.insert(attachments).values({ ...file, id: "att_scan", name: "scan.txt", tableId: papers.table.id });
  const scanned = await call(router.rows.create, { tableId: papers.table.id, values: { [papers.field]: ["att_scan"] } }, as);
  const clients = await call(router.tables.create, { name: "Clients" }, as);
  await call(router.fields.create, { tableId: clients.id, name: "Matter", type: "reference", referencesTableId: matters.table.id }, as);
  await call(router.fields.create, { tableId: clients.id, name: "Paper", type: "reference", referencesTableId: papers.table.id }, as);
  const id = s.idOf(
    await s.propose([
      { tool: "rows_create", input: { tableId: clients.id, values: { Matter: matter.id, Paper: scanned.id } } },
      { tool: "rows_delete", input: { ids: [matter.id, note.id] } },
    ]),
  );
  const view = (await proposalView(s.context.db, s.context.ownerId, id))!;
  expect(view.items[0]!.cells!.map((c) => c.text)).toEqual(["Acme", "scan.txt"]);
  expect([matter.id, note.id].map((row) => view.names[row]?.name)).toEqual(["Acme", ""]);
});

test("a proposed row shows the choice it will hold once the items before it changed the choices", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const table = await call(router.tables.create, { name: "Requests" }, as);
  const choices = [
    { id: "c_1", label: "Approved" },
    { id: "c_2", label: "Rejected" },
  ];
  const swapped = [
    { id: "c_2", label: "Approved" },
    { id: "c_1", label: "Rejected" },
  ];
  const state = await call(router.fields.create, { tableId: table.id, name: "State", type: "single-select", choices }, as);
  const row = { tool: "rows_create", input: { tableId: table.id, values: { State: "c_1" } } };
  const id = s.idOf(await s.propose([row, { tool: "fields_update", input: { id: state.id, choices: swapped } }, row]));
  const { items } = (await proposalView(s.context.db, s.context.ownerId, id))!;
  expect(items.flatMap((i) => i.cells?.map((c) => c.text) ?? [])).toEqual(["Approved", "Rejected"]);
});

test("a direct call by names makes the approved row of a table the proposal made", async () => {
  const s = await setup(["configure", "data"]);
  const items = [
    { tool: "tables_create", input: { name: "Suppliers" } },
    { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Phone", type: "text" } },
    { tool: "rows_create", input: { tableId: { $item: 0 }, values: { Name: "Acme", phone: "555" } } },
  ];
  const id = s.idOf(await s.propose(items));
  await s.settle(id, "approved");
  // Before its fields exist, the person reads the names they will have.
  const before = (await proposalView(s.context.db, s.context.ownerId, id))!;
  expect(before.items[2]!.cells).toEqual([
    { field: "Name", value: "Acme" },
    { field: "Phone", value: "555" },
  ]);
  const tableId = ((await s.tool("tables_create", items[0]!.input)) as { output: { id: string } }).output.id;
  await s.tool("fields_create", { ...items[1]!.input, tableId });
  expect(await s.tool("rows_create", { tableId, values: { name: "Acme", Phone: "555" } })).toMatchObject({ ok: true });
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items.map((i) => i.used)).toEqual([true, true, true]);
});

test("a trigger names the fields it watches, those its proposal adds included; a row can't fill a field its proposal adds to a table that exists", async () => {
  const s = await setup(["configure", "data"]);
  const table = await call(router.tables.create, { name: "Clients" }, { context: s.context });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context: s.context });
  const name = (await call(router.tables.get, { id: table.id }, { context: s.context })).fields[0]!.id;
  const phone = { tool: "fields_create", input: { tableId: table.id, name: "Phone", type: "text" } };
  const watch = (fields: string[]) => ({
    tool: "triggers_create",
    input: { agentId: s.agent.id, name: "Changed", instructions: "Look.", config: { kind: "primitive", tableId: table.id, operations: ["updated"], fields } },
  });
  const id = s.idOf(await s.propose([phone, watch(["name", "Phone"])]));
  const [stored] = await s.context.db.select().from(proposals).where(eq(proposals.id, id));
  expect((stored!.items[1]!.input as { config: { fields: unknown } }).config.fields).toEqual([name, { $item: 0 }]);
  expect(await s.propose([watch(["Phone"])])).toMatchObject({ ok: false, error: expect.stringContaining("“Clients” has no field “Phone”. Its fields: Name") });
  expect(await s.propose([phone, { tool: "rows_create", input: { tableId: table.id, values: { Phone: "555" } } }])).toMatchObject({
    ok: false,
    error: expect.stringContaining("propose the row once the field is made"),
  });
});

test("a proposed row's value goes only to the field the proposal made, never to another that took its name", async () => {
  const s = await setup(["configure", "data"]);
  // Name is the field its table starts with, Phone one the proposal adds.
  for (const name of ["Name", "Phone"]) {
    const table = { tableId: { $item: 0 } };
    const items = [
      { tool: "tables_create", input: { name: `Suppliers by ${name}` } },
      { tool: "fields_create", input: { ...table, name: "Phone", type: "text" } },
      { tool: "rows_create", input: { ...table, values: { [name]: "Acme" } } },
    ];
    const id = s.idOf(await s.propose(items));
    await s.settle(id, "approved");
    // The table and its field are made. That field goes, and a person gives its name to another before the row is made.
    const made = (await s.tool("tables_create", items[0]!.input)) as { output: { id: string } };
    const tableId = made.output.id;
    await s.tool("fields_create", { ...items[1]!.input, tableId });
    const field = (await call(router.tables.get, { id: tableId }, { context: s.context })).fields.find((f) => f.name === name)!;
    if (name === "Name") await call(router.fields.delete, { id: field.id }, { context: s.context });
    else await call(router.fields.update, { id: field.id, name: "Old" }, { context: s.context });
    await call(router.fields.create, { tableId, name, type: "text" }, { context: s.context });
    expect(await s.tool("proposal_apply", { proposalId: id })).toMatchObject({ output: { next: expect.stringContaining(`no field “${name}”`) } });
    expect((await call(router.rows.list, { tableId }, { context: s.context })).rows).toEqual([]);
  }
});

test("a proposed table-change trigger names its conditions' fields by name: stored, shown and made by id", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const table = await call(router.tables.create, { name: "Invoices" }, as);
  const status = await call(router.fields.create, { tableId: table.id, name: "Status", type: "text" }, as);
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, as);
  const config = {
    kind: "primitive",
    tableId: table.id,
    operations: ["updated"],
    fields: ["Status"],
    conditions: [{ fieldId: "status", op: "is", value: "Approved" }],
  };
  const watch = { tool: "triggers_create", input: { agentId: s.agent.id, name: "Approved", instructions: "Pay it.", config } };
  const id = await approve(s, [watch]);
  const [stored] = await s.context.db.select().from(proposals).where(eq(proposals.id, id));
  expect(stored!.items[0]!.input).toMatchObject({ config: { fields: [status.id], conditions: [{ fieldId: status.id, op: "is", value: "Approved" }] } });
  // The card reads the condition's field by its name.
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.names[status.id]).toMatchObject({ name: "Status" });
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made"]);
  const [made] = await call(router.triggers.list, { agentId: s.agent.id }, as).then((list) => list.filter((t) => t.name === "Approved"));
  expect(made!.config).toMatchObject({ conditions: [{ fieldId: status.id }] });
});

test("a proposed trigger's check names its table and its row's fields: stored by id, shown by name, made as approved", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const invoices = await call(router.tables.create, { name: "Invoices" }, as);
  const status = await call(router.fields.create, { tableId: invoices.id, name: "Status", type: "text" }, as);
  await call(router.tables.setPrimitive, { id: invoices.id, primitive: true }, as);
  const config = { kind: "primitive", tableId: invoices.id, operations: ["created"] };
  // Reminders is made by the same proposal: the check names it by its item.
  const items = [
    { tool: "tables_create", input: { name: "Reminders" } },
    {
      tool: "triggers_create",
      input: {
        agentId: s.agent.id,
        name: "Remind",
        instructions: "Add a reminder.",
        config,
        doneWhen: { wroteIn: { $item: 0 }, rowMeets: [{ fieldId: "status", op: "is", value: "Sent" }] },
      },
    },
  ];
  const id = await approve(s, items);
  const [stored] = await s.context.db.select().from(proposals).where(eq(proposals.id, id));
  expect(stored!.items[1]!.input).toMatchObject({ doneWhen: { wroteIn: { $item: 0 }, rowMeets: [{ fieldId: status.id, op: "is", value: "Sent" }] } });
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.names[status.id]).toMatchObject({ name: "Status" });
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made", "made"]);
  const reminders = (await call(router.tables.list, undefined, as)).find((t) => t.name === "Reminders")!;
  const [made] = await call(router.triggers.list, { agentId: s.agent.id }, as).then((list) => list.filter((t) => t.name === "Remind"));
  expect(made!.doneWhen).toEqual({ wroteIn: reminders.id, rowMeets: [{ fieldId: status.id, op: "is", value: "Sent" }] });
});

test("a check added to an existing table-change trigger, its config kept, names the fields of the table it watches", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const invoices = await call(router.tables.create, { name: "Invoices" }, as);
  const status = await call(router.fields.create, { tableId: invoices.id, name: "Status", type: "text" }, as);
  await call(router.tables.setPrimitive, { id: invoices.id, primitive: true }, as);
  const trigger = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Remind", instructions: "Add a reminder.", config: { kind: "primitive", tableId: invoices.id, operations: ["created"] } },
    as,
  );
  const id = await approve(s, [
    { tool: "triggers_update", input: { id: trigger.id, doneWhen: { rowMeets: [{ fieldId: "Status", op: "is", value: "Sent" }] } } },
  ]);
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made"]);
  const made = await call(router.triggers.get, { id: trigger.id }, as);
  expect(made.doneWhen).toEqual({ rowMeets: [{ fieldId: status.id, op: "is", value: "Sent" }] });
});

test("an item names a field by the name the items before it give it, swapped names included, and is made so", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const table = await call(router.tables.create, { name: "Clients" }, as);
  const home = await call(router.fields.create, { tableId: table.id, name: "Home", type: "text" }, as);
  const work = await call(router.fields.create, { tableId: table.id, name: "Work", type: "text" }, as);
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, as);
  const rename = (id: string, name: string) => ({ tool: "fields_update", input: { id, name } });
  const row = { tool: "rows_create", input: { tableId: table.id, values: { Home: "h", Work: "w" } } };
  const watch = {
    tool: "triggers_create",
    input: {
      agentId: s.agent.id,
      name: "Moved",
      instructions: "Look.",
      config: { kind: "primitive", tableId: table.id, operations: ["updated"], fields: ["Home"] },
    },
  };
  // A trigger turned on watches the fields of its config as it is: named as the items before it leave them too.
  const asleep = await call(
    router.triggers.create,
    {
      agentId: s.agent.id,
      name: "Asleep",
      instructions: "Look.",
      config: { kind: "primitive", tableId: table.id, operations: ["updated"], fields: [home.id] },
    },
    as,
  );
  await call(router.triggers.update, { id: asleep.id, enabled: false }, as);
  const wake = { tool: "triggers_update", input: { id: asleep.id, enabled: true } };
  const id = await approve(s, [rename(home.id, "Spare"), rename(work.id, "Home"), rename(home.id, "Work"), row, watch, wake]);
  const [stored] = await s.context.db.select().from(proposals).where(eq(proposals.id, id));
  expect(stored!.items[3]!.input).toEqual({ tableId: table.id, values: { [work.id]: "h", [home.id]: "w" } });
  expect(stored!.items[4]!.input).toMatchObject({ config: { fields: [work.id] } });
  // The person reads the card in its order: each field an item names under the name the items before it give it.
  const view = (await proposalView(s.context.db, s.context.ownerId, id))!;
  expect(view.items[3]!.cells).toEqual(
    expect.arrayContaining([
      { field: "Home", now: "Work", value: "h" },
      { field: "Work", now: "Home", value: "w" },
    ]),
  );
  expect(view.items.map((i) => i.fieldNames)).toEqual([
    undefined,
    undefined,
    { [home.id]: "Spare" },
    { [home.id]: "Work", [work.id]: "Home" },
    { [work.id]: "Home" },
    { [home.id]: "Work" },
  ]);
  // Once made, they are their names.
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made", "made", "made", "made", "made", "made"]);
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items.map((i) => i.fieldNames)).toEqual(Array(6).fill(undefined));
  expect((await call(router.rows.list, { tableId: table.id }, as)).rows[0]!.values).toMatchObject({ [work.id]: "h", [home.id]: "w" });
  expect((await call(router.tables.get, { id: table.id }, as)).fields.map((f) => [f.id, f.name]).slice(1)).toEqual([
    [home.id, "Work"],
    [work.id, "Home"],
  ]);
  // A field an earlier item deletes is no longer there to name.
  const gone = await s.propose([
    { tool: "fields_delete", input: { id: home.id } },
    { ...row, input: { tableId: table.id, values: { Work: "x" } } },
  ]);
  expect(gone).toMatchObject({ ok: false, error: expect.stringContaining("has no field “Work”") });
});

test("an approved proposal's items are made in the order the card lists them: a direct call of a later one waits", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const table = await call(router.tables.create, { name: "Requests" }, as);
  const choices = [
    { id: "c_1", label: "Approved" },
    { id: "c_2", label: "Rejected" },
  ];
  const state = await call(router.fields.create, { tableId: table.id, name: "State", type: "single-select", choices }, as);
  const swap = { tool: "fields_update", input: { id: state.id, choices: [choices[0]!, { id: "c_2", label: "Approved too" }] } };
  const row = { tool: "rows_create", input: { tableId: table.id, values: { State: "c_2" } } };
  const id = await approve(s, [swap, row]);
  // The card reads the row as approved: written before the relabel, it would mean another thing meanwhile.
  expect(await s.tool("rows_create", row.input)).toMatchObject({
    ok: false,
    error: expect.stringContaining("Item 2 of this approved proposal comes after item 1 (fields_update), which isn't made yet"),
  });
  expect((await call(router.rows.list, { tableId: table.id }, as)).rows).toEqual([]);
  expect(await s.tool("fields_update", swap.input)).toMatchObject({ ok: true });
  expect(await s.tool("rows_create", row.input)).toMatchObject({ ok: true });
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items.map((i) => i.used)).toEqual([true, true]);
});

test("an item naming a field that a refused item before it changes is never made", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const table = await call(router.tables.create, { name: "Requests" }, as);
  const choices = [
    { id: "c_1", label: "Open" },
    { id: "c_2", label: "Closed" },
  ];
  const state = await call(router.fields.create, { tableId: table.id, name: "State", type: "single-select", choices }, as);
  // Taking a choice away clears it in the rows: a Job's call is refused once approved.
  const id = await approve(s, [
    { tool: "fields_update", input: { id: state.id, choices: [{ id: "c_2", label: "Done" }] } },
    { tool: "rows_create", input: { tableId: table.id, values: { State: "c_2" } } },
    { tool: "rows_create", input: { tableId: table.id, values: { Name: "Next" } } },
  ]);
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["refused", "not made", "not made"]);
  // The row was approved as Done: it is never made as Closed, nor what comes after it, and the agent is told to propose again.
  const again = (await s.tool("proposal_apply", { proposalId: id })) as Applied;
  expect(outcomes(again)).toEqual(["refused before", "refused", "not made"]);
  expect(again.output.items[1]!.error).toMatch(/^Item 2 names a field that item 1 \(fields_update\) makes or changes, and that item was refused/);
  expect(await s.tool("rows_create", { tableId: table.id, values: { Name: "Next" } })).toMatchObject({
    ok: false,
    error: expect.stringContaining(
      "comes after item 2 (rows_create), which can't be made, as it names what a refused item makes or changes: propose again what is left",
    ),
  });
  expect((await call(router.rows.list, { tableId: table.id }, as)).rows).toEqual([]);
});

test("a table's Name, made with it, is named by later items of its proposal: in an order and in what a trigger watches", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const id = await approve(s, [
    { tool: "tables_create", input: { name: "Matters" } },
    { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Phone", type: "text" } },
    { tool: "fields_reorder", input: { tableId: { $item: 0 }, fieldIds: ["Phone", "name"] } },
    { tool: "tables_set_primitive", input: { id: { $item: 0 }, primitive: true } },
    {
      tool: "triggers_create",
      input: {
        agentId: s.agent.id,
        name: "Renamed",
        instructions: "Look.",
        config: { kind: "primitive", tableId: { $item: 0 }, operations: ["updated"], fields: ["Name"] },
      },
    },
  ]);
  const name = { $item: 0, $field: "Name" };
  const [stored] = await s.context.db.select().from(proposals).where(eq(proposals.id, id));
  expect(stored!.items[2]!.input).toEqual({ tableId: { $item: 0 }, fieldIds: [{ $item: 1 }, name] });
  expect(stored!.items[4]!.input).toMatchObject({ config: { fields: [name] } });
  const applied = (await s.tool("proposal_apply", { proposalId: id })) as Applied;
  expect(outcomes(applied)).toEqual(Array(5).fill("made"));
  const [tableId, phone, , , triggerId] = applied.output.items.map((i) => i.id);
  const fields = (await call(router.tables.get, { id: tableId! }, as)).fields;
  expect(fields.map((f) => f.id)).toEqual([phone, expect.any(String)]);
  expect(await call(router.triggers.get, { id: triggerId! }, as)).toMatchObject({ config: { fields: [fields[1]!.id] } });
  // The person reads it as the table's Name, by its name once made.
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items[0]).toMatchObject({ nameFieldId: fields[1]!.id });
});

test("a row names a field by what the items before it leave: its type, and a field its proposal adds only when it is one", async () => {
  const s = await setup(["configure", "data"]);
  const as = { context: s.context };
  const table = await call(router.tables.create, { name: "Requests" }, as);
  const state = await call(router.fields.create, { tableId: table.id, name: "State", type: "single-select", choices: [{ id: "c_1", label: "Open" }] }, as);
  const id = s.idOf(
    await s.propose([
      { tool: "fields_retype", input: { id: state.id, type: "text", dryRun: false } },
      { tool: "rows_create", input: { tableId: table.id, values: { State: "c_1" } } },
    ]),
  );
  // A text by then, not the choice it is now.
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items[1]!.cells).toEqual([{ field: "State", value: "c_1" }]);
  // A name mistyped is only that, whatever else the proposal adds.
  const mistyped = await s.propose([
    { tool: "fields_create", input: { tableId: table.id, name: "Phone", type: "text" } },
    { tool: "rows_create", input: { tableId: table.id, values: { Stat: "c_1" } } },
  ]);
  expect(mistyped).toMatchObject({ ok: false, error: expect.stringContaining("has no field “Stat”") });
  expect((mistyped as { error: string }).error).not.toMatch(/once the field is made/);
});

test("apply stops at a refused item, never runs what names it, and goes on from the first item not made", async () => {
  const s = await setup();
  const { context } = s;
  await call(router.tables.create, { name: "Clients" }, { context });
  const id = await approve(s, [
    { tool: "tables_create", input: { name: "Matters" } },
    // The name is taken: the procedure refuses it once approved.
    { tool: "tables_create", input: { name: "Clients" } },
    { tool: "fields_create", input: { tableId: { $item: 1 }, name: "Phone", type: "text" } },
    { tool: "tables_create", input: { name: "Invoices" } },
  ]);
  const first = (await s.tool("proposal_apply", { proposalId: id })) as Applied;
  expect(first.output.items.map((i) => i.outcome)).toEqual(["made", "refused", "not made", "not made"]);
  expect(first.output.items[1]!.error).toMatch(/Clients/);
  expect(first.output.next).toMatch(/^Item 2 \(tables_create\) was refused: .*The items after it weren't made/);
  // Again: the refused item stays spent, and the one naming it can't run, so nothing after it runs either.
  const again = (await s.tool("proposal_apply", { proposalId: id })) as Applied;
  expect(again.output.items.map((i) => i.outcome)).toEqual(["made before", "refused before", "refused", "not made"]);
  expect(again.output.items[2]!.error).toMatch(/names an item that created nothing/);
  expect((await context.db.select({ name: tablesTable.name }).from(tablesTable)).map((t) => t.name).sort()).toEqual(["Clients", "Matters"]);
  expect((await context.db.select().from(fieldsTable)).filter((f) => f.name === "Phone")).toHaveLength(0);
  // The owner reads the refused item as such.
  const [row] = await context.db.select().from(proposals).where(eq(proposals.id, id));
  expect(row!.items.map((i) => [i.usedAt !== undefined, i.failed === true, typeof i.createdId])).toEqual([
    [true, false, "string"],
    [true, true, "undefined"],
    // Never taken: it couldn't be resolved.
    [false, false, "undefined"],
    [false, false, "undefined"],
  ]);
});

test("a reference names an earlier item that creates something, of the same proposal, and only where an id goes", async () => {
  const s = await setup();
  const table = { tool: "tables_create", input: { name: "Matters" } };
  const field = (tableId: unknown) => ({ tool: "fields_create", input: { tableId, name: "Phone", type: "text" } });
  const cases: [unknown[], RegExp][] = [
    // Later, or itself.
    [[table, field({ $item: 3 })], /^Item 2 \(fields_create\): \{ "\$item": 3 \} must name an earlier item/],
    [[table, field({ $item: 1 })], /must name an earlier item/],
    // An item that creates nothing.
    [[table, { tool: "tables_rename", input: { id: { $item: 0 }, name: "Cases" } }, field({ $item: 1 })], /names tables_rename, which creates nothing/],
    // Not a reference alone, or not an index.
    [[table, field({ $item: 0, id: "tbl_x" })], /a reference is \{ "\$item": n \} alone/],
    [[table, field({ $item: "0" })], /a reference is/],
    [[table, field({ $item: 0.5 })], /a reference is/],
    // Inside a text, it isn't kept whole.
    [[table, { tool: "agents_create", input: { ...s.newAgent, systemPrompt: [{ $item: 0 }] } }], /systemPrompt/],
    // Where a field goes, read back in the agent's own words.
    [[table, { tool: "fields_reorder", input: { tableId: { $item: 0 }, fieldIds: [{ $item: 0 }] } }], /has no field “\{ "\$item": 0 \}”. Its fields: Name/],
    // A field's name, which later items name it by.
    [[table, { tool: "fields_create", input: { tableId: { $item: 0 }, name: { $item: 0 }, type: "text" } }], /a reference stands only where an id goes/],
  ];
  for (const [items, reason] of cases) {
    const refused = await s.propose(items);
    expect(refused).toMatchObject({ ok: false });
    expect((refused as { error: string }).error).toMatch(reason);
  }
  // A reference is an index of its own proposal: another proposal's item 0 is not this one's.
  await approve(s, [table]);
  expect(await s.propose([field({ $item: 0 })])).toMatchObject({ ok: false, error: expect.stringContaining("must name an earlier item") });
  expect(await s.context.db.select().from(proposals)).toHaveLength(1);
});

test("a Job limited to some tables can't propose a write on a table an earlier item creates", async () => {
  const s = await setup();
  const mine = await call(router.tables.create, { name: "Mine" }, { context: s.context });
  await call(router.agents.update, { ...s.base, id: s.agent.id, dataTables: [mine.id] }, { context: s.context });
  const job = await s.start();
  const refused = await s.propose(
    [
      { tool: "tables_create", input: { name: "New" } },
      { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Phone", type: "text" } },
    ],
    job,
  );
  expect(refused).toMatchObject({ ok: false, error: "Item 2 (fields_create): Not found" });
});

test("a direct call of a listed write uses its item, so later items name what it made; one not listed runs as before", async () => {
  const s = await setup();
  const id = await approve(s, [
    { tool: "tables_create", input: { name: "Matters" } },
    { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Phone", type: "text" } },
    { tool: "agents_create", input: { ...s.newAgent, dataTables: [{ $item: 0 }] } },
  ]);
  const made = await s.tool("tables_create", { name: "Matters" });
  const tableId = (made as { output: { id: string } }).output.id;
  // The field, with the created id: that item.
  expect(await s.tool("fields_create", { tableId, name: "Phone", type: "text" })).toMatchObject({ ok: true });
  // A write not listed runs without one, as ever; a grant naming the table still needs its item.
  expect(await s.tool("tables_create", { name: "Other" })).toMatchObject({ ok: true });
  expect(((await s.tool("agents_create", { ...s.newAgent, dataTables: ["tbl_other"] })) as { error: string }).error).toMatch(NEEDS);
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made before", "made before", "made"]);
  const [row] = await s.context.db.select().from(proposals).where(eq(proposals.id, id));
  expect(row!.items[0]!.createdId).toBe(tableId);
  const agentId = row!.items[2]!.createdId!;
  expect(await call(router.agents.get, { id: agentId }, { context: s.context })).toMatchObject({ dataTables: [tableId] });
});

test("apply checks the Job's rights at each item: rights taken back between two items stop it there", async () => {
  const s = await setup();
  const id = await approve(s, [
    // The Job's own agent loses `configure` with this first item.
    { tool: "agents_update", input: { ...s.base, id: s.agent.id, bundles: ["data"] } },
    { tool: "tables_create", input: { name: "Matters" } },
  ]);
  const applied = (await s.tool("proposal_apply", { proposalId: id })) as Applied;
  expect(applied.output.items.map((i) => i.outcome)).toEqual(["made", "refused"]);
  expect(applied.output.items[1]!.error).toBe("This agent may not use tables_create");
  expect((await s.context.db.select().from(tablesTable)).filter((t) => t.name === "Matters")).toHaveLength(0);
});

test("proposal_apply makes only an approved proposal of this Job, and two at once make each item once", async () => {
  const s = await setup();
  const items = [{ tool: "tables_create", input: { name: "Matters" } }];
  const mine = await approve(s, [...items, { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Phone", type: "text" } }]);
  const both = await Promise.all([s.tool("proposal_apply", { proposalId: mine }), s.tool("proposal_apply", { proposalId: mine })]);
  expect(both, JSON.stringify(both)).toMatchObject([{ ok: true }, { ok: true }]);
  expect((await s.context.db.select().from(tablesTable)).filter((t) => t.name === "Matters")).toHaveLength(1);
  expect((await s.context.db.select().from(fieldsTable)).filter((f) => f.name === "Phone")).toHaveLength(1);
  // Another Job's approved proposal, of the same agent.
  const other = await s.start();
  const theirs = "prop_theirs";
  await s.context.db.insert(proposals).values({ id: theirs, ownerId: s.context.ownerId, runId: other.runId, agentId: s.agent.id, items, status: "approved" });
  const draft = s.idOf(await s.propose(items));
  expect(await s.tool("proposal_apply", { proposalId: draft })).toMatchObject({ ok: false, error: expect.stringContaining("wasn't asked for yet") });
  const declined = s.idOf(await s.propose(items));
  await s.answer(await s.ask({ message: "May I?", proposal: declined }), "deny");
  expect(await s.tool("proposal_apply", { proposalId: declined })).toMatchObject({ ok: false, error: expect.stringContaining("declined") });
  expect(await s.tool("proposal_apply", { proposalId: theirs })).toMatchObject({ ok: false, error: "No proposal of this Job has this id" });
  expect(await s.tool("proposal_apply", { proposalId: "prop_missing" })).toMatchObject({ ok: false, error: "No proposal of this Job has this id" });
  // An agent without `configure` has no proposal_apply.
  const data = await setup(["data"]);
  expect(await data.tool("proposal_apply", { proposalId: theirs })).toMatchObject({ ok: false, error: "This agent may not use proposal_apply" });
});

test("proposal_apply is traced, counted and logged when it stops, with ids and counts and never an item's input", async () => {
  const s = await setup();
  const telemetry = await captureTelemetry();
  onTestFinished(() => telemetry.stop());
  await call(router.tables.create, { name: "Secret clients" }, { context: s.context });
  const id = await approve(s, [
    { tool: "tables_create", input: { name: "Secret matters" } },
    { tool: "tables_create", input: { name: "Secret clients" } },
  ]);
  // An id that names no proposal of the Job's is the agent's text: never recorded.
  await s.tool("proposal_apply", { proposalId: "Secret words" });
  await s.tool("proposal_apply", { proposalId: id });
  const span = telemetry
    .spans()
    .filter((sp) => sp.name === "platform.proposal_apply")
    .at(-1)!;
  expect(span.attributes).toMatchObject({ "dispand.proposal.id": id, "dispand.proposal.items": 2, "dispand.proposal.made": 1, "dispand.result": "stopped" });
  expect(telemetry.logs().map((r) => r.body)).toContain("proposal apply stopped");
  expect(await telemetry.metrics()).toContainEqual({ name: "dispand.proposals.applied", attributes: { "dispand.result": "stopped" } });
  expect(await telemetry.all()).not.toContain("Secret");
});

test("apply waits for an item another call is still making: what comes after it isn't run", async () => {
  const s = await setup();
  const id = await approve(s, [
    { tool: "tables_create", input: { name: "Matters" } },
    { tool: "tables_create", input: { name: "Invoices" } },
  ]);
  // Item 0 taken by a call that hasn't ended yet.
  const [row] = await s.context.db.select().from(proposals).where(eq(proposals.id, id));
  await s.context.db
    .update(proposals)
    .set({ items: row!.items.map((item, i) => (i === 0 ? { ...item, usedAt: new Date().toISOString(), pending: true as const } : item)) })
    .where(eq(proposals.id, id));
  const applied = (await s.tool("proposal_apply", { proposalId: id })) as Applied;
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items[0]).toMatchObject({ pending: true });
  expect(applied.output.items.map((i) => i.outcome)).toEqual(["being made", "not made"]);
  expect(applied.output.next).toMatch(/^Item 1 \(tables_create\) is being made by another call/);
  expect(await s.context.db.select().from(tablesTable)).toHaveLength(0);
});

/** Item `index` as a process that ended during its call leaves it: taken an hour ago, its outcome never recorded. */
async function cut(s: Awaited<ReturnType<typeof setup>>, id: string, index: number) {
  const [row] = await s.context.db.select().from(proposals).where(eq(proposals.id, id));
  const items = row!.items.map((item, i) => (i === index ? { ...item, usedAt: new Date(Date.now() - 3600_000).toISOString(), pending: true as const } : item));
  delete items[index]!.createdId;
  delete items[index]!.nameFieldId;
  await s.context.db.update(proposals).set({ items }).where(eq(proposals.id, id));
}

/** The sweep's clock once every item taken now is past the longest call. */
const pastMaking = () => new Date(Date.now() + MAKING_MS + 1_000);

test("the sweep leaves an item being made to its call, and closes it past the longest call whatever process runs it", async () => {
  const s = await setup();
  const { db } = s.context;
  const id = await approve(s, [{ tool: "tables_create", input: { name: "Clients" } }]);
  const taken = await takeItem(db, s.job, "tables_create", { name: "Clients" });
  if (!taken || "error" in taken) throw new Error("not taken");
  await closeInterruptedItems(db);
  expect((await proposalView(db, s.context.ownerId, id))!.items[0]).toMatchObject({ used: true, pending: true });
  await closeInterruptedItems(db, pastMaking());
  // Nothing says it was made: free to be made again, as after a restart.
  expect((await proposalView(db, s.context.ownerId, id))!.items[0]).toMatchObject({ used: false, pending: false });
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made"]);
  // Its first call comes back late: its write is refused in its own transaction, and its outcome changes nothing.
  await expect(db.transaction((tx) => checkStillMaking(tx, taken))).rejects.toThrow(/closed as cut short/);
  await recordOutcome(db, taken, { failed: true });
  expect((await proposalView(db, s.context.ownerId, id))!.items[0]).toMatchObject({ used: true, pending: false, failed: false });
  expect(await db.select().from(tablesTable)).toHaveLength(1);
});

test("the sweep closes the other proposals when one fails, then fails itself, so the Audit sweep keeps the rows it reads", async () => {
  const s = await setup();
  const { db } = s.context;
  const id = await approve(s, [{ tool: "tables_create", input: { name: "Clients" } }]);
  const taken = await takeItem(db, s.job, "tables_create", { name: "Clients" });
  if (!taken || "error" in taken) throw new Error("not taken");
  const close = vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("connection lost"));
  onTestFinished(() => close.mockRestore());
  await expect(closeInterruptedItems(db, pastMaking())).rejects.toThrow("1 proposals' items cut short not closed");
  await closeInterruptedItems(db, pastMaking());
  expect((await proposalView(db, s.context.ownerId, id))!.items[0]).toMatchObject({ used: false, pending: false });
});

test("an item closed as interrupted, its call back late after all, is recorded as that call ended, unless taken again since", async () => {
  const s = await setup();
  const { db } = s.context;
  const id = await approve(s, [{ tool: "agents_create", input: s.newAgent }]);
  const taken = await takeItem(db, s.job, "agents_create", s.newAgent);
  if (!taken || "error" in taken) throw new Error("not taken");
  await closeInterruptedItems(db, pastMaking());
  await expect(db.transaction((tx) => checkStillMaking(tx, taken))).rejects.toThrow(/closed as cut short/);
  expect((await proposalView(db, s.context.ownerId, id))!.items[0]).toMatchObject({ used: true, pending: false, failed: true, interrupted: true });
  await recordOutcome(db, taken, { createdId: "agent-late" });
  const made = (await proposalView(db, s.context.ownerId, id))!.items[0]!;
  expect(made).toMatchObject({ used: true, failed: false, createdId: "agent-late" });
  expect(made.interrupted).toBeFalsy();
  // An outcome of an earlier take of an item taken again since changes nothing.
  await recordOutcome(db, { ...taken, usedAt: new Date(0).toISOString() }, { failed: true });
  expect((await proposalView(db, s.context.ownerId, id))!.items[0]).toMatchObject({ failed: false, createdId: "agent-late" });
});

test("a Job's next apply closes its own item cut short, without waiting for the sweep", async () => {
  const s = await setup();
  const id = await approve(s, [
    { tool: "tables_create", input: { name: "Clients" } },
    { tool: "tables_create", input: { name: "Orders" } },
  ]);
  await cut(s, id, 0);
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made", "made"]);
  expect((await s.context.db.select({ name: tablesTable.name }).from(tablesTable)).map((t) => t.name).sort()).toEqual(["Clients", "Orders"]);
});

test("an item a restart cut before it made anything is made by the next apply, with those after it", async () => {
  const s = await setup();
  const id = await approve(s, [
    { tool: "tables_create", input: { name: "Clients" } },
    { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Email", type: "text" } },
    { tool: "tables_create", input: { name: "Orders" } },
  ]);
  await cut(s, id, 0);
  await closeInterruptedItems(s.context.db);
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made", "made", "made"]);
  expect((await s.context.db.select({ name: tablesTable.name }).from(tablesTable)).map((t) => t.name).sort()).toEqual(["Clients", "Orders"]);
});

test("an item a restart cut once it was made, its outcome unrecorded, reads as made: what names it is made, and its plugin lists it", async () => {
  const s = await setup(["configure", "data"]);
  const { db } = s.context;
  const id = await approveFor(s, "Shop", [
    { tool: "tables_create", input: { name: "Clients" } },
    { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Email", type: "text" } },
    { tool: "rows_create", input: { tableId: { $item: 0 }, values: { Name: "Acme" } } },
  ]);
  // The table is made by a call of its own, then the process ends.
  expect(await s.tool("tables_create", { name: "Clients" })).toMatchObject({ ok: true });
  const [table] = await db.select().from(tablesTable);
  await cut(s, id, 0);
  await db.delete(pluginsTable);
  await closeInterruptedItems(db);
  expect((await proposalView(db, s.context.ownerId, id))!.items[0]).toMatchObject({ used: true, pending: false, failed: false, createdId: table!.id });
  expect((await db.select().from(pluginsTable))[0]!.created).toMatchObject({ table: [table!.id] });
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made before", "made", "made"]);
  expect(await db.select().from(tablesTable)).toHaveLength(1);
});

test("an item a restart cut that may have been made is never made again by itself: the agent is told to check, and the items after it are made", async () => {
  const s = await setup();
  const id = await approve(s, [
    { tool: "agents_create", input: s.newAgent },
    { tool: "tables_create", input: { name: "Orders" } },
  ]);
  await cut(s, id, 0);
  await closeInterruptedItems(s.context.db);
  const applied = (await s.tool("proposal_apply", { proposalId: id })) as Applied;
  expect(applied.output.items.map((i) => i.outcome)).toEqual(["interrupted", "made"]);
  expect(applied.output.next).toMatch(/item 1 was cut short by a restart of Dispand and may have been made: check/);
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items[0]).toMatchObject({ pending: false, failed: true, interrupted: true });
  expect(
    await s.context.db
      .select()
      .from(agents)
      .where(eq(agents.name, (s.newAgent as { name: string }).name)),
  ).toHaveLength(0);
});

test("a deleted element of one proposal never stops the items a restart cut in the others from being closed", async () => {
  const s = await setup(["configure", "data"]);
  const { db } = s.context;
  const first = await approveFor(s, "Shop", [
    { tool: "tables_create", input: { name: "Clients" } },
    { tool: "tables_create", input: { name: "Orders" } },
    { tool: "tables_create", input: { name: "Refunds" } },
  ]);
  const second = await approve(s, [{ tool: "tables_create", input: { name: "Suppliers" } }]);
  for (const name of ["Clients", "Orders"]) expect(await s.tool("tables_create", { name })).toMatchObject({ ok: true });
  const [clients] = await db.select().from(tablesTable).where(eq(tablesTable.name, "Clients"));
  await call(router.tables.delete, { id: clients!.id }, { context: s.context });
  await cut(s, first, 2);
  await cut(s, second, 0);
  await closeInterruptedItems(db);
  expect(outcomes(await s.tool("proposal_apply", { proposalId: second }))).toEqual(["made"]);
  expect(outcomes(await s.tool("proposal_apply", { proposalId: first }))).toEqual(["made before", "made before", "made"]);
});

test("an item a restart cut that was in fact made is settled as made, by the element the agent found: what names it is made, and nothing is left", async () => {
  const s = await setup();
  const { db } = s.context;
  const id = await approveFor(s, "Shop", [
    { tool: "agents_create", input: s.newAgent },
    { tool: "triggers_create", input: { agentId: { $item: 0 }, name: "Daily", instructions: "Go.", config: { kind: "manual", placement: "button" } } },
  ]);
  const older = await call(router.agents.create, { ...s.newAgent, name: "Older" } as never, { context: s.context });
  await db
    .update(agents)
    .set({ createdAt: new Date(0) })
    .where(eq(agents.id, older.id));
  expect(await s.tool("agents_create", s.newAgent)).toMatchObject({ ok: true });
  const [clerk] = await db.select().from(agents).where(eq(agents.name, "Clerk"));
  await cut(s, id, 0);
  await closeInterruptedItems(db);
  // Told which item it is, to settle it once checked.
  expect(await s.tool("setup_readiness")).toMatchObject({ output: { ready: false, steps: [{ interrupted: true, proposalId: id, item: 0 }, {}] } });
  const settle = (more: object) => s.tool("setup_steps", { settle: { proposalId: id, item: 0, made: true, ...more } });
  // Never as another agent, which the items after it would then change.
  for (const wrong of [{}, { id: s.agent.id }, { id: older.id }, { id: "agent_none" }]) expect(await settle(wrong)).toMatchObject({ ok: false });
  await db.update(agents).set({ name: "Clerk" }).where(eq(agents.id, older.id));
  expect(await settle({ id: older.id })).toMatchObject({ ok: false });
  expect(await settle({ id: clerk!.id })).toMatchObject({ ok: true, output: { made: true } });
  expect((await db.select().from(pluginsTable))[0]!.created).toMatchObject({ agent: [clerk!.id] });
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made before", "made"]);
  expect(await db.select().from(triggers).where(eq(triggers.agentId, clerk!.id))).toHaveLength(1);
  expect(await s.tool("setup_readiness")).toMatchObject({
    // Its CLI's runner isn't connected here: the agent it made is what the setup reads now.
    output: { made: true, steps: [{ kind: "runner", name: "Clerk" }] },
  });
  const [row] = await db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "platform.call"), eq(audit.result, "ok"), sql`${audit.details} ->> 'outcome' = 'made'`));
  expect(row!.details).toEqual({ tool: "setup_steps", items: 0, proposalId: id, item: 0, outcome: "made" });
});

test("an item a restart cut that wasn't made is settled as not made: the next apply makes it, under the same approval", async () => {
  const s = await setup();
  const id = await approve(s, [
    { tool: "agents_create", input: s.newAgent },
    { tool: "tables_create", input: { name: "Orders" } },
  ]);
  await cut(s, id, 0);
  await closeInterruptedItems(s.context.db);
  expect(await s.tool("setup_steps", { settle: { proposalId: id, item: 0, made: false } })).toMatchObject({ ok: true });
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made", "made"]);
  expect(await s.context.db.select().from(agents).where(eq(agents.name, "Clerk"))).toHaveLength(1);
});

test("only an item a restart cut, of the Job's own proposal, is settled by its agent", async () => {
  const s = await setup();
  const id = await approve(s, [
    { tool: "agents_create", input: s.newAgent },
    { tool: "agents_create", input: { ...s.newAgent, name: "Other", harnessId: "harness_none" } },
    { tool: "tables_create", input: { name: "Orders" } },
  ]);
  // Made, refused, and not made yet.
  await s.tool("proposal_apply", { proposalId: id });
  const before = await s.context.db.select().from(proposals).where(eq(proposals.id, id));
  expect(before[0]!.items.map((i) => [!!i.usedAt, !!i.failed])).toEqual([
    [true, false],
    [true, true],
    [false, false],
  ]);
  for (const item of [0, 1, 2, 3])
    for (const made of [true, false]) expect(await s.tool("setup_steps", { settle: { proposalId: id, item, made } }), `${item}`).toMatchObject({ ok: false });
  expect(await s.context.db.select().from(proposals).where(eq(proposals.id, id))).toEqual(before);
  const mine = await approve(s, [{ tool: "agents_create", input: { ...s.newAgent, name: "Third" } }]);
  await cut(s, mine, 0);
  await closeInterruptedItems(s.context.db);
  expect(await s.tool("setup_steps", { settle: { proposalId: mine, item: 0, made: false } }, await s.start())).toMatchObject({ ok: false });
});

test("a tool, a trigger and a change with no element of its own, each cut once made, are settled as made", async () => {
  const s = await setup();
  const { db } = s.context;
  const id = await approve(s, [
    { tool: "tools_add_from_catalog", input: { catalogId: "gmail" } },
    { tool: "triggers_create", input: { agentId: s.agent.id, name: "Daily", instructions: "Go.", config: { kind: "manual", placement: "button" } } },
    { tool: "agents_update", input: { id: s.agent.id, name: "Builder", harnessId: s.harness.id, systemPrompt: "Build well." } },
  ]);
  const applied = (await s.tool("proposal_apply", { proposalId: id })) as Applied;
  expect(applied.output.items.map((i) => i.outcome)).toEqual(["made", "made", "made"]);
  const [gmail, daily] = applied.output.items.map((i) => i.id!);
  // Made by its person, not by this Job.
  const theirs = await call(router.tools.addFromCatalog, { catalogId: "github" }, { context: s.context });
  for (const i of [0, 1, 2]) await cut(s, id, i);
  await closeInterruptedItems(db);
  const settle = (item: number, element?: string) =>
    s.tool("setup_steps", { settle: { proposalId: id, item, made: true, ...(element ? { id: element } : {}) } });
  expect(await settle(0, theirs.id)).toMatchObject({ ok: false });
  expect(await settle(0, daily)).toMatchObject({ ok: false });
  expect(await settle(0, gmail)).toMatchObject({ ok: true });
  expect(await settle(1, daily)).toMatchObject({ ok: true });
  // It makes nothing an id could name.
  expect(await settle(2, s.agent.id)).toMatchObject({ ok: false });
  expect(await settle(2)).toMatchObject({ ok: true });
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made before", "made before", "made before"]);
});

test("an item a restart cut is never settled as an agent another person made, or another conversation's proposal did", async () => {
  const s = await setup();
  const { db } = s.context;
  const items = [{ tool: "agents_create", input: s.newAgent }];
  const cutBefore = async (job = s.job) => {
    const id = s.idOf(await s.propose(items, job));
    await s.settle(id, "approved");
    await cut(s, id, 0);
    return id;
  };
  const id = await cutBefore();
  const [second, third] = [await s.start(), await s.start()];
  const elsewhere = await cutBefore(third);
  await closeInterruptedItems(db);
  const settle = (agent: string, proposalId = id, job = s.job) => s.tool("setup_steps", { settle: { proposalId, item: 0, made: true, id: agent } }, job);

  const mia = await personContext(s.context, "mia", "member");
  const hers = await call(router.agents.create, s.newAgent as never, { context: mia });
  expect(await settle(hers.id)).toMatchObject({ ok: false });

  const theirs = s.idOf(await s.propose(items, second));
  await s.settle(theirs, "approved");
  const applied = (await s.tool("proposal_apply", { proposalId: theirs }, second)) as Applied;
  expect(await settle(applied.output.items[0]!.id!)).toMatchObject({ ok: false });

  // Of two conversations that find the same agent at once, one takes it.
  const mine = await call(router.agents.create, s.newAgent as never, { context: s.context });
  const both = await Promise.all([settle(mine.id), settle(mine.id, elsewhere, third)]);
  expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
});

test("an item a restart cut stays a step when another proposal makes one of its kind, until it is settled", async () => {
  const s = await setup();
  const { db } = s.context;
  const propose = async (code: string) => {
    const shown = await s.tool("artifact_show", { title: "Stock", format: "html", code });
    const { artifactId } = (shown as unknown as { output: { artifactId: string } }).output;
    return approve(s, [{ tool: "pages_build", input: { artifactId, title: "Stock" } }]);
  };
  const apply = async (id: string) => ((await s.tool("proposal_apply", { proposalId: id })) as Applied).output.items[0]!;
  const first = await propose("<p>One</p>");
  await apply(first);
  await cut(s, first, 0);
  await closeInterruptedItems(db);
  const stays = { output: { ready: false, steps: [{ kind: "item-refused", interrupted: true, proposalId: first, item: 0 }] } };
  expect(await s.tool("setup_readiness")).toMatchObject(stays);
  // Another page made after it doesn't say whether the cut one was made.
  await apply(await propose("<p>Two</p>"));
  expect(await s.tool("setup_readiness")).toMatchObject(stays);
});

test("a page and a change to it, each cut once made, are settled as made, and never as a page or a change the item didn't make", async () => {
  const s = await setup();
  const { db } = s.context;
  const propose = async (code: string, changes?: { pageId: string; version: number }) => {
    const shown = await s.tool("artifact_show", { title: "Stock", format: "html", code });
    const { artifactId } = (shown as unknown as { output: { artifactId: string } }).output;
    return approve(s, [{ tool: "pages_build", input: { artifactId, title: "Stock", ...(changes ? { changes } : {}) } }]);
  };
  const apply = async (id: string) => ((await s.tool("proposal_apply", { proposalId: id })) as Applied).output.items[0]!;
  const settle = (id: string, page: string) => s.tool("setup_steps", { settle: { proposalId: id, item: 0, made: true, id: page } });
  const cutIt = async (id: string) => {
    await cut(s, id, 0);
    await closeInterruptedItems(db);
  };
  const other = (await apply(await propose("<p>Other</p>"))).id!;
  const first = await propose("<p>One</p>");
  const page = (await apply(first)).id!;
  await cutIt(first);
  expect(await settle(first, other)).toMatchObject({ ok: false });
  expect(await settle(first, page)).toMatchObject({ ok: true });

  const change = await propose("<p>Two</p>", { pageId: page, version: 1 });
  expect(await apply(change)).toMatchObject({ outcome: "made", id: page });
  await cutIt(change);
  expect(await s.tool("setup_readiness")).toMatchObject({ output: { ready: false, steps: [{ kind: "item-refused", interrupted: true }] } });
  expect(await settle(change, other)).toMatchObject({ ok: false });
  expect(await settle(change, page)).toMatchObject({ ok: true });
  expect(await s.tool("setup_readiness")).toMatchObject({ output: { ready: true, steps: [] } });

  // Cut before it made anything, then this agent made another change to the page: that one isn't it.
  const never = await propose("<p>Never</p>", { pageId: page, version: 2 });
  await cutIt(never);
  expect(await apply(await propose("<p>Three</p>", { pageId: page, version: 2 }))).toMatchObject({ outcome: "made" });
  expect(await settle(never, page)).toMatchObject({ ok: false });
});

test("a page a restart cut once made is settled as made after a change to it was applied, from its conversation or another", async () => {
  const s = await setup();
  const propose = async (code: string, job = s.job, changes?: { pageId: string; version: number }) => {
    const shown = await s.tool("artifact_show", { title: "Stock", format: "html", code }, job);
    const { artifactId } = (shown as unknown as { output: { artifactId: string } }).output;
    return approve(s, [{ tool: "pages_build", input: { artifactId, title: "Stock", ...(changes ? { changes } : {}) } }], job);
  };
  const apply = async (id: string, job = s.job) => ((await s.tool("proposal_apply", { proposalId: id }, job)) as Applied).output.items[0]!;
  const settle = (id: string, page: string) => s.tool("setup_steps", { settle: { proposalId: id, item: 0, made: true, id: page } });
  const cutIt = async (id: string) => {
    await cut(s, id, 0);
    await closeInterruptedItems(s.context.db);
  };
  for (const job of [s.job, await s.start()]) {
    const first = await propose("<p>One</p>");
    const never = await propose("<p>Two</p>");
    const page = (await apply(first)).id!;
    await cutIt(first);
    await cutIt(never);
    expect(await apply(await propose("<p>Two</p>", job, { pageId: page, version: 1 }), job)).toMatchObject({ outcome: "made", id: page });
    // The change's code is not what the page was made with.
    expect(await settle(never, page)).toMatchObject({ ok: false });
    expect(await settle(first, page)).toMatchObject({ ok: true });

    // A page another item made stays that item's, changed or not.
    const twin = await propose("<p>One</p>");
    await cutIt(twin);
    const theirs = (await apply(await propose("<p>One</p>", job), job)).id!;
    expect(await settle(twin, theirs)).toMatchObject({ ok: false });
    await apply(await propose("<p>Three</p>", job, { pageId: theirs, version: 1 }), job);
    expect(await settle(twin, theirs)).toMatchObject({ ok: false });
  }
});

test("applying again after a refusal never says every item is made", async () => {
  const s = await setup();
  await call(router.tables.create, { name: "Clients" }, { context: s.context });
  const id = await approve(s, [{ tool: "tables_create", input: { name: "Clients" } }]);
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["refused"]);
  const again = (await s.tool("proposal_apply", { proposalId: id })) as Applied;
  expect(again.output.items.map((i) => i.outcome)).toEqual(["refused before"]);
  expect(again.output.next).toMatch(/^Every other item is made, but item 1 was refused before/);
});

test("an item used before items were marked pending reads as made: apply goes on after it", async () => {
  const s = await setup();
  const id = await approve(s, [
    { tool: "tables_create", input: { name: "Matters" } },
    { tool: "tables_create", input: { name: "Invoices" } },
  ]);
  // As a proposal stored by an earlier version keeps it: used, nothing else.
  const [row] = await s.context.db.select().from(proposals).where(eq(proposals.id, id));
  await s.context.db
    .update(proposals)
    .set({ items: row!.items.map((item, i) => (i === 0 ? { ...item, usedAt: new Date().toISOString() } : item)) })
    .where(eq(proposals.id, id));
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made before", "made"]);
});

/** Proposes `items` for the generated plugin of `business`, and has the owner approve it. */
async function approveFor(s: Awaited<ReturnType<typeof setup>>, business: string, items: unknown[]) {
  const made = await s.tool("propose", { outcome: "Set it up", difference: "It works once approved.", items, plugin: business });
  expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
  const id = s.idOf(made);
  await s.answer(await s.ask({ message: "May I?", proposal: id }), "allow");
  return id;
}

test("what an applied proposal creates is recorded in its generated plugin, which a second proposal adds to and which owns nothing", async () => {
  const s = await setup();
  const { context } = s;
  const server = await startFakeMcp([{ name: "search" }]);
  onTestFinished(() => server.close());
  const first = await approveFor(s, "Acme Law", [
    { tool: "tables_create", input: { name: "Matters" } },
    { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Status", type: "text" } },
    { tool: "tools_add", input: { name: "Search", url: server.url, transport: "streamable-http" } },
    { tool: "agents_create", input: { ...s.newAgent, dataTables: [{ $item: 0 }], toolIds: [{ $item: 2 }] } },
    { tool: "triggers_create", input: { agentId: { $item: 3 }, name: "Ask", instructions: "Answer.", config: { kind: "manual", placement: "button" } } },
  ]);
  // The owner reads which plugin records it, with the items.
  const view = (await call(router.questions.list, { status: "all" }, { context })).find((q) => q.proposal?.id === first)!.proposal!;
  expect(view.plugin).toBe("Generated: Acme Law");
  const applied = (await s.tool("proposal_apply", { proposalId: first })) as Applied;
  const [table, field, tool, agent, trigger] = applied.output.items.map((i) => i.id!);
  const [plugin] = await call(router.plugins.list, undefined, { context });
  expect(plugin).toMatchObject({
    name: "Generated: Acme Law",
    source: "generated",
    marketplace: null,
    sha: null,
    tables: [{ id: table, name: "Matters" }],
    fields: [{ id: field, name: "Matters.Status" }],
    tools: [{ id: tool, name: "Search" }],
    agents: [{ id: agent, name: "Clerk" }],
    triggers: [{ id: trigger, name: "Clerk: Ask" }],
  });
  // It owns nothing: what it lists has no plugin.
  expect((await context.db.select().from(agents).where(eq(agents.id, agent!)))[0]!.pluginId).toBeNull();
  expect((await context.db.select().from(toolsTable).where(eq(toolsTable.id, tool!)))[0]!.pluginId).toBeNull();
  // A second proposal of the same business adds to the same plugin; applying again adds nothing twice.
  const second = await approveFor(s, "Acme Law", [{ tool: "tables_create", input: { name: "Invoices" } }]);
  const invoices = ((await s.tool("proposal_apply", { proposalId: second })) as Applied).output.items[0]!.id;
  await s.tool("proposal_apply", { proposalId: first });
  const plugins = await call(router.plugins.list, undefined, { context });
  expect(plugins).toHaveLength(1);
  expect(plugins[0]!.tables.map((t) => t.id)).toEqual([table, invoices]);
  expect(plugins[0]!.agents).toHaveLength(1);
  // Nothing to update it from; removing it removes the record, never what it lists.
  await expect(call(router.plugins.update, { id: plugin!.id }, { context })).rejects.toThrow(/generated/);
  await removePlugin(context, plugin!.id);
  expect(await call(router.plugins.list, undefined, { context })).toEqual([]);
  expect(await call(router.tables.get, { id: table! }, { context })).toMatchObject({ name: "Matters", fields: [{ name: "Name" }, { id: field }] });
  expect(await call(router.agents.get, { id: agent! }, { context })).toMatchObject({ name: "Clerk", tools: [{ toolId: tool }] });
  expect(await call(router.triggers.get, { id: trigger! }, { context })).toMatchObject({ agentId: agent });
  expect(await call(router.tools.get, { id: tool! }, { context })).toMatchObject({ name: "Search" });
});

test("a generated plugin lists only what was made: no plugin before anything is, none without a name, and one for two applies at once", async () => {
  const s = await setup();
  const { context } = s;
  await call(router.tables.create, { name: "Clients" }, { context });
  // Refused at its first item: nothing made, no plugin.
  const refused = await approveFor(s, "Acme", [{ tool: "tables_create", input: { name: "Clients" } }]);
  await s.tool("proposal_apply", { proposalId: refused });
  // No business named: nothing recorded.
  const unnamed = await approve(s, [{ tool: "tables_create", input: { name: "Notes" } }]);
  await s.tool("proposal_apply", { proposalId: unnamed });
  expect(await call(router.plugins.list, undefined, { context })).toEqual([]);
  // An item made by a direct call is recorded too.
  await approveFor(s, "Direct", [{ tool: "tables_create", input: { name: "Leads" } }]);
  expect(await s.tool("tables_create", { name: "Leads" })).toMatchObject({ ok: true });
  expect((await call(router.plugins.list, undefined, { context })).find((p) => p.name === "Generated: Direct")!.tables.map((t) => t.name)).toEqual(["Leads"]);
  await removePlugin(context, (await call(router.plugins.list, undefined, { context }))[0]!.id);
  // Stopped after one item made: that one is recorded. Two proposals applied at once share one plugin.
  const stopped = await approveFor(s, "Acme", [
    { tool: "tables_create", input: { name: "Matters" } },
    { tool: "tables_create", input: { name: "Clients" } },
  ]);
  const other = await approveFor(s, "Acme", [{ tool: "tables_create", input: { name: "Invoices" } }]);
  await Promise.all([s.tool("proposal_apply", { proposalId: stopped }), s.tool("proposal_apply", { proposalId: other })]);
  const plugins = await call(router.plugins.list, undefined, { context });
  expect(plugins).toHaveLength(1);
  expect(plugins[0]!.tables.map((t) => t.name).sort()).toEqual(["Invoices", "Matters"]);
  // A table deleted since is no longer listed.
  const matters = plugins[0]!.tables.find((t) => t.name === "Matters")!.id;
  await call(router.tables.delete, { id: matters }, { context });
  expect((await call(router.plugins.list, undefined, { context }))[0]!.tables.map((t) => t.name)).toEqual(["Invoices"]);
});

test("a proposal's business name is checked like its items, and never reaches telemetry", async () => {
  const s = await setup();
  const items = [{ tool: "tables_create", input: { name: "Matters" } }];
  for (const plugin of ["", "x".repeat(101), "a\u0000b"])
    expect(await s.tool("propose", { outcome: "Set it up", difference: "It works once approved.", items, plugin })).toMatchObject({ ok: false });
  const telemetry = await captureTelemetry();
  onTestFinished(() => telemetry.stop());
  const id = await approveFor(s, "Secret business", items);
  await s.tool("proposal_apply", { proposalId: id });
  expect(await call(router.plugins.list, undefined, { context: s.context })).toMatchObject([{ name: "Generated: Secret business" }]);
  expect(await telemetry.all()).not.toContain("Secret");
});

test("a generated plugin that can't be recorded never turns a write that was made into a refusal", async () => {
  const s = await setup();
  // Every new plugin row is refused from now on.
  await s.context.db.execute(sql`ALTER TABLE plugins ADD CONSTRAINT no_new_plugins CHECK (false) NOT VALID`);
  // The database outlives this test (`testDb`): its constraints with it.
  onTestFinished(() => s.context.db.execute(sql`ALTER TABLE plugins DROP CONSTRAINT no_new_plugins`).then(() => undefined));
  const id = await approveFor(s, "Acme", [
    { tool: "tables_create", input: { name: "Matters" } },
    { tool: "tables_create", input: { name: "Invoices" } },
  ]);
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made", "made"]);
  expect(outcomes(await s.tool("proposal_apply", { proposalId: id }))).toEqual(["made before", "made before"]);
});

test.each(["run", "ask", "off"] as const)("an agent update after a %s permission item snapshots that change", async (permission) => {
  const s = await setup();
  await s.context.db.insert(toolsTable).values({
    id: "tool_mail",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Mail",
    kind: "http",
    url: "https://mail.example.com/mcp",
    transport: "streamable-http",
    actions: [{ name: "send", description: "Send", inputSchema: {} }],
  });
  const input = { ...s.base, id: s.agent.id, toolIds: ["tool_mail"] };
  await call(router.agents.update, { ...input, toolPermissions: [{ toolId: "tool_mail", unasked: ["send"] }] }, { context: s.context });
  const flag = { agentId: s.agent.id, toolId: "tool_mail", action: "send", permission };
  expect(await s.tool("agents_set_tool_permission", flag)).toMatchObject({ ok: false, error: expect.stringMatching(NEEDS) });
  const id = s.idOf(
    await s.propose([
      { tool: "agents_set_tool_permission", input: flag },
      { tool: "agents_update", input },
    ]),
  );
  const view = await proposalView(s.context.db, s.context.ownerId, id);
  expect(view!.items[1]!.tools![0]!.runs).toEqual(permission === "run" ? ["send"] : []);
  await s.settle(id, "approved");
  expect(await s.tool("agents_set_tool_permission", flag)).toMatchObject({ ok: true });
  expect(await s.tool("agents_update", input)).toMatchObject({ ok: true });
  const saved = await permissionsOf(s.context.db, s.agent.id, "tool_mail");
  expect(saved).toEqual({ unasked: permission === "run" ? ["send"] : [], denied: permission === "off" ? ["send"] : [] });
});

test("a frozen agent update cannot revive an action disabled after its review", async () => {
  const s = await setup();
  await s.context.db.insert(toolsTable).values({
    id: "tool_mail",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Mail",
    kind: "http",
    url: "https://mail.example.com/mcp",
    transport: "streamable-http",
    actions: [{ name: "send", description: "Send", inputSchema: {} }],
  });
  const input = { ...s.base, id: s.agent.id, toolIds: ["tool_mail"] };
  await call(router.agents.update, { ...input, toolPermissions: [{ toolId: "tool_mail", unasked: ["send"] }] }, { context: s.context });
  const id = s.idOf(await s.propose([{ tool: "agents_update", input }]));
  await s.settle(id, "approved");
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: "tool_mail", action: "send", permission: "off" }, { context: s.context });
  expect(await s.tool("agents_update", input)).toMatchObject({ ok: false, error: expect.stringContaining("disabled") });
  expect(await permissionsOf(s.context.db, s.agent.id, "tool_mail")).toEqual({ denied: ["send"], unasked: [] });
});

test("a permission proposal requires a literal action name", async () => {
  const s = await setup();
  expect(
    await s.propose([
      { tool: "tables_create", input: { name: "Example" } },
      { tool: "agents_set_tool_permission", input: { agentId: s.agent.id, toolId: "tool_mail", action: { $item: 0 }, permission: "run" } },
    ]),
  ).toMatchObject({ ok: false, error: expect.stringContaining("literal action") });
});

test("a proposal can't carry limits on a tool's action: no item names them, and ones put beside a permission go nowhere", async () => {
  const s = await setup();
  await s.context.db.insert(toolsTable).values({
    id: "tool_mail",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Mail",
    kind: "http",
    url: "https://mail.example.com/mcp",
    transport: "streamable-http",
    actions: [{ name: "send", description: "Send", inputSchema: { type: "object", properties: { to: { type: "string" } } } }],
  });
  await call(router.agents.update, { ...s.base, id: s.agent.id, toolIds: ["tool_mail"] }, { context: s.context });
  const runWhen = [{ argument: "to", operator: "endsWith", value: "@acme.test" }];
  const input = { agentId: s.agent.id, toolId: "tool_mail", action: "send" };
  expect(await s.propose([{ tool: "agents_set_tool_limits", input: { ...input, runWhen, neverWhen: [] } }])).toMatchObject({ ok: false });
  expect(await s.tool("agents_set_tool_limits", { ...input, runWhen, neverWhen: [] })).toMatchObject({ ok: false });
  const beside = { ...input, permission: "ask", runWhen, limits: { runWhen, neverWhen: [] } };
  const proposed = await s.propose([{ tool: "agents_set_tool_permission", input: beside }]);
  if (proposed.ok) {
    await s.settle(s.idOf(proposed), "approved");
    await s.tool("agents_set_tool_permission", beside);
  }
  const [listed] = await call(router.agents.toolAsk, { id: s.agent.id }, { context: s.context });
  expect(listed!.actions[0]).toMatchObject({ permission: "ask", limits: { runWhen: [], neverWhen: [], ended: null } });
});

test("an earlier permission change keeps Off for an action missing from discovery", async () => {
  const s = await setup();
  const listed = ["read", "send"].map((name) => ({ name, description: name, inputSchema: {} }));
  await s.context.db.insert(toolsTable).values({
    id: "tool_mail",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Mail",
    kind: "http",
    url: "https://mail.example.com/mcp",
    transport: "streamable-http",
    actions: listed,
  });
  const input = { ...s.base, id: s.agent.id, toolIds: ["tool_mail"] };
  await call(router.agents.update, input, { context: s.context });
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: "tool_mail", action: "send", permission: "off" }, { context: s.context });
  await s.context.db
    .update(toolsTable)
    .set({ actions: listed.slice(0, 1) })
    .where(eq(toolsTable.id, "tool_mail"));
  expect(
    await s.propose([
      { tool: "agents_set_tool_permission", input: { agentId: s.agent.id, toolId: "tool_mail", action: "read", permission: "run" } },
      { tool: "agents_update", input: { ...input, toolPermissions: [{ toolId: "tool_mail", unasked: ["send"] }] } },
    ]),
  ).toMatchObject({ ok: false, error: expect.stringContaining("disabled") });
});

test("workspace availability filters proposals and invalidates previously reviewed grants", async () => {
  const s = await setup();
  await s.context.db.insert(toolsTable).values({
    id: "tool_mail",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Mail",
    kind: "http",
    url: "https://mail.example.test/mcp",
    transport: "streamable-http",
    actions: [{ name: "send", description: "Send", inputSchema: {} }],
  });
  const input = { ...s.newAgent, toolIds: ["tool_mail"], toolPermissions: [{ toolId: "tool_mail", unasked: ["send"] }] };
  const id = s.idOf(await s.propose([{ tool: "agents_create", input }]));
  await s.settle(id, "approved");
  await call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "send", enabled: false }, { context: s.context });
  expect(await s.tool("agents_create", input)).toMatchObject({ ok: false });
  expect(await s.propose([{ tool: "agents_create", input }])).toMatchObject({ ok: false, error: expect.stringContaining("disabled workspace-wide") });
  expect(
    await s.propose([{ tool: "agents_set_tool_permission", input: { agentId: s.agent.id, toolId: "tool_mail", action: "send", permission: "run" } }]),
  ).toMatchObject({ ok: false, error: expect.stringContaining("disabled workspace-wide") });
  const masked = s.idOf(await s.propose([{ tool: "agents_create", input: { ...s.newAgent, toolIds: ["tool_mail"] } }]));
  expect((await proposalView(s.context.db, s.context.ownerId, masked))!.items[0]!.tools![0]!.runs).toEqual([]);
  expect(PLATFORM_TOOLS.some((t) => t.name === "tools_set_action_enabled")).toBe(false);
});

test("Stem proposes a plugin's install with a pick: approved, it makes the plugin's elements; a commit pushed meanwhile refuses it", async () => {
  const s = await setup();
  await s.onCloud();
  Object.assign(s.context, { gitFileUrls: true });
  const fx = lawFirmMarket();
  onTestFinished(() => fx.remove());
  const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: s.context });
  const entry = { marketplaceId: market.id, entryName: "law-firm" };
  const shown = (await s.tool("plugins_preview", entry)) as { ok: true; output: { reviewed: string } };
  const install = {
    ...entry,
    reviewed: shown.output.reviewed,
    skills: ["legal-research"],
    setup: { primitives: ["Clients", "Matters", "Research"], agents: [{ name: "Matter upkeep", harnessId: s.harness.id }] },
  };
  // Outside a proposal, it is refused.
  expect(((await s.tool("plugins_install", install)) as { error: string }).error).toMatch(NEEDS);
  // A token from another read is refused when proposed: the owner would read rights it doesn't bind.
  expect(await s.propose([{ tool: "plugins_install", input: { ...install, reviewed: "f".repeat(64) } }])).toMatchObject({
    ok: false,
    error: expect.stringContaining("changed since you read it"),
  });
  const id = s.idOf(await s.propose([{ tool: "plugins_install", input: install }]));
  // What the owner reads: each agent's rights, read by the server when proposed; consultMode or escalateMode auto with no entries is a grant too.
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items[0]!.shown).toMatchObject({
    agents: [{ name: "Matter upkeep", bundles: ["data"], tables: ["Matters"], consultMode: "auto", consults: [], escalateMode: "auto", preferAgents: false }],
  });
  await s.settle(id, "approved");
  const applied = await s.tool("proposal_apply", { proposalId: id });
  expect(applied).toMatchObject({ ok: true });
  const [plugin] = await s.context.db.select().from(pluginsTable);
  const [upkeep] = await s.context.db.select().from(agents).where(eq(agents.name, "Matter upkeep"));
  expect(upkeep).toMatchObject({ pluginId: plugin!.id, pluginComponent: "Matter upkeep" });
  expect((await s.context.db.select().from(tablesTable)).map((t) => t.pluginId)).toEqual([plugin!.id, plugin!.id, plugin!.id]);

  // Another workspace's turn: the plugin changes between the proposal and its approval.
  await removePlugin(s.context, plugin!.id);
  const again = (await s.tool("plugins_preview", entry)) as { ok: true; output: { reviewed: string } };
  const second = s.idOf(await s.propose([{ tool: "plugins_install", input: { ...install, reviewed: again.output.reviewed } }]));
  const upkeepFile = lawFirm()["com.dispand/agents/matter-upkeep.md"]!;
  fx.plugin.commit({ "com.dispand/agents/matter-upkeep.md": `${upkeepFile}\nMind the deadlines.\n` });
  await s.settle(second, "approved");
  expect(await s.tool("proposal_apply", { proposalId: second })).toMatchObject({
    output: { items: [{ outcome: "refused", error: expect.stringContaining("changed since you reviewed it") }] },
  });
  expect(await s.context.db.select().from(pluginsTable)).toEqual([]);
  // Servers and native installs are the owner's: refused even approved.
  const fresh = (await s.tool("plugins_preview", entry)) as { ok: true; output: { reviewed: string } };
  const third = s.idOf(await s.propose([{ tool: "plugins_install", input: { ...entry, reviewed: fresh.output.reviewed, nativeInstall: true } }]));
  await s.settle(third, "approved");
  expect(await s.tool("proposal_apply", { proposalId: third })).toMatchObject({
    output: { items: [{ outcome: "refused", error: expect.stringContaining("owner's to add") }] },
  });
  // Its setup may reach any table: a Job on some tables can't propose it.
  const table = await call(router.tables.create, { name: "Notes" }, { context: s.context });
  await call(router.agents.update, { ...s.base, id: s.agent.id, bundles: ["configure"], dataTables: [table.id] }, { context: s.context });
  expect(await s.propose([{ tool: "plugins_install", input: { ...install, reviewed: fresh.output.reviewed } }])).toMatchObject({
    ok: false,
    error: expect.stringContaining("Not found"),
  });
});

test("an agent adds a marketplace or a skill site only on an approved item: read only after the owner's yes, once, and at the address approved", async () => {
  const s = await setup();
  await s.onCloud();
  Object.assign(s.context, { gitFileUrls: true });
  const repo = fixtureRepo({ "skills/plain-words/SKILL.md": skillMd("plain-words") });
  const other = fixtureRepo({ "skills/loud-words/SKILL.md": skillMd("loud-words") });
  onTestFinished(() => {
    repo.remove();
    other.remove();
  });
  const site = "https://skills.example";
  const asked = fakeSite({
    [`${site}/.well-known/skills/index.json`]: JSON.stringify({ skills: [{ name: "greet", description: "Greets.", files: ["SKILL.md"] }] }),
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const added = async () =>
    (await s.context.db.select({ url: marketplaces.url }).from(marketplaces).where(eq(marketplaces.builtIn, false))).map((m) => m.url).sort();
  const git = { url: repo.url };
  const skills = { url: site, kind: "well-known" };
  // Unapproved: refused, and nothing is added.
  for (const input of [git, skills]) expect(((await s.tool("marketplaces_add", input)) as { error: string }).error).toMatch(NEEDS);
  // An address that isn't https, or that holds credentials, is refused when proposed.
  expect(await s.propose([{ tool: "marketplaces_add", input: { url: "http://skills.example", kind: "well-known" } }])).toMatchObject({
    ok: false,
    error: expect.stringContaining("https://"),
  });
  expect(await s.propose([{ tool: "marketplaces_add", input: { url: "http://example.com/plugins.git" } }])).toMatchObject({
    ok: false,
    error: expect.stringContaining("https://"),
  });
  expect(await s.propose([{ tool: "marketplaces_add", input: { url: "https://user:pass@example.com/plugins.git" } }])).toMatchObject({
    ok: false,
    error: expect.stringContaining("credentials"),
  });
  const id = s.idOf(
    await s.propose([
      { tool: "marketplaces_add", input: git },
      { tool: "marketplaces_add", input: skills },
    ]),
  );
  // The owner reads each address as it will be read, and nothing was fetched for it.
  expect((await proposalView(s.context.db, s.context.ownerId, id))!.items.map((i) => i.shown)).toEqual([
    { url: repo.url },
    { url: `${site}/.well-known/skills/index.json` },
  ]);
  expect(asked).toEqual([]);
  await s.settle(id, "approved");
  // Another address, or the same as the other kind, gets nothing from the approval.
  expect(((await s.tool("marketplaces_add", { url: other.url })) as { error: string }).error).toMatch(NEEDS);
  expect(((await s.tool("marketplaces_add", { url: "https://elsewhere.example", kind: "well-known" })) as { error: string }).error).toMatch(NEEDS);
  expect(((await s.tool("marketplaces_add", { url: repo.url, kind: "well-known" })) as { error: string }).error).toMatch(NEEDS);
  expect(await added()).toEqual([]);
  // The approved ones run, once each.
  expect(await s.tool("marketplaces_add", git)).toMatchObject({ ok: true, output: { url: repo.url, kind: "skill-repo" } });
  expect(await s.tool("marketplaces_add", skills)).toMatchObject({ ok: true, output: { kind: "well-known", plugins: 1 } });
  for (const input of [git, skills]) expect(((await s.tool("marketplaces_add", input)) as { error: string }).error).toMatch(NEEDS);
  expect(await added()).toEqual([`${site}/.well-known/skills/index.json`, repo.url].sort());
  // Audited as the marketplace it made.
  const calls = (await s.context.db.select().from(audit).where(eq(audit.jobId, s.job.runId))).filter(
    (r) => r.action === "platform.call" && r.result === "ok" && (r.details as { tool?: string }).tool === "marketplaces_add",
  );
  expect(calls.map((r) => r.resourceType)).toEqual(["marketplace", "marketplace"]);
});

test("a poll trigger's tool is named in the view", async () => {
  const s = await setup();
  await s.context.db.insert(toolsTable).values({
    id: "tool_mail",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Mail",
    kind: "http",
    url: "https://mail.example.com/mcp",
    transport: "streamable-http",
  });
  const input = { agentId: s.agent.id, name: "New mail", config: { kind: "poll", toolId: "tool_mail", action: "search", idPath: "id" } };
  const view = await itemsView(s.context.db, s.context.workspaceId, [{ tool: "triggers_create", input }] as never, { userId: s.context.ownerId });
  expect(view.names.tool_mail).toMatchObject({ kind: "tool", name: "Mail" });
});

test("a harness's detail is a whole sentence by what is known of it", () => {
  expect([
    harnessDetail("codex", null, null),
    harnessDetail("codex", null, "plan"),
    harnessDetail("codex", "Mac", null),
    harnessDetail("codex", "Mac", "plan"),
  ]).toEqual([
    { text: "codex" },
    { key: "harness.detail.mode", values: { kind: "codex", mode: "plan" } },
    { key: "harness.detail.onRunner", values: { kind: "codex", runner: "Mac", mode: "" } },
    { key: "harness.detail.both", values: { kind: "codex", runner: "Mac", mode: "plan" } },
  ]);
});

test("an agent update's view carries the fields it gives as they stand now, and names their ids", async () => {
  const s = await setup();
  const update = { ...s.newAgent, id: s.agent.id, systemPrompt: "Be brief.", toolIds: [] };
  const id = s.idOf(await s.propose([{ tool: "agents_update", input: update }]));
  const view = await proposalView(s.context.db, s.context.ownerId, id);
  expect(view!.items[0]!.before).toMatchObject({ name: "Builder", harnessId: s.harness.id, systemPrompt: "", dataTables: "all" });
  expect(view!.names[s.harness.id]?.name).toBe("Claude");
});

test("proposals › switching an agent to auto shows the mode it has now beside it", async () => {
  const s = await setup();
  const id = s.idOf(await s.propose([{ tool: "agents_update", input: { ...s.newAgent, id: s.agent.id, consultMode: "auto" } }]));
  const view = await proposalView(s.context.db, s.context.ownerId, id);
  expect(view!.items[0]!.before).toMatchObject({ consultMode: "disabled" });
  expect(view!.items[0]!.input).toMatchObject({ consultMode: "auto" });
});

test.each(["allow", "deny"] as const)("run snapshots retain proposal scope after %s", async (decision) => {
  const s = await setup();
  const input = { name: "Matters" };
  const id = s.idOf(await s.propose([{ tool: "tables_create", input }]));
  const questionId = await s.ask({ message: "Create Matters", proposal: id });
  await s.answer(questionId, decision);
  const run = await call(router.runs.get, { runId: s.job.runId }, { context: s.context });
  expect(run.questions.find((q) => q.id === questionId)?.proposal?.items[0]?.input).toEqual(input);
});

test("once its Job's content is swept, a proposal decided, asked or never asked holds no row value, and the Inbox still lists it", async () => {
  const s = await setup(["configure", "data"]);
  const table = await call(router.tables.create, { name: "Clients" }, { context: s.context });
  const field = (await call(router.tables.get, { id: table.id }, { context: s.context })).fields[0]!.id;
  const row = [{ tool: "rows_create", input: { tableId: table.id, values: { [field]: "sentinel-value" } } }];
  const [approved, asked, draft] = [s.idOf(await s.propose(row)), s.idOf(await s.propose(row)), s.idOf(await s.propose(row))];
  const q = await s.ask({ message: "Add sentinel-value?", proposal: approved });
  await s.answer(q, "allow");
  await s.ask({ message: "And sentinel-value again?", proposal: asked });
  await s.context.engine.stopRun(s.job.runId);
  expect(await Promise.all([approved, asked, draft].map(s.statusOf))).toEqual(["approved", "draft", "draft"]);
  expect((await sweepContent(s.context.db, new Date(Date.now() + 91 * 24 * 60 * 60_000))).runs).toBe(1);
  const stored = [await s.context.db.select().from(proposals), await s.context.db.select().from(questions)];
  expect(JSON.stringify(stored)).not.toContain("sentinel-value");
  const item = (await call(router.questions.list, { status: "all" }, { context: s.context })).find((i) => i.id === q)!;
  expect(item).toMatchObject({ status: "answered", answer: { kind: "permission", decision: "allow" } });
  expect(item.proposal).toMatchObject({
    status: "approved",
    items: [{ tool: "rows_create", input: { tableId: table.id }, contentRemoved: true }],
    names: { [table.id]: { kind: "table", name: "Clients" } },
  });
});

test("an agent update that moves it to another harness shows that its model and effort are cleared", async () => {
  const s = await setup();
  const { context } = s;
  const pinned = await call(router.agents.create, { ...s.base, name: "Cheap", model: "haiku", effort: "low" }, { context });
  const other = asCli(
    await call(router.harnesses.create, { name: "Other", runnerId: s.harness.runnerId, kind: "claude-code", permissionMode: "default" }, { context }),
  );
  const update = (harnessId: string) => ({
    tool: "agents_update",
    input: { ...s.base, id: pinned.id, harnessId, systemPrompt: "New", skillPackageIds: [], toolIds: [] },
  });
  const [moved, kept] = (await itemsView(context.db, context.workspaceId, [update(other.id), update(s.harness.id)] as never, { userId: context.ownerId }))
    .items;
  expect(moved).toMatchObject({ input: { model: null, effort: null }, before: { model: "haiku", effort: "low" } });
  // On the same harness, what it leaves out stays, and the card says nothing of it.
  expect(kept!.input).not.toHaveProperty("model");
  expect(kept!.before).not.toHaveProperty("model");
});
