import type { Answer } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { deliverableVersions, events, runs, type EventActor } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { meter } from "../telemetry/index.ts";
import { INTERACTION } from "../triggers/model.ts";
import type { QuestionRow } from "./views.ts";

// Questions and Approvals as built-in primitives: asking, answering and expiring one
// appends an `events` row in the same transaction, as a primitive table's write does, and an
// Audit row when the asking run is a Job.

const counts = meter("engine");

type Asked = Pick<QuestionRow, "id" | "ownerId" | "runId" | "stepRunId" | "kind"> & {
  answer?: Answer | null;
  addresseeId?: string | null;
  route?: QuestionRow["route"];
  proposalId?: string | null;
  deliverableVersionId?: string | null;
};

const AUDITED = { created: "question.asked", answered: "question.answered", expired: "question.expired" } as const;

/** What an answer decided, as a kind: never its words. */
function decisionOf(answer: Answer): string {
  if (answer.kind === "permission") return answer.decision;
  if (answer.kind === "confirm-outputs") return answer.confirmed ? "confirmed" : "rejected";
  return answer.kind;
}

/**
 * One interaction event: its table the built-in kind, its row the item's id, its values the
 * item's kind and the asking run, agent and step, never its text, options or answer. It belongs
 * to the asking Job's root cause, whoever wrote it: a paused root's interactions wait with its
 * other events. `actor` is who made the change (the asking Job, or the person who answered).
 */
export async function recordInteraction(tx: Tx, q: Asked, operation: "created" | "answered" | "expired", actor?: EventActor): Promise<void> {
  const [asking] = await tx
    .select({ workspaceId: runs.workspaceId, agentId: runs.agentId, rootId: runs.rootId, source: runs.source })
    .from(runs)
    .where(eq(runs.id, q.runId));
  const by = actor ?? { type: "job", runId: q.runId };
  await tx.insert(events).values({
    id: newId("evt"),
    ownerId: q.ownerId,
    workspaceId: asking!.workspaceId,
    tableId: INTERACTION,
    rowId: q.id,
    operation,
    changedFieldIds: [],
    before: {},
    after: { kind: q.kind, runId: q.runId, agentId: asking?.agentId ?? null, stepRunId: q.stepRunId ?? null },
    actor: by,
    rootId: asking?.rootId ?? null,
  });
  counts.counter("dispand.events.recorded").add(1, { "dispand.event.kind": INTERACTION, "dispand.event.operation": operation });
  if (asking?.source !== "agent" || by.type === "step") return;
  // A review request: the number of the deliverable's version it is about, or was answered on.
  const [version] = q.deliverableVersionId
    ? await tx.select({ number: deliverableVersions.number }).from(deliverableVersions).where(eq(deliverableVersions.id, q.deliverableVersionId))
    : [];
  await recordAudit(tx, {
    ownerId: q.ownerId,
    actor: by,
    jobId: q.runId,
    action: AUDITED[operation],
    resource: { type: "question", id: q.id },
    details: {
      questionKind: q.kind,
      ...(operation === "answered" && q.answer ? { decision: decisionOf(q.answer), answeredBy: by.type === "user" ? "person" : "agent" } : {}),
      // The proposal it approved or declined: its id only.
      ...(operation === "answered" && q.proposalId ? { proposalId: q.proposalId } : {}),
      ...(version ? { version: version.number } : {}),
      // An escalation: whom it reached, and on which hop (ids and kinds only).
      ...(operation === "created" && q.route && q.addresseeId ? { to: q.addresseeId, hop: q.route.hop, reason: q.route.reason.toLowerCase() } : {}),
    },
  });
}

/** `recordInteraction` for each item, in order. */
export async function recordInteractions(tx: Tx, qs: Asked[], operation: "created" | "answered" | "expired"): Promise<void> {
  for (const q of qs) await recordInteraction(tx, q, operation);
}
