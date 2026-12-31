import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agentTables, artifacts, messages, pages, pageVersions, proposals, questions, runs, triggers as triggersTable, widgets } from "../db/schema.ts";
import { say } from "../messages/index.ts";
import { itemsView } from "../platform/proposals.ts";
import { setAccess } from "../access/test-support.ts";
import { router } from "../rpc/router.ts";
import { approveAs, jobIdentity, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { callPlatformTool } from "../platform/call.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { HIDDEN_TABLE } from "./fields.ts";

// What names a table only managers open: to anyone else it exists, without the table's name or what it holds; only a manager
// makes it name such a table, changes it or deletes it, whoever made it; and marking the table keeps it all.

type Ctx = Awaited<ReturnType<typeof ownerContext>>;
const LOCKED = { code: "FORBIDDEN", data: say("data.table.managersOnlyUse") };

/** Salaries, and what names it: an agent, its trigger on each new row, a workflow with a data step, a built page, a link field. */
async function setup() {
  const owner = await ownerContext();
  const people = { member: await personContext(owner, "mem", "member"), manager: await personContext(owner, "man", "manager") };
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "CLI", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const salaries = await call(router.tables.create, { name: "Salaries" }, { context: owner });
  await call(router.tables.setPrimitive, { id: salaries.id, primitive: true }, { context: owner });
  const clients = await call(router.tables.create, { name: "Clients" }, { context: owner });
  const nameId = salaries.fields[0]!.id;
  const agentInput = (name: string, dataTables: "all" | string[]) => ({
    name,
    harnessId: harness.id,
    systemPrompt: "",
    skillPackageIds: [],
    toolIds: [],
    bundles: ["data" as const],
    dataTables,
  });
  const clerk = await call(router.agents.create, agentInput("Clerk", [salaries.id]), { context: people.member });
  const other = await call(router.agents.create, agentInput("Other", [clients.id]), { context: people.member });
  const watching = (tableId: string) => ({ kind: "primitive" as const, tableId, operations: ["created" as const] });
  const trigger = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "New pay", instructions: "Check it.", config: watching(salaries.id) },
    { context: people.member },
  );
  const button = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: people.member },
  );
  const defOn = (tableId: string, fieldId: string): WorkflowDef => ({
    trigger: { type: "manual", field: { id: "start", key: "start", type: "button", label: "Start" } },
    steps: [
      {
        id: "write",
        key: "write",
        type: "data",
        name: "Write",
        tableId,
        action: "create-row",
        inputs: [{ fieldId, source: { type: "value", value: "Boss earns 9" } }],
      } as never,
    ],
    edges: [{ from: "start", to: "write" }],
  });
  const def = defOn(salaries.id, nameId);
  const workflow = await call(router.workflows.save, { name: "Payday", def }, { context: people.member });
  const runs = (agentId: string): WorkflowDef => ({
    ...def,
    steps: [{ id: "ask", key: "ask", type: "agent", name: "Ask", agentId, prompt: "Go" } as never],
    edges: [{ from: "start", to: "ask" }],
  });
  await owner.db.insert(pages).values({ id: "page_pay", workspaceId: owner.workspaceId, title: "Payroll", access: "workspace" });
  await owner.db.insert(pageVersions).values([
    { pageId: "page_pay", version: 1, code: "<p>old</p>", powers: { read: [clients.id] }, agentId: clerk.id, approvedBy: owner.ownerId },
    { pageId: "page_pay", version: 2, code: "<p>Boss earns 9</p>", powers: { read: [salaries.id] }, agentId: clerk.id, approvedBy: owner.ownerId },
  ]);
  const link = await call(
    router.fields.create,
    { tableId: clients.id, name: "Payer", type: "reference", referencesTableId: salaries.id },
    { context: people.member },
  );
  const mark = (managersOnly: boolean) => call(router.tables.setManagersOnly, { id: salaries.id, managersOnly }, { context: owner });
  return { owner, ...people, harness, salaries, clients, nameId, agentInput, clerk, other, watching, trigger, button, defOn, def, runs, workflow, link, mark };
}

