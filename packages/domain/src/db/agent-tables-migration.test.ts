import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { migrateDb } from "./client.ts";
import { emptyDb } from "../runners/test-support.ts";
import { agents, agentTables } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("an agent's list of tables becomes one row each on upgrade, the workspace's tables only; all stays all", async () => {
  const db = await emptyDb();
  await migrateTo(db, "0158_drop_delivering");
  // Two workspaces: past the install's limit of one.
  await db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  await db.execute(sql`insert into organizations (id) values ('org'), ('org_b')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org'), ('space_b', 'org_b')`);
  await db.execute(sql`insert into tables (id, workspace_id, name) values ('tbl_a', 'space', 'A'), ('tbl_b', 'space', 'B'), ('tbl_far', 'space_b', 'Far')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind, model, api_key_sealed) values
    ('harness', 'space', 'Cloud', 'cloud', 'anthropic', 'claude-sonnet', 'sealed-key')`);
  // "all"; a duplicate, a table that is gone and another workspace's table; an empty list.
  await db.execute(sql`insert into agents (id, workspace_id, name, harness_id, system_prompt, data_tables) values
    ('agent_all', 'space', 'All', 'harness', '', '"all"'),
    ('agent_list', 'space', 'List', 'harness', '', '["tbl_b", "tbl_a", "tbl_b", "tbl_gone", "tbl_far"]'),
    ('agent_none', 'space', 'None', 'harness', '', '[]')`);

  await migrateDb(db);
  expect(await db.select({ id: agents.id, allTables: agents.allTables }).from(agents).orderBy(agents.id)).toEqual([
    { id: "agent_all", allTables: true },
    { id: "agent_list", allTables: false },
    { id: "agent_none", allTables: false },
  ]);
  expect(await db.select({ agentId: agentTables.agentId, tableId: agentTables.tableId }).from(agentTables).orderBy(agentTables.tableId)).toEqual([
    { agentId: "agent_list", tableId: "tbl_a" },
    { agentId: "agent_list", tableId: "tbl_b" },
  ]);
});
