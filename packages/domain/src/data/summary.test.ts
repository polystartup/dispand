import { call } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { rows as rowsTable, workspaceSettings } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { router } from "../rpc/router.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import type { Cell } from "./fields.ts";

// `rows.summary`: one measure over every row the filters keep, exact, and its groups.

async function orders() {
  const context = await ownerContext();
  const table = await call(router.tables.create, { name: "Orders" }, { context });
  const add = (name: string, type: "number" | "checkbox" | "date" | "single-select" | "long-text", choices: { id: string; label: string }[] = []) =>
    call(router.fields.create, { tableId: table.id, name, type, choices }, { context });
  const f = {
    name: table.fields[0]!.id,
    amount: (await add("Amount", "number")).id,
    paid: (await add("Paid", "checkbox")).id,
    due: (await add("Due", "date")).id,
    status: (
      await add("Status", "single-select", [
        { id: "c_new", label: "New" },
        { id: "c_done", label: "Done" },
      ])
    ).id,
    notes: (await add("Notes", "long-text")).id,
  };
  /** Rows as stored, past the checks of a write: any value, any time. */
  const fill = (rows: { values: Record<string, Cell>; createdAt?: Date }[]) =>
    context.db.insert(rowsTable).values(rows.map((r) => ({ id: newId("row"), ownerId: context.ownerId, tableId: table.id, ...r })));
  const summary = (input: Record<string, unknown> = {}, over: object = {}) =>
    call(router.rows.summary, { tableId: table.id, measure: { op: "sum", fieldId: f.amount }, ...input } as never, { context: { ...context, ...over } });
  return { context, table, f, fill, summary };
}

const zoneOf = (context: Awaited<ReturnType<typeof ownerContext>>, budgetTimeZone: string) =>
  context.db.insert(workspaceSettings).values({ workspaceId: context.workspaceId, budgetTimeZone }).onConflictDoUpdate({
    target: workspaceSettings.workspaceId,
    set: { budgetTimeZone },
  });

test("a sum is exact, as a decimal string, over every row and not a page of them", async () => {
  const { f, fill, summary } = await orders();
  await fill([{ values: { [f.amount]: 0.1 } }, { values: { [f.amount]: 0.2 } }]);
  expect(await summary()).toEqual({ value: "0.3", decimals: 1, rows: 2 });
  await fill(Array.from({ length: 1001 }, () => ({ values: { [f.amount]: 19.99 } })));
  // 1001 × 19.99 + 0.3
  expect(await summary()).toEqual({ value: "20010.29", decimals: 2, rows: 1003 });
});

test("the other measures: count, average to ten decimals, smallest and largest", async () => {
  const { f, fill, summary } = await orders();
  await fill([{ values: { [f.amount]: 1 } }, { values: { [f.amount]: -2.5 } }, { values: { [f.amount]: 3 } }, { values: {} }]);
  expect(await summary({ measure: { op: "count" } })).toEqual({ value: "4", decimals: 0, rows: 4 });
  // An empty cell isn't a zero: three values.
  expect(await summary({ measure: { op: "average", fieldId: f.amount } })).toEqual({ value: "0.5", decimals: 1, rows: 4 });
  expect(await summary({ measure: { op: "min", fieldId: f.amount } })).toMatchObject({ value: "-2.5" });
  expect(await summary({ measure: { op: "max", fieldId: f.amount } })).toMatchObject({ value: "3" });
  await fill([{ values: { [f.amount]: -1 } }, { values: { [f.amount]: 0.5 } }, { values: { [f.amount]: 0 } }]);
  expect(await summary({ measure: { op: "average", fieldId: f.amount } })).toMatchObject({ value: "0.1666666667" });
});

test("a table without a number to measure has no value", async () => {
  const { summary } = await orders();
  expect(await summary()).toEqual({ value: null, decimals: 0, rows: 0 });
  expect(await summary({ measure: { op: "count" } })).toMatchObject({ value: "0", rows: 0 });
  expect(await summary({ groupBy: { createdAt: true, step: "day" } })).toMatchObject({ value: null, groups: [], truncated: false });
});