test("managers only › marking a table keeps all that names it, and answers what does", async () => {
  const s = await setup();
  const { uses } = await s.mark(true);
  expect(uses).toEqual({
    privateWorkflows: 0,
    agents: [{ id: s.clerk.id, name: "Clerk" }],
    triggers: [{ id: s.trigger.id, name: "New pay", agentId: s.clerk.id }],
    workflows: [{ id: s.workflow.id, name: "Payday", steps: [{ id: "write", name: "Write" }] }],
    pages: [{ id: "page_pay", name: "Payroll" }],
    fields: [{ id: s.link.id, name: "Payer", tableId: s.clients.id, table: "Clients" }],
  });
  expect(await s.owner.db.select().from(agentTables).where(eq(agentTables.tableId, s.salaries.id))).toHaveLength(1);
  expect((await call(router.triggers.get, { id: s.trigger.id }, { context: s.manager })).config).toMatchObject({ tableId: s.salaries.id });
});

test("managers only › a trigger and a workflow that name it say so to a member, without the table, its fields or what a step writes", async () => {
  const s = await setup();
  const fields = [s.nameId];
  await s.owner.db
    .update(triggersTable)
    .set({ config: { kind: "primitive", tableId: s.salaries.id, operations: ["updated"], fields } })
    .where(eq(triggersTable.id, s.trigger.id));
  await s.mark(true);
  const hidden = { kind: "primitive", tableId: HIDDEN_TABLE, operations: ["updated"] };
  expect((await call(router.triggers.get, { id: s.trigger.id }, { context: s.member })).config).toEqual(hidden);
  const listed = await call(router.triggers.list, { agentId: s.clerk.id }, { context: s.member });
  expect(listed.find((t) => t.id === s.trigger.id)!.config).toEqual(hidden);
  const read = async (context: Ctx, version?: number) => (await call(router.workflows.get, { id: s.workflow.id, version }, { context })).def;
  for (const def of [await read(s.member), await read(s.member, 1)]) {
    expect(def.steps[0]).toMatchObject({ name: "Write", tableId: HIDDEN_TABLE, inputs: [{ source: { type: "value", value: "" } }] });
    for (const named of [s.salaries.id, "Boss"]) expect(JSON.stringify(def)).not.toContain(named);
  }
  expect(await read(s.manager)).toEqual(s.def);
});

test("managers only › only a manager gives it: an agent, a trigger, a workflow step, a widget, a page's version", async () => {
  const s = await setup();
  await s.mark(true);
  const free = await call(router.agents.create, s.agentInput("Free", "all"), { context: s.member });
  const page = await call(router.pages.create, { title: "Mine" }, { context: s.member });
  const managers = await call(router.pages.create, { title: "Theirs" }, { context: s.manager });
  await s.owner.db
    .insert(pageVersions)
    .values({ pageId: "page_pay", version: 3, code: "<p>3</p>", powers: {}, agentId: s.clerk.id, approvedBy: s.owner.ownerId });
  const grid = (pageId: string) => ({ pageId, type: "grid" as const, tableId: s.salaries.id, config: { fieldIds: [s.nameId] } });
  const given: [string, (context: Ctx) => Promise<unknown>][] = [
    ["data.table.managersOnlyAgent", (context) => call(router.agents.create, s.agentInput("New", [s.salaries.id]), { context })],
    ["data.table.managersOnlyAgent", (context) => call(router.agents.update, { id: free.id, ...s.agentInput("Free", [s.salaries.id]) }, { context })],
    [
      "data.table.managersOnlyTrigger",
      (context) => call(router.triggers.create, { agentId: s.other.id, name: "T", instructions: "x", config: s.watching(s.salaries.id) }, { context }),
    ],
    ["data.table.managersOnlyWorkflow", (context) => call(router.workflows.save, { name: "New", def: s.def }, { context })],
    ["data.table.managersOnlyPage", (context) => call(router.widgets.create, grid(context === s.member ? page.id : managers.id), { context })],
    ["data.table.managersOnlyPage", (context) => call(router.pages.restore, { id: "page_pay", version: 2, latest: 3 }, { context })],
  ];
  for (const [key, save] of given) {
    await expect(save(s.member), key).rejects.toMatchObject({ code: "FORBIDDEN", data: say(key as "data.table.managersOnlyAgent") });
    // A trigger is refused for what its agent may read, never for who asks.
    if (key === "data.table.managersOnlyTrigger") await expect(save(s.manager)).rejects.toMatchObject({ data: say("triggers.cantReadTable") });
    else await save(s.manager);
  }
});

