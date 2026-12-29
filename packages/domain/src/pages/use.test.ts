import { call, ORPCError } from "@orpc/server";
import { and, eq, inArray, not } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, events, fields, type Permission, rows as rowsTable, runs, tables, teamPermissions, teams, triggers } from "../db/schema.ts";
import { ensureBuiltinTeams } from "../workspace/permissions.ts";
import { PLATFORM_TOOLS } from "../platform/tools.ts";
import { router } from "../rpc/router.ts";
import { failingAudit, ownerContext, personContext, runnerWithClis, secondWorkspace } from "../runners/test-support.ts";
import { PAGE_ACTS } from "./acts.ts";
import { buildPage } from "./build.ts";
import { changes, manager, PAGE_POWERS, type PagePower, pagePermissions, permissionOf, type Powers, reads } from "./powers.ts";
import { PAGE_READS } from "./reads.ts";
import { START_CALLS } from "./use.ts";

// `pages.use`: a page's code makes only the calls its approved version declares, on the tables it
// declares, with the rights of the person who has it open.

async function setup() {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const table = async (name: string) => {
    const { id, fields } = await call(router.tables.create, { name }, { context: owner });
    const row = await call(router.rows.create, { tableId: id, values: { [fields[0]!.id]: `${name} 1` } }, { context: owner });
    return { id, nameField: fields[0]!.id, rowId: row.id };
  };
  const page = async (powers: Powers) =>
    (
      await owner.db.transaction((tx) =>
        buildPage(tx, { workspaceId: owner.workspaceId, title: "Stock", code: "<p>Stock</p>", powers, agentId: agent.id, approvedBy: owner.ownerId }),
      )
    ).id;
  const use = (id: string, name: string, input: Record<string, unknown> = {}, context = owner, version = 1) =>
    call(router.pages.use, { id, version, call: name, input }, { context });
  return { owner, agent, stock: await table("Stock"), salaries: await table("Salaries"), page, use };
}

test("every power's calls are the platform's, each given by one power, and only the reading powers' change nothing", () => {
  const calls = Object.entries(PAGE_POWERS).flatMap(([power, entry]) => entry.calls.map((name) => [power, name] as const));
  expect(new Set(calls.map(([, name]) => name)).size).toBe(calls.length);
  for (const [power, name] of calls) {
    // An act of a page in Dispand itself is no agent's tool, and changes something (`acts.test.ts`).
    if (PAGE_ACTS.some((a) => a.name === name)) {
      expect(changes(name), name).toBe(true);
      continue;
    }
    // A read of Dispand itself that no agent's tool gives (`reads.ts`) changes nothing.
    if (PAGE_READS.some((r) => r.name === name) && !PLATFORM_TOOLS.some((t) => t.name === name)) {
      expect(changes(name), name).toBe(false);
      continue;
    }
    const tool = [...START_CALLS, ...PLATFORM_TOOLS].find((t) => t.name === name);
    expect(tool, name).toMatchObject({ path: expect.stringMatching(/^\w+\.\w+$/) });
    expect(Boolean(tool!.grant || tool!.write), name).toBe(changes(name));
    expect(changes(name), name).toBe(!reads(power as PagePower));
  }
});

test("a power with a call only a manager may make uses manager rights, and the others a member's", () => {
  for (const [power, entry] of Object.entries(PAGE_POWERS) as [PagePower, (typeof PAGE_POWERS)[PagePower]][]) {
    const needs = entry.calls.flatMap((name) => PLATFORM_TOOLS.find((t) => t.name === name)?.permission ?? []);
    for (const permission of needs) expect([manager(power), permissionOf(power)], power).toEqual([true, permission]);
  }
  // A manager's act of its own: no agent's tool says so.
  expect(manager("stopAnyJobs")).toBe(true);
  // The Audit is a manager's to read (`audit.list`, `managerProcedure`).
  expect(manager("readAudit")).toBe(true);
  // The console's: what managers make of the workspace's agents, as the design gives them (`agent-acts.ts`).
  expect((Object.keys(PAGE_POWERS) as PagePower[]).filter(manager)).toEqual([
    "stopAnyJobs",
    "readAudit",
    "deleteAgents",
    "changeAgents",
    "setBudgets",
    "setPrices",
    "removePeople",
    "changeTeams",
    "changeToolPermissions",
    "managePlugins",
    "installPlugins",
    "invitePeople",
  ]);
});

