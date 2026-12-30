import { limitsOpenToAll } from "../access/limits.ts";
import { everyone } from "../access/kinds.ts";
import { call, ORPCError } from "@orpc/server";
import { and, eq, inArray, isNull, not, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuditDetails } from "../audit/model.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, tables, triggers } from "../db/schema.ts";
import { tablesOfAgents, triggerTables } from "../data/managers-only.ts";
import { marksOf } from "../data/table-access.ts";
import { message } from "../messages/index.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { visibleJobs } from "../jobs/procedures.ts";
import type { Admitted, InitialContext } from "../rpc/context.ts";
import { runNotFound } from "../workspace/access.ts";
import { authorize } from "../workspace/authorize.ts";
import type { Powers } from "./powers.ts";
import { AGENT_ACTS } from "./agent-acts.ts";
import { BUDGET_ACTS, PRICE_ACTS } from "./budget-acts.ts";
import { PEOPLE_ACTS } from "./people-acts.ts";
import { INVITE_ACTS } from "./invite-acts.ts";
import { PLUGIN_ACTS } from "./plugin-acts.ts";
import { TOOL_ACTS } from "./tool-acts.ts";
import { approvalsAsk, approvalsWithdraw } from "./requests.ts";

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
 * What an act's transaction does for its page: `hold` it, refusing the act once the version that allowed it is no longer
 * the page's, and holding it so until the act is made; `ok` writes its Audit row in that transaction, with what it changed,
 * and `committed` says it committed.
 */
export type ActPage = {
  /** The page and the version whose power allows the act. */
  id: string;
  version: number;
  hold: (tx: Tx) => Promise<void>;
  ok: (tx: Tx, jobId: string | null, changed?: AuditDetails) => Promise<void>;
  committed: () => void;
};

/** An act a page makes: its input, and what it does, as the person who has the page open, with what its power names (`given`). */
export type PageAct = {
  name: string;
  input: z.ZodType;
  /**
   * How it applies only what its page was shown (`shown.ts`): `token`, the thing it changes as read, given back and checked in
   * the write's transaction; `before`, the value it changes, as read, compared there; `names`, nothing read of what it
   * names is written back or relied on (one it makes, adds, removes, stops or asks about, by id).
   */
  applies: "token" | "before" | "names";
  act: (context: InitialContext & Admitted & { given: unknown }, input: never, page: ActPage) => Promise<unknown>;
};

/**
 * Of `ids`, the Jobs still going that `context`'s person started in the workspace: never a conversation's or one marked for
 * managers. `any`: every one they may read, theirs or not, one marked for managers too when they manage it (`stopAnyJobs`),
 * but never a conversation's, a private agent's or trigger's included.
 */
const stoppable = async (context: Actor, ids: string[], any = false) =>
  (
    await context.db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          inArray(runs.id, ids),
          visibleJobs(context),
          any ? undefined : startedBy(context.actorId),
          isNull(runs.conversationId),
          any ? undefined : not(runs.managersOnly),
          any ? undefined : limitsOpenToAll(context.db, runs, sql`${context.access.workspaceId}`),
          inArray(runs.status, ACTIVE_RUN),
        ),
      )
  ).map((r) => r.id);

/** Stops a Job: one the person started themselves (`stopJobs`), or any of the workspace's but a conversation's (`stopAnyJobs`); checked again under its lock. */
const stopping = (name: string, any: boolean): PageAct => ({
  name,
  applies: "names",
  input: z.object({ runId: z.string().max(64) }),
  act: async (context, { runId }: { runId: string }, page) => {
    const out = await context.db.transaction(async (tx) => {
      await page.hold(tx);
      const at = { ...context, db: tx };
      const done = await context.engine.stopRuns(tx, await stoppable(at, [runId], any), (locked) => stoppable(at, locked, any));
      if (!done.stopped.length) throw runNotFound();
      await page.ok(tx, runId);
      return done.out;
    });
    page.committed();
    context.engine.settled(out);
    return { id: runId };
  },
});
const jobsStop = stopping("jobs_stop", false);
const jobsStopAny = stopping("jobs_stop_any", true);

/** What `switchTriggers` names. */
export type Switched = NonNullable<Powers["switchTriggers"]>;

/**
 * Of the triggers `on` names, by id and by agent, those open to everyone in the workspace: never a private one, nor one of a
 * private agent, its owner's own included.
 */
