import { sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, migrateDb, openDb } from "../db/client.ts";
import { migrateTo } from "../db/upgrade-fixture.ts";
import { tools } from "../db/schema.ts";
import { githubFloor } from "./floors.ts";

test("a GitHub catalog tool refuses its server's merge and an approving review, under any action name; nothing else", () => {
  expect(githubFloor("github", "merge_pull_request", {})).toBe("tools.call.githubMerge");
  expect(githubFloor("github", "pull_request_review_write", { method: "create", event: "APPROVE" })).toBe("tools.call.githubApprove");
  expect(githubFloor("github", "submit_pending_pull_request_review", { event: " Approve" })).toBe("tools.call.githubApprove");
  expect(githubFloor("github", "pull_request_review_write", { method: "create", event: "COMMENT" })).toBeNull();
  expect(githubFloor("github", "pull_request_review_write", { event: ["APPROVE"] })).toBeNull();
  expect(githubFloor("github", "issue_write", {})).toBeNull();
  expect(githubFloor("slack", "merge_pull_request", { event: "APPROVE" })).toBeNull();
  expect(githubFloor(null, "merge_pull_request", {})).toBeNull();
});

test("GitHub tools installed before the upgrade get the file writes and the merge disabled once, keeping what was disabled", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0369_timeline_cause_index");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into tools (id, workspace_id, name, kind, url, transport, catalog_id, disabled) values
    ('gh', 'space', 'GitHub', 'http', 'https://api.githubcopilot.com/mcp/', 'streamable-http', 'github', '["label_write", "push_files"]'),
    ('other', 'space', 'Other', 'http', 'https://example.test/mcp', 'streamable-http', null, '["push_files"]')`);
  await migrateDb(db);
  const rows = await db.select({ id: tools.id, disabled: tools.disabled, revision: tools.permissionRevision }).from(tools).orderBy(tools.id);
  expect(rows.map((r) => ({ ...r, disabled: [...r.disabled].sort() }))).toEqual([
    { id: "gh", disabled: ["create_or_update_file", "delete_file", "label_write", "merge_pull_request", "push_files"], revision: 1 },
    { id: "other", disabled: ["push_files"], revision: 0 },
  ]);
});
