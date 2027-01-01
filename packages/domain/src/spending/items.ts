import { restricted } from "../access/kinds.ts";
import { limitsOpen, limitsOpenTo } from "../access/limits.ts";
import { ORPCError } from "@orpc/server";
import { and, asc, type Column, desc, eq, exists, gt, inArray, isNotNull, isNull, ne, not, or, type SQL, sql } from "drizzle-orm";
import type { AuditDetails } from "../audit/model.ts";
import { type AuditEntry, recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  type AnsweredBy,
  type BudgetPeriod,
  organizations,
  pageRequests,
  plugins,
  questions,
  runs,
  spending,
  spendingLimits,
  stepRuns,
  schedules,
  triggers,
  user,
  workspaces,
} from "../db/schema.ts";
import { notHeld } from "../workspace/gate.ts";
import { recordedAgentNameSql } from "../triggers/access.ts";
import { eachScope, inScope, SYSTEM } from "../db/scope.ts";
import { activeRun } from "../engine/discovery.ts";
import type { StoredQuestion } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";
import { emitLog, meter, untraced } from "../telemetry/index.ts";
import { accessibleWorkspaces, readableRun } from "../workspace/access.ts";
import { hasRole, isManager } from "../workspace/authorize.ts";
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
  | JobLimitPayload
  | PluginScanPayload
  | ExportedPayload
  | ImportedPayload
  | AutomationsHeldPayload
  | AccessHeldPayload;

/** `by`: the manager who put the workspace's automations on hold; every other one reads it (`isFor`), with their name read then. */
type AutomationsHeldPayload = { kind: "notice"; notice: "automationsHeld"; by: string };
/**
 * A trigger's or a scheduled workflow's work waiting for its person, still in the workspace, to get access back (`triggers/access-wait.ts`):
 * which, what they may no longer open (the trigger, its agent, the workflow), and who manages its access, by id: names are read at use,
 * an agent's only for a reader who may open it.
 */
export type AccessHeldPayload = {
  kind: "notice";
  notice: "accessHeld";
  source: { kind: "trigger"; triggerId: string } | { kind: "workflow"; workflowId: string };
  closed: { kind: "trigger" | "agent" | "workflow" | "account"; id: string };
  ask: string | null;
  openedAt: string;
};

/** An export of the workspace (`exports/start.ts`), told to each of its members in an item of their own: who made it, by their id, when, and what for. */
export type ExportedPayload = { kind: "notice"; notice: "exported"; by: string; at: string; purpose: "move" | "backup" };
/** A copy loaded into the workspace (`imports/run.ts`), told as an export is. */
type ImportedPayload = { kind: "notice"; notice: "imported"; by: string; at: string };
/** What each member is told in an item of their own, theirs alone to close. */
const toldEach = (payload: NoticePayload): payload is ExportedPayload | ImportedPayload => payload.notice === "exported" || payload.notice === "imported";

/**
 * A scan that finished after a plugin was installed (`plugins/scan-notices.ts`): warnings in a version installed before its
 * scan finished (`lateWarnings`), or malware in the installed version (`malware`), with how many findings of that severity;
 * or its update by itself turned off because the manager who turned it on no longer manages the workspace (`autoOff`, count 0);
 * or the workspace's release-notes box turned off for the same reason, hung on the plugin whose reading found it (`notesOff`, count 0).
 * The plugin is the row's `pluginId`; its name, and the name of who installed it, are read at use.
 */
export type PluginScanPayload = {
  kind: "notice";
  notice: "pluginScan";
  scan: "lateWarnings" | "malware" | "autoOff" | "notesOff";
  count: number;
  /** For late warnings: who installed or updated it without a scan, by id, when it opened. */
  by?: string;
};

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
 * the limit (a top-up of the period added), the spend by kind and what the next call could cost.
 */
