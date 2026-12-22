import { asc, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { spendingCalls } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("an older call keeps what was recorded: its amount as its value, a personal one's person unknown, its provider from its step's harness while it exists", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0216_setup_manager_steps");
  await db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('home', 'org')`);
  await db.execute(sql`insert into runs (id, workspace_id, version, status) values ('run', 'home', 1, 'succeeded')`);
  // The harness is Claude Code now; the step kept it as it was then, Codex.
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind) values ('h_cli', 'home', 'Claude', 'cli', 'claude-code')`);
  await db.execute(
    sql`insert into step_runs (id, run_id, node_id, status, harness) values ('step', 'run', 'n', 'succeeded', '{"id":"h_cli","kind":"codex"}'::jsonb)`,
  );
  for (const [id, harness, cost, plan, personal] of [
    ["key", "h_cli", 300, false, false],
    ["plan", "h_cli", 200, true, false],
    ["own", "h_cli", 0, true, true],
    ["gone", "h_deleted", 100, false, false],
    // Its step has since moved to another harness: which kind served it isn't told.
    ["moved", "h_before", 50, false, false],
  ] as const)
    await db.execute(
      sql`insert into spending_calls (id, workspace_id, at, run_id, step_run_id, harness_id, model, input_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens, cost_micros, plan_login, personal)
        values (${id}, 'home', now(), 'run', ${id === "gone" ? "step_swept" : "step"}, ${harness}, 'gpt', 1, 0, 0, 0, 1, ${cost}, ${plan}, ${personal})`,
    );
  await migrateDb(db);
  const rows = await db
    .select({
      id: spendingCalls.id,
      value: spendingCalls.valueMicros,
      provider: spendingCalls.provider,
      user: spendingCalls.userId,
      enrollment: spendingCalls.enrollmentId,
    })
    .from(spendingCalls)
    .orderBy(asc(spendingCalls.id));
  expect(rows).toEqual([
    { id: "gone", value: 100, provider: null, user: null, enrollment: null },
    { id: "key", value: 300, provider: "openai", user: null, enrollment: null },
    { id: "moved", value: 50, provider: null, user: null, enrollment: null },
    { id: "own", value: null, provider: "openai", user: null, enrollment: null },
    { id: "plan", value: 200, provider: "openai", user: null, enrollment: null },
  ]);

  // A deleted person's calls keep their amounts and enrollment, their person unknown from then on.
  await db.execute(sql`insert into "user" (id, name, email, email_verified) values ('ana', 'Ana', 'ana@example.com', true)`);
  await db.execute(sql`update spending_calls set user_id = 'ana', enrollment_id = 'enr' where id = 'own'`);
  await db.execute(sql`delete from "user" where id = 'ana'`);
  const [own] = await db
    .select({ user: spendingCalls.userId, enrollment: spendingCalls.enrollmentId })
    .from(spendingCalls)
    .where(sql`id = 'own'`);
  expect(own).toEqual({ user: null, enrollment: "enr" });
});
