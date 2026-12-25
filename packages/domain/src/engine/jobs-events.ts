import { and, eq, isNotNull, isNull, not, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Tx } from "../db/client.ts";
import { events, runs } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { meter } from "../telemetry/index.ts";
import { JOB } from "../triggers/model.ts";
import { isCaseRun } from "./kept-input.ts";

// Jobs as built-in primitives: a Job created, finished or failed appends an `events`
// row in the same transaction, so a `primitive` trigger on `job` can react to another agent's Job.
// Events, not Audit rows: the engine already audits a Job's life. A Job in a conversation that isn't
// shared records none: a trigger on Jobs would tell the workspace that a private conversation exists. Nor does a case run,
// which a person starts to read what its agent would do: nothing reacts to it.

const counts = meter("engine");

type JobRow = Pick<typeof runs.$inferSelect, "id" | "workspaceId" | "ownerId" | "agentId" | "triggerId" | "cause" | "status" | "rootId">;

/**
 * One Job event: its table the built-in kind, its row the Job, its values the Job's agent,
 * trigger, cause's kind and status, never its result, error or transcript. Its actor is the Job
 * itself (what made it is its cause), and it belongs to the Job's root cause, so a chain of Jobs
 * firing on Jobs is counted against that root's checkpoint.
 */
export async function recordJobEvent(tx: Tx, run: JobRow, operation: "created" | "finished" | "failed"): Promise<void> {
  // Read at the event, in the transaction that changes the Job: from the moment it is shared, never before.
  const conversation = alias(runs, "conversation");
  const [told] = await tx
    .select({ id: runs.id })
    .from(runs)
    .leftJoin(conversation, eq(conversation.id, runs.conversationId))
    .where(and(eq(runs.id, run.id), not(isCaseRun), or(isNull(runs.conversationId), isNotNull(conversation.sharedAt))));
  if (!told) {
    counts.counter("dispand.events.skipped").add(1, { "dispand.event.operation": operation });
    return;
  }
  await tx.insert(events).values({
    id: newId("evt"),
    ownerId: run.ownerId,
    workspaceId: run.workspaceId,
    tableId: JOB,
    rowId: run.id,
    operation,
    changedFieldIds: [],
    before: {},
    after: { agentId: run.agentId, triggerId: run.triggerId, causeKind: run.cause?.kind ?? null, status: run.status },
    actor: { type: "job", runId: run.id },
    rootId: run.rootId,
  });
  counts.counter("dispand.events.recorded").add(1, { "dispand.event.kind": JOB, "dispand.event.operation": operation });
}
