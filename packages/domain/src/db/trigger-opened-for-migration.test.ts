import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { migrateTo } from "./upgrade-fixture.ts";

// A trigger opened to its owner's private account names the sign-ins it was opened for, and when it was opened to the workspace (0235).

test("0235 names the sign-ins of a trigger opened already, and hides what one open to the workspace took so far", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0234_trigger_opened_at");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  // This install's limit of one workspace, which others don't have.
  await db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('ws', 'org'), ('other', 'org')`);
  await db.execute(sql`insert into "user" (id, name, email) values ('ana', 'Ana', 'ana@example.com'), ('bo', 'Bo', 'bo@example.com')`);
  await db.execute(sql`insert into tools (id, workspace_id, name, kind, url, transport, auth, sign_in_mode)
    select id, ws, id, 'http', 'https://' || id || '.example/mcp', 'streamable-http', 'oauth', mode
    from (values ('mail', 'ws', 'private'), ('diary', 'ws', 'private'), ('far', 'other', 'private'), ('shared', 'ws', 'shared')) v (id, ws, mode)`);
  await db.execute(sql`insert into tool_sign_ins (id, workspace_id, tool_id, user_id, oauth_sealed, oauth_status) values
    ('ana_mail', 'ws', 'mail', 'ana', 'x', 'connected'), ('ana_diary', 'ws', 'diary', 'ana', 'x', 'reauthorize'),
    ('ana_far', 'other', 'far', 'ana', 'x', 'connected'), ('bo_mail', 'ws', 'mail', 'bo', 'x', 'connected')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind) values ('h', 'ws', 'H', 'cloud', 'anthropic')`);
  await db.execute(sql`insert into agents (id, workspace_id, name, harness_id, system_prompt) values ('clerk', 'ws', 'Clerk', 'h', '')`);
  const trigger = (id: string, access: string, by: string | null, polls: string | null, at: string | null = null) =>
    db.execute(sql`insert into triggers (id, agent_id, owner_id, kind, name, config, access, private_opened_by, opened_at)
      values (${id}, 'clerk', 'ana', ${polls ? "poll" : "webhook"}, ${id}, ${JSON.stringify(polls ? { kind: "poll", toolId: polls } : { kind: "webhook" })}::jsonb, ${access}, ${by}, ${at}::timestamptz)`);
  await trigger("a_open", "workspace", "ana", null);
  await trigger("b_private", "private", "ana", "mail");
  await trigger("c_known", "workspace", "ana", "mail", "2026-01-01T00:00:00Z");
  await trigger("d_ended", "workspace", null, "mail");
  await trigger("e_shared", "workspace", null, "shared");
  await trigger("f_plain", "workspace", null, null);

  await migrateDb(db);

  const { rows } = (await db.execute(
    sql`select id, private_opened_for as "for", opened_at is not null as hidden, opened_at = '2026-01-01T00:00:00Z' as known from triggers order by id`,
  )) as { rows: unknown[] };
  const named = ["ana_diary", "ana_mail"];
  expect(rows).toEqual([
    { id: "a_open", for: named, hidden: true, known: false },
    { id: "b_private", for: named, hidden: false, known: null },
    { id: "c_known", for: named, hidden: true, known: true },
    { id: "d_ended", for: [], hidden: true, known: false },
    { id: "e_shared", for: [], hidden: false, known: null },
    { id: "f_plain", for: [], hidden: false, known: null },
  ]);
  expect((await db.execute(sql`select bool_and(replaces) as all from tool_sign_ins`)) as { rows: unknown[] }).toMatchObject({ rows: [{ all: true }] });
});
