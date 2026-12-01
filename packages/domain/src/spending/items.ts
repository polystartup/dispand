import { and, eq, exists, isNotNull, not, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { organizations, questions, runs, spending, spendingLimits, stepRuns, workspaces } from "../db/schema.ts";
import { eachScope, inScope, SYSTEM } from "../db/scope.ts";
import { orgOwner } from "../engine/routing.ts";
import type { StoredQuestion } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import { authorize } from "../workspace/authorize.ts";
import { workspaceMonth } from "./holds.ts";
import { limitsOf } from "./limits.ts";
import { lockedZone } from "./periods.ts";
import { periodState } from "./scopes.ts";
import { workspaceSpending } from "./settings.ts";

// The Inbox's items about spending: rows of the Inbox's one store (`questions`) with no run, each
// hanging on the spending row of the budget and period it is about, written at runtime in its
// workspace's scope, so it outlives every Job and goes with its row.

const counts = meter("engine");

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;
/** Millionths of a dollar as whole cents, rounded up: a spend is never told below what it was. */
const toCents = (micros: number) => Math.ceil(micros / MICROS_PER_CENT);

/**
 * What a notice says, as it was when it opened. `upgrade`: the workspace now has a monthly budget
 * and a limit per Job. `warned`: its month passed 80% of its budget, with the month's instants and
 * the budget time zone they are told in, and its spend by kind.
 */
export type NoticePayload =
  | { kind: "notice"; notice: "upgrade"; budgetCents: number; jobLimitCents: number }
  | {
      kind: "notice";
      notice: "warned";
      start: string;
      end: string;
      timeZone: string;
      limitCents: number;
      estimatedMicros: number;
      subscriptionMicros: number;
    };

/** How a person closed a notice. */
export type NoticeAnswer = { kind: "notice"; action: "acknowledged" };

/** A notice as stored: no run, and a notice's payload and answer. */
export type NoticeRow = Omit<StoredQuestion, "payload" | "answer"> & { kind: "notice"; payload: NoticePayload; answer: NoticeAnswer | null };
export const isNotice = (q: StoredQuestion): q is NoticeRow => q.kind === "notice";

/** A notice as the Inbox lists it: what it says, and who closed it and when. */
export function noticeView(q: NoticeRow) {
  const { id, status, payload, answer, createdAt, answeredAt, answeredBy } = q;
  return { id, kind: q.kind, status, notice: payload, answer, createdAt, answeredAt, answeredBy };
}

/** Where a workspace budget's items go: whoever last set it, while they manage the workspace; else the organization's owner. */
export async function budgetRecipient(tx: Tx, workspaceId: string): Promise<string | null> {
  const [ws] = await tx
    .select({ organizationId: workspaces.organizationId, setBy: spendingLimits.setBy })
    .from(workspaces)
    .leftJoin(spendingLimits, and(eq(spendingLimits.workspaceId, workspaces.id), eq(spendingLimits.kind, "budget"), eq(spendingLimits.scope, "workspace")))
    .where(eq(workspaces.id, workspaceId));
  if (!ws) return null;
  const role = ws.setBy ? await authorize(tx, ws.setBy, ws.organizationId, workspaceId) : null;
  return role === "manager" || role === "owner" ? ws.setBy : orgOwner(tx, ws.organizationId);
}

/** Opens `payload` as a notice on spending row `spendingId`, to the budget's recipient: never pushed. */
async function openNotice(tx: Tx, workspaceId: string, spendingId: string, payload: NoticePayload): Promise<string | null> {
  const addressee = await budgetRecipient(tx, workspaceId);
  if (!addressee) return null;
  const id = newId("q");
  await tx
    .insert(questions)
    .values({ id, ownerId: addressee, addresseeId: addressee, spendingId, placement: "notifications", kind: "notice", payload, status: "pending" });
  counts.counter("dispand.questions.opened").add(1, { "dispand.question.kind": "notice" });
  emitLog("spending", "info", "notice opened", { "dispand.question.id": id });
  return id;
}

/** A notice of `notice` on any spending row of the workspace. */
const noticeOf = (notice: NoticePayload["notice"], spendingId?: ReturnType<typeof sql>) =>
  and(
    eq(questions.kind, "notice"),
    sql`${questions.payload}->>'notice' = ${notice}`,
    spendingId ?? sql`${questions.spendingId} in (select ${spending.id} from ${spending} where ${spending.workspaceId} = ${workspaces.id})`,
  );

/**
 * Upgraded workspaces still to be told of their budget: counted from `budgets_since`, which only
 * the workspaces that existed when budgets came have; whose budget no person set or removed; with
 * no upgrade notice yet; and only within their organization's Audit retention of the upgrade, since
 * a closed notice goes with its spending row after that (`audit/sweep.ts`) and must not open again.
 */
const toBeTold = (now: Date) =>
  and(
    isNotNull(workspaces.budgetsSince),
    sql`${workspaces.budgetsSince} > ${now.toISOString()}::timestamptz - make_interval(days => ${organizations.auditRetentionDays})`,
    not(
      exists(
        sql`(select 1 from ${spendingLimits} where ${spendingLimits.workspaceId} = ${workspaces.id} and ${spendingLimits.kind} = 'budget' and ${spendingLimits.scope} = 'workspace')`,
      ),
    ),
  );

/** The upgraded workspaces `toBeTold`, under SYSTEM by ids and times only; in a workspace's scope (`told`), those with no upgrade notice yet. */
const upgraded = (db: Db | Tx, now: Date, { told = true, workspaceId }: { told?: boolean; workspaceId?: string } = {}) =>
  db
    .select({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
    .from(workspaces)
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .where(
      and(
        toBeTold(now),
        told ? not(exists(sql`(select 1 from ${questions} where ${noticeOf("upgrade")})`)) : undefined,
        workspaceId ? eq(workspaces.id, workspaceId) : undefined,
      ),
    );

/**
 * Tells each upgraded workspace, once, that it now has a monthly budget and a limit per Job: one
 * notice, never pushed, to its budget's recipient, naming the amounts in force then. Run at boot,
 * per workspace (`eachScope`), found under SYSTEM from ids and times only. A workspace made later
 * is asked for its budget where it starts spending instead.
 */
export async function openUpgradeNotices(db: Db, now = new Date()): Promise<number> {
  let opened = 0;
  await eachScope(
    db,
    (db) => inScope(SYSTEM, () => upgraded(db, now, { told: false })),
    async () => {
      for (const { workspaceId } of await upgraded(db, now)) {
        await db.transaction(async (tx) => {
          const zone = await lockedZone(tx, workspaceId);
          const limits = await limitsOf(tx, workspaceId);
          if (!limits.budget) return;
          // The month's row, made when missing and locked: two boots can't both open it.
          const row = await periodState(tx, workspaceId, { scope: "workspace", budget: limits.budget }, { zone, now, lock: true });
          // Read again under that lock: another boot may have told it meanwhile.
          if ((await upgraded(tx, now, { workspaceId })).length === 0) return;
          const payload = { kind: "notice", notice: "upgrade", budgetCents: limits.budget.cents, jobLimitCents: limits.jobLimitCents } as const;
          const id = await openNotice(tx, workspaceId, row.id!, payload);
          if (!id) return;
          await recordAudit(tx, {
            workspaceId,
            ownerId: null,
            actor: { type: "scheduler" },
            action: "question.asked",
            resource: { type: "question", id },
            details: { questionKind: "notice", scope: "workspace" },
          });
          opened++;
        });
      }
    },
  );
  return opened;
}

/** `openWarned` for the workspace of the step a call was recorded for (`spending/ledger.ts`); none once its run is gone. */
export async function openWarnedFor(db: Db, stepRunId: string): Promise<boolean> {
  const [run] = await db
    .select({ workspaceId: runs.workspaceId })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(eq(stepRuns.id, stepRunId));
  return run ? openWarned(db, run.workspaceId) : false;
}

/**
 * Tells the workspace's budget recipient, once a month, that its month passed 80% of its budget:
 * one notice, never pushed, with the month's spend by kind, and `budget.warned`. Read after a call
 * was recorded, from the month as its budget sees it now, so a call recorded late never warns about
 * a month gone, and a failure here leaves the call counted and is tried again on the next one.
 * Agent and trigger budgets send none.
 */
export async function openWarned(db: Db, workspaceId: string, now = new Date()): Promise<boolean> {
  // Past 80% of its limit, whatever else tells of the month: its sentence holds past 100% too.
  const warns = (m: { settledMicros: number; limitMicros: number | null }) => m.limitMicros !== null && m.settledMicros * 5 >= m.limitMicros * 4;
  const month = await workspaceMonth(db, workspaceId, now);
  if (!warns(month) || month.spendingId === null) return false;
  const spendingId = month.spendingId;
  const told = async (q: Db | Tx) =>
    (
      await q
        .select({ id: questions.id })
        .from(questions)
        .where(noticeOf("warned", sql`${questions.spendingId} = ${spendingId}`))
    ).length > 0;
  // Told this month already: every later call stops here, taking no lock.
  if (await told(db)) return false;
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ id: spending.id }).from(spending).where(eq(spending.id, spendingId)).for("update");
    if (!row || (await told(tx))) return false;
    // Read again under the lock: a raise, a removal or a top-up committed meanwhile may have moved it out of 80%.
    const read = await workspaceSpending(tx, workspaceId, now);
    if (!warns({ settledMicros: read.month.spentMicros, limitMicros: read.month.limitMicros }) || read.month.limitMicros === null) return false;
    const { start, end, limitMicros, estimatedMicros, subscriptionMicros, spentMicros } = read.month;
    const payload = {
      kind: "notice",
      notice: "warned",
      start: start.toISOString(),
      end: end.toISOString(),
      timeZone: read.timeZone,
      limitCents: toCents(limitMicros),
      estimatedMicros,
      subscriptionMicros,
    } as const;
    if (!(await openNotice(tx, workspaceId, spendingId, payload))) return false;
    await recordAudit(tx, {
      workspaceId,
      ownerId: null,
      actor: { type: "scheduler" },
      action: "budget.warned",
      resource: { type: "budget" },
      details: { scope: "workspace", period: "month", limit: toCents(limitMicros), spent: toCents(spentMicros), subscriptionUse: toCents(subscriptionMicros) },
    });
    return true;
  });
}