export type ReachedPayload = {
  kind: "notice";
  notice: "reached";
  scope: "workspace" | "agent" | "trigger";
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
  amounts: { limitCents: number; estimatedMicros: number; subscriptionMicros: number; reserveMicros: number | null };
  /**
   * Opened again after its item closed, because a person's own chat or button Job paused at it
   * since (`kind`, `since`): once per person and period, kept by `for`. Neither it nor the run is shown: each reader is
   * told of the run what they may read of it (`hiddenSource`). One from before 0188 names no run, and says nothing of it.
   */
  reopened?: { kind: "chat" | "job"; since: string; for: string; runId?: string };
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
  // `released` too: the automations a notice told of are no longer on hold.
  | { kind: "notice"; action: "let-go-on"; cents: number }
  | { kind: "notice"; action: "stopped" }
  | { kind: "notice"; action: "released" };

/** A notice as stored: no run, and a notice's payload and answer. */
export type NoticeRow = Omit<StoredQuestion, "payload" | "answer"> & { kind: "notice"; payload: NoticePayload; answer: NoticeAnswer | null };
export const isNotice = (q: StoredQuestion): q is NoticeRow => q.kind === "notice";

/**
 * The private agent a notice is about, by the spending row it hangs on: whose budget it is, whose trigger's, or whose Job's. What limits do to
 * it is its owner's to know, never a manager's, who only sets them.
 */
const privateAbout = (db: Db | Tx, spendingId: string | Column, also?: SQL) =>
  db
    .select({ id: agents.id, name: agents.name, ownerId: agents.ownerId, triggerName: triggers.name })
    .from(spending)
    .leftJoin(triggers, eq(triggers.id, spending.triggerId))
    .leftJoin(runs, eq(runs.id, spending.runId))
    .innerJoin(agents, and(restricted("agent"), or(eq(agents.id, spending.agentId), eq(agents.id, triggers.agentId), eq(agents.id, runs.agentId))))
    .where(and(eq(spending.id, spendingId), also));

/** Files an Audit row about a notice under the private agent it is about, if any, whose rows its owner alone reads (`openAgents`, `audit/list.ts`). */
export async function filedUnder(db: Db | Tx, spendingId: string | null): Promise<{ agentId?: string }> {
  const [about] = spendingId ? await privateAbout(db, spendingId) : [];
  return about ? { agentId: about.id } : {};
}

/** A notice's words with the names its records leave out, for who reads it: about a private agent, its owner alone (`isFor`). */
export async function withOwnNames<P extends NoticePayload>(db: Db | Tx, spendingId: string, p: P): Promise<P> {
  const [about] = await privateAbout(db, spendingId);
  if (!about || (p.notice !== "reached" && p.notice !== "jobLimit")) return p;
  const trigger = about.triggerName === null ? {} : { name: about.triggerName };
  if (p.notice === "jobLimit") return { ...p, agentName: about.name, source: p.source.kind === "trigger" ? { ...p.source, ...trigger } : p.source };
  return p.scope === "agent" ? { ...p, name: about.name } : { ...p, agentName: about.name, ...trigger };
}

/**
 * Whether an Inbox item is `userId`'s, asked each time one is listed, counted, answered or pushed: the person a question is
 * addressed to; for a notice about the workspace's spending, whoever manages the workspace then, whatever addressee an older
 * version left on it. A workflow run's limit-per-Job item is its addressee's too, its starter's, who alone may stop it while they may
 * open the workspace, whatever their role. One about a private agent is its owner's alone, and no manager's
 * (`privateAbout`), and one that tells of a manager's own act (holding the automations) isn't theirs. An export's or an import's notice is its addressee's alone, and so is an access item. It reads what a notice is about, so in its workspace's scope only: `mayBeFor` is for a listing under SYSTEM.
 */
export const isFor = (db: Db | Tx, userId: string | Column, workspaceId: string | Column) =>
  or(
    and(
      eq(questions.addresseeId, userId),
      or(ne(questions.kind, "notice"), sql`${questions.payload}->'source'->>'kind' = 'workflowRun'`, toOne),
      opensRun(db, userId),
      sourceThere,
    ),
    and(
      eq(questions.kind, "notice"),
      not(toOne),
      sql`not (${questions.payload}->>'notice' = 'automationsHeld' and ${questions.payload}->>'by' = ${userId})`,
      or(
        and(not(exists(privateAbout(db, questions.spendingId))), isManager(db, userId, workspaceId)),
        and(exists(privateAbout(db, questions.spendingId, sql`${agents.ownerId} = ${userId}`)), hasRole(db, userId, workspaceId)),
      ),
    ),
  );
/**
 * Of an item asked by a run, whether `userId` may open every restricted item that run used (`limitsOpenTo`): never shown, counted,
 * answered or told otherwise, whoever it waits on (the organization's owner it fell back to included). A conversation's own
 * questions are its person's by its own rules; a checkpoint's Approval isn't.
 */
const opensRun = (db: Db | Tx, userId: string | Column) =>
  or(
    isNull(questions.runId),
    and(isNull(questions.rootId), sql`exists (select 1 from ${runs} where ${runs.id} = ${questions.runId} and ${runs.conversationId} is not null)`),
    limitsOpenTo(db, userId, questions.runId),
  );
/** An export's or an import's notice (`toldEach`): one for each member, theirs alone to read and to close. */
/**
 * An access item while its trigger or its workflow's schedule is there, on and still its addressee's: one deleted, turned off (which
 * waits for nothing) or handed to someone else leaves it closed to everyone, so it tells nothing of what they no longer have.
 */
const sourceThere = sql`(${questions.payload}->>'notice' is distinct from 'accessHeld'
  or exists (select 1 from ${triggers} where ${triggers.id} = ${questions.payload}->'source'->>'triggerId' and ${triggers.enabled}
    and ${triggers.ownerId} = ${questions.addresseeId})
  or exists (select 1 from ${schedules} where ${schedules.workflowId} = ${questions.payload}->'source'->>'workflowId' and ${schedules.enabled}
    and ${schedules.ownerId} = ${questions.addresseeId}))`;
/** A notice its addressee alone reads: an export's or an import's, each member's own, and an access item, the person's whose work waits. */
const toOne = sql`${questions.payload}->>'notice' in ('exported', 'imported', 'accessHeld')`;

/** Run-less items of the workspace: on its spending rows, on its plugins (`pluginScan`), or asked by its pages (`pages/requests.ts`). */
export const itemsOf = (db: Db | Tx, workspaceId: string) =>
  or(
    inArray(questions.spendingId, db.select({ id: spending.id }).from(spending).where(eq(spending.workspaceId, workspaceId))),
    inArray(questions.pluginId, db.select({ id: plugins.id }).from(plugins).where(eq(plugins.workspaceId, workspaceId))),
    inArray(questions.pageRequestId, db.select({ id: pageRequests.id }).from(pageRequests).where(eq(pageRequests.workspaceId, workspaceId))),
  );

/** Every item `isFor` gives `userId`, and any other they are the addressee of: ids, kinds and roles only, so a listing may read it under SYSTEM. */
export const mayBeFor = (db: Db | Tx, userId: string | Column, workspaceId: string | Column) =>
  or(eq(questions.addresseeId, userId), and(eq(questions.kind, "notice"), isManager(db, userId, workspaceId)));

/** Why a notice says nothing of the run it names: it is in a conversation its reader can't read, or was deleted since, or is someone else's private agent's, of whose work nothing is said. */
export type HiddenSource = "conversation" | "gone";

/**
 * What `readerId` is told of the run a notice names (the Job a limit per Job holds, the chat or Job a budget's item opened
 * again for). `conversation`: it is in a conversation they can't read, so only that a private one is concerned. `gone`: it was
 * deleted since, and whether its conversation was private with it, so nothing of it is said. Null: the run itself, or none is
 * named. Read at use, for each reader: sharing the conversation opens it. A trigger's item is `conversation` while one of its Jobs under way
 * is in one they can't read: a private trigger's.
 */
export async function hiddenSource(db: Db | Tx, p: NoticePayload, readerId: string): Promise<HiddenSource | null> {
  if (p.notice === "jobLimit" && p.source.kind === "trigger") {
    const [closed] = await db
      .select({ ofPrivateAgent })
      .from(runs)
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .where(
        and(eq(runs.jobTriggerId, p.source.triggerId), activeRun, isNotNull(runs.conversationId), sql`(${readableRun({ db, ownerId: readerId })}) is not true`),
      )
      .limit(1);
    return closed ? (closed.ofPrivateAgent ? "gone" : "conversation") : null;
  }
  const named =
    p.notice === "jobLimit" && p.source.kind !== "trigger" ? p.source.runId : p.notice === "reached" && p.reopened ? (p.reopened.runId ?? "") : null;
  if (named === null) return null;
  // Only while they may open its workspace: one they can no longer opens nothing of it.
  const reachable = accessibleWorkspaces({ db, ownerId: readerId });
  const [run] = await db
    .select({
      open: sql<boolean>`(${or(and(isNull(runs.conversationId), not(runs.managersOnly), inArray(runs.workspaceId, reachable), limitsOpen({ db, ownerId: readerId }, runs, reachable)), readableRun({ db, ownerId: readerId }))}) is true`,
      ofPrivateAgent,
    })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(eq(runs.id, named));
  if (!run || (!run.open && run.ofPrivateAgent)) return "gone";
  return run.open ? null : "conversation";
}
/** Of a run left-joined to its agent, whether that agent is private. */
const ofPrivateAgent = sql<boolean>`coalesce(${restricted("agent")}, false)`;

/** A notice's words as a reader gets them: of a run hidden from them, no Job, no agent, and at most that a private conversation paused. */
type NoticeWords =
  | Exclude<NoticePayload, JobLimitPayload | ReachedPayload | ExportedPayload | ImportedPayload | AutomationsHeldPayload | AccessHeldPayload>
  | { kind: "notice"; notice: "automationsHeld" }
  | (Pick<AccessHeldPayload, "kind" | "notice" | "source" | "openedAt"> & { closed: AccessHeldPayload["closed"]["kind"] })
  | (Omit<JobLimitPayload, "source"> & { source: JobLimitPayload["source"] | { kind: HiddenSource } })
  | (Omit<ExportedPayload, "by"> & { by: string | null; workspace: string })
  | (Omit<ImportedPayload, "by"> & { by: string | null; workspace: string })
  | (Omit<ReachedPayload, "reopened"> & { reopened?: { kind: "chat" | "job" | "private"; since: string } });

/**
 * Who closed a notice, as `readerId` reads it: themselves, or a person by name while they may still open the workspace. Only its
 * person stops a private conversation's Job or workflow run, so to the others nobody's name says whose it was.
 */
export async function answererOf(
  db: Db | Tx,
  workspaceId: string,
  { payload, answer, answeredBy: by }: { payload: NoticePayload; answer: NoticeAnswer | null; answeredBy: AnsweredBy | null },
  readerId: string | null = null,
): Promise<{ you: boolean; name: string } | null> {
  if (by?.type !== "user") return null;
  if (answer?.action === "stopped" && by.userId !== readerId && (readerId === null || (await hiddenSource(db, payload, readerId)))) return null;
  const [person] = await db
    .select({ name: user.name })
    .from(user)
    .where(and(eq(user.id, by.userId), hasRole(db, by.userId, workspaceId)));
  return person ? { you: by.userId === readerId, name: person.name } : null;
}

/** What an automations hold's notice names: the workspace, and who held them, while they may still open it. */
export async function holderOf(db: Db | Tx, workspaceId: string, userId: string): Promise<{ workspace: string; name: string | null }> {
  const [row] = await db
    .select({ workspace: workspaces.name, name: user.name })
    .from(workspaces)
    .leftJoin(user, and(eq(user.id, userId), hasRole(db, userId, workspaceId)))
    .where(eq(workspaces.id, workspaceId));
  return { workspace: row?.workspace ?? "", name: row?.name ?? null };
}

/** The refusal of a second answer to a notice of this workspace: who gave the first, when it was a person still there and the notice is still `readerId`'s. */
export async function alreadyAnswered(db: Db | Tx, workspaceId: string, questionId: string, readerId: string) {
  const [row] = await db
    .select()
    .from(questions)
    .where(and(eq(questions.id, questionId), itemsOf(db, workspaceId), isFor(db, readerId, workspaceId)));
  const q = row as NoticeRow | undefined;
  const by = q && (await answererOf(db, workspaceId, q, readerId));
  if (by) return new ORPCError("CONFLICT", message("questions.answer.answeredBy", { name: by.name }));
  return new ORPCError("CONFLICT", message("questions.answer.notPending"));
}

/** The names an export's or an import's notice says: of who made it, null once they are deleted, and of the workspace. Null for any other notice. */
export async function exportOf(db: Db | Tx, workspaceId: string, { payload }: NoticeRow): Promise<{ by: string | null; workspace: string } | null> {
  if (!toldEach(payload)) return null;
  const [person] = await db.select({ name: user.name }).from(user).where(eq(user.id, payload.by));
  const [workspace] = await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId));
  return { by: person?.name ?? null, workspace: workspace?.name ?? "" };
}

