import { and, type Column, eq, exists, inArray, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, type TriggerAccess, triggers } from "../db/schema.ts";
import { type Message, say } from "../messages/index.ts";
import { privatePerson } from "../workspace/access.ts";
import { hasRole } from "../workspace/authorize.ts";

// Who an agent or a trigger is open to: the one check every procedure, list and tool that tells of one goes through.

/** Who asks: a person, or their Job, with who approved the item it applies, if any. */
export type TriggerReader = { db: Db | Tx; ownerId: string | Column; job?: { runId: string } | undefined; approvedBy?: string | undefined };

/** A member procedure's caller, as who asks. */
export const triggerReader = (c: { db: Db | Tx; actorId: string; job?: { runId: string } | undefined; approvedBy?: string }): TriggerReader => ({
  db: c.db,
  ownerId: c.actorId,
  job: c.job,
  approvedBy: c.approvedBy,
});

/** A Job, as who asks. */
export const jobReader = (db: Db, job: { runId: string; ownerId: string }): TriggerReader => ({ db, ownerId: job.ownerId, job });

/** The Job a run is, as who asks. */
export const runReader = (db: Db | Tx, run: { id: string; ownerId: string | null }): TriggerReader => ({
  db,
  ownerId: run.ownerId ?? "",
  job: { runId: run.id },
});

/**
 * Whether `reader` may see, read, change and use the row of an agent or a trigger, as a condition on it: a `workspace` one, whoever may open
 * the workspace; a `private` one, its owner alone. A Job reads its person's private ones only as their own conversation
 * they haven't shared (`privatePerson`): everyone reads what another says. An item it applies there counts as whoever approved it. Any
 * other value is open to nobody.
 */
function open(of: typeof agents | typeof triggers, { db, ownerId, job, approvedBy }: TriggerReader): SQL {
  const theirs = job ? sql`${of.ownerId} = (${privatePerson(db, job.runId)})` : sql`${of.ownerId} = ${ownerId}`;
  return or(eq(of.access, "workspace"), and(eq(of.access, "private"), theirs, job && approvedBy !== undefined ? eq(of.ownerId, approvedBy) : undefined))!;
}

/** Whether `reader` may see, read, change, consult and run an agent, as a condition on its row (`open`). */
export const openAgent = (reader: TriggerReader): SQL => open(agents, reader);

/** Whether `reader` may see, read, change and start a trigger, as a condition on its row (`open`): its agent open to them too. */
export const openTrigger = (reader: TriggerReader): SQL => and(open(triggers, reader), onAgent(reader.db, openAgent(reader)))!;

/** Of the row of a trigger, whether its agent meets `condition`. */
const onAgent = (db: Db | Tx, condition: SQL | undefined) =>
  exists(
    db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, triggers.agentId), condition)),
  );

/**
 * Whether a trigger stands, as a condition on its row, whoever asks: a private one, while its owner may open its workspace, and its agent.
 * Once they left, or someone else made that agent private, it fires nothing, and stays until they are back or it is deleted.
 */
export const standing = (db: Db | Tx): SQL =>
  or(
    eq(triggers.access, "workspace"),
    and(
      hasRole(db, triggers.ownerId, sql`(select ${agents.workspaceId} from ${agents} where ${agents.id} = ${triggers.agentId})`),
      onAgent(db, openAgent({ db, ownerId: triggers.ownerId })),
    ),
  )!;

/** `standing`, of one trigger. */
export async function stands(db: Db | Tx, trigger: { id: string; access: TriggerAccess }): Promise<boolean> {
  if (trigger.access === "workspace") return true;
  const [row] = await db
    .select({ id: triggers.id })
    .from(triggers)
    .where(and(eq(triggers.id, trigger.id), standing(db)));
  return !!row;
}

/** What a private trigger is called to everyone else, and in every record that outlives a reader's check: its name may say what it is about. */
export const PRIVATE_NAME = "Private trigger";

/** A trigger's name for a record others read (the Audit, its Jobs' spending, a plugin's removal). */
export const recordedName = (trigger: { name: string; access: string }) => (trigger.access === "workspace" ? trigger.name : PRIVATE_NAME);
/** What a record that names no trigger keeps of a private one, so that it stays its owner's if the trigger is deleted (`openTriggers`, `audit/list.ts`). */
export const recordedPrivate = (trigger: { access: string }) => (trigger.access === "workspace" ? {} : { triggerName: PRIVATE_NAME });
/** `recordedName`, in a query. */
export const recordedNameSql = sql<string>`case when ${triggers.access} = 'workspace' then ${triggers.name} else ${PRIVATE_NAME} end`;