test("managers only › what reaches it is a manager's to change and delete, whoever made it, and a member's again once it opens", async () => {
  const s = await setup();
  await s.mark(true);
  const onAgent = await call(router.workflows.save, { name: "Runs Clerk", def: s.runs(s.clerk.id) }, { context: s.manager });
  const spare = await call(router.agents.create, s.agentInput("Spare", [s.salaries.id]), { context: s.manager });
  const clerk = { id: s.clerk.id, ...s.agentInput("Clerk", [s.clients.id]) };
  const acts: [string, unknown, unknown][] = [
    ["agents.update", router.agents.update, clerk],
    ["agents.removeCliRule", router.agents.removeCliRule, { id: s.clerk.id, cli: "claude-code", rule: "Bash" }],
    ["agents.setToolPermission", router.agents.setToolPermission, { agentId: s.clerk.id, toolId: "tool_x", action: "x", permission: "off" }],
    ["agents.delete", router.agents.delete, { id: spare.id }],
    ["triggers.create", router.triggers.create, { agentId: s.clerk.id, name: "More", instructions: "x", config: { kind: "manual", placement: "button" } }],
    // One that watches nothing: its agent names the table.
    ["triggers.update", router.triggers.update, { id: s.button.id, name: "Went" }],
    ["triggers.update", router.triggers.update, { id: s.trigger.id, enabled: false }],
    ["triggers.replaceUrl", router.triggers.replaceUrl, { id: s.button.id }],
    ["triggers.setSignature", router.triggers.setSignature, { id: s.button.id, preset: null }],
    ["triggers.delete", router.triggers.delete, { id: s.trigger.id }],
    ["workflows.update", router.workflows.update, { id: s.workflow.id, name: "Mine", def: s.runs(s.other.id) }],
    ["workflows.setScheduleEnabled", router.workflows.setScheduleEnabled, { id: s.workflow.id, enabled: false }],
    ["workflows.delete", router.workflows.delete, { id: s.workflow.id }],
    ["workflows.update", router.workflows.update, { id: onAgent.id, name: "Mine", def: s.runs(s.other.id) }],
    ["workflows.save", router.workflows.save, { name: "New", def: s.runs(s.clerk.id) }],
    ["workflows.delete", router.workflows.delete, { id: onAgent.id }],
  ];
  for (const [name, procedure, input] of acts)
    await expect(call(procedure as never, input as never, { context: s.member }), name).rejects.toMatchObject(LOCKED);
  // Who opens it is a change of it too.
  await expect(setAccess(s.member, "workflow", s.workflow.id, "private"), "access.set").rejects.toMatchObject(LOCKED);
  await call(router.triggers.update, { id: s.button.id, name: "Went" }, { context: s.manager });
  await call(router.triggers.delete, { id: s.trigger.id }, { context: s.manager });
  await call(router.workflows.delete, { id: onAgent.id }, { context: s.manager });
  // It is still listed, by its own name.
  expect((await call(router.agents.list, undefined, { context: s.member })).map((a) => a.name)).toContain("Clerk");
  await s.mark(false);
  await call(router.workflows.delete, { id: s.workflow.id }, { context: s.member });
  await call(router.agents.update, clerk, { context: s.member });
});

test("managers only › a built page that names it opens for managers alone, and answers nobody else's call", async () => {
  const s = await setup();
  const widgetPage = await call(router.pages.create, { title: "Mine" }, { context: s.member });
  await call(router.widgets.create, { pageId: widgetPage.id, type: "table", tableId: s.salaries.id, config: { fieldIds: [s.nameId] } }, { context: s.member });
  await s.mark(true);
  const page = (context: Ctx) => call(router.pages.get, { id: "page_pay" }, { context });
  expect((await page(s.member)).built).toEqual({ version: 2, code: "", tableGone: false, managersOnly: true });
  expect((await page(s.manager)).built).toEqual({ version: 2, code: "<p>Boss earns 9</p>", tableGone: false });
  const use = (context: Ctx, name = "rows_list", input: object = { tableId: s.salaries.id }) =>
    call(router.pages.use, { id: "page_pay", version: 2, call: name, input: input as never }, { context });
  await expect(use(s.member)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(use(s.member, "tables_list", {})).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await use(s.manager)).toMatchObject({ total: 0 });
  // A widget of the person's own page keeps its place, without the name it took from the table.
  const own = await call(router.pages.get, { id: widgetPage.id }, { context: s.member });
  expect(own.widgets).toMatchObject([{ title: "", tableId: HIDDEN_TABLE, managersOnly: true, config: { fieldIds: [] } }]);
  const [widget] = await s.owner.db.select().from(widgets);
  const change = { id: widget!.id, config: { fieldIds: [s.nameId] } };
  await expect(call(router.widgets.update, change, { context: s.member })).rejects.toMatchObject({ data: say("data.table.managersOnlyPage") });
  await call(router.widgets.delete, { id: widget!.id }, { context: s.member });
});

