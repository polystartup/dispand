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

  await migrateTo(db, "0236_end_unknown_openings");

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

test("0236 ends the openings of who has no sign-in on a private tool the trigger uses, polled, its agent's or a skill's", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0235_trigger_opened_for");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('ws', 'org')`);
  await db.execute(
    sql`insert into "user" (id, name, email) values ('ana', 'Ana', 'ana@example.com'), ('bo', 'Bo', 'bo@example.com'), ('cy', 'Cy', 'cy@example.com')`,
  );
  await db.execute(sql`insert into tools (id, workspace_id, name, kind, url, transport, auth, sign_in_mode)
    select id, 'ws', id, 'http', 'https://' || id || '.example/mcp', 'streamable-http', 'oauth', mode
    from (values ('mail', 'private'), ('diary', 'private'), ('shared', 'shared')) v (id, mode)`);
  // Ana has Mail alone; Bo both, one to sign in to again; Cy began one and never finished.
  await db.execute(sql`insert into tool_sign_ins (id, workspace_id, tool_id, user_id, oauth_sealed, oauth_status, replaces) values
    ('ana_mail', 'ws', 'mail', 'ana', 'x', 'connected', true), ('bo_mail', 'ws', 'mail', 'bo', 'x', 'connected', true),
    ('bo_diary', 'ws', 'diary', 'bo', 'x', 'reauthorize', true), ('cy_mail', 'ws', 'mail', 'cy', 'x', 'authorize', true)`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind) values ('h', 'ws', 'H', 'cloud', 'anthropic')`);
  await db.execute(sql`insert into agents (id, workspace_id, name, harness_id, system_prompt)
    select id, 'ws', id, 'h', '' from (values ('mails'), ('both'), ('skilled'), ('none')) v (id)`);
  await db.execute(
    sql`insert into agent_tools (agent_id, tool_id) values ('mails', 'mail'), ('mails', 'shared'), ('both', 'mail'), ('both', 'diary'), ('none', 'shared')`,
  );
  await db.execute(sql`insert into skill_packages (id, workspace_id, name, description) values ('pack', 'ws', 'pack', '')`);
  await db.execute(sql`insert into skill_package_tools (package_id, tool_id) values ('pack', 'diary')`);
  await db.execute(sql`insert into agent_skills (agent_id, package_id) values ('skilled', 'pack')`);
  const trigger = (id: string, agent: string, by: string, polls: string | null = null) =>
    db.execute(sql`insert into triggers (id, agent_id, owner_id, kind, name, config, access, private_opened_by, private_opened_for)
      values (${id}, ${agent}, ${by}, ${polls ? "poll" : "webhook"}, ${id}, ${JSON.stringify(polls ? { kind: "poll", toolId: polls } : { kind: "webhook" })}::jsonb, 'private', ${by}, '["was"]')`);
  await trigger("a_mail", "mails", "ana");
  await trigger("b_agents", "both", "ana");
  await trigger("c_skills", "skilled", "ana");
  await trigger("d_polled", "none", "ana", "diary");
  await trigger("e_unused", "none", "ana", "shared");
  await trigger("f_all", "both", "bo", "mail");
  await trigger("g_begun", "mails", "cy");

  await migrateTo(db, "0236_end_unknown_openings");

  const { rows } = (await db.execute(sql`select id, private_opened_by as by, private_opened_for as "for", access from triggers order by id`)) as {
    rows: unknown[];
  };
  const kept = (id: string, by: string) => ({ id, by, for: ["was"], access: "private" });
  const ended = (id: string) => ({ id, by: null, for: [], access: "private" });
  expect(rows).toEqual([
    kept("a_mail", "ana"),
    ...["b_agents", "c_skills", "d_polled"].map(ended),
    kept("e_unused", "ana"),
    kept("f_all", "bo"),
    ended("g_begun"),
  ]);
});

test("0237 leaves nothing of what a trigger took in before it was last opened but the keys of its items, and leaves the rest", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0236_end_unknown_openings");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('ws', 'org')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind) values ('h', 'ws', 'H', 'cloud', 'anthropic')`);
  await db.execute(sql`insert into agents (id, workspace_id, name, harness_id, system_prompt) values ('clerk', 'ws', 'Clerk', 'h', '')`);
  // Opened, whoever has it now, and never opened.
  await db.execute(sql`insert into triggers (id, agent_id, kind, name, config, access, opened_at) values
    ('a', 'clerk', 'poll', 'A', '{}', 'workspace', '2026-01-02'), ('b', 'clerk', 'poll', 'B', '{}', 'private', '2026-01-02'),
    ('c', 'clerk', 'poll', 'C', '{}', 'private', null)`);
  await db.execute(sql`insert into polls (id, trigger_id, at, status, message)
    select t || d, t, ('2026-01-0' || d)::timestamptz, 'failed', 'said' from unnest(array['a', 'b', 'c']) t, unnest(array[1, 3]) d`);
  await db.execute(sql`insert into poll_items (id, trigger_id, item_id, content, first_seen, status, message, held_by)
    select t || d, t, 'key' || d, '{}', ('2026-01-0' || d)::timestamptz, 'deferred', 'said', '{"scope":"workspace"}' from unnest(array['a', 'b', 'c']) t, unnest(array[1, 3]) d`);

  await migrateDb(db);

  const rows = async (query: ReturnType<typeof sql>) => ((await db.execute(query)) as { rows: unknown[] }).rows;
  expect(await rows(sql`select id from polls order by id`)).toEqual(["a3", "b3", "c1", "c3"].map((id) => ({ id })));
  const left = { status: "baseline", content: "", message: null, held: false, removed: true };
  const whole = { status: "deferred", content: "{}", message: "said", held: true, removed: false };
  expect(
    await rows(
      sql`select id, item_id as key, status, content, message, held_by is not null as held, content_removed_at is not null as removed from poll_items order by id`,
    ),
  ).toEqual(["a1", "a3", "b1", "b3", "c1", "c3"].map((id) => ({ id, key: `key${id[1]}`, ...(id === "a1" || id === "b1" ? left : whole) })));
});

