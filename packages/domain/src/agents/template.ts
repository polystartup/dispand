import { accessible } from "../access/check.ts";
import { ORPCError } from "@orpc/server";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { calledBy } from "../audit/record.ts";
import { refuseChange, triggerTables } from "../data/managers-only.ts";
import type { Db } from "../db/client.ts";
import { agents, pluginConflicts, triggers } from "../db/schema.ts";
import { lockTriggers } from "../engine/step-rows.ts";
import { forgetConflicts } from "../plugins/conflicts.ts";
import { errorKind } from "../log.ts";
import { message } from "../messages/index.ts";
import { canonicalHash } from "../platform/canonical.ts";
import type { Admitted, InitialContext } from "../rpc/context.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { openTrigger, triggerReader } from "../triggers/access.ts";
import { recordAgentUpdated } from "./audit.ts";

// An agent made from a plugin's template follows it: the plugin writes its instructions and the skills it brings, its owner adds
// additional instructions, which its sessions get after the plugin's. Unlinking makes the two one text of the owner's.

const traces = tracer("agents");
const unlinks = meter("agents").counter("dispand.agent.unlinks", { description: "Agents unlinked from the plugin whose template they followed" });

/** What a session is told: the agent's instructions, then its additional instructions under their own heading. */
export function withAdditional(systemPrompt: string, extraInstructions: string): string {
  return extraInstructions ? `${systemPrompt}\n\n## Additional instructions\n\n${extraInstructions}` : systemPrompt;
}

/**
 * What unlinking writes on an agent's row, the only way an agent leaves its template (`unlinkAgent`, a plugin's removal or an update
 * dropping its template, kept): its instructions become the plugin's, then the additional ones, and its revision rises.
 */
export const UNLINKED = {
  pluginId: null,
  pluginComponent: null,
  systemPrompt: sql`case when ${agents.extraInstructions} = '' then ${agents.systemPrompt} else ${agents.systemPrompt} || E'\n\n' || ${agents.extraInstructions} end`,
  extraInstructions: "",
  revision: sql`${agents.revision} + 1`,
};

type Caller = Parameters<typeof calledBy>[0] & Pick<Admitted, "access" | "actorId"> & Pick<InitialContext, "approvedOver"> & { db: Db };

/** What unlinking an agent takes from its plugin: its plugin's triggers and the decisions waiting on them, as one print an approval binds. */
export const unlinkPrint = (triggerIds: string[], conflictIds: string[]) =>
  canonicalHash({
    triggers: [...triggerIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    conflicts: [...conflictIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  });

/**
 * Unlinks agent `id`, which the caller may edit, from the plugin whose template it follows: it keeps everything it has, its instructions
 * become one text it may edit, and the plugin's updates no longer reach it. Its revision rises, as at every write of its configuration.
 */
export function unlinkAgent(context: Caller, id: string): Promise<void> {
  return inSpan(traces, "agent.unlink", { "dispand.agent.id": id }, errorKind, async () => {
    await context.db.transaction(async (tx) => {
      const [held] = await tx
        .select({ pluginId: agents.pluginId })
        .from(agents)
        .where(and(eq(agents.id, id), eq(agents.workspaceId, context.access.workspaceId), accessible("agent", { ...triggerReader(context), db: tx }, "edit")))
        .for("no key update");
      if (!held) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      if (held.pluginId === null) throw new ORPCError("BAD_REQUEST", message("agent.template.notLinked"));
      // Its plugin's triggers the caller opens go with it, as at a removal that keeps it: an update no longer finds their agent in
      // the plugin. None names a table they may not open. Someone else's private one, which no update reaches, is left as it is,
      // and the caller is told nothing of it.
      const linked = and(eq(triggers.agentId, id), isNotNull(triggers.pluginId));
      await lockTriggers(tx, linked);
      const opened = await tx
        .select({ id: triggers.id, config: triggers.config, doneWhen: triggers.doneWhen })
        .from(triggers)
        .where(and(linked, openTrigger({ ...triggerReader(context), db: tx })));
      const own = inArray(
        triggers.id,
        opened.map((t) => t.id),
      );
      await refuseChange(tx, context, { agentIds: [id], tableIds: opened.flatMap((t) => triggerTables(t.config, t.doneWhen)) });
      // Proposed by a Job: the triggers it detaches and the decisions that go with them are those the approver read (`unlinkedNow`); one
      // an earlier item made, which the card couldn't show, detaches nothing.
      if (context.job) {
        const waiting = opened.length
          ? await tx
              .select({ id: pluginConflicts.id })
              .from(pluginConflicts)
              .where(
                inArray(
                  pluginConflicts.elementId,
                  opened.map((t) => t.id),
                ),
              )
          : [];
        const print = unlinkPrint(
          opened.map((t) => t.id),
          waiting.map((c) => c.id),
        );
        if ((context.approvedOver?.digest ?? unlinkPrint([], [])) !== print) throw new ORPCError("CONFLICT", message("agent.template.unlinkChanged"));
      }
      await tx.update(agents).set(UNLINKED).where(eq(agents.id, id));
      await tx.update(triggers).set({ pluginId: null, pluginComponent: null, upstream: null, overridden: [] }).where(own);
      await forgetConflicts(
        tx,
        opened.map((t) => t.id),
      );
      await recordAgentUpdated(tx, calledBy(context), id, { instructions: "changed", reason: "unlinked" });
    });
    unlinks.add(1);
  });
}
