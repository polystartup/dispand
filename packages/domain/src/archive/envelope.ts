import { Decrypter, Encrypter, generateX25519Identity, type Identity, identityToRecipient, type Recipient, Stanza } from "age-encryption";
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { ReadableStream as NodeStream } from "node:stream/web";
import { setImmediate } from "node:timers/promises";
import { extract, type Header, pack } from "tar-stream";
import { type MessageKey, SayError } from "../messages/index.ts";
import { oneLine } from "../text.ts";
import type { EntryReader, EntryWriter } from "./entries.ts";
import { ENTRY_BYTES, ID_BYTES, idOfEntry, isEntryName, MANIFEST, MAX_HELD_BYTES, maxBytes, MOST_HELD, refuse } from "./format.ts";
import { Ids } from "./held.ts";

// The archive as one encrypted stream of bytes: a tar of its entries inside an age file
// (`docs/architecture/workspace-archive.md`). Nothing here is ever on disk unencrypted.

/**
 * scrypt's cost for a passphrase, as a power of two: what this writer uses (age's own default) and the most the reader
 * accepts. It takes 256 MiB of memory; the library itself would accept 20, four times the memory and the time.
 */
export const SCRYPT_LOG_N = 18;
/** The most an import holds: what the reader does, and scrypt's memory, a kilobyte for each step of its cost, outside the heap. */
export const MOST_HELD_OPENING = MOST_HELD + 1024 * 2 ** SCRYPT_LOG_N;
/** An age header for one recipient is about 200 bytes. The library reads one of any length into memory, so it is bounded here. */
const MAX_HEADER_BYTES = 1024 * 1024;
/**
 * The most a tar may hold outside its entries' headers and bytes. This writer's holds 1 KiB, its end; what
 * is given ahead of the parser counts here too, until its entries are reached.
 */
const MAX_BETWEEN_ENTRIES = 256 * 1024;
/** What the tar parser takes at a time there: it merges a global extended header into each later one, without a pause. */
const BETWEEN_STEP = 4 * 1024;
/** What age encrypts and authenticates at a time. */
const PIECE = 64 * 1024;

/**
 * An entry that says only that the writer still works: zeros, as many times as it takes, which the reader drops. While the
 * workspace is checked, or an entry's bytes are read to know their size, nothing else goes out, and a proxy on the way
 * ends an answer that says nothing for a minute. With its header it fills one of age's pieces, which goes out as the next one begins.
 */
const WAITING = "waiting";
const WAITING_BYTES = PIECE - 512;
const WAITING_MS = 10_000;

/** Who can open the archive: whoever knows the passphrase, or holds the identity of this X25519 recipient (`age1…`). */
export type ArchiveLock = { passphrase: string } | { recipient: string };
export type ArchiveKey = { passphrase: string } | { identity: string };

/** A key pair for one direct move: the receiving install keeps `identity`, the sender encrypts to `recipient`. */
export async function moveKey(): Promise<{ identity: string; recipient: string }> {
  const identity = await generateX25519Identity();
  return { identity, recipient: await identityToRecipient(identity) };
}

/** The key of age's scrypt recipient type (https://age-encryption.org/v1, "The scrypt recipient type"), made on Node's thread pool. */
function scryptKey(passphrase: string, salt: Buffer, logN: number): Promise<Buffer> {
  const options = { N: 2 ** logN, r: 8, p: 1, maxmem: 2 * 1024 * 2 ** logN };
  return new Promise((resolve, reject) =>
    scrypt(passphrase, Buffer.concat([Buffer.from("age-encryption.org/v1/scrypt"), salt]), 32, options, (err, made) => (err ? reject(err) : resolve(made))),
  );
}

/**
 * A passphrase as age's scrypt recipient. The library's own (`setPassphrase`) makes its key in JavaScript, which would hold the
 * whole server for more than a second at each export; its `Recipient` is what it offers for another.
 */
function passphraseRecipient(passphrase: string): Recipient {
  return {
    async wrapFileKey(fileKey) {
      const salt = randomBytes(16);
      const key = await scryptKey(passphrase, salt, SCRYPT_LOG_N);
      // A key used once: its nonce is zero, as the format says.
      const cipher = createCipheriv("chacha20-poly1305", key, Buffer.alloc(12), { authTagLength: 16 });
      const body = Buffer.concat([cipher.update(fileKey), cipher.final(), cipher.getAuthTag()]);
      return [new Stanza(["scrypt", salt.toString("base64").replaceAll("=", ""), String(SCRYPT_LOG_N)], new Uint8Array(body))];
    },
  };
}

