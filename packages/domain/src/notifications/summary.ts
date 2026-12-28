import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { morningSummaries, notificationSettings, organizationMembers, pushSubscriptions, user, workspaceMembers, workspaces } from "../db/schema.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { logError } from "../log.ts";
import { type Language, rendered } from "../messages/index.ts";
import { meter } from "../telemetry/index.ts";
import { knownTimezone } from "../workflows/schedule.ts";
import type { NoticeEmail } from "./settings.ts";

// A person's morning summary (Your profile's "A morning summary, at …"): once a day in each of their workspaces, at the hour
// they chose, and only when `awaySummary` has something to say. What goes is one fixed sentence that opens `/summary`, which
// reads the rest. `PushSender.summarize` runs it.

const counts = meter("push");

/** The hour a summary not sent yet is skipped for the day; one chosen for that very hour has until it is over. */
const LAST_HOUR = 11;

/** The day and the hour of `now` on the clock of `timeZone`. */
function localTime(now: Date, timeZone: string): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
  const of = Object.fromEntries(parts.formatToParts(now).map((p) => [p.type, p.value]));
  return { day: `${of.year}-${of.month}-${of.day}`, hour: Number(of.hour) };
}

/** The day on the person's clock when their summary is due at `now`, else undefined: past their hour, before the cutoff, and not claimed that day. */
export function dueDay({ hour, timeZone, summarizedOn }: { hour: number; timeZone: string; summarizedOn: string | null }, now: Date): string | undefined {
  const local = localTime(now, timeZone);
  const due = local.hour >= hour && local.hour < Math.max(LAST_HOUR, hour + 1);
  // Never a day before the last one: a zone changed for one further west doesn't make a second summary.
  return due && (summarizedOn === null || summarizedOn < local.day) ? local.day : undefined;
}

/** Each person's summaries due at `now`, one per workspace they can open, read under SYSTEM: by ids, times and the hour chosen only. */
export async function dueSummaries(db: Db, now: Date) {
  const rows = await inScope(SYSTEM, () =>
    db
      .select({
        organizationId: workspaces.organizationId,
        workspaceId: workspaces.id,
        userId: notificationSettings.userId,
        hour: notificationSettings.summaryHour,
        timeZone: notificationSettings.summaryTimeZone,
        summarizedOn: morningSummaries.summarizedOn,
        summarizedFrom: morningSummaries.summarizedFrom,
        summarizedAt: morningSummaries.summarizedAt,
      })
      .from(notificationSettings)
      .innerJoin(user, and(eq(user.id, notificationSettings.userId), isNull(user.archivedAt)))
      .innerJoin(organizationMembers, eq(organizationMembers.userId, notificationSettings.userId))
      .innerJoin(workspaces, eq(workspaces.organizationId, organizationMembers.organizationId))
      .leftJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, notificationSettings.userId)))
      .leftJoin(morningSummaries, and(eq(morningSummaries.workspaceId, workspaces.id), eq(morningSummaries.userId, notificationSettings.userId)))
      // A held workspace takes no claim: its summary comes once it is released, from where the last one ended.
      .where(
        and(
          isNotNull(notificationSettings.summaryHour),
          isNull(workspaces.heldAt),
          or(eq(organizationMembers.role, "owner"), isNotNull(workspaceMembers.userId)),
        ),
      ),
  );
  return rows.flatMap(({ hour, timeZone, ...row }) => {
    if (hour === null || timeZone === null || !knownTimezone(timeZone)) return [];
    const due = { ...row, hour, timeZone };
    const today = dueDay(due, now);
    return today ? [{ ...due, today }] : [];
  });
}

export type DueSummary = Awaited<ReturnType<typeof dueSummaries>>[number];

/** Takes the day for this sweep: false when another took it since `due` was read (the row's lock makes the second wait, then find it changed). */
export async function claimSummary(db: Db, due: DueSummary): Promise<boolean> {
  const claimed = await db
    .insert(morningSummaries)
    .values({ workspaceId: due.workspaceId, userId: due.userId, summarizedOn: due.today })
    .onConflictDoUpdate({
      target: [morningSummaries.workspaceId, morningSummaries.userId],
      set: { summarizedOn: due.today },
      // With no row read, one there now is another sweep's.
      setWhere: due.summarizedOn === null ? sql`false` : eq(morningSummaries.summarizedOn, due.summarizedOn),
    })
    .returning({ userId: morningSummaries.userId });
  return claimed.length > 0;
}

