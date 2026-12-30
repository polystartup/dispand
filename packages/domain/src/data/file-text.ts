import { and, asc, eq, isNotNull, isNull, min, notInArray, sql } from "drizzle-orm";
import { pdfText } from "../cloud/model-client.ts";
import type { Db } from "../db/client.ts";
import { attachments, attachmentTexts, workspaces, type TextState } from "../db/schema.ts";
import { eachScope, inScope, SYSTEM, type Scope } from "../db/scope.ts";
import { errorCode, errorKind, logError } from "../log.ts";
import { notHeld } from "../workspace/gate.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { storableText } from "../text.ts";
import type { FileStore } from "./file-store.ts";
import { decodeText } from "./import.ts";
import { isOffice, officeRead } from "./office.ts";

// The text of the documents tables keep, for search: a file is read once, by a pass on the scheduler's tick, and its text
// kept beside it (`attachment_texts`) until the file goes. A chat's attachment or a Job's own file is read only once a table
// has it. The bytes may come from anyone, so a format that needs a parser is opened in a child process, one at a time.

const traces = tracer("files");
const counts = meter("files");

/** The most characters of a file kept and searched. */
export const MAX_KEPT_CHARS = 200_000;
/** The most files one pass reads. */
export const MAX_TEXTS_PER_PASS = 4;
/** How many times a file whose read threw is read in all, until the process restarts. */
export const MAX_TEXT_TRIES = 3;

/**
 * `text` as it is indexed and as a query must be: without accents or case (`unaccent` isn't in PGlite). Composed again at the
 * end, so a letter that splits in others (a Korean syllable) stays one.
 */
// Marks out before NFD too: it reorders a long run of them in quadratic time.
export const foldText = (text: string) => text.replace(/\p{M}/gu, "").normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC").toLowerCase();

/** The folded text as it is indexed: a space after every 250 characters of one word, which PostgreSQL's parser reads in quadratic time. */
const indexed = (folded: string) => folded.replace(/\S{250}/gu, "$& ");

type Read = { kind: "text" | "pdf" | "word" | "excel" | "office" | "image" | "other"; state: TextState; text: string };

/** What a file holds, by its bytes; null bytes: gone from the store. */
async function extract(bytes: Uint8Array | null, signal?: AbortSignal): Promise<Read> {
  const read = (kind: Read["kind"], text: string, cut = false): Read => {
    const kept = storableText(text.slice(0, MAX_KEPT_CHARS));
    if (kept.trim() === "") return { kind, state: "none", text: "" };
    return { kind, state: cut || text.length > MAX_KEPT_CHARS ? "cut" : "ok", text: kept };
  };
  if (!bytes) return { kind: "other", state: "unreadable", text: "" };
  if (Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-") {
    const pdf = await pdfText(bytes, MAX_KEPT_CHARS, signal);
    if (typeof pdf === "object") return read("pdf", pdf.text, pdf.cut);
    // No fault of the file: nothing is kept, and a later pass tries it again.
    if (pdf === "busy") throw new Error("pdf reader busy");
    return { kind: "pdf", state: pdf === "too-complex" ? "too-large" : "unreadable", text: "" };
  }
  if (isOffice(bytes)) {
    const office = await officeRead(bytes, { text: true });
    if ("text" in office) return read(office.kind, office.text);
    // No fault of the file: nothing is kept, and a later pass tries it again.
    if (office.reason === "not-started" || office.reason === "busy") throw new Error(`office reader ${office.reason}`);
    const states: Partial<Record<typeof office.reason, TextState>> = { "not-office": "none", "old-format": "none", "too-complex": "too-large" };
    return { kind: office.kind ?? "office", state: states[office.reason] ?? "unreadable", text: "" };
  }
  // Any bytes read as Windows-1252: a NUL is what tells a binary file from a text.
  const text = decodeText(bytes);
  return text === null || bytes.includes(0) ? { kind: "other", state: "none", text: "" } : read("text", text);
}

/** A file a table keeps that was never read. */
const waiting = and(isNotNull(attachments.tableId), isNull(attachmentTexts.attachmentId));

