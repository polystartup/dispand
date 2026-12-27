import type { PlanWindow } from "@dispand/runner-protocol";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import type { PendingAction } from "../db/jsonb.ts";
import {
  harnesses,
  type JobCause,
  runners,
  runs,
  type RunTrigger,
  stepRuns,
  subscriptionEnrollments,
  subscriptionLimits,
  subscriptionPlanCaps,
  workspaces,
} from "../db/schema.ts";
import { limitHeldStep } from "../engine/discovery.ts";
import { liveEnrollments } from "../runners/enrollments.ts";
import { byHand, PROVIDER } from "../runners/grants.ts";
import { spanEvent } from "../telemetry/index.ts";

// A person's own limit on their own subscription: per window its provider reports, the share at which Dispand starts no
// new turn on it. The provider's figure counts all their use, in Dispand or not. The limit is its subscriber's alone,
// one per CLI: every enrollment of theirs for it, on whichever runner and account, has it. The windows are the account's
// (`identity`): its enrollments share them. Claude's digest names a sign-in, not its account, so each keeps its own.
//
// And a manager's limit on a runner's own login, per CLI (`runners.plan_caps`), on the windows the runner reports for it
// (`runners.plan_limits`): it keeps the rest for people, so it holds only work nobody waits for (`nobodyWaits`).

/** Window key (`windowKey`) to the share, 1 to 99, at which it holds. */
export type PlanCaps = Record<string, number>;

/** What a limit is set on: a window's length, and its model for one model's own (`300`, `10080`, `10080:Opus`). */
export const windowKey = (w: Pick<PlanWindow, "minutes" | "model">) => (w.model === undefined ? String(w.minutes) : `${w.minutes}:${w.model}`);

/** The windows at or past their limit, and the latest of their resets (in milliseconds since the epoch); none: `until` is null. */
export type PlanHolds = { windows: { key: string; cap: number; usedPercent: number; resetsAt: number }[]; until: number | null };

/**
 * The windows that hold: at or past their limit, their reset still ahead. A passed reset is no report any more; one never
 * told would hold for good, so it holds nothing. However old, a report holds until its reset: use only grows inside a window.
 */
export function planHolds(windows: PlanWindow[], caps: PlanCaps, now: Date): PlanHolds {
  const holding = windows.flatMap((w) => {
    const key = windowKey(w);
    const cap = caps[key];
    if (cap === undefined || w.resetsAt === undefined || w.resetsAt <= now.getTime() || w.usedPercent < cap) return [];
    return [{ key, cap, usedPercent: w.usedPercent, resetsAt: w.resetsAt }];
  });
  return { windows: holding, until: holding.length ? Math.max(...holding.map((w) => w.resetsAt)) : null };
}

type Enrollment = Awaited<ReturnType<typeof liveEnrollments>>[number];

/** A provider's windows as its account's runners last reported them, each with when; `reached` and the row's own `reportedAt` from the latest report. */
export type AccountLimits = { windows: (PlanWindow & { reportedAt: string })[]; reached: boolean; reportedAt: string };

/**
 * Each of `live`'s accounts: its windows, per key the latest report across its enrollments (null: none reported yet), and
 * the person's caps for its CLI. `live`: one person's live enrollments in the workspace, every one of the accounts read.
 */
export async function planAccounts(db: Db | Tx, workspaceId: string, userId: string, live: Enrollment[]) {
  const ids = live.map((e) => e.id);
  const reports = ids.length
    ? await db
        .select()
        .from(subscriptionLimits)
        .where(and(eq(subscriptionLimits.userId, userId), inArray(subscriptionLimits.enrollmentId, ids)))
        .orderBy(desc(subscriptionLimits.reportedAt), subscriptionLimits.enrollmentId)
    : [];
  const set = ids.length
    ? await db
        .select()
        .from(subscriptionPlanCaps)
        .where(and(eq(subscriptionPlanCaps.workspaceId, workspaceId), eq(subscriptionPlanCaps.userId, userId)))
    : [];
  return (of: Pick<Enrollment, "harness" | "identity">): { limits: AccountLimits | null; caps: PlanCaps } => {
    const same = (e: Pick<Enrollment, "harness" | "identity">) => e.harness === of.harness && e.identity === of.identity;
    const own = new Set(live.filter(same).map((e) => e.id));
    const rows = reports.filter((r) => own.has(r.enrollmentId));
    const latest = new Map<string, AccountLimits["windows"][number]>();
    for (const r of rows)
      for (const w of r.limits.windows) {
        const reportedAt = w.reportedAt ?? r.reportedAt.toISOString();
        const key = windowKey(w);
        // ISO times in UTC sort as they are.
        if (reportedAt > (latest.get(key)?.reportedAt ?? "")) latest.set(key, { ...w, reportedAt });
      }
    const [last] = rows;
    return {
      limits: last ? { windows: [...latest.values()], reached: last.limits.reached, reportedAt: last.reportedAt.toISOString() } : null,
      caps: set.find((c) => c.harness === of.harness)?.caps ?? {},
    };
  };
}

