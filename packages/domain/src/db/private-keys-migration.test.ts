import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { emptyDb } from "../runners/test-support.ts";
import { migrateTo } from "./upgrade-fixture.ts";

test("0397: a Private model key saved before is removed, its owner types their own; nothing else changes", async () => {
  const db = await emptyDb();
  await migrateTo(db, "0396_runner_renamed_audit");
  await db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('ws', 'org')`);
  await db.execute(sql`insert into "user" (id, name, email, email_verified) values ('ada', 'Ada', 'ada@example.com', true)`);
  await db.execute(sql`insert into runners (id, workspace_id, name, token_hash, access, owner_id) values ('runner', 'ws', 'Box', 'hash', 'private', 'ada')`);
  await db.execute(sql`insert into harnesses (id, workspace_id, owner_id, access, name, type, kind, base_url, runner_id, api_key_sealed) values
    ('private_key', 'ws', 'ada', 'private', 'Mine', 'cloud', 'anthropic', null, null, 'sealed-1'),
    ('private_compatible', 'ws', 'ada', 'private', 'Local', 'cloud', 'openai-compatible', 'https://models.example.com', null, 'sealed-2'),
    ('private_keyless', 'ws', 'ada', 'private', 'Keyless', 'cloud', 'openai-compatible', 'https://models.example.com', null, null),
    ('workspace_key', 'ws', 'ada', 'workspace', 'Shared', 'cloud', 'anthropic', null, null, 'sealed-3'),
    ('private_cli', 'ws', 'ada', 'private', 'Claude', 'cli', 'claude-code', null, 'runner', null)`);
  await migrateTo(db, "0397_private_keys_removed");
  const rows = (await db.execute(sql`select id, api_key_sealed as sealed, access, name from harnesses order by id`)) as unknown as { rows: unknown[] };
  expect(rows.rows).toEqual([
    { id: "private_cli", sealed: null, access: "private", name: "Claude" },
    { id: "private_compatible", sealed: null, access: "private", name: "Local" },
    { id: "private_key", sealed: null, access: "private", name: "Mine" },
    { id: "private_keyless", sealed: null, access: "private", name: "Keyless" },
    { id: "workspace_key", sealed: "sealed-3", access: "workspace", name: "Shared" },
  ]);
});
