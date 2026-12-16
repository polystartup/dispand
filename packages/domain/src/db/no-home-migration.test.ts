import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { pages, widgets, workflows } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("every Home goes with its widgets, in every workspace; the pages people made stay, with theirs", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0190_page_pins");
  await db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  await db.execute(sql`insert into "user" (id, name, email) values ('ana', 'Ana', 'ana@example.com')`);
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('one', 'org'), ('two', 'org')`);
  await db.execute(sql`insert into workflows (id, workspace_id, owner_id, name, current_version) values ('wf', 'one', 'ana', 'Write', 1)`);
  await db.execute(sql`insert into pages (id, workspace_id, owner_id, kind, title) values
    ('home_one', 'one', 'ana', 'home', 'Home'), ('home_two', 'two', 'ana', 'home', 'Home'), ('made', 'one', 'ana', 'page', 'Mine')`);
  await db.execute(sql`insert into widgets (id, owner_id, page_id, type, title, workflow_id, layout) values
    ('on_home', 'ana', 'home_one', 'workflow-form', 'Write', 'wf', '{}'), ('on_page', 'ana', 'made', 'workflow-form', 'Write', 'wf', '{}')`);

  await migrateDb(db);

  expect(await db.select({ id: pages.id, title: pages.title }).from(pages)).toEqual([{ id: "made", title: "Mine" }]);
  expect(await db.select({ id: widgets.id }).from(widgets)).toEqual([{ id: "on_page" }]);
  // What the widgets showed stays.
  expect(await db.select({ id: workflows.id }).from(workflows)).toEqual([{ id: "wf" }]);
});