/** The live enrollment `enrollmentId`, with its workspace; undefined once it ended. */
export async function liveEnrollment(db: Db | Tx, enrollmentId: string) {
  const [place] = await db
    .select({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
    .from(subscriptionEnrollments)
    .innerJoin(workspaces, eq(workspaces.id, subscriptionEnrollments.workspaceId))
    .where(eq(subscriptionEnrollments.id, enrollmentId));
  if (!place) return undefined;
  const [enrollment] = await liveEnrollments(db, place, eq(subscriptionEnrollments.id, enrollmentId));
  return enrollment && { ...enrollment, ...place };
}

/** What holds the enrollment a step is placed on: its account's windows at its subscriber's own limit for that CLI. An ended enrollment: nothing. */
export async function enrollmentHolds(db: Db | Tx, enrollmentId: string, now: Date): Promise<PlanHolds> {
  const e = await liveEnrollment(db, enrollmentId);
  if (!e) return { windows: [], until: null };
  const live = await liveEnrollments(
    db,
    e,
    and(eq(subscriptionEnrollments.userId, e.userId), eq(subscriptionEnrollments.harness, e.harness), eq(subscriptionEnrollments.identity, e.identity)),
  );
  const { limits, caps } = (await planAccounts(db, e.workspaceId, e.userId, live))(e);
  return planHolds(limits?.windows ?? [], caps, now);
}

/** What a step held at a plan limit says of it (`PendingAction.plan`). */
export type PlanHold = NonNullable<PendingAction["plan"]>;

/**
 * What holds the next turn of `runId` on enrollment `enrollmentId`: of the windows at its subscriber's limit, the one
 * that resets last. Null while none is, or while its person let the run, or one that asked for it up its chain of
 * consults, go on past the limit (`runs.plan_override_until`).
 */
export async function planHold(db: Db | Tx, runId: string | null, enrollmentId: string, now = new Date()): Promise<PlanHold | null> {
  const { windows, until } = await enrollmentHolds(db, enrollmentId, now);
  const last = windows.find((w) => w.resetsAt === until);
  // A Job not made yet (null, Take next's pick) has nobody who let it go on past a limit.
  const past = !!last && runId !== null && (await continuedPast(db, runId, now));
  spanEvent("spending.plan_limit", { "dispand.run.id": runId ?? "", "dispand.result": !last ? "passed" : past ? "overridden" : "held" });
  if (!last || past) return null;
  const [e] = await db.select({ harness: subscriptionEnrollments.harness }).from(subscriptionEnrollments).where(eq(subscriptionEnrollments.id, enrollmentId));
  return e ? { harness: e.harness, window: last.key, until: new Date(last.resetsAt).toISOString() } : null;
}

/** The run, then each Job that asked for it up its chain of consults, with until when its person let it go on past plan limits. */
async function* chainOf(db: Db | Tx, runId: string) {
  // Each consult's asker was made before it: the walk ends.
  for (let id: string | undefined = runId; id;) {
    const [run]: { cause: JobCause | null; until: Date | null; source: string; trigger: RunTrigger; conversationId: string | null }[] = await db
      .select({ cause: runs.cause, until: runs.planOverrideUntil, source: runs.source, trigger: runs.trigger, conversationId: runs.conversationId })
      .from(runs)
      .where(eq(runs.id, id));
    yield { id, until: run?.until ?? null, run };
    id = run?.cause?.kind === "consult" ? run.cause.jobId : undefined;
  }
}

async function continuedPast(db: Db | Tx, runId: string, now: Date): Promise<boolean> {
  for await (const { until } of chainOf(db, runId)) if (until && until > now) return true;
  return false;
}

/**
 * Whether nobody waits for `runId`: neither it nor a Job that asked for it up its chain of consults is in a conversation,
 * was started by hand, or was handed a plugin update's conflicts by a person (`startedByHand`).
 */
export async function nobodyWaits(db: Db | Tx, runId: string): Promise<boolean> {
  for await (const { run } of chainOf(db, runId)) if (run && (run.conversationId !== null || byHand(run) || run.cause?.kind === "stem")) return false;
  return true;
}

/**
 * What holds a turn of work nobody waits for on `runner`'s own login for CLI `kind`: of the windows at the manager's
 * limit, the one that resets last. Null while none is, or when the runner's model key serves that CLI.
 */
export function loginHold(
  runner: Pick<typeof runners.$inferSelect, "id" | "clis" | "planLimits" | "planCaps">,
  kind: string,
  now = new Date(),
): PlanHold | null {
  if (kind !== "claude-code" && kind !== "codex") return null;
  if (runner.clis.modelKeys?.includes(PROVIDER[kind])) return null;
  const { windows, until } = planHolds(runner.planLimits[kind]?.windows ?? [], runner.planCaps[kind] ?? {}, now);
  const last = windows.find((w) => w.resetsAt === until);
  return last ? { harness: kind, window: last.key, until: new Date(last.resetsAt).toISOString(), runnerId: runner.id } : null;
}

/**
 * What holds the next turn of a step on the workspace's credential, at its runner's login (`loginHold`): checked before a
 * turn only (`starting`, a start not sent yet, or one it already holds), since a turn under way has no mark of its own.
 */
export async function runnerHold(db: Db | Tx, stepId: string, now: Date, starting: boolean): Promise<PlanHold | null> {
  const [row] = await db
    .select({ step: stepRuns, kind: harnesses.kind, runner: runners })
    .from(stepRuns)
    .innerJoin(harnesses, eq(harnesses.id, stepRuns.harnessId))
    // Where it runs; a step not started yet, where its harness is now.
    .innerJoin(runners, sql`${runners.id} = case when ${stepRuns.status} = 'pending' then ${harnesses.runnerId} else ${stepRuns.runnerId} end`)
    .where(eq(stepRuns.id, stepId));
  if (row?.step.placement?.kind !== "workspace") return null;
  const { status, startDeliveredAt, startInput, pendingAction, runId } = row.step;
  const unsent = status === "pending" || (!startDeliveredAt && startInput === null);
  if (!starting && !unsent && pendingAction?.paused !== "planLimit") return null;
  const hold = loginHold(row.runner, row.kind, now);
  const held = !!hold && (await nobodyWaits(db, runId));
  if (hold) spanEvent("spending.plan_limit", { "dispand.run.id": runId, "dispand.result": held ? "held" : "passed" });
  return held ? hold : null;
}

/** Whether `runId` is `top`, or a consult whose chain goes up to it. */
export async function inChainOf(db: Db | Tx, runId: string, top: string): Promise<boolean> {
  for await (const { id } of chainOf(db, runId)) if (id === top) return true;
  return false;
}

/** The steps marked held at their person's plan limit in `run` and in the consults whose chain goes up to it, each with its mark. */
export async function planHeldIn(db: Db | Tx, run: Pick<typeof runs.$inferSelect, "id" | "workspaceId">) {
  const held = await db
    .select({ stepId: stepRuns.id, runId: stepRuns.runId, plan: sql<PlanHold>`${stepRuns.pendingAction}->'plan'` })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(eq(runs.workspaceId, run.workspaceId), eq(stepRuns.pendingPaused, "planLimit"), limitHeldStep));
  const under: typeof held = [];
  for (const h of held) if (await inChainOf(db, h.runId, run.id)) under.push(h);
  return under;
}

/** What a consult under `run` waits for at its person's plan limit, as its own page says it: of several, the one that resets last. */
export async function consultPlanHold(db: Db | Tx, run: Parameters<typeof planHeldIn>[1]): Promise<PlanHold | undefined> {
  const plans = (await planHeldIn(db, run)).filter((h) => h.runId !== run.id).map((h) => h.plan);
  const last = plans.reduce<PlanHold | undefined>((a, b) => (!a || b.until > a.until ? b : a), undefined);
  return last && { harness: last.harness, window: last.window, until: last.until };
}