test("a power's permission is the one every call it makes needs, if any", () => {
  for (const [power, entry] of Object.entries(PAGE_POWERS) as [PagePower, (typeof PAGE_POWERS)[PagePower]][]) {
    const needs = entry.calls.flatMap((name) => {
      const tool = PLATFORM_TOOLS.find((t) => t.name === name);
      return tool?.permission ?? [];
    });
    for (const permission of needs) expect(permissionOf(power), `${power} › ${permission}`).toBe(permission);
  }
  expect(pagePermissions({ readAudit: true, setBudgets: true, stopAnyJobs: true }).sort()).toEqual(["audit", "budgets"]);
});

test("a page's powers follow the person's permissions: each call of a power is refused to a manager whose team lacks its permission", async () => {
  const s = await setup();
  const PERMISSION_OF: Partial<Record<PagePower, Permission>> = {
    stopAnyJobs: "budgets",
    readAudit: "audit",
    deleteAgents: "oversee",
    changeAgents: "settings",
    setBudgets: "budgets",
    setPrices: "budgets",
    removePeople: "people",
    changeTeams: "teams",
    changeToolPermissions: "settings",
    managePlugins: "plugins",
    installPlugins: "plugins",
    invitePeople: "people",
  };
  const all = Object.keys(PAGE_POWERS) as PagePower[];
  expect(Object.fromEntries(all.flatMap((power) => (permissionOf(power) ? [[power, permissionOf(power)]] : [])))).toEqual(PERMISSION_OF);
  const value = (power: PagePower): Powers[PagePower] =>
    power === "installPlugins"
      ? { plugins: [{ marketplaceId: "mkt_x", entryName: "x", reviewed: "r", skills: ["s"] }] }
      : power === "invitePeople"
        ? { people: [{ email: "new@example.com", role: "member" }] }
        : true;
  await s.owner.db.delete(teams).where(eq(teams.workspaceId, s.owner.workspaceId));
  await ensureBuiltinTeams(s.owner.db, s.owner.workspaceId);
  const [managers] = await s.owner.db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.workspaceId, s.owner.workspaceId), eq(teams.builtin, "managers")));
  const mia = await personContext(s.owner, "mia", "manager");
  for (const [power, permission] of Object.entries(PERMISSION_OF) as [PagePower, Permission][]) {
    const id = await s.page({ [power]: value(power) });
    const without = and(eq(teamPermissions.teamId, managers!.id), eq(teamPermissions.permission, permission));
    await s.owner.db.delete(teamPermissions).where(without);
    for (const name of PAGE_POWERS[power].calls)
      await expect(s.use(id, name, {}, mia), `${power} › ${name}`).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.managersOnly" } });
    await s.owner.db.insert(teamPermissions).values({ teamId: managers!.id, permission });
  }
});

test("a page reads the tables it declares for any member, and answers nothing of another", async () => {
  const s = await setup();
  const id = await s.page({ read: [s.stock.id] });
  const pat = await personContext(s.owner, "pat", "member");
  expect(await s.use(id, "tables_list", {}, pat)).toEqual([expect.objectContaining({ id: s.stock.id, rowCount: 1 })]);
  expect(await s.use(id, "tables_get", { id: s.stock.id }, pat)).toMatchObject({ name: "Stock" });
  expect(await s.use(id, "rows_list", { tableId: s.stock.id }, pat)).toMatchObject({ total: 1, rows: [{ id: s.stock.rowId }] });
  expect(await s.use(id, "rows_get", { id: s.stock.rowId }, pat)).toMatchObject({ id: s.stock.rowId });
  const refused = { code: "FORBIDDEN", data: { key: "pages.notAllowed" } };
  await expect(s.use(id, "tables_get", { id: s.salaries.id })).rejects.toMatchObject(refused);
  await expect(s.use(id, "rows_list", { tableId: s.salaries.id })).rejects.toMatchObject(refused);
  await expect(s.use(id, "rows_get", { id: s.salaries.rowId })).rejects.toMatchObject(refused);
  // A name in a reference cell is another table's: left out of the rows it declares.
  const ref = await call(
    router.fields.create,
    { tableId: s.stock.id, name: "Paid", type: "reference", referencesTableId: s.salaries.id },
    { context: s.owner },
  );
  await call(router.rows.update, { id: s.stock.rowId, values: { [ref.id]: s.salaries.rowId } }, { context: s.owner });
  expect(await s.use(id, "rows_list", { tableId: s.stock.id })).toMatchObject({ references: {} });
  expect(JSON.stringify(await s.use(id, "rows_list", { tableId: s.stock.id }))).not.toContain("Salaries 1");
  const totals = { measure: { op: "count" }, groupBy: { fieldId: ref.id } };
  expect(await s.use(id, "rows_summary", { tableId: s.stock.id, ...totals }, pat)).toEqual({
    value: "1",
    decimals: 0,
    rows: 1,
    groups: [{ key: s.salaries.rowId, value: "1", rows: 1 }],
    truncated: false,
    references: {},
  });
  await expect(s.use(id, "rows_summary", { tableId: s.salaries.id, ...totals })).rejects.toMatchObject(refused);
});

