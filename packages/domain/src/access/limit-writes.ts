import { and, type Column, eq, inArray, isNotNull, isNull, not, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import { agents, agentSkills, conversationReads, pages, runLimits, runs, skillPackages, tools, triggers, workflows } from "../db/schema.ts";
import { catalogEntry } from "../tools/catalog.ts";
import { openAgent, openTrigger } from "../triggers/access.ts";
import { AGENTS, TRIGGERS } from "../workspace/private-reads.ts";
import { accessible, type Caller } from "./check.ts";
import { everyone, KINDS, LIMITED, type LimitedKind, ownersAloneAt, restricted, restrictedAt } from "./kinds.ts";

// What a run keeps as its limits (`run_limits`, read by `limits.ts`): each restricted agent, trigger, page, tool account and skill it used, and its workflow.

const CHECKED = LIMITED;

/** Whether `caller` may open an item of `kind`, as a condition on its row: a trigger, its agent too. */
const OPEN_TO: Record<LimitedKind, (caller: Caller) => SQL> = {
  agent: openAgent,
  trigger: openTrigger,
  page: (caller) => accessible("page", caller, "view"),
  account: (caller) => accessible("account", caller, "view"),
  workflow: (caller) => accessible("workflow", caller, "view"),
  skill: (caller) => accessible("skill", caller, "view"),
};

type JobRef = { runId: string; ownerId: string; workspaceId: string };

/** The conversation `runId` is in: its row, by the Job's. */
const conversationOf = (db: Db | Tx, runId: string) => {
  const own = alias(runs, "using_run");
  return inArray(runs.id, db.select({ id: own.conversationId }).from(own).where(eq(own.id, runId)));
};

/**
 * After a call that worked, before its answer reaches the agent: each agent, trigger and page of the workspace not open to it the
 * strings of its `input` or its `answer` name, kept as a limit of its run and of its conversation, in one transaction,
 * so that whoever reads them needs access to each (`limits.ts`): whoever may open it, as an approved item makes one of
 * its approver's, and whatever the Job may open now, as a share during the call closes what it read before. A Custom one is
 * kept even while its list names everyone: that limit holds nobody back then, and closes the run to whom a narrower list leaves out.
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
    // A run it names, read or listed, gives what it used too: its transcript may be in the answer.
    const named = sql`(select ${runs.id} from ${runs} where ${runs.id} in ${given} and ${runs.workspaceId} = ${job.workspaceId})`;
    await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id)
      select holder, l.item_type, l.item_id from ${runLimits} l cross join ${holders} as held(holder)
      where l.run_id in ${withConversation(named)}
      on conflict do nothing`);
    // An account's id names nothing of it: its name does, below.
    for (const kind of CHECKED.filter((kind) => kind !== "account")) {
      const { table, workspaceId } = KINDS[kind];
      await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id)
        select holder, ${kind}::text, ${table.id} from ${table} cross join ${holders} as held(holder)
        where ${and(sql`${workspaceId} = ${job.workspaceId}`, restrictedAt(table.access), sql`${table.id} in ${given}`)}
        on conflict do nothing`);
    }
    // A restricted account the Job's person may use whose name the answer shows, whichever read shows it; its id alone, or a
    // hidden name, gives nothing, and one they can't use was never shown to the Job. A name its connector's catalog entry
    // gives ("Gmail") counts with its id alongside only: the catalog shows it to all.
    const answer = new Set(used.answer);
    const shown = await tx
      .select({ id: tools.id, name: tools.name, catalogId: tools.catalogId })
      .from(tools)
      .where(
        and(
          eq(tools.workspaceId, job.workspaceId),
          restricted("account"),
          accessible("account", { db: tx, ownerId: job.ownerId, job: { runId: job.runId } }, "view"),
          sql`${tools.name} in ${strings([...answer])}`,
        ),
      );
    const told = shown.filter((t) => t.name !== catalogEntry(t.catalogId)?.name || answer.has(t.id)).map((t) => t.id);
    if (told.length)
      await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id)
        select holder, 'account', ${tools.id} from ${tools} cross join ${holders} as held(holder)
        where ${inArray(tools.id, told)}
        on conflict do nothing`);
  });
}

/** An item's name for whoever may open it: the agent's, the trigger's, the page's title, the account's, the workflow's or the skill's. */
const NAMES = {
  agent: agents.name,
  trigger: triggers.name,
  page: pages.title,
  account: tools.name,
  workflow: workflows.name,
  skill: skillPackages.name,
} satisfies Record<LimitedKind, Column>;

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
      .select({ name: NAMES[kind], open: sql<boolean>`coalesce(${OPEN_TO[kind](caller)}, false)` })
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
 * A new Job's own agent and trigger, kept as limits of its run unless open to the workspace, in one statement, and its skills (`limitSkills`). Its start
 * was already checked: whoever reads the run then needs access to each, as to anything else it used. A Custom one is kept
 * even while its list names everyone: that limit holds nobody back then, and closes the Job to whom a narrower list leaves out.
 */
export async function limitStart(
  tx: Tx,
  runId: string,
  agentId: string,
  triggerId: string | null,
  { toolId = null, skills = [] }: { toolId?: string | null; skills?: { packageId: string }[] } = {},
): Promise<void> {
  const of = (kind: LimitedKind, id: string) => {
    const { table } = KINDS[kind];
    return sql`select ${runId}::text, ${kind}::text, ${table.id} from ${table} where ${and(eq(table.id, id), restrictedAt(table.access))}`;
  };
  const trigger = triggerId ? sql` union all ${of("trigger", triggerId)}` : sql``;
  // A poll's Job: the account its items were read with.
  const account = toolId ? sql` union all ${of("account", toolId)}` : sql``;
  await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id) ${of("agent", agentId)}${trigger}${account} on conflict do nothing`);
  await limitSkills(tx, runId, skills);
}

/**
 * Before a call with a tool's shared account not everyone may use, or before a read shows its details by its id alone (an
 * Audit row's name from before a rename, what a Job did): kept as a limit of its run and of its conversation, in one
 * transaction, as `limitUsed` (which keeps one an answer names), so that whoever reads what it gave needs access to it.
 * One open to everyone, or a person's own sign-in (always Workspace), keeps none.
 */
export async function limitAccount(db: Db, runId: string, toolIds: string[]): Promise<void> {
  if (!toolIds.length) return;
  await db.transaction(async (tx) => {
    const [conversation] = await tx.select({ id: runs.id }).from(runs).where(conversationOf(tx, runId)).for("share");
    const holders = sql`(select ${runs.id} from ${runs} where ${runs.id} in (${runId}, ${conversation?.id ?? runId}))`;
    await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id)
      select holder.id, 'account', ${tools.id} from ${tools} cross join ${holders} as holder(id)
      where ${and(inArray(tools.id, toolIds), restricted("account"))}
      on conflict do nothing`);
  });
}

