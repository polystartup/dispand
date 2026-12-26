import { and, asc, type Column, eq, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, eventFires, messages, pollItems, roots, runs, stepRuns, tables, toolSignInAgents, triggers, workflowVersions } from "../db/schema.ts";
import { ACTIVE_RUN } from "./discovery.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { EngineError } from "./errors.ts";
import { messageRow } from "./message-parts.ts";
import { refusedRun } from "./roots.ts";
import { give, type Refused } from "./slots.ts";
import { type Out, type RunRow, type StepRow, stepView } from "./views.ts";
import { budgetHolds } from "../spending/holds.ts";

// Reads and writes of a run's step rows that need nothing of the engine but the database.

/** The step as it is now, for `runs.stream` (it queued, or left the queue). */
export async function pushStep(tx: Tx, stepId: string, out: Out[]) {
  const [row] = await tx.select().from(stepRuns).where(eq(stepRuns.id, stepId));
  if (row) out.push({ type: "step", step: stepView(row) });
}

/** A loop runs in the engine, without a session: it stays running while its iterations do. */
export async function startLoop(db: Db, step: StepRow, out: Out[]): Promise<boolean> {
  const [row] = await db
    .update(stepRuns)
    .set({ status: "running", startedAt: new Date() })
    .where(and(eq(stepRuns.id, step.id), eq(stepRuns.status, "pending")))
    .returning();
  if (row) out.push({ type: "step", step: stepView(row) });
  return !!row;
}

/** One pending row per body step of the loop, for `iteration` (once: a retried advance adds none). */
export async function openIteration(db: Db, run: RunRow, def: WorkflowDef, loopId: string, iteration: number, out: Out[]): Promise<boolean> {
  const body = def.steps.filter((s) => s.loopId === loopId);
  const harnessOf = await agentHarnesses(db, run.workspaceId, body);
  const rows = await db
    .insert(stepRuns)
    .values(body.map((s) => ({ id: newId("step"), runId: run.id, nodeId: s.id, iteration, harnessId: harnessOf(s), status: "pending" as const })))
    .onConflictDoNothing()
    .returning();
  for (const row of rows) out.push({ type: "step", step: stepView(row) });
  return rows.length > 0;
}

/** An ended step is held by no limit any more: its mark goes (`spending/holds.ts`), or the release sweep would keep looking at it. */
export const noHold = sql`${stepRuns.pendingAction} - 'paused' - 'need' - 'call' - 'by' - 'plan'`;

/**
 * What a resume's start consumes as it is numbered: a slot handed for it, or a limit's mark its caller found no longer
 * holding it (asked while the mark is there: a limit per Job is read only then). A personal step's own pause stays.
 */
export const resumeOwned = () =>
  sql`${stepRuns.pendingAction}->>'kind' = 'resume' and coalesce(${stepRuns.pendingAction}->>'paused', 'none') in ('none', 'budget', 'jobLimit', 'planLimit')`;

/** A step on a branch the run didn't take: it never runs. */
export async function skip(db: Db, step: StepRow, out: Out[]): Promise<boolean> {
  const [row] = await db
    .update(stepRuns)
    .set({ status: "skipped", finishedAt: new Date(), pendingAction: noHold })
    .where(and(eq(stepRuns.id, step.id), eq(stepRuns.status, "pending")))
    .returning();
  if (row) out.push({ type: "step", step: stepView(row) });
  return !!row;
}

/** A step that held a slot gives it back, or leaves the queue; the steps handed the slot go on once `tx` commits (`handOver`). */
export async function release(tx: Tx, step: StepRow, out: Out[], refused: Refused) {
  if (!step.working && !step.queuedAt) return;
  const handed = await give(tx, step.id, refused);
  if (handed.length === 0) return;
  const rows = await tx.select({ id: stepRuns.id, runId: stepRuns.runId }).from(stepRuns).where(inArray(stepRuns.id, handed));
  for (const r of rows) out.push({ type: "slot", runId: r.runId, stepId: r.id });
}

/** The runs each transaction locked (`lockRun`). */
const lockedRuns = new WeakMap<Tx, Set<string>>();
/** The roots each transaction locked (`lockRoot`). */
const lockedRoots = new WeakMap<Tx, Set<string>>();

