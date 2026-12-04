import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { harnesses, roots, runs, spendingCalls, stepRuns, user } from "../db/schema.ts";
import { CLOUD_KINDS, type CloudKind } from "../harnesses/model.ts";
import { pausedFor } from "../engine/views.ts";
import { heldBy } from "./holds.ts";
import { toldOf } from "./items.ts";
import { limitsOf } from "./limits.ts";
import { jobCost } from "./reads.ts";
import { priceOf } from "./prices.ts";
import { jobLimitOf } from "./reservations.ts";
import { type Reader, spendColumns, spendOf, type Spend } from "./rows.ts";
import { agentNameOf, exceeds } from "./scopes.ts";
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
      scope: "workspace" | "agent" | "trigger" | "stem";
      period: "day" | "month";
      name: string | null;
      cents: number;
      resetsAt: Date;
      never: boolean;
      /** Whom its Inbox item went to (a person's Stem's goes to its person: none told here), and whether they chose to wait. */
      told: { name: string | null; waited: boolean } | null;
      /** The agent's or trigger's id, for a top-up; and what the budget holds, as counts of the work the reader may read. */
      id: string | null;
      waiting: Waiting | null;
    }
  | { scope: "jobLimit"; cents: number };

/**
 * Each run's spend by kind (a person's own subscription costs nothing) and whether it is paused: at
 * its root's checkpoint, or a step paused as its page tells it (`pausedFor`). For runs the caller
 * already found readable.
 */
export async function runMarks(db: Db | Tx, runIds: string[]) {
  const marks = new Map<string, { spend: Spend; paused: "checkpoint" | "step" | null }>();
  if (runIds.length === 0) return marks;
  const spent = await db
    .select({ runId: spendingCalls.runId, ...spendColumns })
    .from(spendingCalls)
    .where(and(inArray(spendingCalls.runId, runIds), eq(spendingCalls.personal, false)))
    .groupBy(spendingCalls.runId);
  const atCheckpoint = await db
    .select({ id: runs.id })
    .from(runs)
    .innerJoin(roots, eq(roots.id, runs.rootId))
    .where(and(inArray(runs.id, runIds), isNull(runs.finishedAt), eq(roots.state, "paused")));
  const steps = await db
    .select({ runId: stepRuns.runId, status: stepRuns.status, pendingAction: stepRuns.pendingAction, working: stepRuns.working, queuedAt: stepRuns.queuedAt })
    .from(stepRuns)
    .where(and(inArray(stepRuns.runId, runIds), sql`${stepRuns.pendingAction}->>'paused' is not null`));
  const checkpoint = new Set(atCheckpoint.map((r) => r.id));
  const paused = new Set(steps.filter((s) => pausedFor(s)).map((s) => s.runId));
  const spend = new Map(spent.map((r) => [r.runId, spendOf(r)]));
  for (const id of runIds)
    marks.set(id, {
      spend: spend.get(id) ?? { estimatedMicros: 0, subscriptionMicros: 0 },
      paused: checkpoint.has(id) ? "checkpoint" : paused.has(id) ? "step" : null,
    });
  return marks;
}

/**
 * A Job's spend for its page (`jobCost`, then by step), whose personal subscription it ran on (the
 * reader's own, or its subscriber's name; a deleted person's has none), whether it is paused, and the limits holding it now, once each: the reader may open
 * the run, so every limit on its work is theirs to read (another person's Stem's Job isn't found).
 */
