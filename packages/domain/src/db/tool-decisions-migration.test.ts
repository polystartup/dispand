import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { toolPermissionTarget } from "../agents/tool-ask.ts";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { migrateTo } from "./upgrade-fixture.ts";

// What each agent could do with its tools' actions, saved as lists in two tables, becomes one decision per action (0189).
// Where two lists meet, the stricter one stays: nothing that asked or was Off runs.

test.each([
  ["the old lists dropped by a later upgrade", true],
  ["both migrations in one upgrade", false],
])("each saved permission keeps what it was, and the stricter one where two meet: %s", async (_, stop) => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0186_one_stem_per_workspace");
  const json = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;
  const named = (names: string[]) => json(names.map((name) => ({ name, description: "", inputSchema: {} })));
  await db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('ws', 'org')`);
  await db.execute(sql`insert into runners (id, workspace_id, name, token_hash) values ('runner', 'ws', 'Box', 'hash')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind, model) values ('h', 'ws', 'API', 'cloud', 'anthropic', 'model')`);
  await db.execute(sql`insert into agents (id, workspace_id, name, harness_id, system_prompt) values ('agent', 'ws', 'Clerk', 'h', '')`);
  const plain = { kind: "http", url: "https://mail.example/mcp", transport: "streamable-http" };
  const rows = {
    chosen: { ...plain, actions: ["a", "b", "c"], disabled: ["paused"] },
    // Every character a hash of it could read another way.
    one: { ...plain, url: 'https://mail.example/é"\\\t\u0001\u007f /mcp', transport: "sse", actions: ["a", "b"], permissionRevision: 3 },
    two: { ...plain, urlSealed: 'v1:"x/+=', actions: ["a", "b", "c"] },
    late: { ...plain, actions: ["a"] },
    moved: { kind: "runner", runnerId: "runner", runnerTool: "files", actions: ["a", "b"], permissionRevision: 1 },
    unlisted: { kind: "runner", runnerId: "runner", runnerTool: "mail", actions: [] },
  };
  type Tool = { kind: string; url?: string; urlSealed?: string; transport?: string; runnerId?: string; runnerTool?: string; permissionRevision?: number };
  for (const [id, { actions, ...t }] of Object.entries(rows) as [string, Tool & { actions: string[]; disabled?: string[] }][])
    await db.execute(sql`insert into tools (id, workspace_id, name, kind, url, url_sealed, transport, runner_id, runner_tool, permission_revision, actions, disabled, refreshed_at)
      values (${id}, 'ws', ${id}, ${t.kind}, ${t.url ?? null}, ${t.urlSealed ?? null}, ${t.transport ?? null}, ${t.runnerId ?? null}, ${t.runnerTool ?? null},
        ${t.permissionRevision ?? 0}, ${named(actions)}, ${json(t.disabled ?? [])}, ${id === "unlisted" ? null : "2026-12-01"})`);
  for (const id of ["s1", "s2"]) {
    await db.execute(sql`insert into skill_packages (id, workspace_id, name, description) values (${id}, 'ws', ${id}, '')`);
    await db.execute(sql`insert into agent_skills (agent_id, package_id) values ('agent', ${id})`);
  }
  const brings = { one: ["s1"], two: ["s1", "s2"], late: ["s1", "s2"], moved: ["s1"] };
  for (const [tool, packages] of Object.entries(brings))
    for (const id of packages) await db.execute(sql`insert into skill_package_tools (package_id, tool_id) values (${id}, ${tool})`);
  // What the API took, though no action has such a name: too long for the new table's index.
  const endless = Array.from({ length: 1000 }, (_, i) => String.fromCodePoint(0x4e00 + ((i * 7919) % 20000))).join("");
  await db.execute(sql`insert into agent_tools (agent_id, tool_id, unasked, denied, strict_target)
    values ('agent', 'chosen', ${json(["a", "gone", "paused", endless])}, ${json(["b"])}, 'strict-chosen'), ('agent', 'unlisted', ${json(["draft", endless])}, '[]', null)`);
  const saved = (tool: keyof typeof rows, id: string, unasked: string[], denied: string[], as: Tool = rows[tool]) =>
    db.execute(sql`insert into agent_skill_tool_permissions (agent_id, skill_package_id, tool_id, target, strict_target, unasked, denied)
      values ('agent', ${id}, ${tool}, ${toolPermissionTarget(as)}, ${`strict-${tool}`}, ${json(unasked)}, ${json(denied)})`);
  await saved("one", "s1", ["a", "gone"], ["b"]);
  // Run with both, Run with one and nothing with the other, Run with one and Off with the other.
  await saved("two", "s1", ["a", "b", "c"], []);
  await saved("two", "s2", ["a"], ["c"]);
  // The second skill came after the choice.
  await saved("late", "s1", ["a"], []);
  // Saved before the tool changed.
  await saved("moved", "s1", ["a"], ["b"], { ...rows.moved, permissionRevision: 0 });

  if (stop) await migrateTo(db, "0189_tool_decisions");
  else await migrateDb(db);
  const decided = async () => {
    const { rows } = (await db.execute(sql`select tool_id, action, decision, strict_target from agent_tool_decisions order by 1, 2`)) as unknown as {
      rows: Record<string, unknown>[];
    };
    return rows.map((r) => Object.values(r));
  };
  const kept = await decided();
  expect(kept).toEqual([
    ["chosen", "a", "run", "strict-chosen"],
    ["chosen", "b", "off", null],
    ["chosen", "c", "ask", null],
    ["chosen", "gone", "ask", null],
    ["chosen", "paused", "run", "strict-chosen"],
    ["late", "a", "ask", null],
    ["moved", "a", "ask", null],
    ["moved", "b", "off", null],
    ["one", "a", "run", "strict-one"],
    ["one", "b", "off", null],
    ["one", "gone", "ask", null],
    ["two", "a", "run", null],
    ["two", "b", "ask", null],
    ["two", "c", "off", null],
    ["unlisted", "draft", "run", null],
  ]);
  if (!stop) return;
  // A version taken back finds its Offs, and no Run.
  const old = (await db.execute(
    sql`select unasked, denied from agent_tools union all select unasked, denied from agent_skill_tool_permissions`,
  )) as unknown as {
    rows: { unasked: string[]; denied: string[] }[];
  };
  expect(old.rows.flatMap((r) => r.unasked)).toEqual([]);
  expect(old.rows.flatMap((r) => r.denied).sort()).toEqual(["b", "b", "b", "c"]);
  // The old lists dropped (0190), each decision stays.
  await migrateDb(db);
  expect(await decided()).toEqual(kept);
});

test("0062 gives a runner's catalog tool its defaults where nothing was chosen, and changes no other", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0061_plugin_definitions");
  await db.execute(sql`insert into "user" (id, name, email) values ('u', 'Ada', 'ada@example.com')`);
  await db.execute(sql`insert into harnesses (id, owner_id, name, type, kind) values ('h', 'u', 'API', 'cloud', 'anthropic')`);
  await db.execute(sql`insert into agents (id, owner_id, name, harness_id, system_prompt) values ('agent', 'u', 'Clerk', 'h', '')`);
  await db.execute(sql`insert into runners (id, owner_id, name, token_hash) values ('runner', 'u', 'Box', 'hash')`);
  await db.execute(sql`insert into tools (id, owner_id, name, kind, url, transport, runner_id, runner_tool, catalog_id) values
    ('empty', 'u', 'Mail', 'runner', null, null, 'runner', 'gmail', 'gmail-runner'),
    ('kept', 'u', 'Mail 2', 'runner', null, null, 'runner', 'gmail', 'gmail-runner'),
    ('http', 'u', 'Mail 3', 'http', 'https://mail.example/mcp', 'streamable-http', null, null, 'gmail-runner')`);
  await db.execute(
    sql`insert into agent_tools (agent_id, tool_id, unasked) values ('agent', 'empty', '[]'), ('agent', 'kept', '["read_email"]'), ('agent', 'http', '[]')`,
  );
  await migrateTo(db, "0062_fill_catalog_runner_unasked");
  const { rows } = (await db.execute(sql`select tool_id, unasked from agent_tools`)) as unknown as { rows: { tool_id: string; unasked: string[] }[] };
  const unasked = Object.fromEntries(rows.map((r) => [r.tool_id, r.unasked]));
  expect(unasked).toEqual({ empty: expect.arrayContaining(["draft_email"]), kept: ["read_email"], http: [] });
  expect(unasked.empty).not.toContain("send_email");
});
