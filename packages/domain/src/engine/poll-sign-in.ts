import type { Db, Tx } from "../db/client.ts";
import type { tools } from "../db/schema.ts";
import { covers, ownTrigger } from "../runners/grants.ts";
import { removedFrom } from "../tools/sign-in-for.ts";
import { signInBy } from "../tools/store.ts";
import { canonicalJson } from "../triggers/model.ts";

// Which sign-in a poll's items were read with: the scheduler hands an item on only while its trigger still reads with that
// one (`Scheduler.fireItems`), and an event wait takes only such an item (`engine/source-waits.ts`).

/**
 * Which OAuth sign-in the trigger's polls of a tool read with now, its tokens refreshed or not: the tool's own, another once someone
 * signs in, ends it, or has the tool sign in otherwise; on a tool of private accounts, that of the trigger's owner while its private
 * use holds (`ownTrigger`), another once they connect anew, none while they removed its agent from it. `since`: when it was made; `none`: it has none.
 */
export async function pollSignIn(db: Db | Tx, tool: typeof tools.$inferSelect, triggerId: string): Promise<{ key: string; none: boolean; since: Date | null }> {
  if (tool.signInMode !== "private") {
    const none = tool.auth === "oauth" && tool.oauthStatus === "authorize";
    return { key: canonicalJson([tool.auth, none, tool.signedInAt?.getTime() ?? null]), none, since: tool.auth === "oauth" ? tool.signedInAt : null };
  }
  const own = await ownTrigger(db, triggerId);
  const mine = own && (await signInBy(db, tool.id, own.person));
  const made = mine && covers(own.openedFor, tool.id, mine) && mine.oauthStatus !== "authorize" && !(await removedFrom(db, mine.id, own.agentId)) ? mine : null;
  return { key: canonicalJson(["private", made?.id ?? null]), none: !made, since: made?.createdAt ?? null };
}

/** Whether what was read at `at` came from a sign-in the trigger's polls have no more. */
export const beforeSignIn = (now: { none: boolean; since: Date | null }, at: Date) => now.none || (now.since !== null && now.since > at);
