import { and, count, desc, eq, gt, inArray, isNull, lt, lte, ne, not, or, type SQL, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, messages, runs, WAIT_KINDS, waits, type WaitKind } from "../db/schema.ts";
import { inRunScope, inScope, SYSTEM } from "../db/scope.ts";
import { dataBlock, dataRule, dataTag } from "@dispand/runner-protocol";
import { newId } from "../ids.ts";
import { jobAgentNameSql } from "../jobs/agent-name.ts";
import type { JobIdentity } from "../platform/call.ts";
import { meter } from "../telemetry/index.ts";
import { notHeld } from "../workspace/gate.ts";
import { readying } from "../workspace/readying.ts";
import { recordReads } from "../workspace/private-reads.ts";
import { type Condition, type Outcome, outcomes, readableOf, readerOf } from "./conditions.ts";
import { type Found, itemDue, itemWaiting, sourceEndedText, sourceOverText, systemIdOf } from "./source-waits.ts";
import { ACTIVE_RUN } from "./discovery.ts";
import { logError } from "../log.ts";
import { closedWords, saidText } from "../git/pull-words.ts";
import { messageView, type Out, type StepRow } from "./views.ts";

// A Job's step waiting for a time or for linked Jobs to end, holding no place and no session
// (`Engine.waitFor`): what the tool, the settles and the stop share. The wait is a row; while it is
// `waiting`, no path resumes its step (`rootGoing` reads `waitOpen`).

const counts = meter("engine");

/** The most open waits a workspace has at once: past it, `jobs_wait` is refused. */
export const MAX_OPEN_WAITS = 1000;
/** How old an open linked, event or row wait's last check must be before a tick checks it again, and how many such waits one tick checks: a backlog waits for the next ticks. */
export const RECHECK_MS = 10 * 60 * 1000;
export const RECHECK_PAGE = 100;
// A wait's deadline when its call names none, and the furthest one it may name: a workflow's wait step's too.
export { DEFAULT_WAIT_DAYS, MAX_WAIT_DAYS } from "../workflows/model.ts";
export const DAY_MS = 24 * 60 * 60 * 1000;

/** What `jobs_wait` tells the agent once the wait is made: its turn ends there. */
export const WAITING_TEXT = "Waiting. You will be told when it happens.";
/** What a Job that waited is told as its workspace lands in another install, which its wait doesn't come to (`imports/write.ts`). */
export const WAIT_MOVED_TEXT =
  "[Dispand, not the person] You called jobs_wait, which ended your turn so the Job could wait. It can't be met here: the workspace moved to another install, and its wait didn't come with it. Decide what to do next.";

/** Whether the step has a wait still `waiting`: the hold every resume and start of it checks, read at use. */
export async function waitOpen(db: Db | Tx, stepId: string): Promise<boolean> {
  // The waits table is the truth (one `waiting` per step, `waits_open_step_idx`): no write of `pending_action` lifts the hold.
  const [row] = await db
    .select({ id: waits.id })
    .from(waits)
    .where(and(eq(waits.stepRunId, stepId), eq(waits.state, "waiting")))
    .limit(1);
  return !!row;
}

/** How many waits of the workspace are open now. */
export async function openWaits(db: Db | Tx, workspaceId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(waits)
    .where(and(eq(waits.workspaceId, workspaceId), eq(waits.state, "waiting")));
  return row?.n ?? 0;
}

/** The open waits across workspaces, by kind (`dispand.waits.open`), read under SYSTEM. */
export async function openGauge(db: Db) {
  const rows = await inScope(SYSTEM, () => db.select({ kind: waits.kind, n: count() }).from(waits).where(eq(waits.state, "waiting")).groupBy(waits.kind));
  const gauge = counts.gauge("dispand.waits.open", { description: "Waits of Jobs open now" });
  for (const kind of WAIT_KINDS) gauge.record(rows.find((r) => r.kind === kind)?.n ?? 0, { "dispand.wait.kind": kind });
}