/**
 * Locks a root's row for the rest of `tx` and returns it: what counts its Jobs, pauses or settles
 * it, opens a consult in it or moves a chat out of it holds it. `FOR NO KEY UPDATE`, never
 * `FOR UPDATE`: the key share `lockRun` and a foreign key's check take never waits on it, so the
 * roots of runs locked one after the other (a consulted Job's in an older root than its chat's)
 * are taken in any order without deadlocking. Two holders still wait for each other. A transaction
 * takes it before any run, or holds it already: it throws otherwise. `skipLocked`: undefined while
 * another transaction holds it. Every lock of a root goes through here or `lockRun`
 * (`root-locks.test.ts`).
 */
export async function lockRoot(tx: Tx, rootId: string, { skipLocked = false } = {}): Promise<typeof roots.$inferSelect | undefined> {
  const held = lockedRoots.get(tx) ?? new Set<string>();
  if (!held.has(rootId) && lockedRuns.get(tx)?.size) throw new Error(`root ${rootId} locked after a run (lockRoot before lockRun)`);
  const [root] = await tx
    .select()
    .from(roots)
    .where(eq(roots.id, rootId))
    .for("no key update", skipLocked ? { skipLocked } : {});
  if (root) lockedRoots.set(tx, held.add(rootId));
  return root;
}

/**
 * The run's root, locked (`lockRoot`); undefined for a run with none. A chat moves to a new root
 * under its root's lock (`chatInput`, `reopen`): the run's root is read again once locked, and a
 * move made meanwhile is followed, so the root locked is the one the run is in.
 */
export async function lockRootOf(tx: Tx, runId: string): Promise<typeof roots.$inferSelect | undefined> {
  for (;;) {
    const [run] = await tx.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, runId));
    if (!run?.rootId) return undefined;
    const root = await lockRoot(tx, run.rootId);
    const [now] = await tx.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, runId));
    if (now?.rootId === run.rootId) return root;
  }
}

/**
 * Locks the run's row for the rest of `tx`, after a key share on its root (a caller that locks the
 * root itself, `lockRoot`, does so first), and returns it. Every
 * transaction that ends a run's steps or changes its row takes it first: the root, the run, then
 * its steps and questions, then their harness (`slots.ts`), so two paths on one run wait for each
 * other instead of deadlocking (`expectRunLocked` checks it). A consulted Job's asker goes first:
 * the consulted Job's end answers into the asker's step and run (`answerConsult`), and the
 * asker's stop stops it (`expire`). `NO KEY UPDATE` leaves free the key share a foreign key's
 * check takes (a message, a question or an event written for the run). `skipLocked`: undefined
 * while another transaction holds it.
 */
export async function lockRun(tx: Tx, runId: string, { skipLocked = false } = {}): Promise<RunRow | undefined> {
  // The root read with the cause, in one statement: a Job has one (its asker's, for a consulted Job), a workflow run none.
  const [rooted] = await tx
    .select({ cause: runs.cause })
    .from(runs)
    .innerJoin(roots, eq(roots.id, runs.rootId))
    .where(eq(runs.id, runId))
    .for("key share", { of: roots });
  if (rooted?.cause?.kind === "consult" && !(await lockRun(tx, rooted.cause.jobId, { skipLocked })) && skipLocked) return undefined;
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for("no key update", skipLocked ? { skipLocked } : {});
  if (!run) return undefined;
  const runIds = lockedRuns.get(tx) ?? new Set<string>();
  lockedRuns.set(tx, runIds.add(runId));
  return run;
}

/**
 * The conversation's agent owes a turn to a setup step that was done (`since`), or no longer. Kept on the run, so that no
 * moment loses it: `Chats.wakeChat`, the turn's end and the scheduler each find it (`Chats.wakeOwed`).
 */
export async function oweSetupWake(db: Db | Tx, runId: string, since: Date | null): Promise<void> {
  await db
    .update(runs)
    .set({ setupWakeAt: since })
    .where(and(eq(runs.id, runId), since ? isNull(runs.setupWakeAt) : isNotNull(runs.setupWakeAt)));
}

/** Throws unless `tx` locked the run first (`lockRun`): a path that would lock its rows in another order. */
export function expectRunLocked(tx: Tx, runId: string): void {
  if (!lockedRuns.get(tx)?.has(runId)) throw new Error(`run ${runId} changed without its lock (lockRun)`);
}