test("a cell that holds something else than a number is skipped, never an error", async () => {
  const { f, fill, summary } = await orders();
  await fill([{ values: { [f.amount]: 5 } }, { values: { [f.amount]: "12" } }, { values: { [f.amount]: true } }, { values: { [f.amount]: null } }]);
  expect(await summary()).toEqual({ value: "5", decimals: 0, rows: 4 });
});

test("the filters choose the rows, checked as the grid's are", async () => {
  const { f, fill, summary } = await orders();
  await fill([{ values: { [f.amount]: 5, [f.paid]: true } }, { values: { [f.amount]: 7 } }]);
  expect(await summary({ query: { filters: [{ fieldId: f.paid, op: "checked" }] } })).toMatchObject({ value: "5", rows: 1 });
  await expect(summary({ query: { filters: [{ fieldId: "gone", op: "checked" }] } })).rejects.toMatchObject({ data: { key: "data.query.fieldGone" } });
});

test("only a number is measured, and text or files don't group", async () => {
  const { f, summary } = await orders();
  await expect(summary({ measure: { op: "sum", fieldId: f.name } })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "data.summary.notNumber", values: { field: "Name" } },
  });
  await expect(summary({ measure: { op: "sum", fieldId: "gone" } })).rejects.toMatchObject({ data: { key: "data.field.notFound" } });
  for (const fieldId of [f.name, f.amount, f.notes])
    await expect(summary({ groupBy: { fieldId } })).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "data.summary.notGroupable" } });
  await expect(summary({ groupBy: { fieldId: "gone" } })).rejects.toMatchObject({ data: { key: "data.field.notFound" } });
});

test("by a single select: the choices' order and labels, the empty group last", async () => {
  const { f, fill, summary } = await orders();
  await fill([
    { values: { [f.amount]: 1, [f.status]: "c_done" } },
    { values: { [f.amount]: 2, [f.status]: "c_done" } },
    { values: { [f.amount]: 4, [f.status]: "c_new" } },
    { values: { [f.amount]: 8 } },
    { values: { [f.amount]: 16, [f.status]: null } },
    { values: { [f.amount]: 32, [f.status]: "" } },
  ]);
  expect(await summary({ groupBy: { fieldId: f.status } })).toEqual({
    value: "63",
    decimals: 0,
    rows: 6,
    groups: [
      { key: "c_new", label: "New", value: "4", rows: 1 },
      { key: "c_done", label: "Done", value: "3", rows: 2 },
      { key: null, value: "56", rows: 3 },
    ],
    truncated: false,
    references: {},
  });
});

test("by a checkbox: a missing cell is unchecked, as in the grid and its filters", async () => {
  const { f, fill, summary } = await orders();
  await fill([{ values: { [f.paid]: true } }, { values: { [f.paid]: false } }, { values: {} }]);
  expect(await summary({ measure: { op: "count" }, groupBy: { fieldId: f.paid } })).toMatchObject({
    groups: [
      { key: "true", value: "1", rows: 1 },
      { key: "false", value: "2", rows: 2 },
    ],
  });
});

test("by a date: as written, by day, week from Monday, or month, whatever the zone", async () => {
  const { context, f, fill, summary } = await orders();
  await zoneOf(context, "Pacific/Auckland");
  await fill(
    ["2026-03-01", "2026-03-02", "2026-03-08", "2025-12-31", null, "not a date", "2026-02-30"].map((due) => ({ values: { [f.due]: due, [f.amount]: 1 } })),
  );
  const by = async (step?: string) => (await summary({ groupBy: { fieldId: f.due, ...(step ? { step } : {}) } })).groups!.map((g) => [g.key, g.rows]);
  expect(await by()).toEqual([
    ["2025-12-31", 1],
    ["2026-03-01", 1],
    ["2026-03-02", 1],
    ["2026-03-08", 1],
    [null, 3],
  ]);
  // 1 March 2026 is a Sunday; the week of 31 December 2025 began on the 29th.
  expect(await by("week")).toEqual([
    ["2025-12-29", 1],
    ["2026-02-23", 1],
    ["2026-03-02", 2],
    [null, 3],
  ]);
  expect(await by("month")).toEqual([
    ["2025-12-01", 1],
    ["2026-03-01", 3],
    [null, 3],
  ]);
});

