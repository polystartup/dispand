import { openAgent, runReader } from "../triggers/access.ts";
import { ORPCError } from "@orpc/server";
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { recordAgentUpdated } from "../agents/audit.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, agentTables, questions, runs } from "../db/schema.ts";
import type { MemoryTarget } from "../memory/model.ts";
import { message } from "../messages/index.ts";
import { emitLog } from "../telemetry/index.ts";
import { inScope, markedIn, mayOpenTable, type TableCaller, type TableMark } from "../data/table-access.ts";
import { MAX_AGENT_TABLES, type TableScope } from "./bundles.ts";

// What a Job, or an agent, may use now: the one place the platform's authorization reads it.

// An agent's tables are "all" (`all_tables`), else its rows of `agent_tables`. Read in a select of
// `agents`, never in a statement that locks: a path that locks reads them in the next one, which
// sees a save it waited for whole.
/** The agent's tables: "all", or their ids. */
export const tableScope = sql<TableScope>`(case when "agents"."all_tables" then '"all"'::jsonb else coalesce((select jsonb_agg(l."table_id" order by l."table_id" collate "C") from "agent_tables" l where l."agent_id" = "agents"."id"), '[]'::jsonb) end)`;

/** An agent's row with its tables. */
export type AgentRow = typeof agents.$inferSelect & { dataTables: TableScope };

/**
 * Agents' rows with their tables, read in one statement (`.where(…)` to add): never a row from one read and its tables
 * from another, which a save between them would pair as no one saved them (its bundles with another list).
 */
export const agentsWithTables = (db: Db | Tx) => db.select({ ...getTableColumns(agents), dataTables: tableScope }).from(agents);

/** The agent's tables, in a statement of their own (none for an agent that is gone). */
export async function scopeOf(db: Db | Tx, agentId: string): Promise<TableScope> {
  const [row] = await db.select({ scope: tableScope }).from(agents).where(eq(agents.id, agentId));
  return row?.scope ?? [];
}

/**
 * The Job a call is made for. `shareVersion`: what the session that calls began under (`step_runs.share_version`), read as
 * it was admitted, since another may have replaced it by the time the call writes (`writePrivacyOf`). `traceId` and
 * `spanId`: the Job's stored span, when the identity was read from its run (`jobOfToken`).
 */
export type JobIdentity = {
  runId: string;
  ownerId: string;
  workspaceId: string;
  agentId: string;
  shareVersion?: number;
  /** The runners its steps were on as its token was checked (`jobOfToken`): those its request may come from. */
  runners?: readonly string[];
  traceId?: string | null;
  spanId?: string | null;
};

/** Bundles, the tables they apply to, and where the Job may write memory. */
/**
 * `only`: the only tools of Dispand's the Job may call, whatever its bundles (a Stem Job). `stem`: its agent is the
 * workspace's Stem, whose tools a connected AI app holds too. `host`: a connected AI app runs it (a connector conversation, or
 * the listing a connector shows), with no session of Dispand's. `noWait`: a manager turned its agent's "Can wait before going on" off.
 */
export type Rights = {
  bundles: string[];
  tables: TableScope;
  selfLearning: MemoryTarget[];
  only?: string[];
  stem?: true;
  host?: true;
  noWait?: true;
  /** A Job Dispand opened for a trigger's decider to decide a failed check (`engine/check-decider.ts`): it gets `decide_check`. */
  decides?: true;
};

/** Both lists narrowed to what is in each: "all" only when both are. `marked`: the tables only managers open, which no "all" holds. */
export function narrow(a: TableScope, b: TableScope, marked: string[]): TableScope {
  const listed = [a, b].find((scope) => Array.isArray(scope));
  if (!listed) return "all";
  return listed.filter((id) => [a, b].every((scope) => inScope(scope, { id, managersOnly: marked.includes(id) })));
}

/**
 * What the Job may use now: the bundles, tables and self-learning targets of its snapshot that its agent still has.
 * Rights shrink with the agent at once and never grow after the Job was created. Null once the
 * Job is over (or when the identity names no Job of that workspace and agent).
 */
export async function rightsOf(db: Db | Tx, job: Pick<JobIdentity, "runId" | "workspaceId" | "agentId">): Promise<(Rights & { workspaceId: string }) | null> {
  const [row] = await db
    .select({
      workspaceId: runs.workspaceId,
      status: runs.status,
      snapshot: runs.snapshot,
      bundles: agents.bundles,
      dataTables: tableScope,
      selfLearning: agents.selfLearning,
      builtIn: agents.builtIn,
      host: sql<boolean>`${runs.trigger}->>'type' = 'connector'`,
      decides: sql<boolean>`exists (select 1 from ${questions} where ${questions.id} = ${runs.trigger}->>'questionId' and ${questions.decides} is not null and ${runs.trigger}->>'type' = 'consult')`,
      canWait: agents.canWait,
      marked: markedIn(runs.workspaceId),
    })
    .from(runs)
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .where(and(eq(runs.id, job.runId), eq(runs.workspaceId, job.workspaceId), eq(runs.agentId, job.agentId), eq(runs.source, "agent")));
  if (!row || (row.status !== "running" && row.status !== "waiting")) return null;
  const snapshot = row.snapshot;
  return {
    workspaceId: row.workspaceId,
    bundles: (snapshot?.bundles ?? []).filter((b) => row.bundles.includes(b)),
    tables: narrow(snapshot?.tables ?? "all", row.dataTables, row.marked),
    selfLearning: (snapshot?.selfLearning ?? []).filter((t) => row.selfLearning.includes(t)),
    ...(snapshot?.only ? { only: snapshot.only } : {}),
    ...(row.builtIn === "assistant" ? { stem: true as const } : {}),
    ...(row.host ? { host: true as const } : {}),
    ...(row.canWait ? {} : { noWait: true as const }),
    ...(row.decides ? { decides: true as const } : {}),
  };
}

