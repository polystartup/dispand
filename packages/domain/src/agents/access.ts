import { ORPCError } from "@orpc/server";
import { and, count, eq, inArray, ne, or, sql } from "drizzle-orm";
import { calledBy } from "../audit/record.ts";
import { refuseChange } from "../data/managers-only.ts";
import type { Db, Tx } from "../db/client.ts";
import { type AgentAccess, agentConsults, agents, plugins, questions, runs, triggers } from "../db/schema.ts";
import { lockConsults } from "../engine/consults.ts";
import type { Engine } from "../engine/engine.ts";
import { lockTriggers } from "../engine/step-rows.ts";
import { errorKind } from "../log.ts";
import { forgetPast, listMemory } from "../memory/store.ts";
import { message } from "../messages/index.ts";
import { forgetConflicts, forgetCreated, keepAgent } from "../plugins/conflicts.ts";
import { addressToOwner } from "../spending/items.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { openAgent, triggerReader } from "../triggers/access.ts";
import { recordTrigger } from "../triggers/procedures.ts";
import { agentInUse } from "../workflows/procedures.ts";
import { recordAgentUpdated } from "./audit.ts";
import { holdAgent } from "./hold.ts";

// Who an agent is open to, changed by its owner alone (`openAgent` reads it). A private agent has private triggers only, is in no workflow, no
// plugin and no list of an agent someone else can open; and one opened leaves on it nothing of its private period that a reader would filter.

const traces = tracer("agents");
const changes = meter("agents").counter("dispand.agent.access", { description: "Agents their owner made private or opened to the workspace, by which" });

type Caller = Parameters<typeof calledBy>[0] & { db: Db; engine: Pick<Engine, "endClosed" | "endConsults" | "settled" | "questionChanged" | "narrowSessions"> };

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
    .where(and(eq(agentConsults.agentId, agentId), ne(agents.access, "workspace")));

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

/** Makes the caller's agent private, or opens it to the workspace, under its row's lock, which every Job made of it takes too. */
export function setAccess(context: Caller, id: string, access: AgentAccess): Promise<void> {
  const { workspaceId } = context.access;
  return inSpan(traces, "agent.access", { "dispand.agent.id": id }, errorKind, async (span) => {
    const { out, changed } = await context.db.transaction(async (tx) => {
      const seen = and(eq(agents.id, id), eq(agents.workspaceId, workspaceId), openAgent({ ...triggerReader(context), db: tx }));
      // Its plugin before the agent, as the plugin's removal and update take them.
      const [found] = await tx.select({ pluginId: agents.pluginId }).from(agents).where(seen);
      if (found?.pluginId) await tx.select({ id: plugins.id }).from(plugins).where(eq(plugins.id, found.pluginId)).for("update");
      await lockConsults(tx, workspaceId);
      const held = await holdAgent(tx, triggerReader(context), { id, workspaceId, lock: "no key update" });
      const [agent] = held ? await tx.select().from(agents).where(eq(agents.id, id)) : [];
      if (!agent) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      await refuseChange(tx, context, { agentIds: [id] });
      if (agent.access === access) return { out: [], changed: false };
      if (agent.builtIn) throw new ORPCError("FORBIDDEN", message("agent.guard.private"));
      if (agent.ownerId !== context.actorId) throw new ORPCError("FORBIDDEN", message("agent.ownAccess"));
      if (access === "private") await close(tx, context, agent);
      else {
        // Its list names no agent the workspace can't open.
        await tx.delete(agentConsults).where(and(eq(agentConsults.agentId, id), inArray(agentConsults.consultedId, listsPrivate(tx, id))));
        await forgetPast(tx, workspaceId, { scope: "agent", agentId: id });
      }
      await tx.update(agents).set({ access }).where(eq(agents.id, id));
      await recordAgentUpdated(tx, calledBy(context), id, { status: access });
      // Read with the access just written: what it no longer lets go on ends now.
      const out = access === "private" ? await context.engine.endClosed(tx, id) : [];
      out.push(...(await context.engine.endConsults(tx, workspaceId, [id])));
      if (access === "private") await addressToOwner(tx, id);
      return { out, changed: true };
    });
    context.engine.settled(out);
    if (!changed) return;
    // Whose its items are changed with it: every open Inbox reads its own again.
    context.engine.questionChanged(workspaceId);
    // The runner sessions it is no longer open to lose its tools now; what else they would use of it is refused at its use (`closedToRun`).
    if (access === "private") await context.engine.narrowSessions(id, context.db);
    span.setAttribute("dispand.agent.access", access);
    changes.add(1, { "dispand.agent.access": access });
  });
}

/**
 * What stands on an agent as it becomes private. Its triggers become private, each its own owner's: someone else's stops, as they can't open
 * the agent (`standing`), and stays. It leaves its plugin, whose updates no longer reach it, and the lists of the agents others can open.
 */
async function close(tx: Tx, context: Caller, agent: typeof agents.$inferSelect): Promise<void> {
  const { workspaceId } = context.access;
  if (await agentInUse(tx, workspaceId, agent.id)) throw new ORPCError("CONFLICT", message("agent.workflowUses"));
  const held = (await lockTriggers(tx, eq(triggers.agentId, agent.id), "no key update")).map((t) => t.id);
  const moved = await tx
    .update(triggers)
    .set({ access: "private" })
    .where(and(inArray(triggers.id, held), ne(triggers.access, "private")))
    .returning();
  for (const t of moved) await recordTrigger(tx, context, "trigger.updated", t, { access: t.access });
  await forgetConflicts(tx, [agent.id, ...held]);
  // A rule of today's plugin agents, and undone here alone: one made from a plugin's template may stay linked to it while private.
  if (agent.pluginId) {
    await keepAgent(tx, agent.id);
    await forgetCreated(tx, agent.pluginId, [agent.id, ...held]);
  }
  const others = tx
    .select({ id: agents.id })
    .from(agents)
    .where(or(eq(agents.access, "workspace"), sql`${agents.ownerId} is distinct from ${agent.ownerId}`));
  const lost = await tx
    .delete(agentConsults)
    .where(and(eq(agentConsults.consultedId, agent.id), inArray(agentConsults.agentId, others)))
    .returning({ id: agentConsults.agentId });
  for (const { id } of lost) await recordAgentUpdated(tx, calledBy(context), id, { access: "changed" });
}
