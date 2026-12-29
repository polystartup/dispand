// @module-tag long-running
import { Decrypter, Encrypter } from "age-encryption";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { type Header, pack } from "tar-stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FIELD_TYPES } from "../data/fields.ts";
import { english, type Message, rendered } from "../messages/index.ts";
import { type ArchiveKey, type ArchiveLock, moveKey, openArchive, SCRYPT_LOG_N, sealArchive } from "./envelope.ts";
import { type ArchiveField, type ArchiveFile, type ArchiveModel, type ArchiveRow, KINDS, MAX_MANIFEST_BYTES } from "./format.ts";
import { readArchive } from "./read.ts";
import { each as again } from "./test-support.ts";
import { writeArchive } from "./write.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dispand-envelope-test-"));
});
afterEach(async () => {
  // Whatever happened, nothing decrypted or half-written stays behind.
  expect((await readdir(dir)).filter((name) => name.startsWith("archive-"))).toEqual([]);
  await rm(dir, { recursive: true });
});

/** As many bytes as any archive here may take of the disk. */
const ROOM = 2 ** 30;
const PASSPHRASE = { passphrase: "correct horse battery staple" };

async function* each<T>(items: Iterable<T>): AsyncGenerator<T> {
  yield* items;
}
async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
  const found: T[] = [];
  for await (const item of items) found.push(item);
  return found;
}
const bytesOf = async (items: AsyncIterable<Uint8Array>) => new Uint8Array(Buffer.concat(await all(items)));

const field = (id: string, tableId: string, position: number, over: Partial<ArchiveField> = {}): ArchiveField => ({
  id,
  ownerId: null,
  tableId,
  name: `Field ${id}`,
  type: "text",
  choices: [],
  position,
  referencesTableId: null,
  ...over,
});
const TABLES = [
  { id: "t1", ownerId: null, name: "Companies", primitive: false, parentFieldId: null, parentRequired: false, managersOnly: false },
  { id: "t2", ownerId: null, name: "Contacts", primitive: true, parentFieldId: "f11", parentRequired: true, managersOnly: false },
];
const FIELDS = [
  field("f1", "t1", 0),
  field("f2", "t1", 1, { type: "long-text" }),
  field("f3", "t1", 2, { type: "number" }),
  field("f4", "t1", 3, { type: "checkbox" }),
  field("f5", "t1", 4, { type: "date" }),
  field("f6", "t1", 5, { type: "url" }),
  field("f7", "t1", 6, { type: "attachment" }),
  field("f8", "t1", 7, { type: "single-select", choices: [{ id: "c1", label: "Active" }] }),
  field("f9", "t1", 8, { type: "reference", referencesTableId: "t2" }),
  field("f10", "t2", 0),
  field("f11", "t2", 1, { type: "reference", referencesTableId: "t1" }),
];
const TIMES = { ownerId: null, createdAt: "2026-01-02T03:04:05.123456Z", updatedAt: "2026-02-03T04:05:06.789Z", version: 1 };
const ROWS: ArchiveRow[] = [
  {
    id: "r1",
    tableId: "t1",
    ...TIMES,
    cells: { f1: "Acme", f2: "Two\nlines 🎉", f3: -1.5, f4: true, f5: "2026-02-28", f6: "https://example.com/a", f7: ["a1", "a2"], f8: "c1", f9: "r3" },
  },
  { id: "r2", tableId: "t1", ...TIMES, cells: { f1: null } },
  { id: "r3", tableId: "t2", ...TIMES, cells: { f10: "Main contact", f11: "r1" } },
];
// The first is longer than several of age's pieces, so the archive has a middle.
const FILES = [
  {
    id: "a1",
    ownerId: null,
    jobId: null,
    name: "../logo.png",
    mediaType: "image/png" as const,
    size: 300_001,
    bytes: new Uint8Array(300_001).map((_, n) => (n < 8 ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][n]! : n * 7)),
  },
  { id: "a2", ownerId: null, jobId: null, name: "empty.txt", mediaType: "application/octet-stream" as const, size: 0, bytes: new Uint8Array() },
];
const model = (): ArchiveModel => ({
  workspace: "Acme",
  address: "https://dispand.example.com",
  tables: TABLES,
  fields: FIELDS,
  rows: again(ROWS),
  files: FILES.map((f) => ({ ...f, bytes: again([f.bytes]) })),
});
const sealed = (lock: ArchiveLock) => bytesOf(sealArchive(lock, dir, (out) => writeArchive(out, model(), "dispand 0.1.0")));

