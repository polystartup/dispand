import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "../db/client.ts";
import { migrateTo } from "../db/upgrade-fixture.ts";

const rowsOf = (result: unknown) => (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows);

test("0380: a Run or a run-when rule stored on a GitHub tool's queue_merge before it could run unasked comes back as asking", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0379_pull_request_waits");
  await db.execute(sql`insert into "user" (id, name, email) values ('u', 'Owner', 'owner@example.com')`);
  await db.execute(sql`insert into organizations (id) values ('o')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('w', 'o')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, owner_id, name, type, kind) values ('h', 'w', 'u', 'API', 'cloud', 'anthropic')`);
  await db.execute(sql`insert into agents (id, workspace_id, owner_id, name, harness_id, system_prompt) values ('a', 'w', 'u', 'Coder', 'h', '')`);
  await db.execute(sql`insert into tools (id, workspace_id, name, kind, url, transport, catalog_id) values
    ('gh', 'w', 'GitHub', 'http', 'https://api.githubcopilot.com/mcp/', 'streamable-http', 'github'),
    ('other', 'w', 'Other', 'http', 'https://example.test/mcp', 'streamable-http', null)`);
  const rule = { argument: "repository", operator: "oneOf", value: ["acme/api"] };
  const limits = (runWhen: unknown[], neverWhen: unknown[]) => JSON.stringify({ runWhen, neverWhen, schema: "s", strictTarget: null });
  await db.execute(sql`insert into agent_tool_decisions (agent_id, tool_id, action, decision, strict_target, limits) values
    ('a', 'gh', 'queue_merge', 'run', 'target', ${limits([rule], [rule])}::jsonb),
    ('a', 'gh', 'create_issue', 'run', null, ${limits([rule], [])}::jsonb),
    ('a', 'other', 'queue_merge', 'run', null, null)`);
  // Another agent's rules only let it run: with nothing left that refuses a call, they go.
  await db.execute(sql`insert into agents (id, workspace_id, owner_id, name, harness_id, system_prompt) values ('b', 'w', 'u', 'Reviewer', 'h', '')`);
  await db.execute(
    sql`insert into agent_tool_decisions (agent_id, tool_id, action, decision, limits) values ('b', 'gh', 'queue_merge', 'ask', ${limits([rule], [])}::jsonb)`,
  );
  await migrateDb(db);
  const rows = rowsOf(
    await db.execute(sql`select agent_id, tool_id, action, decision, strict_target, limits from agent_tool_decisions order by agent_id, tool_id, action`),
  );
  expect(rows).toEqual([
    { agent_id: "a", tool_id: "gh", action: "create_issue", decision: "run", strict_target: null, limits: JSON.parse(limits([rule], [])) },
    { agent_id: "a", tool_id: "gh", action: "queue_merge", decision: "ask", strict_target: null, limits: JSON.parse(limits([], [rule])) },
    // Another server's action of the same name isn't Dispand's merge.
    { agent_id: "a", tool_id: "other", action: "queue_merge", decision: "run", strict_target: null, limits: null },
    { agent_id: "b", tool_id: "gh", action: "queue_merge", decision: "ask", strict_target: null, limits: null },
  ]);
});
