import { asc, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "./client.ts";
import { questions } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("notices about spending become the workspace's, open or closed, but a workflow run's limit stays its starter's too; a person's Question stays theirs", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0186_one_stem_per_workspace");
  await db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('home', 'org')`);
  await db.execute(sql`insert into "user" (id, name, email, email_verified) values ('ana', 'Ana', 'ana@example.com', true)`);
  await db.execute(sql`insert into spending (id, workspace_id, scope) values ('month', 'home', 'workspace')`);
  await db.execute(sql`insert into runs (id, workspace_id, owner_id, version, status) values ('run', 'home', 'ana', 1, 'running')`);
  const answered = { status: "answered", by: '{"type":"user","userId":"ana"}' };
  for (const [id, kind, payload, { status, by }] of [
    ["open", "notice", { kind: "notice", notice: "warned" }, { status: "pending", by: null }],
    ["closed", "notice", { kind: "notice", notice: "reached" }, answered],
    ["job", "notice", { kind: "notice", notice: "jobLimit", source: { kind: "job", runId: "run" } }, { status: "pending", by: null }],
    ["flow", "notice", { kind: "notice", notice: "jobLimit", source: { kind: "workflowRun", runId: "run" } }, { status: "pending", by: null }],
    ["asked", "question", { kind: "free", question: "?" }, { status: "pending", by: null }],
  ] as const)
    await db.execute(
      sql`insert into questions (id, owner_id, addressee_id, spending_id, run_id, placement, kind, payload, status, answered_by)
        values (${id}, 'ana', 'ana', ${kind === "notice" ? "month" : null}, ${kind === "notice" ? null : "run"}, 'notifications', ${kind}, ${JSON.stringify(payload)}::jsonb, ${status}, ${by}::jsonb)`,
    );
  await migrateDb(db);
  const rows = await db
    .select({ id: questions.id, owner: questions.ownerId, addressee: questions.addresseeId, status: questions.status, by: questions.answeredBy })
    .from(questions)
    .orderBy(asc(questions.id));
  expect(rows).toEqual([
    { id: "asked", owner: "ana", addressee: "ana", status: "pending", by: null },
    { id: "closed", owner: null, addressee: null, status: "answered", by: { type: "user", userId: "ana" } },
    { id: "flow", owner: null, addressee: "ana", status: "pending", by: null },
    { id: "job", owner: null, addressee: null, status: "pending", by: null },
    { id: "open", owner: null, addressee: null, status: "pending", by: null },
  ]);
});