// An agent, its triggers, their runs and their fires, in the one order every path that waits on
// several of them takes, after the consult lock, the tables' rows (by id, `lockTables`: an
// agent's save key-shares those it lists) and a root, through the four functions below: the
// agents (`lockAgents`), then the triggers (`lockTriggers`), then the runs (`lockRuns`), then the
// fires (`lockFires`: poll items, then event fires), each kind sorted by id,
// byte by byte, as JavaScript compares the ids. A parent comes before its children: holding it
// stops new children of it (their insert's foreign key waits), so its holder sees them all. A path
// that holds a later kind never waits for an earlier one, so an agent's edit or deletion, a
// trigger's deletion, a plugin's removal, the tick, a stop, an answer and a checkpoint's decline
// wait for each other instead of deadlocking. `trigger-locks.test.ts` lists every other lock and
// write on these rows, and why it keeps the order.

/** Ids compared byte by byte (`collate "C"`), as `lockRuns` compares them, whatever the database's collation. */
const byId = (id: Column) => sql`${id} collate "C"`;

/**
 * Locks the tables `where` matches, by id, before any agent: `FOR UPDATE` to change or delete them, `FOR KEY SHARE`
 * to name them (an agent's list), which keeps them from being deleted meanwhile.
 */
export function lockTables(db: Db | Tx, where: SQL | undefined, mode: "update" | "key share") {
  return db.select({ id: tables.id }).from(tables).where(where).orderBy(byId(tables.id)).for(mode);
}

/**
 * Locks the agents `where` matches, by id, before their triggers and runs: `FOR UPDATE` to delete
 * them, `FOR NO KEY UPDATE` to rewrite a column, `FOR SHARE` to make their Jobs or write their
 * entries, `FOR KEY SHARE` to name them from a new row. `skipLocked` for a claim that never waits.
 */
export function lockAgents(
  db: Db | Tx,
  where: SQL | undefined,
  mode: "update" | "no key update" | "share" | "key share" = "update",
  { skipLocked = false } = {},
) {
  const waits = skipLocked ? { skipLocked: true as const } : {};
  return db.select({ id: agents.id }).from(agents).where(where).orderBy(byId(agents.id)).for(mode, waits);
}

/**
 * Locks the triggers `where` matches, by id: `FOR UPDATE` to delete or rewrite them, `FOR NO KEY
 * UPDATE` to change a column no key holds. Awaited, or as a write's subquery (`inArray(triggers.id,
 * lockTriggers(…))`), which locks and writes them in one statement.
 */
export function lockTriggers(db: Db | Tx, where: SQL | undefined, mode: "update" | "no key update" = "update") {
  return db.select({ id: triggers.id }).from(triggers).where(where).orderBy(byId(triggers.id)).for(mode);
}

/**
 * Holds the rows of people's sign-ins with an agent `where` matches, by sign-in then agent, after their agents and triggers: an agent's
 * deletion, which cascades over them, and the end of a sign-in, which rewrites them, each take all of theirs here first.
 */
export async function lockSignInAgents(tx: Tx, where: SQL): Promise<void> {
  const { signInId, agentId } = toolSignInAgents;
  await tx.select({ agentId }).from(toolSignInAgents).where(where).orderBy(byId(signInId), byId(agentId)).for("update");
}

/**
 * Locks these runs and their askers (`lockRun`) in the one order every path that locks several
 * takes: by depth in their chain of consults (an asker before the Job it consulted, as `lockRun`
 * takes them), then by id. With `where`, every run it matches too, with no asker (a trigger's Job
 * is never a consulted one), in the same sorted statement: a trigger's or an agent's every run,
 * which no list of ids could bound. Returns those of `runIds` still going.
 */
