import { openToAll, ownersAlone } from "../access/kinds.ts";
import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { calledBy, recordAudit } from "../audit/record.ts";
import { refuseNaming } from "../data/managers-only.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  type AgentAccess,
  agentConsults,
  agentEscalations,
  agentNativePlugins,
  agents,
  agentSkills,
  agentTables,
  agentTools,
  plugins,
  skillPackages,
  tables,
  tools as toolsTable,
} from "../db/schema.ts";
import { openAccount } from "../tools/access.ts";
import { lockConsults } from "../engine/consults.ts";
import { lockTables } from "../engine/step-rows.ts";
import { newId } from "../ids.ts";
import { errorKind } from "../log.ts";
import { message } from "../messages/index.ts";
import type { Admitted, InitialContext } from "../rpc/context.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { openAgent, triggerReader } from "../triggers/access.ts";
import { managing } from "../triggers/procedures.ts";
import { recordAgentUpdated, ruleChange } from "./audit.ts";
import { canonicalHash } from "../platform/canonical.ts";
import { requireHarness, requireRuleHarnesses } from "./harness-check.ts";
import { requiredToolIds } from "./skills-and-tools.ts";
import { copyTools, toolTargets } from "./tool-ask.ts";

/** What a copy is given that its revision doesn't bind, as one hash: its tools (`toolsPrint`) and the tables it names. */
export const copyPrint = (tools: string, allTables: boolean, tableIds: string[], required: string[], targets: [string, string][]) =>
  canonicalHash({ tools, tables: allTables ? "all" : [...tableIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), required, targets });