async function problems(bytes: Uint8Array | AsyncIterable<Uint8Array>, key: ArchiveKey): Promise<Message[]> {
  const archive = await openArchive(bytes instanceof Uint8Array ? each([bytes]) : bytes, key, dir, ROOM);
  try {
    const read = await readArchive(archive);
    if (read.ok) throw new Error("the archive was accepted");
    for (const p of read.problems)
      for (const language of ["en", "fr"] as const) expect(rendered(language, p.key, p.values)).not.toMatch(/undefined|{{|archive\.\w/);
    return read.problems;
  } finally {
    await archive.close();
  }
}

test("a workspace reads back as written through the encrypted container, with a passphrase and with a move's key", async () => {
  expect(new Set(FIELDS.map((f) => f.type))).toEqual(new Set(FIELD_TYPES));
  const { identity, recipient } = await moveKey();
  for (const [lock, key] of [
    [PASSPHRASE, PASSPHRASE],
    [{ recipient }, { identity }],
  ] as const) {
    const bytes = await sealed(lock);
    expect(Buffer.from(bytes).toString("latin1")).not.toMatch(/Acme|manifest|ustar/);
    const archive = await openArchive(each([bytes]), key, dir, ROOM);
    const read = await readArchive(archive);
    if (!read.ok) throw new Error(JSON.stringify(read.problems));
    expect(read.model).toMatchObject({ workspace: "Acme" });
    expect([await all(read.model.tables), await all(read.model.fields)]).toEqual([TABLES, FIELDS]);
    expect(await all(read.model.rows)).toEqual(ROWS);
    // In another order than the container's, and twice.
    const files = await all(read.model.files);
    for (const at of [1, 0, 0]) expect(await bytesOf(files[at]!.bytes)).toEqual(FILES[at]!.bytes);
    await archive.close();
  }
});

test("an archive written with age 0.3.1 still opens: with its passphrase, and with its move's X25519 key", async () => {
  // Sealed by this code on age-encryption 0.3.1 (`fixtures/`): a test key, which opens nothing else (a gitleaks false positive).
  // nosemgrep
  const identity = "AGE-SECRET-KEY-13ZX9C4MWDE9KAAQA6GQSGF2VEAJMDET6HQGN4GSJEF4GS3822ZJSGWRQ9T";
  for (const [name, key] of [
    ["age-0.3.1-passphrase.age", PASSPHRASE],
    ["age-0.3.1-move.age", { identity }],
  ] as const) {
    const archive = await openArchive(each([await readFile(join(import.meta.dirname, "fixtures", name))]), key, dir, ROOM);
    const read = await readArchive(archive);
    if (!read.ok) throw new Error(JSON.stringify(read.problems));
    expect(read.model).toMatchObject({ workspace: "Acme" });
    expect(await all(read.model.rows)).toMatchObject([{ id: "r1", cells: { f1: "Acme" } }]);
    await archive.close();
  }
});

test("what waits on disk, while writing and while reading, is encrypted", async () => {
  const secret = "a-secret-in-a-row";
  async function onDisk() {
    const folder = (await readdir(dir)).find((name) => name.startsWith("archive-"))!;
    const files = await readdir(join(dir, folder));
    return Promise.all(
      files.map(async (name) => ({ name, bytes: await readFile(join(dir, folder, name)), mode: (await stat(join(dir, folder, name))).mode & 0o777 })),
    );
  }
  const { identity, recipient } = await moveKey();
  let seen = 0;
  const check = async () => {
    for (const { name, bytes, mode } of await onDisk()) {
      seen++;
      expect(name).toMatch(/^\d+$/);
      expect(mode).toBe(0o600);
      expect(bytes.toString("latin1")).not.toContain(secret);
    }
  };
  async function* rows(): AsyncGenerator<ArchiveRow> {
    for (let n = 1; n <= 3_000; n++) yield { id: `r${n}`, tableId: "t1", ...TIMES, cells: { f1: `${secret} ${"x".repeat(100)}` } };
    await check();
  }
  const bytes = await bytesOf(
    sealArchive({ recipient }, dir, (out) =>
      writeArchive(out, { ...model(), tables: [TABLES[0]!], fields: [FIELDS[0]!], rows: { [Symbol.asyncIterator]: rows }, files: [] }, "dispand 0.1.0"),
    ),
  );
  expect(seen).toBeGreaterThan(0);
  seen = 0;
  const archive = await openArchive(each([bytes]), { identity }, dir, ROOM);
  expect((await readArchive(archive)).ok).toBe(true);
  await check();
  // The manifest, the README and an entry per kind.
  expect(seen).toBe(2 + KINDS.length);
  await archive.close();
});

test("a passphrase is the same however its accents were typed", async () => {
  const archive = await openArchive(each([await sealed({ passphrase: "caf\u00e9" })]), { passphrase: "cafe\u0301" }, dir, ROOM);
  expect((await readArchive(archive)).ok).toBe(true);
  await archive.close();
});

test("a writer or a source that fails gives its own error, and a reader that stops early ends the writing", async () => {
  const { identity, recipient } = await moveKey();
  const broken = new Error("the database went away");
  await expect(bytesOf(sealArchive({ recipient }, dir, () => Promise.reject(broken)))).rejects.toBe(broken);
  const bytes = await sealed({ recipient });
  async function* cut() {
    yield bytes.subarray(0, 200_000);
    throw broken;
  }
  await expect(problems(cut(), { identity })).rejects.toBe(broken);
  for await (const _ of sealArchive({ recipient }, dir, (out) => writeArchive(out, model(), "dispand 0.1.0"))) break;
  // A disk that fails is no problem of the archive's.
  const archive = await openArchive(each([bytes]), { identity }, dir, ROOM);
  await archive.close();
  await expect(readArchive(archive)).rejects.toMatchObject({ code: "ENOENT" });
});

test("a file that changes while it is exported ends the export with its name; what was given by then is refused as cut short, and another export works", async () => {
  const { identity, recipient } = await moveKey();
  const files = (model().files as ArchiveFile[]).map((f) => (f.id === "a1" ? { ...f, bytes: again([FILES[0]!.bytes, new Uint8Array(1)]) } : f));
  const given: Uint8Array[] = [];
  const exporting = async (changed: ArchiveModel["files"]) => {
    given.length = 0;
    for await (const chunk of sealArchive({ recipient }, dir, (out) => writeArchive(out, { ...model(), files: changed }, "dispand 0.1.0"))) given.push(chunk);
  };
  await expect(exporting(files)).rejects.toMatchObject({ say: { key: "archive.size", values: { entry: "files/a1" } } });
  expect(given.length).toBeGreaterThan(0);
  expect(await problems(Buffer.concat(given), { identity })).toEqual([{ key: "archive.cutShort" }]);
  await exporting(model().files);
  const archive = await openArchive(each([Buffer.concat(given)]), { identity }, dir, ROOM);
  expect((await readArchive(archive)).ok).toBe(true);
  await archive.close();
});

test("a wrong passphrase and a wrong key each say so", async () => {
  const wrong = await problems(await sealed(PASSPHRASE), { passphrase: "another" });
  expect(wrong).toEqual([{ key: "archive.wrongPassphrase" }]);
  expect(english(wrong[0]!.key)).toBe("This passphrase doesn't open this file.");
  const bytes = await sealed({ recipient: (await moveKey()).recipient });
  expect(await problems(bytes, { identity: (await moveKey()).identity })).toEqual([{ key: "archive.wrongKey" }]);
  expect(await problems(bytes, PASSPHRASE)).toEqual([{ key: "archive.wrongPassphrase" }]);
});

test("a file cut short, one with a changed byte and one that isn't an archive each say so", async () => {
  const { identity, recipient } = await moveKey();
  const bytes = await sealed({ recipient });
  const header = Buffer.from(bytes).indexOf("\n--- ") + 49;
  const piece = 64 * 1024 + 16;
  // Within a piece, by one byte, and exactly between two pieces.
  for (const length of [200_000, bytes.length - 1, header + 16 + 2 * piece]) {
    expect(await problems(bytes.subarray(0, length), { identity })).toEqual([{ key: "archive.cutShort" }]);
  }
  // In every piece but the last.
  for (const at of [header + 16, bytes.length >> 1, header + 16 + 4 * piece - 1]) {
    const changed = bytes.slice();
    changed[at]! ^= 1;
    expect(await problems(changed, { identity })).toEqual([{ key: "archive.damaged" }]);
  }
  const head = bytes.slice();
  head[header - 10]! ^= 1;
  // A key share that no key pair has, which the curve's own code refuses.
  const weak = Buffer.from(
    Buffer.from(bytes)
      .toString("latin1")
      .replace(/X25519 \S+/, `X25519 ${"A".repeat(43)}`),
    "latin1",
  );
  for (const other of [head, weak, new Uint8Array(), new TextEncoder().encode("PK\u0003\u0004 not an archive\n"), bytes.subarray(0, 100)]) {
    expect(await problems(other, { identity })).toEqual([{ key: "archive.notArchive" }]);
  }
});

test("a header that never ends is refused without being held", async () => {
  let read = 0;
  async function* endless() {
    for (;;) {
      read += 65_536;
      yield new Uint8Array(65_536).fill(65);
    }
  }
  expect(await problems(endless(), PASSPHRASE)).toEqual([{ key: "archive.notArchive" }]);
  expect(read).toBeLessThan(2 * 1024 * 1024);
});

test("a passphrase work factor over the cap is refused before any work", async () => {
  const text = Buffer.from(await sealed(PASSPHRASE)).toString("latin1");
  expect(text).toContain(` ${SCRYPT_LOG_N}\n`);
  for (const logN of [SCRYPT_LOG_N + 1, 20, 30, 99999]) {
    const started = performance.now();
    expect(await problems(Buffer.from(text.replace(` ${SCRYPT_LOG_N}\n`, ` ${logN}\n`), "latin1"), PASSPHRASE)).toEqual([{ key: "archive.workFactor" }]);
    expect(performance.now() - started).toBeLessThan(200);
  }
});

test("a passphrase file opens both ways: the library's opens here, and ours with the library", async () => {
  const encrypter = new Encrypter();
  encrypter.setPassphrase(PASSPHRASE.passphrase);
  const theirs = await encrypter.encrypt(await tarOf({ name: "files/a1" }));
  const archive = await openArchive(each([theirs]), PASSPHRASE, dir, ROOM);
  expect(await all(archive.entries())).toEqual([{ name: "files/a1", size: 1 }]);
  expect(Buffer.from(await bytesOf(archive.open("files/a1"))).toString()).toBe("x");
  await archive.close();
  expect(await problems(theirs, { passphrase: "another" })).toEqual([{ key: "archive.wrongPassphrase" }]);

  const decrypter = new Decrypter();
  decrypter.addPassphrase(PASSPHRASE.passphrase);
  const tar = await decrypter.decrypt(await sealed(PASSPHRASE));
  expect(Buffer.from(tar.subarray(257, 262)).toString()).toBe("ustar");
});

/** A tar header and its body, by hand: what the packer wouldn't write. */
function raw(name: string, size: string, body = "", type = "0"): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0);
  block.write("0000644\0", 100);
  block.write(size, 124, "latin1");
  block.write("        ", 148);
  block.write(type, 156);
  block.write("ustar\0" + "00", 257);
  block.write(
    `${block
      .reduce((n, byte) => n + byte, 0)
      .toString(8)
      .padStart(6, "0")}\0 `,
    148,
  );
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  padded.write(body);
  return Buffer.concat([block, padded]);
}
const octal = (n: number) => n.toString(8).padStart(11, "0");
const END = Buffer.alloc(1024);
async function tarOf(...entries: (Partial<Header> & { name: string })[]): Promise<Buffer> {
  const tar = pack();
  for (const entry of entries)
    if (!entry.type || entry.type === "file") tar.entry(entry, "x");
    else tar.entry(entry);
  tar.finalize();
  return Buffer.concat((await all(tar)) as Uint8Array[]);
}

