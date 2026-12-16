import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { pagePins } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("every page a person had in their sidebar stays there, in its order, and Home isn't a pin", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0186_one_stem_per_workspace");
  await db.execute(sql`insert into "user" (id, name, email) values ('ana', 'Ana', 'ana@example.com'), ('bo', 'Bo', 'bo@example.com')`);
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into pages (id, workspace_id, owner_id, kind, title, created_at) values
    ('home', 'space', 'ana', 'home', 'Home', '2026-12-01T00:00:00Z'), ('second', 'space', 'ana', 'page', 'Second', '2026-12-03T00:00:00Z'),
    ('first', 'space', 'ana', 'page', 'First', '2026-12-02T00:00:00Z'), ('theirs', 'space', 'bo', 'page', 'Theirs', '2026-12-02T00:00:00Z')`);
  await migrateDb(db);

  expect(await db.select().from(pagePins).orderBy(pagePins.userId, pagePins.createdAt)).toEqual([
    { pageId: "first", userId: "ana", createdAt: new Date("2026-12-02T00:00:00Z") },
    { pageId: "second", userId: "ana", createdAt: new Date("2026-12-03T00:00:00Z") },
    { pageId: "theirs", userId: "bo", createdAt: new Date("2026-12-02T00:00:00Z") },
  ]);
});
