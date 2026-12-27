import { and, eq, gt, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import type { PendingAction } from "../db/jsonb.ts";
import { recordAudit } from "../audit/record.ts";
import { agents, runs, stepRuns, triggers } from "../db/schema.ts";
import { inRunScope } from "../db/scope.ts";
import { byHand, endStepGrants } from "../runners/grants.ts";
import {
  byOf,
  countPlanHold,
  type HeldBy,
  recordJobLimitReached,
  recordPaused,
  recordPlanPaused,
  recordPlanResumed,
  recordResumed,
  type ResumedWhy,
  sameBy,
  subjectKey,
} from "../spending/audit.ts";
import { callHeld, type Held, heldBy, type StepHold } from "../spending/holds.ts";
import { inChainOf, planHeldIn } from "../spending/plan-holds.ts";
import { closeRelieved } from "../spending/items.ts";
import { callCost, decide, type Gate, type HeldCall, jobLimitOf } from "../spending/reservations.ts";
import { agentNameOf, type Applying, exceeds, stepOf } from "../spending/scopes.ts";
import { emitLog, spanEvent } from "../telemetry/index.ts";
import { limitHeldStep } from "./discovery.ts";
import { CLOUD_SOURCE } from "./harness.ts";
import { refusedOf, type Refused } from "./slots.ts";
import { OPEN_STEP } from "./step-lifecycle.ts";
import { lockRun, lockTriggers, release } from "./step-rows.ts";
import { type Out, type StepRow, stepView } from "./views.ts";

type PlanHarness = NonNullable<PendingAction["plan"]>["harness"];

/** What budget holds call on the engine, looked up when called. */
type Host = {
  publish(out: Out[]): void;
  wake(step: StepRow): Promise<void>;
  advance(runId: string): Promise<void>;
  questionChanged(workspaceId: string): void;
};

/**
 * What budgets, limits per Job and plan limits hold: a cloud session's model call reserved or held at its gate
 * (`reserveCall`), a step held where a limit has no room (`hold`), and what they held going on once
 * none holds it (`releaseBudgets`, at once after a budget's change: `budgetChanged`). A plan limit holds a step only
 * before a turn on its person's subscription, or on the runner's own login (`spending/plan-holds.ts`), and its person may let a run they started by
 * hand go on past it (`continuePastPlanLimit`).
 */
export class BudgetHolds {
  constructor(
    private readonly db: Db,
    private readonly host: Host,
  ) {}

  /** Whether the install refuses an organization now, read at each use (`refusedOf`). */
  private get refused(): Refused {
    return refusedOf(this.db);
  }

  /**
   * Before a cloud session's model call (`CloudRunner`), priced at the gate (`decide`): its worst
   * case reserved for the runner's `connection` (`spending/reservations.ts`); "wait" while only
   * other calls' reservations take the room; or "held": a limit has no room for it, and its step is
   * held as at any other check (`hold`), its slot given back mid-turn, marked with what the call
   * needs and sends (`call`). Its turn goes on where it stopped once the limit lets it (`releaseBudgets`).
   */
  async reserveCall(sessionId: string, call: HeldCall, connection: string): Promise<Gate> {
    const [step] = await this.db
      .select({ id: stepRuns.id, runId: stepRuns.runId })
      .from(stepRuns)
      .where(and(eq(stepRuns.sessionId, sessionId), eq(stepRuns.runnerId, CLOUD_SOURCE)));
    if (!step) return { kind: "go", ids: [], at: new Date() };
    const first = await this.db.transaction((tx) => decide(tx, step.id, call, connection));
    if (first.kind !== "held") return first;
    const out: Out[] = [];
    const gate = await this.db.transaction(async (tx): Promise<Gate> => {
      await lockRun(tx, step.runId);
      const [current] = await tx.select().from(stepRuns).where(eq(stepRuns.id, step.id)).for("update");
      // Ended meanwhile: no call goes.
      if (!current || !OPEN_STEP.includes(current.status)) return first;
      // Decided again under the step's lock, and the hold marks what was decided: a limit raised meanwhile lets the call go.
      // Read before any spending row is locked: the slot it gives back takes its harness's lock.
      // Priced again now: the hold names the worst case at the price it has under the step's lock.
      const held = await callHeld(tx, step.id, await callCost(tx, step.id, call));
      if (!held) {
        const decided = await decide(tx, step.id, call, connection);
        // Held only once its budget's row was locked (a call settled meanwhile): asked again from the start.
        return decided.kind === "held" ? { kind: "wait" } : decided;
      }
      await release(tx, current, out, this.refused);
      await this.hold(tx, step.id, { kind: "deliver" }, out, { decided: held.hold, need: held.need, call, ...(held.by ? { by: held.by } : {}) });
      return { kind: "held", ...held };
    });
    this.host.publish(out);
    return gate;
  }

  /**
   * What budgets held goes on once none holds it (`spending/holds.ts`, read again for each step): at
   * a period's reset, from the scheduler's tick in every workspace with held work, or at once after a
   * budget was raised, removed or topped up (`budgetChanged`), a person's plan limit was raised or removed, or they
   * continued a run past it (`continued`: its own and its consults' plan holds are told so, the rest as `why`). Each step takes a slot or queues; one not started yet starts as its run advances. Idempotent: what still waits is marked until it goes.
   */
  async releaseBudgets(workspaceId?: string, why: ResumedWhy = "reset", continued?: string): Promise<number> {
    const held = await this.db
      .select({
        id: stepRuns.id,
        runId: stepRuns.runId,
        sessionId: stepRuns.sessionId,
        workspaceId: runs.workspaceId,
        ownerId: runs.ownerId,
        mark: stepRuns.pendingAction,
      })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(and(workspaceId ? eq(runs.workspaceId, workspaceId) : undefined, limitHeldStep));
    let resumed = 0;
    const advanced = new Set<string>();
    // The runs that go on, by workspace and by the budget whose mark they bore: each budget tells it once.
    const going = new Map<string, { ws: string; by: HeldBy; runIds: Set<string> }>();
    // And by the person whose plan limit held them, or the runner whose login's did.
    const past = new Map<
      string,
      { ws: string; userId: string | null; harness: PlanHarness; runnerId: string | undefined; why: ResumedWhy; runIds: Set<string> }
    >();
    for (const { id, runId, sessionId, workspaceId: ws, ownerId, mark } of held) {
      const holds = await heldBy(this.db, id);
      if (holds) {
        await this.remark({ stepId: id, runId, workspaceId: ws }, mark, holds);
        continue;
      }
      resumed++;
      if (mark?.paused === "planLimit" && mark.plan) {
        const { harness, runnerId } = mark.plan;
        const userId = runnerId ? null : ownerId;
        const of = continued && (await inChainOf(this.db, runId, continued)) ? "continue" : why;
        countPlanHold(harness, of === "continue" ? "overridden" : "released");
        const key = JSON.stringify([ws, userId, harness, runnerId, of]);
        if (!past.has(key)) past.set(key, { ws, userId, harness, runnerId, why: of, runIds: new Set() });
        past.get(key)!.runIds.add(runId);
      } else {
        // A Job's agent; a workflow run's step names none, as its run is its person's.
        const job = mark?.paused === "jobLimit" ? await stepOf(this.db, id) : undefined;
        const agentId = job?.source === "agent" ? job.agentId : null;
        const by: HeldBy =
          mark?.paused === "jobLimit" ? { scope: "job", ...(agentId ? { agentId } : {}) } : (mark?.by ?? { scope: "workspace", period: "month" });
        const key = subjectKey(ws, by);
        if (!going.has(key)) going.set(key, { ws, by, runIds: new Set() });
        going.get(key)!.runIds.add(runId);
      }
      await inRunScope(this.db, runId, async () => {
        if (sessionId) {
          const [step] = await this.db.select().from(stepRuns).where(eq(stepRuns.id, id));
          if (step) await this.host.wake(step);
        } else if (!advanced.has(runId)) {
          advanced.add(runId);
          await this.host.advance(runId);
        }
      });
    }
    for (const { ws, by, runIds } of going.values()) await recordResumed(this.db, ws, by, runIds.size, why);
    for (const { ws, userId, harness, runnerId, why: of, runIds } of past.values())
      await recordPlanResumed(this.db, ws, { userId, harness, runnerId }, runIds.size, of);
    return resumed;
  }

  /**
   * `userId` lets a run of theirs, started by hand, go on past their own plan limit with what it consults (`planHold`),
   * when that limit holds the run or a consult whose chain goes up to it: until the latest reset they wait for
   * (`runs.plan_override_until`), each going on as a release lets it. False, changing nothing, for anyone else, any
   * other run, or one with nothing held there now.
   */
  async continuePastPlanLimit(runId: string, userId: string): Promise<boolean> {
    const workspaceId = await this.db.transaction(async (tx) => {
      const run = await lockRun(tx, runId);
      if (!run || run.ownerId !== userId || !byHand(run)) return null;
      const resets: number[] = [];
      for (const { stepId } of await planHeldIn(tx, run)) {
        const held = await heldBy(tx, stepId);
        if (held?.hold === "planLimit") resets.push(Date.parse(held.plan.until));
      }
      if (!resets.length) return null;
      await tx
        .update(runs)
        .set({ planOverrideUntil: new Date(Math.max(...resets)) })
        .where(eq(runs.id, runId));
      await recordAudit(tx, {
        workspaceId: run.workspaceId,
        ownerId: userId,
        actor: { type: "user", userId },
        agentId: run.agentId,
        jobId: runId,
        action: "budget.answered",
        resource: { type: "budget" },
        details: { setting: "plan-limit", answer: "continue" },
      });
      return run.workspaceId;
    });
    emitLog("spending", "info", "plan limit passed", { "dispand.run.id": runId, "dispand.result": workspaceId ? "ok" : "refused" });
    if (!workspaceId) return false;
    await this.releaseBudgets(workspaceId, "reset", runId);
    return true;
  }

  /**
   * A step a limit still holds, but another than its mark names (its limit per Job raised while a
   * budget has no room, or another budget now the first): the mark follows what holds it, and a
   * budget newly holding it is told reached, so the counts and the words read what holds it now; one
   * still holding it in a period it was not yet told reached in (its reset came and went) is told then. A plan
   * limit's mark follows the window that holds longest, and its reset.
   */
  private async remark({ stepId, runId, workspaceId }: { stepId: string; runId: string; workspaceId: string }, mark: PendingAction | null, holds: Held) {
    const first = holds.hold === "budget" ? holds.by[0]! : null;
    const by = first
      ? {
          ...byOf(first),
          ...(await agentNameOf(this.db, first)),
          ...(exceeds(first, holds.hold === "budget" ? holds.need : 0) ? { never: true as const } : {}),
        }
      : undefined;
    const plan = holds.hold === "planLimit" ? holds.plan : undefined;
    const samePlan = (["harness", "window", "until", "runnerId"] as const).every((k) => mark?.plan?.[k] === plan?.[k]);
    if (mark?.paused === holds.hold && sameBy(mark.by, by) && samePlan) {
      // Its mark is right; a period that holds it but was never told reached (it began since) is told now.
      if (holds.hold === "budget" && first && !holds.by[0]!.state.reachedAt)
        this.host.publish([{ type: "reached", runId, workspaceId, budgets: [first], ...(holds.need ? { need: holds.need } : {}) }]);
      return;
    }
    const [step] = await this.db
      .update(stepRuns)
      .set({
        pendingAction: sql`(${stepRuns.pendingAction} - 'by' - 'plan') || ${JSON.stringify({ paused: holds.hold, ...(by ? { by } : {}), ...(plan ? { plan } : {}) })}::jsonb`,
      })
      .where(and(eq(stepRuns.id, stepId), sql`${stepRuns.pendingAction}->>'paused' in ('budget', 'jobLimit', 'planLimit')`))
      .returning();
    if (!step) return;
    this.host.publish([
      { type: "step", step: stepView(step) },
      ...(holds.hold === "budget"
        ? [
            {
              type: "reached" as const,
              runId: step.runId,
              workspaceId,
              budgets: holds.by.slice(0, 1),
              // What its next call costs now (its model repriced since, maybe): what the reach's room is read against.
              ...(holds.need ? { need: holds.need } : {}),
            },
          ]
        : []),
    ]);
  }

  /**
   * A budget of `workspaceId` changed in `tx` (set, raised, removed, topped up: `why`, for its
   * Audit row): the one way such a write releases work. Returns what to run once `tx` commits: the
   * work no budget holds any more goes on.
   */
  async budgetChanged(_tx: Tx, workspaceId: string, why: Exclude<ResumedWhy, "reset"> = "raise"): Promise<() => Promise<void>> {
    return async () => {
      // Schedules a budget held come due at once: each fires for its latest time, or waits on as it did (`Scheduler.claim`).
      const now = new Date();
      const ofWorkspace = this.db.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId));
      const due = and(eq(triggers.kind, "schedule"), eq(triggers.enabled, true), gt(triggers.nextFireAt, now), inArray(triggers.agentId, ofWorkspace));
      // Several triggers, so locked by id (`lockTriggers`), in the update's own statement: one a tick moves meanwhile is read as it is then.
      await this.db
        .update(triggers)
        .set({ nextFireAt: now })
        .where(inArray(triggers.id, lockTriggers(this.db, due, "no key update")));
      // The items of the budgets raised or removed close first, so what they still hold is told reached again (`spending/items.ts`).
      if (await closeRelieved(this.db, workspaceId, now)) this.host.questionChanged(workspaceId);
      await this.releaseBudgets(workspaceId, why);
    };
  }

  /**
   * The root's paused, or a budget holds the step: what the step would do now waits, holding no
   * slot (given back, or out of the queue), in `pending_action`, done once the root goes on
   * (`goOn`) or the budget lets it (`releaseBudgets`). A resume already waiting stays: it carries
   * the rest. A limit that holds it marks why (`paused`), told once, as it newly holds it, what its
   * next call needs and sends (`need`, `call`, from `reserveCall`) and whose budget holds it (`by`:
   * the one the gate found, else the first `heldBy` finds), kept while the same limit holds it. A plan limit's names its
   * window (`plan`). A start or a resume is a new turn, whatever grant a lost worker left: held, that grant ends.
   */
  async hold(
    tx: Tx,
    stepId: string,
    action: PendingAction,
    out: Out[],
    { decided, need, call, by }: { decided?: StepHold | null; need?: number; call?: HeldCall; by?: Applying } = {},
  ) {
    const [step] = await tx.select().from(stepRuns).where(eq(stepRuns.id, stepId)).for("update");
    if (!step || !OPEN_STEP.includes(step.status)) return;
    // A chat message arriving during a turn: the turn goes on with its slot, given back at its end
    // (`turn-end`). A slot just handed for what the step waited to do (`pending_action` set) is no turn.
    const turning = action.kind === "deliver" && step.working && step.status === "running" && !!step.startDeliveredAt && !step.pendingAction;
    const read = decided === undefined ? await heldBy(tx, stepId, undefined, action.kind !== "deliver") : null;
    const budget = decided !== undefined ? decided : (read?.hold ?? null);
    const same = budget && step.pendingAction?.paused === budget;
    const needs = need ?? (same ? step.pendingAction?.need : undefined);
    const sends = call ?? (same ? step.pendingAction?.call : undefined);
    // Every budget holding it, when it is newly held at one: each is told reached.
    const found = budget === "budget" && !same ? (read ?? (await heldBy(tx, stepId))) : null;
    const plan = read?.hold === "planLimit" ? read.plan : undefined;
    const holders = by ? [by] : found?.hold === "budget" ? found.by : [];
    const whose =
      budget === "budget"
        ? same
          ? step.pendingAction?.by
          : holders[0]
            ? { ...byOf(holders[0]), ...(await agentNameOf(tx, holders[0])), ...(exceeds(holders[0], needs ?? 0) ? { never: true as const } : {}) }
            : undefined
        : undefined;
    // Held at a budget, no turn keeps a slot: a cloud turn stops before its next call, and what waited for delivery is marked so the release finds it.
    if (!turning || budget) await release(tx, step, out, this.refused);
    if (plan) await endStepGrants(tx, stepId, "paused");
    const [held] = await tx
      .update(stepRuns)
      .set({
        pendingAction: {
          kind: step.pendingAction?.kind === "resume" ? "resume" : action.kind,
          // An open wait stays named: only its settling, which reads it, lets the step go (`engine/waits.ts`).
          ...(step.pendingAction?.wait ? { wait: step.pendingAction.wait } : {}),
          ...(budget
            ? {
                paused: budget,
                ...(needs !== undefined ? { need: needs } : {}),
                ...(sends ? { call: sends } : {}),
                ...(whose ? { by: whose } : {}),
                ...(plan ? { plan } : {}),
              }
            : {}),
        },
      })
      .where(eq(stepRuns.id, stepId))
      .returning();
    spanEvent("engine.slot", { "dispand.slot.action": "hold", "dispand.step.id": stepId });
    if (!budget || step.pendingAction?.paused === budget) return;
    out.push({ type: "step", step: stepView(held!) });
    if (budget === "planLimit") return plan && (await recordPlanPaused(tx, stepId, plan));
    if (budget === "jobLimit") {
      const job = await jobLimitOf(tx, stepId);
      await recordPaused(tx, stepId, budget, job ?? undefined);
      if (job) await recordJobLimitReached(tx, stepId, job, needs ?? 0);
      return;
    }
    await recordPaused(tx, stepId, budget, undefined, whose?.scope);
    // Told reached once this commits, in a transaction of its own: a spending row locked here would
    // come before the step and harness locks the caller may still take (`publish`).
    const workspaceId = (await tx.select({ id: runs.workspaceId }).from(runs).where(eq(runs.id, step.runId)))[0]!.id;
    // The budget its mark names is told reached: the one its words and counts read.
    if (holders.length > 0)
      out.push({ type: "reached", runId: step.runId, workspaceId, budgets: holders.slice(0, 1), ...(needs !== undefined ? { need: needs } : {}) });
  }
}
