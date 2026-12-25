import { ORPCError } from "@orpc/server";
import { and, eq, exists, gt, inArray, isNotNull, isNull, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  cloudSessions,
  emailSends,
  messages,
  notePushDeliveries,
  notes,
  pluginReadings,
  plugins,
  polls,
  proposals,
  pushDeliveries,
  pushFailureDeliveries,
  questions,
  runs,
  spending,
  spendingReservations,
  stepRuns,
  tools,
  triggers,
  workflows,
  workflowVersions,
  workspaces,
} from "../db/schema.ts";
import { ACTIVE_STEP } from "../engine/step-status.ts";
import { jobAgentNameSql } from "../jobs/agent-name.ts";
import { message } from "../messages/index.ts";
import { RESERVATION_TTL_MS } from "../spending/reservations.ts";
import { OPEN_CALL_MS } from "./open-calls.ts";

// What is at work in a workspace, which a hold never stops: it is placed only once nothing is (`refuseAtWork`, read under
// the hold's own lock). Everything that leaves the database is a row committed before it goes and closed after it: a tool's
// call or its token refresh (`tools.open_calls`), a poll (`polls.status`), a model call (`spending_reservations`) and a
// delivery (`sending`). Each is a write a hold refuses or waits for, so nothing goes out once a workspace is held. A row
// its process left as it died stops counting after a time longer than what it stands for can last.

/** A poll reads 20 pages at most (`MAX_WALK_PAGES`), each a call of a minute at most (`POLL_TIMEOUT_MS`), and records each. */
export const POLL_OPEN_MS = 30 * 60_000;
/** A push or an e-mail is given up after 15 seconds (`TIMEOUT_MS`, `EMAIL_TIMEOUT_MS`): four times that. */
export const SENDING_MS = 60_000;

/** Reading a plugin's newer version, before its Job, and making the fixes a person approved of it: each a few calls, of minutes at most. */
export const NOTES_MS = 15 * 60_000;

const since = (now: Date, ms: number) => new Date(now.getTime() - ms);

/** Whether node `id` of definition `def` is of `type`. */
export const isNode = (def: SQL, type: "loop" | "tool", id: SQLWrapper) =>
  sql`jsonb_path_exists(${def}, '$.steps[*] ? (@.type == $type && @.id == $id)', jsonb_build_object('type', ${type}::text, 'id', ${id}))`;

/**
 * A step running now. A step that waits isn't at work, whatever for (an answer, a consent, a budget, a place), but while
 * another tool of its session still runs than those it asks about.
 */
function stepAtWork(now: Date): SQL {
  /** What its session was never sent: numbered, it may be there already. */
  const unsent = (of: typeof questions | typeof messages) => and(isNull(of.deliveredAt), isNull(of.input), isNull(of.carriedIn));
  const answer = sql`exists (select 1 from ${questions} where ${eq(questions.sessionId, stepRuns.sessionId)} and ${eq(questions.status, "answered")} and ${unsent(questions)})`;
  const said = sql`exists (select 1 from ${messages} where ${eq(messages.stepRunId, stepRuns.id)} and ${eq(messages.role, "user")} and ${unsent(messages)})`;
  // A cloud session says so itself: what it is given sets it running.
  const cloud = sql`exists (select 1 from ${cloudSessions} where ${eq(cloudSessions.id, stepRuns.sessionId)} and ${eq(cloudSessions.status, "running")})`;
  const waits = sql`(${answer} or (${stepRuns.turnStatus} = 'idle' and ${said})) and not ${cloud}`;
  // Each question is a call of its own, which runs no further until it is answered.
  const asked = sql`(select count(*) from ${questions} where ${eq(questions.sessionId, stepRuns.sessionId)} and ${eq(questions.status, "pending")})`;
  // A loop runs for as long as its steps do, which are counted themselves.
  const loop = isNode(
    sql`coalesce(${runs.def}, (select ${workflowVersions.def} from ${workflowVersions}
    where ${eq(workflowVersions.workflowId, runs.workflowId)} and ${eq(workflowVersions.version, runs.version)}))`,
    "loop",
    stepRuns.nodeId,
  );
  return or(
    // A session in its turn, or a step Dispand runs itself: a Tool step's call, for as long as one can last.
    and(
      eq(stepRuns.status, "running"),
      sql`((${stepRuns.working} and not (${waits})) or (${stepRuns.harnessId} is null and ${stepRuns.sessionId} is null and not ${loop} and ${stepRuns.startedAt} > ${since(now, OPEN_CALL_MS).toISOString()}::timestamptz))`,
    ),
    and(eq(stepRuns.status, "waiting"), sql`${stepRuns.toolsRunning} > ${asked}`),
  )!;
}

