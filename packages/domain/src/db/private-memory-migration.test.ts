import { asc, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { listMemory, revertMemory, restoreMemory, writeMemory } from "../memory/store.ts";
import { emptyDb } from "../runners/test-support.ts";
import { memories, memoryRevisions } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("0181 makes each Stem's own memory its person's private memory with it, whatever state its rows are in, and moves nothing else", async () => {
  const db = await emptyDb();
  await migrateTo(db, "0179_conversation_reads");
  await db.execute(sql`insert into "user" (id, name, email, archived_at) values
    ('ana', 'Ana', 'ana@example.com', null), ('bo', 'Bo', 'bo@example.com', now()), ('cy', 'Cy', 'cy@example.com', null)`);
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind, model, api_key_sealed) values
    ('harness', 'space', 'Cloud', 'cloud', 'anthropic', 'claude-sonnet', 'sealed-key')`);
  await db.execute(sql`insert into tables (id, workspace_id, name) values ('table', 'space', 'Clients')`);
  // Ana is a member; Bo is archived; Cy was removed from the workspace; the last Stem is no one's.
  await db.execute(sql`insert into organization_members (organization_id, user_id, role) values ('org', 'ana', 'member'), ('org', 'cy', 'member')`);
  await db.execute(sql`insert into workspace_members (workspace_id, user_id, role) values ('space', 'ana', 'member')`);
  await db.execute(sql`insert into agents (id, workspace_id, owner_id, name, harness_id, system_prompt, built_in) values
    ('stem_ana', 'space', 'ana', 'Stem', 'harness', '', 'assistant'),
    ('stem_bo', 'space', 'bo', 'Stem', 'harness', '', 'assistant'),
    ('stem_cy', 'space', 'cy', 'Stem', 'harness', '', 'assistant'),
    ('stem_none', 'space', null, 'Stem', 'harness', '', 'assistant'),
    ('quill', 'space', 'ana', 'Quill', 'harness', '', null)`);
  const entry = async (id: string, scope: "workspace" | "table" | "agent", of: string | null, path: string, more: { removed?: true; accepted?: true } = {}) => {
    const author = JSON.stringify({ type: "agent", agentId: of ?? "quill", runId: "chat_ana", configure: false });
    const [agentId, tableId] = [scope === "agent" ? of : null, scope === "table" ? of : null];
    const [removedAt, acceptedAt] = [more.removed ? "2026-12-01" : null, more.accepted ? "2026-12-01" : null];
    await db.execute(sql`insert into memories (id, workspace_id, owner_id, scope, table_id, agent_id, path, name, description, type, body, revision, author, accepted_at, removed_at)
      values (${id}, 'space', 'ana', ${scope}, ${tableId}, ${agentId}, ${path}, ${id}, 'About', 'fact', 'Second', 2, ${author}::jsonb, ${acceptedAt}::timestamptz, ${removedAt}::timestamptz)`);
    for (const revision of [1, 2])
      await db.execute(sql`insert into memory_revisions (id, memory_id, revision, path, name, description, type, body, author, removed)
        values (${`${id}_${revision}`}, ${id}, ${revision}, ${path}, ${id}, 'About', 'fact', ${revision === 1 ? "First" : "Second"}, ${author}::jsonb, ${revision === 2 && !!more.removed})`);
    await db.execute(sql`insert into audit (id, workspace_id, owner_id, actor, action, resource_type, resource_id, result, details)
      values (${`audit_${id}`}, 'space', 'ana', '{"type":"job","runId":"chat_ana"}'::jsonb, 'memory.written', 'memory', ${id}, 'ok', ${JSON.stringify({ memoryId: id, scope, operation: "add" })}::jsonb)`);
  };
  await entry("live", "agent", "stem_ana", "live.md", { accepted: true });
  await entry("unaccepted", "agent", "stem_ana", "unaccepted.md");
  await entry("removed", "agent", "stem_ana", "removed.md", { removed: true });
  // A full memory, the same paths as another's.
  for (let i = 0; i < 98; i++) await entry(`more_${i}`, "agent", "stem_ana", `more/${i}.md`);
  await entry("bo", "agent", "stem_bo", "live.md");
  await entry("cy", "agent", "stem_cy", "live.md");
  await entry("none", "agent", "stem_none", "live.md");
  await entry("quill", "agent", "quill", "live.md");
  await entry("space", "workspace", null, "live.md");
  await entry("table", "table", "table", "live.md");
  await db.execute(sql`insert into runs (id, workspace_id, owner_id, agent_id, source, version, status, conversation_id) values
    ('chat_ana', 'space', 'ana', 'stem_ana', 'agent', 1, 'running', 'chat_ana'),
    ('consulted', 'space', 'ana', 'quill', 'agent', 1, 'succeeded', 'chat_ana'),
    ('review', 'space', 'ana', 'stem_ana', 'agent', 1, 'succeeded', null),
    ('chat_quill', 'space', 'ana', 'quill', 'agent', 1, 'running', 'chat_quill'),
    ('chat_none', 'space', 'ana', 'stem_none', 'agent', 1, 'running', 'chat_none')`);

  await migrateTo(db, "0181_private_memory");
  const rows = await db.select().from(memories).orderBy(asc(memories.id));
  expect(rows).toHaveLength(107);
  const scopes = Object.fromEntries(rows.filter((r) => !r.id.startsWith("more_")).map((r) => [r.id, [r.scope, r.agentId, r.personId]]));
  expect(scopes).toEqual({
    live: ["person", "stem_ana", "ana"],
    unaccepted: ["person", "stem_ana", "ana"],
    removed: ["person", "stem_ana", "ana"],
    bo: ["person", "stem_bo", "bo"],
    cy: ["person", "stem_cy", "cy"],
    none: ["agent", "stem_none", null],
    quill: ["agent", "quill", null],
    space: ["workspace", null, null],
    table: ["table", null, null],
  });
  // As they were, but for whose they are.
  expect(rows.find((r) => r.id === "live")).toMatchObject({ body: "Second", revision: 2, acceptedAt: expect.any(Date), removedAt: null });
  expect(rows.find((r) => r.id === "unaccepted")).toMatchObject({ acceptedAt: null, removedAt: null });
  expect(rows.find((r) => r.id === "removed")).toMatchObject({ removedAt: expect.any(Date) });
  expect(await db.select().from(memoryRevisions)).toHaveLength(107 * 2);
  const audited = await db.execute(
    sql`select resource_id as id, details->>'scope' as scope from audit where resource_id in ('live', 'removed', 'bo', 'none', 'quill', 'space')`,
  );
  expect(Object.fromEntries((audited as unknown as { rows: { id: string; scope: string }[] }).rows.map((r) => [r.id, r.scope]))).toEqual({
    live: "person",
    removed: "person",
    bo: "person",
    none: "agent",
    quill: "agent",
    space: "workspace",
  });
  const reads = await db.execute(sql`select conversation_id, source from conversation_reads where source = 'memory'`);
  expect((reads as unknown as { rows: unknown[] }).rows).toEqual([{ conversation_id: "chat_ana", source: "memory" }]);

  // As the store reads an agent now (0241).
  await db.execute(sql`alter table agents add column access text not null default 'workspace'`);
  // And a Custom item's list, with the teams it may name (0372).
  await db.execute(sql`create table access_grants (workspace_id text, item_type text, item_id text, user_id text, team_id text, everyone boolean, level text)`);
  await db.execute(sql`create table if not exists teams (id text, workspace_id text)`);
  await db.execute(sql`create table if not exists team_members (team_id text, user_id text)`);
  // A list may name a built-in team, read from the role (`teams.builtin`, 0374).
  await db.execute(sql`alter table teams add column if not exists builtin text`);
  // The store takes them as any private memory: a full one refuses another entry, a removed one comes back once there is room, a write reverts.
  const ana = { scope: "person" as const, personId: "ana", agentId: "stem_ana" };
  expect(await listMemory(db, "space", ana)).toHaveLength(100);
  const fields = { path: "new.md", name: "New", description: "About", type: "fact" as const, body: "New" };
  const add = () => writeMemory(db, { ownerId: "ana", workspaceId: "space", where: ana, entry: fields, author: { type: "user" }, mode: "add" });
  expect(await add()).toHaveProperty("error");
  expect(await restoreMemory(db, "ana", "space", "removed")).toHaveProperty("error");
  expect(await revertMemory(db, "ana", "space", "live")).toEqual({ id: "live" });
  expect((await listMemory(db, "space", ana)).find((e) => e.id === "live")!.body).toBe("First");
});
