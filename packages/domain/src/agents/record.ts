import { and, desc, eq, gt, inArray, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.ts";
import { agents, audit, harnesses, runs, triggers } from "../db/schema.ts";
import { readableRows } from "../audit/list.ts";
import { countedJobs, jobCounts } from "../jobs/counts.ts";
import { errorKind } from "../log.ts";
import { type Reader } from "../spending/rows.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { openAgent, openTrigger, type TriggerReader } from "../triggers/access.ts";

// An agent's record: its Jobs counted week by week, with where its settings changed among them.

const traces = tracer("agents");
const counts = meter("agents");

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/** What a mark says changed: `other` when nothing the reader may read says what. */
export type MarkKind = "instructions" | "model" | "skills" | "tools" | "other";

type Of = { agentId: string; triggerId?: string; weeks: number; timeZone: string };
/** Who asks, the runs they may read, and, when they may read the Audit, whether it is a Job, which reads no row of a run it can't. */
type RecordReader = Pick<Reader, "readable"> & { open: TriggerReader; audit: false | "person" | "job" };

/** The last `n` weeks in `timeZone`, the one `now` is in first: each from its Monday 00:00 there to the next. */
async function weeksOf(db: Db, timeZone: string, n: number, now: Date): Promise<{ start: Date; end: Date }[]> {
  const result = await db.execute(sql`
    select monday at time zone ${timeZone} as "start", (monday + interval '1 week') at time zone ${timeZone} as "end"
    from (select date_trunc('week', ${now.toISOString()}::timestamptz at time zone ${timeZone}) - ago * interval '1 week' as monday
      from generate_series(0, ${n - 1}::int) as ago) as weeks
    order by monday desc`);
  const { rows } = result as unknown as { rows: { start: Date | string; end: Date | string }[] };
  return rows.map((w) => ({ start: new Date(w.start), end: new Date(w.end) }));
}

/**
 * What a Job's snapshot holds that differs with no change of the agent, besides `catalog` (Dispand's own version): the
 * workspace's agents and people, or the tables a Job makes as it goes. A save that changes one of these raises `revision`.
 */
const MOVING = sql.raw("'{revision,tables,consults,escalations}'::text[]");

/**
 * Where the agent differs between two Jobs in a row of `counted`, newest first, at the later one: their snapshots do, or the
 * Audit says it changed between the two (a tool's permission, a native plugin: no snapshot holds them). Its model, and what the
 * Audit's rows say. A snapshot made before it kept the agent's revision is compared by its harness and model alone.
 * The model is the snapshot's own, else its harness's as it is now: null when that one has none or is gone. Another harness
 * is a change of model too, unless there is no model to name.
 */
async function marksOf(db: Db, workspaceId: string, agentId: string, counted: ReturnType<typeof countedJobs>, reader: RecordReader) {
  const before = sql`over (order by ${runs.createdAt}, ${runs.id})`;
  const each = db
    .select({
      id: runs.id,
      at: runs.createdAt,
      snapshot: runs.snapshot,
      beforeAt: sql<Date | null>`lag(${runs.createdAt}) ${before}`.as("before_at"),
      beforeSnapshot: sql`lag(${runs.snapshot}) ${before}`.as("before_snapshot"),
    })
    .from(runs)
    .where(counted)
    .as("each_job");
  // `offset 0` keeps the two as read here: each long snapshot is decompressed once, not at every use.
  const pair = sql`(select ${each.snapshot} - 'catalog' as "now", ${each.beforeSnapshot} - 'catalog' as "was" offset 0) as "pair"`;
  const harnessWas = alias(harnesses, "harness_was");
  const harnessNow = alias(harnesses, "harness_now");
  const model = {
    from: sql<string | null>`coalesce("pair"."was"->>'model', ${harnessWas.model})`,
    to: sql<string | null>`coalesce("pair"."now"->>'model', ${harnessNow.model})`,
  };
  const has = (detail: "instructions" | "access" | "permissions" | "modelMode") => sql`${audit.details}->>${sql.raw(`'${detail}'`)} is not null`;
  // A save that changed nothing leaves its row too: no detail, or a grant's count alone.
  const between = and(
    eq(audit.workspaceId, workspaceId),
    inArray(audit.action, ["agent.updated", "plugin.nativeGranted"]),
    eq(audit.resourceId, agentId),
    gt(audit.at, each.beforeAt),
    lte(audit.at, each.at),
    or(and(eq(audit.action, "agent.updated"), sql`${audit.details} <> '{}'::jsonb`), has("access")),
  );
  // Its kinds alone leave the database. `access` tells neither skills from tools nor either from tables and rights.
  const said = sql<MarkKind[] | null>`(select jsonb_agg(distinct kind) from ${audit}, lateral (values
      (case when ${has("instructions")} then 'instructions' end), (case when ${has("permissions")} then 'tools' end),
      (case when ${has("modelMode")} then 'model' end), (case when ${has("access")} then 'other' end)) as said(kind)
    where kind is not null and ${and(between, reader.audit === "job" && reader.readable ? readableRows(reader.readable) : undefined)})`;
  const differs = sql<boolean>`(${model.to} is distinct from ${model.from}
    or (${model.to} is not null and "pair"."now"->>'harnessId' is distinct from "pair"."was"->>'harnessId'))`;
  const snapshots = sql`case when "pair"."now"->'revision' = "pair"."was"->'revision' then "pair"."now" - ${MOVING} <> "pair"."was" - ${MOVING}
    when "pair"."now"->'revision' <> "pair"."was"->'revision' then "pair"."now" - 'revision' <> "pair"."was" - 'revision' end`;
  const rows = await db
    .select({
      at: each.at,
      ...model,
      differs,
      said: reader.audit ? said : sql<null>`null`,
    })
    .from(each)
    .crossJoinLateral(pair)
    .leftJoin(harnessWas, and(sql`${harnessWas.id} = "pair"."was"->>'harnessId'`, eq(harnessWas.workspaceId, workspaceId)))
    .leftJoin(harnessNow, and(sql`${harnessNow.id} = "pair"."now"->>'harnessId'`, eq(harnessNow.workspaceId, workspaceId)))
    .where(sql`${each.beforeAt} is not null and (${differs} or ${snapshots} or exists (select 1 from ${audit} where ${between}))`)
    .orderBy(desc(each.at), desc(each.id));
  return rows.map((r): { at: Date; kinds: MarkKind[]; model?: { from: string | null; to: string | null } } =>
    r.differs
      ? { at: r.at, kinds: ["model", ...(r.said ?? []).filter((k) => k !== "model")], model: { from: r.from, to: r.to } }
      : // Its "Match tags" rule changed, not its model: there is no name to give.
        { at: r.at, kinds: [...new Set((r.said ?? ["other"]).map((k) => (k === "model" ? "other" : k)))] },
  );
}

/**
 * The Jobs of an agent, or of one of its triggers, over the last `weeks` weeks, newest first, each counted in the week it started
 * (`jobCounts`), and where its settings changed among them (`marksOf`; a null model: the harness's default, which it doesn't name). Null when the
 * workspace has no such agent open to the reader, or the agent no such trigger.
 */
export function agentRecord(db: Db, workspaceId: string, of: Of, reader: RecordReader, now: Date) {
  const { agentId, triggerId, timeZone } = of;
  const read = async () => {
    const [agent] = await db
      .select({ id: agents.id })
      .from(agents)
      .leftJoin(triggers, and(eq(triggers.agentId, agents.id), eq(triggers.id, triggerId ?? "")))
      .where(
        and(
          eq(agents.id, agentId),
          eq(agents.workspaceId, workspaceId),
          openAgent(reader.open),
          triggerId ? and(eq(triggers.id, triggerId), openTrigger(reader.open)) : undefined,
        ),
      );
    if (!agent) return null;
    const weeks = await weeksOf(db, timeZone, of.weeks, now);
    const range = { agentId, triggerId, from: weeks.at(-1)!.start, to: weeks[0]!.end, readable: reader.readable };
    const byStart = new Map((await jobCounts(db, { workspaceId }, { ...range, timeZone, bucket: "week" })).map((c) => [c.start?.getTime(), c]));
    return {
      weeks: weeks.map(({ start, end }) => {
        const c = byStart.get(start.getTime());
        return {
          start,
          end,
          jobs: c?.jobs ?? 0,
          finished: c?.finished ?? 0,
          failed: c?.failed ?? 0,
          stopped: c?.stopped ?? 0,
          approvalsAsked: c?.approvalsAsked ?? 0,
          approvalsRefused: c?.approvalsRefused ?? 0,
          questionsLapsed: c?.questionsLapsed ?? 0,
          medianMs: c?.medianMs ?? null,
          // Not rounded: it adds up to what the lists show.
          costCents: (c?.costMicros ?? 0) / MICROS_PER_CENT,
        };
      }),
      marks: await marksOf(db, workspaceId, agentId, countedJobs(workspaceId, range), reader),
    };
  };
  return inSpan(traces, "agent.record", { "dispand.agent.id": agentId }, errorKind, async (span) => {
    let result = "failed";
    try {
      const found = await read();
      result = found ? "ok" : "not-found";
      return found;
    } finally {
      span.setAttribute("dispand.result", result);
      counts.counter("dispand.agent.records", { description: "Reads of an agent's record, by how they ended" }).add(1, { "dispand.result": result });
    }
  });
}
