import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb, type Db } from "../db/client.ts";
import { questions, spending, spendingLimits, user, workspaces } from "../db/schema.ts";
import { migrateTo } from "../db/upgrade-fixture.ts";
import { ownerContext, personContext } from "../runners/test-support.ts";
import { limitsOf } from "./limits.ts";

test("a workspace no person set holds $50 a month, $5 per Job and Stem's $5 a day, in UTC", async () => {
  const { db, workspaceId } = await ownerContext();
  expect(await limitsOf(db, workspaceId)).toEqual({
    timeZone: "UTC",
    budget: { cents: 5000, period: "month" },
    budgetSet: false,
    since: null,
    jobLimitCents: 500,
    stem: { cents: 500, period: "day" },
  });
});

test("an explicit none has no workspace budget; what a person set is read at use", async () => {
  const { db, workspaceId, ownerId } = await ownerContext();
  await db.insert(spendingLimits).values([
    { id: "lim_budget", workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: null, setBy: ownerId },
    { id: "lim_job", workspaceId, kind: "jobLimit", scope: "workspace", amountCents: 1000, setBy: ownerId },
    { id: "lim_stem", workspaceId, kind: "budget", scope: "stem", period: "month", amountCents: 2000, setBy: ownerId },
  ]);
  expect(await limitsOf(db, workspaceId)).toMatchObject({ budget: null, budgetSet: true, jobLimitCents: 1000, stem: { cents: 2000, period: "month" } });
  // The workspace's budget is monthly only.
  await expect(db.update(spendingLimits).set({ period: "day" }).where(eq(spendingLimits.id, "lim_budget"))).rejects.toThrow();

  await db.update(spendingLimits).set({ amountCents: 9900 }).where(eq(spendingLimits.id, "lim_budget"));
  expect((await limitsOf(db, workspaceId)).budget).toEqual({ cents: 9900, period: "month" });
});

/** The migration that adds the spending tables, and the one before it. */
function spendingMigration() {
  const journal = JSON.parse(readFileSync(new URL("../../drizzle/meta/_journal.json", import.meta.url), "utf8")) as { entries: { tag: string }[] };
  const at = journal.entries.findIndex((e) => e.tag.endsWith("_spending"));
  return { before: journal.entries[at - 1]!.tag };
}

async function rowCounts(db: Db): Promise<Record<string, number>> {
  const { rows } = (await db.execute(
    sql`select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`,
  )) as unknown as { rows: { name: string }[] };
  const counts: Record<string, number> = {};
  for (const { name } of rows) {
    const result = (await db.execute(sql.raw(`select count(*)::int as n from "${name}"`))) as unknown as { rows: { n: number }[] };
    counts[name] = result.rows[0]!.n;
  }
  return counts;
}

test("the migration inserts no row, sets budgets_since on the workspaces that exist, and a workspace made later has none", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, spendingMigration().before);
  await db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('ws_a', 'org'), ('ws_b', 'org')`);
  await db.execute(sql`insert into "user" (id, name, email) values ('u', 'A', 'a@example.com')`);
  await db.execute(sql`insert into workspace_members (workspace_id, user_id, role) values ('ws_a', 'u', 'manager')`);
  await db.execute(sql`insert into workspace_settings (workspace_id, checkpoint) values ('ws_a', 7)`);
  await db.execute(sql`insert into runs (id, workspace_id, version, status) values ('r', 'ws_a', 1, 'running')`);
  await db.execute(sql`insert into questions (id, run_id, placement, payload, status) values ('q', 'r', 'notifications', '{}', 'pending')`);
  const before = await rowCounts(db);

  await migrateDb(db);

  const after = await rowCounts(db);
  expect(Object.fromEntries(Object.entries(after).filter(([, n]) => n > 0))).toEqual(Object.fromEntries(Object.entries(before).filter(([, n]) => n > 0)));
  const existing = await db.select({ id: workspaces.id, since: workspaces.budgetsSince }).from(workspaces).orderBy(workspaces.id);
  expect(existing.map((w) => w.id)).toEqual(["ws_a", "ws_b"]);
  expect(existing.every((w) => w.since instanceof Date)).toBe(true);
  expect(existing[0]!.since).toEqual(existing[1]!.since);

  await db.insert(workspaces).values({ id: "ws_later", organizationId: "org" });
  expect(await limitsOf(db, "ws_later")).toMatchObject({ since: null, budget: { cents: 5000, period: "month" } });
  expect((await limitsOf(db, "ws_a")).since).toEqual(existing[0]!.since);
});

test("a notice needs no run and cascades with its spending row; a question with neither is refused", async () => {
  const { db, workspaceId } = await ownerContext();
  const periodStart = new Date("2026-12-01T00:00:00Z");
  await db.insert(spending).values({ id: "sp", workspaceId, scope: "workspace", periodStart, periodEnd: new Date("2027-01-01T00:00:00Z") });
  await db.execute(
    sql`insert into questions (id, spending_id, kind, placement, payload, status) values ('notice', 'sp', 'notice', 'notifications', '{}', 'pending')`,
  );
  expect(await db.select({ runId: questions.runId }).from(questions).where(eq(questions.id, "notice"))).toEqual([{ runId: null }]);
  await expect(db.execute(sql`insert into questions (id, placement, payload, status) values ('stray', 'notifications', '{}', 'pending')`)).rejects.toThrow();
  // A notice is never a run's.
  await db.execute(sql`insert into runs (id, workspace_id, version, status) values ('r', ${workspaceId}, 1, 'running')`);
  await expect(
    db.execute(
      sql`insert into questions (id, run_id, spending_id, kind, placement, payload, status) values ('run_notice', 'r', 'sp', 'notice', 'notifications', '{}', 'pending')`,
    ),
  ).rejects.toThrow();
  // One row per budget and period.
  await expect(db.insert(spending).values({ id: "sp_twice", workspaceId, scope: "workspace", periodStart })).rejects.toThrow();

  await db.delete(spending).where(eq(spending.id, "sp"));
  expect(await db.select().from(questions)).toEqual([]);
});

test("deleting a person drops their Stem's spending rows and clears what they set", async () => {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  await personContext(owner, "pat", "manager");
  const periodStart = new Date("2026-12-01T00:00:00Z");
  await db.insert(spending).values([
    { id: "sp_pat", workspaceId, scope: "stem", personId: "pat", periodStart },
    { id: "sp_ada", workspaceId, scope: "stem", personId: owner.ownerId, periodStart },
    { id: "sp_ws", workspaceId, scope: "workspace", periodStart, topUpCents: 1000, toppedUpBy: "pat" },
  ]);
  await db.insert(spendingLimits).values({ id: "lim", workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 2000, setBy: "pat" });

  await db.delete(user).where(eq(user.id, "pat"));

  expect(await db.select({ id: spending.id, toppedUpBy: spending.toppedUpBy }).from(spending).orderBy(spending.id)).toEqual([
    { id: "sp_ada", toppedUpBy: null },
    { id: "sp_ws", toppedUpBy: null },
  ]);
  expect(await db.select({ setBy: spendingLimits.setBy, amountCents: spendingLimits.amountCents }).from(spendingLimits)).toEqual([
    { setBy: null, amountCents: 2000 },
  ]);
});