/** The tools these skill packages require, by id, sorted: what a copy given them gets too. Read in a statement that locks nothing (`requiredToolIds`). */
export async function requiredBy(db: Db | Tx, packageIds: string[]): Promise<string[]> {
  if (!packageIds.length) return [];
  const rows = await db.select({ ids: requiredToolIds }).from(skillPackages).where(inArray(skillPackages.id, packageIds));
  return [...new Set(rows.flatMap((r) => r.ids))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const traces = tracer("agents");
const copies = meter("agents").counter("dispand.agent.copies", { description: "Agents made from another's configuration" });

type Caller = Parameters<typeof calledBy>[0] &
  Pick<Admitted, "access" | "actorId"> &
  Pick<InitialContext, "approvedBy" | "approvedOver" | "auditCall" | "pluginScans"> & { db: Db };

/**
 * Makes a new agent of the caller's from the configuration of agent `id`, which stays as it is: its instructions, skills, tools, harness, model,
 * rights and permissions as they are. It has none of its memory, triggers, Jobs, limits or remembered CLI approvals, and no yes to anyone's
 * private account comes with it: each asks its own person, as for any new agent. One made from a template, copied for the workspace, follows the
 * same template with its additional instructions; a private copy follows none. All is decided and made in one transaction, with the original
 * held as every save of it holds it. Both a private copy and a duplicate are made here.
 */
export function copyAgent(
  context: Caller,
  { id: originalId, name, access: asked }: { id: string; name: string; access: AgentAccess | "same" },
): Promise<{ id: string }> {
  const { actorId: ownerId } = context;
  const { workspaceId } = context.access;
  return inSpan(traces, "agent.copy", { "dispand.agent.id": originalId, "dispand.agent.access": asked }, errorKind, async () => {
    const id = newId("agent");
    await context.db.transaction(async (tx) => {
      // The plugin whose template it follows, first, as an update writing that template's agents and an agent made from it hold it:
      // a copy that follows the template is one of them before the update checks who they are, or after it wrote them.
      await tx
        .select({ id: plugins.id })
        .from(plugins)
        .where(
          inArray(
            plugins.id,
            tx
              .select({ id: agents.pluginId })
              .from(agents)
              .where(and(eq(agents.id, originalId), eq(agents.workspaceId, workspaceId))),
          ),
        )
        .for("no key update");
      const natives = tx.select({ id: agentNativePlugins.pluginId }).from(agentNativePlugins).where(eq(agentNativePlugins.agentId, originalId));
      // The plugins, then the consult lock, then the agent, as a plugin's removal and update take them. Who installs plugins alone grants a native one: from
      // anyone else, none comes along.
      const held = (await managing({ ...context, db: tx }, "plugins"))
        ? await tx.select({ id: plugins.id }).from(plugins).where(inArray(plugins.id, natives)).orderBy(asc(plugins.id)).for("key share")
        : [];
      await lockConsults(tx, workspaceId);
      // Each row it names, held before the agent's, as every agent's save takes them: one that goes meanwhile is copied before, or not
      // at all, and a mark made managers-only meanwhile has committed before it is checked below.
      const listed = tx.select({ id: agentTables.tableId }).from(agentTables).where(eq(agentTables.agentId, originalId));
      const scope = await lockTables(tx, inArray(tables.id, listed), "key share");
      const [original] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, originalId), eq(agents.workspaceId, workspaceId), openAgent({ ...triggerReader(context), db: tx })))
        .for("no key update");
      if (!original) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
      // As one made naming them (`agents.create`): a table only managers open is a manager's to give.
      await refuseNaming(
        tx,
        context,
        scope.map((t) => t.id),
        "data.table.managersOnlyAgent",
      );
      if (original.builtIn) throw new ORPCError("FORBIDDEN", message("agent.guard.copy"));
      // A duplicate keeps who has access, as the original is held now; of a Custom one, it starts Private to its maker, no list copied.
      const access = asked !== "same" ? asked : ownersAlone(original) || openToAll(original) ? original.access : "private";
      // An agent a Job makes is the workspace's: a private copy is a person's own.
      if (context.job && ownersAlone({ access })) throw new ORPCError("FORBIDDEN", message("auth.personOnly"));
      // Approved as the original was then: one changed since is proposed again, never copied unseen (`copiedAgentNow`). One the proposal
      // couldn't show as it was (an agent an earlier item makes, a private one) is never copied by a Job.
      if (context.job && (!context.approvedOver || context.approvedOver.version !== original.revision))
        throw new ORPCError("CONFLICT", message("agent.template.copyChanged", { agent: original.name }));
      const { harnessId, description, model, effort, modelRule, bundles, allTables, selfLearning } = original;
      // Only on what the copier may have work run on, as one they made naming it (`agents.create`): the original's harness may be another's.
      const viewer = { db: tx, ownerId, job: context.job, approvedBy: context.approvedBy };
      await requireHarness(tx, workspaceId, harnessId, viewer);
      await requireRuleHarnesses(tx, workspaceId, modelRule, viewer);
      // A private agent follows no template: it has the instructions an unlinked agent keeps (`UNLINKED`).
      const follows = original.pluginId !== null && openToAll({ access });
      const template = follows
        ? {
            pluginId: original.pluginId,
            pluginComponent: original.pluginComponent,
            systemPrompt: original.systemPrompt,
            extraInstructions: original.extraInstructions,
          }
        : { systemPrompt: original.extraInstructions ? `${original.systemPrompt}\n\n${original.extraInstructions}` : original.systemPrompt };
      // A template its plugin's installed version was found to be malware in gets no new agent, a copy included, private or not; nor one
      // an update hasn't reached every agent of yet, whose next update works from the version its agents have (`templateOf`).
      if (original.pluginId !== null) {
        const [plugin] = await tx
          .select({ name: plugins.name, contentDigest: plugins.contentDigest, definitions: plugins.definitions })
          .from(plugins)
          .where(eq(plugins.id, original.pluginId));
        const scan = plugin?.contentDigest && context.pluginScans ? await context.pluginScans.scanOf(plugin.contentDigest) : null;
        if (scan?.status === "scanned" && scan.verdict === "malicious")
          throw new ORPCError("FORBIDDEN", message("agent.template.malware", { plugin: plugin!.name }));
        if (follows && plugin && original.pluginComponent !== null && Object.hasOwn(plugin.definitions.pending ?? {}, original.pluginComponent.toLowerCase()))
          throw new ORPCError("CONFLICT", message("agent.template.pending", { template: original.pluginComponent }));
      }
      const { consultMode, escalateMode, preferAgents, canWait, revision } = original;
      await tx.insert(agents).values({
        ...{ id, workspaceId, ownerId, access, name, ...template },
        ...{ harnessId, description, model, effort, modelRule, bundles, allTables, selfLearning },
        // Its revision too: strict permissions bind each Run to it, so one that asks again on the original does here (`copyTools`).
        ...{ consultMode, escalateMode, preferAgents, canWait, revision },
      });

      if (scope.length) {
        // A copy that follows the template has from it what the original has; one that follows none has nothing from it.
        const given = follows
          ? await tx
              .select({ id: agentTables.tableId, name: agentTables.templateName })
              .from(agentTables)
              .where(and(eq(agentTables.agentId, originalId), isNotNull(agentTables.templateName)))
          : [];
        await tx.insert(agentTables).values(scope.map((t) => ({ agentId: id, tableId: t.id, templateName: given.find((g) => g.id === t.id)?.name ?? null })));
      }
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
      const tools = await copyTools(tx, originalId, id);
      // Where the tools it was given and those its skills require send their calls, as the approver read it: one retargeted meanwhile is another proposal.
      const chosen = await tx.select({ id: agentTools.toolId }).from(agentTools).where(eq(agentTools.agentId, id));
      const required = await requiredBy(
        tx,
        packages.map((p) => p.id),
      );
      const targets = await toolTargets(tx, [...new Set([...chosen.map((t) => t.id), ...required])]);
      // A copy is a new agent: each account it gets, given or a skill's, takes the copier's use (`attach`).
      const effective = [...new Set([...chosen.map((t) => t.id), ...required])];
      if (effective.length) {
        const usable = await tx
          .select({ id: toolsTable.id })
          .from(toolsTable)
          .where(and(inArray(toolsTable.id, effective), openAccount(triggerReader({ ...context, db: tx }))));
        if (usable.length !== effective.length) throw new ORPCError("NOT_FOUND", message("agent.toolNotFound"));
      }
      // A Run given, or a table joined, while a proposed copy waited is never copied unseen (`copiedAgentNow`): all of it is undone.
      if (
        context.job &&
        context.approvedOver?.digest !==
          copyPrint(
            tools,
            allTables,
            scope.map((t) => t.id),
            required,
            targets,
          )
      )
        throw new ORPCError("CONFLICT", message("agent.template.toolsChanged"));
      // Made through an approved proposal: its Audit row commits with it, so a call cut short is known made (`closedItem`).
      await context.auditCall?.(tx, id);
      // Those it still has, now that it is held.
      const kept = new Set(held.length ? (await natives).map((p) => p.id) : []);
      const granted = held.filter((p) => kept.has(p.id));
      if (granted.length) {
        await tx.insert(agentNativePlugins).values(granted.map((p) => ({ agentId: id, pluginId: p.id })));
        const details = { agentId: id, items: granted.length, access: "changed" as const };
        await recordAudit(tx, { ...calledBy(context), action: "plugin.nativeGranted", resource: { type: "agent", id }, details });
      }
      // Who made it, and that it is a copy: never of what.
      await recordAgentUpdated(tx, calledBy(context), id, { instructions: "changed", reason: "copied", ...(modelRule ? ruleChange(modelRule) : {}) });
    });
    copies.add(1);
    return { id };
  });
}
