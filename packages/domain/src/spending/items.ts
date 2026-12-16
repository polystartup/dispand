import { and, desc, eq, exists, gt, isNotNull, isNull, not, type SQL, sql } from "drizzle-orm";
import type { AuditDetails } from "../audit/model.ts";
import { type AuditEntry, recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  type AnsweredBy,
  type BudgetPeriod,
  organizations,
  questions,
  runs,
  spending,
  spendingLimits,
  stepRuns,
  triggers,
  user,
  workspaces,
} from "../db/schema.ts";
import { eachScope, inScope, SYSTEM } from "../db/scope.ts";
import { orgOwner } from "../engine/routing.ts";
import type { StoredQuestion } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { emitLog, meter, untraced } from "../telemetry/index.ts";
import { readableRun } from "../workspace/access.ts";
import { authorize } from "../workspace/authorize.ts";
import { workspaceMonth } from "./holds.ts";
import { agentLimitsOf, type Budget, limitsOf, triggerLimitsOf } from "./limits.ts";
import { lockedZone, periodOf } from "./periods.ts";
import { agentNameOf, type Applying, periodState, type Subject } from "./scopes.ts";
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
    }
  | ReachedPayload
  | JobLimitPayload;

/**
 * Jobs held at their limit per Job (`jobLimit`, `spending/job-items.ts`): their source (the trigger
 * they keep, by its name then; a workflow run; or the Job), and when it opened. Which Jobs, their
 * spend and limit are read at use, for each reader.
 */
export type JobLimitPayload = {
  kind: "notice";
  notice: "jobLimit";
  source: { kind: "trigger"; triggerId: string; name?: string } | { kind: "workflowRun" | "job"; runId: string };
  /** The agent its first Job runs, by its name then: what its push names. */
  agentName?: string;
  openedAt: string;
};

/**
 * A budget reached in its period (`reached`): whose (an agent's by its id and its name then, a
 * trigger's by its id, its name and its agent's name then), its period's instants and time zone,
 * and, but on a person's Stem's item, which tells its person no amount: the limit (a top-up of the
 * period added), the spend by kind and what the next call could cost.
 */
export type ReachedPayload = {
  kind: "notice";
  notice: "reached";
  scope: "workspace" | "agent" | "trigger" | "stem";
  period: BudgetPeriod;
  agentId?: string;
  triggerId?: string;
  name?: string;
  agentName?: string;
  start: string;
  end: string;
  timeZone: string;
  reachedAt: string;
  /** The budget's amount when it was reached, a setting everyone in the workspace reads: a raise past it closes the item. */
  budgetCents: number;
  amounts?: { limitCents: number; estimatedMicros: number; subscriptionMicros: number; reserveMicros: number | null };
  /**
   * Opened again after its item closed, because a person's own chat or button Job paused at it
   * since (`kind`, `since`): once per person and period, kept by `for`, which no reader is shown.
   * `private`: a conversation its addressee can't read, of which they learn nothing else.
   */
  reopened?: { kind: "chat" | "job" | "private"; since: string; for?: string };
};

/**
 * How a notice was closed: acknowledged; a reached budget's item waited for its reset, muted (an
 * agent's or a trigger's: waited, and no item for that budget until `until`, its month's end in the
 * budget time zone), topped up (`cents`, this period only), let go on by a raise or a removal
 * (`cents` and `period` of the budget then, none once removed; by whom in `answeredBy`), or gone on
 * at its reset.
 */
export type NoticeAnswer =
  | { kind: "notice"; action: "acknowledged" }
  | { kind: "notice"; action: "waited" }
  | { kind: "notice"; action: "muted"; until: string }
  | { kind: "notice"; action: "topped-up"; cents: number }
  | { kind: "notice"; action: "raised"; budget: Budget | null }
  | { kind: "notice"; action: "reset" }
  // A limit-per-Job item: its last Jobs let go on (each up to `cents`), stopped, or released (no limit per Job holds them any more).
  | { kind: "notice"; action: "let-go-on"; cents: number }
  | { kind: "notice"; action: "stopped" }
  | { kind: "notice"; action: "released" };

/** A notice as stored: no run, and a notice's payload and answer. */
export type NoticeRow = Omit<StoredQuestion, "payload" | "answer"> & { kind: "notice"; payload: NoticePayload; answer: NoticeAnswer | null };
export const isNotice = (q: StoredQuestion): q is NoticeRow => q.kind === "notice";