/**
 * The reader's side of `passphraseRecipient`, for the same reason: what opens a scrypt stanza, the library's own
 * (`addPassphrase`) or ours. A key that doesn't open it is `null`, for the next identity to say so. Run after the check of
 * the header in `decrypted`, which allows one stanza only and caps its work factor.
 */
function passphraseIdentity(passphrase: string): Identity {
  return {
    async unwrapFileKey(stanzas) {
      const [stanza] = stanzas;
      if (stanza?.args[0] !== "scrypt") return null;
      const [, saltText = "", logN = ""] = stanza.args;
      const salt = Buffer.from(saltText, "base64");
      // Unpadded base64 of 16 bytes, nothing else, as the format says.
      if (
        stanza.args.length !== 3 ||
        !/^[1-9][0-9]*$/.test(logN) ||
        salt.length !== 16 ||
        salt.toString("base64").replaceAll("=", "") !== saltText ||
        stanza.body.length !== 32
      )
        refuse("archive.notArchive");
      const key = await scryptKey(passphrase, salt, Number(logN));
      const decipher = createDecipheriv("chacha20-poly1305", key, Buffer.alloc(12), { authTagLength: 16 });
      decipher.setAuthTag(stanza.body.subarray(16));
      try {
        return new Uint8Array(Buffer.concat([decipher.update(stanza.body.subarray(0, 16)), decipher.final()]));
      } catch {
        return null;
      }
    },
  };
}

/** The same characters typed on two systems may come as different code points: both ends read them as one form. */
const typed = (passphrase: string) => passphrase.normalize("NFC");

