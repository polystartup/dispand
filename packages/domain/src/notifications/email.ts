import { and, desc, eq, exists, gt, gte, inArray, isNull, ne, not, or, sql } from "drizzle-orm";
import { alias, QueryBuilder } from "drizzle-orm/pg-core";
import { workflowNameFor } from "../workflows/names.ts";
import type { Db } from "../db/client.ts";
import {
  agents,
  emailDeliveries,
  emailSends,
  emailFailureDeliveries,
  notes,
  notificationSettings,
  pageRequests,
  questions,
  runs,
  spending,
  user,
  workflows,
  workspaces,
} from "../db/schema.ts";
import { inScope, type Scope, SYSTEM } from "../db/scope.ts";
import { jobAgentNameFor } from "../jobs/agent-name.ts";
import { failureItemsOf, sourceOf, unacknowledgedFailure } from "../jobs/failures.ts";
import { errorKind, logError } from "../log.ts";
import { type Language, rendered } from "../messages/index.ts";
import { asked, itemText, ofItem, toldKinds } from "../push/items.ts";
import { waitingTotal } from "../questions/waiting.ts";
import { isFor, mayBeFor } from "../spending/items.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { readableRun } from "../workspace/access.ts";
import { authorize } from "../workspace/authorize.ts";
import { notHeld, unlessHeld } from "../workspace/gate.ts";
import type { NoticeEmail } from "./settings.ts";

// Notices by e-mail (Your profile's "E-mail to …"), and notes for whoever turned them on: the push's sentence, how many items wait, a link to the Inbox and how to
// turn them off, never a question's text, an answer, a proposal or why a Job failed. One e-mail per workspace, at most one an hour
// per person and workspace: on an install whose data is separated by workspace, each is sent in its own scope. Each item
// is mailed once to each person (`email_deliveries`, `email_failure_deliveries`), as a push is once to each device: an item
// held back by the hour, escalated to them, or committed late still goes in the next e-mail.

const traces = tracer("push");
const counts = meter("push");

/** How long a mail service has to accept an e-mail, as a push (`push/sender.ts`'s `TIMEOUT_MS`). */
export const EMAIL_TIMEOUT_MS = 15_000;

/** The least time between two e-mails to one person about one workspace. */
export const EMAIL_EVERY_MS = 3_600_000;

const afterOn = (at: typeof questions.createdAt | typeof runs.finishedAt | typeof notes.createdAt) =>
  gt(at, sql`coalesce(${notificationSettings.emailOnAt}, '-infinity'::timestamptz)`);
const unmailed = not(
  exists(
    new QueryBuilder()
      .select({ one: sql`1` })
      .from(emailDeliveries)
      .where(and(eq(emailDeliveries.questionId, questions.id), eq(emailDeliveries.userId, notificationSettings.userId))),
  ),
);
/**
 * Read under SYSTEM: by ids and times, so whether another failure of its source was mailed is left to `failedUnmailed`. Its own
 * e-mail went before it ended: a conversation reopened and failed again is mailed again.
 */
const failedLoose = not(
  exists(
    new QueryBuilder()
      .select({ one: sql`1` })
      .from(emailFailureDeliveries)
      .where(
        and(
          eq(emailFailureDeliveries.runId, runs.id),
          eq(emailFailureDeliveries.userId, notificationSettings.userId),
          gte(emailFailureDeliveries.sentAt, runs.finishedAt),
        ),
      ),
  ),
);
const mailedRun = alias(runs, "mailed_run");
/** Not mailed, and no other failure of its source still unacknowledged was: one e-mail per source until it is. */
const failedUnmailed = not(
  exists(
    new QueryBuilder()
      .select({ one: sql`1` })
      .from(emailFailureDeliveries)
      .innerJoin(mailedRun, eq(mailedRun.id, emailFailureDeliveries.runId))
      .where(
        and(
          eq(emailFailureDeliveries.userId, notificationSettings.userId),
          or(
            and(eq(mailedRun.id, runs.id), gte(emailFailureDeliveries.sentAt, runs.finishedAt)),
            and(
              ne(mailedRun.id, runs.id),
              eq(mailedRun.ownerId, runs.ownerId),
              eq(mailedRun.workspaceId, runs.workspaceId),
              unacknowledgedFailure(mailedRun),
              eq(sourceOf(mailedRun), sourceOf()),
            ),
          ),
        ),
      ),
  ),
);