export const switchable = (workspaceId: string, on: Switched): SQL =>
  and(
    eq(agents.workspaceId, workspaceId),
    everyone("agent"),
    everyone("trigger"),
    or(on.triggers ? inArray(triggers.id, on.triggers) : undefined, on.agents ? inArray(triggers.agentId, on.agents) : undefined) ?? sql`false`,
  )!;

/**
 * Turns a trigger on or off, through the app's own procedure and its checks (turning one on checks what it runs on, and its
 * subscription). It must be one the power names, open to everyone, and name no table only managers open, itself or through its
 * agent, whatever the person's role: checked before the procedure reads it, so one out of reach gets one answer whatever it is,
 * and again with it locked, in the transaction that changes it. It drops nothing that waits (`expected: 0`): the person was
 * shown none of it, so a trigger with waiting work is refused, to be changed in Dispand, as is one on hold, whose missed
 * run turning it off would lose. Its owner stays: one whose owner left, which a save gives to whoever saves it, is refused,
 * as taking it over (and its Jobs on one's subscription) is a person's own act.
 */
const triggersSwitch: PageAct = {
  name: "triggers_switch",
  applies: "names",
  input: z.object({ triggerId: z.string().max(64), enabled: z.boolean() }),
  act: async (context, { triggerId, enabled }: { triggerId: string; enabled: boolean }, page) => {
    // Loaded here: the router holds `pages.use`, which loads this.
    const { router } = await import("../rpc/router.ts");
    const { workspaceId } = context.access;
    const inReach = async (db: Db | Tx, lock = false) => {
      const [named] = await db
        .select({
          agentId: triggers.agentId,
          config: triggers.config,
          doneWhen: triggers.doneWhen,
          ownerId: triggers.ownerId,
          heldAt: triggers.heldAt,
          enabled: triggers.enabled,
        })
        .from(triggers)
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(and(eq(triggers.id, triggerId), switchable(workspaceId, context.given as Switched)));
      const tableIds = named ? [...triggerTables(named.config, named.doneWhen), ...(await tablesOfAgents(db, workspaceId, [named.agentId]))] : [];
      // In the save's transaction, its tables held: one made managers-only meanwhile waits for the switch, or is read as it is now.
      if (lock && tableIds.length) await db.select({ id: tables.id }).from(tables).where(inArray(tables.id, tableIds)).for("share");
      if (!named || (await marksOf(db, workspaceId, tableIds)).some((t) => t.managersOnly)) throw new ORPCError("FORBIDDEN", message("pages.notAllowed"));
      if (named.heldAt) throw new ORPCError("CONFLICT", message("pages.triggerHeld"));
      return named;
    };
    const before = await inReach(context.db);
    // Already so: nothing to save, which would count as an edit of the trigger (a poll's retry skips one edited since).
    if (before.enabled === enabled) return { id: triggerId };
    const owner = before.ownerId;
    if (!owner || !(await authorize(context.db, owner, context.access.organizationId, workspaceId)))
      throw new ORPCError("CONFLICT", message("pages.triggerOwnerGone"));
    const pageAct = async (tx: Tx) => {
      // The page held first: what it checks next is read with nothing more to wait for before the save commits.
      await page.hold(tx);
      // Read after the save, with it locked: an owner it replaced is one it would have taken over.
      if ((await inReach(tx, true)).ownerId !== owner) throw new ORPCError("CONFLICT", message("pages.triggerOwnerGone"));
      await page.ok(tx, null, { triggerId, status: enabled ? "on" : "off" });
    };
    await call(router.triggers.update as never, { id: triggerId, enabled, expected: 0 } as never, {
      context: { ...context, pageAct } as never,
      path: ["triggers", "update"],
    });
    page.committed();
    return { id: triggerId };
  },
};

/** Every act a page makes in Dispand itself, by its call's name: each given by one power (`pages/powers.ts`). */
export const PAGE_ACTS: PageAct[] = [
  jobsStop,
  jobsStopAny,
  triggersSwitch,
  approvalsAsk,
  approvalsWithdraw,
  ...AGENT_ACTS,
  ...BUDGET_ACTS,
  ...PRICE_ACTS,
  ...PEOPLE_ACTS,
  ...TOOL_ACTS,
  ...PLUGIN_ACTS,
  ...INVITE_ACTS,
];