export async function lockRuns(tx: Tx, runIds: string[], where?: SQL): Promise<string[]> {
  const depth = new Map<string, number>();
  for (let next = [...new Set(runIds)]; next.length;) {
    const rows = await tx.select({ id: runs.id, cause: runs.cause }).from(runs).where(inArray(runs.id, next));
    for (const r of rows) depth.set(r.id, r.cause?.depth ?? 0);
    next = rows.flatMap((r) => (r.cause?.kind === "consult" && !depth.has(r.cause.jobId) ? [r.cause.jobId] : []));
  }
  if (where)
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(depth.size ? or(inArray(runs.id, [...depth.keys()]), where) : where)
      .orderBy(sql`coalesce((${runs.cause}->>'depth')::int, 0)`, byId(runs.id))
      .for("no key update");
  const going: string[] = [];
  for (const [id] of [...depth].sort(([a, x], [b, y]) => x - y || (a < b ? -1 : a > b ? 1 : 0))) {
    const run = await lockRun(tx, id);
    if (run && runIds.includes(id) && ACTIVE_RUN.includes(run.status)) going.push(id);
  }
  return going;
}

/** Locks the fires `items` and `fires` match, after their triggers and runs: poll items, then event fires, each by id. */
export async function lockFires(tx: Tx, { items, fires }: { items?: SQL; fires?: SQL }, mode: "update" | "no key update") {
  if (items) await tx.select({ id: pollItems.id }).from(pollItems).where(items).orderBy(byId(pollItems.id)).for(mode);
  if (fires) await tx.select({ id: eventFires.id }).from(eventFires).where(fires).orderBy(byId(eventFires.id)).for(mode);
}

/** `rootGoing`, with the run's root locked (`lockRootOf`): a chat message and a checkpoint are decided one after the other. */
export async function rootGoingLocked(tx: Tx, runId: string, refused: Refused, stepId?: string): Promise<boolean> {
  const root = await lockRootOf(tx, runId);
  return (!root || root.state === "going") && !(await refusedRun(tx, runId, refused)) && !(stepId && (await budgetHolds(tx, stepId)));
}

/** The run's person, read now: whom its Job acts for, or null for a run no person started. */
export async function personOf(tx: Db | Tx, runId: string): Promise<string | null> {
  const [run] = await tx.select({ ownerId: runs.ownerId }).from(runs).where(eq(runs.id, runId));
  return run?.ownerId ?? null;
}

/** A Job carries its own definition; a workflow run reads the version it started on. */
export async function defOf(run: Pick<typeof runs.$inferSelect, "workflowId" | "version" | "def">, db: Tx | Db): Promise<WorkflowDef> {
  if (run.def) return run.def;
  const [row] = run.workflowId
    ? await db
        .select({ def: workflowVersions.def })
        .from(workflowVersions)
        .where(and(eq(workflowVersions.workflowId, run.workflowId), eq(workflowVersions.version, run.version)))
    : [];
  if (!row) throw new EngineError("NOT_FOUND", message("workflows.versionNotFound"));
  return row.def;
}

export function undeliveredMessages(db: Db, stepRunId: string) {
  return db
    .select()
    .from(messages)
    .where(and(eq(messages.stepRunId, stepRunId), eq(messages.role, "user"), isNull(messages.deliveredAt)))
    .orderBy(asc(messages.position));
}

/** What a chat's sessions already got: the owner's delivered messages and the agent's answers. */
export function deliveredTranscript(db: Db, stepRunId: string) {
  return db
    .select(messageRow)
    .from(messages)
    .where(and(eq(messages.stepRunId, stepRunId), or(eq(messages.role, "assistant"), and(eq(messages.role, "user"), isNotNull(messages.deliveredAt)))))
    .orderBy(asc(messages.position));
}

/**
 * Each agent step's harness as its agent is now, by node, for its row: what a queued step is
 * charged to. A workflow agent step's is set again when it becomes ready (`openSession`).
 */
export async function agentHarnesses(db: Db | Tx, workspaceId: string, nodes: object[]): Promise<(node: object) => string | null> {
  const agentOf = (n: object) => ("agentId" in n && typeof n.agentId === "string" && n.agentId ? n.agentId : null);
  const ids = [...new Set(nodes.flatMap((n) => agentOf(n) ?? []))];
  const rows = ids.length
    ? await db
        .select({ id: agents.id, harnessId: agents.harnessId })
        .from(agents)
        .where(and(inArray(agents.id, ids), eq(agents.workspaceId, workspaceId)))
    : [];
  const byAgent = new Map(rows.map((r) => [r.id, r.harnessId]));
  return (n) => byAgent.get(agentOf(n) ?? "") ?? null;
}
