import { eq, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { tools } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { logError } from "../log.ts";
import { heldRefusal } from "./gate.ts";

// The rows of the tools' calls and token refreshes under way (`tools.open_calls`), which a hold waits for (`at-work.ts`). Apart
// from it, as the tools' own modules open them: `at-work.ts` reads what they are read by, and would be loaded before them.

/** A tool's call lasts 5 minutes at most (`CALL_TIMEOUT_MS`), a refresh 30 seconds (`REFRESH_LIMIT_MS`): twice the longest. */
export const OPEN_CALL_MS = 10 * 60_000;

/**
 * Writes that a call of the tool, or a refresh of its tokens, is about to go, and returns its id; what a dead process left
 * goes with the write. A held workspace refuses it (`heldRefusal`): nothing goes out then. Nor when `where` matches no
 * tool any more (changed or gone since it was read): a call without its row would go out unseen by a hold.
 */
export async function openCall(db: Db | Tx, where: SQL | undefined, now = new Date()): Promise<string> {
  const id = newId("call");
  const opened = await db
    .update(tools)
    .set({
      openCalls: sql`(select coalesce(jsonb_object_agg(o.key, o.value), '{}') from jsonb_each(${tools.openCalls}) o
        where (o.value #>> '{}')::timestamptz > ${new Date(now.getTime() - OPEN_CALL_MS).toISOString()}::timestamptz) || jsonb_build_object(${id}::text, ${now.toISOString()}::text)`,
    })
    .where(where)
    .returning({ id: tools.id });
  if (opened.length === 0) throw new Error("the tool changed since it was read");
  return id;
}

/** The call `openCall` wrote is over, however it ended. A write that fails is only logged: the row stops counting by itself (`OPEN_CALL_MS`). */
export async function closeCall(db: Db | Tx, toolId: string, id: string): Promise<void> {
  await db
    .update(tools)
    .set({ openCalls: sql`${tools.openCalls} - ${id}::text` })
    .where(eq(tools.id, toolId))
    .catch((err: unknown) => void (heldRefusal(err) ?? logError("tool call not closed", err, { ref: toolId })));
}

/** Runs `call`, which reaches `toolId`'s server, with its row open around it. */
export async function whileOpen<T>(db: Db | Tx, toolId: string, call: () => Promise<T>): Promise<T> {
  const id = await openCall(db, eq(tools.id, toolId));
  try {
    return await call();
  } finally {
    await closeCall(db, toolId, id);
  }
}
