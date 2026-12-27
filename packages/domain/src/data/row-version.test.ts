import { call } from "@orpc/server";
import { desc, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { events, rows } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";

test("a row's version grows as its values change, never when they don't, and each change records the version it made", async () => {
  const context = await ownerContext();
  const table = await call(router.tables.create, { name: "Leads" }, { context });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context });
  const name = (await call(router.tables.get, { id: table.id }, { context })).fields[0]!;
  const versionOf = async (id: string) => (await context.db.select({ v: rows.version }).from(rows).where(eq(rows.id, id)))[0]!.v;
  const latestChange = async (id: string) =>
    (await context.db.select({ v: events.rowVersion }).from(events).where(eq(events.rowId, id)).orderBy(desc(events.createdAt), desc(events.id)).limit(1))[0]
      ?.v;

  const row = await call(router.rows.create, { tableId: table.id, values: { [name.id]: "Ada" } as never }, { context });
  const made = await versionOf(row.id);
  expect(await latestChange(row.id)).toBe(made);

  await call(router.rows.update, { id: row.id, values: { [name.id]: "Ada L." } as never }, { context });
  const changed = await versionOf(row.id);
  expect(changed).toBeGreaterThan(made);
  expect(await latestChange(row.id)).toBe(changed);

  // A write that changes no value keeps the version.
  await context.db.update(rows).set({ updatedAt: new Date() }).where(eq(rows.id, row.id));
  expect(await versionOf(row.id)).toBe(changed);

  // One sequence: a row made since is above every version the first one had.
  const other = await call(router.rows.create, { tableId: table.id, values: { [name.id]: "Grace" } as never }, { context });
  expect(await versionOf(other.id)).toBeGreaterThan(changed);
});
