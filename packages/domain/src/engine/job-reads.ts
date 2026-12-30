import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { AgentSnapshot } from "../db/jsonb.ts";
import { agents, runs, tables } from "../db/schema.ts";
import { jobMemoryPrompt } from "../memory/read.ts";
import { inScope, markOf, mayOpenTable, tableMark } from "../data/table-access.ts";
import { tableScope } from "../platform/rights.ts";
import { stored } from "../messages/index.ts";
import { pollProblem } from "../tools/pollable.ts";
import { MEMORY, recordingReads } from "../workspace/private-reads.ts";
import { JOB } from "../triggers/model.ts";
import { CLOUD_SOURCE, type Harness, isCloud, type StartParams } from "./harness.ts";
import { timezonePrompt } from "./job-def.ts";
import { RUNNER_REVOKED } from "./errors.ts";
import { runnerForRun } from "./session-harness.ts";
import type { StepRow } from "./views.ts";

// What a Job reads with its rights as they are now, each time it needs them.

/**
 * A start as it is sent: a Job's gets its memory as it is now, after its agent's instructions
 * (and on a runner as files too), read with the Job's rights at this moment, and the owner's
 * time zone when they started it from their browser. The stored start never holds the memory,
 * so a start sent again (a reconcile, a slot handed over, a resume) reads it again. A private
 * conversation handed what others of its person's left in their private memory is recorded as having
 * read it, in the same transaction. Null when the
 * Job's snapshot doesn't parse: the start isn't sent.
 */
export async function withMemory(db: Db, harness: Harness, step: StepRow, start: StartParams): Promise<StartParams | null> {
  const [run] = await db.select().from(runs).where(eq(runs.id, step.runId));
  if (run?.source !== "agent" || !run.snapshot) return start;
  if (!AgentSnapshot.safeParse(run.snapshot).success) return null;
  // A limited Job (a Stem Job) reads no memory: it holds no `configure` to filter what others
  // wrote by, and its one tool changes agents. Its instructions are the snapshot's alone.
  if (run.snapshot.only) return { ...start, systemPrompt: run.snapshot.systemPrompt };
  // Built from the snapshot's instructions, whatever the stored start holds. On a runner, the
  // same reading also goes as files (`CliHarnessAdapter.start`).
  const onRunner = !isCloud(harness);
  // Only a conversation reads private memory: any other Job has nothing to record, and takes no transaction.
  const job = run.conversationId === run.id ? { runId: run.id } : undefined;
  const { prompt, memory } = await recordingReads({ db, job }, async (tx) => {
    const value = await jobMemoryPrompt(tx, run, onRunner);
    return { value, from: value.elsewhere ? [MEMORY] : [] };
  });
  const timezone = run.trigger.type === "manual" && run.trigger.timezone ? timezonePrompt(run.trigger.timezone) : "";
  return { ...start, systemPrompt: [run.snapshot.systemPrompt, timezone, prompt].filter(Boolean).join("\n\n"), ...(onRunner ? { jobMemory: memory } : {}) };
}

/** Why the run, a Job fired by a row's change, a Question or a poll's item, may no longer be told of it; null when it may (always, for another Job's event). */
export async function lostScope(db: Db, runId: string, runnerId: string | null): Promise<string | null> {
  const [row] = await db
    .select({
      placed: runnerId && runnerId !== CLOUD_SOURCE ? runnerForRun(db, runnerId) : sql<boolean>`true`,
      workspaceId: runs.workspaceId,
      agentId: runs.agentId,
      triggerId: runs.triggerId,
      trigger: runs.trigger,
      bundles: agents.bundles,
      dataTables: tableScope,
      table: tableMark,
    })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(tables, eq(tables.id, sql`${runs.trigger}->'outputs'->>'table_id'`))
    .where(eq(runs.id, runId));
  if (row && !row.placed) return RUNNER_REVOKED;
  if (row?.trigger.type === "poll") {
    const { toolId, action } = row.trigger;
    return row.agentId &&
      !(await pollProblem(db, row.agentId, toolId, action, { jobWorkspaceId: row.workspaceId, ...(row.triggerId ? { triggerId: row.triggerId } : {}) }))
      ? null
      : stored("engine.fail.scope.poll");
  }
  if (row?.trigger.type !== "event") return null;
  const tableId = row.trigger.outputs.table_id ?? "";
  // Another Job's ids and status: any agent may be told of them, so nothing is lost.
  if (tableId === JOB) return null;
  const table = markOf(tableId, row.table);
  const within = row.bundles?.includes("data") && row.dataTables && inScope(row.dataTables, table);
  return within && (await mayOpenTable(db, { type: "job", runId, workspaceId: row.workspaceId }, table)) ? null : stored("engine.fail.scope.table");
}