/**
 * One thing at work: a Job, named by its agent or its workflow, never by what it is about,
 * a tool's call or refresh, a poll, by its trigger's name, a plugin whose newer version is being read, or deliveries going out.
 */
export type AtWork = { kind: "job"; runId?: string; name: string } | { kind: "tool" | "poll" | "plugin"; name: string } | { kind: "delivery"; count: number };

/** What is at work as the organization's owner reads it: a conversation's Job without its id, which only who may open it is given. */
export const shown = (working: Working[]): AtWork[] =>
  working.map((w) => {
    if (w.kind !== "job") return w;
    const { runId, name } = w;
    return { kind: "job", ...(w.conversation ? {} : { runId }), name };
  });

type Working = Exclude<AtWork, { kind: "job" }> | { kind: "job"; runId: string; name: string; conversation: boolean };

/** Everything at work in the workspace now. */
export async function atWork(db: Db | Tx, workspaceId: string, now: Date): Promise<Working[]> {
  /** The runs with a model call under way, their Job over or not. */
  const calling = db
    .select({ id: stepRuns.runId })
    .from(spendingReservations)
    .innerJoin(stepRuns, eq(stepRuns.id, spendingReservations.stepRunId))
    .where(and(eq(spendingReservations.workspaceId, workspaceId), gt(spendingReservations.createdAt, since(now, RESERVATION_TTL_MS))));
  /** The Jobs that drafted a fix from a plugin's release notes, which Dispand makes once it is approved (`applyNotesFix`). */
  const fixing = db
    .select({ id: proposals.runId })
    .from(proposals)
    .innerJoin(runs, eq(runs.id, proposals.runId))
    .where(
      and(
        ...[eq(runs.workspaceId, workspaceId), isNotNull(proposals.notes), eq(proposals.status, "approved"), gt(proposals.settledAt, since(now, NOTES_MS))],
        sql`jsonb_path_exists(${proposals.items}, '$[*] ? (!exists(@.usedAt))')`,
      ),
    );
  const jobs = await db
    .selectDistinct({ runId: runs.id, conversationId: runs.conversationId, agentName: jobAgentNameSql, workflowName: workflows.name })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(workflows, eq(workflows.id, runs.workflowId))
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        // From what is open, never from every Job there was: the hold's lock is held meanwhile. Of a run over too, a branch may go on.
        inArray(runs.id, unionAll(db.select({ id: stepRuns.runId }).from(stepRuns).where(inArray(stepRuns.status, ACTIVE_STEP)), calling, fixing)),
        or(
          exists(sql`(select 1 from ${stepRuns} where ${eq(stepRuns.runId, runs.id)} and ${stepAtWork(now)})`),
          inArray(runs.id, calling),
          inArray(runs.id, fixing),
        ),
      ),
    )
    .orderBy(runs.id);
  const calls = await db
    .select({ name: tools.name })
    .from(tools)
    .where(
      and(
        eq(tools.workspaceId, workspaceId),
        sql`exists (select 1 from jsonb_each_text(${tools.openCalls}) o where o.value::timestamptz > ${since(now, OPEN_CALL_MS).toISOString()}::timestamptz)`,
      ),
    )
    .orderBy(tools.name);
  const polling = await db
    .selectDistinct({ name: triggers.name })
    .from(polls)
    .innerJoin(triggers, eq(triggers.id, polls.triggerId))
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(eq(agents.workspaceId, workspaceId), eq(polls.status, "calling"), gt(polls.at, since(now, POLL_OPEN_MS))));
  // Its Job, once made, is told as any other.
  const reading = await db
    .select({ name: plugins.name })
    .from(pluginReadings)
    .innerJoin(plugins, eq(plugins.id, pluginReadings.pluginId))
    .where(
      and(
        ...[eq(pluginReadings.workspaceId, workspaceId), eq(pluginReadings.status, "reading"), isNull(pluginReadings.runId)],
        gt(pluginReadings.createdAt, since(now, NOTES_MS)),
      ),
    );
  const deliveries = await sendingNow(db, workspaceId, since(now, SENDING_MS));
  return [
    ...jobs.map(({ runId, conversationId, agentName, workflowName }) => ({
      ...{ kind: "job" as const, runId, name: agentName ?? workflowName ?? "", conversation: conversationId !== null },
    })),
    ...calls.map(({ name }) => ({ kind: "tool" as const, name })),
    ...polling.map(({ name }) => ({ kind: "poll" as const, name })),
    ...reading.map(({ name }) => ({ kind: "plugin" as const, name })),
    ...(deliveries > 0 ? [{ kind: "delivery" as const, count: deliveries }] : []),
  ];
}

