import type { Db, Tx } from "../db/client.ts";
import type { ToolCalled } from "../tools/executor.ts";
import type { ToolResult } from "../tools/mcp.ts";
import type { NoSignIn, SignIn } from "../tools/sign-in-for.ts";
import { type AuditEntry, recordAudit, recordAuditAfter } from "./record.ts";

/**
 * A Job's call of one of its agent's tools (`tool.call`), written after the call by its two
 * callers, the cloud session's and the runner session's: the tool and the action named, how it
 * ended, whether it used the tool's sign-in or a person's own (`signIn`, never whose), and how Dispand answered
 * its server's confirmation request if it sent one; never the arguments, the result or the server's words.
 */
export function recordToolCall(
  db: Db,
  job: { ownerId: string | null; runId: string; agentId?: string | null },
  tool: { id: string; name: string; workspaceId: string; signIn?: SignIn | NoSignIn },
  action: string,
  outcome: (Pick<ToolCalled, "ok" | "confirmation" | "signIn"> & ({ ok: true; result: Pick<ToolResult, "isError"> } | { ok: false })) | "not-approved",
): Promise<void> {
  const result = outcome === "not-approved" ? "refused" : outcome.ok && !outcome.result.isError ? "ok" : "failed";
  const reason = outcome === "not-approved" ? "not-approved" : !outcome.ok ? "call-failed" : outcome.result.isError ? "tool-error" : undefined;
  // One nobody approved wasn't made: the sign-in it would have used, as its tool was read.
  const read = tool.signIn && !("refused" in tool.signIn) ? (tool.signIn.mine ? "own" : "shared") : undefined;
  const signIn = outcome === "not-approved" ? read : outcome.signIn;
  return recordAuditAfter(db, {
    workspaceId: tool.workspaceId,
    ownerId: job.ownerId,
    actor: { type: "job", runId: job.runId },
    ...(job.agentId !== undefined ? { agentId: job.agentId } : {}),
    jobId: job.runId,
    action: "tool.call",
    resource: { type: "tool", id: tool.id },
    result,
    details: {
      toolId: tool.id,
      toolName: tool.name,
      action,
      ...(signIn === "shared" || signIn === "own" ? { signIn } : {}),
      ...(reason ? { reason } : {}),
      ...(outcome !== "not-approved" && outcome.confirmation ? { confirmation: outcome.confirmation } : {}),
    },
  });
}

/**
 * Records that a tool was signed in, or given other credentials, in that change's transaction: who and which tool, nothing
 * of the account. What its agents send goes to that account from now on. `details`: whose sign-in it is, where each person has theirs.
 */
export const recordSignedIn = (
  tx: Tx,
  by: Pick<AuditEntry, "ownerId" | "actor"> & { workspaceId: string; jobId?: string | null },
  toolId: string,
  details: { userId?: string } = {},
) => recordAudit(tx, { ...by, action: "tool.signedIn", resource: { type: "tool", id: toolId }, details });
