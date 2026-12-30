import type { Db, Tx } from "../db/client.ts";
import type { ToolCalled } from "../tools/executor.ts";
import type { ToolResult } from "../tools/mcp.ts";
import { type AuditEntry, recordAudit, recordAuditAfter } from "./record.ts";

/**
 * A Job's call of one of its agent's tools (`tool.call`), written after the call by its two
 * callers, the cloud session's and the runner session's: the tool and the action named, how it
 * ended, whether a person was asked about that very call, and how Dispand answered its server's
 * confirmation request if it sent one, and a merge GitHub took into another base (`outcome`: `retargeted`); `limited`: a limit let it run, and `refusedBy` the place of the one that refused it. Never
 * the arguments, what a limit says, the result or the server's words.
 */
export function recordToolCall(
  db: Db | Tx,
  job: { ownerId: string | null; runId: string; agentId?: string | null },
  tool: { id: string; name: string; workspaceId: string },
  action: string,
  outcome:
    | (Pick<ToolCalled, "ok" | "confirmation"> &
        ({ ok: true; result: Pick<ToolResult, "isError" | "retargeted"> } | { ok: false }) & { asked: boolean; limited?: boolean })
    | "not-approved"
    | { refusedBy: number },
): Promise<void> {
  const called = outcome === "not-approved" || "refusedBy" in outcome ? null : outcome;
  const result = !called ? "refused" : called.ok && !called.result.isError ? "ok" : "failed";
  const reason =
    outcome === "not-approved" ? "not-approved" : !called ? undefined : !called.ok ? "call-failed" : called.result.isError ? "tool-error" : undefined;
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
      ...(reason ? { reason } : {}),
      ...(called ? { personAsked: called.asked ? ("yes" as const) : ("no" as const) } : {}),
      ...(called?.confirmation ? { confirmation: called.confirmation } : {}),
      // A merge that landed in another base than the one called: said to the agent, and kept here.
      ...(called?.ok && called.result.retargeted ? { outcome: "retargeted" } : {}),
      ...(called?.limited ? { limit: "allowed" as const } : {}),
      ...(outcome !== "not-approved" && "refusedBy" in outcome ? { limit: "refused" as const, rule: outcome.refusedBy } : {}),
    },
  });
}

/**
 * Records that a tool was signed in, or given other credentials, in that change's transaction: who and which tool, nothing
 * of the account. What its agents send goes to that account from now on. `details`: whose private sign-in it is.
 */
export const recordSignedIn = (
  tx: Tx,
  by: Pick<AuditEntry, "ownerId" | "actor"> & { workspaceId: string; jobId?: string | null },
  toolId: string,
  details: { userId?: string } = {},
) => recordAudit(tx, { ...by, action: "tool.signedIn", resource: { type: "tool", id: toolId }, details });
