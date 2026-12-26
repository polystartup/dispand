import { createHash } from "node:crypto";
import { mkdir, open, readdir, rm, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import { SayError } from "../messages/index.ts";
import type { Into } from "./ids.ts";

// An encrypted archive as it arrives, before it is loaded: one file for each workspace and owner, which each part is added to.
// Nothing but what was sent is ever there, and it must begin as an age file does, so no plain copy waits on the disk.
// shortcut: it is this process's disk, so an upload goes on in the process it began in, keep the parts in the install's file store once several share one.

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

/** What an age file starts with (https://age-encryption.org/v1): anything else isn't encrypted, and is never written. */
const AGE = Buffer.from("age-encryption.org/v1\n");

export type Limits = { staged: number; leftFree: number };
const LIMITS: Limits = { staged: MAX_STAGED_BYTES, leftFree: LEFT_FREE_BYTES };

const FILE = "archive.age";
/** Its folder's name is made here, of ids the session gave: nothing a request says is in a path. */
const folderOf = (dir: string, { organizationId, workspaceId, ownerId }: Into) =>
  join(
    dir,
    createHash("sha256")
      .update(JSON.stringify([organizationId, workspaceId, ownerId]))
      .digest("hex"),
  );
const pathOf = (dir: string, into: Into) => join(folderOf(dir, into), FILE);

/** The promise's value; undefined when the file or folder isn't there. */
const ifThere = <T>(found: Promise<T>): Promise<T | undefined> =>
  found.catch((err: unknown) => ((err as NodeJS.ErrnoException).code === "ENOENT" ? undefined : Promise.reject(err)));

const stagedIn = async (dir: string) => {
  const uploads = [];
  for (const name of (await ifThere(readdir(dir))) ?? []) {
    const found = await ifThere(stat(join(dir, name, FILE)));
    // One whose first part was never written: its folder's own time.
    const of = found ?? (await ifThere(stat(join(dir, name))));
    if (of) uploads.push({ folder: join(dir, name), size: found?.size ?? 0, at: of.mtime });
  }
  return uploads;
};

const freeOf = async (dir: string) => {
  const { bavail, bsize } = await statfs(dir);
  return bavail * bsize;
};

/** How many bytes of the upload have arrived: the next part starts there. */
export const receivedOf = async (dir: string, into: Into): Promise<number> => (await ifThere(stat(pathOf(dir, into))))?.size ?? 0;

/**
 * How many more bytes an upload that has `received` may bring now. Reading it keeps a second copy on the same disk, encrypted under a key of
 * its own (`openArchive`), so each byte needs the room of two.
 */
export async function roomFor(dir: string, received: number, limits = LIMITS): Promise<number> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const staged = (await stagedIn(dir)).reduce((sum, { size }) => sum + size, 0);
  const free = (await freeOf(dir)) - limits.leftFree - received;
  return Math.max(0, Math.min(limits.staged - staged, Math.floor(free / 2)));
}

/** One part at a time in a process: each is checked against what is there, and against the room all of them share. */
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const next = last.then(work);
  last = next.catch(() => {});
  return next;
}

export class PartOutOfPlace extends SayError {
  override readonly code = "CONFLICT";
}

/** Adds a part that starts at `offset`, which must be where the last one ended, and gives how many bytes there are now. */
export function addPart(dir: string, into: Into, offset: number, part: Uint8Array, limits = LIMITS): Promise<number> {
  return inTurn(async () => {
    const received = await receivedOf(dir, into);
    if (offset !== received) throw new PartOutOfPlace("import.offset", { received });
    if (received === 0 && !AGE.equals(part.subarray(0, AGE.length))) throw new SayError("archive.notArchive");
    const room = await roomFor(dir, received, limits);
    if (part.length > room) throw new SayError("import.noRoom", { room: Math.floor(room / MIB) });
    await mkdir(folderOf(dir, into), { recursive: true, mode: 0o700 });
    const file = await open(pathOf(dir, into), "a", 0o600);
    try {
      await file.appendFile(part);
      return received + part.length;
    } catch (err) {
      // Half a part, on a disk that filled up: the next one starts where this one did.
      await file.truncate(received).catch(() => {});
      throw err;
    } finally {
      await file.close();
    }
  });
}

export const discard = (dir: string, into: Into): Promise<void> => inTurn(() => rm(folderOf(dir, into), { recursive: true, force: true }));

/** The bytes that had arrived as this was called, and how many: a part added since isn't among them. The disk filling up as they are read, and kept again, ends them. */
export async function stagedArchive(dir: string, into: Into, limits = LIMITS): Promise<{ size: number; bytes: AsyncIterable<Uint8Array> } | undefined> {
  const size = await receivedOf(dir, into);
  if (size === 0) return undefined;
  async function* bytes() {
    const file = await open(pathOf(dir, into), "r");
    let read = 0;
    let checked = 0;
    for await (const chunk of file.createReadStream({ end: size - 1, highWaterMark: MIB })) {
      // Each entry is a file of its own, which may take more of the disk than its bytes.
      if (read >= checked) {
        if ((await freeOf(dir)) < limits.leftFree) throw new SayError("import.noRoom", { room: 0 });
        checked = read + 16 * MIB;
      }
      read += (chunk as Buffer).length;
      yield chunk as Buffer;
    }
  }
  return { size, bytes: bytes() };
}

/** Deletes each upload that got no part for a day: left behind, or loaded by nobody. */
export const sweepImports = (dir: string, now: Date): Promise<{ removed: number }> =>
  inTurn(async () => {
    const old = (await stagedIn(dir)).filter(({ at }) => now.getTime() - at.getTime() > KEPT_MS);
    for (const { folder } of old) await rm(folder, { recursive: true, force: true });
    return { removed: old.length };
  });

/** Where an install's uploads wait, in the folder of its files: on the disk that has room for them. */
export const importsDirIn = (dir: string): string => join(dir, ".imports");
