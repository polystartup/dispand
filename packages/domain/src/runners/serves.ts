import { isRestricted, openToAll, openToAllAt, ownersAlone } from "../access/kinds.ts";
import { and, type Column, eq, isNotNull, isNull, not, notExists, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { accessible, type Caller } from "../access/check.ts";
import { limitsOpen } from "../access/limits.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses, runners, runs, stepRuns, triggers } from "../db/schema.ts";
import { stored } from "../messages/index.ts";
import { isManager, roleIn } from "../workspace/authorize.ts";
import { payerOf, type Payable } from "../spending/own-key.ts";
import { ownSpendOf, ownWork, type RunFacts } from "./grants.ts";
import { meter } from "../telemetry/index.ts";

const counts = meter("platform");

// A Private runner or harness (a model key, or a CLI on a runner) serves only its owner's own work, private to them, as their
// private account on a tool does (`ownWork`), read when used; a Workspace one serves anyone's.

/**
 * Whose own work a run is, for their Private runners and harnesses alone: the one answer every check asks (a match, a
 * slot's handing, a start, a resume, a message, an answer, a model call); null when it is nobody's. `run` is a run made, by
 * its id, or the facts of a Job not made yet, such as a Take next list's next one (no `id`), read as it will be once made.
 *
 * - Their chat they haven't shared, and what it consults: theirs (`ownWork`). Shared: nobody's.
 * - A Job of their private trigger, whether or not they opened it for a private account on a tool: theirs.
 * - A Job of a Workspace trigger, even one they opened so (that consent is for the tool alone), or started by hand: nobody's.
 * - Stem's, which works for everyone: nobody's.
 * - Theirs while they are Read-only there (`works`): nobody's.
 */
export async function servedFor(db: Db | Tx, run: string | RunFacts | undefined): Promise<string | null> {
  const id = typeof run === "string" ? run : run?.id;
  if (id) {
    const own = await ownWork(db, id);
    if (own.trigger && openToAll({ access: own.trigger })) return null;
    const person = own.person ?? (own.trigger && ownersAlone({ access: own.trigger }) ? (own.unopened ?? null) : null);
    if (!person) return null;
    const [made] = await db.select({ agentId: runs.agentId, workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, id));
    return made && !(await ofStem(db, made.agentId)) && (await works(db, person, made.workspaceId)) ? person : null;
  }
  if (typeof run !== "object" || !run.triggerId || !run.ownerId) return null;
  const [t] = await db
    .select({ access: triggers.access, ownerId: triggers.ownerId, agentId: triggers.agentId })
    .from(triggers)
    .where(eq(triggers.id, run.triggerId));
  return t && ownersAlone(t) && t.ownerId === run.ownerId && !(await ofStem(db, t.agentId)) && (await works(db, run.ownerId, run.workspaceId))
    ? run.ownerId
    : null;
}

/**
 * Whether `person` works in the workspace now, read at each use: someone made Read-only keeps their Private runners and
 * harnesses, which serve none of their work until the role comes back, as their access tokens (`findAccessToken`).
 */
async function works(db: Db | Tx, person: string, workspaceId: string): Promise<boolean> {
  return (await roleIn(db, workspaceId, person)) !== null;
}

/** Whether the agent `agentId` is Stem, which works for everyone: no Private runner or harness serves it. */
async function ofStem(db: Db | Tx, agentId: string | null): Promise<boolean> {
  if (!agentId) return false;
  const [agent] = await db.select({ builtIn: agents.builtIn }).from(agents).where(eq(agents.id, agentId));
  return agent?.builtIn === "assistant";
}

/** Whether `item` may serve the work of `person` (`servedFor`). */
export const serves = (item: { access: string; ownerId: string | null }, person: string | null): boolean =>
  openToAll(item) || (person !== null && item.ownerId === person);

/**
 * Whether the harness `h` may serve `run`'s work (`person`: its `servedFor`, when read already): a Private one its owner's own
 * work (`serves`); one on its owner's own model key (`payerOf`) only work that key may pay for, as their subscription would
 * (`ownSpendOf`): never work kept on the workspace's model key, nor a Job someone else ran again. A keyless one the workspace pays for.
 */
export async function harnessServes(db: Db | Tx, h: Payable & { ownerId: string | null }, run: string | RunFacts, person?: string | null): Promise<boolean> {
  if (openToAll(h)) return true;
  const of = person === undefined ? await servedFor(db, run) : person;
  if (!serves(h, of)) return false;
  return payerOf(h).kind !== "owner" || (await ownSpendOf(db, run)) === of;
}

/**
 * Whether whoever registered the runner `runnerId` may open the run `runId`'s agent and trigger, and each restricted item it
 * used (`limitsOpen`), and the same of its conversation: they hold the machine, which reads all the work it runs. A Workspace
 * runner too, and a Private one only its owner's own work. One whose person is gone holds only work with no restricted item. A runner since deleted is no runner's to refuse here.
 * `run` is a run made, by its id, or the facts of a Job not made yet (a Take next list's next one), read as it will be: its
 * trigger and that trigger's agent.
 */
export async function holdsRun(db: Db | Tx, run: string | RunFacts, runnerId: string): Promise<boolean> {
  const [runner] = await db.select({ ownerId: runners.ownerId, access: runners.access }).from(runners).where(eq(runners.id, runnerId));
  if (!runner) return true;
  // A Private one holds only its owner's own work (`servedFor`): one made Private since a Job began on it is sent nothing more of it.
  if (isRestricted(runner) && !serves(runner, await servedFor(db, run))) return false;
  // No user has the empty id: a gone person is nobody's yes.
  const caller = { db, ownerId: runner.ownerId ?? "" };
  const runId = typeof run === "string" ? run : run.id;
  if (!runId) {
    if (typeof run === "string" || !run.triggerId) return true;
    const shut = (kind: "agent" | "trigger") => sql`(${accessible(kind, caller, "view")}) is not true`;
    const [closed] = await db
      .select({ id: triggers.id })
      .from(triggers)
      .innerJoin(agents, eq(agents.id, triggers.agentId))
      .where(and(eq(triggers.id, run.triggerId), or(shut("trigger"), shut("agent"))));
    return !closed;
  }
  const conversation = alias(runs, "holder_conversation");
  const [held] = await db
    .select({ id: runs.id })
    .from(runs)
    .leftJoin(conversation, eq(conversation.id, runs.conversationId))
    .where(and(eq(runs.id, runId), opens(caller, runs), or(isNull(conversation.id), opens(caller, conversation))));
  return !!held;
}

/** The runners the run's steps are on now, whatever their status. */
async function runnersOf(db: Db | Tx, runId: string): Promise<string[]> {
  const on = await db
    .selectDistinct({ runnerId: stepRuns.runnerId })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.runnerId)));
  return on.flatMap(({ runnerId }) => (runnerId ? [runnerId] : []));
}

