import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agents, audit, conversationReads, harnesses, runners, stepRuns } from "../db/schema.ts";
import { OPEN_STEP } from "../engine/step-lifecycle.ts";
import { continuationNode, type RunRow } from "../engine/views.ts";
import { runnerKind } from "../runners/procedures.ts";
import { RAN_ON } from "../workspace/private-reads.ts";
import type { WorkflowDef } from "./model.ts";

/** `bare`: whoever chats with an agent there can have it read what others' conversations left on its disk. */
export type ConversationRunner = { id: string; name: string; bare: boolean };

/**
 * The runner the conversation's next message goes to once it is shared: a new session then (`renew`, `reopen`), on the harness
 * `sessionHarness` gives it, as it is now. Null on a cloud model, or once it is over.
 */
async function nextRunnerId(db: Db, run: RunRow, def: WorkflowDef | null): Promise<string | null> {
  const node = def?.trigger.field;
  if (node?.type !== "chat" || run.contentRemovedAt) return null;
  const [step] = await db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, run.id), eq(stepRuns.nodeId, node.id)));
  if (!step) return null;
  if (!OPEN_STEP.includes(step.status) && step.status !== "pending" && !continuationNode(run, def)) return null;
  // A start that waits for a slot, or was just handed one, keeps the harness it queued on.
  const queued = step.status === "pending" && (step.queuedAt || step.working) ? step.harnessId : null;
  let harnessId = queued ?? step.chatSelection?.harnessId ?? run.snapshot?.harnessId;
  if (!harnessId) {
    const [agent] = await db
      .select({ harnessId: agents.harnessId })
      .from(agents)
      .where(eq(agents.id, run.agentId ?? node.agentId));
    harnessId = agent?.harnessId;
  }
  if (!harnessId) return null;
  const [harness] = await db.select({ runnerId: harnesses.runnerId }).from(harnesses).where(eq(harnesses.id, harnessId));
  return harness?.runnerId ?? null;
}

/**
 * For the conversation's person alone, before they share it: the runners that keep a copy of it, one removed from the workspace
 * since too, and the one its next message goes to (`next`). `ranOn`: the last is its step's, and each one it left was kept then
 * (`recordRunner`); those an agent's chat left before that was kept are in its Audit (`job.started`).
 */
export async function conversationRunners(
  db: Db,
  run: RunRow,
  def: WorkflowDef | null,
): Promise<{ ranOn: ConversationRunner[]; next: ConversationRunner | null }> {
  const nextId = await nextRunnerId(db, run, def);
  const left = db
    .select({ id: sql<string>`substr(${conversationReads.source}, ${RAN_ON.length + 1}::int)` })
    .from(conversationReads)
    .where(and(eq(conversationReads.conversationId, run.id), sql`starts_with(${conversationReads.source}, ${RAN_ON})`));
  const last = db
    .select({ id: stepRuns.runnerId })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, run.id), isNotNull(stepRuns.sessionId), sql`(${stepRuns.start}->>'interactive')::boolean`));
  const audited = db
    .select({ id: sql<string>`${audit.details}->>'runnerId'` })
    .from(audit)
    .where(and(eq(audit.workspaceId, run.workspaceId), eq(audit.jobId, run.id), eq(audit.action, "job.started")));
  const ran = or(inArray(runners.id, left), inArray(runners.id, last), inArray(runners.id, audited))!;
  const rows = await db
    .select({
      id: runners.id,
      name: runners.name,
      clis: runners.clis,
      protocolVersion: runners.protocolVersion,
      revokedAt: runners.revokedAt,
      ran: sql<boolean>`${ran}`,
    })
    .from(runners)
    .where(and(eq(runners.workspaceId, run.workspaceId), nextId ? or(ran, eq(runners.id, nextId)) : ran))
    .orderBy(asc(runners.name), asc(runners.id));
  // One removed runs nothing any more.
  const tell = ({ id, name, revokedAt, ...r }: (typeof rows)[number]) => ({ id, name, bare: !revokedAt && runnerKind(r) === "bare" });
  const next = rows.find((r) => r.id === nextId && !r.revokedAt);
  return { ranOn: rows.filter((r) => r.ran).map(tell), next: next ? tell(next) : null };
}