/** A notice as the Inbox lists it: what it says (but whose work reopened it), and who closed it and when. */
export function noticeView(q: NoticeRow) {
  const { id, status, payload, answer, createdAt, answeredAt, answeredBy } = q;
  let notice: NoticePayload = payload;
  if (payload.notice === "reached" && payload.reopened) notice = { ...payload, reopened: { kind: payload.reopened.kind, since: payload.reopened.since } };
  return { id, kind: q.kind, status, notice, answer, createdAt, answeredAt, answeredBy };
}

/** The `spending_limits` row of `subject`'s budget, in its workspace. */
const limitOf = (subject: Subject) =>
  and(
    eq(spendingLimits.kind, "budget"),
    eq(spendingLimits.scope, subject.scope),
    subject.scope === "agent" ? eq(spendingLimits.agentId, subject.agentId) : isNull(spendingLimits.agentId),
    subject.scope === "trigger" ? eq(spendingLimits.triggerId, subject.triggerId) : isNull(spendingLimits.triggerId),
  );

/**
 * Where a budget's items go, read at use: a person's Stem's to that person while they may open the
 * workspace; any other to whoever last set it while they manage the workspace, else the organization's owner.
 */
export async function budgetRecipient(db: Db | Tx, workspaceId: string, subject: Subject = { scope: "workspace" }): Promise<string | null> {
  const [ws] = await db
    .select({ organizationId: workspaces.organizationId, setBy: spendingLimits.setBy })
    .from(workspaces)
    .leftJoin(spendingLimits, and(eq(spendingLimits.workspaceId, workspaces.id), limitOf(subject)))
    .where(eq(workspaces.id, workspaceId));
  if (!ws) return null;
  if (subject.scope === "stem") return (await authorize(db, subject.personId, ws.organizationId, workspaceId)) ? subject.personId : null;
  const role = ws.setBy ? await authorize(db, ws.setBy, ws.organizationId, workspaceId) : null;
  return role === "manager" || role === "owner" ? ws.setBy : orgOwner(db, ws.organizationId);
}

/**
 * Whether `userId` still holds the role a notice about `subject`'s budget reached them by, read at
 * use: a person's Stem's, that person while in the workspace; any other, a manager of it or the owner.
 */
async function mayAnswer(db: Db | Tx, workspaceId: string, subject: Subject, userId: string): Promise<boolean> {
  const [ws] = await db.select({ organizationId: workspaces.organizationId }).from(workspaces).where(eq(workspaces.id, workspaceId));
  const role = ws ? await authorize(db, userId, ws.organizationId, workspaceId) : null;
  return subject.scope === "stem" ? subject.personId === userId && role !== null : role === "manager" || role === "owner";
}

/** Whose budget a notice is about: a reached budget's subject (a person's Stem's by its spending row), else the workspace's. */
export async function subjectOf(db: Db | Tx, q: Pick<NoticeRow, "payload" | "spendingId">): Promise<Subject> {
  const p = q.payload;
  if (p.notice !== "reached" || p.scope === "workspace") return { scope: "workspace" };
  if (p.scope === "agent") return { scope: "agent", agentId: p.agentId! };
  if (p.scope === "trigger") return { scope: "trigger", triggerId: p.triggerId!, name: p.name ?? null };
  const [row] = await db.select({ personId: spending.personId }).from(spending).where(eq(spending.id, q.spendingId!));
  return { scope: "stem", personId: row?.personId ?? "" };
}

