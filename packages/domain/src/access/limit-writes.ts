import { and, type Column, eq, inArray, isNotNull, isNull, not, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import { agents, conversationReads, runLimits, runs, triggers } from "../db/schema.ts";
import { openAgent, openTrigger } from "../triggers/access.ts";
import { AGENTS, TRIGGERS } from "../workspace/private-reads.ts";
import type { Caller } from "./check.ts";
import { type CheckedKind, everyone, KINDS, restricted } from "./kinds.ts";

// What a run keeps as its limits (`run_limits`, read by `limits.ts`): each restricted agent and trigger it used.

const CHECKED = Object.keys(KINDS) as CheckedKind[];

/** Whether `caller` may open an item of `kind`, as a condition on its row: a trigger, its agent too. */
const openTo = (kind: CheckedKind, caller: Caller): SQL => (kind === "agent" ? openAgent(caller) : openTrigger(caller));

type JobRef = { runId: string; ownerId: string; workspaceId: string };

/** The conversation `runId` is in: its row, by the Job's. */
const conversationOf = (db: Db | Tx, runId: string) => {
  const own = alias(runs, "using_run");
  return inArray(runs.id, db.select({ id: own.conversationId }).from(own).where(eq(own.id, runId)));
};

/**
 * After a call that worked, before its answer reaches the agent: each restricted agent and trigger of the workspace the
 * strings of its `input` or its `answer` name, kept as a limit of its run and of its conversation, in one transaction,
 * so that whoever reads them needs access to each (`limits.ts`): whoever may open it, as an approved item makes one of
 * its approver's, and whatever the Job may open now, as a share during the call closes what it read before.
 * The conversation is locked for share first, as sharing locks it for update (`workflows/sharing.ts`): a share waits for
 * this and is then refused, or ended first and the run is then closed to those of its readers who may not open them.
 */
export async function limitUsed(db: Db, job: JobRef, used: { input: string[]; answer: string[] }): Promise<void> {
  // One parameter each, however many strings an answer holds.
  const strings = (ids: string[]) => sql`(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
  const given = strings([...new Set([...used.input, ...used.answer])]);
  await db.transaction(async (tx) => {
    const [conversation] = await tx.select({ id: runs.id }).from(runs).where(conversationOf(tx, job.runId)).for("share");
    // The run, and its conversation's first, whose limits each of its runs takes too (`limits.ts`).
    const holders = strings([...new Set([job.runId, ...(conversation ? [conversation.id] : [])])]);
    for (const kind of CHECKED) {
      const { table, workspaceId } = KINDS[kind];
      await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id)
        select holder, ${kind}::text, ${table.id} from ${table} cross join ${holders} as held(holder)
        where ${and(sql`${workspaceId} = ${job.workspaceId}`, restricted(kind), sql`${table.id} in ${given}`)}
        on conflict do nothing`);
    }
  });
}

/** An item's name for whoever may open it: the agent's or the trigger's. */
const NAMES = { agent: agents.name, trigger: triggers.name } satisfies Record<CheckedKind, Column>;

/**
 * What holds back sharing a conversation with everyone who can open the workspace: the first limit of its runs not
 * everyone may open, a restricted item or one since deleted, with its `name` only when `ownerId` may open it; or that it
 * read its person's private agents or triggers (`conversation_reads`), which names none.
 * Read under the conversation's lock (`workflows/sharing.ts`), which a Job's use takes too (`limitUsed`).
 */
export async function closedLimit(db: Db | Tx, conversationId: string, ownerId: string): Promise<{ name?: string } | undefined> {
  const inIt = db.select({ id: runs.id }).from(runs).where(eq(runs.conversationId, conversationId));
  const caller: Caller = { db, ownerId };
  for (const kind of CHECKED) {
    const { table } = KINDS[kind];
    const [found] = await db
      .select({ name: NAMES[kind], open: sql<boolean>`coalesce(${openTo(kind, caller)}, false)` })
      .from(runLimits)
      .leftJoin(table, eq(table.id, runLimits.itemId))
      .where(and(eq(runLimits.itemType, kind), inArray(runLimits.runId, inIt), or(isNull(table.id), not(everyone(kind)))))
      .limit(1);
    if (found) return found.open && typeof found.name === "string" ? { name: found.name } : {};
  }
  // Which ones isn't kept, and one read before limits were has none: any of them holds the conversation back.
  const [read] = await db
    .select({ source: conversationReads.source })
    .from(conversationReads)
    .where(and(eq(conversationReads.conversationId, conversationId), inArray(conversationReads.source, [AGENTS, TRIGGERS])))
    .limit(1);
  return read ? {} : undefined;
}

/**
 * A new Job's own agent and trigger, kept as limits of its run when not everyone may open them, in one statement. Its start
 * was already checked: whoever reads the run then needs access to each, as to anything else it used.
 */
export async function limitStart(tx: Tx, runId: string, agentId: string, triggerId: string | null): Promise<void> {
  const of = (kind: CheckedKind, id: string) => {
    const { table } = KINDS[kind];
    return sql`select ${runId}::text, ${kind}::text, ${table.id} from ${table} where ${and(eq(table.id, id), restricted(kind))}`;
  };
  const trigger = triggerId ? sql` union all ${of("trigger", triggerId)}` : sql``;
  await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id) ${of("agent", agentId)}${trigger} on conflict do nothing`);
}

/** Before agents or triggers are deleted: each restricted one kept as a limit of every Job of theirs, in one statement. */
export async function limitJobsOf(tx: Tx, gone: Partial<Record<CheckedKind, string[]>>): Promise<void> {
  const parts = CHECKED.filter((kind) => gone[kind]?.length).map((kind) => {
    const { table } = KINDS[kind];
    const of = kind === "agent" ? runs.agentId : runs.triggerId;
    return sql`select ${runs.id}, ${kind}::text, ${table.id} from ${runs} join ${table} on ${table.id} = ${of} where ${and(inArray(table.id, gone[kind]!), restricted(kind), isNotNull(of))}`;
  });
  if (!parts.length) return;
  await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id) ${sql.join(parts, sql` union all `)} on conflict do nothing`);
}