test('managers only › a page on "all" tables reaches none of them, even for a manager', async () => {
  const s = await setup();
  await s.mark(true);
  await s.owner.db.insert(pages).values({ id: "page_all", workspaceId: s.owner.workspaceId, title: "All", access: "workspace" });
  await s.owner.db
    .insert(pageVersions)
    .values({ pageId: "page_all", version: 1, code: "", powers: { read: "all" }, agentId: s.clerk.id, approvedBy: s.owner.ownerId });
  const secret = await call(router.rows.create, { tableId: s.salaries.id, values: { [s.nameId]: "Boss earns 9" } }, { context: s.owner });
  await call(router.rows.create, { tableId: s.clients.id, values: { [s.link.id]: secret.id } }, { context: s.owner });
  const use = (context: Ctx, name: string, input: object) =>
    call(router.pages.use, { id: "page_all", version: 1, call: name, input: input as never }, { context });
  for (const context of [s.member, s.manager]) {
    expect(await use(context, "tables_list", {})).toMatchObject([{ name: "Clients" }]);
    expect(await use(context, "rows_list", { tableId: s.clients.id })).toMatchObject({ references: {} });
    // As an id of nothing.
    const answers = [];
    for (const [name, input] of [
      ["tables_get", { id: s.salaries.id }],
      ["tables_get", { id: "tbl_none" }],
      ["rows_get", { id: secret.id }],
      ["rows_get", { id: "row_none" }],
    ] as const)
      answers.push(await use(context, name, input).catch((e: { code: string; data: unknown }) => ({ code: e.code, data: e.data })));
    expect(new Set(answers.map((a) => JSON.stringify(a))).size, JSON.stringify(answers)).toBe(1);
    expect(answers[0]).toMatchObject({ code: "FORBIDDEN" });
  }
});

test("managers only › its memory is a manager's to read and write", async () => {
  const s = await setup();
  const where = { scope: "table" as const, tableId: s.salaries.id };
  const entry = { path: "pay.md", name: "Pay day", description: "When", type: "fact" as const, body: "The 25th" };
  const { id } = await call(router.memories.write, { where, entry }, { context: s.member });
  await s.mark(true);
  for (const [procedure, input] of [
    [router.memories.list, where],
    [router.memories.write, { where, entry }],
    [router.memories.accept, { id, revision: 1 }],
    [router.memories.revert, { id }],
    [router.memories.restore, { id }],
    [router.memories.remove, { id }],
  ] as const)
    await expect(call(procedure as never, input as never, { context: s.member }), JSON.stringify(input)).rejects.toMatchObject({
      code: "NOT_FOUND",
      data: say("memory.notFound"),
    });
  expect((await call(router.memories.list, where, { context: s.manager })).entries).toMatchObject([{ body: "The 25th" }]);
  await call(router.memories.remove, { id }, { context: s.manager });
});

