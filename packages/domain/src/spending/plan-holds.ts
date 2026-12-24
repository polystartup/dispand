import type { PlanWindow } from "@dispand/runner-protocol";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { subscriptionEnrollments, subscriptionLimits, subscriptionPlanCaps, workspaces } from "../db/schema.ts";
import { liveEnrollments } from "../runners/enrollments.ts";

// A person's own limit on their own subscription: per window its provider reports, the share at which Dispand starts no
// new turn on it. The provider's figure counts all their use, in Dispand or not. The limit is its subscriber's alone,
// one per CLI: every enrollment of theirs for it, on whichever runner and account, has it. The windows are the account's
// (`identity`): its enrollments share them. Claude's digest names a sign-in, not its account, so each keeps its own.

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
