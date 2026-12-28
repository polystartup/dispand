import { statfs } from "node:fs/promises";
import { and, asc, eq, notExists, sql, sum } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { FileStore } from "../data/file-store.ts";
import type { Db, Tx } from "../db/client.ts";
import { importParts } from "../db/schema.ts";
import { eachScope, inScope, SYSTEM } from "../db/scope.ts";
import { workspaceScopes } from "../engine/discovery.ts";
import { newId } from "../ids.ts";
import { SayError } from "../messages/index.ts";
import type { Into } from "./ids.ts";

// An encrypted archive as it arrives, before it is loaded: each part is a file of the install's store, as an attachment's bytes are, so any
// process takes the next one or loads them all. A row says which upload each is of and where it goes (`import_parts`): the attachment
// sweep deletes a part without one. Nothing but what was sent is ever stored, and it must begin as an age file does, so no plain copy waits.

const MIB = 2 ** 20;
const GIB = 2 ** 30;
/** The largest part one request brings, which the server holds in memory: less than an attachment, which any proxy in front already lets through. */
export const MAX_PART_BYTES = 8 * MIB;
/** What every upload that waits takes together, at most. */
const MAX_STAGED_BYTES = 64 * GIB;
/** What an upload, and the reading of it, leave free of the disk for everything else. */
const LEFT_FREE_BYTES = GIB;
/** How long an upload waits for its next part, or to be loaded. */
const KEPT_MS = 24 * 3600_000;
/** Whose the parts are in the store: no one's. */
export const IMPORTS = "imports";

/** What an age file starts with (https://age-encryption.org/v1): anything else isn't encrypted, and is never written. */
const AGE = Buffer.from("age-encryption.org/v1\n");

export type Limits = { staged: number; leftFree: number };
const LIMITS: Limits = { staged: MAX_STAGED_BYTES, leftFree: LEFT_FREE_BYTES };

/** Where uploads wait. `dir`: where the archive is read, on this process's disk, which must have room for it. */
export type Staging = { db: Db; files: FileStore; dir: string };

const mine = ({ workspaceId, ownerId }: Into) => and(eq(importParts.workspaceId, workspaceId), eq(importParts.ownerId, ownerId));

const freeOf = async (dir: string) => {
  const { bavail, bsize } = await statfs(dir);
  return bavail * bsize;
};

/** How many bytes of the upload have arrived: the next part starts there. */
export async function receivedOf(db: Db | Tx, into: Into): Promise<number> {
  const [found] = await db
    .select({ bytes: sum(importParts.size).mapWith(Number) })
    .from(importParts)
    .where(mine(into));
  return found?.bytes ?? 0;
}

/**
 * How many more bytes an upload that has `received` may bring now. Reading it keeps a copy on this process's disk, encrypted under a key of
 * its own (`openArchive`), and the store may be on the same one, so each byte needs the room of two.
 */
export async function roomFor({ db, dir }: Pick<Staging, "db" | "dir">, received: number, limits = LIMITS): Promise<number> {
  const [staged] = await inScope(SYSTEM, () => db.select({ bytes: sum(importParts.size).mapWith(Number) }).from(importParts));
  const free = (await freeOf(dir)) - limits.leftFree - received;
  return Math.max(0, Math.min(limits.staged - (staged?.bytes ?? 0), Math.floor(free / 2)) - reserved);
}

/** The bytes of the parts this process is writing, which no row counts yet. */
let reserved = 0;
let turn: Promise<unknown> = Promise.resolve();
/** One look at `reserved` at a time, its room's included: parts that arrive together are counted together. */
function inTurn<T>(work: () => Promise<T> | T): Promise<T> {
  const done = turn.then(work);
  turn = done.catch(() => {});
  return done;
}

export class PartOutOfPlace extends SayError {
  override readonly code = "CONFLICT";
}

