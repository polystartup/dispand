import { desc, eq, getTableColumns, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { prepared } from "../db/prepared.ts";
import { messageParts, messages } from "../db/schema.ts";
import { messageView, type Out } from "./views.ts";

// An assistant message streams as parts (`message_parts`), so each text event writes only its delta;
// the event that ends the message folds them into `messages.text`. A finished message is one row,
// as before. A message still streaming is its `text` and then its parts.

/**
 * How long a message's text grows, in UTF-16 code units: once it reaches this, its later deltas are
 * dropped. It passes it by one delta at most (a runner's event is at most 1 MiB), so the whole text
 * always fits one text value (PostgreSQL holds 1 GB), which the fold and `messageText` build. No
 * model writes an answer that long.
 */
export const MAX_MESSAGE_TEXT = 16 * 1024 * 1024;

/** A message's whole text: `messages.text`, then the parts still streaming into it, in order. */
// Its own names, qualified: a select of one table names its columns bare, which a subquery would read as its own.
export const messageText = sql<string>`("messages"."text" || coalesce((select string_agg(p."text", '' order by p."id") from "message_parts" p where p."message_id" = "messages"."id"), ''))`;

/** A `messages` row with its whole text: `select(messageRow).from(messages)`. */
export const messageRow = { ...getTableColumns(messages), text: messageText };

const { id, runId, stepRunId, role, createdAt, files, result, args, endedAt } = getTableColumns(messages);
/**
 * What a text event reads of its step's last message: what `messageView` shows but the text, and
 * the id of its latest part (as text; null when it has none), which tells whether the engine's own
 * copy of the text is current.
 */
export const lastMessage = {
  id,
  runId,
  stepRunId,
  role,
  createdAt,
  files,
  result,
  args,
  endedAt,
  latestPart: sql<string | null>`(select max(p."id")::text from "message_parts" p where p."message_id" = "messages"."id")`,
};

/** What an engine keeps of a step streaming there: its message's whole text, and the latest part the engine added to it. */
export type StreamedCopy = { messageId: string; text: string; part: string };

// A model's reply runs to about 0.5 Mi code units (128k tokens): a text over 4 Mi is no real reply,
// and 32 Mi in all still holds eight of those, or hundreds of usual ones.
export const STREAMED_COPY_LIMIT = 4 * 1024 * 1024;
export const STREAMED_BUDGET = 32 * 1024 * 1024;
const STREAMED_COPIES = 256;

/**
 * An engine's copies of its steps' streaming text (`Engine.streamed`), at most 256 of them and
 * `STREAMED_BUDGET` code units in all: the most recently streamed last, the oldest dropped first. A
 * text over `STREAMED_COPY_LIMIT` isn't kept. A copy gone or never kept is read again (`wholeText`).
 */
export class StreamedCopies {
  private readonly copies = new Map<string, StreamedCopy>();
  private held = 0;

  /** Code units in all the copies kept. */
  get length(): number {
    return this.held;
  }

  get size(): number {
    return this.copies.size;
  }

  get(stepId: string): StreamedCopy | undefined {
    return this.copies.get(stepId);
  }

  delete(stepId: string): void {
    const copy = this.copies.get(stepId);
    if (!copy) return;
    this.copies.delete(stepId);
    this.held -= copy.text.length;
  }

  set(stepId: string, copy: StreamedCopy): void {
    this.delete(stepId);
    if (copy.text.length > STREAMED_COPY_LIMIT) return;
    this.copies.set(stepId, copy);
    this.held += copy.text.length;
    // The newest copy is under the budget alone, so it is never the one dropped.
    while (this.copies.size > STREAMED_COPIES || this.held > STREAMED_BUDGET) this.delete(this.copies.keys().next().value!);
  }
}

/** The step's last message, as a text event reads it (`lastMessage`). */
export const lastOfStep = prepared("engine.last_message", (db) =>
  db
    .select(lastMessage)
    .from(messages)
    .where(eq(messages.stepRunId, sql.placeholder("stepId")))
    .orderBy(desc(messages.position))
    .limit(1),
);

/** One more part of a message under way, its delta alone: gives the part's id, as text. */
export const addPart = prepared("engine.add_part", (db) =>
  db
    .insert(messageParts)
    .values({ messageId: sql.placeholder("messageId"), text: sql.placeholder("text") })
    .returning({ id: sql<string>`${messageParts.id}::text` }),
);

/** The message's whole text, as `messageText` reads it. */
export async function wholeText(tx: Tx, messageId: string): Promise<string> {
  const [row] = await tx.select({ text: messageText }).from(messages).where(eq(messages.id, messageId));
  return row?.text ?? "";
}

/**
 * Folds the parts of the step's messages into their `text`, and deletes them: those messages ended.
 * Callers hold the step's row (`applyEvent` and `endStep` write it first), as every append does, so
 * no part of the step is added meanwhile, and a second fold finds nothing. Returns the messages folded.
 */
export async function foldParts(tx: Tx, stepRunId: string): Promise<string[]> {
  const result = await tx.execute(sql`
    with gone as (
      delete from "message_parts" p using "messages" m
      where p."message_id" = m."id" and m."step_run_id" = ${stepRunId}
      returning p."message_id", p."id", p."text"
    ), folded as (
      select "message_id", string_agg("text", '' order by "id") as "text" from gone group by "message_id"
    )
    update "messages" m set "text" = m."text" || folded."text" from folded where m."id" = folded."message_id"
    returning m."id"`);
  return (result as { rows: { id: string }[] }).rows.map((r) => r.id);
}

/**
 * A chat's turn ended: the step's latest message shows when, as Dispand heard of it (a later turn that ends on the same
 * message moves it), and goes to its readers whole. Not when that message is the person's: a turn that wrote nothing
 * since (stopped at once, a fresh session's empty start) leaves the answer before it as it was. A Job outside a chat
 * shows no end of its own: its only turn ends hold it at a limit, and it goes on after.
 */
export async function turnEndShown(tx: Tx, step: { id: string; start: { interactive: boolean } | null }, out: Out[]): Promise<void> {
  if (!step.start?.interactive) return;
  const [latest] = await tx
    .select({ id: messages.id, role: messages.role })
    .from(messages)
    .where(eq(messages.stepRunId, step.id))
    .orderBy(desc(messages.position))
    .limit(1);
  if (!latest || latest.role === "user") return;
  const [row] = await tx.update(messages).set({ endedAt: new Date() }).where(eq(messages.id, latest.id)).returning(messageRow);
  if (row) out.push({ type: "message", message: messageView(row) });
}