/** A notice as the Inbox lists it: what it says (but whose work reopened it), who closed it (`by`) and when. `hidden`: what its reader isn't told (`hiddenSource`); `exported`: `exportOf`. */
export function noticeView(
  q: NoticeRow,
  hidden: HiddenSource | null,
  by: Awaited<ReturnType<typeof answererOf>>,
  exported: Awaited<ReturnType<typeof exportOf>> = null,
) {
  const { id, status, payload, answer, createdAt, answeredAt } = q;
  let notice: NoticeWords;
  if (payload.notice === "jobLimit" && hidden) notice = { kind: "notice", notice: "jobLimit", source: { kind: hidden }, openedAt: payload.openedAt };
  else if (payload.notice === "reached") {
    const { reopened, ...words } = payload;
    const kind = hidden ? "private" : reopened?.kind;
    notice = { ...words, ...(reopened && kind && hidden !== "gone" ? { reopened: { kind, since: reopened.since } } : {}) };
  } else if (payload.notice === "automationsHeld") notice = { kind: "notice", notice: payload.notice };
  // What they may no longer open, by kind: its name and whom to ask come read for the reader (`accessWords`).
  else if (payload.notice === "accessHeld")
    notice = { kind: "notice", notice: payload.notice, source: payload.source, closed: payload.closed.kind, openedAt: payload.openedAt };
  else notice = toldEach(payload) ? { ...payload, by: exported?.by ?? null, workspace: exported?.workspace ?? "" } : payload;
  return { id, kind: q.kind, status, notice, answer, createdAt, answeredAt, answeredBy: by };
}

