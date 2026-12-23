import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { notificationSettings } from "../db/schema.ts";
import { ANY_WORKSPACE } from "../engine/engine.ts";
import { notJob, signedInProcedure } from "../rpc/context.ts";

// What a person hears about and how: theirs, whichever workspace they open, and never written by an agent.

/** No row: the defaults, as each column's. */
export const DEFAULT_SETTINGS = { waiting: true, jobFailed: true, push: true };

/** Whether `ownerId` hears of `what` by push, as an SQL condition: their row's, or the default. */
export const pushes = (ownerId: unknown, what: "waiting" | "jobFailed") =>
  sql`coalesce((select ${sql.identifier(what === "waiting" ? "waiting" : "job_failed")} and push from ${notificationSettings} where ${notificationSettings.userId} = ${ownerId}), true)`;

const get = signedInProcedure.use(notJob).handler(async ({ context }) => {
  const [row] = await context.db
    .select({ waiting: notificationSettings.waiting, jobFailed: notificationSettings.jobFailed, push: notificationSettings.push })
    .from(notificationSettings)
    .where(eq(notificationSettings.userId, context.ownerId));
  return row ?? DEFAULT_SETTINGS;
});

/** Changes the switches given, keeps the others. */
const update = signedInProcedure
  .use(notJob)
  .input(z.object({ waiting: z.boolean(), jobFailed: z.boolean(), push: z.boolean() }).partial())
  .handler(async ({ context, input }) => {
    const [row] = await context.db
      .insert(notificationSettings)
      .values({ ...DEFAULT_SETTINGS, ...input, userId: context.ownerId })
      .onConflictDoUpdate({ target: notificationSettings.userId, set: { ...input, updatedAt: new Date() } })
      .returning({ waiting: notificationSettings.waiting, jobFailed: notificationSettings.jobFailed, push: notificationSettings.push });
    // A switch turned back on: what still waits goes now, not at the next change.
    context.engine.questionChanges.publish(ANY_WORKSPACE, true);
    return row!;
  });

export const notifications = { get, update };