test("by creation time: the days and weeks of the workspace's time zone, UTC until it sets one", async () => {
  const { context, fill, summary } = await orders();
  // Sunday 23:30 in UTC is already Monday in Paris.
  await fill([
    { values: {}, createdAt: new Date("2026-03-01T23:30:00Z") },
    { values: {}, createdAt: new Date("2026-03-01T12:00:00Z") },
  ]);
  const by = async (step: string) => (await summary({ measure: { op: "count" }, groupBy: { createdAt: true, step } })).groups!.map((g) => [g.key, g.rows]);
  expect(await by("week")).toEqual([["2026-02-23", 2]]);
  await zoneOf(context, "Europe/Paris");
  expect(await by("week")).toEqual([
    ["2026-02-23", 1],
    ["2026-03-02", 1],
  ]);
  expect(await by("day")).toEqual([
    ["2026-03-01", 1],
    ["2026-03-02", 1],
  ]);
  expect(await by("month")).toEqual([["2026-03-01", 2]]);
});

test("by a reference: the rows it names, by their first field, most rows first", async () => {
  const { context, table, f, fill, summary } = await orders();
  const clients = await call(router.tables.create, { name: "Clients" }, { context });
  const client = (await call(router.fields.create, { tableId: table.id, name: "Client", type: "reference", referencesTableId: clients.id }, { context })).id;
  const named = async (name: string) => (await call(router.rows.create, { tableId: clients.id, values: { [clients.fields[0]!.id]: name } }, { context })).id;
  const [acme, brio] = [await named("Acme"), await named("Brio")];
  await fill([
    { values: { [client]: acme, [f.amount]: 1 } },
    { values: { [client]: brio, [f.amount]: 2 } },
    { values: { [client]: brio, [f.amount]: 3 } },
    { values: { [f.amount]: 4 } },
    { values: { [f.amount]: 5 } },
    { values: { [f.amount]: 6 } },
  ]);
  expect(await summary({ groupBy: { fieldId: client } })).toMatchObject({
    groups: [
      { key: brio, value: "5", rows: 2 },
      { key: acme, value: "1", rows: 1 },
      { key: null, value: "15", rows: 3 },
    ],
    references: { [acme]: { label: "Acme", tableId: clients.id }, [brio]: { label: "Brio", tableId: clients.id } },
  });
});

test("past 200 groups, the 200 with the most rows, and it says so", async () => {
  const { f, fill, summary } = await orders();
  const day = (n: number) => new Date(Date.UTC(2020, 0, 1 + n)).toISOString().slice(0, 10);
  // The first five days have one row, the 200 after them two.
  await fill(Array.from({ length: 205 }, (_, n) => Array.from({ length: n < 5 ? 1 : 2 }, () => ({ values: { [f.due]: day(n), [f.amount]: 1 } }))).flat());
  const all = await summary({ groupBy: { fieldId: f.due } });
  expect(all).toMatchObject({ value: "405", rows: 405, truncated: true });
  expect(all.groups!.map((g) => g.key)).toEqual(Array.from({ length: 200 }, (_, n) => day(n + 5)));
  const exactly = await summary({ groupBy: { fieldId: f.due }, query: { filters: [{ fieldId: f.due, op: "after", value: day(4) }] } });
  expect(exactly).toMatchObject({ truncated: false, rows: 400 });
});

