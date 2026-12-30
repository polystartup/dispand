import { call } from "@orpc/server";
import { and, eq, not } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  account,
  audit,
  events,
  fields,
  organizationMembers,
  agents,
  agentTables,
  rows,
  runs,
  tables,
  triggers,
  user,
  organizations,
  workspaces,
} from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { approveAs, failingAudit, recordingDb, runnerWithClis, asCli, ownerContext } from "../runners/test-support.ts";
import { type Bundle, MAX_AGENT_TABLES, type TableScope } from "./bundles.ts";
import { callPlatformTool, toolsOf, type JobIdentity } from "./call.ts";
import { PLATFORM_TOOLS } from "./tools.ts";
import { toFieldIds } from "./field-names.ts";
import { joinCreatedTable, tableScope } from "./rights.ts";
import { english } from "../messages/index.ts";

/** An agent with `bundles` on `tables` (t1 by default), two tables with a row each, and a Job of the agent still going. */
async function setup(bundles: Bundle[] = ["data"], scope: (t1: string, t2: string) => TableScope = (t1) => [t1]) {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const t1 = await call(router.tables.create, { name: "Clients" }, { context });
  const t2 = await call(router.tables.create, { name: "Matters" }, { context });
  // A new table comes with its first field.
  const name = (await call(router.tables.get, { id: t1.id }, { context })).fields[0]!;
  const r1 = await call(router.rows.create, { tableId: t1.id, values: { [name.id]: "Ada" } }, { context });
  const r2 = await call(router.rows.create, { tableId: t2.id }, { context });
  const base = { name: "Clerk", harnessId: harness.id, systemPrompt: "" };
  const agent = await call(router.agents.create, { ...base, bundles, dataTables: scope(t1.id, t2.id) }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const job: JobIdentity = { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: agent.id };
  const tool = (toolName: string, input: unknown = {}) => callPlatformTool(context, job, toolName, input);
  const setAgent = (patch: { bundles?: Bundle[]; dataTables?: TableScope }) => call(router.agents.update, { ...base, id: agent.id, ...patch }, { context });
  /** Another Job of the agent, from a trigger of its own, with its tool calls. */
  const anotherJob = async () => {
    const other = await call(
      router.triggers.create,
      { agentId: agent.id, name: "Again", instructions: "Work.", config: { kind: "manual", placement: "button" } },
      { context },
    );
    const started = await call(router.jobs.start, { triggerId: other.id }, { context });
    const next: JobIdentity = { runId: started.runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: agent.id };
    return { job: next, tool: (toolName: string, input: unknown = {}) => callPlatformTool(context, next, toolName, input) };
  };
  return { context, agent, trigger, job, t1, t2, r1, r2, name, tool, setAgent, anotherJob };
}

const savedTables = async (context: { db: Awaited<ReturnType<typeof ownerContext>>["db"] }, agentId: string) =>
  (await context.db.select({ dataTables: tableScope }).from(agents).where(eq(agents.id, agentId)))[0]!.dataTables;
const idOf = (result: unknown) => (result as { output: { id: string } }).output.id;

const notFound = { ok: false, error: "Not found" };

test("a data Job lists, reads, creates, updates and deletes rows of its table", async () => {
  const { context, t1, r1, name, tool } = await setup();
  expect(await tool("rows_list", { tableId: t1.id })).toMatchObject({ ok: true, output: { rows: [{ id: r1.id }] } });
  expect(await tool("rows_get", { id: r1.id })).toMatchObject({ ok: true, output: { id: r1.id, values: { [name.id]: "Ada" } } });
  const created = await tool("rows_create", { tableId: t1.id, values: { [name.id]: "Grace" } });
  expect(created).toMatchObject({ ok: true, output: { values: { [name.id]: "Grace" } } });
  const id = (created as { output: { id: string } }).output.id;
  expect(await tool("rows_update", { id, values: { [name.id]: "Grace H." } })).toMatchObject({ ok: true });
  expect(await call(router.rows.get, { id }, { context })).toMatchObject({ values: { [name.id]: "Grace H." } });
  expect(await tool("rows_delete", { ids: [id] })).toMatchObject({ ok: true });
  await expect(call(router.rows.get, { id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await tool("tables_get", { id: t1.id })).toMatchObject({ ok: true, output: { id: t1.id, fields: [{ id: name.id }] } });
});

test("fields go by name in rows, filters, sorts and orders: the exact name, else any case; ids still do, and what is stored is keyed by id", async () => {
  const { context, t1, r1, name, tool } = await setup(["data", "configure"]);
  const phone = idOf(await tool("fields_create", { tableId: t1.id, name: "Phone", type: "text" }));
  const made = await tool("rows_create", { tableId: t1.id, values: { Name: "Grace", phone: "555" } });
  expect(made).toMatchObject({ ok: true, output: { values: { [name.id]: "Grace", [phone]: "555" } } });
  expect(await tool("rows_update", { id: r1.id, values: { PHONE: "777", [name.id]: "Ada L." } })).toMatchObject({ ok: true });
  expect((await call(router.rows.get, { id: r1.id }, { context })).values).toEqual({ [name.id]: "Ada L.", [phone]: "777" });
  const query = { filters: [{ fieldId: "Phone", op: "is", value: "555" }], sort: [{ fieldId: "name", dir: "asc" }] };
  expect(await tool("rows_list", { tableId: t1.id, query })).toMatchObject({ ok: true, output: { total: 1, rows: [{ id: idOf(made) }] } });
  expect(await tool("fields_reorder", { tableId: t1.id, fieldIds: ["Phone", name.id] })).toMatchObject({ ok: true });
});

test("a name that is no field's is refused with the table's field names, and one field given twice too; a table out of reach tells none", async () => {
  const { context, t1, t2, r1, r2, name, tool } = await setup();
  await call(router.fields.create, { tableId: t1.id, name: "Phone", type: "text" }, { context });
  const unknown = { ok: false, error: "“Clients” has no field “Email”. Its fields: Name, Phone" };
  expect(await tool("rows_create", { tableId: t1.id, values: { Name: "Grace", Email: "g@example.com" } })).toEqual(unknown);
  expect(await tool("rows_update", { id: r1.id, values: { Email: "g@example.com" } })).toEqual(unknown);
  expect(await tool("rows_list", { tableId: t1.id, query: { filters: [{ fieldId: "Email", op: "empty" }] } })).toEqual(unknown);
  expect(await tool("rows_list", { tableId: t1.id, query: { sort: [{ fieldId: "Email", dir: "asc" }] } })).toEqual(unknown);
  for (const same of ["Name", "name"])
    expect(await tool("rows_create", { tableId: t1.id, values: { [same]: "Grace", [name.id]: "Ada" } })).toEqual({
      ok: false,
      error: `“${same}” and “${name.id}” are the same field of “Clients”: give it once`,
    });
  expect((await call(router.rows.list, { tableId: t1.id }, { context })).total).toBe(1);
  expect(await tool("rows_create", { tableId: t2.id, values: { Email: "g@example.com" } })).toEqual(notFound);
  expect(await tool("rows_update", { id: r2.id, values: { Email: "g@example.com" } })).toEqual(notFound);
});

test("a reference takes one row's id as text: its tool says so, and so does every refusal of another form", async () => {
  const { context, t1, t2, r1, r2, tool } = await setup(["data"], (a, b) => [a, b]);
  await call(router.fields.create, { tableId: t2.id, name: "Client", type: "reference", referencesTableId: t1.id }, { context });
  const takes = { ok: false, error: english("data.cell.expected.rowId", { field: "Client" }) };
  expect(takes.error).toContain("such as row_");
  expect(await tool("rows_update", { id: r2.id, values: { Client: [r1.id] } })).toEqual(takes);
  expect(await tool("rows_update", { id: r2.id, values: { Client: "Ada" } })).toEqual(takes);
  expect(await tool("rows_create", { tableId: t2.id, values: { Client: { id: r1.id } } })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/^values\.Client: .*one row's id as text, such as row_\w+, never an object/),
  });
  expect(await tool("rows_update", { id: r2.id, values: { Client: r1.id } })).toMatchObject({ ok: true });
  for (const name of ["rows.create", "rows.update"])
    expect(PLATFORM_TOOLS.find((t) => t.path === name)?.description).toContain(
      'reference the id of one row of the table it refers to, as a string such as "row_',
    );
});

test("a name that fits several fields but for its case is refused, unless it is exactly one's", () => {
  const known = [
    { id: "fld_1", name: "Ref" },
    { id: "fld_2", name: "REF" },
  ];
  expect(toFieldIds({ values: { REF: 1 } }, known, "“T”")).toEqual({ input: { values: { fld_2: 1 } } });
  expect(toFieldIds({ values: { ref: 1 } }, known, "“T”")).toEqual({
    error: "“ref” may be any of these fields of “T”: Ref, REF. Give the exact name",
  });
});

test("tables_list shows only the Job's tables", async () => {
  const { t1, tool } = await setup();
  expect(await tool("tables_list")).toMatchObject({ ok: true, output: [{ id: t1.id }] });
  expect(((await tool("tables_list")) as { output: unknown[] }).output).toHaveLength(1);
  const all = await setup(["data"], () => "all");
  expect(((await all.tool("tables_list")) as { output: unknown[] }).output).toHaveLength(2);
});

test("a table outside the Job's tables is refused like a missing one", async () => {
  const { context, t2, r1, r2, tool } = await setup();
  expect(await tool("rows_list", { tableId: t2.id })).toEqual(notFound);
  expect(await tool("rows_list", { tableId: "table_nobody" })).toEqual(notFound);
  expect(await tool("rows_create", { tableId: t2.id })).toEqual(notFound);
  expect(await tool("rows_get", { id: r2.id })).toEqual(notFound);
  expect(await tool("rows_get", { id: "row_nobody" })).toEqual(notFound);
  expect(await tool("rows_update", { id: r2.id, values: {} })).toEqual(notFound);
  expect(await tool("tables_get", { id: t2.id })).toEqual(notFound);
  // One row out of scope refuses the whole call: nothing is deleted.
  expect(await tool("rows_delete", { ids: [r1.id, r2.id] })).toEqual(notFound);
  expect(await call(router.rows.get, { id: r1.id }, { context })).toMatchObject({ id: r1.id });
  expect(await call(router.rows.get, { id: r2.id }, { context })).toMatchObject({ id: r2.id });
});

test("another workspace's row is refused the same way", async () => {
  const { context, tool } = await setup(["data"], () => "all");
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  // Eve's own organization and workspace: her table is there, out of the Job's.
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(organizationMembers).values({ organizationId: "org_other", userId: "user_other", role: "owner" });
  const ctx = await context.auth.$context;
  await context.db
    .insert(account)
    .values({ id: "acct_other", accountId: "user_other", providerId: "credential", userId: "user_other", password: await ctx.password.hash("eve's password") });
  const res = await context.auth.api.signInEmail({ body: { email: "eve@example.com", password: "eve's password" }, returnHeaders: true });
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const eve = { ...context, headers: new Headers({ cookie }) };
  const table = await call(router.tables.create, { name: "Eve's" }, { context: eve });
  const row = await call(router.rows.create, { tableId: table.id }, { context: eve });
  expect(await tool("rows_get", { id: row.id })).toEqual(notFound);
  expect(await tool("rows_list", { tableId: table.id })).toEqual(notFound);
  expect(await tool("rows_delete", { ids: [row.id] })).toEqual(notFound);
  expect(await call(router.rows.get, { id: row.id }, { context: eve })).toMatchObject({ id: row.id });
});

test("a tool of a bundle the Job doesn't have is refused", async () => {
  const { context, tool, job } = await setup();
  expect(await tool("tables_create", { name: "New" })).toEqual({ ok: false, error: "This agent may not use tables_create" });
  // Memory is read by every Job, and written only within its self-learning targets (none here); every Job may show artifacts.
  expect((await toolsOf(context.db, job)).map((t) => t.name).sort()).toEqual([
    "artifact_show",
    "check_now",
    "files_read",
    "files_save",
    "files_search",
    "jobs_wait",
    "memory_read",
    "notes_leave",
    "questions_answer",
    "questions_get",
    "questions_list",
    "report_proof",
    "rows_create",
    "rows_delete",
    "rows_get",
    "rows_import_file",
    "rows_list",
    "rows_summary",
    "rows_update",
    "settle_call",
    "skills_read",
    "skills_write",
    "tables_get",
    "tables_list",
  ]);
});

test("a Job keeps its workspace's tools after its starter leaves, but no manager's right", async () => {
  const { context, tool, job } = await setup(["configure"], () => "all");
  const before = (await toolsOf(context.db, job)).map((t) => t.name).sort();
  await context.db.delete(organizationMembers).where(eq(organizationMembers.userId, job.ownerId));
  // Placed by its run: what its bundles give it, checked again at each call by the procedure's own gate.
  expect((await toolsOf(context.db, job)).map((t) => t.name).sort()).toEqual(before);
  expect(await tool("artifact_show", { title: "Table", format: "html", code: "<p>Result</p>" })).toMatchObject({ ok: true });
  expect(await tool("jobs_get", { id: job.runId })).toMatchObject({ ok: true, output: { id: job.runId } });
  expect(await tool("audit_list", {})).toMatchObject({ ok: false });
});

test("a bundle or a table removed from the agent applies to its running Job", async () => {
  const { context, job, t1, t2, r1, tool, setAgent } = await setup(["data"], () => "all");
  expect(await tool("rows_list", { tableId: t2.id })).toMatchObject({ ok: true });
  await setAgent({ dataTables: [t1.id] });
  expect(await tool("rows_list", { tableId: t2.id })).toEqual(notFound);
  expect(await tool("rows_get", { id: r1.id })).toMatchObject({ ok: true });
  expect(((await tool("tables_list")) as { output: unknown[] }).output).toHaveLength(1);
  await setAgent({ dataTables: [] });
  expect(await tool("rows_get", { id: r1.id })).toEqual(notFound);
  await setAgent({ bundles: [], dataTables: "all" });
  expect(await tool("rows_get", { id: r1.id })).toEqual({ ok: false, error: "This agent may not use rows_get" });
  expect((await toolsOf(context.db, job)).map((t) => t.name)).toEqual([
    "questions_list",
    "questions_get",
    "questions_answer",
    "memory_read",
    "artifact_show",
    "files_read",
    "files_save",
    "settle_call",
    "jobs_wait",
    "skills_read",
    "skills_write",
    "notes_leave",
    "report_proof",
    "check_now",
  ]);
});

test("a bundle or a table added to the agent after the Job was created is not the Job's", async () => {
  const { t2, tool, setAgent } = await setup();
  await setAgent({ bundles: ["data", "configure"], dataTables: "all" });
  expect(await tool("tables_create", { name: "New" })).toEqual({ ok: false, error: "This agent may not use tables_create" });
  expect(await tool("rows_list", { tableId: t2.id })).toEqual(notFound);
});

test("a Job that is over calls nothing", async () => {
  const { context, job, r1, tool } = await setup();
  await context.engine.stopRun(job.runId);
  expect(await tool("rows_get", { id: r1.id })).toEqual({ ok: false, error: "This Job is over" });
  expect(await toolsOf(context.db, job)).toEqual([]);
});

test("an identity that doesn't match its run calls nothing", async () => {
  const { context, job, r1 } = await setup();
  for (const wrong of [
    { ...job, runId: "run_nobody" },
    { ...job, workspaceId: "ws_nobody" },
    { ...job, agentId: "agent_nobody" },
  ]) {
    expect(await callPlatformTool(context, wrong, "rows_get", { id: r1.id })).toEqual({ ok: false, error: "This Job is over" });
  }
});

test("invalid input is refused with the schema's message, and an unknown tool by name", async () => {
  const { t1, tool } = await setup();
  const bad = await tool("rows_list", { tableId: t1.id, limit: -1 });
  expect(bad).toMatchObject({ ok: false });
  expect((bad as { error: string }).error).toMatch(/limit/);
  expect(await tool("rows_stream", { tableIds: [t1.id] })).toEqual({ ok: false, error: "Unknown tool" });
  expect(await tool("jobs_start", {})).toEqual({ ok: false, error: "Unknown tool" });
  // Changing an agent is a `configure` tool (and needs a proposal): not this Job's.
  expect(await tool("agents_update", {})).toEqual({ ok: false, error: "This agent may not use agents_update" });
});

test("input PostgreSQL can't store is refused before the reads a call makes ahead of its procedure, its field named", async () => {
  const { tool } = await setup();
  // `rows_get` finds the row's table first: the NUL failed that query, "The tool failed".
  expect(await tool("rows_get", { id: "row_\u0000" })).toEqual({
    ok: false,
    error: "“id” contains a character Dispand can't store (NUL or a lone surrogate).",
  });
});

test("a configure Job creates a table and a field, and can't delete either on its own", async () => {
  const { context, t1, name, tool } = await setup(["data", "configure"], () => "all");
  const created = await tool("tables_create", { name: "Invoices" });
  expect(created).toMatchObject({ ok: true, output: { name: "Invoices" } });
  const tableId = (created as { output: { id: string } }).output.id;
  expect(await tool("fields_create", { tableId, name: "Amount", type: "number" })).toMatchObject({ ok: true });
  expect(await tool("rows_create", { tableId })).toMatchObject({ ok: true });
  expect(await tool("fields_update", { id: name.id, name: "Full name" })).toMatchObject({ ok: true });
  expect(await tool("tables_rename", { id: t1.id, name: "People" })).toMatchObject({ ok: true });
  // Deleting and changing a field's type take a proposal a person approved.
  for (const [toolName, input] of [
    ["tables_delete", { id: tableId }],
    ["fields_delete", { id: name.id }],
    ["fields_retype", { id: name.id, type: "number", dryRun: false }],
  ] as const) {
    expect(((await tool(toolName, input)) as { error: string }).error).toMatch(/needs the owner's approval/);
  }
  expect((await call(router.tables.list, undefined, { context })).map((t) => t.name).sort()).toEqual(["Invoices", "Matters", "People"]);
});

test("a procedure's own refusal comes back as its message, and a crash as a plain failure", async () => {
  const { context, job, t1, tool } = await setup(["data", "configure"], () => "all");
  // A second table of the same name: the procedure's own error.
  const dup = await tool("tables_create", { name: "clients" });
  expect(dup).toMatchObject({ ok: false });
  expect((dup as { error: string }).error).not.toBe("The tool failed");
  const broken = {
    ...context,
    db: {
      ...context.db,
      select: context.db.select.bind(context.db),
      selectDistinct: context.db.selectDistinct.bind(context.db),
      transaction: () => Promise.reject(new Error("secret internals: connection string")),
    },
  } as unknown as typeof context;
  const failed = await callPlatformTool(broken, job, "rows_create", { tableId: t1.id });
  expect(failed).toEqual({ ok: false, error: "The tool failed" });
});

test("the session cookie path is unchanged: without a job, a signed-in procedure still needs a session", async () => {
  const { context } = await setup();
  await expect(call(router.tables.list, undefined, { context: { ...context, headers: new Headers() } })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});

test("a Job can add or relabel a field's choices, never remove one: removing clears the rows that use it", async () => {
  const { context, t1, r1, tool } = await setup(["configure"], () => "all");
  const choices = [
    { id: "open", label: "Open" },
    { id: "closed", label: "Closed" },
  ];
  const status = await call(router.fields.create, { tableId: t1.id, name: "Status", type: "single-select", choices }, { context });
  await call(router.rows.update, { id: r1.id, values: { [status.id]: "closed" } }, { context });

  const refusal = { ok: false, error: "Removing a choice clears the rows that use it: only the owner does that." };
  expect(await tool("fields_update", { id: status.id, choices: [choices[0]] })).toEqual(refusal);
  expect(await tool("fields_update", { id: status.id, choices: [] })).toEqual(refusal);
  expect(await call(router.rows.get, { id: r1.id }, { context })).toMatchObject({ values: { [status.id]: "closed" } });
  // Adding one and relabelling another keep every row as it is.
  expect(await tool("fields_update", { id: status.id, choices: [{ id: "open", label: "To do" }, choices[1], { id: "late", label: "Late" }] })).toMatchObject({
    ok: true,
  });
  expect(await call(router.rows.get, { id: r1.id }, { context })).toMatchObject({ values: { [status.id]: "closed" } });
  // The owner still can.
  await call(router.fields.update, { id: status.id, choices: [choices[0]!] }, { context });
  expect((await call(router.rows.get, { id: r1.id }, { context })).values[status.id]).toBeNull();
});

test("a reference field a Job adds names a table within its tables only", async () => {
  const { t1, t2, tool } = await setup(["data", "configure"], (t1) => [t1]);
  expect(await tool("fields_create", { tableId: t1.id, name: "Matter", type: "reference", referencesTableId: t2.id })).toEqual(notFound);
  expect(await tool("fields_create", { tableId: t1.id, name: "Parent", type: "reference", referencesTableId: t1.id })).toMatchObject({ ok: true });
});

test("a Job sees reference labels only from its own tables, and can't delete a row whose references live in a table it can't write", async () => {
  const { context, t1, t2, r1, tool } = await setup(["data", "configure"], (t1) => [t1]);
  // t2's rows name t1's rows; t1's rows name t2's rows.
  const toT1 = await call(router.fields.create, { tableId: t2.id, name: "Client", type: "reference", referencesTableId: t1.id }, { context });
  const toT2 = await call(router.fields.create, { tableId: t1.id, name: "Matter", type: "reference", referencesTableId: t2.id }, { context });
  const matter = await call(router.rows.create, { tableId: t2.id, values: { [toT1.id]: r1.id } }, { context });
  await call(router.rows.update, { id: r1.id, values: { [toT2.id]: matter.id } }, { context });
  // r1 names a row of t2, which the Job can't read: its label isn't given.
  expect(await tool("rows_get", { id: r1.id })).toMatchObject({ ok: true, output: { references: {} } });
  expect(((await tool("rows_list", { tableId: t1.id })) as { output: { references: object } }).output.references).toEqual({});
  // Deleting r1 would clear a cell of t2: refused, and nothing changes.
  expect(await tool("rows_delete", { ids: [r1.id] })).toEqual(notFound);
  expect((await call(router.rows.get, { id: matter.id }, { context })).values[toT1.id]).toBe(r1.id);
});

test("a Job totals its table by the fields' names, and sees no label of a row it can't read in a group", async () => {
  const { context, t1, t2, r1, tool } = await setup();
  const matter = await call(router.fields.create, { tableId: t1.id, name: "Matter", type: "reference", referencesTableId: t2.id }, { context });
  const fee = await call(router.fields.create, { tableId: t1.id, name: "Fee", type: "number" }, { context });
  const secret = await call(router.rows.create, { tableId: t2.id, values: { [t2.fields[0]!.id]: "Secret matter" } }, { context });
  await call(router.rows.update, { id: r1.id, values: { [matter.id]: secret.id, [fee.id]: 19.99 } }, { context });
  const input = {
    tableId: t1.id,
    query: { filters: [{ fieldId: "fee", op: ">", value: "1" }] },
    measure: { op: "sum", fieldId: "Fee" },
    groupBy: { fieldId: "Matter" },
  };
  const result = await tool("rows_summary", input);
  expect(result).toMatchObject({ ok: true, output: { value: "19.99", rows: 1, groups: [{ key: secret.id, value: "19.99", rows: 1 }], references: {} } });
  expect(JSON.stringify(result)).not.toContain("Secret matter");
  expect(await tool("rows_summary", { ...input, measure: { op: "sum", fieldId: "Bill" } })).toEqual({
    ok: false,
    error: "“Clients” has no field “Bill”. Its fields: Name, Matter, Fee",
  });
  expect(await tool("rows_summary", { tableId: t2.id, measure: { op: "count" } })).toEqual(notFound);
});

test("a Job deleting a row clears no cell of a table it can't write, one that came to refer to it during the call included", async () => {
  const { context, t1, t2, r1, r2, tool } = await setup(["data", "configure"], (t1) => [t1]);
  const deleting = PLATFORM_TOOLS.find((t) => t.name === "rows_delete")!;
  const checked = deleting.tables.bind(deleting);
  let client = "";
  // Right after the Job's tables were checked, before the delete: t2 comes to refer to r1.
  const spy = vi.spyOn(deleting, "tables").mockImplementationOnce(async (...args) => {
    const touched = await checked(...args);
    client = (await call(router.fields.create, { tableId: t2.id, name: "Client", type: "reference", referencesTableId: t1.id }, { context })).id;
    await call(router.rows.update, { id: r2.id, values: { [client]: r1.id } }, { context });
    return touched;
  });
  onTestFinished(() => spy.mockRestore());
  expect(await tool("rows_delete", { ids: [r1.id] })).toEqual(notFound);
  expect(spy).toHaveBeenCalledOnce();
  expect((await call(router.rows.get, { id: r2.id }, { context })).values[client]).toBe(r1.id);
  expect(await call(router.rows.get, { id: r1.id }, { context })).toMatchObject({ id: r1.id });
});

test("a table a limited Job creates joins its agent's tables: the Job writes it at once, and a later Job sees it", async () => {
  const { context, agent, t1, t2, tool, anotherJob } = await setup(["data", "configure"], (t1) => [t1]);
  const made = idOf(await tool("tables_create", { name: "Invoices" }));
  const field = await tool("fields_create", { tableId: made, name: "Amount", type: "number" });
  expect(field).toMatchObject({ ok: true });
  expect(await tool("rows_create", { tableId: made, values: { [idOf(field)]: 12 } })).toMatchObject({ ok: true });
  expect(await savedTables(context, agent.id)).toEqual([t1.id, made]);
  // The agent's other conversations may reach it from now on: the Audit says that it was given something.
  const rows = await context.db
    .select({ agentId: audit.resourceId, actor: audit.actor, details: audit.details })
    .from(audit)
    .where(eq(audit.action, "agent.updated"));
  expect(rows).toEqual([{ agentId: agent.id, actor: { type: "job", runId: expect.any(String) }, details: { access: "changed" } }]);
  // Only that table: the other stays out of reach.
  expect(await tool("rows_list", { tableId: t2.id })).toEqual(notFound);
  const later = await anotherJob();
  expect(await later.tool("rows_list", { tableId: made })).toMatchObject({ ok: true });
  expect(await later.tool("rows_list", { tableId: t2.id })).toEqual(notFound);
});

test("a table a Job creates once its agent was made private joins only that Job's tables, never the agent's", async () => {
  const { context, agent, t1, tool } = await setup(["data", "configure"], (t1) => [t1]);
  await context.db.update(agents).set({ access: "private" }).where(eq(agents.id, agent.id));
  const made = idOf(await tool("tables_create", { name: "Invoices" }));
  expect(await savedTables(context, agent.id)).toEqual([t1.id]);
  expect(await context.db.$count(audit, eq(audit.action, "agent.updated"))).toBe(0);
  // Nor does the Job reach it through the agent it may no longer open.
  expect(await tool("rows_list", { tableId: made })).toEqual(notFound);
});

test("a table a Job consulted from its owner's own conversation creates joins their private agent's tables", async () => {
  const { context, agent, t1, job, tool, anotherJob } = await setup(["data", "configure"], (t1) => [t1]);
  await context.db.update(agents).set({ access: "private" }).where(eq(agents.id, agent.id));
  // The owner's unshared conversation, and the Job it consulted: a run of its own, in that conversation.
  const conversation = (await anotherJob()).job.runId;
  await context.db.update(runs).set({ conversationId: conversation, sharedAt: null }).where(eq(runs.id, conversation));
  await context.db.update(runs).set({ conversationId: conversation }).where(eq(runs.id, job.runId));
  const made = idOf(await tool("tables_create", { name: "Invoices" }));
  expect(await savedTables(context, agent.id)).toEqual([t1.id, made]);
  expect(await tool("rows_list", { tableId: made })).toMatchObject({ ok: true });
});

test("a table an every-table Job creates leaves its agent's rights as they are", async () => {
  const { context, agent, tool } = await setup(["data", "configure"], () => "all");
  expect(await tool("tables_create", { name: "Invoices" })).toMatchObject({ ok: true });
  expect(await savedTables(context, agent.id)).toBe("all");
  expect(await context.db.$count(audit, eq(audit.action, "agent.updated"))).toBe(0);
});

test("a configure-only Job lists its tables", async () => {
  const { t1, tool } = await setup(["configure"], (t1) => [t1]);
  expect(await tool("tables_list")).toMatchObject({ ok: true, output: [{ id: t1.id }] });
});

test("two Jobs of one limited agent creating a table at once both keep theirs, and a refused create adds nothing", async () => {
  const { context, agent, t1, tool, anotherJob } = await setup(["data", "configure"], (t1) => [t1]);
  const other = await anotherJob();
  const [a, b] = await Promise.all([tool("tables_create", { name: "Invoices" }), other.tool("tables_create", { name: "Receipts" })]);
  expect(new Set(await savedTables(context, agent.id))).toEqual(new Set([t1.id, idOf(a), idOf(b)]));
  expect(await tool("rows_list", { tableId: idOf(a) })).toMatchObject({ ok: true });
  expect(await other.tool("rows_list", { tableId: idOf(b) })).toMatchObject({ ok: true });
  // Each Job gains its own table only.
  expect(await tool("rows_list", { tableId: idOf(b) })).toEqual(notFound);
  const before = await savedTables(context, agent.id);
  expect(await tool("tables_create", { name: "receipts" })).toMatchObject({ ok: false });
  expect(await savedTables(context, agent.id)).toEqual(before);
});

test("joining a table locks the agent's row and the Job's before it reads them, so no join is lost to another", { tags: ["pglite-only"] }, async () => {
  // The test database runs one transaction at a time: the statements show the locks a real Postgres needs.
  const { context, job, t2 } = await setup(["data", "configure"], (t1) => [t1]);
  const { db, statements } = await recordingDb(context.db);
  await db.transaction((tx) => joinCreatedTable(tx, job, t2.id));
  const at = (re: RegExp) => statements.findIndex((q) => re.test(q));
  expect(at(/from "agents".* for update/s)).toBeGreaterThanOrEqual(0);
  // Its list read and its row added once the agent is held: a save it waited for is seen whole.
  expect(at(/from "agents".* for update/s)).toBeLessThan(at(/^select .* from "agent_tables"/s));
  expect(at(/from "agents".* for update/s)).toBeLessThan(at(/^insert into "agent_tables"/));
  expect(at(/^select (?:(?!from ).)*from "runs".* for update/s)).toBeGreaterThanOrEqual(0);
  expect(at(/^select (?:(?!from ).)*from "runs".* for update/s)).toBeLessThan(at(/^update "runs"/));
  expect(at(/^select .* from "agents"(?!.* for update)/s)).toBe(-1);
  // The agent first, then the run, as an agent's delete does (`deleteAgents`): no deadlock between the two.
  expect(at(/from "agents".* for update/s)).toBeLessThan(at(/^select (?:(?!from ).)*from "runs".* for update/s));
});

test("an agent at the most tables it may have can't create one more; a deleted table frees its place", async () => {
  const { context, agent, tool, job, t1, t2 } = await setup(["data", "configure"], (t1) => [t1]);
  const more = Array.from({ length: MAX_AGENT_TABLES - 2 }, (_, i) => ({
    id: `tbl_${i}`,
    workspaceId: context.workspaceId,
    ownerId: context.ownerId,
    name: `More ${i}`,
  }));
  await context.db.insert(tables).values(more);
  const full = [t1.id, t2.id, ...more.map((t) => t.id)];
  await context.db.insert(agentTables).values(full.slice(1).map((tableId) => ({ agentId: agent.id, tableId })));
  expect(await tool("tables_create", { name: "Invoices" })).toMatchObject({ ok: false, error: expect.stringContaining(`${MAX_AGENT_TABLES} tables`) });
  expect(new Set(await savedTables(context, agent.id))).toEqual(new Set(full));
  expect(await call(router.tables.list, {}, { context })).toHaveLength(MAX_AGENT_TABLES);
  expect((await context.db.select({ snapshot: runs.snapshot }).from(runs).where(eq(runs.id, job.runId)))[0]!.snapshot!.tables).toHaveLength(1);
  // A deleted table leaves the lists that name it (the cascade), and a table made after it joins.
  await call(router.tables.delete, { id: t2.id }, { context });
  const left = full.filter((id) => id !== t2.id);
  expect(new Set(await savedTables(context, agent.id))).toEqual(new Set(left));
  const made = idOf(await tool("tables_create", { name: "Invoices" }));
  expect(new Set(await savedTables(context, agent.id))).toEqual(new Set([...left, made]));
});

test("a table's deletion locks and writes no agent: the agents' rows that list it go by cascade", { tags: ["pglite-only"] }, async () => {
  const { context, agent, t2 } = await setup(["data"], (t1, t2) => [t1, t2]);
  const { db, statements } = await recordingDb(context.db);
  await call(router.tables.delete, { id: t2.id }, { context: { ...context, db } });
  expect(statements.some((q) => q.startsWith('delete from "tables"'))).toBe(true);
  // Read, for the Audit rows of those that lose it: without a lock.
  expect(statements.filter((q) => /"agents"/.test(q) && !/^select (?!.* for )/s.test(q))).toEqual([]);
  expect(await savedTables(context, agent.id)).not.toContain(t2.id);
});

test("a Job's change of a table, a field or a row whose Audit row can't be written isn't made", async () => {
  const { context, t1, t2, r1, name, tool } = await setup(["data", "configure"], () => "all");
  const phone = await call(router.fields.create, { tableId: t1.id, name: "Phone", type: "text" }, { context });
  // Deleted apart from Phone: an approved item that names a field whose change was refused is never made.
  const fax = await call(router.fields.create, { tableId: t1.id, name: "Fax", type: "text" }, { context });
  const csv = (await call(router.files.upload, { tableId: t1.id, file: new File(["Name\nGrace\n"], "people.csv") }, { context })).id;
  const calls: Record<string, Record<string, unknown>> = {
    tables_create: { name: "Invoices" },
    tables_rename: { id: t1.id, name: "People" },
    tables_set_primitive: { id: t1.id, primitive: true },
    tables_delete: { id: t2.id },
    fields_create: { tableId: t1.id, name: "Amount", type: "number" },
    fields_update: { id: name.id, name: "Full name" },
    fields_reorder: { tableId: t1.id, fieldIds: [phone.id, name.id, fax.id] },
    fields_retype: { id: phone.id, type: "number", dryRun: false },
    fields_delete: { id: fax.id },
    rows_create: { tableId: t1.id, values: { [name.id]: "Grace" } },
    rows_update: { id: r1.id, values: { [name.id]: "Ada L." } },
    rows_delete: { ids: [r1.id] },
    rows_import_file: { tableId: t1.id, attachmentId: csv, dryRun: false },
  };
  // Every tool of a Job's that changes a table, a field or a row.
  const changing = PLATFORM_TOOLS.filter((t) => /^(tables|fields|rows)\./.test(t.path) && (t.write || t.grant)).map((t) => t.name);
  expect(Object.keys(calls).sort()).toEqual(changing.sort());
  // Those that take a person's approval have it, each as it is called.
  const approval = ["tables_delete", "fields_retype", "fields_delete"];
  const proposed = await tool("propose", {
    outcome: "Tidy the tables",
    difference: "They hold only what is used.",
    items: approval.map((name) => ({ tool: name, input: calls[name] })),
  });
  const proposalId = (proposed as { output: { proposalId: string } }).output.proposalId;
  await approveAs(context.db, proposalId, context.ownerId);
  const { db } = context;
  // What a change could leave, the rows of the Audit written after a failed call aside.
  const state = async () => ({
    tables: await db.select().from(tables).orderBy(tables.id),
    fields: await db.select().from(fields).orderBy(fields.id),
    rows: await db.select().from(rows).orderBy(rows.id),
    events: await db.select({ id: events.id }).from(events).orderBy(events.id),
    audit: await db
      .select({ id: audit.id })
      .from(audit)
      .where(not(and(eq(audit.action, "platform.call"), eq(audit.result, "failed"))!))
      .orderBy(audit.id),
  });
  const before = await state();
  const failing = failingAudit(db, "platform.call");
  onTestFinished(() => failing.mockRestore());
  for (const [name, input] of Object.entries(calls)) {
    expect(await tool(name, input), name).toEqual({ ok: false, error: "The tool failed" });
    expect(await state(), name).toEqual(before);
  }
  failing.mockRestore();
  // Each has its row, written after it: it failed.
  const failed = await db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "platform.call"), eq(audit.result, "failed")))
    .orderBy(audit.at, audit.id);
  expect(failed.map((r) => (r.details as { tool: string }).tool)).toEqual(Object.keys(calls));
  // Once its row can be written, the change is made with it, once.
  const made = await tool("tables_rename", calls.tables_rename);
  expect(made).toMatchObject({ ok: true, output: { name: "People" } });
  const renamed = await db
    .select({ result: audit.result, resourceId: audit.resourceId })
    .from(audit)
    .where(and(eq(audit.action, "platform.call"), eq(audit.resourceId, t1.id)));
  expect(renamed).toEqual([{ result: "ok", resourceId: t1.id }]);
});

test("a trigger's check names a table the Job may reach, as its watched table does: a create or an update naming another is not found", async () => {
  const { agent, t2, tool, trigger } = await setup(["data", "configure"]);
  const create = { agentId: agent.id, name: "Check", instructions: "Work.", config: { kind: "manual", placement: "button" }, doneWhen: { wroteIn: t2.id } };
  expect(await tool("triggers_create", create)).toEqual(notFound);
  expect(await tool("triggers_update", { id: trigger.id, doneWhen: { wroteIn: t2.id } })).toEqual(notFound);
});

test("an agent still turns off its own trigger once the table its check named is deleted: a table that is gone is no one's", async () => {
  const { context, t2, tool, trigger } = await setup(["data", "configure"]);
  await context.db
    .update(triggers)
    .set({ doneWhen: { wroteIn: t2.id } })
    .where(eq(triggers.id, trigger.id));
  await call(router.tables.delete, { id: t2.id }, { context });
  expect(await tool("triggers_update", { id: trigger.id, enabled: false })).toMatchObject({ ok: true });
});
