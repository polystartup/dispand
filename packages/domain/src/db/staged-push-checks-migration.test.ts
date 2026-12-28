import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { migrateDb } from "./client.ts";
import { emptyDb } from "../runners/test-support.ts";
import { migrateTo } from "./upgrade-fixture.ts";

const rowsOf = (result: unknown) => (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows);

test("0364: a push staged before keeps its run's workspace, counts in its organization's files, and can't be published", async () => {
  const db = await emptyDb();
  await migrateTo(db, "0363_staged_pushes");
  await db.execute(sql`insert into "user" (id, name, email) values ('u', 'Owner', 'owner@example.com')`);
  await db.execute(sql`insert into organizations (id) values ('o')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('w', 'o')`);
  await db.execute(sql`insert into runs (id, workspace_id, version, status) values ('run', 'w', 1, 'running')`);
  await db.execute(
    sql`insert into tools (id, owner_id, workspace_id, name, kind, url, transport, headers_sealed) values ('t', 'u', 'w', 'GitHub', 'http', 'https://a.example/mcp', 'streamable-http', '{}')`,
  );
  await db.execute(sql`insert into staged_pushes (id, run_id, repository, tool_id, branch, new_sha, summary, bytes)
    values ('push_1', 'run', 'acme/api', 't', 'dispand/x', ${"a".repeat(40)}, '{}'::jsonb, 1234)`);
  await migrateDb(db);
  expect(rowsOf(await db.execute(sql`select workspace_id, mark from staged_pushes`))).toEqual([{ workspace_id: "w", mark: "" }]);
  expect(rowsOf(await db.execute(sql`select files_used_bytes::int as used from organizations`))).toEqual([{ used: 1234 }]);
  // Given back when it goes.
  await db.execute(sql`delete from staged_pushes`);
  expect(rowsOf(await db.execute(sql`select files_used_bytes::int as used from organizations`))).toEqual([{ used: 0 }]);
});
