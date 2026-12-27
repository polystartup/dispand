import { and, eq, isNull, not } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { runs } from "../db/schema.ts";
import type { Engine } from "../engine/engine.ts";
import { visibleJobs } from "../jobs/procedures.ts";
import type { Admitted } from "../rpc/context.ts";
import { mayStopRun } from "../spending/waits.ts";
import { engineError } from "../workflows/procedures.ts";
import { runNotFound } from "../workspace/access.ts";

// What a page does in Dispand itself, beyond its tables and starts: as the person who has it open, with no more than a member's
// reach, even for a manager (a manager's reach is a power of its own, which only a manager approves), and only on their click,
// which the app checks (`apps/web/src/lib/page-calls.ts`).

/** An act a page makes: its input, and what it does once `ok` wrote its Audit row, which it calls once it may. */
export type PageAct = {
  name: string;
  input: z.ZodType;
  act: (context: { db: Db; engine: Engine } & Pick<Admitted, "actorId" | "access">, input: never, ok: (jobId: string) => Promise<void>) => Promise<unknown>;
};

/** Stops a Job the person started themselves in the workspace: never another's, a conversation's or one marked for managers. */
const jobsStop: PageAct = {
  name: "jobs_stop",
  input: z.object({ runId: z.string().max(64) }),
  act: async (context, { runId }: { runId: string }, ok) => {
    const [run] = await context.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, runId), visibleJobs(context), eq(runs.ownerId, context.actorId), isNull(runs.conversationId), not(runs.managersOnly)));
    if (!run || !(await mayStopRun(context.db, { id: context.actorId, manages: false }, runId))) throw runNotFound();
    await ok(runId);
    await context.engine.stopRun(runId).catch(engineError);
    return { id: runId };
  },
};

/** Every act a page makes in Dispand itself, by its call's name: each given by one power (`pages/powers.ts`). */
export const PAGE_ACTS: PageAct[] = [jobsStop];