/** Opens `payload` as a notice on spending row `spendingId`, to the recipient of `subject`'s budget. */
async function openNotice(
  tx: Tx,
  workspaceId: string,
  spendingId: string,
  payload: NoticePayload,
  { subject, to }: { subject?: Subject; to?: string } = {},
): Promise<string | null> {
  const addressee = to ?? (await budgetRecipient(tx, workspaceId, subject));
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

/** The pending notices of a workspace, of `notice` when given, and matching `also`. */
const pendingOf = (db: Db | Tx, workspaceId: string, notice?: NoticePayload["notice"], also?: SQL) =>
  db
    .select()
    .from(questions)
    .where(
      and(
        eq(questions.kind, "notice"),
        eq(questions.status, "pending"),
        notice ? sql`${questions.payload}->>'notice' = ${notice}` : undefined,
        also,
        sql`${questions.spendingId} in (select ${spending.id} from ${spending} where ${spending.workspaceId} = ${workspaceId})`,
      ),
    );

/** Closes pending notice `id` with `answer`, by `by`, `at` (now by default): false when it was closed meanwhile. */
async function close(db: Db | Tx, id: string, answer: NoticeAnswer, by: AnsweredBy, at = new Date()): Promise<boolean> {
  const [closed] = await db
    .update(questions)
    .set({ status: "answered", answer, answeredAt: at, answeredBy: by })
    .where(and(eq(questions.id, id), eq(questions.status, "pending")))
    .returning({ id: questions.id });
  if (closed)
    counts
      .counter("dispand.questions.answered")
      .add(1, { "dispand.question.kind": "notice", "dispand.answer.decision": answer.action, "dispand.answer.by": by.type === "user" ? "person" : "nobody" });
  return !!closed;
}

/**
 * Closes a pending notice of `workspaceId` addressed to `userId`, the person as its Audit actor: an
 * upgrade or 80% notice as acknowledged, a reached budget's item as waited for its reset. Checked at
 * use: only whoever it goes to now, so one who lost the role it reached them by can't. False when
 * there is none (another's, another workspace's, closed already).
 */
export async function acknowledgeNotice(tx: Tx, workspaceId: string, questionId: string, userId: string): Promise<boolean> {
  const [q] = (await pendingOf(tx, workspaceId, undefined, and(eq(questions.id, questionId), eq(questions.addresseeId, userId))).for("update")).filter(
    isNotice,
  );
  // A limit-per-Job item is answered only by letting its Jobs go on or stopping them (`spending/job-items.ts`).
  if (!q || q.payload.notice === "jobLimit") return false;
  const subject = await subjectOf(tx, q);
  if (!(await mayAnswer(tx, workspaceId, subject, userId))) return false;
  const p = q.payload;
  if (p.notice !== "reached") {
    await close(tx, q.id, { kind: "notice", action: "acknowledged" }, { type: "user", userId });
    await recordAudit(tx, {
      workspaceId,
      ownerId: userId,
      actor: { type: "user", userId },
      action: "question.answered",
      resource: { type: "question", id: q.id },
      details: { questionKind: "notice", decision: "acknowledged", answeredBy: "person" },
    });
    return true;
  }
  await close(tx, q.id, { kind: "notice", action: "waited" }, { type: "user", userId });
  await recordAudit(tx, answered(workspaceId, subject, p.period, userId, { answer: "waited" }));
  return true;
}

/** `budget.answered` about `subject`'s budget, by `userId`: a person's Stem's by the `stem` actor, naming no one. */
const answered = (workspaceId: string, subject: Subject, period: BudgetPeriod, userId: string, details: AuditDetails): AuditEntry => ({
  workspaceId,
  ownerId: subject.scope === "stem" ? null : userId,
  actor: subject.scope === "stem" ? { type: "stem" } : { type: "user", userId },
  agentId: subject.scope === "agent" ? subject.agentId : null,
  action: "budget.answered",
  resource: { type: "budget" },
  // A trigger's budget is named by its trigger, as its other Audit rows name it.
  details: { scope: subject.scope, ...(subject.scope === "trigger" ? { triggerId: subject.triggerId } : {}), period, ...details },
});

/** `subject`'s budget in force now: none once removed (a workspace's, an agent's or a trigger's). */
export async function budgetOf(db: Db | Tx, workspaceId: string, subject: Subject, now = new Date()): Promise<Budget | null> {
  if (subject.scope === "agent") return (await agentLimitsOf(db, workspaceId, subject.agentId)).budget;
  if (subject.scope === "trigger") return (await triggerLimitsOf(db, workspaceId, subject.triggerId, now)).budget;
  const limits = await limitsOf(db, workspaceId);
  return subject.scope === "stem" ? limits.stem : limits.budget;
}

/** A trigger's agent, by its name now, for its budget's item: none once the trigger is gone (its budget outlives it). */
async function triggerAgentName(db: Db | Tx, triggerId: string): Promise<{ agentName?: string }> {
  const [row] = await db.select({ name: agents.name }).from(triggers).innerJoin(agents, eq(agents.id, triggers.agentId)).where(eq(triggers.id, triggerId));
  return row ? { agentName: row.name } : {};
}

/** The reached budget's items on spending row `spendingId`, the latest first. */
const itemsOn = (db: Db | Tx, spendingId: string) =>
  db
    .select({ id: questions.id, status: questions.status, payload: questions.payload })
    .from(questions)
    .where(noticeOf("reached", sql`${questions.spendingId} = ${spendingId}`))
    .orderBy(desc(questions.createdAt));

/** The spending rows of `subject`'s budget, in its workspace. */
const rowsOf = (subject: Subject) =>
  and(
    eq(spending.scope, subject.scope),
    subject.scope === "agent" ? eq(spending.agentId, subject.agentId) : isNull(spending.agentId),
    subject.scope === "trigger" ? eq(spending.triggerId, subject.triggerId) : isNull(spending.triggerId),
    subject.scope === "stem" ? eq(spending.personId, subject.personId) : isNull(spending.personId),
  );

/** Whether a person muted `subject`'s budget's items until after `now`: its later reaches open none, told only in the Audit and on Settings › Spending. */
async function muted(db: Db | Tx, workspaceId: string, subject: Subject, now: Date): Promise<boolean> {
  if (subject.scope !== "agent" && subject.scope !== "trigger") return false;
  const [row] = await db
    .select({ id: questions.id })
    .from(questions)
    .innerJoin(spending, eq(spending.id, questions.spendingId))
    .where(
      and(
        eq(spending.workspaceId, workspaceId),
        rowsOf(subject),
        eq(questions.kind, "notice"),
        sql`${questions.answer}->>'action' = 'muted' and (${questions.answer}->>'until')::timestamptz > ${now.toISOString()}::timestamptz`,
      ),
    )
    .limit(1);
  return !!row;
}

/** A budget's period as a reach tells it: its row, instants, limit and spend, what the next call could cost, and when the period was first told reached. */
type Reach = {
  spendingId: string;
  start: Date;
  end: Date;
  limitMicros: number;
  settledMicros: number;
  subscriptionMicros: number;
  needMicros: number | null;
  reachedAt: Date | null;
};

/**
 * Opens the item of budget `b`, reached in its period: to its recipient, pushed once
 * (`push/sender.ts`). A pending one already tells it (it grows), and a muted budget opens none. Its
 * words say that its work goes on at the reset under the same budget, whether or not anyone
 * answers. Called as the reach is told (`recordReached`): once per period, and again once a top-up
 * or a raise let its item go (`rearm`).
 */
export async function openReached(
  tx: Tx,
  workspaceId: string,
  b: Applying,
  r: Reach,
  { now = new Date(), reopened, to }: { now?: Date; reopened?: ReachedPayload["reopened"]; to?: string } = {},
): Promise<string | null> {
  // One still open grows; one from before a raise (a smaller budget) closes as raised, and this reach opens its own.
  for (const open of (await itemsOn(tx, r.spendingId)).filter((i) => i.status === "pending")) {
    if ((open.payload as ReachedPayload).budgetCents >= b.budget.cents) return null;
    const [limit] = await tx
      .select({ setBy: spendingLimits.setBy })
      .from(spendingLimits)
      .where(and(eq(spendingLimits.workspaceId, workspaceId), limitOf(b)));
    const by: AnsweredBy = limit?.setBy ? { type: "user", userId: limit.setBy } : { type: "nobody" };
    // About the budget, not the Job whose call told the reach: it keeps no trace, as `budget.reached` doesn't.
    if (await close(tx, open.id, { kind: "notice", action: "raised", budget: b.budget }, by))
      await untraced(() => recordAudit(tx, closedBy(workspaceId, open.id, open.payload as ReachedPayload, "raised", by)));
  }
  if (await muted(tx, workspaceId, b, now)) return null;
  const subscriptionMicros = Math.min(r.subscriptionMicros, r.settledMicros);
  const payload: ReachedPayload = {
    kind: "notice",
    notice: "reached",
    scope: b.scope,
    period: b.budget.period,
    ...(b.scope === "agent" ? { agentId: b.agentId, ...(await agentNameOf(tx, b)) } : {}),
    ...(b.scope === "trigger" ? { triggerId: b.triggerId, ...(b.name ? { name: b.name } : {}), ...(await triggerAgentName(tx, b.triggerId)) } : {}),
    start: r.start.toISOString(),
    end: r.end.toISOString(),
    timeZone: await lockedZone(tx, workspaceId),
    reachedAt: (r.reachedAt ?? now).toISOString(),
    budgetCents: b.budget.cents,
    ...(b.scope === "stem"
      ? {}
      : {
          amounts: {
            limitCents: toCents(r.limitMicros),
            estimatedMicros: r.settledMicros - subscriptionMicros,
            subscriptionMicros,
            reserveMicros: r.needMicros,
          },
        }),
    ...(reopened ? { reopened } : {}),
  };
  return openNotice(tx, workspaceId, r.spendingId, payload, { subject: b, ...(to ? { to } : {}) });
}

/**
 * The reached budget's item opened again for a person's own work: run `runId` (that person's chat,
 * or a Job they started with a button) paused at budget `b` after its item of the period closed
 * (waited, but not muted). Once per person and period, with `question.asked`. A chat whoever it goes
 * to can't read opens it as `private`; other work they can't read opens nothing. None for a person's
 * Stem's budget, whose item is that person's own, nor while an item is pending or if none ever opened.
 */
export async function reopenFor(
  tx: Tx,
  workspaceId: string,
  b: Applying,
  r: Reach,
  { runId, now = new Date() }: { runId: string; now?: Date },
): Promise<string | null> {
  if (b.scope === "stem") return null;
  const items = await itemsOn(tx, r.spendingId);
  if (items.length === 0 || items.some((i) => i.status === "pending")) return null;
  const to = await budgetRecipient(tx, workspaceId, b);
  if (!to) return null;
  const [run] = await tx
    .select({
      ownerId: runs.ownerId,
      inConversation: isNotNull(runs.conversationId).mapWith(Boolean),
      readable: sql<boolean>`(${readableRun({ db: tx, ownerId: to })}) is true`,
      cause: sql<string | null>`${runs.cause}->>'kind'`,
      chat: sql<boolean>`coalesce(${runs.def}->'trigger'->'field'->>'type' = 'chat', false)`,
    })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId)));
  const [chat] = await tx
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), sql`coalesce((${stepRuns.start}->>'interactive')::boolean, false)`))
    .limit(1);
  // A chat before its start too: its Job's chat trigger.
  const own = chat || run?.chat ? "chat" : run?.cause === "user" ? "job" : null;
  // Of work its recipient may not read, only that a private conversation paused.
  const kind = run?.readable ? own : own === "chat" && run?.inConversation ? "private" : null;
  const person = run?.ownerId;
  if (!person || !kind) return null;
  if (items.some((i) => (i.payload as ReachedPayload).reopened?.for === person)) return null;
  // To whom its run was checked against: the line it carries says no more than they may read.
  // Only the period's figures, as it was first told: nothing of the run that reopened it but its line, which a move hides.
  const id = await openReached(tx, workspaceId, b, { ...r, needMicros: null }, { now, to, reopened: { kind, since: now.toISOString(), for: person } });
  if (!id) return null;
  // Not in the run's trace, which its other rows carry: it would say whose conversation paused.
  await untraced(() =>
    recordAudit(tx, {
      workspaceId,
      ownerId: null,
      actor: { type: "scheduler" },
      action: "question.asked",
      resource: { type: "question", id },
      details: { questionKind: "notice", scope: b.scope },
    }),
  );
  return id;
}