/** The problems of a tar, encrypted as it should be. */
async function refused(tar: Uint8Array): Promise<Message[]> {
  const { identity, recipient } = await moveKey();
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  return problems(await encrypter.encrypt(tar), { identity });
}

test("a tar made to harm, encrypted as it should be, is refused at the entry it lies about", async () => {
  const entryType = (entry: string) => [{ key: "archive.entryType", values: { entry } }];
  const entryName = (entry: string) => [{ key: "archive.entryName", values: { entry } }];
  expect(await refused(await tarOf({ name: "files/a1", type: "symlink", linkname: "/etc/passwd" }))).toEqual(entryType("files/a1"));
  expect(await refused(await tarOf({ name: "files/a1", type: "link", linkname: "README.txt" }))).toEqual(entryType("files/a1"));
  expect(await refused(await tarOf({ name: "files", type: "directory" }))).toEqual(entryType("files"));
  expect(await refused(await tarOf({ name: "files/a1", type: "character-device" }))).toEqual(entryType("files/a1"));
  // A type tar-stream doesn't know (GNU's sparse file).
  expect(await refused(Buffer.concat([raw("files/a1", octal(1), "x", "S"), END]))).toEqual(entryType("files/a1"));
  expect(await refused(await tarOf({ name: "../x" }))).toEqual(entryName("../x"));
  expect(await refused(await tarOf({ name: "/etc/passwd" }))).toEqual(entryName("/etc/passwd"));
  expect(await refused(await tarOf({ name: "README.txt" }, { name: "README.txt" }))).toEqual([{ key: "archive.twice", values: { record: "README.txt" } }]);

  // Larger than declared: what is over is read as the next header.
  expect(await refused(Buffer.concat([raw("files/a1", octal(1), "x".repeat(2_000)), END]))).toEqual([{ key: "archive.container" }]);
  // Smaller than declared: the tar ends within it.
  expect(await refused(raw("files/a1", octal(5_000), "x"))).toEqual([{ key: "archive.container" }]);
  const huge = (entry: string, max: number) => [{ key: "archive.tooLarge", values: { entry, max } }];
  // Whatever its size, an entry of records is read a line at a time: it is held to the room its reader has on disk.
  expect(await refused(raw("workspace/rows.jsonl", octal(ROOM + 1)))).toEqual([{ key: "archive.tooLargeInAll", values: { max: ROOM } }]);
  expect(await refused(raw("files/a1", "77777777777"))).toEqual(huge("files/a1", 11 * 1024 * 1024));
  expect(await refused(raw("manifest.json", octal(MAX_MANIFEST_BYTES + 1)))).toEqual(huge("manifest.json", MAX_MANIFEST_BYTES));

  // GNU's long name, then an extended header's name, size and a global one's: each over a harmless plain header.
  const plain = raw("files/a1", octal(1), "x");
  expect(await refused(Buffer.concat([raw("././@LongLink", octal(5), "../x\0", "L"), plain, END]))).toEqual(entryName("../x"));
  expect(await refused(Buffer.concat([raw("pax", octal(13), "13 path=../x\n", "x"), plain, END]))).toEqual(entryType("../x"));
  expect(await refused(Buffer.concat([raw("pax", octal(10), "10 size=9\n", "x"), plain, END]))).toEqual(entryType("files/a1"));
  expect(await refused(Buffer.concat([raw("pax", octal(13), "13 path=../x\n", "g"), raw("pax", octal(8), "8 a=bcd\n", "x"), plain, END]))).toEqual(
    entryType("../x"),
  );
  // The manifest is missing: a global header alone changed nothing.
  expect(await refused(Buffer.concat([raw("pax", octal(13), "13 path=../x\n", "g"), plain, END]))).toEqual([
    { key: "archive.missing", values: { entry: "manifest.json" } },
  ]);
});