/** The `spending_limits` row of `subject`'s budget, in its workspace. */
const limitOf = (subject: Subject) =>
  and(
    eq(spendingLimits.kind, "budget"),
    eq(spendingLimits.scope, subject.scope),
    subject.scope === "agent" ? eq(spendingLimits.agentId, subject.agentId) : isNull(spendingLimits.agentId),
    subject.scope === "trigger" ? eq(spendingLimits.triggerId, subject.triggerId) : isNull(spendingLimits.triggerId),
  );

/** Whose budget a notice is about: a reached budget's subject, else the workspace's. */
export function subjectOf({ payload: p }: Pick<NoticeRow, "payload">): Subject {
  if (p.notice !== "reached" || p.scope === "workspace") return { scope: "workspace" };
  if (p.scope === "agent") return { scope: "agent", agentId: p.agentId! };
  return { scope: "trigger", triggerId: p.triggerId!, name: p.name ?? null };
}

/**
 * Opens `payload` as a notice on spending row `on` (or, given `{ pluginId }`, on that plugin): the workspace's (`isFor`), or a private agent's owner's, a
 * workflow run's `starterId`'s, or the one member's an export or an import tells.
 */
export async function openNotice(tx: Tx | Db, on: string | { pluginId: string }, payload: NoticePayload, starterId: string | null = null): Promise<string> {
  const id = newId("q");
  const hangs = typeof on === "string" ? { spendingId: on } : on;
  // About a private agent, its owner's (`isFor`): on its row, so that a listing under SYSTEM finds them (`mayBeFor`).
  const [about] = starterId || typeof on !== "string" ? [] : await privateAbout(tx, on);
  await tx
    .insert(questions)
    .values({ id, addresseeId: starterId ?? about?.ownerId ?? null, ...hangs, placement: "notifications", kind: "notice", payload, status: "pending" });
  counts.counter("dispand.questions.opened").add(1, { "dispand.question.kind": "notice" });
  emitLog("spending", "info", "notice opened", { "dispand.question.id": id });
  return id;
}