/**
 * The Audit row of an item its budget let go: its reset, or a raise or a removal by whoever set it.
 * `question.answered`, but a person's Stem's item's: `budget.answered` by the `stem` actor, which
 * names no item, person or Job.
 */
const closedBy = (workspaceId: string, id: string, p: ReachedPayload, decision: "reset" | "raised" | "removed", by: AnsweredBy): AuditEntry =>
  p.scope === "stem"
    ? {
        workspaceId,
        ownerId: null,
        actor: { type: "stem" },
        action: "budget.answered",
        resource: { type: "budget" },
        details: { scope: "stem", period: p.period, answer: decision },
      }
    : {
        workspaceId,
        ownerId: null,
        // Its closing follows from what the budget did (its own write is the setter's `budget.set`), whoever's read runs it.
        actor: { type: "scheduler" },
        action: "question.answered",
        resource: { type: "question", id },
        details: { questionKind: "notice", decision, answeredBy: by.type === "user" ? "person" : "nobody" },
      };

/**
 * Closes the reached budgets' items their budget let go, read at use: gone on once their own period
 * ended (their spending row's end, which a time zone change moves), at that end; or let go on by a
 * person: their budget removed, raised past what it was at the reach, or set to another period kind,
 * by whoever set it, which lets its period be told reached again (`rearm`). A top-up closes its own
 * (`topUp`). Anything else (a Job stopped, a price changed) leaves the item until its reset. Run in
 * a budget's change's release, before what it still holds is told again (`Engine.budgetChanged`),
 * and as the Inbox is read.
 */
