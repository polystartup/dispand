import { and, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, type TriggerAccess, triggers } from "../db/schema.ts";
import { privatePerson } from "../workspace/access.ts";
import { hasRole } from "../workspace/authorize.ts";

// Who a trigger is open to: the one check every procedure, list and tool that tells of a trigger goes through.

/** Who asks: a person, or their Job, with who approved the item it applies, if any. */
export type TriggerReader = { db: Db | Tx; ownerId: string; job?: { runId: string } | undefined; approvedBy?: string | undefined };

/** A member procedure's caller, as who asks. */
export const triggerReader = (c: { db: Db; actorId: string; job?: { runId: string } | undefined; approvedBy?: string }): TriggerReader => ({
  db: c.db,
  ownerId: c.actorId,
  job: c.job,
  approvedBy: c.approvedBy,
});

/** A Job, as who asks. */
export const jobReader = (db: Db, job: { runId: string; ownerId: string }): TriggerReader => ({ db, ownerId: job.ownerId, job });

/**
 * Whether `reader` may see, read, change and start a trigger, as a condition on its row: a `workspace` one, whoever may open
 * the workspace; a `private` one, its owner alone. A Job reads its person's private ones only as their own conversation
 * they haven't shared (`privatePerson`): everyone reads what another says. An item it applies there counts as whoever approved it. Any
 * other value is open to nobody.
 */
export function openTrigger({ db, ownerId, job, approvedBy }: TriggerReader): SQL {
  const theirs = job ? sql`${triggers.ownerId} = (${privatePerson(db, job.runId)})` : eq(triggers.ownerId, ownerId);
  return or(
    eq(triggers.access, "workspace"),
    and(eq(triggers.access, "private"), theirs, job && approvedBy !== undefined ? eq(triggers.ownerId, approvedBy) : undefined),
  )!;
}

/**
 * Whether a trigger stands, as a condition on its row, whoever asks: a private one, while its owner may open its workspace. Once they
 * left it fires nothing, and stays until they are back or a manager deletes it.
 */
export const standing = (db: Db | Tx): SQL =>
  or(
    eq(triggers.access, "workspace"),
    hasRole(db, triggers.ownerId, sql`(select ${agents.workspaceId} from ${agents} where ${agents.id} = ${triggers.agentId})`),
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
/** What a record that names no trigger keeps of a private one, so that it stays its owner's once the trigger is opened (`openTriggers`, `audit/list.ts`). */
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
