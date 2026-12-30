import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { conversationReads, runLimits, runs } from "../db/schema.ts";
import { CLOUD_SOURCE } from "../engine/harness.ts";
import { meter } from "../telemetry/index.ts";

// What a private conversation read of its person's other private conversations with the same agent, and of their private
// memory with it, kept at the read: its answers may quote them, so its person is told before they share it. Each is
// recorded once: a conversation by its id alone, the memory and the private triggers each as one thing, a private account by its server's name. So is each runner the conversation left, which keeps a copy of it.

const reads = meter("workspace").counter("dispand.conversation.reads", {
  description: "What a private conversation read for the first time of its person's other private things with its agent, by kind",
});

/** The sources that are no conversation's id: the person's private memory with the agent, their private triggers and agents, and a conversation that began before its reads were kept (migration 0179). */
export const MEMORY = "memory";
/** The person's private triggers, as one thing: which ones is never kept. */
export const TRIGGERS = "triggers";
/** The person's private agents, as one thing, as their triggers. */
export const AGENTS = "agents";
const BEFORE = "before";
/** Before the id of a runner it ran on (`workflows/conversation-runners.ts`). */
export const RAN_ON = "ran-on:";
/** Before the name of a server its person's private account was used on (`recordAccount`). */
const ACCOUNT = "account:";

/**
 * `read`'s value; for a Job, with the conversations (`from`, null for a run in none, `MEMORY`, `TRIGGERS` or `AGENTS`) whose content it holds
 * recorded in the same transaction: what can't be recorded isn't given. `read` makes every query on the `db` it gets.
 */
export async function recordingReads<T>(
  { db, job }: { db: Db; job?: { runId: string } | undefined },
  read: (db: Db | Tx) => Promise<{ value: T; from: (string | null)[] }>,
): Promise<T> {
  if (!job) return (await read(db)).value;
  return db.transaction(async (tx) => {
    const { value, from } = await read(tx);
    await recordReads(tx, job.runId, from);
    return value;
  });
}

/**
 * Only a conversation's own Job reads another private one (`readableRun`), so a consulted Job and one in no conversation
 * record nothing. A shared conversation reads only what others may too, left out here by what it read: its own sharing isn't
 * asked, as it could land between the read and this.
 */