/**
 * Each workspace's people with e-mail on and something not yet mailed to them (`emailItems`), as scopes, read under SYSTEM:
 * by ids, kinds, flags and times only. Whose an item is exactly, and whether their address is verified, is read in their scope.
 */
export function emailTargets(db: Db): Promise<Scope[]> {
  return inScope(SYSTEM, async () => {
    const target = { organizationId: workspaces.organizationId, workspaceId: workspaces.id, userId: notificationSettings.userId };
    const waitingFor = await db
      .selectDistinct(target)
      .from(questions)
      .leftJoin(runs, eq(runs.id, questions.runId))
      .leftJoin(spending, eq(spending.id, questions.spendingId))
      .leftJoin(pageRequests, eq(pageRequests.id, questions.pageRequestId))
      .innerJoin(workspaces, ofItem)
      .innerJoin(
        notificationSettings,
        and(eq(notificationSettings.email, true), eq(notificationSettings.waiting, true), mayBeFor(db, notificationSettings.userId, spending.workspaceId)),
      )
      .where(and(isNull(workspaces.heldAt), asked, afterOn(questions.createdAt), unmailed));
    const failedFor = await db
      .selectDistinct(target)
      .from(runs)
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .innerJoin(
        notificationSettings,
        and(eq(notificationSettings.userId, runs.ownerId), eq(notificationSettings.email, true), eq(notificationSettings.jobFailed, true)),
      )
      .where(and(notHeld(runs.workspaceId), eq(runs.status, "failed"), isNull(runs.failureAcknowledgedAt), afterOn(runs.finishedAt), failedLoose));
    // A note its person turned notes on for, unread and not mailed: once each (`notes.emailed_at`).
    const notedFor = await db
      .selectDistinct(target)
      .from(notes)
      .innerJoin(runs, eq(runs.id, notes.runId))
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .innerJoin(
        notificationSettings,
        and(eq(notificationSettings.userId, notes.addresseeId), eq(notificationSettings.email, true), eq(notificationSettings.note, true)),
      )
      .where(and(notHeld(runs.workspaceId), isNull(notes.readAt), isNull(notes.emailedAt), afterOn(notes.createdAt)));
    return [...new Map([...waitingFor, ...failedFor, ...notedFor].map((t) => [`${t.workspaceId}\u0000${t.userId}`, t])).values()];
  });
}

const person = {
  to: user.email,
  chosen: user.language,
  emailedAt: emailSends.sentAt,
};
const lastSend = and(eq(emailSends.userId, notificationSettings.userId), eq(emailSends.workspaceId, workspaces.id));
const mailing = (what: "waiting" | "jobFailed" | "note") => and(eq(notificationSettings.email, true), eq(notificationSettings[what], true));

