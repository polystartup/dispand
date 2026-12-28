import { and, count, eq, inArray, ne, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, eventFires, pollItems, polls, type ProposalItem, triggers } from "../db/schema.ts";
import { hasRole } from "../workspace/authorize.ts";
import { openTrigger, type TriggerReader } from "./access.ts";
import { privatePolled } from "./private-use.ts";
import { takes, takeWaiting } from "../engine/take-next.ts";

// What opening a private trigger, or taking over a poll of a private account, deletes: said before a person saves the form or approves
// a proposal. A proposal's change drops whatever is there as it is applied, but no kind its card didn't name.

/**
 * `waiting`: how many items that wait go; `polls`: whether its poll history does; `changes`: how many table changes wait on a private
 * trigger (a Take next list's rows that wait), which stay, and start Jobs of the workspace once it is opened (none waits: left out).
 */
export type Drops = { waiting: number; polls: boolean; changes?: number };
/** The kinds a card named, each by its key in `Drops`. */
export type DropKinds = NonNullable<ProposalItem["dropKinds"]>;

/** Whether anything goes: table changes that wait stay. */
export const dropsAny = (drops: Drops): boolean => drops.waiting > 0 || drops.polls;

/** A trigger's polls that ended: one under way is the workspace's once it is opened (`leavePrivatePeriod`). */
export const endedPolls = (triggerId: string) => and(eq(polls.triggerId, triggerId), ne(polls.status, "calling"));

/**
 * What a save of `person`'s drops of the trigger: of a private one, as its owner opens it, what waits and its polls (`leavePrivatePeriod`);
 * of a poll of a private account, as someone else takes it over, what waits (`dropWaiting`). With the table changes that
 * wait on a private one, which stay. Null when there is nothing to say.
 */
export async function dropsOf(db: Db | Tx, row: typeof triggers.$inferSelect, person: string | null): Promise<Drops | null> {
  const opening = row.access === "private";
  if (!opening && (row.ownerId === person || (await privatePolled(db, row.config)) === null)) return null;
  const [waiting] = await db
    .select({ n: count() })
    .from(pollItems)
    .where(and(eq(pollItems.triggerId, row.id), eq(pollItems.status, "deferred")));
  const polled = opening && (await db.select({ id: polls.id }).from(polls).where(endedPolls(row.id)).limit(1)).length > 0;
  // A Take next list's are its rows that wait, each a Job of the workspace once it is opened.
  const [changes] = opening
    ? takes(row)
      ? [await takeWaiting(db, row)]
      : await db
          .select({ n: count() })
          .from(eventFires)
          .where(and(eq(eventFires.triggerId, row.id), eq(eventFires.status, "deferred")))
    : [];
  return waiting!.n || polled || changes?.n ? { waiting: waiting!.n, polls: polled, ...(changes?.n ? { changes: changes.n } : {}) } : null;
}

/** Whether `now` drops a kind of thing the card didn't name, however many: table changes that wait stay, so they are none. */
export const dropsUnnamed = (now: Drops | null, named: DropKinds = []): boolean =>
  !!now && ((now.waiting > 0 && !named.includes("waiting")) || (now.polls && !named.includes("polls")));

/** What each item of a proposal drops now, by its index, once the person `reader` approves it: of a trigger they may open, as its form says. */
export async function itemDrops(reader: TriggerReader & { ownerId: string }, workspaceId: string, items: ProposalItem[]): Promise<Map<number, Drops>> {
  const { db, ownerId } = reader;
  const dropping = new Map<number, Drops>();
  for (const [index, { tool, input }] of items.entries()) {
    const { id, access, takeOver } = (input ?? {}) as { id?: unknown; access?: unknown; takeOver?: unknown };
    if (tool !== "triggers_update" || typeof id !== "string") continue;
    const [found] = await db
      // Any save makes it the saver's once its owner left (`ownershipAfter`).
      .select({ row: triggers, owned: sql<boolean>`${hasRole(db, triggers.ownerId, workspaceId)}` })
      .from(triggers)
      .where(
        and(
          eq(triggers.id, id),
          inArray(triggers.agentId, db.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId))),
          openTrigger(reader),
        ),
      );
    if (!found) continue;
    const { row, owned } = found;
    const drops = (row.access === "private" ? access === "workspace" : takeOver === true || !owned) ? await dropsOf(db, row, ownerId) : null;
    if (drops) dropping.set(index, drops);
  }
  return dropping;
}