/** What a new Job of `agentId` would hold now (`rightsOf` reads a Job's): the listing a connector shows of its agent. */
export async function agentRights(db: Db | Tx, agentId: string): Promise<Rights | null> {
  const [agent] = await agentsWithTables(db).where(eq(agents.id, agentId));
  return agent
    ? {
        bundles: agent.bundles,
        tables: agent.dataTables,
        selfLearning: agent.selfLearning,
        ...(agent.builtIn === "assistant" ? { stem: true as const } : {}),
        ...(agent.canWait ? {} : { noWait: true as const }),
        host: true as const,
      }
    : null;
}

/**
 * Whether a call may write a table beyond those its input names (the cells a delete of rows clears in the tables that refer to
 * them), read in the transaction that writes, so a table that came to refer to them after the caller's check counts too: one the
 * caller may open and, for a Job, one of its own, read now; for a built page, one its approved version declares for the call.
 */
export async function callerReaches(
  db: Db | Tx,
  context: { job?: Pick<JobIdentity, "runId" | "workspaceId" | "agentId">; pageTables?: TableScope },
  caller: TableCaller,
  table: TableMark,
): Promise<boolean> {
  const scope = context.job ? ((await rightsOf(db, context.job))?.tables ?? []) : context.pageTables;
  return (!scope || inScope(scope, table)) && mayOpenTable(db, caller, table);
}

/**
 * A table the Job just created, in `tx`, joins its agent's tables and the Job's own, where each is
 * a list ("all" has it already): we decided a limited agent keeps what it makes. Only this table,
 * nothing else. Both rows are locked first (the agent, then the run: the order an agent's
 * delete takes them in, `deleteAgents`), and the agent's list is read after, so two Jobs creating
 * tables at once each add theirs. A table whose deletion hasn't committed yet still counts toward
 * `MAX_AGENT_TABLES`. On a plugin's agent, the tables become the owner's override.
 */
export async function joinCreatedTable(tx: Tx, job: JobIdentity, tableId: string): Promise<void> {
  // A consulted Job opens its agent as the conversation it was consulted from (`opensOwnAgent`).
  const [opening] = await tx.select({ conversationId: runs.conversationId }).from(runs).where(eq(runs.id, job.runId));
  const reader = runReader(tx, { id: opening?.conversationId ?? job.runId, ownerId: job.ownerId });
  const [agent] = await tx
    .select()
    .from(agents)
    // Read again under its lock: a Job that may no longer open its agent (made private since) changes nothing of it.
    .where(and(eq(agents.id, job.agentId), eq(agents.workspaceId, job.workspaceId), openAgent(reader)))
    .for("update");
  const [run] = await tx
    .select({ snapshot: runs.snapshot })
    .from(runs)
    .where(and(eq(runs.id, job.runId), eq(runs.workspaceId, job.workspaceId)))
    .for("update");
  let joined = false;
  if (agent && !agent.allTables) {
    const listed = await tx.select({ id: agentTables.tableId }).from(agentTables).where(eq(agentTables.agentId, agent.id));
    // Past the most an agent's form takes, the owner could no longer save the agent.
    if (listed.length >= MAX_AGENT_TABLES) throw new ORPCError("BAD_REQUEST", message("agent.tablesFull", { max: MAX_AGENT_TABLES }));
    await tx.insert(agentTables).values({ agentId: agent.id, tableId });
    const by = { workspaceId: job.workspaceId, ownerId: job.ownerId, actor: { type: "job" as const, runId: job.runId }, jobId: job.runId };
    await recordAgentUpdated(tx, by, agent.id, { access: "changed" });
    joined = true;
  }
  const tables = run?.snapshot?.tables;
  if (Array.isArray(tables)) {
    await tx
      .update(runs)
      .set({ snapshot: { ...run!.snapshot!, tables: [...tables, tableId] } })
      .where(eq(runs.id, job.runId));
    joined = true;
  }
  if (joined)
    emitLog("platform", "info", "table joined the job's tables", { "dispand.job.id": job.runId, "dispand.agent.id": job.agentId, "dispand.table.id": tableId });
}