/**
 * A new run of a workflow: when it is Private or Custom, the workflow kept as a limit of the run, a Custom one even while its list
 * names everyone, as `limitStart` keeps an agent; and of a Private one, each agent its steps name that not everyone may open (its
 * owner's own, `privateTo`), and, of either, each such skill they carry that its person may open, so only who may open them reads the run, whatever the workflow becomes. Its steps run such an agent
 * only as one of these limits (`session-harness.ts`). Of any workflow, a Custom agent everyone may run now: the run closes to whom a
 * narrower list leaves out later, and lets no step run what it couldn't.
 */
export async function limitWorkflowRun(tx: Tx, runId: string, workflowId: string, agentIds: string[]): Promise<void> {
  const { table } = KINDS.workflow;
  const [workflow] = await tx
    .select({ closed: sql<boolean>`${restrictedAt(table.access)}`, own: sql<boolean>`${ownersAloneAt(table.access)}` })
    .from(table)
    .where(eq(table.id, workflowId));
  if (!workflow) return;
  const agentTable = KINDS.agent.table;
  // Of any but a Private one, only one everyone may run: a limit lets its owner's own run too (`workflowAgent`).
  const held = and(restrictedAt(agentTable.access), workflow.own ? undefined : everyone("agent"));
  // And, of a closed one, the skills not everyone may open that those agents carry, of those its person may open: their sessions get
  // only skills the run holds (`unheldSkills`), and never one closed to its person (`closedSkills`), which then limits nothing.
  const [run] = await tx.select({ ownerId: runs.ownerId }).from(runs).where(eq(runs.id, runId));
  const theirs = accessible("skill", { db: tx, ownerId: run?.ownerId ?? "" }, "view");
  const parts = [
    ...(workflow.closed ? [sql`select ${runId}::text, 'workflow', ${workflowId}::text`] : []),
    ...(agentIds.length ? [sql`select ${runId}::text, 'agent', ${agentTable.id} from ${agentTable} where ${and(inArray(agentTable.id, agentIds), held)}`] : []),
    ...(workflow.closed && agentIds.length
      ? [
          sql`select ${runId}::text, 'skill', ${skillPackages.id} from ${skillPackages} join ${agentSkills} on ${agentSkills.packageId} = ${skillPackages.id}
        where ${and(inArray(agentSkills.agentId, agentIds), restricted("skill"), sql`(${theirs}) is true`)}`,
        ]
      : []),
  ];
  if (parts.length) await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id) ${sql.join(parts, sql` union all `)} on conflict do nothing`);
  // A Private workflow's alone: a Custom one keeps limits too, which never let a step run a private agent.
  if (workflow.own) await tx.update(runs).set({ privateStart: true }).where(eq(runs.id, runId));
}

/**
 * The skills a run is given (its snapshot's, or one its person invoked), kept as limits of the run and of its conversation
 * when not everyone may open them, in one statement, in the transaction that gives them: whoever reads the run then needs
 * access to each, and its conversation is shared only with people who may open them all (`closedLimit`).
 */
export async function limitSkills(tx: Db | Tx, runId: string, skills: { packageId: string }[]): Promise<void> {
  if (!skills.length) return;
  const ids = sql`(select jsonb_array_elements_text(${JSON.stringify([...new Set(skills.map((s) => s.packageId))])}::jsonb))`;
  await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id)
    select holder.id, 'skill', ${skillPackages.id} from ${skillPackages} cross join ${withConversation(sql`(select ${runId}::text)`)} as holder(id)
    where ${and(sql`${skillPackages.id} in ${ids}`, restricted("skill"))}
    on conflict do nothing`);
}

