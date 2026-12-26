import { and, eq, isNotNull } from "drizzle-orm";
import type { LimitNote } from "../agents/limits.ts";
import type { Db, Tx } from "../db/client.ts";
import { messages, stepRuns } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { personOf } from "./step-rows.ts";
import { messageView, type RowEvent } from "./views.ts";

/**
 * Says in a Job's steps that a call of the tool named `name` ran within its action's limits, or was refused by one; returns
 * what to publish. `stepId`: the step whose session called; a Job's one step, when not given.
 */
export async function addLimitNote(db: Db | Tx, runId: string, name: string, note: LimitNote, stepId?: string): Promise<RowEvent> {
  const [step] = stepId
    ? [{ id: stepId }]
    : await db
        .select({ id: stepRuns.id })
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))
        .limit(1);
  const [made] = await db
    .insert(messages)
    .values({ id: newId("msg"), ownerId: await personOf(db, runId), runId, stepRunId: step?.id ?? null, role: "tool", text: name, result: note })
    .returning();
  return { type: "message", message: messageView(made!) };
}
