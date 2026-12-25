import { ORPCError } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { notificationSettings, user } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { notJob, signedInProcedure } from "../rpc/context.ts";
import { knownTimezone } from "../workflows/schedule.ts";

// What a person hears about and how: theirs, whichever workspace they open, and never written by an agent.

/** No row: the defaults, as each column's. */
export const DEFAULT_SETTINGS = { waiting: true, jobFailed: true, note: false, push: true, email: false, summaryHour: null, summaryTimeZone: null };

/**
 * How an install sends a notice by e-mail (`buildApp`'s `noticeEmail`): an edition that sends mail gives one; a plain
 * install has none, and offers no e-mail. `text` is plain text; replies to it aren't read.
 * It rejects with an error whose `refused` is true only when the mail surely didn't go: any other error may have sent it.
 */
export type NoticeEmail = (mail: { to: string; subject: string; text: string }) => Promise<void>;

const COLUMN = { waiting: "waiting", jobFailed: "job_failed", note: "note" } as const;
/** Whether `ownerId` hears of `what` by push, as an SQL condition: their row's, or the default (notes off). */
export const pushes = (ownerId: unknown, what: keyof typeof COLUMN) =>
  sql`coalesce((select ${sql.identifier(COLUMN[what])} and push from ${notificationSettings} where ${notificationSettings.userId} = ${ownerId}), ${DEFAULT_SETTINGS[what]})`;

const columns = {
  waiting: notificationSettings.waiting,
  jobFailed: notificationSettings.jobFailed,
  note: notificationSettings.note,
  push: notificationSettings.push,
  email: notificationSettings.email,
  summaryHour: notificationSettings.summaryHour,
  summaryTimeZone: notificationSettings.summaryTimeZone,
};

/**
 * The person's switches, and whether e-mail can reach them: `noMail` on an install that sends none, `unverified`
 * while their address isn't verified (nothing goes to it then), else `ready`, with the address it goes to.
 */
const get = signedInProcedure.use(notJob).handler(async ({ context }) => {
  const [row] = await context.db.select(columns).from(notificationSettings).where(eq(notificationSettings.userId, context.ownerId));
  const [person] = await context.db.select({ email: user.email, verified: user.emailVerified }).from(user).where(eq(user.id, context.ownerId));
  const mail = !context.noticeEmail ? "noMail" : person?.verified ? "ready" : "unverified";
  return { ...(row ?? DEFAULT_SETTINGS), mail, address: person?.email ?? "" } as const;
});

/** Changes the switches given, keeps the others. E-mail turns on only where it can reach the person. */
const update = signedInProcedure
  .use(notJob)
  .input(
    z
      .object({
        waiting: z.boolean(),
        jobFailed: z.boolean(),
        note: z.boolean(),
        push: z.boolean(),
        email: z.boolean(),
        // The morning summary's hour, null to turn it off.
        summaryHour: z.int().min(5).max(11).nullable(),
        summaryTimeZone: z.string().max(64).refine(knownTimezone, "workflows.schedule.unknownTimezone"),
      })
      .partial()
      // An hour means nothing without its zone.
      .refine((i) => i.summaryHour == null || i.summaryTimeZone !== undefined, "workflows.schedule.unknownTimezone"),
  )
  .handler(async ({ context, input }) => {
    if (input.email) {
      const [person] = await context.db.select({ verified: user.emailVerified }).from(user).where(eq(user.id, context.ownerId));
      if (!context.noticeEmail || !person?.verified) throw new ORPCError("BAD_REQUEST", message("notifications.noEmail"));
    }
    // Turned on: only what comes from now on is mailed.
    const set = { ...input, ...(input.email ? { emailOnAt: new Date() } : {}) };
    const [row] = await context.db
      .insert(notificationSettings)
      .values({ ...DEFAULT_SETTINGS, ...set, userId: context.ownerId })
      .onConflictDoUpdate({ target: notificationSettings.userId, set: { ...set, updatedAt: new Date() } })
      .returning(columns);
    // A switch turned back on: what still waits goes now, not at the next change.
    context.engine.pushChanged();
    return row!;
  });

export const notifications = { get, update };