/**
 * The waits the tick checks. Those that settle once read: a deadline or a time due, or a linked wait whose Jobs are, as they
 * are now, deleted (one), over (one for any, all for all); or an event or a row wait not checked since it was made or since a
 * change of its source was claimed (`checked_at` null), or an event wait on a trigger with an item above its floor (`source-waits.ts`). Then a page of
 * those not checked lately, which settle only if their check finds so. Decided from their state only, never from when
 * they ended or were checked: an end or a change whose own check was lost is met here. The open waits (`waits_due_idx`), each
 * linked id by its run's key. Ids only, read under SYSTEM.
 */
export async function dueWaits(db: Db, now: Date): Promise<{ id: string; runId: string }[]> {
  const systemId = await systemIdOf(db);
  const going = sql.join(
    ACTIVE_RUN.map((s) => sql`${s}`),
    sql`, `,
  );
  const linked = (where: SQL) => sql`exists (select 1 from unnest(${waits.runIds}) as linked(id) left join ${runs} on ${runs.id} = linked.id where ${where})`;
  const over = or(
    linked(sql`${runs.id} is null`),
    and(eq(waits.match, "any"), linked(sql`${runs.status} not in (${going})`)),
    and(eq(waits.match, "all"), not(linked(sql`${runs.status} in (${going})`))),
  );
  // A held workspace's waits for its release: settling one would write in it. One getting ready to move, the same: a Job its wait
  // woke would start a session there (`workspace/readying.ts`); its waits settle once that is cancelled, or where it lands.
  const resting = and(notHeld(waits.workspaceId), not(readying(waits.workspaceId, now)));
  const settles = or(lte(waits.dueAt, now), and(eq(waits.kind, "linked"), over), and(inArray(waits.kind, ["event", "row"]), isNull(waits.checkedAt)));
  const found = await inScope(SYSTEM, () =>
    db
      .select({
        id: waits.id,
        runId: waits.runId,
        settles: sql<boolean>`coalesce(${settles}, false)`,
        kind: waits.kind,
        dueAt: waits.dueAt,
        triggerId: waits.triggerId,
        floor: waits.floor,
        snapshot: waits.snapshot,
        systemId: waits.systemId,
        delivered: waits.delivered,
      })
      .from(waits)
      .where(and(eq(waits.state, "waiting"), resting, or(settles, and(eq(waits.kind, "event"), itemWaiting(db, systemId))))),
  );
  const due: { id: string; runId: string }[] = [];
  // A trigger's item above the floor that the scheduler wouldn't hand on (`itemDue`) makes it due no more than none: read in
  // its run's workspace, as its settle reads it, not under SYSTEM.
  // One wait's failure is its own: the others are still read.
  for (const { triggerId, ...w } of found)
    if (
      w.settles ||
      (triggerId &&
        (await inRunScope(db, w.runId, () => itemDue(db, { ...w, triggerId }, systemId)).catch((err: unknown) => {
          logError("wait check failed", err, { ref: w.id });
          return false;
        })))
    )
      due.push({ id: w.id, runId: w.runId });
  // Then the waits not checked for `RECHECK_MS`, oldest first, a page a tick (`waits_recheck_idx`): what only a check notices (its
  // table or trigger deleted, the Job's access to it or to a linked Job lost) settles then, not at the deadline. Time only picks
  // them: the check decides from state, as any other.
  const checked = sql`coalesce(${waits.checkedAt}, ${waits.createdAt})`;
  const stale = await inScope(SYSTEM, () =>
    db
      .select({ id: waits.id, runId: waits.runId })
      .from(waits)
      .where(and(eq(waits.state, "waiting"), ne(waits.kind, "time"), resting, lt(checked, new Date(now.getTime() - RECHECK_MS))))
      .orderBy(checked)
      .limit(RECHECK_PAGE),
  );
  for (const w of stale) if (!due.some((d) => d.id === w.id)) due.push(w);
  return due;
}

/** The open linked waits that name the run `runId`: its end may meet them. */
export function waitsOn(db: Db | Tx, runId: string): Promise<{ id: string; runId: string }[]> {
  return db
    .select({ id: waits.id, runId: waits.runId })
    .from(waits)
    .where(and(eq(waits.state, "waiting"), eq(waits.kind, "linked"), sql`${runId} = any(${waits.runIds})`));
}