export async function jobSpending(db: Db | Tx, workspaceId: string, runId: string, reader: Reader, now = new Date()) {
  const cost = await jobCost(db, workspaceId, runId, reader.readable);
  if (!cost) return null;
  const bySteps = await db
    .select({ stepRunId: spendingCalls.stepRunId, sizeEstimated: sql<boolean>`bool_or(${spendingCalls.estimated})`, ...spendColumns })
    .from(spendingCalls)
    .where(and(eq(spendingCalls.workspaceId, workspaceId), eq(spendingCalls.runId, runId), eq(spendingCalls.personal, false)))
    .groupBy(spendingCalls.stepRunId);
  const steps = await db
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
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.harnessId)));
  const actorId = steps.map((s) => (s.placement?.kind === "personal" ? s.placement.actorId : null)).find(Boolean);
  const [subscriber] = actorId && actorId !== reader.id ? await db.select({ name: user.name }).from(user).where(eq(user.id, actorId)) : [];
  const subscription = !actorId ? null : actorId === reader.id ? { yours: true as const } : { yours: false as const, name: subscriber?.name ?? null };
  const holds: JobHold[] = [];
  // Each paused step's own limits, for its line on a workflow run's page.
  const held: { stepRunId: string; holds: JobHold[]; unpriced: boolean }[] = [];
  // What each budget holds, read once whatever number of its steps it holds.
  const counted = new Map<string, Promise<Waiting>>();
  const waiting = (by: Parameters<typeof waitingCounts>[2] & object) => {
    const key = JSON.stringify(by);
    if (!counted.has(key)) counted.set(key, waitingCounts(db, workspaceId, by, reader));
    return counted.get(key)!;
  };
  // Whom a budget's item went to, and whether they chose to wait (`toldOf`).
  const told = async (by: Parameters<typeof toldOf>[2]) => {
    const item = await toldOf(db, workspaceId, by, now);
    return item && { name: item.name, waited: item.answer?.action === "waited" };
  };
  for (const s of steps) {
    const paused = pausedFor(s);
    if (paused !== "budget" && paused !== "jobLimit") continue;
    const own: JobHold[] = [];
    const by = await heldBy(db, s.id, now);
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
          told:
            b.scope === "stem"
              ? null
              : await told({
                  scope: b.scope,
                  ...(b.scope === "workspace" ? {} : { id: b.scope === "agent" ? b.agentId : b.triggerId }),
                  period: b.budget.period,
                }),
          id: b.scope === "agent" ? b.agentId : b.scope === "trigger" ? b.triggerId : null,
          waiting:
            b.scope === "stem"
              ? null
              : await waiting({
                  scope: b.scope,
                  ...(b.scope === "agent" ? { id: b.agentId } : b.scope === "trigger" ? { id: b.triggerId } : {}),
                  period: b.budget.period,
                }),
        });
    // Its held call's model has no price, read at use: it counts at the dearest rates until a manager prices it.
    const call = s.pendingAction?.call;
    const cloud = (CLOUD_KINDS as readonly string[]).includes(s.kind ?? "") ? (s.kind as CloudKind) : null;
    const unpriced = by?.hold === "budget" && !!call && !!cloud && !!(await priceOf(db, { id: s.harnessId!, kind: cloud }, call.model)).notSet;
    if (own.length) held.push({ stepRunId: s.id, holds: own, unpriced });
    for (const h of own) addHold(holds, h);
  }
  const marks = (await runMarks(db, [runId])).get(runId)!;
  return {
    ...cost,
    steps: bySteps.map((s) => ({ stepRunId: s.stepRunId, spend: spendOf(s), sizeEstimated: s.sizeEstimated })),
    subscription,
    paused: marks.paused,
    holds,
    held,
    unpriced: held.some((h) => h.unpriced),
    timeZone: (await limitsOf(db, workspaceId)).timeZone,
  };
}

/** One line per limit: steps held by the same budget with different next calls tell it once, as `never` if any can't fit. */
function addHold(holds: JobHold[], h: JobHold) {
  const same = holds.find((o) => o.scope === h.scope && (o.scope === "jobLimit" || (h.scope !== "jobLimit" && o.period === h.period && o.name === h.name)));
  if (!same) holds.push({ ...h });
  else if (same.scope !== "jobLimit" && h.scope !== "jobLimit") same.never ||= h.never;
}