/** A trigger's name as `reader` is told it. */
export const nameFor = (reader: TriggerReader) => sql<string>`case when ${openTrigger(reader)} then ${triggers.name} else ${PRIVATE_NAME} end`;

/** The workspace's triggers `reader` may not open: any the check doesn't hold for, one whose owner is unknown included. */
export async function closedTriggers(reader: TriggerReader, workspaceId: string): Promise<Set<string>> {
  const { db } = reader;
  const rows = await db
    .select({ id: triggers.id })
    .from(triggers)
    .where(
      and(
        inArray(triggers.agentId, db.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId))),
        sql`(${openTrigger(reader)}) is not true`,
      ),
    );
  return new Set(rows.map((r) => r.id));
}

/** What a private agent is called to everyone else, and in every record that outlives a reader's check. */
export const PRIVATE_AGENT = "Private agent";

/** An agent's name for a record others read (the Audit, what its calls cost, its deleted Jobs). */
export const recordedAgentName = (agent: { name: string; access: string }) => (agent.access === "workspace" ? agent.name : PRIVATE_AGENT);
/** `recordedAgentName`, in a query; null where there is no agent. `PRIVATE_AGENT` in its text: as a parameter, a list couldn't be ordered by it. */
export const recordedAgentNameSql = sql<string>`case when ${agents.access} <> 'workspace' then 'Private agent' else ${agents.name} end`;

/** An agent's name as `reader` is told it; null where there is no agent. */
export const agentNameFor = (reader: TriggerReader) =>
  sql<string>`case when ${agents.id} is not null and (${openAgent(reader)}) is not true then ${PRIVATE_AGENT} else ${agents.name} end`;

/** The workspace's agents that aren't open to everyone, each with its owner and whether `reader` may open it. */
export const privateAgents = ({ db, ...reader }: TriggerReader, workspaceId: string) =>
  db
    .select({ id: agents.id, name: agents.name, ownerId: agents.ownerId, open: sql<boolean>`(${openAgent({ db, ...reader })}) is true` })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), ne(agents.access, "workspace")))
    .orderBy(agents.createdAt, agents.id);

/** Whether the agent is private now, whoever asks. */
export const isPrivate = async (db: Db | Tx, agentId: string): Promise<boolean> =>
  (
    await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, agentId), ne(agents.access, "workspace")))
  ).length > 0;

/**
 * Whether a run may use an agent now, as a condition on the agent's row: the workspace's, any run; a private one, its owner's run alone, in a
 * conversation of theirs they haven't shared (their private trigger's Job is one), or consulted from it. Every use a run makes of its agent
 * asks this as it is made, whatever the agent was as the run began (`agents/uses.test.ts` lists them).
 */
export function openToRun(db: Db | Tx, runId: string): SQL {
  const [run, conversation] = [alias(runs, "using_run"), alias(runs, "using_conversation")];
  const itsOwners = db
    .select({ id: run.id })
    .from(run)
    .innerJoin(conversation, eq(conversation.id, run.conversationId))
    .where(and(eq(run.id, runId), eq(run.ownerId, agents.ownerId), eq(conversation.ownerId, agents.ownerId), isNull(conversation.sharedAt)));
  return or(eq(agents.access, "workspace"), and(eq(agents.access, "private"), exists(itsOwners)))!;
}

/**
 * Why the run may not use the agent now (`openToRun`), for its person or its session; null when it may, or when the agent is gone. `lock`: the
 * agent's row held first, for a write that follows: before the run's (`lockAgents`' order). The agent goes by the name the run began with.
 */
export async function closedToRun(db: Db | Tx, runId: string, agentId: string, lock?: "share" | "update"): Promise<Message | null> {
  if (lock) await db.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for(lock);
  const [closed] = await db
    .select({ ownerId: agents.ownerId })
    .from(agents)
    .where(and(eq(agents.id, agentId), sql`(${openToRun(db, runId)}) is not true`));
  if (!closed) return null;
  const [run] = await db
    .select({ name: sql<string | null>`${runs.snapshot} ->> 'name'`, ownerId: runs.ownerId, sharedAt: runs.sharedAt })
    .from(runs)
    .where(eq(runs.id, runId));
  if (run?.sharedAt && run.ownerId === closed.ownerId) return say("engine.agentPrivateShared");
  return say("engine.agentPrivate", { agent: run?.name ?? PRIVATE_AGENT });
}