test("managers only › a card says an item writes to it, and nothing else of it, to who can't open it", async () => {
  const s = await setup();
  const secret = await call(router.rows.create, { tableId: s.salaries.id, values: { [s.nameId]: "Boss earns 9" } }, { context: s.owner });
  await s.mark(true);
  const clientName = s.clients.fields[0]!.id;
  const items = [
    { tool: "rows_create", input: { tableId: s.salaries.id, values: { [s.nameId]: "Boss earns 8" } } },
    { tool: "rows_update", input: { id: secret.id, values: { [s.nameId]: "Boss earns 7" } } },
    { tool: "rows_delete", input: { ids: [secret.id] } },
    { tool: "fields_update", input: { id: s.nameId, name: "Boss" } },
    { tool: "tables_rename", input: { id: s.salaries.id, name: "Boss pay" } },
    { tool: "memory_add", input: { scope: "table", tableId: s.salaries.id, path: "a.md", name: "Boss", description: "Boss", type: "fact", body: "Boss" } },
    // Made before it was marked, and what follows on it.
    { tool: "tables_create", input: { name: "Boss table" }, usedAt: "2026-01-01T00:00:00Z", createdId: s.salaries.id },
    { tool: "rows_create", input: { tableId: { $item: 6 }, values: { Name: "Boss earns 6" } } },
    // On another table: a link to its row is a hidden one.
    { tool: "rows_create", input: { tableId: s.clients.id, values: { [clientName]: "Acme", [s.link.id]: secret.id } } },
    { tool: "workflows_save", input: { name: "W", def: s.def } },
    { tool: "triggers_create", input: { agentId: s.clerk.id, name: "T", config: s.watching(s.salaries.id) } },
  ];
  const view = (context: Ctx) => itemsView(s.owner.db, s.owner.workspaceId, items as never, { userId: context.ownerId });
  const shown = await view(s.member);
  expect(shown.items.map((i) => "managersOnly" in i)).toEqual([true, true, true, true, true, true, true, true, false, false, false]);
  expect(shown.items[0]).toMatchObject({ tool: "rows_create", input: { tableId: HIDDEN_TABLE }, managersOnly: true });
  for (const named of ["Boss", "Salaries", s.salaries.id]) expect(JSON.stringify(shown)).not.toContain(named);
  expect(shown.items[8]!.cells).toEqual([
    { field: "Name", value: "Acme" },
    { field: "Payer", value: secret.id, text: null, hidden: true },
  ]);
  expect(Object.values(shown.names).map((n) => n.name)).not.toContain("Salaries");
  const whole = await view(s.manager);
  expect(whole.items.some((i) => "managersOnly" in i)).toBe(false);
  expect(JSON.stringify(whole)).toContain("Boss earns 7");
  expect(whole.names[s.salaries.id]).toMatchObject({ name: "Salaries" });
});

test("managers only › a proposal a member holds tells neither the code of a page on it nor what an earlier item calls its fields", async () => {
  const s = await setup();
  const configurer = await call(router.agents.create, { ...s.agentInput("Setup", "all"), bundles: ["data", "configure"] }, { context: s.owner });
  const job = await jobIdentity(s.owner, configurer.id);
  const page = (id: string, tableId: string) => ({ tool: "pages_build", input: { artifactId: id, title: "Page", powers: { read: [tableId] } } });
  await s.owner.db.insert(messages).values({ id: "msg_pages", runId: job.runId, role: "assistant", text: "" });
  const artifact = { runId: job.runId, messageId: "msg_pages", title: "Page", format: "html" as const };
  await s.owner.db.insert(artifacts).values([
    { ...artifact, id: "art_pay", code: "<p>Boss earns 9</p>" },
    { ...artifact, id: "art_clients", code: "<p>Acme</p>" },
  ]);
  const clientName = s.clients.fields[0]!.id;
  const watching = (tableId: string, field: string) => ({
    tool: "triggers_create",
    input: { agentId: s.clerk.id, name: "T", instructions: "x", config: { kind: "primitive", tableId, operations: ["updated"], fields: [field] } },
  });
  const items = [
    page("art_pay", s.salaries.id),
    page("art_clients", s.clients.id),
    { tool: "fields_update", input: { id: s.nameId, name: "Boss" } },
    watching(s.salaries.id, s.nameId),
    { tool: "fields_update", input: { id: clientName, name: "Company" } },
    watching(s.clients.id, clientName),
  ];
  const proposal = { id: "prop_pay", ownerId: s.owner.ownerId, runId: job.runId, agentId: job.agentId, status: "asked", questionId: "q_pay" };
  await s.owner.db.insert(proposals).values({ ...proposal, items } as never);
  await s.owner.db.insert(questions).values({
    ...{ id: "q_pay", ownerId: s.owner.ownerId, runId: job.runId, addresseeId: "mem", status: "pending", placement: "notifications", kind: "approval" },
    ...{ proposalId: "prop_pay", payload: { kind: "permission", toolName: "request_approval", input: { proposal: "prop_pay" }, canAlwaysAllow: false } },
  } as never);
  const held = async () => {
    const card = (await call(router.questions.list, { status: "pending" }, { context: s.member })).find((q) => q.id === "q_pay")!.proposal!;
    return { text: JSON.stringify(card), items: card.items as { code?: string; fieldNames?: Record<string, string> }[] };
  };
  const open = await held();
  expect(open.items[0]!.code).toBe("<p>Boss earns 9</p>");
  expect(open.items[3]!.fieldNames).toEqual({ [s.nameId]: "Boss" });
  await s.mark(true);
  const closed = await held();
  expect(closed.items[0]).not.toHaveProperty("code");
  expect(closed.items[3]).not.toHaveProperty("fieldNames");
  expect(closed.text).not.toMatch(/Boss|Salaries/);
  // What is on another table reads as before.
  expect(closed.items[1]!.code).toBe("<p>Acme</p>");
  expect(closed.items[5]!.fieldNames).toEqual({ [clientName]: "Company" });
});

