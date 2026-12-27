import { and, inArray, isNull, not, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import { runs } from "../db/schema.ts";
import type { Engine } from "../engine/engine.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { visibleJobs } from "../jobs/procedures.ts";
import type { Admitted } from "../rpc/context.ts";
import { runNotFound } from "../workspace/access.ts";

// What a page does in Dispand itself, beyond its tables and starts: as the person who has it open, with no more than a member's
// reach, even for a manager (a manager's reach is a power of its own, which only a manager approves), and only on their click,
// which the app checks (`apps/web/src/lib/page-calls.ts`).

type Actor = { db: Db | Tx } & Pick<Admitted, "actorId" | "access">;

/**
 * A Job `actorId` started themselves: by hand, through Stem, from a page they had open (`startedByHand`, `starterOf`), by
 * pressing Try on a trigger (`trial`), or by running one of theirs again, both keeping the trigger's cause (`jobs/rerun.ts`). Not one that only runs for them, as a
 * schedule's Job runs for its trigger's person, nor one another person ran again for them (`byOther`).
 */
export const startedBy = (actorId: string): SQL<boolean> =>
  // False, never null, for a Job whose person was deleted.
  sql<boolean>`coalesce(${runs.ownerId} = ${actorId} and (${runs.cause}->>'kind' in ('user', 'stem', 'page') or ${runs.rerunOf} is not null or ${runs.trigger}->>'trial' = 'true') and ${runs.trigger}->>'byOther' is null, false)`;

/**
 * What an act's transaction does for its page: `hold` it first, refusing the act once the version that allowed it is no
 * longer the page's, and holding it so until the act is made; `ok` writes its Audit row in that transaction, and `committed`
 * says it committed.
 */
export type ActPage = { hold: (tx: Tx) => Promise<void>; ok: (tx: Tx, jobId: string) => Promise<void>; committed: () => void };

/** An act a page makes: its input, and what it does. */
export type PageAct = {
  name: string;
  input: z.ZodType;
  act: (context: Actor & { db: Db; engine: Engine }, input: never, page: ActPage) => Promise<unknown>;
};

/** Of `ids`, the Jobs still going that `context`'s person started in the workspace: never a conversation's or one marked for managers. */
const stoppable = async (context: Actor, ids: string[]) =>
  (
    await context.db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          inArray(runs.id, ids),
          visibleJobs(context),
          startedBy(context.actorId),
          isNull(runs.conversationId),
          not(runs.managersOnly),
          inArray(runs.status, ACTIVE_RUN),
        ),
      )
  ).map((r) => r.id);

/** Stops a Job the person started themselves, checked again under its lock: a Job marked for managers meanwhile goes on. */
const jobsStop: PageAct = {
  name: "jobs_stop",
  input: z.object({ runId: z.string().max(64) }),
  act: async (context, { runId }: { runId: string }, page) => {
    const out = await context.db.transaction(async (tx) => {
      await page.hold(tx);
      const at = { ...context, db: tx };
      const done = await context.engine.stopRuns(tx, await stoppable(at, [runId]), (locked) => stoppable(at, locked));
      if (!done.stopped.length) throw runNotFound();
      await page.ok(tx, runId);
      return done.out;
    });
    page.committed();
    context.engine.settled(out);
    return { id: runId };
  },
};

/** Every act a page makes in Dispand itself, by its call's name: each given by one power (`pages/powers.ts`). */
export const PAGE_ACTS: PageAct[] = [jobsStop];