test("a page makes no call its version doesn't declare, whatever its person may do", async () => {
  const s = await setup();
  const id = await s.page({ read: "all" });
  expect(await s.use(id, "rows_list", { tableId: s.salaries.id })).toMatchObject({ total: 1 });
  const refused = { code: "FORBIDDEN", data: { key: "pages.notAllowed" } };
  for (const [name, input] of [
    ["rows_delete", { ids: [s.stock.rowId] }],
    ["tables_delete", { id: s.stock.id }],
    ["agents_list", {}],
    ["pages_build", {}],
    ["constructor", {}],
  ] as const)
    await expect(s.use(id, name, input), name).rejects.toMatchObject(refused);
  await expect(s.use(await s.page({}), "tables_list")).rejects.toMatchObject(refused);
  expect(await call(router.rows.list, { tableId: s.stock.id }, { context: s.owner })).toMatchObject({ total: 1 });
  // Its input is checked as the call's own.
  await expect(s.use(id, "rows_list", { tableId: s.stock.id, limit: 501 })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: expect.stringMatching(/^validation\./) },
  });
});

test("a published page whose code sends a field its call doesn't have goes on working, though an agent's call is refused it", async () => {
  const s = await setup();
  const on = [s.stock.id];
  const id = await s.page({ addRows: on, changeRows: on, deleteRows: on, changeTables: on, createTables: true, deleteTables: on });
  const more = { madeUp: 1 };
  const row = (await s.use(id, "rows_create", { tableId: s.stock.id, ...more })) as { id: string };
  expect(await s.use(id, "rows_update", { id: row.id, values: { [s.stock.nameField]: "Stock 3" }, ...more })).toEqual({ id: row.id });
  await s.use(id, "rows_delete", { ids: [row.id], ...more });
  const field = (await s.use(id, "fields_create", { tableId: s.stock.id, name: "Shelf", type: "text", ...more })) as { id: string };
  await s.use(id, "fields_update", { id: field.id, name: "Rack", ...more });
  await s.use(id, "fields_reorder", { tableId: s.stock.id, fieldIds: [field.id, s.stock.nameField], ...more });
  await s.use(id, "fields_retype", { id: field.id, type: "number", dryRun: false, ...more });
  await s.use(id, "fields_delete", { id: field.id, ...more });
  await s.use(id, "tables_rename", { id: s.stock.id, name: "Stores", ...more });
  expect(await s.use(id, "tables_create", { name: "Orders", ...more })).toMatchObject({ name: "Orders" });
  await s.use(id, "tables_delete", { id: s.stock.id, ...more });
  // Every call that changes data is above: a new one's page keeps working too.
  expect(
    Object.values(PAGE_POWERS)
      .flatMap((p) => p.calls)
      .filter((name) => PLATFORM_TOOLS.some((t) => t.name === name && (t.write || t.grant)))
      .sort(),
  ).toEqual([
    "fields_create",
    "fields_delete",
    "fields_reorder",
    "fields_retype",
    "fields_update",
    "rows_create",
    "rows_delete",
    "rows_update",
    "tables_create",
    "tables_delete",
    "tables_rename",
  ]);
});