export async function closeRelieved(db: Db | Tx, workspaceId: string, now = new Date()): Promise<number> {
  let closed = 0;
  // Each in a transaction of its own, which locks its one spending row.
  for (const q of (await pendingOf(db, workspaceId, "reached")).filter(isNotice)) {
    const p = q.payload as ReachedPayload;
    const [row] = await db.select({ end: spending.periodEnd }).from(spending).where(eq(spending.id, q.spendingId!));
    const end = row?.end ?? new Date(p.end);
    if (end <= now) {
      const reset = await db.transaction(async (tx) => {
        // Read again under its row's lock: a change of time zone may have moved its end meanwhile.
        const [locked] = await tx.select({ end: spending.periodEnd }).from(spending).where(eq(spending.id, q.spendingId!)).for("update");
        if (locked?.end && locked.end > now) return false;
        if (!(await close(tx, q.id, { kind: "notice", action: "reset" }, { type: "nobody" }, end))) return false;
        await recordAudit(tx, closedBy(workspaceId, q.id, p, "reset", { type: "nobody" }));
        return true;
      });
      if (reset) closed++;
      continue;
    }
    const subject = await subjectOf(db, q);
    const budget = await budgetOf(db, workspaceId, subject);
    // Another period kind is another budget: this one goes on at its reset.
    if (budget && (budget.period !== p.period || budget.cents <= p.budgetCents)) continue;
    const [limit] = await db
      .select({ setBy: spendingLimits.setBy })
      .from(spendingLimits)
      .where(and(eq(spendingLimits.workspaceId, workspaceId), limitOf(subject)));
    const by: AnsweredBy = limit?.setBy ? { type: "user", userId: limit.setBy } : { type: "nobody" };
    // Closed and its period let go together, its period's row taken first, as a top-up takes it:
    // a reach told meanwhile waits for both, and finds the period to tell.
    const done = await db.transaction(async (tx) => {
      // Its period's reach was let go, or kept, by the budget's write itself (`claimDecided`): this only closes it.
      if (!(await close(tx, q.id, { kind: "notice", action: "raised", budget }, by))) return false;
      await recordAudit(tx, closedBy(workspaceId, q.id, p, budget ? "raised" : "removed", by));
      return true;
    });
    if (done) closed++;
  }
  return closed;
}