/** The Audit row of a wait's life, on its Job: ids, kinds, times, and how its filters compare, never their fields or values. */
export async function recordWait(
  tx: Tx,
  wait: { id: string; kind: WaitKind; runId: string; filters?: { op: string }[] | null },
  action: "job.waiting" | "job.waitMet" | "job.waitTimedOut" | "job.waitUnmet" | "job.waitEnded" | "job.waitDeadline",
  actor: { type: "job"; runId: string } | { type: "scheduler" } | { type: "user"; userId: string },
  replaces?: string,
) {
  const [run] = await tx.select({ workspaceId: runs.workspaceId, ownerId: runs.ownerId, agentId: runs.agentId }).from(runs).where(eq(runs.id, wait.runId));
  if (!run) return;
  await recordAudit(tx, {
    workspaceId: run.workspaceId,
    ownerId: run.ownerId,
    actor,
    agentId: run.agentId,
    jobId: wait.runId,
    action,
    resource: { type: "job", id: wait.runId },
    details: {
      waitId: wait.id,
      waitKind: wait.kind,
      ...(replaces ? { replaces } : {}),
      ...(wait.filters?.length ? { waitFilters: wait.filters.map(({ op }) => op) } : {}),
    },
  });
}

/**
 * Opens a wait on the step, in `tx`, its run locked: the step's earlier open wait is cancelled, and past `MAX_OPEN_WAITS` open in
 * the workspace a new one is refused (null); its `job.waiting` row names the one it replaced. A Job's `jobs_wait` and a
 * workflow's wait step both make theirs here.
 */
export async function openWait(
  tx: Tx,
  wait: Omit<typeof waits.$inferInsert, "id" | "state">,
  actor: { type: "job"; runId: string } | { type: "scheduler" },
  now: Date,
): Promise<string | null> {
  const replaced = await tx
    .update(waits)
    .set({ state: "cancelled", settledAt: now })
    .where(and(eq(waits.stepRunId, wait.stepRunId), eq(waits.state, "waiting")))
    .returning({ id: waits.id });
  if (!replaced.length && (await openWaits(tx, wait.workspaceId)) >= MAX_OPEN_WAITS) return null;
  const id = newId("wait");
  await tx.insert(waits).values({ ...wait, id });
  // Every wait its own row, whatever the run waited on already (`syncWaiting` writes none for it).
  await recordWait(tx, { id, kind: wait.kind, runId: wait.runId, filters: wait.filters }, "job.waiting", actor, replaced[0]?.id);
  return id;
}

/** Ends the run's open wait as it ends (stopped, failed or done), in its transaction: nothing resumes it. */
export async function endWaits(tx: Tx, runId: string): Promise<void> {
  const ended = await tx
    .update(waits)
    .set({ state: "ended", settledAt: new Date() })
    .where(and(eq(waits.runId, runId), eq(waits.state, "waiting")))
    .returning();
  for (const w of ended) {
    await recordWait(tx, w, "job.waitEnded", { type: "job", runId });
    settledCount(w, "ended");
  }
}

/** A wait settled: counted, with how long it waited. */
export function settledCount(wait: { kind: WaitKind; createdAt: Date }, outcome: "met" | "timedOut" | "unmet" | "ended") {
  counts
    .histogram("dispand.waits.duration", { unit: "ms", description: "From a wait's start to its settling" })
    .record(Date.now() - wait.createdAt.getTime(), { "dispand.wait.kind": wait.kind, "dispand.wait.outcome": outcome });
}

// The CLI's own transcript tells the stop that ended its turn as an interruption: this says it was jobs_wait's.
const WAIT_HEAD = "[Dispand, not the person] You called jobs_wait, which ended your turn so the Job could wait.";

// A pull request wait's call was `wait_for_pull_request` (`git/pull-wait.ts`).
const PULL_HEAD = "[Dispand, not the person] You called wait_for_pull_request, which ended your turn so the Job could wait.";

/**
 * What a pull request wait's agent is told as it settles, from what the last look saw (`seen`): Dispand's words, with the names of
 * the checks that failed, GitHub's, in a data block.
 */
