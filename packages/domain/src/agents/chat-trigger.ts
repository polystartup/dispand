import { and, asc, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, triggers } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { holdAgent } from "./hold.ts";
import { recordAudit } from "../audit/record.ts";
import { recordedName } from "../triggers/access.ts";
import { errorKind } from "../log.ts";
import { emitLog, inSpan, tracer } from "../telemetry/index.ts";

const traces = tracer("agents");
const isChat = sql`${triggers.config}->>'placement' = 'chat'`;

/** The chat a person opens on an agent: its oldest chat trigger that is on and anyone's to open, or on a private agent, its owner's. It may have others. */
export function firstChatTrigger(db: Db | Tx, agentId: string | typeof agents.id, privateTo?: string) {
  const open = privateTo === undefined ? eq(triggers.access, "workspace") : and(eq(triggers.access, "private"), eq(triggers.ownerId, privateTo));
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
 * Null when the workspace has no such agent the person may open.
 */
export function ensureChat(db: Db, workspaceId: string, agentId: string, ownerId: string): Promise<string | null> {
  return inSpan(traces, "agent.chat", { "dispand.agent.id": agentId }, errorKind, (span) =>
    db.transaction(async (tx) => {
      if (!(await holdAgent(tx, { ownerId }, { id: agentId, workspaceId, lock: "update" }))) return null;
      const [agent] = await tx.select({ access: agents.access }).from(agents).where(eq(agents.id, agentId));
      const { access } = agent!;
      const [found] = await firstChatTrigger(tx, agentId, access === "workspace" ? undefined : ownerId);
      span.setAttributes({ "dispand.result": found ? "existing" : "created" });
      if (found) return found.id;
      const id = newId("trigger");
      await tx
        .insert(triggers)
        .values({ id, ownerId, agentId, access, kind: "manual", name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } });
      await recordAudit(tx, {
        workspaceId,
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