type Place = { workspaceId: string; organizationId: string };
/** Tells every member of the workspace, its organization's owner included, that `by` exported it. */
export const tellExported = (tx: Tx, place: Place, { by, at, purpose }: { by: string; at: Date; purpose: ExportedPayload["purpose"] }) =>
  tellEach(tx, place, { kind: "notice", notice: "exported", by, at: at.toISOString(), purpose });
/** The same, that `by` loaded a copy into it, with their private conversations. */
export const tellImported = (tx: Tx, place: Place, { by, at }: { by: string; at: Date }) =>
  tellEach(tx, place, { kind: "notice", notice: "imported", by, at: at.toISOString() });

/** An item for each member, never pushed. They hang on the workspace's own spending row of no period, as every notice hangs on one. */
async function tellEach(tx: Tx, { workspaceId, organizationId }: Place, payload: ExportedPayload | ImportedPayload): Promise<void> {
  const whole = and(eq(spending.workspaceId, workspaceId), eq(spending.scope, "workspace"), isNull(spending.periodStart));
  await tx
    .insert(spending)
    .values({ id: newId("spend"), workspaceId, scope: "workspace" })
    .onConflictDoNothing();
  const [row] = await tx.select({ id: spending.id }).from(spending).where(whole).for("update");
  const members = await tx
    .select({ userId: user.id })
    .from(user)
    .where(hasRole(tx, user.id, workspaceId, organizationId));
  for (const { userId } of members) await openNotice(tx, row!.id, payload, userId);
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
        isNull(workspaces.heldAt),
        told ? not(exists(sql`(select 1 from ${questions} where ${noticeOf("upgrade")})`)) : undefined,
        workspaceId ? eq(workspaces.id, workspaceId) : undefined,
      ),
    );

/**
 * Tells each upgraded workspace, once, that it now has a monthly budget and a limit per Job: one
 * notice, never pushed, naming the amounts in force then. Run at boot,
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
          const id = await openNotice(tx, row.id!, payload);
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
 * Tells the workspace's managers, once a month, that its month passed 80% of its budget:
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
    await openNotice(tx, spendingId, payload);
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
 * Tells the workspace's other managers that `by` put its automations on hold: one notice, never pushed, on its month's spending row
 * (made when missing, budget or not). `workspace.automationsHeld` records it.
 */
export async function openAutomationsHeld(tx: Tx, workspaceId: string, by: string, now: Date): Promise<void> {
  const zone = await lockedZone(tx, workspaceId);
  const budget = (await limitsOf(tx, workspaceId)).budget ?? { cents: 0, period: "month" as const };
  const row = await periodState(tx, workspaceId, { scope: "workspace", budget }, { zone, now, lock: true });
  await openNotice(tx, row.id!, { kind: "notice", notice: "automationsHeld", by });
}

/** Closes that notice, if nobody did, as `userId` releases the automations: it no longer holds. */
export async function closeAutomationsHeld(tx: Tx, workspaceId: string, userId: string, now: Date): Promise<void> {
  const by: AnsweredBy = { type: "user", userId };
  for (const q of await pendingOf(tx, workspaceId, "automationsHeld"))
    if (await close(tx, q.id, { kind: "notice", action: "released" }, by, now)) await recordAudit(tx, closedBy(workspaceId, q.id, "released", by));
}

/** The source an access item is of, as its payload keeps it. */
const accessSource = (source: AccessHeldPayload["source"]) =>
  source.kind === "trigger"
    ? sql`${questions.payload}->'source'->>'triggerId' = ${source.triggerId}`
    : sql`${questions.payload}->'source'->>'workflowId' = ${source.workflowId}`;

/**
 * Tells `addressee` that the work of `payload`'s source waits for them to get access back: one item per source while it waits, never
 * pushed, on its workspace's month spending row (made when missing). True when it opens, or one open says something else now (audited
 * again by its caller); false when one says this already.
 */