/**
 * Whether every runner the run's steps are on holds it now (`holdsRun`), and each of `before`: read after a call kept a new
 * limit on the run, before its answer goes back, as the answer may hold what the runner's registrant may not open. Its token
 * names the run, not the runner calling: `before` are those its steps were on as the token was checked (`jobOfToken`), as
 * a step started again elsewhere meanwhile no longer names the one the request came from. Every way a run's content
 * leaves for a runner asks this, or `holdsRun` of the runner its own token names (a file it fetches).
 */
export async function heldWhereItRuns(db: Db | Tx, runId: string, before: readonly string[] = []): Promise<boolean> {
  for (const runnerId of new Set([...before, ...(await runnersOf(db, runId))])) if (!(await holdsRun(db, runId, runnerId))) return false;
  return true;
}

/** What a tool's caller is told when `answerHeld` holds its answer back: the call itself happened. */
export const ANSWER_NOT_HELD =
  "This call ran, and anything it changed is done, but its answer can't go to the runner this Job runs on: its owner can't open what the answer holds. Run the agent on another runner or model.";

/** What a tool's caller is told instead of its error when `answerHeld` holds that back: an error can name what the runner may not hold. */
export const ERROR_NOT_HELD =
  "This call didn't succeed, and why can't go to the runner this Job runs on: its owner can't open what the reason names. Run the agent on another runner or model.";

/**
 * Whether a tool's answer may go back on a request with the Job's token (`heldWhereItRuns` of the runners read with it), a
 * platform tool's or an installed one's; counted when not.
 */
export async function answerHeld(db: Db | Tx, job: { runId: string; runners?: readonly string[] | undefined }): Promise<boolean> {
  if (await heldWhereItRuns(db, job.runId, job.runners)) return true;
  counts.counter("dispand.platform.answer_withheld", { description: "Tool answers held back from a runner that can't hold the run" }).add(1);
  return false;
}