const zeros = "\0".repeat(11);
/** Sizes the tar library reads as no number, or as less than zero: a first byte that is neither octal nor one of base-256's two, a negative, and no digits. */
const UNREADABLE = [`\x81${zeros}`, `\xc0${zeros}`, `\xfe${zeros}`, "\xff".repeat(12), "zzzzzzzzzzz"];
/** Past the safe integers. */
const ENDLESS = `\x80${"\xff".repeat(11)}`;

test("an entry whose size is no whole number is refused", async () => {
  for (const size of [...UNREADABLE, ENDLESS])
    expect(await refused(Buffer.concat([raw("files/a1", size, "x"), raw("files/a2", octal(1), "x"), END]))).toEqual([{ key: "archive.container" }]);
});

test("an extended header whose size can't be read counts as empty: a body is refused as the next header, and with none the next entry is listed", async () => {
  const { identity, recipient } = await moveKey();
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  const next = raw("files/a2", octal(512), "x".repeat(512));
  for (const type of ["x", "g", "L", "K"]) {
    for (const size of UNREADABLE) {
      expect(await refused(Buffer.concat([raw("files/a1", size, "x", type), next, END]))).toEqual([{ key: "archive.container" }]);
      const archive = await openArchive(each([await encrypter.encrypt(Buffer.concat([raw("files/a1", size, "", type), next, END]))]), { identity }, dir, ROOM);
      expect(await all(archive.entries())).toEqual([{ name: "files/a2", size: 512 }]);
      expect(Buffer.from(await bytesOf(archive.open("files/a2"))).toString()).toBe("x".repeat(512));
      await archive.close();
    }
    // One that can be read, but over what the library takes.
    expect(await refused(Buffer.concat([raw("files/a1", ENDLESS, "", type), next, END]))).toEqual([{ key: "archive.container" }]);
  }
});