export async function openAccessHeld(tx: Tx, workspaceId: string, addressee: string, payload: Omit<AccessHeldPayload, "kind" | "notice">, now: Date) {
  // One at a time per source: schedulers on other harnesses may visit the same list at once.
  const key = payload.source.kind === "trigger" ? payload.source.triggerId : payload.source.workflowId;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('dispand.access_held'), hashtext(${key}))`);
  const [open] = await pendingOf(tx, workspaceId, "accessHeld", accessSource(payload.source));
  if (open) {
    // What it says follows what holds it now: another agent closed, its owner to ask, or the schedule's person.
    const was = open.payload as AccessHeldPayload;
    const same = open.addresseeId === addressee && was.closed.kind === payload.closed.kind && was.closed.id === payload.closed.id && was.ask === payload.ask;
    if (same) return false;
    await tx
      .update(questions)
      .set({ addresseeId: addressee, payload: { ...was, closed: payload.closed, ask: payload.ask } })
      .where(eq(questions.id, open.id));
    return true;
  }
  const zone = await lockedZone(tx, workspaceId);
  const budget = (await limitsOf(tx, workspaceId)).budget ?? { cents: 0, period: "month" as const };
  const row = await periodState(tx, workspaceId, { scope: "workspace", budget }, { zone, now, lock: true });
  await openNotice(tx, row.id!, { kind: "notice", notice: "accessHeld", ...payload }, addressee);
  return true;
}

/**
 * Takes away the items of triggers or workflow schedules that wait for nothing any more: a trigger turned off, which refuses what
 * waited, or a schedule removed, reset or resumed, which gives up what it missed. Never shown again, even once it is back.
 */
export async function retireAccessHeld(tx: Tx, kind: "trigger" | "workflow", ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const gone = await tx
    .delete(questions)
    .where(
      and(
        eq(questions.kind, "notice"),
        eq(questions.status, "pending"),
        sql`${questions.payload}->>'notice' = 'accessHeld'`,
        sql`${questions.payload}->'source'->>'kind' = ${kind}`,
        inArray(sql`${questions.payload}->'source'->>${kind === "trigger" ? "triggerId" : "workflowId"}`, ids),
      ),
    )
    .returning({ spendingId: questions.spendingId, addresseeId: questions.addresseeId, payload: questions.payload });
  // The hold ends with them, as `trigger.held` began it (`triggers/access-wait.ts`): a trigger's by its caller, with its own
  // details (`recordTrigger`, which keeps a private one's row its readers'), a schedule's here.
  for (const q of kind === "workflow" ? gone : []) {
    const [row] = await tx.select({ workspaceId: spending.workspaceId }).from(spending).where(eq(spending.id, q.spendingId!));
    const source = (q.payload as AccessHeldPayload).source;
    const resource = source.kind === "trigger" ? { type: "trigger" as const, id: source.triggerId } : { type: "workflow" as const, id: source.workflowId };
    if (row)
      await recordAudit(tx, {
        workspaceId: row.workspaceId,
        ownerId: q.addresseeId,
        actor: { type: "scheduler" },
        action: "trigger.released",
        resource,
        details: { reason: "accessLost" },
      });
  }
  return gone.length;
}

/**
 * Up to `limit` access items still open of workspaces not held, after id `after` and in id order, read in the caller's scope, with their
 * workspace (`settleAccessItems`).
 */
export const openAccessItems = (db: Db, after: string, limit: number) =>
  db
    .select({ id: questions.id, workspaceId: spending.workspaceId, addresseeId: questions.addresseeId, payload: questions.payload })
    .from(questions)
    .innerJoin(spending, eq(spending.id, questions.spendingId))
    .where(
      and(
        eq(questions.kind, "notice"),
        eq(questions.status, "pending"),
        sql`${questions.payload}->>'notice' = 'accessHeld'`,
        gt(questions.id, after),
        notHeld(spending.workspaceId),
      ),
    )
    .orderBy(asc(questions.id))
    .limit(limit);

/** Who a trigger's open access item is for, read under its trigger's lock; undefined when none is open. */
export async function accessAddressee(tx: Tx, triggerId: string): Promise<string | null | undefined> {
  const [q] = await tx
    .select({ addresseeId: questions.addresseeId })
    .from(questions)
    .where(
      and(
        eq(questions.kind, "notice"),
        eq(questions.status, "pending"),
        sql`${questions.payload}->>'notice' = 'accessHeld'`,
        sql`${questions.payload}->'source'->>'triggerId' = ${triggerId}`,
      ),
    );
  return q ? q.addresseeId : undefined;
}

/** Closes that item, as a tick finds access back or the source gone: false when none was open. */
export async function closeAccessHeld(tx: Tx, workspaceId: string, source: AccessHeldPayload["source"], now: Date): Promise<boolean> {
  let closed = false;
  for (const q of await pendingOf(tx, workspaceId, "accessHeld", accessSource(source)))
    closed = (await close(tx, q.id, { kind: "notice", action: "released" }, { type: "nobody" }, now)) || closed;
  return closed;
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
        itemsOf(db, workspaceId),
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

/** Whether a notice is `userId`'s now (`isFor`). */
const mayAnswer = async (tx: Tx, workspaceId: string, questionId: string, userId: string) =>
  (
    await tx
      .select({ id: questions.id })
      .from(questions)
      .where(and(eq(questions.id, questionId), isFor(tx, userId, workspaceId)))
  ).length > 0;

/**
 * Closes a pending notice of `workspaceId` for everyone, `userId` as its Audit actor: an upgrade or 80% notice as
 * acknowledged, a reached budget's item as waited for its reset. Checked at use, its row locked: whoever manages the
 * workspace then, and only the first of them. False when there is none (another workspace's, closed already).
 */
export async function acknowledgeNotice(tx: Tx, workspaceId: string, questionId: string, userId: string): Promise<boolean> {
  const [q] = (await pendingOf(tx, workspaceId, undefined, eq(questions.id, questionId)).for("update")).filter(isNotice);
  // A limit-per-Job item is answered only by letting its Jobs go on or stopping them (`spending/job-items.ts`); an access item closes as access is back.
  if (!q || q.payload.notice === "jobLimit" || q.payload.notice === "accessHeld") return false;
  // Each member closes their own of an export or an import; the others are whoever manages the workspace's.
  if (toldEach(q.payload) ? q.addresseeId !== userId : !(await mayAnswer(tx, workspaceId, q.id, userId))) return false;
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
  await recordAudit(tx, answered(workspaceId, subjectOf(q), p.period, userId, { answer: "waited" }));
  return true;
}

/** `budget.answered` about `subject`'s budget, by `userId`. */
const answered = (workspaceId: string, subject: Subject, period: BudgetPeriod, userId: string, details: AuditDetails): AuditEntry => ({
  workspaceId,
  ownerId: userId,
  actor: { type: "user", userId },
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
  return (await limitsOf(db, workspaceId)).budget;
}

/** A trigger's agent, by its name now, for its budget's item: none once the trigger is gone (its budget outlives it). */
async function triggerAgentName(db: Db | Tx, triggerId: string): Promise<{ agentName?: string }> {
  const [row] = await db
    .select({ name: recordedAgentNameSql })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(eq(triggers.id, triggerId));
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
 * Opens the item of budget `b`, reached in its period: pushed once to each manager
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
  { now = new Date(), reopened }: { now?: Date; reopened?: ReachedPayload["reopened"] } = {},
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
      await untraced(() => recordAudit(tx, closedBy(workspaceId, open.id, "raised", by)));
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
    amounts: {
      limitCents: toCents(r.limitMicros),
      estimatedMicros: r.settledMicros - subscriptionMicros,
      subscriptionMicros,
      reserveMicros: r.needMicros,
    },
    ...(reopened ? { reopened } : {}),
  };
  return openNotice(tx, r.spendingId, payload);
}

/**
 * The reached budget's item opened again for a person's own work: run `runId` (that person's chat,
 * or a Job they started with a button) paused at budget `b` after its item of the period closed
 * (waited, but not muted). Once per person and period, with `question.asked`; each reader is told of the run only what
 * they may read of it (`hiddenSource`). None while an item is pending or if none ever opened.
 */
export async function reopenFor(
  tx: Tx,
  workspaceId: string,
  b: Applying,
  r: Reach,
  { runId, now = new Date() }: { runId: string; now?: Date },
): Promise<string | null> {
  const items = await itemsOn(tx, r.spendingId);
  if (items.length === 0 || items.some((i) => i.status === "pending")) return null;
  const [run] = await tx
    .select({
      ownerId: runs.ownerId,
      // Its conversation, or what consulted it there, is a chat: a private trigger's Jobs are as any trigger's.
      inConversation: sql<boolean>`exists (select 1 from ${runs} c where c.id = runs.conversation_id and (c.source <> 'agent' or c.def is null or c.def #>> '{trigger,field,type}' = 'chat'))`,
      cause: sql<string | null>`${runs.cause}->>'kind'`,
    })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId)));
  // A chat, or what it consulted or opened: to whoever can't read it, that a private conversation paused.
  const kind = run?.inConversation ? "chat" : run?.cause === "user" ? "job" : null;
  const person = run?.ownerId;
  if (!person || !kind) return null;
  if (items.some((i) => (i.payload as ReachedPayload).reopened?.for === person)) return null;
  // Only the period's figures, as it was first told: nothing of the run that reopened it but its line, hidden at each read.
  const id = await openReached(tx, workspaceId, b, { ...r, needMicros: null }, { now, reopened: { kind, since: now.toISOString(), for: person, runId } });
  if (!id) return null;
  const filed = await filedUnder(tx, r.spendingId);
  // Not in the run's trace, which its other rows carry: it would say whose conversation paused.
  await untraced(() =>
    recordAudit(tx, {
      workspaceId,
      ownerId: null,
      actor: { type: "scheduler" },
      ...filed,
      action: "question.asked",
      resource: { type: "question", id },
      details: { questionKind: "notice", scope: b.scope },
    }),
  );
  return id;
}

