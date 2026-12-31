import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { harnesses, roots, runs, spendingCalls, stepRuns, user } from "../db/schema.ts";
import { CLOUD_KINDS, type CloudKind } from "../harnesses/model.ts";
import { pausedFor, type StepRow } from "../engine/views.ts";
import { byOf } from "./audit.ts";
import { heldBy } from "./holds.ts";
import { chosenOf } from "./items.ts";
import { limitsOf } from "./limits.ts";
import { priceOf } from "./prices.ts";
import { countsToJob, jobSpend } from "./own-key.ts";
import { jobLimitOf } from "./reservations.ts";
import { hasRole } from "../workspace/authorize.ts";
import { add, NONE, type Reader, spendColumns, spendOf, type Spend } from "./rows.ts";
import { agentNameOf, exceeds, limitsFor, stepOf } from "./scopes.ts";
import { type Waiting, waitingCounts } from "./waits.ts";

// What a Job's page and the lists show of its spend and its pauses, for a reader who may open it:
// its spend by kind and by step, whose personal subscription it ran on, and each limit holding it
// now, read at use (`heldBy`), with when it resets.

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/**
 * A limit holding the Job now: a budget (whose, its period and amount, when it resets, and `never`
 * when its next call needs more than the whole budget, so no reset lets it go), or its limit per Job.
 */
export type JobHold =
  | {
      scope: "workspace" | "agent" | "trigger";
      period: "day" | "month";
      name: string | null;
      cents: number;
      resetsAt: Date;
      never: boolean;
      /** Its period isn't spent: only the next call's worst case doesn't fit what is left. */
      short?: true;
      /** Who answered its Inbox item, and what they chose (`chosenOf`). */
      chosen: Awaited<ReturnType<typeof chosenOf>>;
      /** The agent's or trigger's id, for a top-up; and what the budget holds, as counts of the work the reader may read. */
      id: string | null;
      waiting: Waiting;
    }
  | { scope: "jobLimit"; cents: number };

/**
 * Each run's spend by kind (a person's own subscription or Private model key costs nothing: what a key spent is on its Job's page) and whether it is paused: at
 * its root's checkpoint, or a step paused as its page tells it (`pausedFor`). For runs the caller
 * already found readable.
 */
export async function runMarks(db: Db | Tx, runIds: string[]) {
  const marks = new Map<string, { spend: Spend; paused: "checkpoint" | "step" | null }>();
  if (runIds.length === 0) return marks;
  const spent = db
    .select({
      runId: spendingCalls.runId,
      estimated: spendColumns.estimated.as("estimated"),
      subscription: spendColumns.subscription.as("subscription"),
    })
    .from(spendingCalls)
    .where(and(inArray(spendingCalls.runId, runIds), eq(spendingCalls.personal, false)))
    .groupBy(spendingCalls.runId)
    .as("spent");
  // One statement: each run with its spend, its root, and its steps a pause names (for `pausedFor`, its one definition).
  const rows = await db
    .select({
      id: runs.id,
      estimated: spent.estimated,
      subscription: spent.subscription,
      atCheckpoint: sql<boolean>`${runs.finishedAt} is null and ${roots.state} is not distinct from 'paused'`,
      steps: sql<(Pick<StepRow, "status" | "pendingAction" | "working"> & { queuedAt: string | null })[] | null>`(
        select json_agg(json_build_object('status', ${stepRuns.status}, 'pendingAction', ${stepRuns.pendingAction}, 'working', ${stepRuns.working}, 'queuedAt', ${stepRuns.queuedAt}))
        from ${stepRuns} where ${stepRuns.runId} = ${runs.id} and ${stepRuns.pendingAction}->>'paused' is not null)`,
    })
    .from(runs)
    .leftJoin(roots, eq(roots.id, runs.rootId))
    .leftJoin(spent, eq(spent.runId, runs.id))
    .where(inArray(runs.id, runIds));
  const found = new Map(rows.map((r) => [r.id, r]));
  for (const id of runIds) {
    const r = found.get(id);
    marks.set(id, {
      spend: r?.estimated == null ? { estimatedMicros: 0, subscriptionMicros: 0 } : spendOf({ estimated: r.estimated, subscription: r.subscription }),
      paused: r?.atCheckpoint
        ? "checkpoint"
        : r?.steps?.some((s) => pausedFor({ ...s, queuedAt: s.queuedAt === null ? null : new Date(s.queuedAt) }))
          ? "step"
          : null,
    });
  }
  return marks;
}