/** The longest the event loop was held while `work` ran, in ms. */
/** How much slower the code runs here: CI's unit jobs measure coverage (`vitest.config.ts`), which about doubles it. */
const SLOWER = process.env.CI && !process.env.DISPAND_TEST_DATABASE_URL ? 2 : 1;

async function longestBlock(work: () => Promise<void>): Promise<number> {
  let longest = 0;
  let last = performance.now();
  const turn = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  };
  const timer = setInterval(turn, 1);
  await work();
  turn();
  clearInterval(timer);
  return longest;
}

/** An extended header's records, each a key of its own and no value. */
function paxKeys(bytes: number): string {
  const records: string[] = [];
  for (let n = 0, length = 0; length < bytes - 12; n++) {
    const key = n.toString(36);
    // The record's length counts its own digits.
    const size = key.length + 4 + (key.length > 5 ? 1 : 0);
    records.push(`${size} ${key}=\n`);
    length += size;
  }
  return records.join("");
}

test("extended headers are refused before they hold the event loop for half a second", async () => {
  const pax = raw("pax", octal(8), "8 a=bcd\n", "x");
  // A global header at the library's own ceiling, then the costliest one that fits this reader's.
  for (const [bytes, count] of [
    [4 * 1024 * 1024, 40],
    [120_000, 5_000],
  ] as const) {
    const keys = paxKeys(bytes);
    const tar = Buffer.concat([raw("pax", octal(keys.length), keys, "g"), ...Array<Buffer>(count).fill(pax), END]);
    const longest = await longestBlock(async () => expect(await refused(tar)).toEqual([{ key: "archive.container" }]));
    expect(longest).toBeLessThan(500 * SLOWER);
  }
});

