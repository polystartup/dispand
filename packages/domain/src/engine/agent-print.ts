import { and, eq, isNull, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.ts";
import {
  agentConsults,
  agentEscalations,
  agentNativePlugins,
  agents,
  agentSkills,
  agentTables,
  agentToolDecisions,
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
  const ofIt = sql`select ${agentTools.toolId} from ${own(agentTools)} union select ${skillPackageTools.toolId} from ${skillPackageTools}
    join ${agentSkills} on ${agentSkills.packageId} = ${skillPackageTools.packageId} where ${agentSkills.agentId} = ${agentId}`;
  const parts = [
    // With strict permissions on, its Runs hold for one save of it, one commit of a plugin and one schema of an action.
    sql`case when ${strict} then ${agents.revision} else -1 end`,
    ...[
      agents.systemPrompt,
      agents.extraInstructions,
      agents.harnessId,
      agents.model,
      agents.effort,
      agents.modelRule,
      agents.allTables,
      agents.consultMode,
      agents.escalateMode,
      agents.preferAgents,
      // Whether its Jobs and chats are offered `jobs_wait`: a tool it has, as its bundles are.
      agents.canWait,
      // Whether its pushes may land on a default branch: what its Jobs may do with Git.
      agents.pushDefaultBranch,
      // Whether its tools keep their own settings after a consult steers its Job: what they may do unasked, as their permissions are.
      agents.keepsOwnSettings,
    ],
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
      sql`${tools} left join ${plugins} on ${plugins.id} = ${tools.pluginId} where ${tools.id} in (${ofIt})`,
      ...[tools.id, tools.url, tools.urlSealed, tools.transport, tools.headersSealed, tools.auth, tools.oauthClientId],
      ...[sql`extract(epoch from ${tools.signedInAt})`, tools.runnerId, tools.runnerTool, sorted(tools.disabled)],
      sql`(select jsonb_agg(jsonb_build_array(a -> 'name', ${schemas}) order by a ->> 'name') from jsonb_array_elements(${tools.actions}) as a)`,
      ...[plugins.digest, sql`case when ${strict} then ${plugins.sha} end`],
      // Strict permissions end its Runs as an action is turned off and on, and while its server can't be listed.
      sql`case when ${strict} then jsonb_build_array(${tools.permissionRevision}, ${tools.actionsError} is null) end`,
      // An Ask is what an action nobody decided on does too; with limits, some of its calls run or are refused.
      each(
        sql`${own(agentToolDecisions)} and ${agentToolDecisions.toolId} = ${tools.id} and (${agentToolDecisions.decision} <> 'ask' or ${agentToolDecisions.limits} is not null)`,
        ...[agentToolDecisions.action, agentToolDecisions.decision],
        // One value for both, so that a row without limits hashes as it did before there were any.
        sql`case when ${agentToolDecisions.limits} is null then ${agentToolDecisions.strictTarget}
          else jsonb_build_array(${agentToolDecisions.strictTarget}, ${agentToolDecisions.limits})::text end`,
      ),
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

/** Its hash once it was updated since the conversation's person last wrote there, else null; null before they did. */
export async function agentUpdated(db: Db, run: RunRow, def: WorkflowDef | null): Promise<string | null> {
  const print = run.agentPrint && (await agentPrint(db, run, def));
  return print === run.agentPrint ? null : print;
}

/**
 * Keeps the hash of the agent as its person knows it: one read before their message goes, so a change made meanwhile is said after
 * it. Not kept, the line is only said again. `first`: with their first message, unless another sent at once kept its own.
 */
export const keepPrint = (db: Db, runId: string, print: string, first: boolean): Promise<unknown> =>
  db
    .update(runs)
    .set({ agentPrint: print })
    .where(and(eq(runs.id, runId), first ? isNull(runs.agentPrint) : undefined))
    .catch((err: unknown) => logError("the agent's hash not kept", err, { ref: runId }));
