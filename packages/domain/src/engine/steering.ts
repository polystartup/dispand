import { STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, runners, runs, stepRuns } from "../db/schema.ts";
import { emitLog, meter, spanEvent } from "../telemetry/index.ts";
import { CLOUD_SOURCE, type Harness, isCloud } from "./harness.ts";
import type { StepRow } from "./views.ts";

// Steered Jobs: a Job that received outside text, text no person or approved proposal of its
// workspace wrote for it to act on, asks before every change from then on (SECURITY.md). The mark
// is written once, in the transaction that records what steered it, before the text can reach the
// Job; every decision reads it at use (`platform/call.ts`, `engine/tooling.ts`, `consultProblem`),
// and nothing else copies it. A chat conversation is one Job: it stays steered to its end. On a
// runner, only a session started steered (protocol 46) receives anything once the Job is steered:
// every start reads the mark (`launchHere`), every write to a session (`owesSteeredStart`) and the
// Job endpoint (`jobOfToken`) too. Community content (`plugins/community.ts`: a skill, or a plugin granted natively) is outside text too: a session that gets any
// marks its Job before it starts (`launchHere`), so such an agent's every Job runs steered from its start.

const counts = meter("engine");

/**
 * What steered a Job: a consult's answer (`Consulting.deliverConsult`) or a steered Job's question, a tool's result read
 * from outside (`PlatformTool.steers`): a skill search, a marketplace's entries, one entry's
 * contents, a marketplace added; or a community skill, or natively granted plugin, its session gets (`SessionStarts.launchHere`,
 * a person's `/` pick in `selectSkill`).
 */
export type SteerKind =
  | "consult-answer"
  /** A steered Job's question, which the Job made for it carries (`Consulting.openConsult`): marked as it is made. */
  | "consult-question"
  | "skill-search"
  | "plugins-discover"
  | "plugins-preview"
  | "marketplace-add"
  | "community-skill"
  | "community-plugin"
  | "release-notes"
  /** A trial of a trigger: marked as it is made, so every change it wants waits for its person (`Engine.startFromInput`). */
  | "trial"
  /** A failed Done when check's output, which a correction turn carries (`RunnerChecks.decide`): the repository's words. */
  | "check-output";

/** Whether the Job received outside text: read at each call, never kept anywhere else. */
export async function isSteered(db: Db | Tx, runId: string): Promise<boolean> {
  const [run] = await db.select({ at: runs.steeredAt }).from(runs).where(eq(runs.id, runId));
  return !!run?.at;
}

/**
 * Marks the Job steered, in the transaction that records the outside text it receives: once, with
 * its Audit row (ids and kinds only), its metric and a span event. Later text finds it marked.
 * `byConsult`: only a consulted agent's words reached it (`Consulting.deliverConsult`), which its agent's
 * `keepsOwnSettings` may let its tools follow their own settings after (`toolsAskAlways`). Any other text
 * received later clears that, with a row of its own.
 */
export async function markSteered(
  tx: Tx,
  runId: string,
  kind: SteerKind,
  from: { questionId?: string; consultedJobId?: string } = {},
  byConsult = false,
): Promise<void> {
  const [marked] = await tx
    .update(runs)
    .set({ steeredAt: new Date(), steeredByConsult: byConsult })
    .where(and(eq(runs.id, runId), isNull(runs.steeredAt)))
    .returning({ ownerId: runs.ownerId, agentId: runs.agentId });
  const [widened] =
    marked || byConsult
      ? []
      : await tx
          .update(runs)
          .set({ steeredByConsult: false })
          .where(and(eq(runs.id, runId), eq(runs.steeredByConsult, true)))
          .returning({ ownerId: runs.ownerId, agentId: runs.agentId });
  // A runner session started while its tools kept their own settings holds their grants: it now counts as started unsteered, so
  // it receives nothing more, and its conversation resumes in a steered start that asks (`owesSteeredStart`, `Engine.steerSession`).
  if (widened)
    await tx
      .update(stepRuns)
      .set({ start: sql`${stepRuns.start} || '{"steered":false}'::jsonb` })
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.start), sql`${stepRuns.runnerId} <> ${CLOUD_SOURCE}`));
  const done = marked ?? widened;
  if (!done) return;
  await recordAudit(tx, {
    ownerId: done.ownerId,
    actor: { type: "job", runId },
    agentId: done.agentId,
    jobId: runId,
    action: "job.steered",
    resource: { type: "job", id: runId },
    details: { reason: kind, ...from },
  });
  counts.counter("dispand.jobs.steered").add(1, { "dispand.steer.kind": kind });
  spanEvent("engine.job.steered", { "dispand.job.id": runId, "dispand.steer.kind": kind });
  emitLog("engine", "info", "job steered", { "dispand.job.id": runId, "dispand.steer.kind": kind });
}

/**
 * Whether the steered Job's tools ask before every action: steered, unless only consults steered it and its agent, as it
 * is now and while it has `configure`, keeps its own settings then. Read at each use (`toolingOf`). How its runner session
 * starts reads the same (`STEERED_SESSION_OWED`); what a steered Job changes through Dispand and whom it may consult read
 * `steeredAt` alone.
 */
