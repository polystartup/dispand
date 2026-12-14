import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { plugins } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("a plugin whose skill package is a community one, or with none and from a repository the directory gave, is marked on upgrade", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0173_proposal_run_content");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into plugins (id, workspace_id, name, description, components) values
    ('plugin_community', 'space', 'a', '', '{}'), ('plugin_plain', 'space', 'b', '', '{}'), ('plugin_bare', 'space', 'c', '', '{}')`);
  await db.execute(sql`insert into skill_packages (id, workspace_id, name, description, plugin_id, community) values
    ('pkg_a', 'space', 'a', '', 'plugin_community', true), ('pkg_b', 'space', 'b', '', 'plugin_plain', false), ('pkg_own', 'space', 'own', '', null, true)`);
  // No skill imported: by where it is read from, however the address is spelled.
  await db.execute(sql`insert into directory_skills (workspace_id, skill_id, repository, name, page, installs, audits) values
    ('space', 'acme/kit/review', 'github.com/acme/kit', 'review', 'https://skills.example/review', 200, '[]')`);
  await db.execute(sql`insert into marketplaces (id, workspace_id, name, url) values ('market', 'space', 'Kit', 'git@github.com:acme/kit')`);
  await db.execute(sql`insert into plugins (id, workspace_id, name, description, components, url, marketplace_id) values
    ('plugin_source', 'space', 'd', '', '{}', 'https://www.GitHub.com/Acme/Kit.git/', null),
    ('plugin_market', 'space', 'e', '', '{}', 'https://github.com/acme/other', 'market'),
    ('plugin_near', 'space', 'f', '', '{}', 'https://github.com/acme/kit-2', null)`);

  await migrateDb(db);
  const rows = await db.select({ id: plugins.id, community: plugins.community }).from(plugins).orderBy(plugins.id);
  expect(rows).toEqual([
    { id: "plugin_bare", community: false },
    { id: "plugin_community", community: true },
    { id: "plugin_market", community: true },
    { id: "plugin_near", community: false },
    { id: "plugin_plain", community: false },
    { id: "plugin_source", community: true },
  ]);
});