test("managers only › an agent's change of what reaches it is its approver's act, and no Job's own", async () => {
  const s = await setup();
  await s.mark(true);
  const configurer = await call(router.agents.create, { ...s.agentInput("Setup", "all"), bundles: ["data", "configure"] }, { context: s.owner });
  const job = await jobIdentity(s.member, configurer.id);
  const input = { id: s.button.id, name: "Went" };
  const propose = async () => {
    const made = await callPlatformTool(s.owner, job, "propose", { outcome: "Renamed", difference: "Its name.", items: [{ tool: "triggers_update", input }] });
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    return (made as { output: { proposalId: string } }).output.proposalId;
  };
  const [byMember, byManager] = [await propose(), await propose()];
  await approveAs(s.owner.db, byMember, "mem");
  const apply = async (proposalId: string) => JSON.stringify(await callPlatformTool(s.owner, job, "proposal_apply", { proposalId }));
  expect(await apply(byMember)).toContain("Only a manager can change this");
  await approveAs(s.owner.db, byManager, "man");
  expect(await apply(byManager)).toContain("Every item is made.");
});

test("managers only › a workflow that can't start for a step on it says so to a member without the table's name", async () => {
  const s = await setup();
  const pay = await call(router.fields.create, { tableId: s.salaries.id, name: "Pay", type: "text" }, { context: s.owner });
  await call(router.workflows.update, { id: s.workflow.id, name: "Payday", def: s.defOn(s.salaries.id, pay.id) }, { context: s.owner });
  await call(router.fields.delete, { id: pay.id }, { context: s.owner });
  await s.mark(true);
  const start = (context: Ctx) => call(router.runs.start, { workflowId: s.workflow.id }, { context });
  await expect(start(s.member)).rejects.toMatchObject(LOCKED);
  await expect(start(s.manager)).rejects.toMatchObject({ data: say("workflows.issue.inputFieldGone", { table: "Salaries" }) });
});

test("managers only › a skill of an agent that names it is a manager's to change and delete", async () => {
  const s = await setup();
  const fields = { name: "payroll", description: "Pays", instructions: "Pay them.", requiredToolIds: [] };
  const { packageId } = await call(router.skills.create, fields, { context: s.member });
  const enabled = (dataTables: string[]) =>
    call(router.agents.update, { ...s.agentInput("Clerk", dataTables), id: s.clerk.id, skillPackageIds: [packageId] }, { context: s.owner });
  const update = (context: Ctx, instructions: string) => call(router.skills.update, { packageId, ...fields, instructions }, { context });
  await enabled([s.salaries.id]);
  await update(s.member, "Pay them soon.");
  await s.mark(true);
  await expect(update(s.member, "Tell everyone.")).rejects.toMatchObject(LOCKED);
  await expect(call(router.skills.delete, { packageId }, { context: s.member })).rejects.toMatchObject(LOCKED);
  await update(s.manager, "Pay them now.");
  // Read at each save: once the agent no longer names it, it is everyone's again.
  await enabled([s.clients.id]);
  await update(s.member, "Pay them later.");
});