/** What waits for each person with e-mail on and wasn't mailed to them, and their failures, newest first; only to a verified address. */
async function emailItems(db: Db) {
  const waiting = await db
    .select({
      ...person,
      organizationId: workspaces.organizationId,
      workspaceId: workspaces.id,
      ownerId: notificationSettings.userId,
      at: questions.createdAt,
      itemId: questions.id,
      route: questions.route,
      kind: questions.kind,
      payload: questions.payload,
      spendingId: questions.spendingId,
      pageRequestId: questions.pageRequestId,
      trial: sql<boolean>`(${runs.trigger}->>'trial') is not null`,
      agentName: jobAgentNameFor({ db, ownerId: notificationSettings.userId }),
      workflowName: workflowNameFor({ db, ownerId: notificationSettings.userId }),
    })
    .from(questions)
    .leftJoin(runs, eq(runs.id, questions.runId))
    .leftJoin(spending, eq(spending.id, questions.spendingId))
    .leftJoin(pageRequests, eq(pageRequests.id, questions.pageRequestId))
    .innerJoin(workspaces, ofItem)
    .innerJoin(notificationSettings, and(mailing("waiting"), isFor(db, notificationSettings.userId, spending.workspaceId)))
    .innerJoin(user, and(eq(user.id, notificationSettings.userId), eq(user.emailVerified, true)))
    .leftJoin(emailSends, lastSend)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(workflows, eq(workflows.id, runs.workflowId))
    .where(and(isNull(workspaces.heldAt), asked, toldKinds, afterOn(questions.createdAt), unmailed));
  const failed = await db
    .select({
      ...person,
      organizationId: workspaces.organizationId,
      workspaceId: workspaces.id,
      ownerId: notificationSettings.userId,
      at: runs.finishedAt,
      itemId: runs.id,
      agentName: jobAgentNameFor({ db, ownerId: notificationSettings.userId }),
      workflowName: workflowNameFor({ db, ownerId: notificationSettings.userId }),
    })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .innerJoin(notificationSettings, and(eq(notificationSettings.userId, runs.ownerId), mailing("jobFailed")))
    .innerJoin(user, and(eq(user.id, notificationSettings.userId), eq(user.emailVerified, true)))
    .leftJoin(emailSends, lastSend)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(workflows, eq(workflows.id, runs.workflowId))
    .where(and(notHeld(runs.workspaceId), unacknowledgedFailure(), afterOn(runs.finishedAt), failedUnmailed))
    .orderBy(desc(runs.finishedAt));
  const noted = await db
    .select({
      ...person,
      organizationId: workspaces.organizationId,
      workspaceId: workspaces.id,
      ownerId: notificationSettings.userId,
      at: notes.createdAt,
      itemId: notes.id,
      agentName: jobAgentNameFor({ db, ownerId: notificationSettings.userId }),
    })
    .from(notes)
    .innerJoin(runs, eq(runs.id, notes.runId))
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .innerJoin(notificationSettings, and(eq(notificationSettings.userId, notes.addresseeId), mailing("note")))
    .innerJoin(user, and(eq(user.id, notificationSettings.userId), eq(user.emailVerified, true)))
    .leftJoin(emailSends, lastSend)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(and(notHeld(runs.workspaceId), isNull(notes.readAt), isNull(notes.emailedAt), afterOn(notes.createdAt)));
  return [
    ...waiting.map((w) => ({ ...w, failed: false as const, note: false as const })),
    ...failed.map((f) => ({ ...f, failed: true as const, note: false as const, route: null, kind: "failed", payload: null })),
    ...noted.map((n) => ({ ...n, failed: false as const, note: true as const, route: null, kind: "note", payload: null, workflowName: null })),
  ].sort((a, b) => Number(b.at) - Number(a.at));
}

type Row = Awaited<ReturnType<typeof emailItems>>[number];

/**
 * A name a member wrote, as an e-mail puts it: letters, digits, spaces and `'’_-` only, on one line, so it can't make a
 * link nor a line of its own; the e-mail's only links are Dispand's two.
 */
