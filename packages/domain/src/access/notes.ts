import { and, count, eq } from "drizzle-orm";
import { openingOf } from "../agents/access.ts";
import type { Db, Tx } from "../db/client.ts";
import { pollItems, triggers } from "../db/schema.ts";
import { serverName } from "../tools/store.ts";
import { type Drops, dropsOf } from "../triggers/drops.ts";
import { takesItems } from "../triggers/model.ts";
import { openedTo, privatePolled, signInsOn } from "../triggers/private-use.ts";
import type { Item, Setting } from "./items.ts";

// What "Who has access" says of an item's own kind as a setting is chosen, read with the rest of its check (`checksOf`), and
// what its save acts on: a save checked against other notes is refused as changed.

export type Notes = {
  /** Opening a private agent: whether it has memory, and whether the caller has private triggers on it (`openingOf`). */
  opening?: { memory: boolean; triggers: boolean } | null;
  /** A trigger of its owner's private accounts, to its owner: their accounts connected now, those its save opens it to. */
  accounts?: { tool: string; signIn: string; name: string }[] | null;
  /** Of those, the tools whose sign-in stopped working: a change of its access ends their use. */
  dropped?: string[];
  /** Opening a private trigger: what goes, and the table changes that wait (`dropsOf`). */
  drops?: Drops | null;
  /** Opening a private poll or webhook: all it collected goes (`leavePrivatePeriod`). */
  opensItems?: boolean;
  /** A poll of its owner's account whose sign-in stopped working: the change ends that use, so it starts from the present, what waits refused (`drops`). */
  resetsPoll?: boolean;
};

/** The notes of changing the item `from` its setting now `to` another, read by `actorId`. */
export async function notesOf(
  db: Db | Tx,
  reader: { workspaceId: string; actorId: string },
  item: Item,
  { from, to: access }: { from: Setting; to: Setting },
): Promise<Notes> {
  const { workspaceId, actorId } = reader;
  const opens = from === "private" && access === "workspace";
  if (item.kind === "agent") return { opening: opens ? await openingOf(db, workspaceId, item.id, actorId) : null };
  if (item.kind !== "trigger") return {};
  const [row] = await db.select().from(triggers).where(eq(triggers.id, item.id));
  if (!row) return {};
  const mine = row.ownerId === actorId ? await signInsOn(db, row.agentId, row.config, actorId) : null;
  const dropped: string[] = [];
  const endedTools: string[] = [];
  if (mine && from !== access)
    for (const s of mine) {
      if (s.status !== "reauthorize" || !(await openedTo(db, row, s.tool))) continue;
      dropped.push(serverName(s));
      endedTools.push(s.tool);
    }
  const polled = !opens && endedTools.length ? await privatePolled(db, row.config) : null;
  const resetsPoll = polled !== null && endedTools.includes(polled);
  return {
    accounts: mine && mine.filter((s) => s.status === "connected").map((s) => ({ tool: s.tool, signIn: s.signIn, name: serverName(s) })),
    dropped,
    drops: opens ? await dropsOf(db, row, actorId) : resetsPoll ? await waitingOf(db, row.id) : null,
    opensItems: opens && takesItems(row.kind),
    ...(resetsPoll ? { resetsPoll } : {}),
  };
}

/** What a poll starting from the present refuses: the items that wait. Null when none does. */
async function waitingOf(db: Db | Tx, triggerId: string): Promise<Drops | null> {
  const [waiting] = await db
    .select({ n: count() })
    .from(pollItems)
    .where(and(eq(pollItems.triggerId, triggerId), eq(pollItems.status, "deferred")));
  return waiting!.n ? { waiting: waiting!.n, polls: false } : null;
}
