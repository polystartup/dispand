import { and, asc, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, triggers } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { recordAudit } from "../audit/record.ts";
import { errorKind } from "../log.ts";
import { emitLog, inSpan, tracer } from "../telemetry/index.ts";

const traces = tracer("agents");
const isChat = sql`${triggers.config}->>'placement' = 'chat'`;

/** The chat a person opens on an agent: its oldest chat trigger that is on. It may have others. */
export const firstChatTrigger = (db: Db | Tx, agentId: string | typeof agents.id) =>
  db
    .select({ id: triggers.id })
    .from(triggers)
    .where(and(eq(triggers.agentId, agentId), eq(triggers.kind, "manual"), eq(triggers.enabled, true), isChat))
    .orderBy(asc(triggers.createdAt), asc(triggers.id))
    .limit(1);

/** The instructions of that chat; none when there is no chat yet, as the one then made has none (`ensureChat`). */
export async function chatInstructions(db: Db | Tx, agentId: string): Promise<string> {
  const [chat] = await db
    .select({ instructions: triggers.instructions })
    .from(triggers)
    .where(eq(triggers.id, firstChatTrigger(db, agentId)));
  return chat?.instructions ?? "";
}

/**
 * The chat a person opens on an agent (`firstChatTrigger`), or a new one named "Chat" when it has
 * none, so anyone who may start the agent's Jobs may talk to it. Under the agent's lock, so two opens make one.
 * The caller checked the agent is one the person sees; null once it was deleted since.
 */
export function ensureChat(db: Db, agentId: string, ownerId: string): Promise<string | null> {
  return inSpan(traces, "agent.chat", { "dispand.agent.id": agentId }, errorKind, (span) =>
    db.transaction(async (tx) => {
      const [agent] = await tx.select({ workspaceId: agents.workspaceId, builtIn: agents.builtIn }).from(agents).where(eq(agents.id, agentId)).for("update");
      if (!agent) return null;
      const [found] = await firstChatTrigger(tx, agentId);
      span.setAttributes({ "dispand.result": found ? "existing" : "created" });
      if (found) return found.id;
      const id = newId("trigger");
      await tx.insert(triggers).values({ id, ownerId, agentId, kind: "manual", name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } });
      await recordAudit(tx, {
        workspaceId: agent.workspaceId,
        ownerId,
        actor: { type: "user", userId: ownerId },
        action: "trigger.created",
        // A person's Stem is theirs alone and managers read the Audit: only the kind, as `recordTrigger` writes it.
        resource: { type: "trigger", id: agent.builtIn ? null : id },
        details: { ...(agent.builtIn ? {} : { agentId, triggerName: "Chat" }), triggerKind: "manual" },
      });
      emitLog("agents", "info", "agent.chatCreated", { "dispand.agent.id": agentId, "dispand.trigger.id": id });
      return id;
    }),
  );
}
