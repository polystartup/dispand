import { and, desc, eq, gt, gte, isNotNull, lt, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runs, spendingCalls, stepRuns, triggers } from "../db/schema.ts";
import { activeRun } from "../engine/discovery.ts";
import { heldByMark } from "./audit.ts";
import { heldBy } from "./holds.ts";
import { type NoticeRow, type ReachedPayload, subjectOf } from "./items.ts";
import { limitsOf } from "./limits.ts";
import { type OtherLimit, otherLimits, spendColumns, spendOf, total } from "./rows.ts";

// What a reached budget's open item says beyond what it was opened with, read at use for its
// reader: every other limit on the same work, and the trigger spending most under it.

/** The trigger that spent most under a reached budget this period, by its name now (the name its Jobs kept once deleted), and how much. */
export type TopTrigger = { name: string; deleted: boolean; spentMicros: number };

/**
 * The trigger whose Jobs spent most this period under the workspace's or an agent's budget: the
 * work of a person's Stem left out, as no one but that person may see it. None for a trigger's
 * budget (it is its own) or when no trigger spent.
 */
async function topTrigger(db: Db | Tx, workspaceId: string, p: ReachedPayload): Promise<TopTrigger | null> {
  if (p.scope !== "workspace" && p.scope !== "agent") return null;
  const [top] = await db
    // By trigger, whatever names its Jobs kept (a rename mid-period splits nothing).
    .select({ triggerId: spendingCalls.triggerId, kept: sql<string | null>`max(${spendingCalls.triggerName})`, ...spendColumns })
    .from(spendingCalls)
    .where(
      and(
        eq(spendingCalls.workspaceId, workspaceId),
        eq(spendingCalls.personal, false),
        eq(spendingCalls.stem, false),
        isNotNull(spendingCalls.triggerId),
        gte(spendingCalls.at, new Date(p.start)),
        lt(spendingCalls.at, new Date(p.end)),
        p.scope === "agent" ? eq(spendingCalls.agentId, p.agentId ?? "") : undefined,
      ),
    )
    .groupBy(spendingCalls.triggerId)
    // A trigger that spent nothing (free models only) isn't spending most.
    .having(gt(sql`sum(${spendingCalls.costMicros})`, 0))
    .orderBy(desc(sql`sum(${spendingCalls.costMicros})`))
    .limit(1);
  if (!top?.triggerId) return null;
  const [live] = await db.select({ name: triggers.name }).from(triggers).where(eq(triggers.id, top.triggerId));
  return { name: live?.name ?? top.kept ?? "", deleted: !live, spentMicros: total(spendOf(top)) };
}

/** How many of the work's held steps are read to tell which other limits hold it too: enough to read the work, few enough to read it at each listing. */
const STEPS_READ = 20;

/** A limit's key, as `heldBy` names the budgets holding a step and `otherLimits` lists them. */
const keyOf = (o: { scope: string; agentId?: string; triggerId?: string; personId?: string }) =>
  o.scope === "agent" ? `agent:${o.agentId}` : o.scope === "trigger" ? `trigger:${o.triggerId}` : o.scope === "stem" ? `stem:${o.personId}` : o.scope;

/**
 * The other budgets holding the work this reached budget holds, by key: for each of its held
 * steps (the first few), every budget with no room for that step's next call, as the gate reads it
 * (`heldBy`).
 */
async function holdingToo(db: Db | Tx, workspaceId: string, p: ReachedPayload, now: Date): Promise<Set<string>> {
  if (p.scope === "stem") return new Set();
  const by =
    p.scope === "workspace"
      ? { scope: "workspace" as const, period: p.period }
      : { scope: p.scope, id: (p.scope === "agent" ? p.agentId : p.triggerId) ?? "", period: p.period };
  const steps = await db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(eq(runs.workspaceId, workspaceId), activeRun, heldByMark(by)))
    .limit(STEPS_READ);
  const keys = new Set<string>();
  for (const { id } of steps) {
    const held = await heldBy(db, id, now);
    if (held?.hold === "budget") for (const b of held.by) keys.add(keyOf(b));
  }
  return keys;
}

/**
 * What an open item of a reached budget (but a person's Stem's, which its person alone reads) says
 * now, for `readerId`: the other limits on the same work, each with its state this period and
 * whether it holds the work this budget holds too (`holds`, as the gate reads it), another person's
 * Stem's only as "another limit" (`otherLimits`), in the budget time zone in force; and the trigger
 * spending most.
 */
export async function itemReads(
  db: Db | Tx,
  workspaceId: string,
  readerId: string,
  q: NoticeRow,
  now = new Date(),
): Promise<{ others: (OtherLimit & { holds: boolean })[]; topTrigger: TopTrigger | null; timeZone: string } | null> {
  const p = q.payload;
  if (q.status !== "pending" || p.notice !== "reached" || p.scope === "stem") return null;
  const holding = await holdingToo(db, workspaceId, p, now);
  // Another person's Stem's, folded into "another limit", holds it when any such Stem's does.
  const others = (await otherLimits(db, workspaceId, readerId, now, await subjectOf(db, q))).map((o) => ({
    ...o,
    holds:
      o.scope === "another"
        ? [...holding].some((k) => k.startsWith("stem:") && k !== `stem:${readerId}`)
        : holding.has(keyOf(o.scope === "stem" ? { scope: "stem", personId: readerId } : o)),
  }));
  return {
    others,
    topTrigger: await topTrigger(db, workspaceId, p),
    // The budget time zone in force now, which the other limits' resets read in.
    timeZone: (await limitsOf(db, workspaceId)).timeZone,
  };
}
