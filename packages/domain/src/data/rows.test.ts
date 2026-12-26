import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { say } from "../messages/index.ts";
import { expect, test } from "vitest";
import { audit, events, fields, organizations, rows, tables, user, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { asCli, jobIdentity, ownerContext, recordingDb, runnerWithClis } from "../runners/test-support.ts";
import { callPlatformTool } from "../platform/call.ts";
import { type Cell, cellSchema, FIELD_TYPES, type FieldSchema } from "./fields.ts";
import { cellText as textCell, ole, xlsx } from "../cloud/test-office.ts";
import { cellProblem, writeRow } from "./rows.ts";

type Ctx = Awaited<ReturnType<typeof ownerContext>>;

async function projects(context: Ctx) {
  const table = await call(router.tables.create, { name: "Projects" }, { context });
  const add = (name: string, type: "number" | "checkbox" | "date" | "single-select" | "attachment" | "url", choices: { id: string; label: string }[] = []) =>
    call(router.fields.create, { tableId: table.id, name, type, choices }, { context });
  return {
    table,
    name: table.fields[0]!,
    price: await add("Price", "number"),
    done: await add("Done", "checkbox"),
    due: await add("Due", "date"),
    status: await add("Status", "single-select", [
      { id: "c_live", label: "Live" },
      { id: "c_idea", label: "Idea" },
    ]),
    logo: await add("Logo", "attachment"),
  };
}

const names = (list: { values: Record<string, Cell> }[], fieldId: string) => list.map((r) => r.values[fieldId]);

test("rows CRUD and total", async () => {
  const context = await ownerContext();
  const { table, name, price } = await projects(context);
  const a = await call(router.rows.create, { tableId: table.id, values: { [name.id]: "Alpha", [price.id]: 3 } }, { context });
  expect(a).toMatchObject({ id: expect.stringMatching(/^row_/), tableId: table.id, values: { [name.id]: "Alpha", [price.id]: 3 } });
  const b = await call(router.rows.create, { tableId: table.id }, { context });
  expect(b.values).toEqual({});
  expect(await call(router.rows.get, { id: a.id }, { context })).toEqual({
    ...a,
    fields: [
      { id: name.id, name: name.name, type: name.type },
      { id: price.id, name: price.name, type: price.type },
    ],
    attachments: {},
    references: {},
  });

  const updated = await call(router.rows.update, { id: a.id, values: { [price.id]: null } }, { context });
  expect(updated.values).toEqual({ [name.id]: "Alpha", [price.id]: null });

  const page = await call(router.rows.list, { tableId: table.id, limit: 1 }, { context });
  expect(page).toMatchObject({ total: 2, rows: [{ id: a.id }] });
  expect((await call(router.rows.list, { tableId: table.id, offset: 1 }, { context })).rows.map((r) => r.id)).toEqual([b.id]);

  await call(router.rows.delete, { ids: [a.id, b.id] }, { context });
  expect(await call(router.rows.list, { tableId: table.id }, { context })).toEqual({ rows: [], total: 0, attachments: {}, references: {} });
  await expect(call(router.rows.get, { id: a.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("filters: contains matches % and _ literally", async () => {
  const context = await ownerContext();
  const { table, name } = await projects(context);
  for (const text of ["50%", "5_0", "500"]) await call(router.rows.create, { tableId: table.id, values: { [name.id]: text } }, { context });
  const find = async (value: string, op: "contains" | "not-contains" = "contains") =>
    names((await call(router.rows.list, { tableId: table.id, query: { filters: [{ fieldId: name.id, op, value }], sort: [] } }, { context })).rows, name.id);
  expect(await find("%")).toEqual(["50%"]);
  expect(await find("_")).toEqual(["5_0"]);
  expect(await find("5")).toEqual(["50%", "5_0", "500"]);
  expect(await find("%", "not-contains")).toEqual(["5_0", "500"]);
});

test("filters and sorts by type", async () => {
  const context = await ownerContext();
  const { table, name, price, done, due, status, logo } = await projects(context);
  const rowsIn: Record<string, Cell>[] = [
    { [name.id]: "a", [price.id]: 10, [done.id]: true, [due.id]: "2026-11-04", [status.id]: "c_idea", [logo.id]: [] },
    { [name.id]: "b", [price.id]: 2, [done.id]: false, [due.id]: "2026-01-15", [status.id]: "c_live" },
    { [name.id]: "c", [price.id]: null, [due.id]: null, [logo.id]: null },
    { [name.id]: "" },
  ];
  for (const values of rowsIn) await call(router.rows.create, { tableId: table.id, values }, { context });
  const list = async (query: object) =>
    names((await call(router.rows.list, { tableId: table.id, query: { filters: [], sort: [], ...query } }, { context })).rows, name.id);

  // Numbers sort as numbers, empty last either way.
  expect(await list({ sort: [{ fieldId: price.id, dir: "asc" }] })).toEqual(["b", "a", "c", ""]);
  expect(await list({ sort: [{ fieldId: price.id, dir: "desc" }] })).toEqual(["a", "b", "c", ""]);
  expect(await list({ filters: [{ fieldId: price.id, op: ">", value: "3" }] })).toEqual(["a"]);
  expect(await list({ filters: [{ fieldId: price.id, op: "!=", value: "10" }] })).toEqual(["b", "c", ""]);
  // Unchecked includes false and missing.
  expect(await list({ filters: [{ fieldId: done.id, op: "unchecked" }] })).toEqual(["b", "c", ""]);
  expect(await list({ filters: [{ fieldId: done.id, op: "checked" }] })).toEqual(["a"]);
  // Dates compare as calendar dates.
  expect(await list({ filters: [{ fieldId: due.id, op: "before", value: "2026-06-01" }] })).toEqual(["b"]);
  expect(await list({ sort: [{ fieldId: due.id, dir: "asc" }] })).toEqual(["b", "a", "c", ""]);
  // A single select sorts by choice order (Live before Idea), and filters by label.
  expect(await list({ sort: [{ fieldId: status.id, dir: "asc" }] })).toEqual(["b", "a", "c", ""]);
  expect(await list({ filters: [{ fieldId: status.id, op: "is", value: "idea" }] })).toEqual(["a"]);
  expect(await list({ filters: [{ fieldId: status.id, op: "is-not", value: "Idea" }] })).toEqual(["b", "c", ""]);
  // Empty is missing, null, "" or [].
  expect(await list({ filters: [{ fieldId: logo.id, op: "empty" }] })).toEqual(["a", "b", "c", ""]);
  expect(await list({ filters: [{ fieldId: name.id, op: "empty" }] })).toEqual([""]);
  expect(await list({ filters: [{ fieldId: price.id, op: "empty" }] })).toEqual(["c", ""]);
  expect(await list({ filters: [{ fieldId: price.id, op: "not-empty" }] })).toEqual(["a", "b"]);
  // Text sorts case-insensitively, empty last; filters are ANDed.
  expect(await list({ sort: [{ fieldId: name.id, dir: "desc" }] })).toEqual(["c", "b", "a", ""]);
  expect(
    await list({
      filters: [
        { fieldId: price.id, op: "not-empty" },
        { fieldId: done.id, op: "unchecked" },
      ],
    }),
  ).toEqual(["b"]);
});

test("update merges cells: two concurrent updates of different cells both land", async () => {
  const context = await ownerContext();
  const { table, name, price } = await projects(context);
  const row = await call(router.rows.create, { tableId: table.id }, { context });
  await Promise.all([
    call(router.rows.update, { id: row.id, values: { [name.id]: "Alpha" } }, { context }),
    call(router.rows.update, { id: row.id, values: { [price.id]: 5 } }, { context }),
  ]);
  expect((await call(router.rows.get, { id: row.id }, { context })).values).toEqual({ [name.id]: "Alpha", [price.id]: 5 });
});

test("a write racing a retype is checked against the new type", async () => {
  const context = await ownerContext();
  const { table, name } = await projects(context);
  const row = await call(router.rows.create, { tableId: table.id, values: { [name.id]: "12" } }, { context });
  // A schema change holds the table's row (as fields.retype does) while the write is sent.
  let write: Promise<unknown> | undefined;
  await context.db.transaction(async (tx) => {
    await tx.select().from(tables).where(eq(tables.id, table.id)).for("update");
    write = call(router.rows.update, { id: row.id, values: { [name.id]: "7" } }, { context }).catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await tx.update(fields).set({ type: "number" }).where(eq(fields.id, name.id));
    await tx
      .update(rows)
      .set({ values: { [name.id]: 12 } })
      .where(eq(rows.id, row.id));
  });
  expect(await write).toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("“Name”") });
  expect((await call(router.rows.get, { id: row.id }, { context })).values).toEqual({ [name.id]: 12 });
});

test("writeRow takes the table's row FOR SHARE before it reads the fields", { tags: ["pglite-only"] }, async () => {
  const { db, statements } = await recordingDb();
  await db.insert(user).values({ id: "user_1", name: "Ada", email: "ada@example.com" });
  await db.insert(organizations).values({ id: "org_1" });
  await db.insert(workspaces).values({ id: "ws_1", organizationId: "org_1" });
  await db.insert(tables).values({ id: "tbl_1", ownerId: "user_1", workspaceId: "ws_1", name: "T" });
  await db.insert(fields).values({ id: "fld_1", ownerId: "user_1", tableId: "tbl_1", name: "Name", type: "text", position: 0 });
  statements.length = 0;
  const result = await db.transaction((tx) =>
    writeRow(tx, { ownerId: "user_1", workspaceId: "ws_1", tableId: "tbl_1", values: { fld_1: "x" }, actor: { type: "user", userId: "user_1" } }),
  );
  expect(result).toMatchObject({ row: { values: { fld_1: "x" } } });
  const lock = statements.findIndex((q) => /from "tables".* for share/s.test(q));
  const read = statements.findIndex((q) => /from "fields"/.test(q));
  expect(lock).toBeGreaterThanOrEqual(0);
  expect(lock).toBeLessThan(read);
});

test("an unknown field or a value of the wrong type is refused", async () => {
  const context = await ownerContext();
  const { table, name, price, due } = await projects(context);
  const row = await call(router.rows.create, { tableId: table.id, values: { [name.id]: "Alpha" } }, { context });
  await expect(call(router.rows.create, { tableId: table.id, values: { fld_nope: "x" } }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: expect.stringContaining("fld_nope"),
  });
  await expect(call(router.rows.update, { id: row.id, values: { [price.id]: "7" } }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: expect.stringContaining("“Price”"),
  });
  await expect(call(router.rows.update, { id: row.id, values: { [due.id]: "tomorrow" } }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: expect.stringContaining("“Due”"),
  });
  await expect(call(router.rows.update, { id: row.id, values: { [name.id]: "x".repeat(10_001) } }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  // Nothing was written.
  expect((await call(router.rows.get, { id: row.id }, { context })).values).toEqual({ [name.id]: "Alpha" });
  expect((await call(router.rows.list, { tableId: table.id }, { context })).total).toBe(1);
});

test("a select value that isn't a choice is refused", async () => {
  const context = await ownerContext();
  const { table, status } = await projects(context);
  await expect(call(router.rows.create, { tableId: table.id, values: { [status.id]: "c_other" } }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: expect.stringContaining("“Status”"),
  });
  // The label isn't the value either: the grid sends choice ids.
  await expect(call(router.rows.create, { tableId: table.id, values: { [status.id]: "Live" } }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  expect((await call(router.rows.create, { tableId: table.id, values: { [status.id]: "c_live" } }, { context })).values).toEqual({
    [status.id]: "c_live",
  });
});

test("list refuses a page over 500 and a query with an unknown field", async () => {
  const context = await ownerContext();
  const { table, price } = await projects(context);
  await expect(call(router.rows.list, { tableId: table.id, limit: 501 }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    call(router.rows.list, { tableId: table.id, query: { filters: [{ fieldId: "fld_gone", op: "empty" }], sort: [] } }, { context }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    call(router.rows.list, { tableId: table.id, query: { filters: [{ fieldId: price.id, op: ">", value: "lots" }], sort: [] } }, { context }),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "“Price”: expected a number, got “lots”.",
    data: say("data.cell.got.number", { field: "Price", value: "lots" }),
  });
});

test("delete refuses ids of another table or workspace", async () => {
  const context = await ownerContext();
  const { table } = await projects(context);
  const other = await call(router.tables.create, { name: "Other" }, { context });
  const a = await call(router.rows.create, { tableId: table.id }, { context });
  const b = await call(router.rows.create, { tableId: other.id }, { context });
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(tables).values({ id: "tbl_other", workspaceId: "ws_other", ownerId: "user_other", name: "Secrets" });
  await context.db.insert(rows).values({ id: "row_other", ownerId: "user_other", tableId: "tbl_other", values: {} });

  await expect(call(router.rows.delete, { ids: [a.id, b.id] }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.rows.delete, { ids: [a.id, "row_other"] }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.rows.delete, { ids: ["row_other"] }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await context.db.select({ id: rows.id }).from(rows).orderBy(rows.id)).toHaveLength(3);
});

test("stream yields row changes of the tables asked for only", async () => {
  const context = await ownerContext();
  const { table, name } = await projects(context);
  const other = await call(router.tables.create, { name: "Other" }, { context });
  const abort = new AbortController();
  const stream = await call(router.rows.stream, { tableIds: [table.id] }, { context, signal: abort.signal });
  const first = stream.next();
  await call(router.rows.create, { tableId: other.id }, { context });
  const row = await call(router.rows.create, { tableId: table.id, values: { [name.id]: "A" } }, { context });
  expect((await first).value).toEqual({ type: "rows", tableId: table.id, rowIds: [row.id] });
  await call(router.fields.update, { id: name.id, name: "Title" }, { context });
  expect((await stream.next()).value).toEqual({ type: "schema", tableId: table.id });
  await call(router.rows.delete, { ids: [row.id] }, { context });
  expect((await stream.next()).value).toEqual({ type: "rows", tableId: table.id, rowIds: [row.id] });
  abort.abort();
  await stream.return?.(undefined);
});

test("another workspace's table can't be listed, written or streamed", async () => {
  const context = await ownerContext();
  const { table } = await projects(context);
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(tables).values({ id: "tbl_other", workspaceId: "ws_other", ownerId: "user_other", name: "Secrets" });
  await context.db.insert(fields).values({ id: "fld_other", ownerId: "user_other", tableId: "tbl_other", name: "Name", type: "text", position: 0 });
  await context.db.insert(rows).values({ id: "row_other", ownerId: "user_other", tableId: "tbl_other", values: { fld_other: "kept" } });

  const attempts = [
    () => call(router.rows.list, { tableId: "tbl_other" }, { context }),
    () => call(router.rows.get, { id: "row_other" }, { context }),
    () => call(router.rows.create, { tableId: "tbl_other", values: { fld_other: "mine" } }, { context }),
    () => call(router.rows.update, { id: "row_other", values: { fld_other: "mine" } }, { context }),
    async () => (await call(router.rows.stream, { tableIds: ["tbl_other"] }, { context })).next(),
    async () => (await call(router.rows.stream, { tableIds: [table.id, "tbl_other"] }, { context })).next(),
  ];
  for (const attempt of attempts) await expect(attempt()).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await context.db.select().from(rows).where(eq(rows.tableId, "tbl_other"))).toMatchObject([{ id: "row_other", values: { fld_other: "kept" } }]);
});

test("a value a field's schema refuses is a keyed message of that field, whichever kind of check refused it", () => {
  const problem = (type: FieldSchema["type"], value: unknown) => {
    const field: FieldSchema = { id: "f", name: "F", type, choices: [{ id: "c_a", label: "A" }] };
    const checked = cellSchema(field).safeParse(value);
    return checked.success ? null : cellProblem(field, checked.error.issues[0]);
  };
  expect(problem("reference", "Ada")).toEqual(say("data.cell.expected.rowId", { field: "F" }));
  expect(problem("url", "ftp://x")).toEqual(say("data.cell.expected.url", { field: "F" }));
  expect(problem("date", "2026-02-30")).toEqual(say("data.cell.expected.date", { field: "F" }));
  expect(problem("single-select", "c_gone")).toEqual(say("data.cell.expected.choice", { field: "F" }));
  // A value of another form says what its field takes: a reference, one row's id as text, never a list or an object.
  expect(problem("number", "7")).toEqual(say("data.cell.expected.number", { field: "F" }));
  expect(problem("reference", ["row_a"])).toEqual(say("data.cell.expected.rowId", { field: "F" }));
  expect(problem("reference", { id: "row_a" })).toEqual(say("data.cell.expected.rowId", { field: "F" }));
  expect(problem("attachment", "att_a")).toEqual(say("data.cell.expected.files", { field: "F" }));
  // Every type says so, a new one included.
  for (const type of FIELD_TYPES) expect(problem(type, { not: "a value" })?.key, type).toMatch(/^data\.cell\.expected\./);
  // A limit is still a limit.
  expect(problem("text", "x".repeat(10_001))?.key).toBe("validation.too_big.string");
});

test("rows.import: a dry run says what it would add, then every row is added at once, with one Audit row and no event", async () => {
  const context = await ownerContext();
  const { table, name, price } = await projects(context);
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context });
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  await call(
    router.triggers.create,
    { agentId: clerk.id, name: "New project", instructions: "Look.", config: { kind: "primitive", tableId: table.id, operations: ["created"] } },
    { context },
  );
  const file = new File(["name;price;notes\nAlpha;3,5;x\nBeta;many;y\n"], "projects.csv", { type: "text/csv" });

  const preview = await call(router.rows.import, { tableId: table.id, file, dryRun: true }, { context });
  expect(preview).toMatchObject({
    header: ["name", "price", "notes"],
    separator: ";",
    map: [{ fieldId: name.id }, { fieldId: price.id }, { fieldId: null }],
    rows: 2,
    unreadable: [{ column: 1, count: 1, firstRow: 2 }],
    triggers: ["New project"],
    added: 0,
  });
  expect((await call(router.rows.list, { tableId: table.id }, { context })).total).toBe(0);

  expect(await call(router.rows.import, { tableId: table.id, file, map: preview.map, dryRun: false }, { context })).toMatchObject({ added: 2 });
  const list = await call(router.rows.list, { tableId: table.id }, { context });
  expect(list.rows.map((r) => r.values)).toEqual([{ [name.id]: "Alpha", [price.id]: 3.5 }, { [name.id]: "Beta" }]);
  expect(await context.db.select().from(events)).toEqual([]);
  const [row] = await context.db.select().from(audit).where(eq(audit.action, "table.imported"));
  expect(row).toMatchObject({
    resourceType: "table",
    resourceId: table.id,
    details: { tableId: table.id, tableName: "Projects", items: 2, fields: 2, events: 0, format: "csv" },
  });
});

test("rows.import with startJobs records each row's event on a primitive table", async () => {
  const context = await ownerContext();
  const { table } = await projects(context);
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context });
  const file = new File(["Name\nAlpha\nBeta\n"], "p.csv");
  await call(router.rows.import, { tableId: table.id, file, dryRun: false, startJobs: true }, { context });
  expect((await context.db.select().from(events)).map((e) => e.operation)).toEqual(["created", "created"]);
});

test("rows_import_file: an agent imports a CSV file of a table it works on, by its attachment id; any other file names nothing", async () => {
  const context = await ownerContext();
  const { table } = await projects(context);
  const other = await call(router.tables.create, { name: "Payroll" }, { context });
  const upload = async (tableId: string) =>
    (await call(router.files.upload, { tableId, file: new File(["Name\nAlpha\nBeta\n"], "p.csv", { type: "text/csv" }) }, { context })).id;
  const mine = await upload(table.id);
  const theirs = await upload(other.id);
  const book = (await call(router.files.upload, { tableId: table.id, file: new File([workbook()], "p.xlsx") }, { context })).id;
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"], dataTables: [table.id] },
    { context },
  );
  const job = await jobIdentity(context, agent.id);
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context });
  expect(await callPlatformTool(context, job, "rows_import_file", { tableId: table.id, attachmentId: mine, dryRun: true })).toMatchObject({
    ok: true,
    output: { rows: 2 },
  });
  // A dry run adds nothing, and the Job's summary says so.
  expect(await call(router.jobs.did, { runId: job.runId }, { context })).toMatchObject({ tables: [], changed: false });
  expect(await callPlatformTool(context, job, "rows_import_file", { tableId: table.id, attachmentId: mine, dryRun: false, startJobs: true })).toMatchObject({
    ok: true,
    output: { added: 2 },
  });
  // The Job made them: the triggers it may start chain from it, as from any other row it writes.
  expect((await context.db.select().from(events)).filter((e) => e.tableId === table.id).map((e) => e.actor)).toEqual([
    { type: "job", runId: job.runId },
    { type: "job", runId: job.runId },
  ]);
  expect(await callPlatformTool(context, job, "rows_import_file", { tableId: table.id, attachmentId: theirs, dryRun: false })).toMatchObject({ ok: false });
  expect((await call(router.rows.list, { tableId: table.id }, { context })).total).toBe(2);
  expect(await call(router.jobs.did, { runId: job.runId }, { context })).toMatchObject({
    tables: [{ tableId: table.id, created: 2, changed: 0, deleted: 0, refused: 1 }],
    changed: true,
  });
  // An Excel file the same way, by its sheet.
  expect(await callPlatformTool(context, job, "rows_import_file", { tableId: table.id, attachmentId: book, sheet: "2026", dryRun: false })).toMatchObject({
    ok: true,
    output: { added: 2, sheets: ["2025", "2026"], sheet: "2026", emptyFormulas: [{ column: 1, count: 1 }] },
  });
  // A sheet refused names the others, so the agent can ask for one.
  const cover = xlsx([
    ["Cover", `<row r="1">${textCell("Report")}</row>`],
    ["Data", `<row r="1">${textCell("Name")}</row><row r="2">${textCell("Ada")}</row>`],
  ]);
  const covered = (await call(router.files.upload, { tableId: table.id, file: new File([cover], "c.xlsx") }, { context })).id;
  expect(JSON.stringify(await callPlatformTool(context, job, "rows_import_file", { tableId: table.id, attachmentId: covered, dryRun: true }))).toContain(
    "Cover and Data",
  );
  // A person sends the file itself.
  await expect(call(router.rows.importFile, { tableId: table.id, attachmentId: mine, dryRun: true }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

/** A workbook of an empty sheet, then two of projects: the second with formulas never computed, one under a column that fills no field. */
const workbook = () => {
  const lines = (...rows: string[][]) => rows.map((cells, i) => `<row r="${i + 1}">${cells.join("")}</row>`).join("");
  const rows2026 = lines(
    ["Name", "Price", "Total"].map(textCell),
    [textCell("Beta"), "<c><f>1+1</f></c>", "<c><f>1+1</f></c>"],
    [textCell("Gamma"), "<c><v>3.5</v></c>", "<c><v>4</v></c>"],
  );
  return xlsx([
    ["Cover", ""],
    ["2025", lines([textCell("Name")], [textCell("Alpha")])],
    ["2026", rows2026],
  ]);
};

test("rows.import: an Excel file's first sheet with rows, or the one named, with its sheets and its empty formulas said first", async () => {
  const context = await ownerContext();
  const { table, name, price } = await projects(context);
  const file = new File([workbook()], "projects.xlsx");
  expect(await call(router.rows.import, { tableId: table.id, file, dryRun: true }, { context })).toMatchObject({
    header: ["Name"],
    separator: null,
    sheets: ["2025", "2026"],
    sheet: "2025",
    rows: 1,
    emptyFormulas: [],
  });
  const preview = await call(router.rows.import, { tableId: table.id, file, sheet: "2026", dryRun: true }, { context });
  // Only a column that fills a field: nothing of the others comes in.
  expect(preview).toMatchObject({ sheet: "2026", rows: 2, unreadable: [], emptyFormulas: [{ column: 1, count: 1 }], added: 0 });
  await call(router.rows.import, { tableId: table.id, file, sheet: "2026", map: preview.map, dryRun: false }, { context });
  const list = await call(router.rows.list, { tableId: table.id }, { context });
  expect(list.rows.map((r) => r.values)).toEqual([{ [name.id]: "Beta" }, { [name.id]: "Gamma", [price.id]: 3.5 }]);
  const rowsOfAudit = await context.db.select().from(audit).where(eq(audit.action, "table.imported"));
  expect(rowsOfAudit.map((r) => r.details)).toEqual([{ tableId: table.id, tableName: "Projects", items: 2, fields: 2, events: 0, format: "xlsx" }]);

  const refused = (bytes: Uint8Array, sheet?: string) =>
    call(router.rows.import, { tableId: table.id, file: new File([new Uint8Array(bytes)], "p.xlsx"), sheet, dryRun: true }, { context });
  await expect(refused(ole(true))).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("protected by a password") });
  await expect(refused(workbook(), "2024")).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(refused(workbook(), "x".repeat(32))).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("a CSV file's preview names no sheet", async () => {
  const context = await ownerContext();
  const { table } = await projects(context);
  const file = new File(["Name\nAlpha\n"], "p.csv");
  expect(await call(router.rows.import, { tableId: table.id, file, dryRun: true }, { context })).toMatchObject({ sheets: [], sheet: null, emptyFormulas: [] });
});

test("rows.importNew from an Excel file: a dry run reads its sheets and makes nothing, then the sheet named becomes the table", async () => {
  const context = await ownerContext();
  const file = new File([workbook()], "projects.xlsx");
  expect(await call(router.rows.importNew, { name: "Projects", file, dryRun: true }, { context })).toEqual({
    tableId: null,
    added: 0,
    header: ["Name"],
    sheets: ["2025", "2026"],
    sheet: "2025",
    emptyFormulas: [],
  });
  expect(await call(router.rows.importNew, { name: "Projects", file, sheet: "2026", dryRun: true }, { context })).toMatchObject({
    header: ["Name", "Price", "Total"],
    emptyFormulas: [
      { column: 1, count: 1 },
      { column: 2, count: 1 },
    ],
  });
  expect(await call(router.tables.list, {}, { context })).toEqual([]);
  const made = await call(router.rows.importNew, { name: "Projects", file, sheet: "2026" }, { context });
  expect(made).toMatchObject({ added: 2, sheet: "2026" });
  const table = await call(router.tables.get, { id: made.tableId! }, { context });
  expect(table.fields.map((f) => [f.name, f.type])).toEqual([
    ["Name", "text"],
    ["Price", "text"],
    ["Total", "text"],
  ]);
});

test("rows.import refuses a table whose rows need a parent: a CSV file can't name one", async () => {
  const context = await ownerContext();
  const { table } = await projects(context);
  const clients = await call(router.tables.create, { name: "Clients" }, { context });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true, parent: { tableId: clients.id, required: true } }, { context });
  const file = new File(["Name\nAlpha\n"], "p.csv");
  await expect(call(router.rows.import, { tableId: table.id, file, dryRun: true }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("rows.importNew makes a table from the file's header, every field text, with every row; a name taken makes nothing", async () => {
  const context = await ownerContext();
  const file = new File(["Client;;client;Due\nAcme;x;y;31/12/2026\nBeta;;;\n"], "clients.csv");
  const made = await call(router.rows.importNew, { name: "Clients", file }, { context });
  expect(made).toMatchObject({ added: 2 });
  const table = await call(router.tables.get, { id: made.tableId! }, { context });
  expect(table.fields.map((f) => [f.name, f.type])).toEqual([
    ["Client", "text"],
    ["Column 2", "text"],
    ["client 2", "text"],
    ["Due", "text"],
  ]);
  const listed = await call(router.rows.list, { tableId: table.id }, { context });
  expect(listed.rows.map((r) => r.values[table.fields[3]!.id])).toEqual(["31/12/2026", undefined]);
  expect((await context.db.select().from(audit).where(eq(audit.action, "table.imported"))).map((r) => r.details)).toMatchObject([
    { items: 2, fields: 4, events: 0 },
  ]);
  await expect(call(router.rows.importNew, { name: "clients", file }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  // A cell a text field can't hold refuses the file: nothing is left out unseen.
  const long = new File([`Name\nAcme\n${"x".repeat(10_001)}\n`], "long.csv");
  await expect(call(router.rows.importNew, { name: "Long", file: long }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await call(router.tables.list, {}, { context })).toHaveLength(1);
});

test("rows.import refuses a file over 10 MiB before reading it, and a map naming another table's field", async () => {
  const context = await ownerContext();
  const { table } = await projects(context);
  const big = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.csv");
  await expect(call(router.rows.import, { tableId: table.id, file: big, dryRun: true }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const other = await call(router.tables.create, { name: "Other" }, { context });
  const file = new File(["Name\nAlpha\n"], "p.csv");
  await expect(
    call(router.rows.import, { tableId: table.id, file, map: [{ fieldId: other.fields[0]!.id }], dryRun: false }, { context }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect((await call(router.rows.list, { tableId: table.id }, { context })).total).toBe(0);
});
