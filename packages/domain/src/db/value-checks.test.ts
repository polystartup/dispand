import { readFileSync } from "node:fs";
import { is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { expect, onTestFinished, test } from "vitest";
import { testDb } from "../runners/test-support.ts";
import { closeDb, migrateDb, openDb } from "./client.ts";
import * as schema from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

// A text column with a set of values takes them from one list (`text(name, { enum })`), which
// types it and builds its check (`oneOf` in schema.ts), so the two can't drift apart.

test("a text column is typed by its list of values, never by a bare `$type`", () => {
  const source = readFileSync(new URL("./schema.ts", import.meta.url), "utf8");
  expect(source.match(/text\("[a-z_]+"\)\.\$type</g) ?? []).toEqual([]);
});

test("the database's checks allow every value of every column's list, and refuse others", async () => {
  const db = await testDb();
  const { rows } = (await db.execute(
    sql`select conrelid::regclass::text as tbl, pg_get_constraintdef(oid) as def from pg_constraint where contype = 'c'`,
  )) as unknown as { rows: { tbl: string; def: string }[] };
  const checked: string[] = [];
  const missing: string[] = [];
  for (const table of Object.values(schema)) {
    if (!is(table, PgTable)) continue;
    const { name, columns } = getTableConfig(table);
    for (const column of columns) {
      if (!column.enumValues) continue;
      checked.push(`${name}.${column.name}`);
      const defs = rows.filter((r) => r.tbl.replaceAll('"', "") === name && new RegExp(`\\b${column.name}\\b`).test(r.def));
      const allowed = new Set(defs.flatMap((r) => [...r.def.matchAll(/'([^']*)'::text/g)].map((m) => m[1])));
      missing.push(...column.enumValues.filter((v) => !allowed.has(v)).map((v) => `${name}.${column.name}: ${v}`));
    }
  }
  expect(checked).toEqual(expect.arrayContaining(["runs.status", "step_runs.queue_class", "audit.action", "widgets.type"]));
  expect(missing).toEqual([]);
  // A value outside the list is refused.
  await expect(db.execute(sql`insert into organizations (id) values ('o1')`)).resolves.toBeDefined();
  await expect(db.execute(sql`insert into workspaces (id, organization_id) values ('w1', 'o1')`)).resolves.toBeDefined();
  await expect(db.execute(sql`insert into runs (id, workspace_id, version, status) values ('r1', 'w1', 1, 'paused')`)).rejects.toThrow();
});

test("0137 adds its checks without reading the rows already there, and checks every write after", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0136_message_parts");
  await db.execute(sql`insert into organizations (id) values ('o1')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('w1', 'o1')`);
  // A row no release wrote: the install still boots.
  await db.execute(sql`insert into runs (id, workspace_id, version, status) values ('r_odd', 'w1', 1, 'paused')`);

  await migrateDb(db);

  const run = (id: string, status: string) => sql`insert into runs (id, workspace_id, version, status) values (${id}, 'w1', 1, ${status})`;
  await expect(db.execute(run("r_new", "paused"))).rejects.toThrow();
  await db.execute(run("r1", "running"));
  const step = (id: string, set: string) =>
    db.execute(
      sql.raw(`insert into step_runs (id, run_id, node_id, status, working, queued_at, queue_class) values ('${id}', 'r1', '${id}', 'running', ${set})`),
    );
  await step("s_working", "true, null, null");
  await step("s_queued", "false, now(), 'person'");
  // Holding a slot and waiting for one; queued without a class; a class without a queue.
  await expect(step("s_both", "true, now(), 'person'")).rejects.toThrow();
  await expect(step("s_classless", "false, now(), null")).rejects.toThrow();
  await expect(step("s_stray", "false, null, 'new'")).rejects.toThrow();
  await expect(db.execute(sql`update step_runs set working = true where id = 's_queued'`)).rejects.toThrow();
});

test("every check holds for every row: none is left unvalidated after the migrations", async () => {
  const db = await testDb();
  const { rows } = (await db.execute(sql`select conname from pg_constraint where contype = 'c' and not convalidated`)) as unknown as {
    rows: { conname: string }[];
  };
  expect(rows).toEqual([]);
});

test("0155 repairs each row a check refuses by one rule, then validates every check", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0154_item_holder");
  const run = (statement: string) => db.execute(sql.raw(statement));
  // One row of each table a check reads, as the code writes them.
  for (const statement of [
    `insert into "user" (id, name, email) values ('u1', 'Ann', 'ann@example.com')`,
    `insert into organizations (id) values ('o1')`,
    `insert into workspaces (id, organization_id) values ('w1', 'o1')`,
    `insert into runners (id, name, workspace_id) values ('rn1', 'Box', 'w1')`,
    `insert into harnesses (id, name, kind, type, runner_id, workspace_id) values
      ('h_cli', 'CLI', 'claude-code', 'cli', 'rn1', 'w1'), ('h_kind', 'Odd kind', 'claude-code', 'cli', 'rn1', 'w1'),
      ('h_type', 'Odd type', 'anthropic', 'cloud', null, 'w1')`,
    `insert into agents (id, name, harness_id, system_prompt, workspace_id) values ('a1', 'Clerk', 'h_cli', '', 'w1')`,
    `insert into tools (id, name, kind, runner_id, actions, workspace_id) values
      ('t_runner', 'Box tool', 'runner', 'rn1', '[{"name":"read"},{"name":"write"}]', 'w1'), ('t_http', 'Web', 'http', null, '[]', 'w1')`,
    `insert into triggers (id, agent_id, kind, name, config) values
      ('tr1', 'a1', 'schedule', 'Daily', '{"kind":"schedule"}'), ('tr2', 'a1', 'manual', 'Go', '{"kind":"manual","placement":"button"}')`,
    `insert into workflows (id, name, current_version, workspace_id) values ('wf1', 'Flow', 1, 'w1')`,
    `insert into runs (id, version, status, source, agent_id, workspace_id) values ('r1', 1, 'running', 'agent', 'a1', 'w1'), ('r2', 1, 'running', 'workflow', null, 'w1')`,
    `insert into step_runs (id, run_id, node_id, status) values ('s1', 'r1', 'n1', 'running'), ('s2', 'r1', 'n2', 'running'), ('s3', 'r1', 'n3', 'running')`,
    `insert into tables (id, name, workspace_id) values ('tb1', 'Notes', 'w1')`,
    `insert into fields (id, table_id, name, type, position) values ('f1', 'tb1', 'Name', 'text', 0)`,
    `insert into roots (id, kind, workspace_id) values ('root1', 'user', 'w1')`,
    `insert into events (id, table_id, row_id, operation, changed_field_ids, before, after, actor, workspace_id) values
      ('e1', 'tb1', 'x', 'created', '[]', '{}', '{}', '{"type":"user","userId":"u1"}', 'w1'), ('e2', 'tb1', 'x', 'created', '[]', '{}', '{}', '{"type":"user","userId":"u1"}', 'w1')`,
    `insert into event_fires (id, trigger_id, event_id, status, created_at) values ('ef1', 'tr1', 'e1', 'deferred', now())`,
    `insert into marketplaces (id, name, url, workspace_id) values ('m1', 'Market', 'https://example.com/m.git', 'w1')`,
    `insert into plugins (id, name, description, components, marketplace_id, workspace_id) values ('p1', 'Listed', '', '[]', 'm1', 'w1'), ('p2', 'Made here', '', '[]', null, 'w1')`,
    `insert into plugins (id, name, description, components, source, workspace_id) values
      ('p3', 'Made here', '', '[]', 'generated', 'w1'), ('p4', 'Made here (2)', '', '[]', 'generated', 'w1')`,
    `insert into plugins (id, name, description, components, workspace_id) values ('p5', 'Twin', '', '[]', 'w1'), ('p6', 'Twin', '', '[]', 'w1')`,
    `insert into plugin_conflicts (id, plugin_id, kind, element_id, field, status) values ('pc1', 'p1', 'agent', 'a1', 'name', 'open'), ('pc2', 'p1', 'agent', 'a1', 'description', 'open')`,
    `insert into memories (id, scope, path, name, description, type, body, author, revision, workspace_id) values ('mem1', 'workspace', 'a.md', 'A', '', 'fact', '', '{}', 1, 'w1')`,
    `insert into memory_revisions (id, memory_id, revision, path, name, description, type, body, author) values ('mr1', 'mem1', 1, 'a.md', 'A', '', 'fact', '', '{}')`,
    `insert into messages (id, run_id, step_run_id, role, text) values ('msg1', 'r1', 's1', 'user', 'Hi'), ('msg2', 'r1', 's1', 'user', 'Hi')`,
    `insert into artifacts (id, run_id, step_run_id, message_id, title, format, code) values ('art1', 'r1', 's1', 'msg1', 'A', 'html', '')`,
    `insert into audit (id, actor, action, resource_type, result, details, workspace_id) values
      ('au1', '{"type":"scheduler"}', 'job.created', 'job', 'ok', '{}', 'w1'), ('au2', '{"type":"scheduler"}', 'job.created', 'job', 'ok', '{}', 'w1'),
      ('au3', '{"type":"scheduler"}', 'job.created', 'job', 'ok', '{}', 'w1')`,
    `insert into chat_queue (id, run_id, step_run_id, text) values ('cq1', 'r1', 's1', 'Hi')`,
    `insert into cloud_sessions (id, step_run_id, harness_id, start, status) values ('cs1', 's1', 'h_cli', '{}', 'running')`,
    `insert into poll_items (id, trigger_id, item_id, content, first_seen, status) values ('pi1', 'tr1', 'i1', '{}', now(), 'deferred')`,
    `insert into polls (id, trigger_id, at, status) values ('po1', 'tr1', now(), 'calling')`,
    `insert into proposals (id, run_id, agent_id, items) values ('pr1', 'r1', 'a1', '[]')`,
    `insert into push_subscriptions (id, owner_id, endpoint, keys, label, language) values ('ps1', 'u1', 'https://push.example.com/1', 'k', 'Phone', 'en')`,
    `insert into questions (id, kind, placement, payload, status, run_id) values
      ('q1', 'question', 'chat', '{}', 'pending', 'r1'), ('q2', 'question', 'chat', '{}', 'pending', 'r1'),
      ('q3', 'question', 'chat', '{}', 'pending', 'r1'), ('q4', 'question', 'chat', '{}', 'pending', 'r1')`,
    `insert into pages (id, owner_id, kind, title, workspace_id) values ('pg1', 'u1', 'home', 'Mine', 'w1')`,
    `insert into schedule_fires (id, workflow_id, scheduled_for, status) values ('sf1', 'wf1', now(), 'started')`,
    `insert into spending (id, workspace_id, scope) values ('sp1', 'w1', 'workspace')`,
    `insert into subscription_enrollments (id, workspace_id, runner_id, user_id, harness, identity) values ('se1', 'w1', 'rn1', 'u1', 'claude-code', 'ann')`,
    `insert into trigger_fires (id, trigger_id, scheduled_for, status) values ('tf1', 'tr1', now(), 'started')`,
  ])
    await run(statement);
  // Values no version wrote, each one a check refuses: written with the checks off, as rows from before 0137 were.
  const { rows: checks } = (await db.execute(
    sql`select conrelid::regclass::text as tbl, conname, pg_get_constraintdef(oid) as def from pg_constraint where contype = 'c' and not convalidated`,
  )) as unknown as { rows: { tbl: string; conname: string; def: string }[] };
  for (const c of checks) await run(`alter table ${c.tbl} drop constraint "${c.conname}"`);
  for (const statement of [
    `update agents set built_in = 'odd'`,
    `update artifacts set format = 'odd'`,
    `update audit set action = 'odd' where id = 'au1'`,
    `update audit set resource_type = 'odd' where id = 'au2'`,
    `update audit set result = 'odd' where id = 'au3'`,
    `update chat_queue set state = 'odd'`,
    `update cloud_sessions set status = 'odd'`,
    `update event_fires set status = 'odd'`,
    `update events set operation = 'odd' where id = 'e2'`,
    `update fields set type = 'odd'`,
    `update harnesses set effort = 'odd', permission_mode = 'odd' where id = 'h_cli'`,
    `update harnesses set kind = 'odd' where id = 'h_kind'`,
    `update harnesses set type = 'odd' where id = 'h_type'`,
    `update marketplaces set kind = 'odd'`,
    `update memories set type = 'odd'`,
    `update memory_revisions set type = 'odd'`,
    `update messages set role = 'odd' where id = 'msg2'`,
    `update organizations set content_retention_days = 0`,
    `update pages set kind = 'odd'`,
    `update plugin_conflicts set kind = 'odd' where id = 'pc1'`,
    `update plugin_conflicts set status = 'odd' where id = 'pc2'`,
    `update plugins set layout = 'odd', source = 'odd' where id in ('p1', 'p2', 'p5', 'p6')`,
    `update poll_items set status = 'odd'`,
    `update polls set status = 'odd'`,
    `update proposals set status = 'odd'`,
    `update push_subscriptions set language = 'odd'`,
    `update questions set kind = 'odd' where id = 'q1'`,
    `update questions set placement = 'odd' where id = 'q2'`,
    `update questions set status = 'odd' where id = 'q3'`,
    `update questions set run_id = null where id = 'q4'`,
    `update roots set kind = 'odd', state = 'odd'`,
    `update runs set source = 'odd'`,
    `update runs set status = 'odd' where id = 'r2'`,
    `update schedule_fires set status = 'odd'`,
    `update spending set period = 'odd'`,
    `update step_runs set status = 'odd', turn_status = 'odd', working = true, queue_class = 'odd', queued_at = now() where id = 's1'`,
    `update step_runs set working = true, queued_at = now(), queue_class = 'person' where id = 's2'`,
    `update step_runs set queued_at = now(), queue_class = null where id = 's3'`,
    `update subscription_enrollments set harness = 'odd'`,
    `update tools set auth = 'odd', oauth_status = 'odd', transport = 'odd' where id = 't_http'`,
    `update tools set kind = 'odd' where id = 't_runner'`,
    `update trigger_fires set status = 'odd'`,
    `update triggers set built_in = 'odd', concurrency = 'odd' where id = 'tr2'`,
    `update triggers set kind = 'odd' where id = 'tr1'`,
  ])
    await run(statement);
  for (const c of checks) await run(`alter table ${c.tbl} add constraint "${c.conname}" ${c.def.replace(/ NOT VALID$/, "")} not valid`);

  await migrateTo(db, "0155_validate_value_checks");
  const builtIn = (await run(`select distinct built_in from triggers`)) as unknown as { rows: { built_in: string | null }[] };
  expect(builtIn.rows).toEqual([{ built_in: null }]);
  await migrateDb(db);

  const { rows: left } = (await db.execute(sql`select conname from pg_constraint where contype = 'c' and not convalidated`)) as unknown as {
    rows: { conname: string }[];
  };
  expect(left).toEqual([]);
  const read = async (statement: string) => ((await run(statement)) as unknown as { rows: Record<string, unknown>[] }).rows;
  // 1. A nullable column: NULL.
  expect(await read(`select built_in from agents`)).toEqual([{ built_in: null }]);
  // A spending row's period is part of its key: it goes rather than meet another row's.
  expect(await read(`select id from spending`)).toEqual([]);
  // 2. A status: its ended or refused value; a step waits for no slot.
  // An ended run and step get their end time, and the step gives its slot back.
  expect(await read(`select id, status, finished_at is not null as ended from runs order by id`)).toEqual([
    { id: "r1", status: "running", ended: false },
    { id: "r2", status: "failed", ended: true },
  ]);
  expect(await read(`select id, status, turn_status, working, queued_at, queue_class, finished_at is not null as ended from step_runs order by id`)).toEqual([
    { id: "s1", status: "failed", turn_status: "unknown", working: false, queued_at: null, queue_class: null, ended: true },
    { id: "s2", status: "running", turn_status: "unknown", working: true, queued_at: null, queue_class: null, ended: false },
    { id: "s3", status: "running", turn_status: "unknown", working: false, queued_at: null, queue_class: null, ended: false },
  ]);
  const one = async (table: string, column: string) => (await read(`select ${column} from ${table}`)).map((r) => r[column]);
  expect(await one("chat_queue", "state")).toEqual(["failed"]);
  expect(await one("cloud_sessions", "status")).toEqual(["done"]);
  expect(await one("event_fires", "status")).toEqual(["refused"]);
  expect(await one("poll_items", "status")).toEqual(["refused"]);
  expect(await one("polls", "status")).toEqual(["failed"]);
  expect(await read(`select status, settled_at is not null as settled from proposals`)).toEqual([{ status: "declined", settled: true }]);
  expect(await one("schedule_fires", "status")).toEqual(["refused"]);
  expect(await one("trigger_fires", "status")).toEqual(["refused"]);
  expect(await read(`select kind, state from roots`)).toEqual([{ kind: "user", state: "stopped" }]);
  // 3. A setting: its default, or the nearest value in its range.
  expect(await one("organizations", "content_retention_days")).toEqual([1]);
  expect(await one("push_subscriptions", "language")).toEqual(["en"]);
  expect(await read(`select id, concurrency, kind from triggers order by id`)).toEqual([
    { id: "tr1", concurrency: "parallel", kind: "schedule" },
    { id: "tr2", concurrency: "parallel", kind: "manual" },
  ]);
  // 4. What a row is: what its other columns say, or the plain kind under a person's content, or none.
  expect(await read(`select id, source from runs order by id`)).toEqual([
    { id: "r1", source: "agent" },
    { id: "r2", source: "workflow" },
  ]);
  // A plugin of no marketplace is generated, under the first name of its own no generated plugin of its workspace holds.
  expect(await read(`select id, name, layout, source from plugins order by id`)).toEqual([
    { id: "p1", name: "Listed", layout: "claude", source: "marketplace" },
    { id: "p2", name: "Made here (3)", layout: "claude", source: "generated" },
    { id: "p3", name: "Made here", layout: "claude", source: "generated" },
    { id: "p4", name: "Made here (2)", layout: "claude", source: "generated" },
    { id: "p5", name: "Twin", layout: "claude", source: "generated" },
    { id: "p6", name: "Twin (2)", layout: "claude", source: "generated" },
  ]);
  expect(await one("fields", "type")).toEqual(["text"]);
  expect(await one("pages", "kind")).toEqual(["page"]);
  expect(await one("memories", "type")).toEqual(["fact"]);
  expect(await one("memory_revisions", "type")).toEqual(["fact"]);
  expect(await one("marketplaces", "kind")).toEqual(["marketplace"]);
  // A harness of an unknown kind calls nothing until set up again; a tool's actions are all off.
  expect(await read(`select id, type, kind, runner_id, effort, permission_mode from harnesses order by id`)).toEqual([
    { id: "h_cli", type: "cli", kind: "claude-code", runner_id: "rn1", effort: null, permission_mode: null },
    { id: "h_kind", type: "cloud", kind: "openai-compatible", runner_id: null, effort: null, permission_mode: null },
    { id: "h_type", type: "cloud", kind: "anthropic", runner_id: null, effort: null, permission_mode: null },
  ]);
  expect(await read(`select id, kind, auth, oauth_status, transport, disabled from tools order by id`)).toEqual([
    { id: "t_http", kind: "http", auth: "none", oauth_status: null, transport: null, disabled: [] },
    { id: "t_runner", kind: "runner", auth: "none", oauth_status: null, transport: null, disabled: ["read", "write"] },
  ]);
  // Rows no other row needs, of a kind no version knows, are gone; the others stay.
  expect(await one("audit", "id")).toEqual(["au3"]);
  expect(await one("audit", "result")).toEqual(["failed"]);
  expect(await one("events", "id")).toEqual(["e1"]);
  expect(await one("messages", "id")).toEqual(["msg1"]);
  expect(await one("artifacts", "id")).toEqual([]);
  expect(await one("plugin_conflicts", "id")).toEqual([]);
  expect(await one("subscription_enrollments", "id")).toEqual([]);
  expect(await read(`select id, placement, status from questions order by id`)).toEqual([
    { id: "q2", placement: "notifications", status: "pending" },
    { id: "q3", placement: "chat", status: "expired" },
  ]);
});
