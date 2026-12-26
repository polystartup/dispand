import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { migrateTo } from "./upgrade-fixture.ts";

// Every tool had one sign-in for everyone; a tool now says whether its account is shared or each person's private one (0266).

test("0266 keeps every tool as it was, shared, with its sign-in, and gives each person one sign-in per tool", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0262_attachment_texts");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('ws', 'org')`);
  await db.execute(sql`insert into "user" (id, name, email) values ('ana', 'Ana', 'ana@example.com')`);
  await db.execute(sql`insert into tools (id, workspace_id, name, kind, url, transport, auth, oauth_sealed, oauth_status) values
    ('mail', 'ws', 'Mail', 'http', 'https://mail.example/mcp', 'streamable-http', 'oauth', 'v2.sealed', 'connected'),
    ('open', 'ws', 'Open', 'http', 'https://open.example/mcp', 'streamable-http', 'none', null, null)`);

  await migrateDb(db);

  const { rows } = (await db.execute(sql`select id, sign_in_mode, connected_by, oauth_sealed, oauth_status from tools order by id`)) as { rows: unknown[] };
  expect(rows).toEqual([
    { id: "mail", sign_in_mode: "shared", connected_by: null, oauth_sealed: "v2.sealed", oauth_status: "connected" },
    { id: "open", sign_in_mode: "shared", connected_by: null, oauth_sealed: null, oauth_status: null },
  ]);
  await expect(db.execute(sql`update tools set sign_in_mode = 'odd' where id = 'mail'`)).rejects.toThrow();
  const signIn = (id: string, tool: string, state: string | null) =>
    db.execute(sql`insert into tool_sign_ins (id, workspace_id, tool_id, user_id, oauth_sealed, oauth_status, oauth_state_hash)
      values (${id}, 'ws', ${tool}, 'ana', 'v2.sealed', 'authorize', ${state})`);
  await signIn("one", "mail", "hash");
  // One per person and tool, and one flow per state.
  await expect(signIn("two", "mail", null)).rejects.toThrow();
  await expect(signIn("three", "open", "hash")).rejects.toThrow();
  await signIn("four", "open", null);
  await db.execute(sql`delete from tools where id = 'open'`);
  await db.execute(sql`delete from "user" where id = 'ana'`);
  expect((await db.execute(sql`select id from tool_sign_ins`)) as { rows: unknown[] }).toMatchObject({ rows: [] });
});
