import { ORPCError } from "@orpc/server";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, tables as tablesTable } from "../db/schema.ts";
import { lockAgents } from "../engine/step-rows.ts";
import type { MemoryTarget } from "../memory/model.ts";
import { message } from "../messages/index.ts";
import { overriddenAfter } from "../plugins/overrides.ts";
import { emitLog } from "../telemetry/index.ts";
import { MAX_AGENT_TABLES, type TableScope } from "./bundles.ts";

// What a Job, or an agent, may use now: the one place the platform's authorization reads it.

/** The Job a call is made for. */
/** `traceId` and `spanId`: the Job's stored span, when the identity was read from its run (`jobOfToken`). */
export type JobIdentity = { runId: string; ownerId: string; workspaceId: string; agentId: string; traceId?: string | null; spanId?: string | null };

/** Bundles, the tables they apply to, and where the Job may write memory. */
/** `only`: the only tools of Dispand's the Job may call, whatever its bundles (a Stem Job). */
/** `assistant`: the Job is a person's Assistant's (its Stem), read from its agent at each call. */
export type Rights = { bundles: string[]; tables: TableScope; selfLearning: MemoryTarget[]; only?: string[]; assistant?: true };

/** Both lists narrowed to what is in each: "all" only when both are. */
export function narrow(a: TableScope, b: TableScope): TableScope {
  if (a === "all") return b;
  if (b === "all") return a;
  return a.filter((id) => b.includes(id));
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
      dataTables: agents.dataTables,
      selfLearning: agents.selfLearning,
      builtIn: agents.builtIn,
    })
    .from(runs)
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .where(and(eq(runs.id, job.runId), eq(runs.workspaceId, job.workspaceId), eq(runs.agentId, job.agentId), eq(runs.source, "agent")));
  if (!row || (row.status !== "running" && row.status !== "waiting")) return null;
  const snapshot = row.snapshot;
  return {
    workspaceId: row.workspaceId,
    bundles: (snapshot?.bundles ?? []).filter((b) => row.bundles.includes(b)),
    tables: narrow(snapshot?.tables ?? "all", row.dataTables),
    selfLearning: (snapshot?.selfLearning ?? []).filter((t) => row.selfLearning.includes(t)),
    ...(snapshot?.only ? { only: snapshot.only } : {}),
    ...(row.builtIn === "assistant" ? { assistant: true as const } : {}),
  };
}

/**
 * A table the Job just created, in `tx`, joins its agent's tables and the Job's own, where each is
 * a list ("all" has it already): we decided a limited agent keeps what it makes. Only this table,
 * nothing else. Both rows are locked first (the agent, then the run: the order an agent's
 * delete takes them in, `deleteAgents`), so two Jobs creating tables at once each add theirs.
 * On a plugin's agent, the tables become the owner's override.
 */
export async function joinCreatedTable(tx: Tx, job: JobIdentity, tableId: string): Promise<void> {
  const [agent] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, job.agentId), eq(agents.workspaceId, job.workspaceId)))
    .for("update");
  const [run] = await tx
    .select({ snapshot: runs.snapshot })
    .from(runs)
    .where(and(eq(runs.id, job.runId), eq(runs.workspaceId, job.workspaceId)))
    .for("update");
  let joined = false;
  if (agent && agent.dataTables !== "all") {
    // Only the tables that still exist count, and stay: one deleted before deletes took it out of the lists may linger.
    const existing = await tx
      .select({ id: tablesTable.id })
      .from(tablesTable)
      .where(and(eq(tablesTable.workspaceId, job.workspaceId), inArray(tablesTable.id, agent.dataTables)));
    const listed = agent.dataTables.filter((id) => existing.some((t) => t.id === id));
    // Past the most an agent's form takes, the owner could no longer save the agent.
    if (listed.length >= MAX_AGENT_TABLES) throw new ORPCError("BAD_REQUEST", message("agent.tablesFull", { max: MAX_AGENT_TABLES }));
    const dataTables = [...listed, tableId];
    await tx
      .update(agents)
      .set({ dataTables, overridden: overriddenAfter("agent", agent, { dataTables }) })
      .where(eq(agents.id, agent.id));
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

/** The workspace's agents whose list names one of `tableIds` ("all" names none). */
export const listing = (workspaceId: string, tableIds: string[]) =>
  and(eq(agents.workspaceId, workspaceId), sql`jsonb_typeof(${agents.dataTables}) = 'array'`, or(...tableIds.map((id) => sql`${agents.dataTables} ? ${id}`)));

/**
 * Deleted tables leave every list of the workspace's agents ("all" names none), so a gone table never counts toward
 * `MAX_AGENT_TABLES`. Those agents are locked by id first (`lockAgents`), as every path taking several does.
 */
export async function leaveDeletedTables(tx: Tx, workspaceId: string, tableIds: string[]): Promise<void> {
  if (tableIds.length) await lockAgents(tx, listing(workspaceId, tableIds), "no key update");
  // shortcut: an agent saved with one of these tables meanwhile is rewritten too, its row taken after the others (if a
  // claim shares it and another listed agent at that instant, PostgreSQL rolls one back: a claim retries next tick), or,
  // saved after this, keeps the gone table's id until its next save (`ownTables`), as before. Closing both needs an
  // agent's save to lock the tables it lists, in one order with every path locking several tables.
  for (const id of tableIds)
    await tx
      .update(agents)
      .set({ dataTables: sql`${agents.dataTables} - ${id}::text` })
      .where(listing(workspaceId, [id]));
}
