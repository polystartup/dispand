import { everyone, isRestricted, ownersAlone, ownersAloneAt } from "../access/kinds.ts";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, triggers } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { recordAudit } from "../audit/record.ts";
import { recordedName } from "../triggers/access.ts";
import { errorKind } from "../log.ts";
import { emitLog, inSpan, tracer } from "../telemetry/index.ts";

const traces = tracer("agents");
const isChat = sql`${triggers.config}->>'placement' = 'chat'`;

/** The chat a person opens on an agent: its oldest chat trigger that is on and anyone's to open, or on a restricted agent, their own. It may have others. */
export function firstChatTrigger(db: Db | Tx, agentId: string | typeof agents.id, privateTo?: string) {
  const open = privateTo === undefined ? everyone("trigger") : and(ownersAloneAt(triggers.access), eq(triggers.ownerId, privateTo));
  return db
    .select({ id: triggers.id })
    .from(triggers)
    .where(and(eq(triggers.agentId, agentId), eq(triggers.kind, "manual"), eq(triggers.enabled, true), open, isChat))
    .orderBy(asc(triggers.createdAt), asc(triggers.id))
    .limit(1);
}

/**
 * The chat a person opens on an agent (`firstChatTrigger`), or a new one named "Chat" when it has
 * none, so anyone who may start the agent's Jobs may talk to it. Under the agent's lock, so two opens make one.
 * The caller checked the agent is one the person sees; null once it was deleted since.
 */
export function ensureChat(db: Db, agentId: string, ownerId: string): Promise<string | null> {
  return inSpan(traces, "agent.chat", { "dispand.agent.id": agentId }, errorKind, (span) =>
    db.transaction(async (tx) => {
      const [agent] = await tx.select({ workspaceId: agents.workspaceId, access: agents.access }).from(agents).where(eq(agents.id, agentId)).for("update");
      if (!agent) return null;
      // On a Private or Custom agent, each person's chat is theirs alone: a conversation's trigger is never Custom.
      const access = isRestricted(agent) ? "private" : "workspace";
      const [found] = await firstChatTrigger(tx, agentId, ownersAlone({ access }) ? ownerId : undefined);
      span.setAttributes({ "dispand.result": found ? "existing" : "created" });
      if (found) return found.id;
      const id = newId("trigger");
      await tx
        .insert(triggers)
        .values({ id, ownerId, agentId, access, kind: "manual", name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } });
      await recordAudit(tx, {
        workspaceId: agent.workspaceId,
        ownerId,
        actor: { type: "user", userId: ownerId },
        action: "trigger.created",
        resource: { type: "trigger", id },
        details: { agentId, triggerName: recordedName({ name: "Chat", access }), triggerKind: "manual" },
      });
      emitLog("agents", "info", "agent.chatCreated", { "dispand.agent.id": agentId, "dispand.trigger.id": id });
      return id;
    }),
  );
}
