import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import { calledBy, recordAudit } from "../audit/record.ts";
import { refuseNaming } from "../data/managers-only.ts";
import type { Db } from "../db/client.ts";
import {
  type AgentAccess,
  agentConsults,
  agentEscalations,
  agentNativePlugins,
  agents,
  agentSkills,
  agentTables,
  plugins,
  skillPackages,
  tables,
} from "../db/schema.ts";
import { lockConsults } from "../engine/consults.ts";
import { lockTables } from "../engine/step-rows.ts";
import { newId } from "../ids.ts";
import { errorKind } from "../log.ts";
import { copyMemory } from "../memory/store.ts";
import { message } from "../messages/index.ts";
import type { Admitted } from "../rpc/context.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { openAgent, triggerReader } from "../triggers/access.ts";
import { managing } from "../triggers/procedures.ts";
import { recordAgentUpdated, ruleChange } from "./audit.ts";
import { copyTools } from "./tool-ask.ts";

const traces = tracer("agents");
const copies = meter("agents").counter("dispand.agent.copies", { description: "Agents made from another's configuration" });

type Caller = Parameters<typeof calledBy>[0] & Pick<Admitted, "access" | "actorId"> & { db: Db };

/**
 * Makes a new agent of the caller's from the configuration of agent `id`, which stays as it is: its instructions, skills, tools, harness, model,
 * rights and permissions as they are, and what of its memory the caller may read. It has none of its triggers, Jobs or limits, is in no plugin, and
 * no yes to anyone's private account comes with it: each asks its own person, as for any new agent. All is decided and made in one transaction,
 * with the original held as every save of it holds it.
 */
export function copyAgent(context: Caller, { id: originalId, name, access }: { id: string; name: string; access: AgentAccess }): Promise<{ id: string }> {
  const { actorId: ownerId } = context;
  const { workspaceId } = context.access;
  return inSpan(traces, "agent.copy", { "dispand.agent.id": originalId }, errorKind, async () => {
    const id = newId("agent");
    await context.db.transaction(async (tx) => {
      const natives = tx.select({ id: agentNativePlugins.pluginId }).from(agentNativePlugins).where(eq(agentNativePlugins.agentId, originalId));
      // The plugins, then the consult lock, then the agent, as a plugin's removal and update take them. A manager alone grants a native one: from
      // anyone else, none comes along.
      const held = managing(context)
        ? await tx.select({ id: plugins.id }).from(plugins).where(inArray(plugins.id, natives)).orderBy(asc(plugins.id)).for("key share")
        : [];
      await lockConsults(tx, workspaceId);
      const [original] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, originalId), eq(agents.workspaceId, workspaceId), openAgent({ ...triggerReader(context), db: tx })))
        .for("no key update");
      if (!original) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      // As one made naming them (`agents.create`): a table only managers open is a manager's to give.
      const named = await tx.select({ id: agentTables.tableId }).from(agentTables).where(eq(agentTables.agentId, originalId));
      await refuseNaming(
        tx,
        context,
        named.map((t) => t.id),
        "data.table.managersOnlyAgent",
      );
      if (original.builtIn) throw new ORPCError("FORBIDDEN", message("agent.guard.copy"));
      const { harnessId, description, model, effort, modelRule, bundles, allTables, selfLearning } = original;
      // In no plugin, it has the instructions an unlinked agent keeps (`UNLINKED`).
      const systemPrompt = original.extraInstructions ? `${original.systemPrompt}\n\n${original.extraInstructions}` : original.systemPrompt;
      const { consultMode, escalateMode, preferAgents, cliRules, revision } = original;
      await tx.insert(agents).values({
        ...{ id, workspaceId, ownerId, access, name },
        ...{ harnessId, systemPrompt, description, model, effort, modelRule, bundles, allTables, selfLearning },
        // Its revision too: strict permissions bind each Run to it, so one that asks again on the original does here (`copyTools`).
        ...{ consultMode, escalateMode, preferAgents, cliRules, revision },
      });

      // Each row it names, held: one that goes meanwhile is copied before, or not at all.
      const listed = tx.select({ id: agentTables.tableId }).from(agentTables).where(eq(agentTables.agentId, originalId));
      const scope = await lockTables(tx, inArray(tables.id, listed), "key share");
      if (scope.length) await tx.insert(agentTables).values(scope.map((t) => ({ agentId: id, tableId: t.id })));
      const consulted = await tx.select({ consultedId: agentConsults.consultedId }).from(agentConsults).where(eq(agentConsults.agentId, originalId));
      if (consulted.length) await tx.insert(agentConsults).values(consulted.map((c) => ({ ...c, agentId: id })));
      const people = await tx.select({ userId: agentEscalations.userId }).from(agentEscalations).where(eq(agentEscalations.agentId, originalId));
      if (people.length) await tx.insert(agentEscalations).values(people.map((p) => ({ ...p, agentId: id })));
      const packages = await tx
        .select({ id: skillPackages.id })
        .from(skillPackages)
        .where(inArray(skillPackages.id, tx.select({ id: agentSkills.packageId }).from(agentSkills).where(eq(agentSkills.agentId, originalId))))
        .orderBy(asc(skillPackages.id))
        .for("key share");
      if (packages.length) await tx.insert(agentSkills).values(packages.map((p) => ({ agentId: id, packageId: p.id })));
      await copyTools(tx, originalId, id);
      // Those it still has, now that it is held.
      const kept = new Set(held.length ? (await natives).map((p) => p.id) : []);
      const granted = held.filter((p) => kept.has(p.id));
      if (granted.length) {
        await tx.insert(agentNativePlugins).values(granted.map((p) => ({ agentId: id, pluginId: p.id })));
        const details = { agentId: id, items: granted.length, access: "changed" as const };
        await recordAudit(tx, { ...calledBy(context), action: "plugin.nativeGranted", resource: { type: "agent", id }, details });
      }
      await copyMemory(tx, workspaceId, ownerId, originalId, id);
      // As for one made with a rule (`agents.create`): who chose it.
      if (modelRule) await recordAgentUpdated(tx, calledBy(context), id, ruleChange(modelRule));
    });
    copies.add(1);
    return { id };
  });
}
