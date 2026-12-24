import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { widgets } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("the widgets people have stay as they are, and a number or a chart takes a table and a config", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0259_webhook_standard");
  await db.execute(sql`insert into "user" (id, name, email) values ('ana', 'Ana', 'ana@example.com')`);
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into workflows (id, workspace_id, owner_id, name, current_version) values ('wf', 'space', 'ana', 'Write', 1)`);
  await db.execute(sql`insert into tables (id, workspace_id, owner_id, name) values ('tbl', 'space', 'ana', 'Invoices')`);
  await db.execute(sql`insert into pages (id, workspace_id, owner_id, title) values ('page', 'space', 'ana', 'Mine')`);
  const add = (id: string, type: string, tableId: string | null, config: string | null, workflowId: string | null = null) =>
    db.execute(sql`insert into widgets (id, owner_id, page_id, type, title, table_id, config, workflow_id, layout)
      values (${id}, 'ana', 'page', ${type}, ${id}, ${tableId}, ${config}::jsonb, ${workflowId}, '{}')`);
  await add("grid", "grid", "tbl", '{"fieldIds":["f"]}');
  await add("table", "table", "tbl", '{"fieldIds":["f"],"sort":{"fieldId":"f","dir":"asc"}}');
  await add("form", "workflow-form", null, null, "wf");
  const before = await db.select().from(widgets).orderBy(widgets.id);
  await expect(add("early", "number", "tbl", "{}")).rejects.toThrow();

  await migrateDb(db);

  expect(await db.select().from(widgets).orderBy(widgets.id)).toEqual(before);
  for (const type of ["number", "chart"]) {
    await add(type, type, "tbl", "{}");
    await expect(add(`${type}_no_table`, type, null, "{}")).rejects.toThrow();
    await expect(add(`${type}_no_config`, type, "tbl", null)).rejects.toThrow();
    await expect(add(`${type}_workflow`, type, "tbl", "{}", "wf")).rejects.toThrow();
  }
  await expect(add("other", "pie", "tbl", "{}")).rejects.toThrow();
});