test("only the page's latest version makes calls, only a built page, and only in its workspace", async () => {
  const s = await setup();
  const id = await s.page({ read: "all" });
  await expect(s.use(id, "tables_list", {}, s.owner, 2)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.newVersion" } });
  const widgets = await call(router.pages.create, { title: "Mine" }, { context: s.owner });
  await expect(s.use(widgets.id, "tables_list")).rejects.toMatchObject({ code: "NOT_FOUND" });
  const { b: elsewhere } = await secondWorkspace(s.owner);
  await expect(s.use(id, "tables_list", {}, elsewhere)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a page changes what it declares and nothing else, for a member, with who and what in the Audit", async () => {
  const s = await setup();
  const on = [s.stock.id];
  const id = await s.page({ addRows: on, changeRows: on, deleteRows: on, changeTables: on, deleteTables: on });
  const pat = await personContext(s.owner, "pat", "member");
  const added = (await s.use(id, "rows_create", { tableId: s.stock.id, values: { [s.stock.nameField]: "Stock 2" } }, pat)) as { id: string };
  // It reads nothing: a change answers an id, not the row as it is now.
  expect(added).toEqual({ id: expect.any(String) });
  expect(await s.use(id, "rows_update", { id: added.id, values: { [s.stock.nameField]: "Stock 3" } }, pat)).toEqual({ id: added.id });
  await s.use(id, "rows_delete", { ids: [s.stock.rowId] }, pat);
  expect((await call(router.rows.list, { tableId: s.stock.id }, { context: s.owner })).rows).toMatchObject([
    { id: added.id, values: { [s.stock.nameField]: "Stock 3" } },
  ]);
  const { id: fieldId } = (await s.use(id, "fields_create", { tableId: s.stock.id, name: "Count", type: "number" }, pat)) as { id: string };
  const retype = { id: fieldId, type: "text", dryRun: true };
  expect(await s.use(id, "fields_retype", retype, pat)).toEqual({ id: fieldId, converted: 0, cleared: 0, files: 0 });
  expect(await s.use(id, "fields_delete", { id: fieldId }, pat)).toEqual({ id: fieldId });
  const refused = { code: "FORBIDDEN", data: { key: "pages.notAllowed" } };
  for (const [name, input] of [
    ["rows_create", { tableId: s.salaries.id, values: { [s.salaries.nameField]: "Secret words" } }],
    ["rows_update", { id: s.salaries.rowId, values: {} }],
    ["rows_delete", { ids: [s.salaries.rowId] }],
    ["rows_delete", { ids: [added.id, s.salaries.rowId] }],
    ["tables_delete", { id: s.salaries.id }],
    ["tables_create", { name: "More" }],
    // A reference names a second table, which it doesn't declare.
    ["fields_create", { tableId: s.stock.id, name: "Paid", type: "reference", referencesTableId: s.salaries.id }],
    // Declared nowhere: no power reads here.
    ["rows_list", { tableId: s.stock.id }],
  ] as const)
    await expect(s.use(id, name, input, pat), name).rejects.toMatchObject(refused);
  await s.use(id, "tables_delete", { id: s.stock.id }, pat);
  expect((await call(router.tables.list, undefined, { context: s.owner })).map((t) => t.id)).toEqual([s.salaries.id]);

  const rows = await s.owner.db
    .select({ actor: audit.actor, resourceType: audit.resourceType, resourceId: audit.resourceId, result: audit.result, details: audit.details })
    .from(audit)
    .where(eq(audit.action, "page.used"))
    .orderBy(audit.at, audit.id);
  expect(rows.every((r) => r.resourceType === "page" && r.resourceId === id && (r.actor as { userId?: string }).userId === pat.ownerId)).toBe(true);
  const tableId = s.stock.id;
  expect(rows.filter((r) => r.result === "ok").map((r) => r.details)).toEqual([
    { tool: "rows_create", tableId, rowId: added.id },
    { tool: "rows_update", tableId, rowId: added.id },
    { tool: "rows_delete", tableId, items: 1 },
    { tool: "fields_create", tableId },
    { tool: "fields_retype", tableId },
    { tool: "fields_delete", tableId },
    { tool: "tables_delete", tableId },
  ]);
  // A refused call names its tool alone: what the page sent may be any text. A read leaves no row.
  expect(rows.filter((r) => r.result === "refused").map((r) => r.details)).toEqual(
    ["rows_create", "rows_update", "rows_delete", "rows_delete", "tables_delete", "tables_create", "fields_create"].map((tool) => ({ tool })),
  );
});

test("a page's table delete refused for a field of another table names that table only when the page declares it", async () => {
  const s = await setup();
  await call(router.fields.create, { tableId: s.salaries.id, name: "Paid from", type: "reference", referencesTableId: s.stock.id }, { context: s.owner });
  const refusal = await s.use(await s.page({ deleteTables: [s.stock.id] }), "tables_delete", { id: s.stock.id }).catch((e: unknown) => e);
  expect(refusal).toMatchObject({ code: "CONFLICT", data: { key: "data.table.referredByOther" } });
  expect(JSON.stringify(refusal)).not.toMatch(/Salaries|Paid from/);
  // Declared, it is named, as it is to a person.
  await expect(s.use(await s.page({ deleteTables: [s.stock.id, s.salaries.id] }), "tables_delete", { id: s.stock.id })).rejects.toMatchObject({
    code: "CONFLICT",
    data: { key: "data.table.referredBy", values: { field: "Paid from", table: "Salaries" } },
  });
  await expect(call(router.tables.delete, { id: s.stock.id }, { context: s.owner })).rejects.toMatchObject({ data: { key: "data.table.referredBy" } });
});

test("a page deleting rows clears no cell of a table it doesn't declare, one that came to refer to them during its call included", async () => {
  const s = await setup();
  const id = await s.page({ deleteRows: [s.stock.id] });
  const deleting = PLATFORM_TOOLS.find((t) => t.name === "rows_delete")!;
  const checked = deleting.tables.bind(deleting);
  let paid = "";
  // Right after the page's tables were checked, before the delete: Salaries comes to refer to Stock's row.
  const spy = vi.spyOn(deleting, "tables").mockImplementationOnce(async (...args) => {
    const touched = await checked(...args);
    paid = (await call(router.fields.create, { tableId: s.salaries.id, name: "Paid", type: "reference", referencesTableId: s.stock.id }, { context: s.owner }))
      .id;
    await call(router.rows.update, { id: s.salaries.rowId, values: { [paid]: s.stock.rowId } }, { context: s.owner });
    return touched;
  });
  onTestFinished(() => spy.mockRestore());
  await expect(s.use(id, "rows_delete", { ids: [s.stock.rowId] })).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.notAllowed" } });
  expect(spy).toHaveBeenCalledOnce();
  // Nothing was deleted, nor cleared.
  expect((await call(router.rows.get, { id: s.salaries.rowId }, { context: s.owner })).values[paid]).toBe(s.stock.rowId);
  expect(await call(router.rows.get, { id: s.stock.rowId }, { context: s.owner })).toMatchObject({ id: s.stock.rowId });
  // Checked before the call, as it is now: refused the same way.
  await expect(s.use(id, "rows_delete", { ids: [s.stock.rowId] })).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.notAllowed" } });
});

test("a page approved to create and delete every table does, and works on the tables it made", async () => {
  const s = await setup();
  const id = await s.page({ createTables: true, addRows: "all", deleteTables: "all" });
  const made = (await s.use(id, "tables_create", { name: "Orders" })) as { id: string; fields: { id: string }[] };
  await s.use(id, "rows_create", { tableId: made.id, values: { [made.fields[0]!.id]: "First" } });
  for (const tableId of [made.id, s.stock.id, s.salaries.id]) await s.use(id, "tables_delete", { id: tableId });
  expect(await call(router.tables.list, undefined, { context: s.owner })).toEqual([]);
  // One that is gone: nothing left to delete.
  await expect(s.use(id, "tables_delete", { id: s.stock.id })).rejects.toBeInstanceOf(ORPCError);
});

test("a page starts the agents and workflows it declares, for the person who has it open but never as started by hand, and no other", async () => {
  const s = await setup();
  const button = async (name: string) =>
    (
      await call(
        router.triggers.create,
        { agentId: s.agent.id, name, instructions: "Reorder what is low.", config: { kind: "manual", placement: "button" } },
        { context: s.owner },
      )
    ).id;
  const [reorder, other] = [await button("Reorder"), await button("Other")];
  const workflow = await call(router.workflows.create, { name: "Count" }, { context: s.owner });
  const id = await s.page({ startAgents: [reorder], startWorkflows: [workflow.id] });
  const pat = await personContext(s.owner, "pat", "member");
  const job = (await s.use(id, "jobs_start", { triggerId: reorder }, pat)) as { id: string };
  const run = (await s.use(id, "runs_start", { workflowId: workflow.id }, pat)) as { id: string };
  const started = await s.owner.db
    .select({ id: runs.id, ownerId: runs.ownerId, cause: runs.cause })
    .from(runs)
    .where(inArray(runs.id, [job.id, run.id]));
  expect(started.map((r) => r.ownerId)).toEqual([pat.ownerId, pat.ownerId]);
  expect(started.find((r) => r.id === job.id)?.cause).toEqual({ kind: "page", pageId: id, depth: 0 });
  const refused = { code: "FORBIDDEN", data: { key: "pages.notAllowed" } };
  await expect(s.use(id, "jobs_start", { triggerId: other }, pat)).rejects.toMatchObject(refused);
  await expect(s.use(id, "runs_start", { workflowId: "wf_other" }, pat)).rejects.toMatchObject(refused);
  await expect(s.use(await s.page({ read: "all" }), "jobs_start", { triggerId: reorder }, pat)).rejects.toMatchObject(refused);
  // Nothing a person chooses in the app goes with it.
  await expect(s.use(id, "jobs_start", { triggerId: reorder, skillId: "skill_1" }, pat)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const rows = await s.owner.db
    .select({ result: audit.result, jobId: audit.jobId, details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "page.used"), eq(audit.resourceId, id)))
    .orderBy(audit.at, audit.id);
  expect(rows.slice(0, 2)).toEqual([
    { result: "ok", jobId: job.id, details: { tool: "jobs_start" } },
    { result: "ok", jobId: run.id, details: { tool: "runs_start" } },
  ]);
  expect(rows.slice(2).map((r) => [r.result, r.jobId])).toEqual([
    ["refused", null],
    ["refused", null],
    ["refused", null],
  ]);
  // Made to open a chat since the approval: a page has no place for one.
  await s.owner.db
    .update(triggers)
    .set({ config: { kind: "manual", placement: "chat" } })
    .where(eq(triggers.id, reorder));
  const chat = { id: "n_chat", key: "chat", type: "chat" as const, label: "Talk", agentId: s.agent.id, prompt: "" };
  await call(
    router.workflows.update,
    { id: workflow.id, name: "Count", def: { trigger: { type: "manual", field: chat }, steps: [], edges: [] } },
    { context: s.owner },
  );
  await expect(s.use(id, "jobs_start", { triggerId: reorder }, pat)).rejects.toMatchObject(refused);
  await expect(s.use(id, "runs_start", { workflowId: workflow.id }, pat)).rejects.toMatchObject(refused);
});

test("a page starts no private trigger, whoever has it open, its owner included; opened to the workspace, it does", async () => {
  const s = await setup();
  const pat = await personContext(s.owner, "pat", "member");
  const button = { agentId: s.agent.id, name: "Reorder", instructions: "Reorder what is low.", config: { kind: "manual", placement: "button" } as const };
  const { id: triggerId } = await call(router.triggers.create, { ...button, access: "private" }, { context: pat });
  const id = await s.page({ startAgents: [triggerId] });
  const started = () => s.owner.db.select({ cause: runs.cause }).from(runs).where(eq(runs.triggerId, triggerId));
  await expect(s.use(id, "jobs_start", { triggerId }, pat)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.notAllowed" } });
  // To anyone else, it isn't there.
  await expect(s.use(id, "jobs_start", { triggerId })).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "triggers.notFound" } });
  // Made private once the call had looked: refused as the Job is made.
  await expect(pat.engine.startJob(triggerId, "pat", undefined, undefined, undefined, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await started()).toEqual([]);
  // Pressed on its agent's page, it is its owner's to start.
  await call(router.jobs.start, { triggerId }, { context: pat });
  await call(router.triggers.update, { id: triggerId, access: "workspace" }, { context: pat });
  await s.use(id, "jobs_start", { triggerId });
  expect((await started()).map((r) => r.cause!.kind).sort()).toEqual(["page", "user"]);
});

test("a page's change whose Audit row can't be written isn't made, whichever call makes it", async () => {
  const s = await setup();
  const count = await call(router.fields.create, { tableId: s.stock.id, name: "Count", type: "number" }, { context: s.owner });
  const trigger = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Reorder", instructions: "Reorder what is low.", config: { kind: "manual", placement: "button" } },
    { context: s.owner },
  );
  const workflow = await call(router.workflows.create, { name: "Count" }, { context: s.owner });
  const on = [s.stock.id];
  const id = await s.page({
    addRows: on,
    changeRows: on,
    deleteRows: on,
    changeTables: on,
    deleteTables: on,
    createTables: true,
    startAgents: [trigger.id],
    startWorkflows: [workflow.id],
  });
  const calls: Record<string, Record<string, unknown>> = {
    tables_delete: { id: s.stock.id },
    rows_delete: { ids: [s.stock.rowId] },
    tables_rename: { id: s.stock.id, name: "Stock 2" },
    fields_create: { tableId: s.stock.id, name: "Price", type: "number" },
    fields_update: { id: count.id, name: "Amount" },
    fields_reorder: { tableId: s.stock.id, fieldIds: [count.id, s.stock.nameField] },
    fields_retype: { id: count.id, type: "text", dryRun: false },
    fields_delete: { id: count.id },
    tables_create: { name: "Orders" },
    rows_create: { tableId: s.stock.id, values: { [s.stock.nameField]: "Stock 2" } },
    rows_update: { id: s.stock.rowId, values: { [s.stock.nameField]: "Stock 3" } },
    jobs_start: { triggerId: trigger.id },
    runs_start: { workflowId: workflow.id },
  };
  // Every call of every power that changes something.
  expect(Object.keys(calls).sort()).toEqual(
    Object.values(PAGE_POWERS)
      .flatMap((power) => power.calls)
      .filter((name) => changes(name))
      // An act writes its row before it acts, and acts only once it is written (`acts.ts`).
      .filter((name) => !PAGE_ACTS.some((a) => a.name === name))
      .sort(),
  );
  const { db } = s.owner;
  // What a change could leave, the rows of the Audit written after a failed call aside.
  const state = async () => ({
    tables: await db.select().from(tables).orderBy(tables.id),
    fields: await db.select().from(fields).orderBy(fields.id),
    rows: await db.select().from(rowsTable).orderBy(rowsTable.id),
    runs: await db.select({ id: runs.id }).from(runs).orderBy(runs.id),
    events: await db.select({ id: events.id }).from(events).orderBy(events.id),
    audit: await db
      .select({ id: audit.id })
      .from(audit)
      .where(not(and(eq(audit.action, "page.used"), eq(audit.result, "failed"))!))
      .orderBy(audit.id),
  });
  const before = await state();
  const failing = failingAudit(db, "page.used");
  onTestFinished(() => failing.mockRestore());
  for (const [name, input] of Object.entries(calls)) {
    // Its row's write is what failed: the call got that far.
    await expect(s.use(id, name, input), name).rejects.toThrow("page.used not written");
    expect(await state(), name).toEqual(before);
  }
  failing.mockRestore();
  // Each failed call has its row, written after it.
  const failed = await db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "page.used"), eq(audit.result, "failed")))
    .orderBy(audit.at, audit.id);
  expect(failed.map((r) => r.details)).toEqual(Object.keys(calls).map((tool) => ({ tool })));
  // Once its row can be written, the change is made with it.
  expect(await s.use(id, "rows_update", calls.rows_update)).toEqual({ id: s.stock.rowId });
  expect((await call(router.rows.get, { id: s.stock.rowId }, { context: s.owner })).values[s.stock.nameField]).toBe("Stock 3");
  // A start that fails once its run committed keeps its one row, which names the run: no second row says it failed.
  const continuing = vi.spyOn(s.owner.engine, "continueRun").mockRejectedValueOnce(new Error("run not continued"));
  onTestFinished(() => continuing.mockRestore());
  const seen = (await db.select({ id: audit.id }).from(audit).where(eq(audit.action, "page.used"))).length;
  await expect(s.use(id, "runs_start", calls.runs_start)).rejects.toThrow("run not continued");
  const latest = (
    await db.select({ result: audit.result, jobId: audit.jobId }).from(audit).where(eq(audit.action, "page.used")).orderBy(audit.at, audit.id)
  ).slice(seen);
  expect(latest).toEqual([{ result: "ok", jobId: expect.stringMatching(/^run_/) }]);
  expect(await db.select({ id: runs.id }).from(runs).where(eq(runs.id, latest[0]!.jobId!))).toHaveLength(1);
});
