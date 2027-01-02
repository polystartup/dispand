import { and, eq, exists, inArray, isNotNull, not, or, type SQL, sql } from "drizzle-orm";
import { accessible, type Caller } from "../access/check.ts";
import { everyone, openToAll, openToAllAt, ownersAlone, ownersAloneAt, restricted } from "../access/kinds.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, tools, type TriggerAccess, triggers } from "../db/schema.ts";
import { openAccount } from "../tools/access.ts";
import { hasRole } from "../workspace/authorize.ts";

// Who an agent or a trigger is open to: the one check every procedure, list and tool that tells of one goes through.

/** Who asks: a person, or their Job, with who approved the item it applies, if any (`access/check.ts`). */
export type TriggerReader = Caller;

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

/** Whether `reader` may see, read, change, consult and run an agent, as a condition on its row (`accessible`). */
export const openAgent = (reader: TriggerReader): SQL => accessible("agent", reader, "view");

/**
 * Whether a Job may still open its own agent, as its conversation does: a consult from its owner's private conversation runs in
 * that conversation. One made private since the Job began is closed to it from then on.
 */
export async function opensOwnAgent(db: Db | Tx, job: { runId: string; ownerId: string | null }, agentId: string): Promise<boolean> {
  const [run] = await db.select({ conversationId: runs.conversationId }).from(runs).where(eq(runs.id, job.runId));
  const reader = runReader(db, { id: run?.conversationId ?? job.runId, ownerId: job.ownerId });
  return (
    (
      await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, agentId), openAgent(reader)))
    ).length > 0
  );
}

/** Whether `reader` may see, read, change and start a trigger, as a condition on its row (`accessible`): its agent open to them too. */
export const openTrigger = (reader: TriggerReader): SQL => and(accessible("trigger", reader, "view"), onAgent(reader.db, openAgent(reader)))!;

/** Of the row of a trigger, whether its agent meets `condition`. */
const onAgent = (db: Db | Tx, condition: SQL | undefined) =>
  exists(
    db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, triggers.agentId), condition)),
  );

/**
 * Whether a trigger stands, as a condition on its row, whoever asks: a private or Custom one, while its owner may open its workspace.
 * Once they left, it fires nothing, and stays until they are back or it is deleted.
 */
export const standing = (db: Db | Tx): SQL =>
  or(openToAllAt(triggers.access), hasRole(db, triggers.ownerId, sql`(select ${agents.workspaceId} from ${agents} where ${agents.id} = ${triggers.agentId})`))!;

/** `standing`, of one trigger. */
export async function stands(db: Db | Tx, trigger: { id: string; access: TriggerAccess }): Promise<boolean> {
  if (openToAll(trigger)) return true;
  const [row] = await db
    .select({ id: triggers.id })
    .from(triggers)
    .where(and(eq(triggers.id, trigger.id), standing(db)));
  return !!row;
}

/** What a trigger's own person, still in the workspace, may no longer open, so that its work waits: the trigger itself, its agent, or the tool account its poll reads. */
export type AccessHeld = "trigger" | "agent" | "account";

/** Of the row of a poll, whether its owner may no longer use the tool account it reads (`usableFor`, as each page checks it). Never for a tool that is gone. */
const accountClosed = (db: Db | Tx): SQL =>
  and(
    eq(triggers.kind, "poll"),
    exists(
      db
        .select({ id: tools.id })
        .from(tools)
        .where(and(sql`${tools.id} = ${triggers.config}->>'toolId'`, not(openAccount({ db, ownerId: triggers.ownerId })))),
    ),
  )!;

/**
 * Whether a trigger's work waits for its owner to get access back (`Scheduler.room`, schedules as they come due): they are still in
 * its workspace and may no longer open it, its agent (made Private by someone else), or the account its poll reads. Null when they may, and for one whose owner
 * left or that has none: a private one then stays closed and stopped (`stands`), and nothing waits.
 */
export async function accessHeld(db: Db | Tx, trigger: { id: string; ownerId: string | null }): Promise<AccessHeld | null> {
  if (!trigger.ownerId) return null;
  const reader = { db, ownerId: trigger.ownerId };
  const workspace = sql`(select ${agents.workspaceId} from ${agents} where ${agents.id} = ${triggers.agentId})`;
  const [row] = await db
    .select({
      here: sql<boolean>`${hasRole(db, triggers.ownerId, workspace)}`,
      trigger: sql<boolean>`${accessible("trigger", reader, "view")}`,
      agent: sql<boolean>`${onAgent(db, openAgent(reader))}`,
      account: sql<boolean>`${accountClosed(db)}`,
    })
    .from(triggers)
    .where(eq(triggers.id, trigger.id));
  if (!row?.here) return null;
  return !row.trigger ? "trigger" : !row.agent ? "agent" : row.account ? "account" : null;
}

