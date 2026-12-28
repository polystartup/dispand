import { ORPCError } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { workspaces } from "../db/schema.ts";
import { errorCode } from "../log.ts";
import { message } from "../messages/index.ts";

// Holding a workspace: its organization's owner stops every change to it, to move it or for maintenance. The database
// enforces it (`dispand_refuse_held()`): a write takes the workspace's lock shared, then reads the hold. Holding and
// releasing take that lock alone, before anything else they write, so each waits for the writes under way, and every
// later one sees what it decided. It never stops anything: under that lock, it is refused while anything is at work
// (`workspace/at-work.ts`).

/** How long a hold waits for the writes under way in its workspace: those that come meanwhile wait behind it. */
const HOLD_WAIT = "5s";

/** Takes the workspace's lock alone, first in the transaction that holds or releases it. */
export async function lockHold(tx: Tx, workspaceId: string): Promise<void> {
  await tx.execute(sql`select set_config('lock_timeout', ${HOLD_WAIT}, true)`);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('dispand.hold'), hashtext(${workspaceId}))`);
}

/**
 * Takes each workspace's lock shared, as a write in it would, always in the order of their ids: first in a transaction that
 * writes in several, or that reads their holds for a change that writes no row of theirs (who is in the organization). What
 * it reads of their holds next stays so until it ends, and two such transactions never wait for each other.
 */
export async function shareHolds(tx: Tx, workspaceIds: Iterable<string>): Promise<void> {
  // By code unit, as the database's own order (`COLLATE "C"`, `dispand_refuse_held`): each id is there once.
  for (const id of [...new Set(workspaceIds)].sort((a, b) => (a < b ? -1 : 1)))
    await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtext('dispand.hold'), hashtext(${id}))`);
}

/** `shareHolds` of every workspace of the organization, held ones too. */
export async function shareHoldsOf(tx: Tx, organizationId: string): Promise<void> {
  const of = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.organizationId, organizationId));
  await shareHolds(
    tx,
    of.map((w) => w.id),
  );
}

/** Runs the transaction of a hold or a release: one that waited too long for the workspace's writes answers that it can be tried again. */
export async function holding<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    // The lock's timeout, or a deadlock with a write that holds the workspace's row.
    if (["55P03", "40P01"].includes(errorCode(err) ?? "")) throw new ORPCError("CONFLICT", message("workspace.holdBusy"));
    throw err;
  }
}

/**
 * The one exception to a hold, until `tx` ends (`dispand_past_hold()`): `mark` lets it write the workspace's own row and
 * its Audit, for the hold itself; `tell` its members' notices of an export as well; `delete` lets it delete that workspace whole.
 */
export async function pastHold(tx: Tx, what: "mark" | "tell" | "delete", workspaceId: string): Promise<void> {
  await tx.execute(sql`select set_config('dispand.past_hold', ${`${what}:${workspaceId}`}, true)`);
}

/** Since when the workspace is held, its lock taken (`lockHold`); null while it isn't. */
export async function heldSince(tx: Tx, workspaceId: string): Promise<Date | null> {
  const [row] = await tx.select({ heldAt: workspaces.heldAt }).from(workspaces).where(eq(workspaces.id, workspaceId));
  return row?.heldAt ?? null;
}

/** Holds or releases the workspace, its lock taken (`lockHold`), with its Audit row: false, writing nothing, when it is so already. */
export async function markHeld(
  tx: Tx,
  { workspaceId, ownerId, hold, now }: { workspaceId: string; ownerId: string; hold: boolean; now: Date },
): Promise<boolean> {
  const [found] = await tx.select({ heldAt: workspaces.heldAt }).from(workspaces).where(eq(workspaces.id, workspaceId)).for("no key update");
  if (!found || (found.heldAt !== null) === hold) return false;
  await pastHold(tx, "mark", workspaceId);
  await tx
    .update(workspaces)
    .set(hold ? { heldAt: now, releasedAt: null, readyingAt: null } : { heldAt: null, releasedAt: now, exportedAt: null })
    .where(eq(workspaces.id, workspaceId));
  await recordAudit(tx, {
    workspaceId,
    ownerId,
    actor: { type: "user", userId: ownerId },
    action: hold ? "workspace.held" : "workspace.released",
    resource: { type: "workspace", id: workspaceId },
  });
  return true;
}
