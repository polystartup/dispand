import { and, asc, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { workflowNameFor } from "../workflows/names.ts";
import type { Db } from "../db/client.ts";
import { agents, questions, runs, triggers, workflows } from "../db/schema.ts";
import { nextMove } from "../engine/routing.ts";
import { jobAgentNameFor } from "../jobs/agent-name.ts";
import { jobCounts } from "../jobs/counts.ts";
import { errorKind } from "../log.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { agentNameFor, nameFor } from "../triggers/access.ts";
import { readableRun } from "../workspace/access.ts";
import type { Answerer } from "./answer.ts";
import { waiting, waitingOf } from "./waiting.ts";

// What a person who was away needs in one look: which Questions leave them soon, what waits for them and what their
// automated Jobs did meanwhile. Names, ids, counts and times only: never what a question or a Job says.

const traces = tracer("questions");
const counts = meter("questions");

const DAY_MS = 24 * 60 * 60 * 1000;
/** How far back `since` may go. */
export const MAX_AWAY_MS = 7 * DAY_MS;
/** The most Questions `movingOn` lists, the soonest. */
export const MAX_MOVING_ON = 20;

type JobRow = Awaited<ReturnType<typeof jobCounts>>[number];
const SUMMED = ["jobs", "finished", "failed", "stopped", "approvalsAsked", "approvalsRefused", "questionsLapsed", "costMicros"] as const;
/** What adds up over the rows: a median doesn't. */
const totalsOf = (rows: JobRow[]) =>
  Object.fromEntries(SUMMED.map((key) => [key, rows.reduce((sum, r) => sum + r[key], 0)])) as Record<(typeof SUMMED)[number], number>;

/**
 * The person's summary in the workspace, its Jobs from `since` (at most `MAX_AWAY_MS` before) to `until`, now by default. The caller settles their escalations
 * first (`checkListed`), as for the Inbox. `movingOn`: the Questions waiting for them whose hop lapses within a day, one
 * already lapsed that the sweep hasn't moved yet included; `lastHop`: read now, lapsing closes it unanswered instead of asking someone else.
 */
export function awaySummary(
  db: Db,
  { userId, workspaceId }: Answerer,
  { since, now = new Date(), until = now, timeZone }: { since: Date; now?: Date; until?: Date; /** A zone's name the caller checked. */ timeZone: string },
) {
  return inSpan(traces, "questions.away", {}, errorKind, async (span) => {
    const from = new Date(Math.max(since.getTime(), until.getTime() - MAX_AWAY_MS));
    const readable = readableRun({ db, ownerId: userId });
    const lapsing = await db
      .select({
        id: questions.id,
        askedIn: runs.id,
        // As the Inbox links it: only a run they may open.
        runId: sql<string | null>`case when ${readable} then ${runs.id} end`,
        agentName: jobAgentNameFor({ db, ownerId: userId }),
        workflowName: workflowNameFor({ db, ownerId: userId }),
        answerBy: questions.answerBy,
        addresseeId: questions.addresseeId,
        route: questions.route,
      })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .leftJoin(workflows, eq(workflows.id, runs.workflowId))
      .where(
        and(
          waiting(db, userId, workspaceId),
          eq(questions.kind, "question"),
          isNotNull(questions.route),
          lte(questions.answerBy, new Date(now.getTime() + DAY_MS)),
        ),
      )
      .orderBy(asc(questions.answerBy), asc(questions.id))
      .limit(MAX_MOVING_ON);
    const movingOn = await db.transaction(async (tx) => {
      const out = [];
      for (const { askedIn, addresseeId, route, answerBy, ...q } of lapsing) {
        const move = await nextMove(tx, { runId: askedIn, addresseeId, route: route! });
        out.push({ ...q, answerBy: answerBy!, lastHop: "settle" in move });
      }
      return out;
    });
    const waits = await waitingOf(db, userId, workspaceId);
    const counted = await jobCounts(db, { workspaceId }, { from, to: until, timeZone, bucket: "none", ownerId: userId, unattended: true, readable });
    const named = async (table: typeof agents | typeof triggers, ids: (string | null)[]) =>
      new Map(
        (
          await db
            .select({ id: table.id, name: table === triggers ? nameFor({ db, ownerId: userId }) : agentNameFor({ db, ownerId: userId }) })
            .from(table)
            .where(
              inArray(
                table.id,
                ids.filter((id) => id !== null),
              ),
            )
        ).map((r) => [r.id, r.name]),
      );
    const agentNames = await named(
      agents,
      counted.map((r) => r.agentId),
    );
    const triggerNames = await named(
      triggers,
      counted.map((r) => r.triggerId),
    );
    const rows = counted.map((r) => ({ ...r, agentName: agentNames.get(r.agentId ?? "") ?? null, triggerName: triggerNames.get(r.triggerId ?? "") ?? null }));
    const totals = totalsOf(rows);
    span.setAttributes({ "dispand.away.moving_on": movingOn.length, "dispand.away.waiting": waits.count, "dispand.away.jobs": totals.jobs });
    counts.counter("dispand.away.reads").add(1);
    return { since: from, movingOn, waiting: waits, jobs: { rows, totals } };
  });
}
