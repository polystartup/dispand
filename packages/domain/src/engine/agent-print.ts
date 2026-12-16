import { eq, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.ts";
import {
  agentConsults,
  agentEscalations,
  agentNativePlugins,
  agents,
  agentSkills,
  agentSkillToolPermissions,
  agentTables,
  agentTools,
  harnesses,
  plugins,
  runs,
  skillPackages,
  skillPackageTools,
  tools,
  triggers,
  workspaceSettings,
} from "../db/schema.ts";
import { errorKind, logError } from "../log.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { nodesOf, type WorkflowDef } from "../workflows/model.ts";
import type { RunRow } from "./views.ts";

// Whether a conversation's agent was updated since its person's last message: one hash of what the agent is made of, kept with the
// conversation as they write there (`runs.agent_print`) and compared as it is read. Who changed what, the Audit says.

const traces = tracer("agents");

/** One value for some rows, whatever order they come in. */
const each = (from: SQL, ...values: SQLWrapper[]) =>
  sql`(select jsonb_agg(v order by v) from (select jsonb_build_array(${sql.join(values, sql`, `)}) as v from ${from}) as listed)`;
/** One for a list, whatever its order: an action taken off it and put back changes nothing. */
const sorted = (list: PgColumn) => sql`(select jsonb_agg(v order by v) from jsonb_array_elements(${list}) as v)`;

/**
 * The hash: its instructions, model, harness, skills, tools, permissions and access, each as it is (`agent-print.test.ts` lists
 * the columns left out, with why). One statement, so all of it at one moment.
 */
export function printOf(db: Db, agentId: string) {
  const strict = sql`coalesce(${workspaceSettings.strictPermissions}, false)`;
  const own = (table: { agentId: PgColumn }) => sql`${table} where ${table.agentId} = ${agentId}`;
  const schemas = sql`case when ${strict} then jsonb_build_array(a -> 'inputSchema', a -> 'outputSchema') end`;
  const brought = sql`select 1 from ${skillPackageTools} join ${agentSkills} on ${agentSkills.packageId} = ${skillPackageTools.packageId}
    where ${skillPackageTools.toolId} = ${tools.id} and ${agentSkills.agentId} = ${agentId}`;
  const parts = [
    // With strict permissions on, its Runs hold for one save of it, one commit of a plugin and one schema of an action.
    sql`case when ${strict} then ${agents.revision} else -1 end`,
    ...[agents.systemPrompt, agents.harnessId, agents.model, agents.effort, agents.allTables, agents.consultMode, agents.escalateMode, agents.preferAgents],
    ...[sorted(agents.bundles), sorted(agents.selfLearning), sorted(agents.cliRules)],
    ...[sql`coalesce(${harnesses.systemPrompt}, '')`, harnesses.permissionMode, harnesses.model, harnesses.effort],
    ...[harnesses.maxTokens, harnesses.temperature],
    each(own(agentTables), agentTables.tableId),
    each(own(agentConsults), agentConsults.consultedId),
    each(own(agentEscalations), agentEscalations.userId),
    each(sql`${own(triggers)} and ${triggers.config} ->> 'placement' = 'chat' and ${triggers.instructions} <> ''`, triggers.id, triggers.instructions),
    each(
      sql`${plugins} join ${agentNativePlugins} on ${agentNativePlugins.pluginId} = ${plugins.id} where ${agentNativePlugins.agentId} = ${agentId}`,
      ...[plugins.id, plugins.nativeDigest, plugins.community],
    ),
    each(
      sql`${skillPackages} join ${agentSkills} on ${agentSkills.packageId} = ${skillPackages.id} where ${agentSkills.agentId} = ${agentId}`,
      ...[skillPackages.id, skillPackages.description, skillPackages.fingerprint, skillPackages.community],
    ),
    each(
      sql`${tools} left join ${agentTools} on ${agentTools.toolId} = ${tools.id} and ${agentTools.agentId} = ${agentId}
        left join ${plugins} on ${plugins.id} = ${tools.pluginId} where ${agentTools.agentId} is not null or exists (${brought})`,
      ...[tools.id, tools.url, tools.urlSealed, tools.transport, tools.headersSealed, tools.auth, tools.oauthClientId],
      ...[sql`extract(epoch from ${tools.signedInAt})`, tools.runnerId, tools.runnerTool, sorted(tools.disabled)],
      sql`(select jsonb_agg(jsonb_build_array(a -> 'name', ${schemas}) order by a ->> 'name') from jsonb_array_elements(${tools.actions}) as a)`,
      ...[plugins.digest, sql`case when ${strict} then ${plugins.sha} end`],
      ...[sorted(agentTools.unasked), sorted(agentTools.denied), agentTools.strictTarget],
    ),
    each(
      own(agentSkillToolPermissions),
      ...[agentSkillToolPermissions.skillPackageId, agentSkillToolPermissions.toolId, agentSkillToolPermissions.target],
      ...[sorted(agentSkillToolPermissions.unasked), sorted(agentSkillToolPermissions.denied), agentSkillToolPermissions.strictTarget],
    ),
  ];
  return db
    .select({ print: sql<string>`encode(sha256(convert_to(jsonb_build_array(${sql.join(parts, sql`, `)})::text, 'UTF8')), 'hex')` })
    .from(agents)
    .innerJoin(harnesses, eq(harnesses.id, agents.harnessId))
    .leftJoin(workspaceSettings, eq(workspaceSettings.workspaceId, agents.workspaceId))
    .where(eq(agents.id, agentId));
}

/** The hash of the agent a conversation is with, as it is now; null with none. */
export async function agentPrint(db: Db, run: RunRow, def: WorkflowDef | null): Promise<string | null> {
  const field = def?.trigger.field;
  const agentId = run.agentId ?? (def && field?.type === "chat" ? nodesOf(def).find((n) => n.id === field.id)?.agentId : undefined);
  if (!agentId) return null;
  const [found] = await inSpan(traces, "agent.print", { "dispand.agent.id": agentId }, errorKind, () => printOf(db, agentId));
  return found?.print ?? null;
}

/** Whether it was updated since the conversation's person last wrote there; not before they did. */
export const agentUpdated = async (db: Db, run: RunRow, def: WorkflowDef | null): Promise<boolean> =>
  run.agentPrint !== null && run.agentPrint !== (await agentPrint(db, run, def));

/**
 * Keeps the hash read before the person's message went, once it went: a change made meanwhile is said after it. The message went:
 * not kept, the line is only said again.
 */
export const keepPrint = (db: Db, runId: string, print: string): Promise<unknown> =>
  db
    .update(runs)
    .set({ agentPrint: print })
    .where(eq(runs.id, runId))
    .catch((err: unknown) => logError("the agent's hash not kept", err, { ref: runId }));
