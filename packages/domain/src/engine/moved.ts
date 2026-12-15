import { and, eq, isNotNull, max, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agents, harnesses, messages, runners, stepRuns } from "../db/schema.ts";
import { nodesOf, type WorkflowDef } from "../workflows/model.ts";
import { isCloud } from "./harness.ts";
import { OPEN_STEP } from "./step-lifecycle.ts";
import { continuationNode, type RunRow } from "./views.ts";

/** Where a conversation goes next, when that isn't where it went last. `later`: its session there is still open, and takes the next messages. */
export type Moved = { agent: string } & ({ to: "runner"; runner: string; later: boolean } | { to: "address" });

/**
 * Whether the chat's harness now sends the whole conversation elsewhere than its last message went:
 * to another runner, or to another model address. Read from the harness as it is now, never stored
 * with the conversation, so it goes once a message went there. Null when nothing moved, when its
 * person picked another harness themselves, or when the chat is over.
 */
export async function movedOf(db: Db, run: RunRow, def: WorkflowDef | null): Promise<Moved | null> {
  if (run.contentRemovedAt) return null;
  const [chat] = await db
    .select({ step: stepRuns, kind: harnesses.kind, runnerId: harnesses.runnerId, addressChangedAt: harnesses.addressChangedAt, runner: runners.name })
    .from(stepRuns)
    .innerJoin(harnesses, eq(harnesses.id, sql`${stepRuns.harness}->>'id'`))
    .leftJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(and(eq(stepRuns.runId, run.id), isNotNull(stepRuns.sessionId), sql`(${stepRuns.start}->>'interactive')::boolean`))
    .limit(1);
  if (!chat?.step.harness) return null;
  const { step } = chat;
  const harness = chat.step.harness;
  const open = OPEN_STEP.includes(step.status);
  if (!open && !continuationNode(run, def)) return null;
  const picked = step.chatSelection?.pending ? step.chatSelection : undefined;
  if (picked && picked.harnessId !== harness.id) return null;
  const [last] = await db
    .select({ at: max(messages.createdAt) })
    .from(messages)
    .where(and(eq(messages.stepRunId, step.id), eq(messages.role, "user"), isNotNull(messages.ownerId)));
  if (!last?.at) return null;
  const agentId = run.agentId ?? (def && nodesOf(def).find((n) => n.id === step.nodeId)?.agentId);
  const [agent] = agentId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)) : [];
  if (!agent) return null;
  // A cloud harness's address is read at each model call: the next message goes to the new one.
  if (isCloud(harness)) return chat.addressChangedAt && chat.addressChangedAt > last.at ? { agent: agent.name, to: "address" } : null;
  // A CLI session goes on where it runs until it ends, or its person changes its settings (`movedRunner`).
  const later = open && !picked;
  if (chat.runner !== null && chat.runnerId !== step.runnerId) return { agent: agent.name, to: "runner", runner: chat.runner, later };
  return !later && chat.kind !== harness.kind ? { agent: agent.name, to: "address" } : null;
}
