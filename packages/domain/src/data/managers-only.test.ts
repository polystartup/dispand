import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { say } from "../messages/index.ts";
import { audit, tables, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { failingAudit, jobIdentity, ownerContext, personContext } from "../runners/test-support.ts";
import { callPlatformTool } from "../platform/call.ts";
import { narrow } from "../platform/rights.ts";
import { openAttachment } from "./files.ts";
import { inScope, mayOpenTable } from "./table-access.ts";

// A table only managers can open, at the doors people have: a member and a Read-only person find, open and receive
// nothing of it, and get for its ids what they get for an id of nothing.

type Ctx = Awaited<ReturnType<typeof ownerContext>>;

/** Two tables: Clients, whose rows name a row of Salaries, which only managers open. */
async function setup() {
  const owner = await ownerContext();
  const salaries = await call(router.tables.create, { name: "Salaries" }, { context: owner });
  const scan = await call(router.fields.create, { tableId: salaries.id, name: "Payslip", type: "attachment" }, { context: owner });
  const file = await call(router.files.upload, { tableId: salaries.id, file: new File(["pay"], "march.txt") }, { context: owner });
  const nameOf = (t: typeof salaries) => t.fields[0]!.id;
  const secret = await call(
    router.rows.create,
    { tableId: salaries.id, values: { [nameOf(salaries)]: "Boss earns 9", [scan.id]: [file.id] } },
    { context: owner },
  );
  const clients = await call(router.tables.create, { name: "Clients" }, { context: owner });
  const link = await call(router.fields.create, { tableId: clients.id, name: "Payer", type: "reference", referencesTableId: salaries.id }, { context: owner });
  const client = await call(router.rows.create, { tableId: clients.id, values: { [nameOf(clients)]: "Acme", [link.id]: secret.id } }, { context: owner });
  const people = {
    member: await personContext(owner, "mem", "member"),
    reader: await personContext(owner, "rea", "reader"),
    manager: await personContext(owner, "man", "manager"),
  };
  await call(router.tables.setManagersOnly, { id: salaries.id, managersOnly: true }, { context: owner });
  return { owner, ...people, salaries, scan, file, secret, clients, link, client };
}

const refusal = async (work: Promise<unknown>) => {
  const err = await work.then(
    () => undefined,
    (e: { code?: string; message?: string; data?: unknown }) => e,
  );
  return err && { code: err.code, message: err.message, data: err.data };
};

test("managers only › a manager alone turns it on and off, with its Audit row in the same transaction", async () => {
  const s = await setup();
  const set = (context: Ctx, managersOnly: boolean) => call(router.tables.setManagersOnly, { id: s.salaries.id, managersOnly }, { context });
  for (const person of [s.member, s.reader]) await expect(set(person, false)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(call(router.tables.setManagersOnly, { id: "tbl_none", managersOnly: true }, { context: s.manager })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  const spy = failingAudit(s.owner.db, "table.updated");
  await expect(set(s.manager, false)).rejects.toThrow();
  spy.mockRestore();
  const marked = async () => (await s.owner.db.select().from(tables).where(eq(tables.id, s.salaries.id)))[0]!.managersOnly;
  expect(await marked()).toBe(true);
  await set(s.manager, false);
  expect(await marked()).toBe(false);
  expect((await call(router.tables.get, { id: s.salaries.id }, { context: s.member })).name).toBe("Salaries");
  const rows = await s.owner.db.select().from(audit).where(eq(audit.action, "table.updated")).orderBy(audit.id);
  expect(rows.map((r) => ({ actor: r.actor, type: r.resourceType, id: r.resourceId, details: r.details }))).toEqual([
    { actor: { type: "user", userId: s.owner.ownerId }, type: "table", id: s.salaries.id, details: { managersOnly: true } },
    { actor: { type: "user", userId: "man" }, type: "table", id: s.salaries.id, details: { managersOnly: false } },
  ]);
});

test("managers only › a member and a Read-only person get for its table, rows and fields what an id of nothing gets", async () => {
  const s = await setup();
  const name = s.salaries.fields[0]!.id;
  /** Each call with the ids of the table, then with ids of nothing. */
  const reads = (tableId: string, rowId: string) => [
    [router.tables.get, { id: tableId }],
    [router.rows.list, { tableId }],
    [router.rows.get, { id: rowId }],
  ];
  const writes = (tableId: string, rowId: string, fieldId: string, scan: string) => [
    [router.tables.rename, { id: tableId, name: "Mine" }],
    [router.tables.setPrimitive, { id: tableId, primitive: true }],
    [router.tables.delete, { id: tableId }],
    [router.fields.create, { tableId, name: "Extra", type: "text" }],
    [router.fields.update, { id: fieldId, name: "Other" }],
    [router.fields.reorder, { tableId, fieldIds: [fieldId] }],
    [router.fields.retype, { id: fieldId, type: "number", dryRun: true }],
    [router.fields.delete, { id: fieldId }],
    [router.rows.create, { tableId }],
    [router.rows.update, { id: rowId, values: { [fieldId]: "x" } }],
    [router.rows.editFiles, { id: rowId, fieldId: scan, add: [], remove: [] }],
    [router.rows.delete, { ids: [rowId] }],
    [router.files.upload, { tableId, file: new File(["x"], "x.txt") }],
  ];
  for (const [context, calls] of [
    [s.member, (...ids: [string, string, string, string]) => [...reads(ids[0], ids[1]), ...writes(...ids)]],
    [s.reader, (...ids: [string, string, string, string]) => reads(ids[0], ids[1])],
  ] as const) {
    const [real, none] = [calls(s.salaries.id, s.secret.id, name, s.scan.id), calls("tbl_none", "row_none", "fld_none", "fld_none")];
    for (const [i, [procedure, input]] of real.entries()) {
      const at = JSON.stringify(input);
      const refused = await refusal(call(procedure as never, input as never, { context }));
      expect(refused, at).toMatchObject({ code: "NOT_FOUND" });
      const [missing, nothing] = none[i]!;
      expect(refused, at).toEqual(await refusal(call(missing as never, nothing as never, { context })));
    }
    expect((await call(router.tables.list, undefined, { context })).map((t) => t.name)).toEqual(["Clients"]);
  }
  // A manager has it whole.
  expect((await call(router.tables.list, undefined, { context: s.manager })).map((t) => [t.name, t.managersOnly])).toEqual([
    ["Clients", false],
    ["Salaries", true],
  ]);
  expect((await call(router.rows.get, { id: s.secret.id }, { context: s.manager })).values[name]).toBe("Boss earns 9");
});

test("managers only › a link to one of its rows is a hidden row to whoever can't open it", async () => {
  const s = await setup();
  for (const context of [s.member, s.reader]) {
    const listed = await call(router.rows.list, { tableId: s.clients.id }, { context });
    const hidden = { [s.secret.id]: { label: "", tableId: s.salaries.id, managersOnly: true, hidden: true } };
    expect(listed.references).toEqual(hidden);
    expect((await call(router.rows.get, { id: s.client.id }, { context })).references).toEqual(hidden);
  }
  const { references } = await call(router.rows.list, { tableId: s.clients.id }, { context: s.manager });
  expect(references[s.secret.id]).toEqual({ label: "Boss earns 9", tableId: s.salaries.id, managersOnly: true });
});

test("managers only › its files open for managers alone; a chat's file is unchanged", async () => {
  const s = await setup();
  const open = (context: Ctx, id: string) => openAttachment(context.db, context.files, context.ownerId, id);
  expect(await open(s.member, s.file.id)).toBeNull();
  expect(await open(s.reader, s.file.id)).toBeNull();
  expect(await open(s.manager, s.file.id)).toMatchObject({ name: "march.txt" });
  const held = await call(router.files.hold, { file: new File(["mine"], "mine.txt") }, { context: s.member });
  expect(await open(s.member, held.id)).toMatchObject({ name: "mine.txt" });
});

test("managers only › the search leaves out the table, its fields and its memory", async () => {
  const s = await setup();
  await call(
    router.memories.write,
    { where: { scope: "table", tableId: s.salaries.id }, entry: { path: "pay.md", name: "Pay day", description: "When", type: "fact", body: "Salaries" } },
    { context: s.owner },
  );
  const search = (context: Ctx, query: string) => call(router.search.resources, { query }, { context });
  for (const context of [s.member, s.reader])
    for (const query of ["salar", "paysl", "pay day"]) expect(await search(context, query), query).toMatchObject({ tables: [], fields: [], memories: [] });
  expect((await search(s.manager, "salar")).tables).toEqual([{ id: s.salaries.id, name: "Salaries" }]);
  expect((await search(s.manager, "paysl")).fields).toMatchObject([{ name: "Payslip" }]);
  expect((await search(s.manager, "pay day")).memories).toMatchObject([{ name: "Pay day" }]);
});

test("managers only › an open view of its rows ends at the next change, as for a table that isn't there", async () => {
  const s = await setup();
  await call(router.tables.setManagersOnly, { id: s.salaries.id, managersOnly: false }, { context: s.owner });
  const events = await call(router.rows.stream, { tableIds: [s.salaries.id] }, { context: s.member });
  const first = events.next();
  await call(router.tables.rename, { id: s.salaries.id, name: "Pay" }, { context: s.owner });
  expect((await first).value).toMatchObject({ type: "schema" });
  const next = refusal(events.next());
  await call(router.tables.setManagersOnly, { id: s.salaries.id, managersOnly: true }, { context: s.owner });
  expect(await next).toMatchObject({ code: "NOT_FOUND", data: say("data.table.notFound") });
  const again = await call(router.rows.stream, { tableIds: [s.salaries.id] }, { context: s.member });
  expect(await refusal(again.next())).toMatchObject({ code: "NOT_FOUND", data: say("data.table.notFound") });
});

test("managers only › the role is read live: a new manager reads it at once, a former one is refused at the next call", async () => {
  const s = await setup();
  const become = (role: "manager" | "member") =>
    s.owner.db
      .update(workspaceMembers)
      .set({ role })
      .where(and(eq(workspaceMembers.userId, "mem"), eq(workspaceMembers.workspaceId, s.owner.workspaceId)));
  const read = () => call(router.rows.list, { tableId: s.salaries.id }, { context: s.member });
  await expect(read()).rejects.toMatchObject({ code: "NOT_FOUND" });
  await become("manager");
  expect((await read()).total).toBe(1);
  await become("member");
  await expect(read()).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("managers only › a link field to it is a manager's to make", async () => {
  const s = await setup();
  const link = (context: Ctx) =>
    call(router.fields.create, { tableId: s.clients.id, name: "Second", type: "reference", referencesTableId: s.salaries.id }, { context });
  await expect(link(s.member)).rejects.toMatchObject({ code: "FORBIDDEN", data: say("data.field.managersOnlyLink") });
  const parent = { id: s.clients.id, primitive: true, parent: { tableId: s.salaries.id, required: false } };
  await expect(call(router.tables.setPrimitive, parent, { context: s.member })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: say("data.field.managersOnlyLink"),
  });
  expect(await link(s.manager)).toMatchObject({ referencesTableId: s.salaries.id });
});

test("managers only › what a deletion clears in it is a manager's to clear, and its name is told to no one else", async () => {
  const s = await setup();
  const refer = await call(
    router.fields.create,
    { tableId: s.salaries.id, name: "Client", type: "reference", referencesTableId: s.clients.id },
    { context: s.owner },
  );
  const free = await call(router.rows.create, { tableId: s.clients.id }, { context: s.owner });
  await call(router.rows.update, { id: s.secret.id, values: { [refer.id]: s.client.id } }, { context: s.owner });
  // No row of it names this one: nothing is cleared, and the member deletes it as before.
  await call(router.rows.delete, { ids: [free.id] }, { context: s.member });
  await expect(call(router.rows.delete, { ids: [s.client.id] }, { context: s.member })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.tables.delete, { id: s.clients.id }, { context: s.member })).rejects.toMatchObject({
    data: say("data.table.referredByOther"),
  });
  await call(router.rows.delete, { ids: [s.client.id] }, { context: s.manager });
  expect((await call(router.rows.get, { id: s.secret.id }, { context: s.manager })).values[refer.id]).toBeNull();
});

test('managers only › a table scope of "all" is every table but those, and a list names what it names', () => {
  const [open, closed] = [
    { id: "a", managersOnly: false },
    { id: "b", managersOnly: true },
  ];
  expect([inScope("all", open!), inScope("all", closed!)]).toEqual([true, false]);
  expect([inScope(["b"], open!), inScope(["b"], closed!)]).toEqual([false, true]);
  expect(narrow("all", "all", ["b"])).toBe("all");
  // A Job made on every table gains none its agent was given by name since.
  expect(narrow("all", ["a", "b"], ["b"])).toEqual(["a"]);
  expect(narrow(["a", "b"], "all", ["b"])).toEqual(["a"]);
  expect(narrow(["a", "b"], ["b"], ["b"])).toEqual(["b"]);
});

test("managers only › no Job opens one yet, on every table or given it by name", async () => {
  const s = await setup();
  const job = await jobIdentity(s.owner);
  const { runId, workspaceId } = job;
  expect(await mayOpenTable(s.owner.db, { type: "job", runId, workspaceId }, { id: s.salaries.id, managersOnly: true })).toBe(false);
  const tool = (name: string, input: unknown = {}) => callPlatformTool(s.owner, job, name, input);
  const [agent] = await call(router.agents.list, undefined, { context: s.owner });
  const { harnessId, name, systemPrompt } = agent!;
  for (const dataTables of ["all" as const, [s.salaries.id, s.clients.id]]) {
    await call(
      router.agents.update,
      { id: agent!.id, harnessId, name, systemPrompt, skillPackageIds: [], toolIds: [], bundles: ["data", "configure"], dataTables },
      { context: s.owner },
    );
    const { runId } = await jobIdentity(s.owner, agent!.id);
    job.runId = runId;
    const listed = await tool("tables_list");
    expect(listed).toMatchObject({ ok: true, output: [{ name: "Clients" }] });
    expect(JSON.stringify(listed)).not.toContain("Salaries");
    for (const [name, input] of [
      ["tables_get", { id: s.salaries.id }],
      ["rows_list", { tableId: s.salaries.id }],
      ["rows_get", { id: s.secret.id }],
      ["rows_create", { tableId: s.salaries.id, values: {} }],
      ["tables_rename", { id: s.salaries.id, name: "x" }],
    ] as const)
      expect(await tool(name, input), name).toEqual({ ok: false, error: "Not found" });
    // The label of its row isn't there either.
    expect(await tool("rows_list", { tableId: s.clients.id })).toMatchObject({ ok: true, output: { references: {} } });
  }
});