const PULL_AWAITED = { checks: "its checks finished", review: "anyone reviewed or commented on it", merged: "it merged or closed" } as const;
// A wait still open at its deadline: the pull request was open at its last look (closed, it would have ended).
function pullTimedOut(until: Condition["until"], pr: string): string {
  if (until === "review") return `with ${pr} still open, and no review or comment on it since you waited.`;
  if (until === "merged") return `with ${pr} still open: it didn't merge.`;
  return `before the checks on ${pr} finished.`;
}

function pullOverText(wait: Condition, state: "met" | "timedOut" | "unmet"): string {
  const pr = `pull request #${wait.pullRequest} of ${wait.repository}`;
  const seen = wait.seen;
  if (state === "timedOut") return `${PULL_HEAD} Its deadline passed (${wait.dueAt.toISOString()}) ${pullTimedOut(wait.until, pr)} Decide what to do next.`;
  if (seen?.state === "refused") return `${PULL_HEAD} It can't be met: ${seen.error} Decide what to do next.`;
  if (seen?.state === "closed" && wait.until === "merged")
    return `${PULL_HEAD} The ${pr} was ${closedWords(seen)}. ${seen.merged ? "Go on with your work." : "Decide what to do next."}`;
  if (seen?.state === "closed")
    return `${PULL_HEAD} The ${pr} was ${closedWords(seen)} before ${PULL_AWAITED[wait.until ?? "checks"]}. Decide what to do next.`;
  if (seen?.state === "reviewed") return `${PULL_HEAD} ${saidText(seen.said, pr)}\n\nGo on with your work.`;
  if (seen?.state === "failed") {
    const tag = dataTag();
    return `${PULL_HEAD} A check on ${pr} failed, so they can't pass; others may still be running. Decide what to do next.\nThe checks that failed, as GitHub names them:\n${dataBlock(tag, seen.failed.join("\n"))}\n\n${dataRule(tag)}`;
  }
  return `${PULL_HEAD} The checks on ${pr} finished and passed. Go on with your work.`;
}

const OUTCOME_WORDS: Record<Exclude<Outcome, "ended">, string> = { done: "done", failed: "failed", stopped: "stopped", going: "still going" };

/**
 * What the agent is told when its wait settles: Dispand's words, never the person's, with the linked Jobs' ids, their agents'
 * names and how they ended, of those its Job may still read (`readableRun`, read at use as `jobs_wait` read it). Nothing of what
 * those Jobs did.
 */
export async function waitOverText(
  tx: Tx,
  wait: Condition & { id: string; metBy?: string | null; found?: Found },
  state: "met" | "timedOut" | "unmet",
  runId: string,
  head = WAIT_HEAD,
): Promise<string> {
  if (wait.kind === "event" || wait.kind === "row") return sourceOverText(tx, wait, state, head, runId);
  if (wait.kind === "pull_request") return pullOverText(wait, state);
  const jobs = wait.runIds ?? [];
  const { list, names } = jobs.length ? await linkedLines(tx, jobs, await readerOf(tx, runId), runId) : { list: "", names: "" };
  if (state === "unmet") return `${head} It can't be met. The linked Jobs now: ${list}. Decide what to do next.${names}`;
  if (wait.kind === "time" && state === "met") return `${head} The time you waited for has come (${wait.dueAt.toISOString()}). Go on with your work.`;
  if (state === "timedOut")
    return `${head} Its deadline passed (${wait.dueAt.toISOString()}) before what you waited for happened.${list ? ` The linked Jobs now: ${list}.` : ""} Decide what to do next.${names}`;
  return `${head} What you waited for happened: ${wait.match === "any" ? "one of the linked Jobs ended" : "the linked Jobs ended"}. The linked Jobs now: ${list}. Go on with your work.${names}`;
}

/** What the agent is told when a person ended its wait: with Go on now, or with a message in its chat. */
export function waitEndedText(wait: { id: string; kind: WaitKind }, why: "goOn" | "message"): string {
  const head = wait.kind === "pull_request" ? PULL_HEAD : WAIT_HEAD;
  if (wait.kind === "event" || wait.kind === "row") return sourceEndedText({ id: wait.id, kind: wait.kind }, why, head);
  return why === "goOn"
    ? `${head} A person had you go on now, before what you waited for happened. Decide what to do next.`
    : `${head} Your person sent a message, which ended the wait before what you waited for happened. Read it and decide what to do next.`;
}