/** The Audit row of an item its budget let go (its reset, or a raise or a removal by whoever set it), or its automations' release. */
const closedBy = (workspaceId: string, id: string, decision: "reset" | "raised" | "removed" | "released", by: AnsweredBy): AuditEntry => ({
  workspaceId,
  ownerId: null,
  // Its closing follows from what the budget did (its own write is the setter's `budget.set`), whoever's read runs it.
  actor: { type: "scheduler" },
  action: "question.answered",
  resource: { type: "question", id },
  details: { questionKind: "notice", decision, answeredBy: by.type === "user" ? "person" : "nobody" },
});

/** Closes reached item `id` as gone on at `end`, its period's reset, in the Audit too: false when it was closed meanwhile. */
async function closeReset(tx: Tx, workspaceId: string, id: string, end: Date): Promise<boolean> {
  if (!(await close(tx, id, { kind: "notice", action: "reset" }, { type: "nobody" }, end))) return false;
  await recordAudit(tx, closedBy(workspaceId, id, "reset", { type: "nobody" }));
  return true;
}

/** Closes the reached item still open on `spendingId`, the row its caller locked of a period over at `end`, before another period joins it (`setTimeZone`). */
export async function closeEnded(tx: Tx, workspaceId: string, spendingId: string, end: Date) {
  for (const q of await pendingOf(tx, workspaceId, "reached", eq(questions.spendingId, spendingId))) await closeReset(tx, workspaceId, q.id, end);
}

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
        return closeReset(tx, workspaceId, q.id, end);
      });
      if (reset) closed++;
      continue;
    }
    const subject = subjectOf(q);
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
      await recordAudit(tx, closedBy(workspaceId, q.id, budget ? "raised" : "removed", by));
      return true;
    });
    if (done) closed++;
  }
  return closed;
}