/**
 * Closes a pending notice of `workspaceId` addressed to `userId` as acknowledged, the person as its
 * Audit actor: false when there is none (another's, another workspace's, closed already).
 */
export async function acknowledgeNotice(tx: Tx, workspaceId: string, questionId: string, userId: string): Promise<boolean> {
  const answer: NoticeAnswer = { kind: "notice", action: "acknowledged" };
  const [closed] = await tx
    .update(questions)
    .set({ status: "answered", answer, answeredAt: new Date(), answeredBy: { type: "user", userId } })
    .where(
      and(
        eq(questions.id, questionId),
        eq(questions.kind, "notice"),
        eq(questions.status, "pending"),
        eq(questions.addresseeId, userId),
        sql`${questions.spendingId} in (select ${spending.id} from ${spending} where ${spending.workspaceId} = ${workspaceId})`,
      ),
    )
    .returning({ id: questions.id });
  if (!closed) return false;
  await recordAudit(tx, {
    workspaceId,
    ownerId: userId,
    actor: { type: "user", userId },
    action: "question.answered",
    resource: { type: "question", id: closed.id },
    details: { questionKind: "notice", decision: "acknowledged", answeredBy: "person" },
  });
  counts
    .counter("dispand.questions.answered")
    .add(1, { "dispand.question.kind": "notice", "dispand.answer.decision": "acknowledged", "dispand.answer.by": "person" });
  return true;
}