/** The workspaces with a file to read, the one with the oldest first, read under SYSTEM from ids and times only. */
export async function textScopes(db: Db): Promise<Scope[]> {
  return inScope(SYSTEM, () =>
    db
      .select({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
      .from(attachments)
      .innerJoin(workspaces, eq(workspaces.id, attachments.workspaceId))
      .leftJoin(attachmentTexts, eq(attachmentTexts.attachmentId, attachments.id))
      // A held workspace's are read once it is released: the hold refuses their texts meanwhile.
      .where(and(waiting, notHeld(workspaces.id)))
      .groupBy(workspaces.id)
      .orderBy(min(attachments.createdAt)),
  );
}

type File = { id: string; ownerId: string; image: boolean };

/** Reads one file and keeps its text, unless `signal` stopped it: then nothing is kept, and a later pass reads it. */
async function readText(db: Db, store: FileStore, file: File, signal?: AbortSignal): Promise<void> {
  await inSpan(traces, "files.extract", { "dispand.attachment.id": file.id }, errorKind, async (span) => {
    let read: Read = file.image ? { kind: "image", state: "none", text: "" } : await extract(await store.read(file.ownerId, file.id), signal);
    if (signal?.aborted) return;
    const keep = ({ state, text }: Read) => {
      const folded = foldText(text);
      return db.transaction(async (tx) => {
        // Locked, so it can't go or leave its table between the read and the insert: one deleted or returned to its Job while it was read keeps no text.
        const [still] = await tx
          .select({ workspaceId: attachments.workspaceId })
          .from(attachments)
          .where(and(eq(attachments.id, file.id), isNotNull(attachments.tableId)))
          .for("share");
        if (!still) return;
        await tx
          .insert(attachmentTexts)
          .values({
            attachmentId: file.id,
            workspaceId: still.workspaceId,
            text,
            vectorEn: sql`to_tsvector('english', ${indexed(folded)})`,
            vectorFr: sql`to_tsvector('french', ${indexed(folded)})`,
            state,
          })
          .onConflictDoNothing();
      });
    };
    try {
      await keep(read);
    } catch (err) {
      // More different words than a text index entry holds (1 MB, `program_limit_exceeded`).
      if (errorCode(err) !== "54000") throw err;
      read = { ...read, state: "too-large", text: "" };
      await keep(read);
    }
    const outcome = { "dispand.office.kind": read.kind, "dispand.result": read.state };
    span.setAttributes({ ...outcome, "dispand.file.characters": read.text.length });
    counts.counter("dispand.files.extracted").add(1, outcome);
  });
}

/**
 * One pass: reads the files tables keep that were never read, oldest first, one at a time and at most `MAX_TEXTS_PER_PASS`
 * over every workspace, each in its own scope (`eachScope`). `failed`: the files whose read threw (the store, the
 * database or a busy server, not the file), and `tries`, how many times each was read, both kept by the caller from one pass to
 * the next: they are left out until no other waits, and for good once read `MAX_TEXT_TRIES` times. Nothing is kept of them, so a
 * restart reads them again.
 */
export async function readNewTexts(
  db: Db,
  store: FileStore,
  { failed = new Set<string>(), tries = new Map<string, number>(), signal }: { failed?: Set<string>; tries?: Map<string, number>; signal?: AbortSignal } = {},
) {
  let left = MAX_TEXTS_PER_PASS;
  await eachScope(db, textScopes, async () => {
    if (left === 0 || signal?.aborted) return;
    const files = await db
      .select({ id: attachments.id, ownerId: attachments.ownerId, image: attachments.image })
      .from(attachments)
      .leftJoin(attachmentTexts, eq(attachmentTexts.attachmentId, attachments.id))
      .where(and(waiting, notInArray(attachments.id, [...failed])))
      .orderBy(asc(attachments.createdAt), asc(attachments.id))
      .limit(left);
    for (const file of files) {
      if (signal?.aborted) return;
      left--;
      try {
        await readText(db, store, file, signal);
      } catch (err) {
        failed.add(file.id);
        tries.set(file.id, (tries.get(file.id) ?? 0) + 1);
        logError("files.extract failed", err, { ref: file.id });
      }
    }
  });
  if (left === MAX_TEXTS_PER_PASS) for (const id of failed) if ((tries.get(id) ?? 0) < MAX_TEXT_TRIES) failed.delete(id);
}
