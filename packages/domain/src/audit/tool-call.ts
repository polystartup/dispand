import type { Db, Tx } from "../db/client.ts";
import type { ToolResult } from "../tools/mcp.ts";
import { type AuditEntry, recordAudit, recordAuditAfter } from "./record.ts";

/**
 * A Job's call of one of its agent's tools (`tool.call`), written after the call by its two
 * callers, the cloud session's and the runner session's: the tool and the action named, how it
 * ended, never the arguments or the result.
 */
export function recordToolCall(
  db: Db,
  job: { ownerId: string | null; runId: string; agentId?: string | null },
  tool: { id: string; name: string; workspaceId: string },
  action: string,
  outcome: { ok: true; result: Pick<ToolResult, "isError"> } | { ok: false } | "not-approved" | "deliverable",
): Promise<void> {
  const refused = outcome === "not-approved" || outcome === "deliverable";
  const result = refused ? "refused" : outcome.ok && !outcome.result.isError ? "ok" : "failed";
  // `deliverable`: a send of a deliverable's draft by id (`sendsDeliverable`).
  const reason = refused ? outcome : !outcome.ok ? "call-failed" : outcome.result.isError ? "tool-error" : undefined;
  return recordAuditAfter(db, {
    workspaceId: tool.workspaceId,
    ownerId: job.ownerId,
    actor: { type: "job", runId: job.runId },
    ...(job.agentId !== undefined ? { agentId: job.agentId } : {}),
    jobId: job.runId,
    action: "tool.call",
    resource: { type: "tool", id: tool.id },
    result,
    details: { toolId: tool.id, toolName: tool.name, action, ...(reason ? { reason } : {}) },
  });
}

/**
 * Records that a tool was signed in, or given other credentials, in that change's transaction: who and which tool, nothing
 * of the account. What its agents send goes to that account from now on.
 */
export const recordSignedIn = (tx: Tx, by: Pick<AuditEntry, "ownerId" | "actor"> & { workspaceId: string; jobId?: string | null }, toolId: string) =>
  recordAudit(tx, { ...by, action: "tool.signedIn", resource: { type: "tool", id: toolId } });