export async function toolsAskAlways(db: Db | Tx, run: { steeredAt?: Date | null; steeredByConsult?: boolean }, agentId: string): Promise<boolean> {
  if (!run.steeredAt) return false;
  if (!run.steeredByConsult) return true;
  const [agent] = await db.select({ keeps: agents.keepsOwnSettings, bundles: agents.bundles }).from(agents).where(eq(agents.id, agentId));
  return !(agent?.keeps && agent.bundles.includes("configure"));
}

/**
 * Whether the run, steered, must have its runner session started steered: unless only consults steered it and its agent, as it
 * is now and while it has `configure`, keeps its own settings, its tools and its CLI's own permission mode included. As SQL,
 * read at each use: every start (`steersSession`), every write to a session (`owesSteeredStart`) and the Job endpoint
 * (`jobOfToken`). An agent the reader can't see counts as keeping nothing.
 */
export const STEERED_SESSION_OWED = sql<boolean>`(${runs.steeredAt} is not null and not (${runs.steeredByConsult} and exists (select 1 from ${agents} where ${agents.id} = ${runs.agentId} and ${agents.keepsOwnSettings} and ${agents.bundles} ? 'configure')))`;

/** Whether a runner session of the run starts steered now (`SessionStarts.launchHere`): `STEERED_SESSION_OWED`, read at the start. */
export async function steersSession(db: Db | Tx, runId: string): Promise<boolean> {
  const [run] = await db.select({ owed: STEERED_SESSION_OWED }).from(runs).where(eq(runs.id, runId));
  return !!run?.owed;
}

/** Whether `runnerId` takes a steered start: its protocol, as it last said, knows them (`STEERED_START_PROTOCOL`). */
export async function runnerTakesSteering(db: Db | Tx, runnerId: string): Promise<boolean> {
  const [runner] = await db.select({ protocol: runners.protocolVersion }).from(runners).where(eq(runners.id, runnerId));
  return (runner?.protocol ?? 0) >= STEERED_START_PROTOCOL;
}

/**
 * A conversation held in an AI host (`connector/conversations.ts`): no session, so nothing runs on unsteered. Each call
 * reads the steer mark as a cloud session's does (`callPlatformTool`), and a steered one changes nothing unapproved.
 */
export async function heldInHost(db: Db | Tx, runId: string): Promise<boolean> {
  const [run] = await db
    .select({ type: sql<string>`${runs.trigger}->>'type'` })
    .from(runs)
    .where(eq(runs.id, runId));
  return run?.type === "connector";
}

/**
 * Whether steering text may reach the Job now: its one session step (its agent's, or a chat's trigger node), as last
 * started, runs on a cloud harness, or on a runner that takes a steered start (`runnerTakesSteering`). Otherwise the Job
 * keeps the same-side reach and gets no steering text: an older runner would run its session as it was started.
 */
export async function takesSteering(db: Db | Tx, runId: string): Promise<boolean> {
  if (await heldInHost(db, runId)) return true;
  const started = await db
    .select({ harness: stepRuns.harness })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.harness)));
  if (!started.length) return false;
  for (const { harness } of started) if (!(await sessionTakesSteering(db, harness!))) return false;
  return true;
}

/**
 * Whether the Job's session runs on a cloud harness now: its one session step (its agent's, or a chat's trigger node), as last
 * started. A tool's result goes straight back into the session that called it, so a tool whose result steers (`callPlatformTool`)
 * runs only there: a runner session started unsteered would read it before the engine could end it (`Engine.steerSession`).
 */
export async function onCloudHarness(db: Db | Tx, runId: string): Promise<boolean> {
  if (await heldInHost(db, runId)) return true;
  const started = await db
    .select({ harness: stepRuns.harness })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.harness)));
  return started.length > 0 && started.every((s) => isCloud(s.harness!));
}

/**
 * Whether a session on `harness` may run steered: a cloud one, or one on a runner that takes a steered start. A personal
 * subscription's too: its switch ends the unsteered worker, and the steered start gets a grant of its own (`issueGrant`) and
 * carries what was owed as words (`resumeHere`), as a workspace step's does. The one check of starts (`launchHere`), ask
 * lists (`openSession`) and steering text (`takesSteering`).
 */
export async function sessionTakesSteering(db: Db | Tx, harness: Harness): Promise<boolean> {
  return isCloud(harness) || (await runnerTakesSteering(db, harness.runnerId));
}

/**
 * A runner session that wasn't started steered (`SessionStarts.launchHere` marks a step's start so): once its Job is
 * steered, it receives nothing more. As SQL, for the steps of a run (`jobOfToken`), and for a community package's fetch
 * (`packageForRunner`).
 */
export const UNSTEERED_SESSION = sql<boolean>`(${stepRuns.runnerId} <> ${CLOUD_SOURCE} and coalesce((${stepRuns.start}->>'steered')::boolean, false) = false)`;

/**
 * Whether the step's session must not receive anything now: its Job is steered (`STEERED_SESSION_OWED`), and its session runs
 * on a runner without having been started steered. A session started while its agent kept its own settings after a consult
 * goes on receiving until that ends: switched off, or other outside text. Read at each write to a session (`Delivery`): the engine then ends that session and
 * resumes the conversation in a steered start, which carries what it was owed (`Engine.steerSession`).
 */
export async function owesSteeredStart(db: Db | Tx, step: Pick<StepRow, "id" | "runId">): Promise<boolean> {
  const [owed] = await db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(eq(stepRuns.id, step.id), STEERED_SESSION_OWED, UNSTEERED_SESSION));
  return !!owed;
}