/** A run and the first run of its conversation, whose limits every run of the conversation takes too (`limits.ts`). */
const withConversation = (ids: SQL) =>
  sql`(select ${runs.id} from ${runs} where ${runs.id} in ${ids} union select ${runs.conversationId} from ${runs} where ${runs.id} in ${ids} and ${runs.conversationId} is not null)`;

/**
 * What runs `from` used, theirs and their conversation's, kept as limits of the run `runId` and of its conversation, in
 * one statement, in the transaction that gives it what they hold: a Job they started or answered, a rerun, a case, a row
 * they wrote. A source since deleted has none left to give.
 */
export async function inheritLimits(tx: Tx, runId: string, from: string | SQL): Promise<void> {
  const sources = typeof from === "string" ? sql`(select ${from}::text)` : from;
  await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id)
    select holder.id, l.item_type, l.item_id from ${runLimits} l cross join ${withConversation(sql`(select ${runId}::text)`)} as holder(id)
    where l.run_id in ${withConversation(sources)}
    on conflict do nothing`);
}

/** Before agents, triggers or workflows are deleted: each restricted one kept as a limit of every Job of theirs, in one statement. */
export async function limitJobsOf(tx: Tx, gone: { agent?: string[]; trigger?: string[]; workflow?: string[] }): Promise<void> {
  const parts = (["agent", "trigger", "workflow"] as const)
    .filter((kind) => gone[kind]?.length)
    .map((kind) => {
      const { table } = KINDS[kind];
      const of = { agent: runs.agentId, trigger: runs.triggerId, workflow: runs.workflowId }[kind];
      return sql`select ${runs.id}, ${kind}::text, ${table.id} from ${runs} join ${table} on ${table.id} = ${of} where ${and(inArray(table.id, gone[kind]!), restricted(kind), isNotNull(of))}`;
    });
  if (!parts.length) return;
  await tx.execute(sql`insert into ${runLimits} (run_id, item_type, item_id) ${sql.join(parts, sql` union all `)} on conflict do nothing`);
}