/** The organization owner of the workspace. */
async function ownerOf(db: Db | Tx, workspaceId: string): Promise<string | null> {
  const [ws] = await db.select({ organizationId: workspaces.organizationId }).from(workspaces).where(eq(workspaces.id, workspaceId));
  return ws ? orgOwner(db, ws.organizationId) : null;
}

/**
 * A pending notice of the workspace whose addressee lost the role it reached them by (a person's
 * Stem's: no longer in the workspace; any other: no longer managing it) goes to whoever it goes to
 * now (`budgetRecipient`), with `question.rerouted`; one opened again for a person's own work closes
 * instead. One whose addressee still may answer it stays with them. How many moved or closed.
 */
export async function readdressNotices(db: Db, workspaceId: string): Promise<number> {
  let moved = 0;
  for (const q of (await pendingOf(db, workspaceId)).filter(isNotice)) {
    const subject = await subjectOf(db, q);
    if (q.addresseeId && (await mayAnswer(db, workspaceId, subject, q.addresseeId))) continue;
    // One opened again for a person's own work never moves: whoever it would go to may not read that
    // work. It closes as waited, by nobody, as it would at its reset; its key for once per person stays.
    if (q.payload.notice === "reached" && q.payload.reopened) {
      await db.transaction(async (tx) => {
        if (!(await close(tx, q.id, { kind: "notice", action: "waited" }, { type: "nobody" }))) return;
        moved++;
        await recordAudit(tx, {
          workspaceId,
          ownerId: null,
          actor: { type: "scheduler" },
          action: "question.answered",
          resource: { type: "question", id: q.id },
          details: { questionKind: "notice", decision: "waited", answeredBy: "nobody" },
        });
      });
      continue;
    }
    // A workflow run's limit-per-Job item stays with its starter, the one person who may stop it.
    if (q.payload.notice === "jobLimit" && q.payload.source.kind === "workflowRun") continue;
    // A limit-per-Job item goes to the organization's owner, even while its limit's last setter manages.
    const to = q.payload.notice === "jobLimit" ? await ownerOf(db, workspaceId) : await budgetRecipient(db, workspaceId, subject);
    if (!to || to === q.addresseeId) continue;
    await db.transaction(async (tx) => {
      const [done] = await tx
        .update(questions)
        .set({ addresseeId: to, ownerId: to })
        .where(and(eq(questions.id, q.id), eq(questions.status, "pending")))
        .returning({ id: questions.id });
      if (!done) return;
      moved++;
      await recordAudit(tx, {
        workspaceId,
        ownerId: null,
        actor: { type: "scheduler" },
        action: "question.rerouted",
        resource: { type: "question", id: q.id },
        details: { questionKind: "notice", to, ...(q.addresseeId ? { from: q.addresseeId } : {}) },
      });
    });
  }
  return moved;
}

/**
 * A budget a person just set, against what its period spent at this write. At or below it, they
 * decided its work pauses, as their `budget.set` records, so its reach is claimed now on its row and
 * opens no item. Above it, its period's reach is let go, so its next reach opens an item.
 */