/** How many notices to a phone or by e-mail are on their way from the workspace. */
async function sendingNow(db: Db | Tx, workspaceId: string, after: Date): Promise<number> {
  const going = (of: typeof pushDeliveries | typeof pushFailureDeliveries | typeof notePushDeliveries | typeof emailSends) =>
    sql`${of.sending} and ${of.sentAt} > ${after.toISOString()}::timestamptz`;
  const found = await db.execute(sql`select (
      (select count(*) from ${emailSends} where ${going(emailSends)} and ${eq(emailSends.workspaceId, workspaceId)})
      + (select count(*) from ${pushFailureDeliveries} join ${runs} on ${eq(runs.id, pushFailureDeliveries.runId)} where ${going(pushFailureDeliveries)} and ${eq(runs.workspaceId, workspaceId)})
      + (select count(*) from ${notePushDeliveries} join ${notes} on ${eq(notes.id, notePushDeliveries.noteId)} join ${runs} on ${eq(runs.id, notes.runId)}
          where ${going(notePushDeliveries)} and ${eq(runs.workspaceId, workspaceId)})
      + (select count(*) from ${pushDeliveries} join ${questions} on ${eq(questions.id, pushDeliveries.questionId)} left join ${runs} on ${eq(runs.id, questions.runId)}
          left join ${spending} on ${eq(spending.id, questions.spendingId)} left join plugins g on g.id = ${questions.pluginId}
          where ${going(pushDeliveries)} and coalesce(${runs.workspaceId}, ${spending.workspaceId}, g.workspace_id) = ${workspaceId})
    )::int as "n"`);
  return (found as unknown as { rows: { n: number }[] }).rows[0]?.n ?? 0;
}

/** Refuses a hold while anything is at work, with what is (`data.atWork`). In the transaction that holds, its lock taken (`lockHold`). */
export async function refuseAtWork(tx: Tx, workspaceId: string, now: Date): Promise<void> {
  const busy = await atWork(tx, workspaceId, now);
  if (busy.length === 0) return;
  const [row] = await tx.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId));
  const refusal = new ORPCError("CONFLICT", message("workspace.atWork", { workspace: row?.name ?? "" }));
  Object.assign(refusal.data, { atWork: shown(busy) });
  throw refusal;
}
