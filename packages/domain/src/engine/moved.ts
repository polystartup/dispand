import { and, eq, isNotNull, sql } from "drizzle-orm";
import { openAgent, personReader } from "../triggers/access.ts";
import type { Db } from "../db/client.ts";
import { agents, harnesses, messages, runners, stepRuns } from "../db/schema.ts";
import { nodesOf, type WorkflowDef } from "../workflows/model.ts";
import { OPEN_STEP } from "./step-lifecycle.ts";
import { continuationNode, type RunRow } from "./views.ts";

/** Where a conversation goes next, when that isn't where it went last. `later`: its session there is still open, and takes the next messages. */
export type Moved = { agent: string } & ({ to: "runner"; runner: string; later: boolean } | { to: "address" });

/** Whether the chat's open session takes its next message: shared, or no longer, since it began, that message starts another (`chatInput`). */
const goesOn = (run: RunRow, step: typeof stepRuns.$inferSelect) => OPEN_STEP.includes(step.status) && step.shareVersion === run.shareVersion;

/**
 * Whether the conversation goes, whole, elsewhere than its last message went: to another runner, or to
 * another model address. Read from the harness it goes on with as it is now, never stored with the
 * conversation, so it goes once a message went there. Null when nothing moved, when its person picked
 * another harness themselves, or when the chat is over.
 */
export async function movedOf(db: Db, run: RunRow, def: WorkflowDef | null): Promise<Moved | null> {
  if (run.contentRemovedAt) return null;
  const [step] = await db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, run.id), isNotNull(stepRuns.sessionId), sql`(${stepRuns.start}->>'interactive')::boolean`))
    .limit(1);
  if (!step?.harness) return null;
  const was = step.harness;
  if (!OPEN_STEP.includes(step.status) && !continuationNode(run, def)) return null;
  const open = goesOn(run, step);
  const picked = step.chatSelection?.pending ? step.chatSelection : undefined;
  if (picked && picked.harnessId !== was.id) return null;
  const agentId = run.agentId ?? (def && nodesOf(def).find((n) => n.id === step.nodeId)?.agentId);
  const [agent] = agentId
    ? await db
        .select({ name: agents.name, harnessId: agents.harnessId })
        .from(agents)
        .where(and(eq(agents.id, agentId), openAgent(personReader(db, run))))
    : [];
  if (!agent) return null;
  // A session that goes on keeps its harness. Its next one takes it as `sessionHarness` does: a workflow's chat, its agent's of the moment.
  const nextId = open ? was.id : (step.chatSelection?.harnessId ?? run.snapshot?.harnessId ?? agent.harnessId);
  const [next] = await db
    .select({ type: harnesses.type, kind: harnesses.kind, runnerId: harnesses.runnerId, addressChangedAt: harnesses.addressChangedAt, runner: runners.name })
    .from(harnesses)
    .leftJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(eq(harnesses.id, nextId));
  if (!next) return null;
  if (next.type === "cloud") {
    // Its address is read at each model call. What its person sent last went where it was then; before they wrote, the agent's own words did.
    const [last] = await db
      .select({
        at: sql<Date | null>`coalesce(max(${messages.createdAt}) filter (where ${messages.role} = 'user' and ${messages.ownerId} is not null), max(${messages.createdAt}))`.mapWith(
          messages.createdAt,
        ),
      })
      .from(messages)
      .where(eq(messages.stepRunId, step.id));
    if (!last?.at) return null;
    return nextId !== was.id || (next.addressChangedAt && next.addressChangedAt > last.at) ? { agent: agent.name, to: "address" } : null;
  }
  // A CLI session goes on where it runs until it ends, or its person changes its settings (`movedRunner`).
  const later = open && !picked;
  // One on its person's own subscription never follows by itself (`movedRunner`).
  if (later && step.placement?.kind === "personal") return null;
  if (next.runner !== null && next.runnerId !== step.runnerId) return { agent: agent.name, to: "runner", runner: next.runner, later };
  return !later && next.kind !== was.kind ? { agent: agent.name, to: "address" } : null;
}