test("an age header full of recipients is refused before it holds the event loop for 300 ms", async () => {
  // In one buffer, just under what the reader takes of a header, and with no end.
  const header = Buffer.from("age-encryption.org/v1\n" + "-> a\n\n".repeat(174_000));
  const longest = await longestBlock(async () => expect(await problems(header, PASSPHRASE)).toEqual([{ key: "archive.notArchive" }]));
  expect(longest).toBeLessThan(300 * SLOWER);
});

test("an archive of many small files is read, though most of it is their headers", async () => {
  const { identity, recipient } = await moveKey();
  const names = Array.from({ length: 1_000 }, (_, n) => `files/a${n + 1}`);
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  const tar = Buffer.concat([...names.map((name, n) => raw(name, octal(n % 2), "x".repeat(n % 2))), END]);
  const archive = await openArchive(each([await encrypter.encrypt(tar)]), { identity }, dir, ROOM);
  expect((await all(archive.entries())).map((entry) => entry.name)).toEqual(names);
  await archive.close();
});

test("a file kept for reading holds less than 100 bytes of memory", async () => {
  // Buffers let go of are freed a moment after they are collected: what is held is the least of a few looks.
  const heap = async () => {
    let least = Infinity;
    for (let look = 0; look < 5; look++) {
      (globalThis as { gc?: () => void }).gc!();
      const { heapUsed, arrayBuffers } = process.memoryUsage();
      least = Math.min(least, heapUsed + arrayBuffers);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return least;
  };
  const { identity, recipient } = await moveKey();
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  const count = 5_000;
  const tar = Buffer.concat([...Array.from({ length: count }, (_, n) => raw(`files/a${n + 1}`, octal(1), "x")), END]);
  const source = await encrypter.encrypt(tar);
  const before = await heap();
  const archive = await openArchive(each([source]), { identity }, dir, ROOM);
  let n = 0;
  for await (const _ of archive.entries()) n++;
  const perEntry = ((await heap()) - before) / count;
  await archive.close();
  expect(n).toBe(count);
  expect(perEntry).toBeLessThan(100);
});

test.for([
  ["checked", 1],
  ["written", 2],
] as const)("an export cancelled while its rows are %s stops reading them, and leaves nothing on disk", async ([, at]) => {
  const { recipient } = await moveKey();
  const cancel = new AbortController();
  let read = 0;
  let pass = 0;
  async function* rows(): AsyncGenerator<ArchiveRow> {
    const now = ++pass;
    for (let n = 1; n <= (now < at ? 6_000 : 300_000); n++) {
      if (now === at && n === 5_005) {
        cancel.abort();
        out.destroy();
      }
      read = n;
      yield { id: `r${n}`, tableId: "t1", ...TIMES, cells: { f1: "x".repeat(1_000) } };
    }
  }
  const out = Readable.from(
    sealArchive(
      { recipient },
      dir,
      (entries) =>
        writeArchive(
          entries,
          { ...model(), tables: [TABLES[0]!], fields: [FIELDS[0]!], rows: { [Symbol.asyncIterator]: rows }, files: [] },
          "dispand 0.1.0",
          cancel.signal,
        ),
      cancel.signal,
    ),
  );
  const closed = once(out, "close");
  out.resume();
  await closed;
  // `close` says the stream is gone, not that the generator behind it has cleaned up.
  await vi.waitFor(async () => expect(await readdir(dir)).toEqual([]), { timeout: 30_000 });
  expect(pass).toBe(at);
  expect(read).toBeGreaterThanOrEqual(5_005);
  expect(read).toBeLessThan(5_005 + 500);
});

// Its bound is on memory, not time: 200 MB through the cipher, with a collection every 10,000 rows, takes minutes on a busy runner.
test("100,000 rows and some files go through a file on disk with bounded memory", async () => {
  const gc = (globalThis as { gc?: () => void }).gc!;
  const used = () => {
    gc();
    const { heapUsed, arrayBuffers } = process.memoryUsage();
    return heapUsed + arrayBuffers;
  };
  const count = 100_000;
  const before = used();
  let peak = 0;
  const sample = (n: number) => {
    if (n % 10_000 === 0) peak = Math.max(peak, used() - before);
  };
  // About 200 MB of rows in all.
  const filler = "x".repeat(2_000);
  async function* rows(): AsyncGenerator<ArchiveRow> {
    for (let n = 1; n <= count; n++) {
      sample(n);
      yield { id: `r${n}`, tableId: "t1", ...TIMES, cells: { f1: `${n} ${filler}` } };
    }
  }
  const megabyte = new Uint8Array(1024 * 1024);
  const { identity, recipient } = await moveKey();
  const path = join(dir, "acme.dispand");
  const files = [1, 2, 3].map((n) => ({
    id: `a${n}`,
    ownerId: null,
    jobId: null,
    name: "b",
    mediaType: "application/octet-stream" as const,
    size: 5 * megabyte.length,
    bytes: each(Array<Uint8Array>(5).fill(megabyte)),
  }));
  await pipeline(
    sealArchive({ recipient }, dir, (out) =>
      writeArchive(
        out,
        {
          workspace: "Acme",
          address: "https://dispand.example.com",
          tables: [TABLES[0]!],
          fields: [FIELDS[0]!],
          rows: { [Symbol.asyncIterator]: rows },
          files,
        },
        "dispand 0.1.0",
      ),
    ),
    async function* (bytes: AsyncIterable<Uint8Array>) {
      let n = 0;
      for await (const chunk of bytes) {
        sample(++n * 500);
        yield chunk;
      }
    },
    createWriteStream(path),
  );
  expect((await stat(path)).size).toBeGreaterThan(200_000_000);
  const archive = await openArchive(createReadStream(path), { identity }, dir, ROOM);
  const read = await readArchive(archive);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  let n = 0;
  for await (const row of read.model.rows) {
    sample(++n);
    if (row.id !== `r${n}`) throw new Error(`${row.id} at ${n}`);
  }
  expect(n).toBe(count);
  for await (const file of read.model.files) for await (const _ of file.bytes);
  await archive.close();
  expect(peak).toBeLessThan(80 * 1024 * 1024);
});