/**
 * A Job's spend for its page, in total and by step, and the limit per Job it runs under, as the gate
 * reads it (`jobLimitOf`): its agent's own, else the workspace's; none for a chat, a step on a
 * person's own subscription or a workflow run, whose agent steps each have their own. Whose personal subscription it ran on (the reader's own, or its subscriber's name; a former
 * member's has none), whether it is paused, and the limits holding it now, once each. Only for a
 * reader who may open the run. The run is read first, with its checkpoint; each read after it is of that run.
 */
export async function jobSpending(db: Db | Tx, workspaceId: string, runId: string, reader: Reader, now = new Date()) {
  const [run] = await db
    .select({
      source: runs.source,
      finishedAt: runs.finishedAt,
      rootState: roots.state,
      // The models that answered, as each call was recorded, a personal subscription's too: by step, first used first.
      // Read with the run: a statement of its own would be one more round trip.
      models: sql<{ stepRunId: string | null; model: string }[] | null>`(
        select json_agg(json_build_object('stepRunId', "step", 'model', "name") order by "first", "name")
        from (select ${spendingCalls.stepRunId} as "step", ${spendingCalls.model} as "name", min(${spendingCalls.at}) as "first"
          from ${spendingCalls} where ${spendingCalls.workspaceId} = ${runs.workspaceId} and ${spendingCalls.runId} = ${runs.id}
          group by ${spendingCalls.stepRunId}, ${spendingCalls.model}) "used")`,
    })
    .from(runs)
    .leftJoin(roots, eq(roots.id, runs.rootId))
    .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId), reader.readable));
  if (!run) return null;
  const bySteps = await db
    .select({
      stepRunId: spendingCalls.stepRunId,
      sizeEstimated: sql<boolean>`bool_or(${spendingCalls.estimated})`,
      // A call on a model with no price, counted at the dearest rates; and whether its last report was (any of its models).
      priceNotSet: sql<boolean>`bool_or(${spendingCalls.priceNotSet})`,
      lastNotSet: sql<boolean>`(array_agg(${spendingCalls.priceNotSet} order by ${spendingCalls.at} desc, ${spendingCalls.priceNotSet} desc))[1]`,
      ...jobSpend,
    })
    .from(spendingCalls)
    // Calls on a person's own Private model key are their money: shown to them alone, as on Your usage. Its limit per Job counts them apart, as a hard stop on what the key spent (`jobSpent`, `decide`).
    .where(
      and(
        eq(spendingCalls.workspaceId, workspaceId),
        eq(spendingCalls.runId, runId),
        countsToJob,
        or(eq(spendingCalls.personal, false), reader.asJob ? sql`false` : eq(spendingCalls.userId, reader.id)),
      ),
    )
    .groupBy(spendingCalls.stepRunId)
    .orderBy(spendingCalls.stepRunId);
  const all = await db
    .select({
      id: stepRuns.id,
      status: stepRuns.status,
      pendingAction: stepRuns.pendingAction,
      working: stepRuns.working,
      queuedAt: stepRuns.queuedAt,
      placement: stepRuns.placement,
      harnessId: stepRuns.harnessId,
      kind: harnesses.kind,
    })
    .from(stepRuns)
    .leftJoin(harnesses, eq(harnesses.id, stepRuns.harnessId))
    .where(eq(stepRuns.runId, runId))
    // In a set order: the steps' holds and the Job's union of them come out the same every read.
    .orderBy(stepRuns.id);
  const steps = all.filter((s) => s.harnessId !== null);
  // An agent's Job's limit per Job, read from its first step on a harness, as the gate reads each of its steps'.
  const first = run.source === "agent" && steps[0] ? await stepOf(db, steps[0].id) : undefined;
  const limits = first?.harnessId ? await limitsFor(db, first, now) : null;
  const actorId = steps.map((s) => (s.placement?.kind === "personal" ? s.placement.actorId : null)).find(Boolean);
  const [subscriber] =
    actorId && actorId !== reader.id
      ? await db
          .select({ name: user.name })
          .from(user)
          .where(and(eq(user.id, actorId), hasRole(db, actorId, workspaceId)))
      : [];
  const subscription = !actorId ? null : actorId === reader.id ? { yours: true as const } : { yours: false as const, name: subscriber?.name ?? null };
  const holds: JobHold[] = [];
  // Each paused step's own limits, for its line on a workflow run's page.
  const held: { stepRunId: string; holds: JobHold[]; unpriced: Unpriced }[] = [];
  // What each budget holds, read once whatever number of its steps it holds.
  const counted = new Map<string, Promise<Waiting>>();
  const waiting = (by: Parameters<typeof waitingCounts>[2] & object) => {
    const key = JSON.stringify(by);
    if (!counted.has(key)) counted.set(key, waitingCounts(db, workspaceId, by, reader));
    return counted.get(key)!;
  };
  for (const s of steps) {
    const paused = pausedFor(s);
    if (paused !== "budget" && paused !== "jobLimit") continue;
    const own: JobHold[] = [];
    const by = await heldBy(db, s.id, now);
    if (by?.hold === "planLimit") continue;
    if (by?.hold === "jobLimit") {
      const limit = await jobLimitOf(db, s.id);
      if (limit) own.push({ scope: "jobLimit", cents: limit.limitMicros / MICROS_PER_CENT });
    } else if (by)
      for (const b of by.by)
        own.push({
          scope: b.scope,
          period: b.budget.period,
          name: (await agentNameOf(db, b)).name ?? null,
          cents: b.budget.cents,
          resetsAt: b.state.end,
          never: exceeds(b, by.need),
          ...(!exceeds(b, by.need) && b.state.settledMicros < b.state.limitMicros ? { short: true as const } : {}),
          chosen: await chosenOf(db, workspaceId, byOf(b), now),
          id: b.scope === "agent" ? b.agentId : b.scope === "trigger" ? b.triggerId : null,
          waiting: await waiting(byOf(b)),
        });
    // Its held call's model has no price, read at use: it counts at the dearest rates until a manager prices it. A CLI
    // reports its calls once made, priced from the list alone: its last report tells.
    const call = s.pendingAction?.call;
    const cloud = (CLOUD_KINDS as readonly string[]).includes(s.kind ?? "") ? (s.kind as CloudKind) : null;
    const unpriced: Unpriced =
      by?.hold !== "budget"
        ? false
        : cloud
          ? !!call && !!(await priceOf(db, { id: s.harnessId!, kind: cloud }, call.model)).notSet && "cloud"
          : !!bySteps.find((b) => b.stepRunId === s.id)?.lastNotSet && "cli";
    if (own.length) held.push({ stepRunId: s.id, holds: own, unpriced });
    for (const h of own) addHold(holds, h);
  }
  return {
    spend: bySteps.map(spendOf).reduce(add, NONE),
    limitCents: limits?.jobLimitCents ?? null,
    steps: bySteps.map((s) => ({ stepRunId: s.stepRunId, spend: spendOf(s), sizeEstimated: s.sizeEstimated })),
    models: run.models ?? [],
    subscription,
    // At its root's checkpoint, or a step paused as its page tells it, as `runMarks` tells the lists.
    paused: !run.finishedAt && run.rootState === "paused" ? ("checkpoint" as const) : all.some((s) => pausedFor(s)) ? ("step" as const) : null,
    holds,
    held,
    unpriced: held.find((h) => h.unpriced)?.unpriced ?? false,
    // Some of its spend is on a model with no price, counted at the dearest rates.
    priceNotSet: bySteps.some((s) => s.priceNotSet),
    timeZone: (limits ?? (await limitsOf(db, workspaceId))).timeZone,
  };
}

/**
 * A held step's model has no price, so its calls count at the dearest rates: on a cloud harness until a
 * manager prices it; on a CLI's, whose prices only the list sets, until the list does. `false`: priced.
 */
type Unpriced = false | "cloud" | "cli";

/** One line per limit: steps held by the same budget with different next calls tell it once, as `never` if any can't fit, `short` only if all are. */
function addHold(holds: JobHold[], h: JobHold) {
  const same = holds.find((o) => o.scope === h.scope && (o.scope === "jobLimit" || (h.scope !== "jobLimit" && o.period === h.period && o.name === h.name)));
  if (!same) holds.push({ ...h });
  else if (same.scope !== "jobLimit" && h.scope !== "jobLimit") {
    same.never ||= h.never;
    // Merged by name, so two budgets may meet here: `short` only while every one is, and none `never`.
    if (!h.short || same.never) delete same.short;
  }
}
