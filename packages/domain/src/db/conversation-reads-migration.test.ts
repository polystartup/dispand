import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, openDb } from "./client.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("0179 says of each conversation with an agent already there that what it read wasn't kept, and of no other run", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0178_run_entrance");
  await db.execute(sql`insert into "user" (id, name, email) values ('ana', 'Ana', 'ana@example.com')`);
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into runs (id, workspace_id, owner_id, source, version, status, conversation_id) values
    ('chat', 'space', 'ana', 'agent', 0, 'running', 'chat'),
    ('consulted', 'space', 'ana', 'agent', 0, 'succeeded', 'chat'),
    ('button', 'space', 'ana', 'agent', 0, 'succeeded', null),
    ('workflow_chat', 'space', 'ana', 'workflow', 1, 'running', 'workflow_chat')`);
  await migrateTo(db, "0179_conversation_reads");
  const { rows } = (await db.execute(sql`select conversation_id, source from conversation_reads`)) as unknown as { rows: unknown[] };
  expect(rows).toEqual([{ conversation_id: "chat", source: "before" }]);
});
