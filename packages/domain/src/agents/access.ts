import { restricted } from "../access/kinds.ts";
import { ORPCError } from "@orpc/server";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import { calledBy } from "../audit/record.ts";
import { refuseChange } from "../data/managers-only.ts";
import type { Db, Tx } from "../db/client.ts";
import { agentConsults, agents, questions, runs, triggers } from "../db/schema.ts";
import { lockConsults } from "../engine/consults.ts";
import type { Engine } from "../engine/engine.ts";
import { errorKind } from "../log.ts";
import { forgetPast, listMemory } from "../memory/store.ts";
import { message } from "../messages/index.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { openAgent, triggerReader } from "../triggers/access.ts";
import { recordAgentUpdated } from "./audit.ts";

// Who an agent is open to (`openAgent` reads it): private only as it is made, then opened by its owner alone, and never private again. A private
// agent has private triggers only, is in no workflow, no plugin and no list of an agent someone else can open; and one opened leaves on it
// nothing of its private period that a reader would filter.

const traces = tracer("agents");
const changes = meter("agents").counter("dispand.agent.access", { description: "Agents their owner opened to the workspace" });

type Caller = Parameters<typeof calledBy>[0] & { db: Db; engine: Pick<Engine, "endConsults" | "settled" | "questionChanged"> };

/** The consults that wait of an agent which leave with its list of private agents, as it is opened. */
const dropped = (db: Db | Tx, agentId: string) =>
  and(
    eq(questions.kind, "consult"),
    eq(questions.status, "pending"),
    inArray(questions.runId, db.select({ id: runs.id }).from(runs).where(eq(runs.agentId, agentId))),
    inArray(sql`${questions.payload}->>'agentId'`, listsPrivate(db, agentId)),
    sql`exists (select 1 from ${agents} where ${agents.id} = ${agentId} and ${agents.consultMode} = 'whitelist')`,
  );
/** The private agents an agent lists to consult. */
const listsPrivate = (db: Db | Tx, agentId: string) =>
  db
    .select({ id: agentConsults.consultedId })
    .from(agentConsults)
    .innerJoin(agents, eq(agents.id, agentConsults.consultedId))
    .where(and(eq(agentConsults.agentId, agentId), restricted("agent")));

/**
 * What opening the agent shows and drops: whether it has memory, how many of its consults that wait end, and whether `readerId`, who opens it, has
 * private triggers on it, which run whatever others then make of it, with their accounts (a chat aside: whoever writes there uses their own).
 * Information, never a condition.
 */
export async function openingOf(
  db: Db | Tx,
  workspaceId: string,
  agentId: string,
  readerId: string,
): Promise<{ memory: boolean; waiting: number; triggers: boolean }> {
  const kept = await listMemory(db, workspaceId, { scope: "agent", agentId });
  const [waiting] = await db.select({ n: count() }).from(questions).where(dropped(db, agentId));
  const [own] = await db
    .select({ id: triggers.id })
    .from(triggers)
    .where(
      and(
        eq(triggers.agentId, agentId),
        eq(triggers.ownerId, readerId),
        eq(triggers.access, "private"),
        sql`${triggers.config}->>'placement' is distinct from 'chat'`,
      ),
    )
    .limit(1);
  return { memory: kept.length > 0, waiting: waiting!.n, triggers: !!own };
}

/** Opens the caller's private agent to the workspace, under its row's lock, which every Job made of it takes too. Nothing closes one again. */
export function openToWorkspace(context: Caller, id: string): Promise<void> {
  const { workspaceId } = context.access;
  return inSpan(traces, "agent.access", { "dispand.agent.id": id }, errorKind, async (span) => {
    const { out, changed } = await context.db.transaction(async (tx) => {
      await lockConsults(tx, workspaceId);
      const [agent] = await tx
        .select({ access: agents.access })
        .from(agents)
        .where(and(eq(agents.id, id), eq(agents.workspaceId, workspaceId), openAgent({ ...triggerReader(context), db: tx })))
        .for("no key update");
      if (!agent) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      await refuseChange(tx, context, { agentIds: [id] });
      if (agent.access === "workspace") return { out: [], changed: false };
      // Its list names no agent the workspace can't open.
      await tx.delete(agentConsults).where(and(eq(agentConsults.agentId, id), inArray(agentConsults.consultedId, listsPrivate(tx, id))));
      await forgetPast(tx, workspaceId, { scope: "agent", agentId: id });
      await tx.update(agents).set({ access: "workspace" }).where(eq(agents.id, id));
      await recordAgentUpdated(tx, calledBy(context), id, { status: "workspace" });
      // Read with the list just cut: what it no longer lets go on ends now.
      return { out: await context.engine.endConsults(tx, workspaceId, [id]), changed: true };
    });
    context.engine.settled(out);
    if (!changed) return;
    // Whose its items are changed with it: every open Inbox reads its own again.
    context.engine.questionChanged(workspaceId);
    span.setAttribute("dispand.agent.access", "workspace");
    changes.add(1, { "dispand.agent.access": "workspace" });
  });
}