/**
 * A budget a person just set, against what its period spent at this write. At or below it, they
 * decided its work pauses, as their `budget.set` records, so its reach is claimed now on its row and
 * opens no item. Above it, its period's reach is let go, so its next reach opens an item.
 */
export async function claimDecided(tx: Tx, workspaceId: string, subject: Subject, budget: Budget, now = new Date()) {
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
  subject: Subject,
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
 * Mutes a pending item of an agent's or a trigger's budget, as manager `userId`, for the rest of the
 * month its period is in, in the budget time zone: it closes as waited for everyone, `budget.answered` records `muted`, and its
 * budget's later reaches open no item until then (`muted`). Checked at use, as `acknowledgeNotice`.
 * `none` when there is no such item, `notMutable` for any other notice.
 */
export async function muteNotice(tx: Tx, workspaceId: string, questionId: string, userId: string): Promise<"done" | "none" | "notMutable"> {
  // The budget time zone's lock before the item's, as a change of zone takes them.
  const zone = await lockedZone(tx, workspaceId);
  const [q] = (await pendingOf(tx, workspaceId, undefined, eq(questions.id, questionId)).for("update")).filter(isNotice);
  if (!q) return "none";
  const p = q.payload;
  if (p.notice !== "reached" || (p.scope !== "agent" && p.scope !== "trigger")) return "notMutable";
  if (!(await mayAnswer(tx, workspaceId, q.id, userId))) return "none";
  // The month of the item's own period, as its row has it now (a time-zone change moves it), not of the click: last month's item,
  // answered after its reset, mutes nothing new.
  const [row] = await tx.select({ start: spending.periodStart }).from(spending).where(eq(spending.id, q.spendingId!));
  const { end } = await periodOf(tx, "month", zone, row?.start ?? new Date(p.start));
  await close(tx, q.id, { kind: "notice", action: "muted", until: end.toISOString() }, { type: "user", userId });
  await recordAudit(tx, answered(workspaceId, subjectOf(q), p.period, userId, { answer: "muted" }));
  return "done";
}

/**
 * What a person chose about the budget a held Job names (its mark's `by`), reached in its current period, with that period's
 * kind, end and time zone, for whoever reads that Job: "Ana chose to wait…". None while its item waits, or when no one
 * still there answered it.
 */
export async function chosenOf(
  db: Db | Tx,
  workspaceId: string,
  by: { scope: "workspace" | "agent" | "trigger"; id?: string; period: BudgetPeriod },
  now = new Date(),
): Promise<{ name: string; answer: NoticeAnswer; period: BudgetPeriod; end: string; timeZone: string } | null> {
  const [row] = await db
    .select({ answer: questions.answer, answeredBy: questions.answeredBy, payload: questions.payload })
    .from(questions)
    .innerJoin(spending, eq(spending.id, questions.spendingId))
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
  const answer = row?.answer as NoticeAnswer | null | undefined;
  if (!row || (answer?.action !== "waited" && answer?.action !== "muted" && answer?.action !== "topped-up")) return null;
  const payload = row.payload as ReachedPayload;
  const chooser = await answererOf(db, workspaceId, { payload, answer, answeredBy: row.answeredBy });
  const { period, end, timeZone } = payload;
  return chooser && { name: chooser.name, answer, period, end, timeZone };
}
