import { type SQL, sql } from "drizzle-orm";
import { runs } from "../db/schema.ts";
import { agentNameFor, recordedAgentNameSql, type TriggerReader } from "../triggers/access.ts";

// A Job outlives its agent (`Engine.deleteAgents`): it keeps the name the agent had when it was
// deleted (`runs.agent_name`), and shows it marked. One form everywhere a Job names its agent.

/** How a Job names its deleted agent: "Order drafter (Deleted)". */
export function deletedAgent(name: string): string {
  return `${name} (Deleted)`;
}

/** A Job's agent's name: as the agent is now, or, once deleted, as its Job kept it, marked. Null for a workflow run. */
export function jobAgentName(now: string | null | undefined, kept: string | null): string | null {
  return now ?? (kept === null ? null : deletedAgent(kept));
}

/** A Job's agent's name from `now`, or the name its Job kept once the agent was deleted (`kept`, its `runs.agent_name`), marked. */
export const orKept = (now: SQL, kept: SQL | typeof runs.agentName = runs.agentName) => sql<string | null>`coalesce(${now}, ${kept} || ' (Deleted)')`;

/** `jobAgentName` in SQL, for a select from `runs` left-joined to `agents` on its agent, as a record others read names it (`recordedAgentName`). Read at use: the modules it comes from import each other. */
export const jobAgentNameSql = () => orKept(recordedAgentNameSql);

/** `jobAgentNameSql`, as `reader` is told it. */
export const jobAgentNameFor = (reader: TriggerReader) => orKept(agentNameFor(reader));
