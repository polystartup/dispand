import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit } from "../db/schema.ts";
import { ownerContext } from "../runners/test-support.ts";
import { recordToolCall } from "./tool-call.ts";

test("a tool call's row says how it ended (ok, an error the tool reported, a call that failed, a refusal), and whether a person was asked", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  const job = { ownerId, runId: "run_1", agentId: "agent_1" };
  const tool = { id: "tool_1", name: "GitHub", workspaceId };
  await recordToolCall(db, job, tool, "create_issue", { ok: true, result: { isError: false }, asked: true });
  await recordToolCall(db, job, tool, "create_issue", { ok: true, result: { isError: true }, asked: false });
  await recordToolCall(db, job, tool, "create_issue", { ok: false, asked: false });
  await recordToolCall(db, job, tool, "create_issue", "not-approved");
  const rows = await db.select().from(audit).where(eq(audit.ownerId, ownerId)).orderBy(audit.at, audit.id);
  expect(rows.map((r) => [r.result, r.details.reason ?? null, r.details.personAsked ?? null])).toEqual([
    ["ok", null, "yes"],
    ["failed", "tool-error", "no"],
    ["failed", "call-failed", "no"],
    ["refused", "not-approved", null],
  ]);
});

test("a merge GitHub took into another base than the call named says so on its row", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  const tool = { id: "tool_1", name: "GitHub", workspaceId };
  await recordToolCall(db, { ownerId, runId: "run_1", agentId: "agent_1" }, tool, "queue_merge", {
    ok: true,
    result: { isError: true, retargeted: true },
    asked: false,
  });
  const [row] = await db.select().from(audit).where(eq(audit.ownerId, ownerId));
  expect(row!.details).toMatchObject({ action: "queue_merge", reason: "tool-error", outcome: "retargeted", personAsked: "no" });
});