test("0238 adds to what a trigger was opened for the private tools it uses now, polled, its agent's or a skill's, and leaves one not opened", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0237_private_period_left");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('ws', 'org')`);
  await db.execute(sql`insert into "user" (id, name, email) values ('ana', 'Ana', 'ana@example.com')`);
  await db.execute(sql`insert into tools (id, workspace_id, name, kind, url, transport, auth, sign_in_mode)
    select id, 'ws', id, 'http', 'https://' || id || '.example/mcp', 'streamable-http', 'oauth', mode
    from (values ('mail', 'private'), ('diary', 'private'), ('unused', 'private'), ('shared', 'shared')) v (id, mode)`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind) values ('h', 'ws', 'H', 'cloud', 'anthropic')`);
  await db.execute(
    sql`insert into agents (id, workspace_id, name, harness_id, system_prompt) select id, 'ws', id, 'h', '' from (values ('clerk'), ('none')) v (id)`,
  );
  await db.execute(sql`insert into agent_tools (agent_id, tool_id) values ('clerk', 'mail'), ('clerk', 'shared'), ('none', 'shared')`);
  await db.execute(sql`insert into skill_packages (id, workspace_id, name, description) values ('pack', 'ws', 'pack', '')`);
  await db.execute(sql`insert into skill_package_tools (package_id, tool_id) values ('pack', 'diary')`);
  await db.execute(sql`insert into agent_skills (agent_id, package_id) values ('clerk', 'pack')`);
  const trigger = (id: string, agent: string, by: string | null, config: { kind: string; toolId?: string; placement?: string }) =>
    db.execute(sql`insert into triggers (id, agent_id, owner_id, kind, name, config, access, private_opened_by, private_opened_for)
      values (${id}, ${agent}, 'ana', ${config.kind}, ${id}, ${JSON.stringify(config)}::jsonb, 'private', ${by}, ${by ? '["was"]' : "[]"}::jsonb)`);
  await trigger("a_agents", "clerk", "ana", { kind: "webhook" });
  await trigger("b_polled", "none", "ana", { kind: "poll", toolId: "mail" });
  await trigger("c_both", "clerk", "ana", { kind: "poll", toolId: "mail" });
  await trigger("d_none", "none", "ana", { kind: "webhook" });
  await trigger("e_closed", "clerk", null, { kind: "webhook" });
  await trigger("f_chat", "clerk", "ana", { kind: "manual", placement: "chat" });

  await migrateTo(db, "0238_openings_name_tools");

  const { rows } = (await db.execute(sql`select id, private_opened_for as "for" from triggers order by id`)) as { rows: unknown[] };
  expect(rows).toEqual([
    { id: "a_agents", for: ["was", "diary", "mail"] },
    { id: "b_polled", for: ["was", "mail"] },
    { id: "c_both", for: ["was", "diary", "mail"] },
    { id: "d_none", for: ["was"] },
    { id: "e_closed", for: [] },
    { id: "f_chat", for: ["was"] },
  ]);
});

test("0239 ends what every trigger was opened for before its page named it, and leaves who opened it, its access and what they allowed the agent", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0238_openings_name_tools");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('ws', 'org')`);
  await db.execute(sql`insert into "user" (id, name, email) values ('ana', 'Ana', 'ana@example.com')`);
  await db.execute(sql`insert into tools (id, workspace_id, name, kind, url, transport, auth, sign_in_mode)
    values ('mail', 'ws', 'mail', 'http', 'https://mail.example/mcp', 'streamable-http', 'oauth', 'private')`);
  await db.execute(sql`insert into tool_sign_ins (id, workspace_id, tool_id, user_id, oauth_sealed, oauth_status)
    values ('ana_mail', 'ws', 'mail', 'ana', 'x', 'connected')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind) values ('h', 'ws', 'H', 'cloud', 'anthropic')`);
  await db.execute(sql`insert into agents (id, workspace_id, name, harness_id, system_prompt) values ('clerk', 'ws', 'Clerk', 'h', '')`);
  await db.execute(sql`insert into tool_sign_in_agents (sign_in_id, agent_id) values ('ana_mail', 'clerk')`);
  await db.execute(sql`insert into triggers (id, agent_id, owner_id, kind, name, config, access, private_opened_by, private_opened_for)
    select id, 'clerk', 'ana', 'webhook', id, '{"kind":"webhook"}', access, opener, opened::jsonb
    from (values ('a_workspace', 'workspace', 'ana', '["mail", "ana_mail"]'), ('b_private', 'private', 'ana', '["mail"]'), ('c_never', 'workspace', null, '[]'))
      v (id, access, opener, opened)`);

  await migrateDb(db);

  const { rows } = (await db.execute(sql`select id, access, private_opened_by as by, private_opened_for as "for" from triggers order by id`)) as {
    rows: unknown[];
  };
  expect(rows).toEqual([
    { id: "a_workspace", access: "workspace", by: "ana", for: [] },
    { id: "b_private", access: "private", by: "ana", for: [] },
    { id: "c_never", access: "workspace", by: null, for: [] },
  ]);
  expect((await db.execute(sql`select agent_id from tool_sign_in_agents`)) as { rows: unknown[] }).toMatchObject({ rows: [{ agent_id: "clerk" }] });
});
