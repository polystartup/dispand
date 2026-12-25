import { type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { pollItems, polls, triggers } from "../db/schema.ts";

// What a trigger took in while it was private is its owner's of then, whoever owns it later and whatever its access becomes. Every
// procedure that tells of a trigger's items, deliveries or polls, and everything that fires them, asks this one check. A Job's
// input is its conversation's, a private trigger's Job being one (`readableRun`, `workspace/access.ts`).

/** When a trigger was last opened, to the workspace or to a new owner (`triggers.opened_at`): what came at `at` came before. */
export const beforeOpening = ({ openedAt }: { openedAt: Date | null }, at: Date): boolean => openedAt !== null && at < openedAt;

/**
 * Whether a trigger's item, delivery or poll reaches `person`, as a condition on its row: one from before the trigger was last opened
 * reaches only the person whose it was then. `person` null: a Job, whose conversation others may read, or the start of one, which
 * nothing from before is.
 */
export function reaches(history: typeof pollItems | typeof polls, person: string | null): SQL {
  const opened = alias(triggers, "opened");
  const at = "firstSeen" in history ? history.firstSeen : history.at;
  const early = sql`exists (select 1 from ${triggers} "opened" where ${opened.id} = ${history.triggerId} and ${opened.openedAt} > ${at})`;
  return person === null ? sql`not ${early}` : sql`(not ${early} or ${history.ownerId} = ${person})`;
}