/**
 * The linked Jobs' ids and outcomes, Dispand's words; their agents' names, which a person who may rename an agent writes, go
 * apart in a data block (`dataBlock`), as an unasked Question's words do.
 */
async function linkedLines(tx: Tx, runIds: string[], reader: JobIdentity | null, runId: string): Promise<{ list: string; names: string }> {
  const readable = await readableOf(tx, runIds, reader);
  const named = await tx
    .select({ id: runs.id, name: jobAgentNameSql(), conversationId: runs.conversationId })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(inArray(runs.id, [...readable]));
  const shown: string[] = [];
  const lines: string[] = [];
  const listed = new Set<string>();
  let hidden = 0;
  for (const { id, outcome } of await outcomes(tx, runIds)) {
    // Deleted, or no longer this Job's to read (a Job that used a table only managers open): counted alike, without its id, which
    // a shared chat's members would read too.
    if (!readable.has(id) || outcome === "ended") {
      hidden++;
      continue;
    }
    const name = named.find((n) => n.id === id)?.name;
    if (name) shown.push(`Job ${id}: ${name}`);
    lines.push(`Job ${id}: ${OUTCOME_WORDS[outcome]}`);
    listed.add(id);
  }
  if (hidden) lines.push(`${hidden} ${hidden === 1 ? "Job" : "Jobs"} not shown (deleted, or you may no longer read it)`);
  // A linked Job in another of its person's private conversations is a read of it, kept with the text that names it.
  await recordReads(
    tx,
    runId,
    named.filter((n) => listed.has(n.id)).map((n) => n.conversationId),
  );
  const list = lines.join("; ");
  if (!shown.length) return { list, names: "" };
  const tag = dataTag();
  return { list, names: `\nTheir agents' names:\n${dataBlock(tag, shown.join("\n"))}\n\n${dataRule(tag)}` };
}

/** The event message that tells the agent its wait settled: owed to its session, carried by its resume. */
export async function writeWaitOver(tx: Tx, step: { id: string; runId: string }, text: string, out: Out[]): Promise<void> {
  const [row] = await tx
    .insert(messages)
    .values({
      id: newId("msg"),
      ownerId: null,
      runId: step.runId,
      stepRunId: step.id,
      role: "user",
      text,
      result: { kind: "event", event: "wait-over" },
    })
    .returning();
  out.push({ type: "message", message: messageView(row!) });
}

/**
 * Whether the step's resume now is a wake from a wait: its latest wait settled met or timed out, and its agent wrote nothing
 * since. A transcript gone then starts a fresh session told the conversation, rather than failing the step.
 */
export async function wokenFromWait(db: Db | Tx, stepId: string): Promise<boolean> {
  const [last] = await db.select().from(waits).where(eq(waits.stepRunId, stepId)).orderBy(desc(waits.createdAt)).limit(1);
  // `ended` too: a person ended it (Go on now, a message); a Job stopped resumes nothing.
  if (!last || (last.state !== "met" && last.state !== "timedOut" && last.state !== "unmet" && last.state !== "ended") || !last.settledAt) return false;
  const [said] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.stepRunId, stepId), eq(messages.role, "assistant"), gt(messages.createdAt, last.settledAt)))
    .limit(1);
  return !said;
}

/** The turn that made a wait was cut there (`Engine.waitFor`): the outputs or result it hands back after complete nothing. */
export async function cutByWait(tx: Tx, step: Pick<StepRow, "id" | "sessionId" | "startDeliveredAt">, event: { type: string }): Promise<boolean> {
  if (event.type !== "result" && event.type !== "outputs-accepted") return false;
  // While it waits; once settled, while the session the wait cut still runs: its resume keeps the session's id, with a start
  // delivered after the wait was made.
  const cut = step.sessionId && step.startDeliveredAt ? and(eq(waits.sessionId, step.sessionId), gt(waits.createdAt, step.startDeliveredAt)) : undefined;
  const [found] = await tx
    .select({ id: waits.id })
    .from(waits)
    .where(and(eq(waits.stepRunId, step.id), or(eq(waits.state, "waiting"), cut)))
    .limit(1);
  return !!found;
}
