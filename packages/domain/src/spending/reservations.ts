import { and, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { harnesses, questions, spendingCalls, spendingReservations, stepRuns, workspaces } from "../db/schema.ts";
import { eachScope, inScope, SYSTEM } from "../db/scope.ts";
import { newId } from "../ids.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import type { PendingAction } from "../db/jsonb.ts";
import { notHeld } from "../workspace/gate.ts";
import type { Hold } from "./holds.ts";
import { lockedZone } from "./periods.ts";
import { type Applying, limitsFor, noRoom, payingJob, type PeriodState, periodState, stepOf, type StepSubject } from "./scopes.ts";
import { type Price, priceOf } from "./prices.ts";
import { keyTagOf, tagPayer } from "../harnesses/cloud.ts";
import { stored } from "../messages/index.ts";
import { CLOUD_KINDS, type CloudKind } from "../harnesses/model.ts";
import { ownKeyCall } from "./own-key.ts";

// Before each cloud model call, its worst case is checked against every limit that holds it and
// reserved on each budget's spending row of the period it counts in; the call settles to its real
// cost when it is recorded (`ledger.ts`). Reservations are rows, summed at use under the spending
// row's lock, so calls of several processes reserve in turn and can't pass a budget together.
//
// Lock order, after any run, step or harness lock: the budget time zone (`lockedZone`), then the
// spending rows by scope: workspace, agent, trigger, then the Job's. Never a run, step or
// harness lock after a spending row.

const counts = meter("spending");

/** The margin on an estimated input: the inverse of the fifth `contextBudget` keeps spare, since tokens are estimated. */
const INPUT_MARGIN = 1.25;

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/** How long a reservation may stand: a call that old has no process left to settle it. Its workspace isn't held until then (`workspace/at-work.ts`). */
export const RESERVATION_TTL_MS = 60 * 60_000;

/**
 * A call's worst case, in millionths of a dollar: its estimated input with a margin, at the dearest
 * of the input, cache-read and cache-write rates, and its output cap at the output rate. A model
 * whose endpoint doesn't charge reserves nothing.
 */
export function worstCase(price: Price, inputTokens: number, outputCap: number): number {
  if (price.free) return 0;
  const input = Math.ceil(inputTokens * INPUT_MARGIN);
  const r = price.long && input > price.long.above ? price.long.rates : price.rates;
  return Math.ceil((input * Math.max(r.input, r.cacheRead, r.cacheWrite) + outputCap * r.output) / 1_000_000);
}

/** What a held call sends, priced again at each check of its hold (`PendingAction.call`). */
export type HeldCall = NonNullable<PendingAction["call"]>;

/**
 * What a call may do now: go, its worst case reserved on each budget's row (`ids`; with no budget to reserve on, or a model
 * that doesn't charge, one row of nothing, which says it is under way), admitted at `at` and at `price` (none when it costs nothing): the call counts
 * in the periods of `at` and costs what `price` makes it, whatever the clock or the price says by the
 * time it settles; wait for other calls to settle; or be held, by its limit per Job or by a budget
 * (`by`: the first, in lock order, with no room for it).
 */
/** `paused`: its step waits (`engine/waits.ts`), so its turn lets go as when held, holding nothing. */
/** `ownKey`: on its owner's Private model key, as decided at the gate: the ledger records the call as theirs, at no cost (`ledger.ts`). */
export type Gate =
  | { kind: "go"; ids: string[]; at: Date; price?: Price; ownKey?: { userId: string | null } }
  | { kind: "wait" }
  | { kind: "held"; hold: Hold; need: number; by?: Applying }
  | { kind: "paused" }
  /** Never to go: who pays for its harness is no longer who its rule chose, or its owner's own key reached its limit per Job. */
  | { kind: "refused"; message: string };

/** A step's call priced now: its harness's price for the call's model, and its worst case. None for a step that makes no cloud call. */
async function priced(db: Db | Tx, s: Pick<StepSubject, "harnessId" | "kind">, call: HeldCall): Promise<{ price: Price; worst: number } | null> {
  if (!s.harnessId || !(CLOUD_KINDS as readonly string[]).includes(s.kind ?? "")) return null;
  const price = await priceOf(db, { id: s.harnessId, kind: s.kind as CloudKind }, call.model);
  return { price, worst: worstCase(price, call.tokens, call.cap) };
}

/** A call's worst case at its harness's price now (`Engine.reserveCall`, deciding again under the step's lock). */
export async function callCost(db: Db | Tx, stepId: string, call: HeldCall): Promise<number> {
  const s = await stepOf(db, stepId);
  return s ? ((await priced(db, s, call))?.worst ?? 0) : 0;
}

/** The tag of the key the harness holds now and who pays for it (`keyTagOf`), its row held: a change of either waits for the call's decision. */
async function keyTagNow(tx: Tx, harnessId: string): Promise<string | null> {
  const [row] = await tx
    .select({ apiKeySealed: harnesses.apiKeySealed, type: harnesses.type, access: harnesses.access })
    .from(harnesses)
    .where(eq(harnesses.id, harnessId))
    .for("share");
  return row ? keyTagOf(row) : null;
}

/**
 * What a step's paying Job spent (`payingJob`): all its run's calls, and those of the decision Jobs that decided its check
 * (`engine/check-decider.ts`), which spend its limit; a workflow run's agent step, its own (each has its own limit). Two sums, never
 * mixed, by each call's payer as it was booked: the workspace's (its cost), which every limit, item and figure of the workspace
 * reads, or with `owner`, what its owner's own model key spent (its value), which only the gate's hard stop reads (`decide`).
 */
export async function jobSpent(
  db: Db | Tx,
  step: Pick<StepSubject, "runId" | "source"> & { payer?: StepSubject["payer"] },
  stepId: string,
  payer: "workspace" | "owner" = "workspace",
): Promise<number> {
  const s = payingJob(step);
  const itsStep = step.payer?.stepId ?? stepId;
  const decisions = db
    .select({ id: questions.consultRunId })
    .from(questions)
    .where(and(eq(questions.runId, s.runId), isNotNull(questions.decides), isNotNull(questions.consultRunId)));
  const [spent] = await db
    .select({ micros: sql<string>`coalesce(sum(${payer === "owner" ? spendingCalls.valueMicros : spendingCalls.costMicros}), 0)` })
    .from(spendingCalls)
    .where(
      and(
        s.source === "workflow"
          ? and(eq(spendingCalls.runId, s.runId), eq(spendingCalls.stepRunId, itsStep))
          : or(eq(spendingCalls.runId, s.runId), inArray(spendingCalls.runId, decisions)),
        payer === "owner" ? ownKeyCall : sql`not (${ownKeyCall})`,
      ),
    );
  return Number(spent?.micros ?? 0);
}

/**
 * The limit per Job that holds a step's calls, and what it spent, or null when none does: a chat
 * and a step on a person's own subscription have none. The agent's, else the
 * workspace's (`limitsFor`); a workflow run's agent step takes the limit of the agent its node names.
 */
export async function jobLimitOf(db: Db | Tx, stepId: string): Promise<{ limitMicros: number; spentMicros: number } | null> {
  const s = await stepOf(db, stepId);
  if (!s?.harnessId) return null;
  const { jobLimitCents } = await limitsFor(db, s);
  return jobLimitCents === null ? null : { limitMicros: jobLimitCents * MICROS_PER_CENT, spentMicros: await jobSpent(db, s, stepId) };
}

/**
 * Whether `call` may go now, in `tx`: priced here, once, at its harness's price as it is now (it
 * reserves and is charged at that price, so a price changed meanwhile only applies to the next
 * call, and a price change needs no lock); held when its limit per Job, or a budget in force on it (the workspace's, its
 * agent's, its trigger's) after its settled spend alone, has no room for its worst case; told
 * to wait when only other calls' reservations take the room; else its worst case is reserved on each
 * budget's row of the periods of the clock read under that lock (or of `at`), for `connection` (when given), and it goes at that instant, at that price.
 */
export async function decide(tx: Tx, stepId: string, call: HeldCall, connection?: string, at?: Date): Promise<Gate> {
  const s = await stepOf(tx, stepId);
  // Every call has its row, whether a budget holds it or not: it is under way until that goes (`workspace/at-work.ts`).
  const reserve = async (spendingIds: (string | null)[], micros: number) => {
    if (!s || !connection) return [];
    const made = spendingIds.map((spendingId) => ({ id: newId("resv"), workspaceId: s.workspaceId, spendingId, stepRunId: stepId, connection, micros }));
    await tx.insert(spendingReservations).values(made);
    return made.map((r) => r.id);
  };
  // A step on its person's own subscription costs nothing and is never held.
  if (!s?.harnessId || s.placement?.kind === "personal") return { kind: "go", ids: await reserve([null], 0), at: at ?? new Date() };
  // The budget time zone's lock before the limits are read: a spending setting's change takes it exclusively, so a call that
  // waited on one reads the limits it set, never the ones it replaced.
  const zone = await lockedZone(tx, s.workspaceId);
  // The clock read once the lock is held: a gate that waited past a period's end reserves in the period it goes in.
  const now = at ?? new Date();
  const cost = await priced(tx, s, call);
  const worst = cost?.worst ?? 0;
  const price = cost ? { price: cost.price } : {};
  // Who pays is the one the call was made ready with (its tag), while the harness still holds that key for that payer:
  // made ready otherwise, or with no tag or one of an older form (saved before tags named who pays), it waits, and its
  // runner reads the harness and its key again, with the tag they have now.
  const tag = call.keyTag;
  if (tag === undefined || tag !== (await keyTagNow(tx, s.harnessId))) return { kind: "wait" };
  const ownKey = tagPayer(tag) === "owner";
  // A rule's choice is who pays (`paysAsChosen`): paid for otherwise since, nothing is spent on it.
  if (s.matchedBilling && s.matchedBilling !== (ownKey ? "user" : "workspace")) return { kind: "refused", message: stored("cloud.fail.payerChanged") };
  const limits = await limitsFor(tx, { ...s, ownKey }, now);
  const past = async (cents: number | null | undefined, payer: "workspace" | "owner") =>
    cents != null && (await jobSpent(tx, s, stepId, payer)) + worst > cents * MICROS_PER_CENT;
  // On its owner's own key, the limit per Job in force now is a hard stop: never held, nothing to let it go on; its step ends.
  if ("ownKeyCapCents" in limits && (await past(limits.ownKeyCapCents, "owner"))) return { kind: "refused", message: stored("cloud.fail.ownKeyJobLimit") };
  if (await past(limits.jobLimitCents, "workspace")) return { kind: "held", hold: "jobLimit", need: worst };
  // No budget holds a call to an endpoint that doesn't charge, however spent.
  const own = ownKey ? { ownKey: { userId: s.harnessOwnerId } } : {};
  if (limits.budgets.length === 0 || cost?.price.free) return { kind: "go", ids: await reserve([null], 0), at: now, ...price, ...own };
  // Each row locked in turn: the first with no room holds the call, before the later ones are locked.
  const rows: PeriodState[] = [];
  for (const b of limits.budgets) {
    const st = await periodState(tx, s.workspaceId, b, { zone, now, lock: true });
    if (noRoom(st, worst)) return { kind: "held", hold: "budget", need: worst, by: b };
    rows.push(st);
  }
  const ids = rows.map((r) => r.id!);
  const reserved = await tx
    .select({ id: spendingReservations.spendingId, micros: sql<string>`sum(${spendingReservations.micros})` })
    .from(spendingReservations)
    .where(inArray(spendingReservations.spendingId, ids))
    .groupBy(spendingReservations.spendingId);
  const others = new Map(reserved.map((r) => [r.id, Number(r.micros)]));
  if (rows.some((r) => r.settledMicros + (others.get(r.id) ?? 0) + worst > r.limitMicros)) {
    counts.counter("dispand.spending.waits", { description: "Model calls that waited for other calls' reservations to settle" }).add(1);
    return { kind: "wait" };
  }
  return { kind: "go", ids: await reserve(ids, worst), at: now, ...price };
}

/** Gives back a call's reservations: settled with it (`ledger.ts`), or ended with nothing to settle. Nothing when they are gone already. */
export async function releaseReservation(db: Db | Tx, ids: string[]): Promise<void> {
  if (ids.length > 0) await db.delete(spendingReservations).where(inArray(spendingReservations.id, ids));
}

/**
 * The reservations of a step whose session this process takes over (`CloudRunner.recover`): no call of that session is
 * under way anywhere. Only while it is still the step's session: only the current session's calls reserve
 * (`Engine.reserveCall`), so a reopened chat's former session releases nothing of its newer one's, wherever that runs.
 */
export async function releaseStepReservations(db: Db, stepId: string, sessionId: string): Promise<number> {
  const current = db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .where(and(eq(stepRuns.id, stepId), eq(stepRuns.sessionId, sessionId)));
  const gone = await db.delete(spendingReservations).where(inArray(spendingReservations.stepRunId, current)).returning({ id: spendingReservations.id });
  if (gone.length) emitLog("spending", "info", "reservations of recovered sessions released", { "dispand.spending.released": gone.length });
  return gone.length;
}

/**
 * The reservations a process made (its connection: `CloudRunner.connection`, named by its embedder), in
 * every workspace, once that process is known gone (a hosted takeover of a lapsed process): what its calls
 * held is free at once, not only once stale. Never a live process's: its calls would pass their budgets.
 */
export async function releaseReservationsOf(db: Db, connection: string): Promise<number> {
  let released = 0;
  await eachScope(
    db,
    (scoped) =>
      inScope(SYSTEM, () =>
        scoped
          .selectDistinct({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
          .from(spendingReservations)
          .innerJoin(workspaces, eq(workspaces.id, spendingReservations.workspaceId))
          .where(eq(spendingReservations.connection, connection)),
      ),
    async () => {
      const gone = await db
        .delete(spendingReservations)
        .where(and(eq(spendingReservations.connection, connection), notHeld(spendingReservations.workspaceId)))
        .returning({ id: spendingReservations.id });
      released += gone.length;
    },
  );
  if (released) emitLog("spending", "info", "reservations of a gone process released", { "dispand.spending.released": released });
  return released;
}

/** The reservations older than any call: their process died before settling them. From the scheduler's tick. */
export async function releaseStaleReservations(db: Db, now: Date): Promise<number> {
  const gone = await db
    .delete(spendingReservations)
    .where(and(lt(spendingReservations.createdAt, new Date(now.getTime() - RESERVATION_TTL_MS)), notHeld(spendingReservations.workspaceId)))
    .returning({ id: spendingReservations.id });
  if (gone.length) counts.counter("dispand.spending.stale_reservations", { description: "Reservations released after their process died" }).add(gone.length);
  return gone.length;
}