export async function claimDecided(tx: Tx, workspaceId: string, subject: Exclude<Subject, { scope: "stem" }>, budget: Budget, now = new Date()) {
  // No row yet: nothing spent this period, nothing to claim, but under a $0 budget, whose row is made to be claimed.
  const state = await periodState(tx, workspaceId, { ...subject, budget }, { zone: await lockedZone(tx, workspaceId), now, lock: budget.cents === 0 });
  if (state.id === null) return;
  if (state.settledMicros < state.limitMicros) {
    // Room now, at this write: its period may be told reached again; an item still open from before
    // closes as raised then (`openReached`), or once the Inbox reads it (`closeRelieved`).
    await tx
      .update(spending)
      .set({ reachedAt: null })
      .where(and(eq(spending.id, state.id), isNotNull(spending.reachedAt)));
    return;
  }
  await tx
    .update(spending)
    .set({ reachedAt: now })
    .where(and(eq(spending.id, state.id), isNull(spending.reachedAt)));
}

/**
 * Tops up `subject`'s budget for its current period only, by `of.cents`, as manager `at.by`, bound
 * to what the manager saw (`of`): from an item, only while that item is still open on this period's
 * row (never a period it wasn't about, nor twice); from a form, only while the budget is still the
 * period kind and amount it showed, in the period it showed. Both are checked under the budget time
 * zone's lock, which a spending setting's change takes exclusively, with the clock read again once
 * its locks are held: never across a budget change or a reset. Its item, if open, closes as topped up, and `budget.answered` records it. Its period may then be told reached
 * again (`rearm`): a top-up too small for what it holds opens a new item. `noBudget` when none is in
 * force, `notPending` when the item was answered or is another period's, `changed` when the budget
 * isn't what the form showed. The caller releases what it held (`Engine.budgetChanged`).
 */
export async function topUp(
  tx: Tx,
  at: { workspaceId: string; by: string },
  subject: Exclude<Subject, { scope: "stem" }>,
  // How much, and from its Inbox item or from the budget as a form showed it: its period kind, amount and period's end.
  of: { cents: number } & ({ questionId: string } | { seen: Budget & { end: Date } }),
  clock: () => Date = () => new Date(),
): Promise<"done" | "noBudget" | "notPending" | "changed"> {
  // The budget time zone's lock first, shared: a spending setting's change takes it exclusively (`changing`), so none commits
  // between this read of the budget and this write.
  const zone = await lockedZone(tx, at.workspaceId);
  const budget = await budgetOf(tx, at.workspaceId, subject);
  if (!budget) return "noBudget";
  const state = await periodState(tx, at.workspaceId, { ...subject, budget }, { zone, now: clock(), lock: true });
  if ("seen" in of && (of.seen.period !== budget.period || of.seen.cents !== budget.cents || of.seen.end.getTime() !== state.end.getTime())) return "changed";
  const [item] = (await pendingOf(tx, at.workspaceId, "reached", eq(questions.spendingId, state.id!)).for("update")).filter(isNotice);
  // The clock again once its locks are held: a top-up that waited past a reset is refused.
  if (clock() >= state.end) return "changed";
  // From its item: only while it is open on this period, and about the budget as it is (not one raised since).
  if ("questionId" in of && (item?.id !== of.questionId || (item.payload as ReachedPayload).budgetCents < budget.cents)) return "notPending";
  await tx
    .update(spending)
    .set({ topUpCents: sql`${spending.topUpCents} + ${of.cents}`, toppedUpBy: at.by, reachedAt: null })
    .where(eq(spending.id, state.id!));
  if (item) await close(tx, item.id, { kind: "notice", action: "topped-up", cents: of.cents }, { type: "user", userId: at.by });
  await recordAudit(tx, answered(at.workspaceId, subject, budget.period, at.by, { topUp: of.cents, answer: "topped-up" }));
  emitLog("spending", "info", "budget topped up", { "dispand.spending.scope": subject.scope });
  return "done";
}

/**
 * Mutes a pending item of an agent's or a trigger's budget, addressed to `userId`, for the rest of
 * the month its period is in, in the budget time zone: it closes as waited, `budget.answered` records `muted`, and its
 * budget's later reaches open no item until then (`muted`). Checked at use, as `acknowledgeNotice`.
 * `none` when there is no such item to them, `notMutable` for any other notice.
 */
