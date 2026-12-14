import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { triggers } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("on upgrade a review stays as its person left it, on with its schedule or off", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0175_stem_row_settings");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind, model, api_key_sealed) values
    ('harness', 'space', 'Cloud', 'cloud', 'anthropic', 'claude-sonnet', 'sealed-key')`);
  await db.execute(sql`insert into agents (id, workspace_id, name, harness_id, system_prompt) values
    ('one', 'space', 'One', 'harness', ''), ('two', 'space', 'Two', 'harness', '')`);
  const config = { kind: "schedule" as const, cron: "30 7 * * 5", timezone: "America/New_York" };
  await db.execute(sql`insert into triggers (id, agent_id, kind, name, config, enabled, next_fire_at, last_checked_at, concurrency, built_in) values
    ('on', 'one', 'schedule', 'Friday review', ${JSON.stringify(config)}::jsonb, true, '2026-12-18T12:30:00Z', '2026-12-11T12:30:00Z', 'one-at-a-time', 'review'),
    ('off', 'two', 'schedule', 'Review the workspace', ${JSON.stringify(config)}::jsonb, false, null, null, 'one-at-a-time', 'review')`);

  await migrateDb(db);
  const kept = { kind: "schedule", config, concurrency: "one-at-a-time" };
  expect(await db.select().from(triggers).orderBy(triggers.id)).toEqual([
    expect.objectContaining({ ...kept, id: "off", name: "Review the workspace", enabled: false, nextFireAt: null }),
    expect.objectContaining({
      ...kept,
      id: "on",
      name: "Friday review",
      enabled: true,
      nextFireAt: new Date("2026-12-18T12:30:00Z"),
      lastCheckedAt: new Date("2026-12-11T12:30:00Z"),
    }),
  ]);
});