/** Adds a part that starts at `offset`, which must be where the last one ended, and gives how many bytes there are now. */
export async function stagePart(at: Staging, into: Into, offset: number, part: Uint8Array, limits = LIMITS): Promise<number> {
  const inPlace = (received: number) => {
    if (offset !== received) throw new PartOutOfPlace("import.offset", { received });
  };
  const received = await receivedOf(at.db, into);
  inPlace(received);
  if (received === 0 && !AGE.equals(part.subarray(0, AGE.length))) throw new SayError("archive.notArchive");
  // shortcut: reserved in this process only, exact for an install that runs one; parts sent to several processes at the same moment may pass
  // the ceiling together, by 8 MiB each: count the reservations in the database once an install runs several.
  await inTurn(async () => {
    const room = await roomFor(at, received, limits);
    if (part.length > room) throw new SayError("import.noRoom", { room: Math.floor(room / MIB) });
    reserved += part.length;
  });
  const id = newId("part");
  try {
    // Its bytes first: a row says they are there.
    await at.files.put(IMPORTS, id, part);
    try {
      return await at.db.transaction(async (tx) => {
        await lock(tx, into);
        inPlace(await receivedOf(tx, into));
        await tx.insert(importParts).values({ id, workspaceId: into.workspaceId, ownerId: into.ownerId, startsAt: offset, size: part.length });
        return offset + part.length;
      });
    } catch (err) {
      await at.files.delete(IMPORTS, id);
      throw err;
    }
  } finally {
    // Its row counts it now, or nothing was kept.
    await inTurn(() => (reserved -= part.length));
  }
}

/** One change of an upload at a time, whichever process makes it. */
const lock = (tx: Tx, { workspaceId, ownerId }: Into) => tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:import:${workspaceId}:${ownerId}`}))`);

/** Deletes what has arrived. */
export async function discard({ db, files }: Pick<Staging, "db" | "files">, into: Into): Promise<void> {
  const gone = await db.transaction(async (tx) => {
    await lock(tx, into);
    return tx.delete(importParts).where(mine(into)).returning({ id: importParts.id });
  });
  for (const { id } of gone) await files.delete(IMPORTS, id);
}

/** What had arrived as this was called: a part added since isn't in it. The disk filling up as it is read, and kept again, ends it. */
export async function stagedArchive(
  { db, files, dir }: Staging,
  into: Into,
  limits = LIMITS,
): Promise<{ size: number; ids: string[]; bytes: AsyncIterable<Uint8Array> } | undefined> {
  const parts = await db.select({ id: importParts.id, size: importParts.size }).from(importParts).where(mine(into)).orderBy(asc(importParts.startsAt));
  if (parts.length === 0) return undefined;
  async function* bytes() {
    for (const { id } of parts) {
      // Each entry is a file of its own, which may take more of the disk than its bytes.
      if ((await freeOf(dir)) < limits.leftFree) throw new SayError("import.noRoom", { room: 0 });
      const part = await files.read(IMPORTS, id);
      // Discarded, or too old, as it was read.
      if (!part) throw new SayError("import.nothing");
      yield part;
    }
  }
  return { size: parts.reduce((bytes, { size }) => bytes + size, 0), ids: parts.map((p) => p.id), bytes: bytes() };
}

/** Deletes each upload that got no part for a day: left behind, or loaded by nobody. */
export async function sweepImports({ db, files }: Pick<Staging, "db" | "files">, now: Date): Promise<{ removed: number }> {
  const gone: string[] = [];
  await eachScope(db, workspaceScopes, async () => {
    const later = alias(importParts, "later");
    const since = sql`${new Date(now.getTime() - KEPT_MS).toISOString()}::timestamptz`;
    const waits = db
      .select({ id: later.id })
      .from(later)
      .where(and(eq(later.workspaceId, importParts.workspaceId), eq(later.ownerId, importParts.ownerId), sql`${later.createdAt} >= ${since}`));
    gone.push(...(await db.delete(importParts).where(notExists(waits)).returning({ id: importParts.id })).map((p) => p.id));
  });
  for (const id of gone) await files.delete(IMPORTS, id);
  return { removed: gone.length };
}