test("managers only › a field gone from an open table closes no item that says which table it is on; gone with its table, it does", async () => {
  const s = await setup();
  const [kept] = s.clients.fields;
  const gone = await call(router.fields.create, { tableId: s.clients.id, name: "Phone", type: "text" }, { context: s.owner });
  const acme = await call(router.rows.create, { tableId: s.clients.id, values: { [kept!.id]: "Acme" } }, { context: s.owner });
  await call(router.fields.delete, { id: gone.id }, { context: s.owner });
  const values = { [gone.id]: "555" };
  const items = [
    { tool: "fields_reorder", input: { tableId: s.clients.id, fieldIds: [gone.id, kept!.id] } },
    { tool: "rows_create", input: { tableId: s.clients.id, values } },
    { tool: "rows_update", input: { id: acme.id, values } },
    // Nothing says which table these were on: it may have been deleted, its mark with it.
    { tool: "fields_update", input: { id: gone.id, name: "Mobile" } },
    { tool: "rows_update", input: { id: "row_gone", values } },
  ];
  const view = async (context: Ctx) => (await itemsView(s.owner.db, s.owner.workspaceId, items as never, { userId: context.ownerId })).items;
  const shown = await view(s.member);
  expect(shown.map((i) => "managersOnly" in i)).toEqual([false, false, false, true, true]);
  expect(shown.slice(0, 3).map((i) => i.input)).toEqual(items.slice(0, 3).map((i) => i.input));
  // The table marked, they close as before.
  await call(router.tables.setManagersOnly, { id: s.clients.id, managersOnly: true }, { context: s.owner });
  expect((await view(s.member)).every((i) => "managersOnly" in i)).toBe(true);
});

test("managers only › once it is deleted, what still names it tells a member no more than before, and a manager all of it", async () => {
  const s = await setup();
  await s.mark(true);
  // Its workflow goes on to another table: the version its past runs started on still names it.
  await s.owner.db.insert(runs).values({
    ...{ id: "run_payday_v1", workspaceId: s.owner.workspaceId, ownerId: s.manager.ownerId, source: "workflow" as const },
    ...{ workflowId: s.workflow.id, version: 1, status: "succeeded" as const, trigger: { own: true, type: "manual" as const } },
  });
  await call(router.workflows.update, { id: s.workflow.id, name: "Payday", def: s.defOn(s.clients.id, s.clients.fields[0]!.id) }, { context: s.manager });
  await call(router.fields.delete, { id: s.link.id }, { context: s.manager });
  await call(router.triggers.update, { id: s.trigger.id, enabled: false }, { context: s.manager });
  await call(router.tables.delete, { id: s.salaries.id }, { context: s.manager });

  const read = async (context: Ctx) => (await call(router.workflows.get, { id: s.workflow.id, version: 1 }, { context })).def;
  expect((await read(s.member)).steps[0]).toMatchObject({ tableId: HIDDEN_TABLE, inputs: [{ source: { type: "value", value: "" } }] });
  expect(await read(s.manager)).toEqual(s.def);

  const page = async (context: Ctx) => (await call(router.pages.get, { id: "page_pay" }, { context })).built;
  expect(await page(s.member)).toEqual({ version: 2, code: "", tableGone: true, managersOnly: true });
  expect(await page(s.manager)).toEqual({ version: 2, code: "<p>Boss earns 9</p>", tableGone: true });

  const values = { [s.nameId]: "Boss earns 8" };
  const items = [
    { tool: "rows_create", input: { tableId: s.salaries.id, values } },
    { tool: "rows_update", input: { id: "row_gone", values } },
    { tool: "fields_update", input: { id: s.nameId, name: "Boss" } },
    { tool: "workflows_save", input: { name: "W", def: s.def } },
    { tool: "rows_create", input: { tableId: s.clients.id, values: { [s.clients.fields[0]!.id]: "Acme" } } },
  ];
  const view = (context: Ctx) => itemsView(s.owner.db, s.owner.workspaceId, items as never, { userId: context.ownerId });
  const shown = await view(s.member);
  expect(shown.items.map((i) => "managersOnly" in i)).toEqual([true, true, true, false, false]);
  for (const named of ["Boss", s.salaries.id]) expect(JSON.stringify(shown)).not.toContain(named);
  expect(shown.items[4]!.cells).toEqual([{ field: "Name", value: "Acme" }]);
  expect(JSON.stringify(await view(s.manager))).toContain("Boss earns 8");

  // A deletion says no more than an id: once made, it reads as it did.
  const deletions = [
    { tool: "tables_delete", input: { id: s.salaries.id } },
    { tool: "fields_delete", input: { id: s.link.id } },
  ];
  const made = await itemsView(s.owner.db, s.owner.workspaceId, deletions as never, { userId: s.member.ownerId });
  expect(made.items.map((i) => i.input)).toEqual(deletions.map((d) => d.input));

  // What named it is a member's to change again: nothing of the table is left to protect there.
  await call(router.triggers.delete, { id: s.trigger.id }, { context: s.member });
  await call(router.workflows.delete, { id: s.workflow.id }, { context: s.member });
});