export async function recordReads(tx: Tx, jobId: string, from: (string | null)[]): Promise<void> {
  const others = [...new Set(from)].filter((id) => id !== null && id !== jobId) as string[];
  if (!others.length) return;
  const rows = await tx
    .select({ id: runs.id, conversationId: runs.conversationId, sharedAt: runs.sharedAt })
    .from(runs)
    .where(inArray(runs.id, [jobId, ...others]));
  if (rows.find((r) => r.id === jobId)?.conversationId !== jobId) return;
  // A Job read by a tool brings the limits of its conversation, and that it read its person's private agents or triggers: what it
  // quotes holds this one back from sharing as it holds that one (`closedLimit`). Under its row locked for share, as sharing locks it
  // for update (`workflows/sharing.ts`): a share waits for this and is then refused.
  const [reader] = await tx.select({ sharedAt: runs.sharedAt }).from(runs).where(eq(runs.id, jobId)).for("share");
  const read = sql`(select jsonb_array_elements_text(${JSON.stringify(others.filter((id) => id !== MEMORY && id !== TRIGGERS && id !== AGENTS))}::jsonb))`;
  // Its limits hold whoever reads it, shared or not (`readableRun`); the marks only its sharing, so a share that came first fails the read.
  // In one order, as below, so that two reads at once never wait for each other.
  await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id)
    select ${jobId}::text, item_type, item_id from ${runLimits} where run_id in ${read}
    order by item_type, item_id on conflict do nothing`);
  const marked = await tx.execute(sql`insert into ${conversationReads} (conversation_id, source)
    select ${jobId}::text, source from ${conversationReads} where conversation_id in ${read} and source in (${AGENTS}, ${TRIGGERS})
    order by source on conflict do nothing returning 1`);
  const carried = (marked as unknown as { rows: unknown[] }).rows.length > 0;
  // A mark brought or written while a share came first: the read fails, and gives nothing.
  const refuse = (marks: boolean) => {
    if (reader?.sharedAt && marks) throw new Error("The conversation was shared while it read what holds it back from sharing.");
  };
  refuse(carried);
  // One erased since the read has no row, and still counts.
  const shared = new Set(rows.flatMap((r) => (r.sharedAt ? [r.id] : [])));
  // In one order, so that two calls at once never wait for each other.
  const sources = others.filter((id) => !shared.has(id)).sort((a, b) => (a < b ? -1 : 1));
  if (!sources.length) return;
  const added = await tx
    .insert(conversationReads)
    .values(sources.map((source) => ({ conversationId: jobId, source })))
    .onConflictDoNothing()
    .returning({ source: conversationReads.source });
  refuse(added.some((a) => a.source === TRIGGERS || a.source === AGENTS));
  const conversations = added.filter((a) => a.source !== MEMORY && a.source !== TRIGGERS && a.source !== AGENTS).length;
  if (conversations) reads.add(conversations, { "dispand.read.kind": "conversation" });
  for (const [source, kind] of [
    [MEMORY, "memory"],
    [TRIGGERS, "trigger"],
    [AGENTS, "agent"],
  ] as const)
    if (added.some((a) => a.source === source)) reads.add(1, { "dispand.read.kind": kind });
}

/**
 * Keeps that a Job's call used its person's private account on `server`, by the name it goes by, on the conversation the Job is in, one it
 * was consulted from included. Nothing for a Job in none. By its name, so it is still told once the tool is gone.
 */
export async function recordAccount(db: Db, runId: string, server: string): Promise<void> {
  const [run] = await db.select({ conversationId: runs.conversationId }).from(runs).where(eq(runs.id, runId));
  if (!run?.conversationId) return;
  const added = await db
    .insert(conversationReads)
    .values({ conversationId: run.conversationId, source: `${ACCOUNT}${server}` })
    .onConflictDoNothing()
    .returning({ source: conversationReads.source });
  if (added.length) reads.add(1, { "dispand.read.kind": "account" });
}

/**
 * What the conversation read, for its person alone: how many of their other conversations, whether their private memory, triggers or agents, on which servers
 * their private account was used, and whether it began before this was kept.
 */
export async function privateReadsOf(
  db: Db,
  conversationId: string,
): Promise<{ conversations: number; memory: boolean; triggers: boolean; agents: boolean; before: boolean; accounts: string[] }> {
  const rows = await db.select({ source: conversationReads.source }).from(conversationReads).where(eq(conversationReads.conversationId, conversationId));
  const sources = rows.map((r) => r.source);
  return {
    conversations: sources.filter((s) => s !== MEMORY && s !== TRIGGERS && s !== AGENTS && s !== BEFORE && !s.startsWith(RAN_ON) && !s.startsWith(ACCOUNT))
      .length,
    memory: sources.includes(MEMORY),
    triggers: sources.includes(TRIGGERS),
    agents: sources.includes(AGENTS),
    before: sources.includes(BEFORE),
    accounts: sources
      .filter((s) => s.startsWith(ACCOUNT))
      .map((s) => s.slice(ACCOUNT.length))
      .sort(),
  };
}

/**
 * Keeps the runner a chat's step leaves, in the transaction that replaces its session: the step tells the last one alone. Nothing for
 * a run that is no conversation, or on a cloud model.
 */
export async function recordRunner(tx: Tx, { runId, runnerId }: { runId: string; runnerId: string | null }): Promise<void> {
  if (!runnerId || runnerId === CLOUD_SOURCE) return;
  const [conversation] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.conversationId, runs.id)));
  if (!conversation) return;
  await tx
    .insert(conversationReads)
    .values({ conversationId: runId, source: `${RAN_ON}${runnerId}` })
    .onConflictDoNothing();
}
