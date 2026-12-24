import { and, asc, count, eq, exists, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { harnesses, questions, runs, stepRuns, workspaces, type PendingAction, type QueueClass, type StepStatus } from "../db/schema.ts";
import { meter, spanEvent } from "../telemetry/index.ts";
import { workPlace, type WorkPlace, workWaits } from "../workspace/gate.ts";

export type { QueueClass };

// A slot is a step run that holds one of its harness's places (`step_runs.working`): at most
// `harnesses.max_working` at once. Every change locks the step's row first, then its harness's
// (`FOR NO KEY UPDATE`), so two changes on one harness never both see a free place. Not `FOR
// UPDATE`: a step written with its harness holds the harness's key share (its foreign key), which
// that would wait on, and two such transactions would deadlock.

const counts = meter("engine");

/**
 * Whether a workspace's work waits now (`workWaits`), asked inside these transactions of the row they
 * read: synchronous. Null where the caller asks only about the root.
 * A required argument of everything that grants a slot, so no path forgets it.
 */
export type Refused = ((place: WorkPlace) => boolean) | null;

/** Whether a workspace's work waits now, counted (`workWaits`). */
export function refusedOf(db: Db): NonNullable<Refused> {
  return (place) => workWaits(db, place, "work");
}

/** `refused` for what a running session is owed, an answer it waits for: a hold lets it go, so its Job finishes; a refused organization doesn't. */
export const pastHold = (refused: Refused): Refused => refused && ((place) => refused({ ...place, heldAt: null }));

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
  // A step of a refused organization or a held workspace gets no free place: it queues, and waits its turn once allowed.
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
  await tx.update(stepRuns).set({ working: false, queuedAt: null, queueClass: null, pendingAction: null }).where(eq(stepRuns.id, stepId));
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
  // A harness is one workspace's: one refused or held keeps its queue as it is, its places free,
  // and nothing of another workspace waits behind it. A held one's places go only to the answers running sessions wait for.
  const waits = free > 0 && (await refusedOn(tx, harness.id, refused));
  if (free > 0 && (!waits || (waits.heldAt && !(await refusedOn(tx, harness.id, pastHold(refused)))))) {
    // Only steps of runs still going: a run that failed left its queue (`Engine.fail`).
    const queued = await tx
      .select({ id: stepRuns.id, queuedAt: stepRuns.queuedAt, queueClass: stepRuns.queueClass, pendingAction: stepRuns.pendingAction })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(
        and(
          eq(stepRuns.harnessId, harness.id),
          isNotNull(stepRuns.queuedAt),
          inArray(runs.status, ["running", "waiting"]),
          waits ? and(eq(stepRuns.pendingKind, "deliver"), owedAnswer(tx)) : undefined,
        ),
      )
      .orderBy(CLASS_ORDER, asc(stepRuns.queuedAt), asc(stepRuns.id))
      .limit(free)
      .for("update", { of: stepRuns, skipLocked: true });
    const now = new Date();
    for (const step of queued) {
      await tx
        .update(stepRuns)
        .set({ working: true, queuedAt: null, queueClass: null, pendingAction: step.pendingAction ?? { kind: "start" } })
        .where(eq(stepRuns.id, step.id));
      counts
        .histogram("dispand.harness.queue_wait", { unit: "ms", description: "From a step queued for a slot to its slot" })
        .record(now.getTime() - step.queuedAt!.getTime(), { "dispand.queue.class": step.queueClass ?? "new" });
      spanEvent("engine.slot", {
        "dispand.slot.action": "hand",
        "dispand.step.id": step.id,
        "dispand.harness.id": harness.id,
        "dispand.queue.class": step.queueClass ?? "new",
      });
      handed.push(step.id);
    }
  }
  await gauges(tx, harness);
  return handed;
}

/** A step whose session is owed an answer. */
const owedAnswer = (tx: Tx) =>
  exists(
    tx
      .select({ id: questions.id })
      .from(questions)
      .where(and(eq(questions.sessionId, stepRuns.sessionId), eq(questions.status, "answered"), isNull(questions.deliveredAt))),
  );

function lockHarness(tx: Tx, harnessId: string): Promise<HarnessRow | undefined> {
  return tx
    .select({ id: harnesses.id, kind: harnesses.kind, maxWorking: harnesses.maxWorking })
    .from(harnesses)
    .where(eq(harnesses.id, harnessId))
    .for("no key update")
    .then(([row]) => row);
}

/** The harness's workspace when its work waits now, else false; read without a lock. */
async function refusedOn(tx: Tx, harnessId: string, refused: Refused): Promise<WorkPlace | false> {
  if (!refused) return false;
  const [row] = await tx.select(workPlace).from(harnesses).innerJoin(workspaces, eq(workspaces.id, harnesses.workspaceId)).where(eq(harnesses.id, harnessId));
  return !!row && refused(row) && row;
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