/**
 * Whether a trigger is closed to its owner, whether they are still in the workspace or not: what it reads stops, a poll's
 * included, though only one who is still there is told (`accessHeld`). Never for a trigger with no owner.
 */
export async function closedToOwner(db: Db | Tx, trigger: { id: string; ownerId: string | null }): Promise<boolean> {
  if (!trigger.ownerId) return false;
  const [row] = await db
    .select({ id: triggers.id })
    .from(triggers)
    .where(and(eq(triggers.id, trigger.id), openTrigger({ db, ownerId: trigger.ownerId })));
  return !row;
}

/** `accessHeld`, as a condition on a trigger's row: its owner, still in its workspace, may no longer open it, its agent or its poll's account. */
export const accessLost = (db: Db | Tx): SQL =>
  and(
    isNotNull(triggers.ownerId),
    hasRole(db, triggers.ownerId, sql`(select ${agents.workspaceId} from ${agents} where ${agents.id} = ${triggers.agentId})`),
    or(not(openTrigger({ db, ownerId: triggers.ownerId })), accountClosed(db)),
  )!;

/** What a private trigger is called to everyone else, and in every record that outlives a reader's check: its name may say what it is about. */
export const PRIVATE_NAME = "Private trigger";
/** What a Custom one is called, the same way. */
export const RESTRICTED_NAME = "A restricted trigger";
/** The names records give a trigger others may not open: what reads of a deleted one go by. */
export const CLOSED_NAMES = [PRIVATE_NAME, RESTRICTED_NAME];
export const closedName = (name: string | null | undefined) => CLOSED_NAMES.includes(name ?? "");
/** The name a closed trigger is given, in a query: by its setting. */
const closedNameSql = sql<string>`case when ${ownersAloneAt(triggers.access)} then 'Private trigger' else 'A restricted trigger' end`;

/** A trigger's name for a record others read (the Audit, its Jobs' spending, a plugin's removal). */
export const recordedName = (trigger: { name: string; access: string }) =>
  openToAll(trigger) ? trigger.name : ownersAlone(trigger) ? PRIVATE_NAME : RESTRICTED_NAME;
/** What a record that names no trigger keeps of a closed one, so that it stays its owner's if the trigger is deleted (`openTriggers`, `audit/list.ts`). */
export const recordedPrivate = (trigger: { access: string }) => (openToAll(trigger) ? {} : { triggerName: recordedName({ name: "", ...trigger }) });
/** `recordedName`, in a query. */
export const recordedNameSql = sql<string>`case when ${everyone("trigger")} then ${triggers.name} else ${closedNameSql} end`;

/** A trigger's name as `reader` is told it. */
export const nameFor = (reader: TriggerReader) => sql<string>`case when ${openTrigger(reader)} then ${triggers.name} else ${closedNameSql} end`;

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
/** What a Custom one is called, the same way. */
export const RESTRICTED_AGENT = "A restricted agent";
/** The names records give an agent others may not open: what reads of a deleted one go by. */
export const CLOSED_AGENT_NAMES = [PRIVATE_AGENT, RESTRICTED_AGENT];
export const closedAgentName = (name: string | null | undefined) => CLOSED_AGENT_NAMES.includes(name ?? "");
/** The name a closed agent is given, in a query, by its setting. In its text: as a parameter, a list couldn't be ordered by it. */
export const closedAgentNameSql = sql<string>`case when ${ownersAloneAt(agents.access)} then 'Private agent' else 'A restricted agent' end`;

/** An agent's name for a record others read (the Audit, what its calls cost, its deleted Jobs). */
export const recordedAgentName = (agent: { name: string; access: string }) =>
  openToAll(agent) ? agent.name : ownersAlone(agent) ? PRIVATE_AGENT : RESTRICTED_AGENT;
/** `recordedAgentName`, in a query; null where there is no agent. */
export const recordedAgentNameSql = sql<string>`case when ${restricted("agent")} then ${closedAgentNameSql} else ${agents.name} end`;

/** An agent's name as `reader` is told it; null where there is no agent. */
export const agentNameFor = (reader: TriggerReader) =>
  sql<string>`case when ${agents.id} is not null and (${openAgent(reader)}) is not true then ${closedAgentNameSql} else ${agents.name} end`;

/** The workspace's agents that aren't open to everyone, each with its owner and whether `reader` may open it. */
export const privateAgents = ({ db, ...reader }: TriggerReader, workspaceId: string) =>
  db
    .select({
      id: agents.id,
      name: agents.name,
      ownerId: agents.ownerId,
      createdAt: agents.createdAt,
      open: sql<boolean>`(${openAgent({ db, ...reader })}) is true`,
    })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), restricted("agent")))
    .orderBy(agents.createdAt, agents.id);

/** Whether the agent is private now, whoever asks. */
export const isPrivate = async (db: Db | Tx, agentId: string): Promise<boolean> =>
  (
    await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, agentId), restricted("agent")))
  ).length > 0;