test("another workspace's table isn't found, and a member who manages nothing may total", async () => {
  const { context, table, f, fill, summary } = await orders();
  await fill([{ values: { [f.amount]: 5 } }]);
  const pat = await personContext(context, "pat", "member");
  expect(await call(router.rows.summary, { tableId: table.id, measure: { op: "sum", fieldId: f.amount } }, { context: pat })).toMatchObject({ value: "5" });
  const { b: other } = await secondWorkspace(context);
  await expect(call(router.rows.summary, { tableId: table.id, measure: { op: "count" } }, { context: other })).rejects.toMatchObject({
    code: "NOT_FOUND",
    data: { key: "data.table.notFound" },
  });
  await expect(summary({ tableId: "table_missing", measure: { op: "count" } })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

// PGlite doesn't honour the timeout. The rows' lock, held by another connection, makes the summary wait past it.
test.runIf(onPostgres)("a summary too slow for its limit says to filter the table, and the connection keeps no limit", async () => {
  const { context, summary } = await orders();
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  await context.db.transaction(async (tx) => {
    await tx.execute(sql`lock table ${rowsTable} in access exclusive mode`);
    await expect(summary({}, { summaryTimeoutMs: 50 })).rejects.toMatchObject({
      message: "Too many rows to total here. Filter the table to total fewer rows.",
      data: { key: "data.summary.tooSlow" },
    });
  });
  expect(t.spans().find((s) => "dispand.summary.measure" in s.attributes)!.attributes).toMatchObject({ "dispand.summary.too_slow": true });
  const { rows } = (await context.db.execute(sql`show statement_timeout`)) as unknown as { rows: { statement_timeout: string }[] };
  expect(rows[0]!.statement_timeout).toBe("0");
});

test("its span says what was measured, never a value or a label", async () => {
  const { table, f, fill, summary } = await orders();
  await fill([{ values: { [f.amount]: 987654321, [f.status]: "c_new", [f.name]: "SENTINEL" } }]);
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  await summary({ groupBy: { fieldId: f.status }, query: { filters: [{ fieldId: f.name, op: "is", value: "SENTINEL" }] } });
  expect(t.spans().find((s) => "dispand.summary.measure" in s.attributes)!.attributes).toMatchObject({
    "dispand.table.id": table.id,
    "dispand.summary.measure": "sum",
    "dispand.summary.grouping": "single-select",
    "dispand.summary.rows": 1,
    "dispand.summary.too_slow": false,
  });
  const all = await t.all();
  for (const content of ["987654321", "SENTINEL", "New", "Orders"]) expect(all).not.toContain(content);
});

// Skipped by default: `DISPAND_MEASURE_ROWS=100000 DISPAND_TEST_DATABASE_URL=… vitest run src/data/summary.test.ts -t measured`.
test.runIf(process.env.DISPAND_MEASURE_ROWS)(
  "measured: a sum, by month and by a choice",
  async () => {
    const { context, table, f, summary } = await orders();
    const n = Number(process.env.DISPAND_MEASURE_ROWS);
    // `random()` text doesn't compress: each long value is stored out of the row, as real notes are.
    const fill = (from: number, to: number, notes: ReturnType<typeof sql>) =>
      context.db.execute(sql`insert into ${rowsTable} (id, owner_id, table_id, "values", created_at)
      select 'row_measure' || i, ${context.ownerId}, ${table.id},
        jsonb_build_object(${f.amount}::text, round((random() * 1000)::numeric, 2), ${f.due}::text, to_char(date '2025-01-01' + (i % 700), 'YYYY-MM-DD'),
          ${f.status}::text, (array['c_new', 'c_done'])[1 + i % 2], ${f.name}::text, 'Order ' || i, ${f.notes}::text, ${notes}),
        now() - (i % 700) * interval '1 day'
      from generate_series(${from}::int, ${to}::int) i`);
    const time = async (label: string) => {
      await context.db.execute(sql`vacuum analyze ${rowsTable}`);
      const cases = {
        sum: {},
        "by month": { groupBy: { fieldId: f.due, step: "month" } },
        "by creation month": { groupBy: { createdAt: true, step: "month" } },
        "by a choice": { groupBy: { fieldId: f.status } },
      };
      for (const [name, input] of Object.entries(cases)) {
        const times: string[] = [];
        for (let i = 0; i < 3; i++) {
          const at = performance.now();
          const outcome = await summary(input).then(
            () => "",
            () => " (too slow)",
          );
          times.push(`${Math.round(performance.now() - at)} ms${outcome}`);
        }
        console.log(`${label}, ${n} rows, ${name}: ${times.join(", ")}`);
      }
    };
    await fill(1, n, sql`'short'`);
    await time("short values");
    await context.db.delete(rowsTable).where(eq(rowsTable.tableId, table.id));
    await fill(1, n, sql`(select string_agg(md5(random()::text || i || k), '') from generate_series(1, 256) k)`);
    await time("8 kB of text a row");
  },
  1_200_000,
);