/** The row as this sweep claimed it. */
const claimedRow = (due: DueSummary) =>
  and(eq(morningSummaries.workspaceId, due.workspaceId), eq(morningSummaries.userId, due.userId), eq(morningSummaries.summarizedOn, due.today));

/** The claimed summary's period, which its page reads; the next one starts at `at`. */
export const recordPeriod = (db: Db, due: DueSummary, { from, at }: { from: Date | null; at: Date }) =>
  db.update(morningSummaries).set({ summarizedFrom: from, summarizedAt: at }).where(claimedRow(due));

/** Gives the day back, so the next sweep tries again; the period still starts at `since`, on a later day too. */
export async function returnClaim(db: Db, due: DueSummary, since: Date): Promise<void> {
  const dayBefore = new Date(Date.parse(due.today) - 86_400_000).toISOString().slice(0, 10);
  await db
    .update(morningSummaries)
    .set({ summarizedOn: due.summarizedOn ?? dayBefore, summarizedFrom: due.summarizedFrom, summarizedAt: since })
    .where(claimedRow(due));
}

/** Where the person hears of it now: their devices with push on, and their verified address with e-mail on. Neither once they turned it off. */
export async function reachable(db: Db, { userId }: DueSummary) {
  const [on] = await db
    .select({ push: notificationSettings.push, email: notificationSettings.email, to: user.email, verified: user.emailVerified, language: user.language })
    .from(notificationSettings)
    .innerJoin(user, eq(user.id, notificationSettings.userId))
    .where(and(eq(notificationSettings.userId, userId), isNotNull(notificationSettings.summaryHour)));
  const devices = on?.push
    ? await db
        .select({
          subscriptionId: pushSubscriptions.id,
          endpoint: pushSubscriptions.endpoint,
          keys: pushSubscriptions.keys,
          language: pushSubscriptions.language,
        })
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.ownerId, userId))
    : [];
  return {
    devices: devices.map((d) => ({ ...d, chosen: on!.language })),
    // The language the person chose in Settings, else English: an e-mail has no browser to ask.
    mailTo: on?.email && on.verified ? { to: on.to, language: (on.language ?? "en") as Language } : undefined,
  };
}

/**
 * The summary's e-mail: the push's sentence, a link to its page, and how to turn e-mail off. It isn't one of the hourly ones.
 * Answers sent, refused (the mailer said so) or failed (it may have gone, as when it hasn't answered within `timeoutMs`).
 */
export async function mailSummary(
  send: NoticeEmail,
  appUrl: string,
  workspaceId: string,
  { to, language }: { to: string; language: Language },
  timeoutMs: number,
) {
  const sentence = rendered(language, "push.summary");
  const text = [
    sentence,
    "",
    `${appUrl}/summary?w=${encodeURIComponent(workspaceId)}`,
    "",
    `${rendered(language, "email.off")} ${appUrl}/profile#notifications`,
    rendered(language, "email.noReply"),
  ].join("\n");
  let outcome = "sent";
  let refused = false;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      send({ to, subject: sentence, text }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DOMException("The mailer didn't answer in time", "TimeoutError")), timeoutMs);
      }),
    ]);
  } catch (err) {
    outcome = "failed";
    refused = (err as { refused?: unknown } | undefined)?.refused === true;
    logError("push.summary email failed", err);
  } finally {
    clearTimeout(timer);
  }
  counts.counter("dispand.push.emailed").add(1, { "dispand.result": outcome });
  return refused ? "refused" : outcome;
}

/** The period of the person's last summary that reached them in the workspace, or null. */
export async function lastSummary(db: Db, { userId, workspaceId }: { userId: string; workspaceId: string }): Promise<{ since: Date; until: Date } | null> {
  const [row] = await db
    .select({ since: morningSummaries.summarizedFrom, until: morningSummaries.summarizedAt })
    .from(morningSummaries)
    .where(and(eq(morningSummaries.workspaceId, workspaceId), eq(morningSummaries.userId, userId)));
  return row?.since && row.until ? { since: row.since, until: row.until } : null;
}
