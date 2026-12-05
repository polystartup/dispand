import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { skillPackageTools } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("a package's required tools become one row each on upgrade, the workspace's tools only", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0155_validate_value_checks");
  // Two workspaces: past the install's limit of one.
  await db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  await db.execute(sql`insert into organizations (id) values ('org'), ('org_b')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org'), ('space_b', 'org_b')`);
  await db.execute(sql`insert into tools (id, workspace_id, name, kind, url, transport) values
    ('tool_a', 'space', 'A', 'http', 'https://example.com/a', 'streamable-http'),
    ('tool_b', 'space', 'B', 'http', 'https://example.com/b', 'streamable-http'),
    ('tool_far', 'space_b', 'Far', 'http', 'https://example.com/far', 'streamable-http')`);
  // A duplicate, a tool that is gone and another workspace's tool.
  await db.execute(sql`insert into skill_packages (id, workspace_id, name, description, required_tool_ids) values
    ('pkg', 'space', 'p', 'P', '["tool_b", "tool_a", "tool_b", "tool_gone", "tool_far"]'),
    ('pkg_none', 'space', 'q', 'Q', '[]')`);

  await migrateDb(db);
  expect(await db.select().from(skillPackageTools).orderBy(skillPackageTools.toolId)).toEqual([
    { packageId: "pkg", toolId: "tool_a" },
    { packageId: "pkg", toolId: "tool_b" },
  ]);
});
