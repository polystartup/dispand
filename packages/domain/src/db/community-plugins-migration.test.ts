import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { plugins } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("a plugin whose skill package is a community one is marked on upgrade, and no other", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0173_proposal_run_content");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into plugins (id, workspace_id, name, description, components) values
    ('plugin_community', 'space', 'a', '', '{}'), ('plugin_plain', 'space', 'b', '', '{}'), ('plugin_bare', 'space', 'c', '', '{}')`);
  await db.execute(sql`insert into skill_packages (id, workspace_id, name, description, plugin_id, community) values
    ('pkg_a', 'space', 'a', '', 'plugin_community', true), ('pkg_b', 'space', 'b', '', 'plugin_plain', false), ('pkg_own', 'space', 'own', '', null, true)`);

  await migrateDb(db);
  const rows = await db.select({ id: plugins.id, community: plugins.community }).from(plugins).orderBy(plugins.id);
  expect(rows).toEqual([
    { id: "plugin_bare", community: false },
    { id: "plugin_community", community: true },
    { id: "plugin_plain", community: false },
  ]);
});
