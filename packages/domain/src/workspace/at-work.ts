import { everyone } from "../access/kinds.ts";
import { CHECK_REFUSALS } from "@dispand/runner-protocol";
import { recordedWorkflowName } from "../workflows/names.ts";
import { ORPCError } from "@orpc/server";
import { and, eq, exists, gt, inArray, isNotNull, isNull, ne, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  cloudSessions,
  emailSends,
  notePushDeliveries,
  notes,
  pluginReadings,
  plugins,
  polls,
  proposals,
  pushDeliveries,
  pushFailureDeliveries,
  questions,
  runners,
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
import { CLOUD_SOURCE } from "../engine/harness.ts";
import { CHECK_LOST, CHECK_OPEN_MS, CHECK_STOPPED, GITHUB_READ_MS } from "../engine/runner-check.ts";
import { ACTIVE_STEP } from "../engine/step-status.ts";
import { jobAgentNameSql } from "../jobs/agent-name.ts";
import { message } from "../messages/index.ts";
import { RESERVATION_TTL_MS } from "../spending/reservations.ts";
import { OPEN_CALL_MS } from "./open-calls.ts";

// What is at work in a workspace, which a hold never stops: it is placed only once nothing is (`refuseAtWork`, read under
// the hold's own lock). Every session counts until it is gone, whatever it does: its runner says so (`runners.open_sessions`), or
// Dispand, which runs it (`cloud_sessions`). What else leaves the database is a row committed before it goes and closed after it:
// a tool's call or its token refresh (`tools.open_calls`), a poll (`polls.status`), a model call (`spending_reservations`) and a
// delivery (`sending`). Each is a write a hold refuses or waits for, so nothing goes out once a workspace is held. One of these
// rows its process left as it died stops counting after a time longer than what it stands for can last; a session never does.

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

/** A step Dispand runs itself now: a Tool step's call, for as long as one can last. A loop runs for as long as its steps do, which are counted themselves. */
function stepAtWork(now: Date): SQL {
  const loop = isNode(
    sql`coalesce(${runs.def}, (select ${workflowVersions.def} from ${workflowVersions}
    where ${eq(workflowVersions.workflowId, runs.workflowId)} and ${eq(workflowVersions.version, runs.version)}))`,
    "loop",
    stepRuns.nodeId,
  );
  return and(
    ...[eq(stepRuns.status, "running"), isNull(stepRuns.harnessId), isNull(stepRuns.sessionId)],
    ...[gt(stepRuns.startedAt, since(now, OPEN_CALL_MS)), sql`not ${loop}`],
  )!;
}

/**
 * One thing at work: a Job, named by its agent or its workflow, never by what it is about, a session a runner has (`runner`) or
 * Dispand runs, a tool's call or refresh, a poll, by its trigger's name, a plugin whose newer version is being read, or deliveries
 * going out. Or a runner: `unknown`, no hello of its came since its sessions are listed; `bare`, without containers, it can't make
 * sure that what its sessions started ended, connected or not; `away`, one with sessions that isn't connected, told beside them.
 */
export type AtWork =
  | { kind: "job"; runId?: string; name: string }
  | { kind: "session"; runId?: string; name: string; runner?: string }
  | { kind: "runner"; runnerId: string; name: string; why: "unknown" | "away" | "bare" }
  | { kind: "tool" | "poll" | "plugin"; name: string }
  | { kind: "delivery"; count: number };

type Working = Exclude<AtWork, { kind: "job" | "session" }> | { kind: "job"; runId: string; name: string; conversation: boolean } | Session;

/** `active`: a step going on has it, at work or waiting. `ending`: it was told to end, hasn't yet, and its step goes on in another once it has. `succeededAt`: when its step succeeded, its turn maybe still going on. */
type Session = { kind: "session"; sessionId: string; runnerId: string; runner: string | null; runId: string | null; name: string } & Record<
  "conversation" | "active" | "ending" | "background",
  boolean
> & { succeededAt: Date | null };

/**
 * What is at work as the organization's owner reads it: a conversation's Job without its id, which only who may open it is given, a Job's
 * session in its place, and which runners with sessions aren't `connected`. That is told, and decides nothing: their sessions do.
 */
export const shown = (working: Working[], connected: (runnerId: string) => boolean): AtWork[] => {
  const sessions = new Set(working.flatMap((w) => (w.kind === "session" ? [w.runId] : [])));
  const named = new Set(working.flatMap((w) => (w.kind === "runner" ? [w.runnerId] : [])));
  const away = new Map(
    working.flatMap((w) =>
      w.kind === "session" && w.runner !== null && !named.has(w.runnerId) && !connected(w.runnerId) ? [[w.runnerId, w.runner] as const] : [],
    ),
  );
  const told = [...working, ...[...away].map(([runnerId, name]) => ({ kind: "runner" as const, runnerId, name, why: "away" as const }))];
  return told.flatMap((w): AtWork[] => {
    if (w.kind !== "job" && w.kind !== "session") return [w];
    if (w.kind === "job" && sessions.has(w.runId)) return [];
    const said = { ...(w.conversation || !w.runId ? {} : { runId: w.runId }), name: w.name };
    return [w.kind === "job" ? { kind: "job", ...said } : { kind: "session", ...said, ...(w.runner === null ? {} : { runner: w.runner }) }];
  });
};

/** Every session of the workspace that isn't gone, whatever became of its Job: those its runners have (`open-sessions.ts`), and those Dispand runs itself. */
export async function liveSessions(db: Db | Tx, workspaceId: string): Promise<Session[]> {
  const active = sql<boolean>`coalesce(${inArray(stepRuns.status, ACTIVE_STEP)}, false)`;
  const of = {
    ...{ runId: runs.id, conversationId: runs.conversationId, agentName: jobAgentNameSql(), workflowName: recordedWorkflowName },
    ...{ status: stepRuns.status, finishedAt: stepRuns.finishedAt },
    ...{
      active,
      ending: sql<boolean>`${active} and ${stepRuns.resumeEnded} is false and ${stepRuns.resumeAfterSession}->>'sessionId' = ${stepRuns.sessionId}`,
    },
  };
  const onRunners = await db
    .select({ sessionId: sql<string>`o.key`, runnerId: runners.id, runner: runners.name, background: sql<boolean>`o.value ? 'background'`, ...of })
    .from(runners)
    .innerJoin(sql`lateral jsonb_each(${runners.openSessions}) o`, sql`true`)
    .leftJoin(stepRuns, and(eq(stepRuns.runnerId, runners.id), sql`${stepRuns.sessionId} = o.key`))
    .leftJoin(runs, sql`${runs.id} = o.value->>'runId'`)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(workflows, eq(workflows.id, runs.workflowId))
    .where(and(eq(runners.workspaceId, workspaceId), isNull(runners.revokedAt)))
    .orderBy(sql`o.key`);
  const here = await db
    .select({ sessionId: cloudSessions.id, ...of, active: sql<boolean>`${active} and ${stepRuns.sessionId} = ${cloudSessions.id}` })
    .from(cloudSessions)
    .innerJoin(stepRuns, eq(stepRuns.id, cloudSessions.stepRunId))
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(workflows, eq(workflows.id, runs.workflowId))
    .where(and(eq(runs.workspaceId, workspaceId), ne(cloudSessions.status, "done")))
    .orderBy(cloudSessions.id);
  return [...onRunners, ...here.map((s) => ({ ...s, runnerId: CLOUD_SOURCE, runner: null, background: false }))].map(
    ({ conversationId, agentName, workflowName, status, finishedAt, ...s }) => ({
      ...{ kind: "session" as const, ...s, name: agentName ?? workflowName ?? "", conversation: conversationId !== null },
      succeededAt: status === "succeeded" ? finishedAt : null,
    }),
  );
}

/** The runners that haven't said what they have, or whose word on it isn't enough: until they are marked gone, connected or not. */
async function silentRunners(db: Db | Tx, workspaceId: string): Promise<Working[]> {
  const rows = await db
    .select({ id: runners.id, name: runners.name, clis: runners.clis, open: runners.openSessions })
    .from(runners)
    .where(and(eq(runners.workspaceId, workspaceId), isNull(runners.revokedAt)))
    .orderBy(runners.name, runners.id);
  return rows.flatMap(({ id, name, clis, open }) => {
    const why = !open ? "unknown" : clis.sandboxed ? null : "bare";
    return why ? [{ kind: "runner" as const, runnerId: id, name, why }] : [];
  });
}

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
  /**
   * The Jobs whose runner may still run their check (`runner-check.ts`): one with no reply yet, or one the server ended
   * without the runner's (stopped, lost), for as long as a check can last.
   */
  const checking = db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        // Or GitHub's checks still waited for (`github`): the server reads GitHub for them until their time, a read lasting past it,
        // and past its Job's stop, which doesn't end a read under way.
        sql`exists (select 1 from jsonb_array_elements(coalesce(${runs.proof}, '[]'::jsonb)) p where p->>'kind' = 'check' and ((p->'github' is null
          and (p->>'at' is null or p->>'error' in (${CHECK_STOPPED}, ${CHECK_LOST}, ${CHECK_REFUSALS.cut}))
          and (p->>'startedAt')::timestamptz > ${since(now, CHECK_OPEN_MS).toISOString()}::timestamptz)
          or (p->'github' is not null and p->>'at' is null
          and (p->'github'->>'until')::timestamptz > ${since(now, GITHUB_READ_MS).toISOString()}::timestamptz)
          or (p->'github' is not null and p->>'error' = ${CHECK_STOPPED}
          and (p->>'at')::timestamptz > ${since(now, GITHUB_READ_MS).toISOString()}::timestamptz)))`,
      ),
    );
  const jobs = await db
    .selectDistinct({ runId: runs.id, conversationId: runs.conversationId, agentName: jobAgentNameSql(), workflowName: recordedWorkflowName })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(workflows, eq(workflows.id, runs.workflowId))
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        // From what is open, never from every Job there was: the hold's lock is held meanwhile. Of a run over too, a branch may go on.
        inArray(runs.id, unionAll(db.select({ id: stepRuns.runId }).from(stepRuns).where(inArray(stepRuns.status, ACTIVE_STEP)), calling, fixing, checking)),
        or(
          exists(sql`(select 1 from ${stepRuns} where ${eq(stepRuns.runId, runs.id)} and ${stepAtWork(now)})`),
          inArray(runs.id, calling),
          inArray(runs.id, fixing),
          inArray(runs.id, checking),
        ),
      ),
    )
    .orderBy(runs.id);
  // An account not everyone may use is told without its name, as a Job of a private agent is.
  const calls = await db
    .select({ name: sql<string | null>`case when ${everyone("account")} then ${tools.name} end` })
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
    ...(await liveSessions(db, workspaceId)),
    ...(await silentRunners(db, workspaceId)),
    ...calls.map(({ name }) => ({ kind: "tool" as const, name: name ?? "" })),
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
export async function refuseAtWork(tx: Tx, workspaceId: string, now: Date, connected: (runnerId: string) => boolean): Promise<void> {
  const busy = await atWork(tx, workspaceId, now);
  if (busy.length === 0) return;
  const [row] = await tx.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId));
  const refusal = new ORPCError("CONFLICT", message("workspace.atWork", { workspace: row?.name ?? "" }));
  Object.assign(refusal.data, { atWork: shown(busy, connected) });
  throw refusal;
}