export async function muteNotice(tx: Tx, workspaceId: string, questionId: string, userId: string): Promise<"done" | "none" | "notMutable"> {
  // The budget time zone's lock before the item's, as a change of zone takes them.
  const zone = await lockedZone(tx, workspaceId);
  const [q] = (await pendingOf(tx, workspaceId, undefined, and(eq(questions.id, questionId), eq(questions.addresseeId, userId))).for("update")).filter(
    isNotice,
  );
  if (!q) return "none";
  const p = q.payload;
  if (p.notice !== "reached" || (p.scope !== "agent" && p.scope !== "trigger")) return "notMutable";
  const subject = await subjectOf(tx, q);
  if (!(await mayAnswer(tx, workspaceId, subject, userId))) return "none";
  // The month of the item's own period, as its row has it now (a time-zone change moves it), not of the click: last month's item,
  // answered after its reset, mutes nothing new.
  const [row] = await tx.select({ start: spending.periodStart }).from(spending).where(eq(spending.id, q.spendingId!));
  const { end } = await periodOf(tx, "month", zone, row?.start ?? new Date(p.start));
  await close(tx, q.id, { kind: "notice", action: "muted", until: end.toISOString() }, { type: "user", userId });
  await recordAudit(tx, answered(workspaceId, subject, p.period, userId, { answer: "muted" }));
  return "done";
}

/**
 * Who was told that the budget a held Job names (its mark's `by`) was reached in its current
 * period, and what they chose, with that period's kind, end and time zone, for whoever reads that
 * Job: "Ana has been told.", then "Ana chose to wait…". None for a person's Stem's budget, whose
 * item is its person's own, nor before an item opened.
 */
export async function toldOf(
  db: Db | Tx,
  workspaceId: string,
  by: { scope: "workspace" | "agent" | "trigger"; id?: string; period: BudgetPeriod },
  now = new Date(),
): Promise<{ name: string; answer: NoticeAnswer | null; period: BudgetPeriod; end: string; timeZone: string } | null> {
  const [row] = await db
    .select({ name: user.name, answer: questions.answer, answeredBy: questions.answeredBy, payload: questions.payload })
    .from(questions)
    .innerJoin(spending, eq(spending.id, questions.spendingId))
    .leftJoin(user, eq(user.id, questions.addresseeId))
    .where(
      and(
        noticeOf("reached", sql`${questions.spendingId} = ${spending.id}`),
        eq(spending.workspaceId, workspaceId),
        eq(spending.scope, by.scope),
        by.scope === "agent" ? eq(spending.agentId, by.id ?? "") : isNull(spending.agentId),
        by.scope === "trigger" ? eq(spending.triggerId, by.id ?? "") : isNull(spending.triggerId),
        by.scope === "workspace" ? isNull(spending.period) : eq(spending.period, by.period),
        gt(spending.periodEnd, now),
      ),
    )
    .orderBy(desc(questions.createdAt))
    .limit(1);
  if (!row) return null;
  const { period, end, timeZone } = row.payload as ReachedPayload;
  const stored = row.answer as NoticeAnswer | null;
  // A choice is a person's: an item closed by nobody (its addressee gone) tells only who was told.
  const answer = row.answeredBy?.type === "user" ? stored : null;
  // What they chose names whoever chose it (another manager may top it up), while they are still a person here.
  const chose = (answer?.action === "waited" || answer?.action === "topped-up") && row.answeredBy?.type === "user" ? row.answeredBy.userId : null;
  const [chooser] = chose ? await db.select({ name: user.name }).from(user).where(eq(user.id, chose)) : [];
  // A choice is told only with who made it: once they are gone, only who was told.
  if (chose && !chooser) return row.name ? { name: row.name, answer: null, period, end, timeZone } : null;
  const name = chooser?.name ?? row.name;
  return name ? { name, answer, period, end, timeZone } : null;
}

/**
 * Stem's budget for each person just set: every person's Stem's period with room at this write may
 * be told reached again, as `claimDecided` lets an agent's go. Its rows locked one by one, each alone.
 */
export async function rearmStems(tx: Tx, workspaceId: string, budget: Budget, now = new Date()) {
  const { start } = await periodOf(tx, budget.period, await lockedZone(tx, workspaceId), now);
  await tx
    .update(spending)
    .set({ reachedAt: null })
    .where(
      and(
        eq(spending.workspaceId, workspaceId),
        eq(spending.scope, "stem"),
        eq(spending.period, budget.period),
        eq(spending.periodStart, start),
        isNotNull(spending.reachedAt),
        sql`${spending.settledMicros} < (${budget.cents} + ${spending.topUpCents}) * ${MICROS_PER_CENT}`,
      ),
    );
}