/**
 * Of `run`'s row, whether `caller` may open its agent and trigger, a chat's own trigger too (a deleted one holds nothing),
 * and its limits (`limitsOpen`); and, once it used a table only managers open (`managersOnly`), whether they manage its
 * workspace now. Whose conversation it is isn't asked: the work itself is no item it uses (`docs/security/runner.md`).
 */
function opens(
  caller: Caller & { ownerId: string },
  run: { id: Column; ownerId: Column; conversationId: Column; agentId: Column; triggerId: Column; workspaceId: Column; managersOnly: Column },
): SQL {
  const { db } = caller;
  const closed = (table: typeof agents | typeof triggers, kind: "agent" | "trigger", id: Column) =>
    notExists(
      db
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.id, id), sql`(${accessible(kind, caller, "view")}) is not true`)),
    );
  return and(
    closed(agents, "agent", run.agentId),
    closed(triggers, "trigger", run.triggerId),
    limitsOpen(caller, run, sql`${run.workspaceId}`),
    or(not(run.managersOnly), isManager(db, caller.ownerId, run.workspaceId)),
  )!;
}

/**
 * Why the harness a session runs on, or its runner, may not serve the run `runId` now, as the stored message the step fails
 * with; null if they may. Read at each use of the session (a start, a resume, a message, an answer, a model call), as a
 * conversation shared since is no longer its person's own work. A Private one serves only its owner's own work (`serves`),
 * and a runner only work its registrant may open (`holdsRun`). One since deleted is no harness's to refuse here.
 */
export async function serveProblem(db: Db | Tx, runId: string, harness: { id: string; runnerId?: string } | null): Promise<string | null> {
  if (!harness) return null;
  const [h] = await db
    .select({ access: harnesses.access, ownerId: harnesses.ownerId, type: harnesses.type, apiKeySealed: harnesses.apiKeySealed })
    .from(harnesses)
    .where(eq(harnesses.id, harness.id));
  const [runner] = harness.runnerId
    ? await db.select({ access: runners.access, ownerId: runners.ownerId }).from(runners).where(eq(runners.id, harness.runnerId))
    : [];
  if ((h && isRestricted(h)) || (runner && isRestricted(runner))) {
    const person = await servedFor(db, runId);
    if ((h && !(await harnessServes(db, h, runId, person))) || (runner && !serves(runner, person))) return stored("engine.fail.notServed");
  }
  return harness.runnerId && !(await holdsRun(db, runId, harness.runnerId)) ? stored("engine.fail.notHeld") : null;
}

/** `serves`, as a condition on a harness's row and its runner's (left joined, none for a model key), for a statement that lists them. */
export const servesRow = (person: string | null): SQL =>
  and(
    or(openToAllAt(harnesses.access), person === null ? undefined : eq(harnesses.ownerId, person)),
    or(isNull(runners.id), openToAllAt(runners.access), person === null ? undefined : eq(runners.ownerId, person)),
  )!;

/**
 * Per runner of `workspaceId`, the agents on it its registrant may not open, whose Jobs it can't run (`holdsRun`), for the
 * Runners page to say which agents to move: only those `viewer` may open, as nobody learns of an agent they can't.
 * shortcut: reads an agent's own harness alone, not a model rule's; once rules move often, list those too.
 */
export async function unheldAgents(db: Db | Tx, workspaceId: string, viewer: Caller): Promise<Map<string, { id: string; name: string }[]>> {
  const rows = await db
    .select({ runnerId: runners.id, id: agents.id, name: agents.name })
    .from(agents)
    .innerJoin(harnesses, eq(harnesses.id, agents.harnessId))
    .innerJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(
      and(
        eq(agents.workspaceId, workspaceId),
        eq(runners.workspaceId, workspaceId),
        isNull(runners.revokedAt),
        accessible("agent", viewer, "view"),
        sql`(${accessible("agent", { db, ownerId: runners.ownerId }, "view")}) is not true`,
      ),
    )
    .orderBy(agents.name, agents.id);
  const unheld = new Map<string, { id: string; name: string }[]>();
  for (const { runnerId, id, name } of rows) unheld.set(runnerId, [...(unheld.get(runnerId) ?? []), { id, name }]);
  return unheld;
}
