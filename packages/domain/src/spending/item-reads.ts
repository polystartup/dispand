import { and, desc, eq, gt, gte, isNotNull, lt, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { spendingCalls, triggers } from "../db/schema.ts";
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

/**
 * What an open item of a reached budget (but a person's Stem's, which its person alone reads) says
 * now, for `readerId`: the other limits on the same work, each with its state this period, another
 * person's Stem's only as "another limit" (`otherLimits`), in the budget time zone in force; and the
 * trigger spending most.
 */
export async function itemReads(
  db: Db | Tx,
  workspaceId: string,
  readerId: string,
  q: NoticeRow,
  now = new Date(),
): Promise<{ others: OtherLimit[]; topTrigger: TopTrigger | null; timeZone: string } | null> {
  const p = q.payload;
  if (q.status !== "pending" || p.notice !== "reached" || p.scope === "stem") return null;
  return {
    others: await otherLimits(db, workspaceId, readerId, now, await subjectOf(db, q)),
    topTrigger: await topTrigger(db, workspaceId, p),
    // The budget time zone in force now, which the other limits' resets read in.
    timeZone: (await limitsOf(db, workspaceId)).timeZone,
  };
}