export const mailLabel = (name: string) =>
  name
    .replace(/[^\p{L}\p{N}\p{M} '’_-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

/** How many people's e-mails go at once (`sendEmails`). */
const EMAILS_AT_ONCE = 4;

/**
 * Mails each person in the current scope what came for them and wasn't mailed yet, one e-mail per workspace and at most one an
 * hour each: the newest item's
 * sentence and how many items wait. `stillTheirs` checks an escalation at use, before their role, as a push does. Answers
 * how long until a person held back by the hour may be mailed, if any.
 */
export async function sendEmails(
  db: Db,
  send: NoticeEmail,
  appUrl: string,
  stillTheirs: (item: { itemId: string; ownerId: string }) => Promise<boolean>,
  now = Date.now(),
): Promise<{ failed: boolean; retryIn?: number }> {
  const rows = await emailItems(db);
  const byPerson = new Map<string, Row[]>();
  for (const row of rows) {
    const key = `${row.ownerId}\u0000${row.workspaceId}`;
    byPerson.set(key, [...(byPerson.get(key) ?? []), row]);
  }
  let failed = false;
  let retryIn: number | undefined;
  const mailPerson = async (group: Row[]) => {
    const { ownerId } = group[0]!;
    const last = group[0]!.emailedAt;
    if (last && now - last.getTime() < EMAIL_EVERY_MS) {
      const wait = last.getTime() + EMAIL_EVERY_MS - now;
      retryIn = Math.min(retryIn ?? wait, wait);
      return;
    }
    const settled: Row[] = [];
    for (const item of group) if (!item.route || (await stillTheirs({ itemId: item.itemId, ownerId }))) settled.push(item);
    // Their role now in each workspace an item is of: one removed from it gets nothing more of it.
    const allowed = new Set<string>();
    for (const workspaceId of new Set(settled.map((i) => i.workspaceId))) {
      const { organizationId } = settled.find((i) => i.workspaceId === workspaceId)!;
      if (await authorize(db, ownerId, organizationId, workspaceId)) allowed.add(workspaceId);
    }
    // And whether each waiting item is still for them now, as a push checks it (`waitingKind.theirs`): a manager made member gets no budget notice.
    const stillFor = new Set<string>();
    for (const workspaceId of allowed) {
      const ids = settled.filter((i) => !i.failed && !i.note && i.workspaceId === workspaceId).map((i) => i.itemId);
      if (ids.length > 0) {
        const rows = await db
          .select({ id: questions.id })
          .from(questions)
          .where(and(inArray(questions.id, ids), isFor(db, ownerId, workspaceId)));
        for (const row of rows) stillFor.add(row.id);
      }
      // A failed Job's: one whose run they may read now (`readableRun`, its limits included).
      const failedIds = settled.filter((i) => i.failed && i.workspaceId === workspaceId).map((i) => i.itemId);
      if (failedIds.length > 0) {
        const readable = await db
          .select({ id: runs.id })
          .from(runs)
          .where(and(inArray(runs.id, failedIds), eq(runs.workspaceId, workspaceId), readableRun({ db, ownerId })));
        for (const row of readable) stillFor.add(row.id);
      }
      // A note: still theirs, of a run in that workspace they may read now, unread, and notes still on for them.
      const noteIds = settled.filter((i) => i.note && i.workspaceId === workspaceId).map((i) => i.itemId);
      if (noteIds.length === 0) continue;
      const unread = await db
        .select({ id: notes.id })
        .from(notes)
        .innerJoin(runs, eq(runs.id, notes.runId))
        .innerJoin(notificationSettings, and(eq(notificationSettings.userId, notes.addresseeId), eq(notificationSettings.note, true)))
        .where(
          and(
            inArray(notes.id, noteIds),
            eq(notes.addresseeId, ownerId),
            eq(runs.workspaceId, workspaceId),
            isNull(notes.readAt),
            readableRun({ db, ownerId }),
          ),
        );
      for (const row of unread) stillFor.add(row.id);
    }
    const items = settled.filter((i) => allowed.has(i.workspaceId) && stillFor.has(i.itemId));
    if (items.length > 0 && !(await emailOne(db, send, appUrl, items))) failed = true;
  };
  // A few people at a time: a mail service slow to answer holds each one's e-mail up to its timeout, not everyone's in a row.
  const groups = [...byPerson.values()];
  const next = async () => {
    for (let group = groups.shift(); group; group = groups.shift()) await mailPerson(group);
  };
  await Promise.all(Array.from({ length: Math.min(EMAILS_AT_ONCE, groups.length) }, next));
  return { failed, retryIn };
}

/** One e-mail about one workspace: claimed first (`email_sends`, `sending` until it is over), so two flushes never both send it; given back if it couldn't go, to be tried again. */
async function emailOne(db: Db, send: NoticeEmail, appUrl: string, items: Row[]): Promise<boolean> {
  const newest = items[0]!;
  const { ownerId, workspaceId } = newest;
  const ours = and(eq(emailSends.userId, ownerId), eq(emailSends.workspaceId, workspaceId));
  return inSpan(traces, "push.email", { "dispand.push.count": items.length }, errorKind, async (span) => {
    // Still on, and still to the verified address read: a switch turned off or an address changed meanwhile wins.
    const [still] = await db
      .select({ one: sql`1` })
      .from(notificationSettings)
      .innerJoin(user, eq(user.id, notificationSettings.userId))
      .where(and(eq(notificationSettings.userId, ownerId), eq(notificationSettings.email, true), eq(user.email, newest.to), eq(user.emailVerified, true)));
    if (!still) return true;
    // A hold refuses the claim, or waits for it.
    const claimed = await unlessHeld(async () =>
      newest.emailedAt
        ? await db
            .update(emailSends)
            .set({ sentAt: new Date(), sending: true })
            .where(and(ours, eq(emailSends.sentAt, newest.emailedAt)))
            .returning({ userId: emailSends.userId })
        : await db
            .insert(emailSends)
            .values({ userId: ownerId, workspaceId, sentAt: new Date(), sending: true })
            .onConflictDoNothing()
            .returning({ userId: emailSends.userId }),
    );
    if (!claimed?.length) return true;
    let outcome = "sent";
    try {
      // The language the person chose in Settings, else English: an e-mail has no browser to ask.
      const language = (newest.chosen ?? "en") as Language;
      const reader = { db, job: undefined, ownerId };
      const count = (await waitingTotal(db, ownerId, workspaceId)) + (await failureItemsOf(reader, workspaceId));
      const sentence = newest.failed
        ? rendered(language, "push.failed", { agent: mailLabel(newest.agentName ?? newest.workflowName ?? ""), count: 1 })
        : newest.note
          ? rendered(language, "push.note", { agent: mailLabel(newest.agentName ?? ""), count: 1 })
          : await itemText(db, newest, language, 1, mailLabel);
      const text = [
        sentence,
        "",
        // Only notes counted: the mail sends them to the note rather than saying "0 items wait".
        `${count === 0 ? rendered(language, "email.noteOnly") : rendered(language, "email.waiting", { count })} ${appUrl}/inbox?w=${workspaceId}`,
        "",
        `${rendered(language, "email.off")} ${appUrl}/profile#notifications`,
        rendered(language, "email.noReply"),
      ].join("\n");
      const sent = send({
        to: newest.to,
        subject: count === 0 ? rendered(language, "email.noteSubject") : rendered(language, "email.subject", { count }),
        text,
      });
      // A mail service that never answers mustn't hold every push back: past the push's own limit, it failed.
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), EMAIL_TIMEOUT_MS)));
      await Promise.race([sent, late]).finally(() => clearTimeout(timer));
    } catch (err) {
      outcome = "failed";
      logError("push.email failed", err);
      await unlessHeld(async () => {
        if (newest.emailedAt) await db.update(emailSends).set({ sentAt: newest.emailedAt, sending: false }).where(ours);
        else await db.delete(emailSends).where(ours);
      });
      return false;
    } finally {
      span.setAttribute("dispand.result", outcome);
      counts.counter("dispand.push.emailed").add(1, { "dispand.result": outcome });
    }
    await unlessHeld(async () => {
      const questionIds = items.filter((i) => !i.failed && !i.note).map((i) => i.itemId);
      const noteIds = items.filter((i) => i.note).map((i) => i.itemId);
      if (noteIds.length > 0) await db.update(notes).set({ emailedAt: new Date() }).where(inArray(notes.id, noteIds));
      const runIds = items.filter((i) => i.failed).map((i) => i.itemId);
      if (questionIds.length > 0)
        await db
          .insert(emailDeliveries)
          .values(questionIds.map((questionId) => ({ questionId, userId: ownerId })))
          .onConflictDoNothing();
      if (runIds.length > 0)
        await db
          .insert(emailFailureDeliveries)
          .values(runIds.map((runId) => ({ runId, userId: ownerId })))
          .onConflictDoUpdate({ target: [emailFailureDeliveries.runId, emailFailureDeliveries.userId], set: { sentAt: sql`now()` } });
      // Over once what it said is written: a hold waits for both.
      await db.update(emailSends).set({ sending: false }).where(ours);
    });
    return true;
  });
}