/** As the library takes it: by the name its own types give a stream, which a browser's types give another. */
const streamOf = (bytes: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> => NodeStream.from(bytes) as never;

type Spooled = { size: number; open(): AsyncGenerator<Uint8Array>; remove(): Promise<void> };
type Spool = {
  put(source: Uint8Array | AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<Spooled>;
  /** What was put there as the `n`th, from 1. */
  open(n: number): AsyncGenerator<Uint8Array>;
  remove(): Promise<void>;
};

/** Apart from `put`, whose scope holds the entry's finished stream: what is made there would keep it in memory. */
function spooled(path: string, size: number, decrypter: Decrypter): Spooled {
  return {
    size,
    open: () => opened(path, decrypter),
    remove: () => rm(path),
  };
}
async function* opened(path: string, decrypter: Decrypter): AsyncGenerator<Uint8Array> {
  const file = createReadStream(path);
  try {
    yield* await decrypter.decrypt(streamOf(file));
  } finally {
    file.destroy();
  }
}

/** Files in a new folder of `dir`, each encrypted to a key that only this process's memory holds, under names made here. */
async function spoolIn(dir: string): Promise<Spool> {
  const { identity, recipient } = await moveKey();
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  const decrypter = new Decrypter();
  decrypter.addIdentity(identity);
  const folder = await mkdtemp(join(dir, "archive-"));
  let files = 0;
  return {
    async put(source, signal) {
      const path = join(folder, String(++files));
      let size = 0;
      async function* measured() {
        for await (const chunk of source instanceof Uint8Array ? [source] : source) {
          size += chunk.length;
          yield chunk;
        }
      }
      await pipeline(await encrypter.encrypt(streamOf(measured())), createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal });
      return spooled(path, size, decrypter);
    },
    open: (n) => opened(join(folder, String(n)), decrypter),
    remove: () => rm(folder, { recursive: true, force: true }),
  };
}

/**
 * The encrypted bytes of the archive `write` writes (with `writeArchive`), made as they are read. What `write` throws is
 * thrown here, and the bytes given by then are no archive. A tar entry starts with its size, which a stream's end gives:
 * each entry waits in `dir`, encrypted, until it is known, so `dir` needs room for the largest entry. Meanwhile only
 * `WAITING` is given, and a consumer that goes away is only noticed through `signal`: abort it then, or the entry is read to its end.
 */
export async function* sealArchive(
  lock: ArchiveLock,
  dir: string,
  write: (out: EntryWriter) => Promise<unknown>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const encrypter = new Encrypter();
  encrypter.addRecipient("passphrase" in lock ? passphraseRecipient(typed(lock.passphrase)) : lock.recipient);

  const spool = await spoolIn(dir);
  const tar = pack();
  /** The entry going out, if any: one at a time. */
  let sending: Promise<void> | undefined;
  const send = (name: string, size: number, bytes: AsyncIterable<Uint8Array>) => {
    sending = pipeline(bytes, tar.entry({ name, size })).finally(() => (sending = undefined));
    return sending;
  };
  const waiting = setInterval(() => {
    // One nobody takes yet is enough. What fails it fails the archive, which says so.
    if (!sending) send(WAITING, WAITING_BYTES, zeros()).catch(() => {});
  }, WAITING_MS);
  const writing = (async () => {
    await write({
      async add(name, bytes) {
        const held = await spool.put(bytes, signal);
        await sending;
        await send(name, held.size, held.open());
        await held.remove();
      },
    });
    clearInterval(waiting);
    await sending;
    tar.finalize();
  })();
  writing.catch((err: Error) => tar.destroy(err));
  try {
    yield* await encrypter.encrypt(streamOf(tar as AsyncIterable<Uint8Array>));
    await writing;
  } finally {
    clearInterval(waiting);
    tar.destroy();
    await writing.catch(() => {});
    await spool.remove();
  }
}
async function* zeros() {
  yield new Uint8Array(WAITING_BYTES);
}

/**
 * The entries of an encrypted archive someone hands over. `entries`, called once, decrypts it and keeps each entry in `dir`,
 * encrypted again under a key of this read, so `open` reads any of them, in any order, as often as asked: `dir` needs room
 * for the whole archive, and `room` is how many bytes of it this archive may take: the format has no limit of its own. What is wrong with the file is thrown as a `SayError`, which `readArchive` gives as a problem.
 * `close` deletes what was kept: call it once done with the model, whatever happened.
 */
export async function openArchive(
  source: AsyncIterable<Uint8Array>,
  key: ArchiveKey,
  dir: string,
  room: number,
): Promise<EntryReader & { close(): Promise<void> }> {
  const spool = await spoolIn(dir);
  /** Where each entry was put: the few of records by their names, the others by their numbers, as there may be millions. */
  const records = new Map<string, number>();
  const apart = { files: new Ids("files"), texts: new Ids("texts") };
  let count = 0;
  const placeOf = (name: string): number => {
    const of = idOfEntry(name);
    return of ? apart[of.kind].get(of.id)! : records.get(name)!;
  };
  return {
    async *entries() {
      let upstream: Error | undefined;
      // Bytes given to the tar parser that no entry accounts for; below zero, what is left of the current entry.
      let between = 0;
      async function* authenticated() {
        try {
          for await (const piece of decrypted(source, key)) {
            for (let at = 0; at < piece.length;) {
              const part = piece.subarray(at, at + Math.max(BETWEEN_STEP, -between));
              at += part.length;
              between += part.length;
              if (between > MAX_BETWEEN_ENTRIES) refuse("archive.container");
              yield part;
              // The rest of the server gets its turn, whatever the parser just did.
              await setImmediate();
            }
          }
        } catch (err) {
          upstream = err as Error;
          throw err;
        }
      }
      const tar = extract();
      const piped = pipeline(authenticated(), tar);
      // The loop below meets the same failure; it is awaited after it.
      piped.catch(() => {});
      let total = 0;
      try {
        for await (const entry of tar) {
          const { name, size } = checkHeader(entry.header);
          if (records.has(name)) refuse("archive.twice", { record: name });
          total += size;
          if (total > room) refuse("archive.tooLargeInAll", { max: room });
          if (name === WAITING) {
            between -= 512 + Math.ceil(size / 512) * 512;
            entry.resume();
            continue;
          }
          const of = idOfEntry(name);
          if (count * (ID_BYTES + ENTRY_BYTES) > MAX_HELD_BYTES)
            refuse("archive.tooManyHeld", { held: MAX_HELD_BYTES / 2 ** 20 + 1, max: MAX_HELD_BYTES / 2 ** 20 });
          between -= 512 + Math.ceil(size / 512) * 512;
          await spool.put(entry as AsyncIterable<Uint8Array>);
          // One given twice is refused by the format, once all are listed.
          if (of) apart[of.kind].add(of.id, ++count);
          else records.set(name, ++count);
          yield { name, size };
        }
        await piped;
      } catch (err) {
        // The cause first: an entry cut off by it may only say that its stream was destroyed.
        if (upstream) throw upstream;
        // A full disk is no fault of the archive's. Anything else is what tar-stream says of a broken tar.
        if (err instanceof SayError || (err as NodeJS.ErrnoException).errno !== undefined) throw err;
        refuse("archive.container");
      }
    },
    open: (name) => spool.open(placeOf(name)),
    close: () => spool.remove(),
  };
}

/** An entry's name and size, refused before its bytes are read unless it is a plain file the format writes, within its ceiling. */
function checkHeader(header: Header): { name: string; size: number } {
  const { name, type, size } = header;
  const entry = oneLine(name);
  // The writer's names and sizes all fit tar's plain header: an extended one could only change them.
  if (type !== "file" || header.pax) refuse("archive.entryType", { entry });
  // After tar-stream applied a long-name header, so this is the name the entry goes by.
  if (name !== MANIFEST && name !== WAITING && !isEntryName(name)) refuse("archive.entryName", { entry });
  // tar-stream gives a size it can't read as null, and an entry of that size never ends.
  if (!Number.isSafeInteger(size)) refuse("archive.container");
  const max = maxBytes(name);
  if (max !== undefined && size > max) refuse("archive.tooLarge", { entry, max });
  return { name, size };
}

/** The bytes inside an age file, each piece given only once authenticated. */
async function* decrypted(source: AsyncIterable<Uint8Array>, key: ArchiveKey): AsyncGenerator<Uint8Array> {
  let opened = false;
  let ended = false;
  let taken = 0;
  let sourceError: unknown;
  async function* pieces() {
    try {
      for await (const chunk of source) {
        for (let at = 0; at < chunk.length; at += PIECE) {
          if (!opened && taken > MAX_HEADER_BYTES) refuse("archive.notArchive");
          const piece = chunk.subarray(at, at + PIECE);
          taken += piece.length;
          yield piece;
          // The library parses the header without a pause, however many stanzas it holds.
          if (!opened) await setImmediate();
        }
      }
    } catch (err) {
      sourceError = err;
      throw err;
    }
    ended = true;
  }
  const fail = (err: unknown, problem: MessageKey): never => {
    if (err === sourceError || err instanceof SayError) throw err;
    return refuse(problem);
  };

  // Identities are tried in order: the first checks the header before any work, the last is reached when the key didn't match.
  const decrypter = new Decrypter();
  decrypter.addIdentity({
    unwrapFileKey(stanzas) {
      if (stanzas.length !== 1) refuse("archive.notArchive");
      const [kind, , logN] = stanzas[0]!.args;
      if ("passphrase" in key && kind === "scrypt" && Number(logN) > SCRYPT_LOG_N) refuse("archive.workFactor");
      return null;
    },
  });
  if ("passphrase" in key) decrypter.addIdentity(passphraseIdentity(typed(key.passphrase)));
  else decrypter.addIdentity(key.identity);
  decrypter.addIdentity({ unwrapFileKey: () => refuse("passphrase" in key ? "archive.wrongPassphrase" : "archive.wrongKey") });

  const bytes = pieces();
  try {
    const plain = await decrypter.decrypt(streamOf(bytes)).catch((err: unknown) => fail(err, "archive.notArchive"));
    opened = true;
    let given = 0;
    /** Whether the piece that failed is the last there is: only the last says so, thus a file cut short fails there. */
    const atEnd = () => {
      try {
        return ended && plain.size(taken) - given <= PIECE;
      } catch {
        // No age file has this length.
        return true;
      }
    };
    try {
      for await (const piece of plain) {
        given += piece.length;
        yield piece;
      }
    } catch (err) {
      fail(err, atEnd() ? "archive.cutShort" : "archive.damaged");
    }
  } finally {
    // Not awaited: a source that stalled would hold the refusal back.
    bytes.return().catch(() => {});
  }
}
