import { and, asc, count, eq, inArray, isNotNull, not, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { harnesses, runs, stepRuns, workspaces, type PendingAction, type QueueClass, type StepStatus } from "../db/schema.ts";
import { refuses } from "../db/scope.ts";
import { availableNow, payerChanged, type Waiting } from "../models/resolve.ts";
import { meter, spanEvent } from "../telemetry/index.ts";
import { waitsToStart } from "../workspace/readying.ts";
import { organizationRefusal } from "../workspace/gate.ts";

export type { QueueClass };

// A slot is a step run that holds one of its harness's places (`step_runs.working`): at most
// `harnesses.max_working` at once. Every change locks the step's row first, then its harness's
// (`FOR NO KEY UPDATE`), so two changes on one harness never both see a free place. Not `FOR
// UPDATE`: a step written with its harness holds the harness's key share (its foreign key), which
// that would wait on, and two such transactions would deadlock.

const counts = meter("engine");

/**
 * What a slot may not go to now, asked inside these transactions: synchronous, from memory. `organization`: whether
 * the install refuses an organization (`Tenancy.refusal`), null when it refuses none, so nothing is looked up.
 * `online`: whether this process sees a runner connected; a rule step waiting on several harnesses takes one only
 * there (`SessionStarts.wait`). A required argument of everything that grants a slot, so no path forgets it.
 */
export type Refused = { organization: ((organizationId: string) => boolean) | null; online: (runnerId: string) => boolean };

/** Refuses nothing: for a path that starts no work. */
export const REFUSES_NONE: Refused = { organization: null, online: () => true };

const seen = new WeakMap<Db, (runnerId: string) => boolean>();

/** The engine on `db` says which runners this process sees connected (its adapter's `runnerOnline`). */
export function seesRunners(db: Db, online: (runnerId: string) => boolean) {
  seen.set(db, online);
}

/** What a slot may not go to now: an organization the install refuses, counted (`organizationRefusal`), and runners not seen. */
export function refusedOf(db: Db): Refused {
  return {
    organization: refuses(db) ? (organizationId) => !!organizationRefusal(db, organizationId, "work") : null,
    online: seen.get(db) ?? (() => true),
  };
}

const OPEN: StepStatus[] = ["pending", "running", "waiting"];

/** The order the queue is served in: a person waiting first, then resumes, then new starts. */
const CLASS_ORDER = sql`case ${stepRuns.queueClass} when 'person' then 0 when 'resume' then 1 else 2 end`;

/**
 * Gives the step one of its harness's slots, or queues it (class `cls`, from now) when none is
 * free, to do `action` once it is handed one. Called again on a step that already holds one or is
 * already queued, it keeps its place: only `give` and `next` serve the queue, in its order. A
 * resume replaces what a queued step waits to do, since it carries the rest. A closed step is
 * left as it is, reported "queued": nothing goes to it.
 */
export async function take(
  tx: Tx,
  step: { id: string; harnessId: string },
  cls: QueueClass,
  refused: Refused,
  action: PendingAction = { kind: "start" },
): Promise<"working" | "queued"> {
  const [row] = await tx
    .select({ status: stepRuns.status, working: stepRuns.working, queuedAt: stepRuns.queuedAt })
    .from(stepRuns)
    .where(eq(stepRuns.id, step.id))
    .for("update");
  // A step closed meanwhile (stopped, failed) takes nothing and is sent nothing.
  if (!row || !OPEN.includes(row.status)) return "queued";
  if (row.working) return "working";
  if (row.queuedAt) {
    if (action.kind === "resume") await tx.update(stepRuns).set({ pendingAction: action }).where(eq(stepRuns.id, step.id));
    return "queued";
  }
  const harness = await lockHarness(tx, step.harnessId);
  // A refused organization's step gets no free place: it queues, and waits its turn once allowed.
  const free = harness ? (await workingOn(tx, step.harnessId)) < harness.maxWorking && !(await refusedOn(tx, harness.id, refused)) : true;
  await tx
    .update(stepRuns)
    .set(free ? { harnessId: step.harnessId, working: true } : { harnessId: step.harnessId, queuedAt: new Date(), queueClass: cls, pendingAction: action })
    .where(eq(stepRuns.id, step.id));
  const result = free ? "working" : "queued";
  spanEvent("engine.slot", {
    "dispand.slot.action": "take",
    "dispand.slot.result": result,
    "dispand.step.id": step.id,
    "dispand.harness.id": step.harnessId,
    "dispand.queue.class": cls,
  });
  if (harness) await gauges(tx, harness);
  return result;
}

/**
 * The step stops working (it closes, or waits on a question or a chat message): it gives back its
 * slot (or leaves the queue), and the free slots of its harness go to the next queued steps
 * (`next`). Returns those, for the caller to hand on once
 * this commits.
 */
export async function give(tx: Tx, stepId: string, refused: Refused): Promise<string[]> {
  const [row] = await tx.select({ harnessId: stepRuns.harnessId }).from(stepRuns).where(eq(stepRuns.id, stepId)).for("update");
  if (!row?.harnessId) return [];
  const harness = await lockHarness(tx, row.harnessId);
  await tx.update(stepRuns).set({ working: false, queuedAt: null, queueClass: null, pendingAction: null, candidates: null }).where(eq(stepRuns.id, stepId));
  spanEvent("engine.slot", { "dispand.slot.action": "give", "dispand.step.id": stepId, "dispand.harness.id": row.harnessId });
  return harness ? hand(tx, harness, refused) : [];
}

/** Hands the harness's free slots to its queued steps, in the queue's order; returns them, for what they wait to do once this commits. */
export async function next(tx: Tx, harnessId: string, refused: Refused): Promise<string[]> {
  const harness = await lockHarness(tx, harnessId);
  return harness ? hand(tx, harness, refused) : [];
}

type HarnessRow = { id: string; kind: string; maxWorking: number };

async function hand(tx: Tx, harness: HarnessRow, refused: Refused): Promise<string[]> {
  const free = harness.maxWorking - (await workingOn(tx, harness.id));
  const handed: string[] = [];
  // A harness is one workspace's: a refused organization's queue stays as it is, its places free,
  // and nothing of another organization waits behind it.
  if (free > 0 && !(await refusedOn(tx, harness.id, refused))) {
    // Only steps of runs still going: a run that failed left its queue (`Engine.fail`). Its own queue, and the rule
    // steps waiting on it among others (`models/resolve.ts`), read unlocked: each is locked once it is to be handed.
    const queued = await tx
      .select({ id: stepRuns.id, runId: stepRuns.runId, candidates: stepRuns.candidates })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(
        and(
          or(eq(stepRuns.harnessId, harness.id), sql`${stepRuns.candidates} @> ${JSON.stringify([{ harnessId: harness.id }])}::jsonb`),
          isNotNull(stepRuns.queuedAt),
          inArray(runs.status, ["running", "waiting"]),
          not(waitsToStart()),
        ),
      )
      .orderBy(CLASS_ORDER, asc(stepRuns.queuedAt), asc(stepRuns.id));
    const now = new Date();
    let taken = 0;
    for (const step of queued) {
      if (taken >= free) break;
      const got = await handOne(tx, harness.id, step, refused, now);
      if (got) handed.push(step.id);
      // One sent back to match again takes no slot (`rematch`).
      if (got === true) taken++;
    }
  }
  await gauges(tx, harness);
  return handed;
}

/** Hands the harness's slot to this queued step, unless it was handed elsewhere or, a rule step, has no connection available here. */
async function handOne(
  tx: Tx,
  harnessId: string,
  queuedStep: { id: string; runId: string; candidates: Waiting[] | null },
  refused: Refused,
  now: Date,
): Promise<boolean | "rematch"> {
  let step = queuedStep;
  // Its connections here paid for otherwise than its rule chose them go (`payerChanged`); with none left, it matches again.
  const gone = new Set<Waiting>();
  for (const c of step.candidates ?? []) if (c.harnessId === harnessId && (await payerChanged(tx, c))) gone.add(c);
  if (gone.size) {
    const left = step.candidates!.filter((c) => !gone.has(c));
    if (!left.length) return (await rematch(tx, step.id)) && "rematch";
    await tx
      .update(stepRuns)
      .set({ candidates: left, harnessId: left[0]!.harnessId })
      .where(and(eq(stepRuns.id, step.id), isNotNull(stepRuns.queuedAt)));
    step = { ...step, candidates: left };
  }
  // A rule step takes this harness only through one of its connections still available here, pinned as it is handed.
  const chosen = step.candidates ? await candidateOn(tx, step, harnessId, refused.online) : null;
  if (step.candidates && !chosen) return false;
  // Handed meanwhile elsewhere, or being handed: passed over.
  const [locked] = await tx
    .select({ queuedAt: stepRuns.queuedAt, queueClass: stepRuns.queueClass, pendingAction: stepRuns.pendingAction })
    .from(stepRuns)
    .where(and(eq(stepRuns.id, step.id), isNotNull(stepRuns.queuedAt)))
    .for("update", { skipLocked: true });
  if (!locked) return false;
  await tx
    .update(stepRuns)
    .set({
      working: true,
      queuedAt: null,
      queueClass: null,
      pendingAction: locked.pendingAction ?? { kind: "start" },
      ...(chosen ? { harnessId, matched: chosen.matched, placement: chosen.placement, candidates: null } : {}),
    })
    .where(eq(stepRuns.id, step.id));
  const queueClass = locked.queueClass ?? "new";
  counts
    .histogram("dispand.harness.queue_wait", { unit: "ms", description: "From a step queued for a slot to its slot" })
    .record(now.getTime() - locked.queuedAt!.getTime(), { "dispand.queue.class": queueClass, "dispand.queue.rule": !!chosen });
  spanEvent("engine.slot", { "dispand.slot.action": "hand", "dispand.step.id": step.id, "dispand.harness.id": harnessId, "dispand.queue.class": queueClass });
  return true;
}

/**
 * A waiting rule step none of whose connections is paid for as chosen any more: out of the queue, unpinned, to match its
 * rule again at its start (`Engine.handOver`). False when it was handed or taken out meanwhile.
 */
async function rematch(tx: Tx, stepId: string): Promise<boolean> {
  const [row] = await tx
    .update(stepRuns)
    .set({ queuedAt: null, queueClass: null, candidates: null, matched: null, placement: null, pendingAction: null })
    .where(and(eq(stepRuns.id, stepId), isNotNull(stepRuns.queuedAt), eq(stepRuns.working, false)))
    .returning({ id: stepRuns.id });
  if (row) spanEvent("engine.slot", { "dispand.slot.action": "rematch", "dispand.step.id": stepId });
  return !!row;
}

/** The first of a waiting rule step's connections on this harness that is available now (`availableNow`), with its credential. */
async function candidateOn(tx: Tx, step: { id: string; runId: string; candidates: Waiting[] | null }, harnessId: string, online: Refused["online"]) {
  const [run] = await tx.select().from(runs).where(eq(runs.id, step.runId));
  for (const c of step.candidates ?? []) {
    // A runner this process doesn't see connected: the step waits on, for another harness or that runner's hello.
    if (c.harnessId !== harnessId || !run || (c.runnerId && !online(c.runnerId))) continue;
    const placement = await availableNow(tx, run, step.id, c);
    if (placement) return { matched: { harnessId: c.harnessId, model: c.model, effort: c.effort, billing: c.billing }, placement };
  }
  return null;
}

function lockHarness(tx: Tx, harnessId: string): Promise<HarnessRow | undefined> {
  return tx
    .select({ id: harnesses.id, kind: harnesses.kind, maxWorking: harnesses.maxWorking })
    .from(harnesses)
    .where(eq(harnesses.id, harnessId))
    .for("no key update")
    .then(([row]) => row);
}

/** Whether the install refuses the harness's organization now; read without a lock, only when it may refuse one. */
async function refusedOn(tx: Tx, harnessId: string, refused: Refused): Promise<boolean> {
  if (!refused.organization) return false;
  const [row] = await tx
    .select({ organizationId: workspaces.organizationId })
    .from(harnesses)
    .innerJoin(workspaces, eq(workspaces.id, harnesses.workspaceId))
    .where(eq(harnesses.id, harnessId));
  return !!row && refused.organization(row.organizationId);
}

async function workingOn(tx: Tx, harnessId: string): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(stepRuns)
    .where(and(eq(stepRuns.harnessId, harnessId), eq(stepRuns.working, true)));
  return row?.n ?? 0;
}

async function gauges(tx: Tx, harness: HarnessRow) {
  const [row] = await tx
    .select({
      working: sql<number>`count(*) filter (where ${stepRuns.working})`.mapWith(Number),
      queued: sql<number>`count(*) filter (where ${stepRuns.queuedAt} is not null)`.mapWith(Number),
    })
    .from(stepRuns)
    .where(eq(stepRuns.harnessId, harness.id));
  const attributes = { "dispand.harness.id": harness.id, "dispand.harness.kind": harness.kind };
  counts.gauge("dispand.harness.working", { description: "Sessions of a harness working on a turn" }).record(row?.working ?? 0, attributes);
  counts.gauge("dispand.harness.queued", { description: "Steps of a harness waiting for a slot" }).record(row?.queued ?? 0, attributes);
}
