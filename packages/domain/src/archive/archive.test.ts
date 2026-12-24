import { createHash } from "node:crypto";
import { getHeapStatistics } from "node:v8";
import { call } from "@orpc/server";
import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { expect, test } from "vitest";
import { CELL_LIMITS, FIELD_TYPES, MAX_CHOICES, MAX_FIELDS, MAX_FILE_NAME } from "../data/fields.ts";
import { orderOf } from "../data/rows.ts";
import { rows as rowsTable } from "../db/schema.ts";
import { english, type Message, SayError } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, testDb } from "../runners/test-support.ts";
import { oneLine } from "../text.ts";
import { type MemoryArchive, memoryArchive } from "./entries.ts";
import {
  type ArchiveField,
  type ArchiveModel,
  type ArchiveRow,
  checkCells,
  FORMAT,
  MAX_ALL_FIELDS,
  MAX_ENTRIES,
  MAX_ENTRY_BYTES,
  MAX_LINE_BYTES,
  MAX_LINE_LISTS,
  MAX_MANIFEST_BYTES,
  MAX_ROWS,
  MAX_TABLES,
  MAX_TOTAL_BYTES,
  maxBytes,
  TableRecord,
} from "./format.ts";
import { readArchive } from "./read.ts";
import { upgraded, UPGRADES } from "./upgrades.ts";
import { writeArchive } from "./write.ts";

async function* each<T>(items: T[]): AsyncGenerator<T> {
  yield* items;
}

async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
  const found: T[] = [];
  for await (const item of items) found.push(item);
  return found;
}

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

const field = (id: string, tableId: string, position: number, over: Partial<ArchiveField> = {}): ArchiveField => ({
  id,
  tableId,
  name: `Field ${id}`,
  type: "text",
  choices: [],
  position,
  referencesTableId: null,
  ...over,
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const TABLES = [
  { id: "t1", name: "Companies", primitive: false, parentFieldId: null, parentRequired: false },
  // Each contact belongs to a company: nested under it by its reference field.
  { id: "t2", name: "Contacts", primitive: true, parentFieldId: "f11", parentRequired: true },
];
const FIELDS = [
  field("f1", "t1", 0, { name: "Name" }),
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
/** When a row was made and last changed: its first record gives both. */
const TIMES = { createdAt: "2026-01-02T03:04:05.123456Z", updatedAt: "2026-02-03T04:05:06.789Z" };
const ROWS: ArchiveRow[] = [
  {
    id: "r1",
    tableId: "t1",
    ...TIMES,
    // Its main contact comes later in the archive.
    cells: {
      f1: "Acme",
      f2: "Two\nlines, “quoted” 🎉",
      f3: -1.5,
      f4: true,
      f5: "2026-02-28",
      f6: "https://example.com/a",
      f7: ["a1", "a2"],
      f8: "c1",
      f9: "r3",
    },
  },
  { id: "r2", tableId: "t1", ...TIMES, cells: { f1: null, f3: null, f7: null, f9: null } },
  { id: "r3", tableId: "t2", ...TIMES, cells: { f10: "Main contact", f11: "r1" } },
  { id: "r4", tableId: "t1", ...TIMES, cells: {} },
];
const FILES = [
  { id: "a1", name: "../logo.png", mediaType: "image/png" as const, size: PNG.length, bytes: PNG },
  { id: "a2", name: "empty.txt", mediaType: "application/octet-stream" as const, size: 0, bytes: new Uint8Array() },
];

const model = (over: Partial<ArchiveModel> = {}): ArchiveModel => ({
  workspace: "Acme",
  tables: TABLES,
  fields: FIELDS,
  rows: each(ROWS),
  files: FILES.map((f) => ({ ...f, bytes: each([f.bytes]) })),
  ...over,
});

async function written(over: Partial<ArchiveModel> = {}): Promise<MemoryArchive> {
  const archive = memoryArchive();
  await writeArchive(archive, model(over), "dispand 0.1.0");
  return archive;
}

/** An archive of these tables and fields alone, as anyone could write one: the writer refuses what the reader does. */
async function forged(tables: object[], fields: object[]): Promise<MemoryArchive> {
  const archive = await written({ tables: [], fields: [], rows: each([]), files: [] });
  for (const [kind, records] of Object.entries({ tables, fields })) {
    forge(archive, `workspace/${kind}.jsonl`, () => records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  }
  return archive;
}

type Manifest = { format: number; counts: Record<string, number>; entries: { name: string; size: number; sha256: string }[] };
const manifestOf = (archive: MemoryArchive) => JSON.parse(decode(archive.bytes.get("manifest.json"))) as Manifest;
function editManifest(archive: MemoryArchive, edit: (manifest: Manifest) => void) {
  const manifest = manifestOf(archive);
  edit(manifest);
  archive.bytes.set("manifest.json", encode(JSON.stringify(manifest)));
}

/** Changes an entry's text and makes the manifest agree with it, as someone building a hostile archive would. */
function forge(archive: MemoryArchive, name: string, edit: (text: string) => string) {
  const bytes = encode(edit(decode(archive.bytes.get(name))));
  archive.bytes.set(name, bytes);
  editManifest(archive, (m) => {
    const entry = m.entries.find((e) => e.name === name)!;
    entry.size = bytes.length;
    entry.sha256 = createHash("sha256").update(bytes).digest("hex");
    const kind = /^workspace\/(\w+)\.jsonl$/.exec(name)?.[1];
    if (kind) m.counts[kind] = decode(bytes).split("\n").length - 1;
  });
}
/** Changes one record, found by its id, in a kind's entry. */
const forgeRecord = (archive: MemoryArchive, kind: string, id: string, edit: (record: Record<string, unknown> & { cells: Record<string, unknown> }) => void) =>
  forge(archive, `workspace/${kind}.jsonl`, (text) =>
    text.replace(new RegExp(`^{"id":"${id}",.*$`, "m"), (line) => {
      const record = JSON.parse(line) as Parameters<typeof edit>[0];
      edit(record);
      return JSON.stringify(record);
    }),
  );

async function problems(archive: MemoryArchive): Promise<Message[]> {
  const read = await readArchive(archive);
  if (read.ok) throw new Error("the archive was accepted");
  // Every problem renders with all its values.
  for (const p of read.problems) expect(english(p.key, p.values)).not.toMatch(/undefined|{{|“”/);
  return read.problems;
}

test("a workspace's tables, fields, rows and files read back as written", async () => {
  expect(new Set(FIELDS.map((f) => f.type))).toEqual(new Set(FIELD_TYPES));
  const read = await readArchive(await written());
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  expect(read.model.workspace).toBe("Acme");
  expect(read.model.tables).toEqual(TABLES);
  expect(read.model.fields).toEqual(FIELDS);
  expect(await all(read.model.rows)).toEqual(ROWS);
  const files = await Promise.all(read.model.files.map(async (f) => ({ ...f, bytes: new Uint8Array(Buffer.concat(await all(f.bytes))) })));
  expect(files).toEqual(FILES);
});

test("a table's rows keep their times and their order", async () => {
  const context = await ownerContext();
  const { db } = context;
  const table = await call(router.tables.create, { name: "Times" }, { context });
  const create = (rows: [id: string, createdAt: string, updatedAt: string][]) =>
    db.insert(rowsTable).values(
      rows.map(([id, createdAt, updatedAt]) => ({
        id,
        tableId: table.id,
        createdAt: sql`${createdAt}::timestamptz`,
        updatedAt: sql`${updatedAt}::timestamptz`,
      })),
    );
  const iso = (time: AnyPgColumn) => sql<string>`to_char(${time} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  const times = () =>
    db
      .select({ createdAt: iso(rowsTable.createdAt), updatedAt: iso(rowsTable.updatedAt) })
      .from(rowsTable)
      .orderBy(...orderOf([], []));
  // Made in one millisecond, a microsecond apart, the first of them with the last id.
  await create([
    ["row_a", "2026-03-04T05:06:07.123457Z", "2026-03-04T05:06:08Z"],
    ["row_b", "2026-03-05T00:00:00Z", "2026-03-06T00:00:00Z"],
    ["row_c", "2026-03-04T05:06:07.123456Z", "2026-03-07T00:00:00.5Z"],
  ]);
  const made = await times();
  expect(made.map((r) => r.createdAt)).toEqual(["2026-03-04T05:06:07.123456Z", "2026-03-04T05:06:07.123457Z", "2026-03-05T00:00:00.000000Z"]);
  const rows = made.map((r, i) => ({ id: `r${i + 1}`, tableId: "t1", ...r, cells: {} }));
  const read = await readArchive(await written({ tables: [TABLES[0]!], fields: [field("f1", "t1", 0)], rows: each(rows), files: [] }));
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const loaded = await all(read.model.rows);
  expect(loaded).toEqual(rows);
  await db.delete(rowsTable);
  // Whatever ids the rows get.
  await create(loaded.map((r, i) => [`row_${9 - i}`, r.createdAt, r.updatedAt]));
  expect(await times()).toEqual(made);
});

test("a row's times are ones the database stores, on its first part and no other", async () => {
  for (const at of ["createdAt", "updatedAt"]) {
    for (const time of [
      undefined,
      null,
      1767322000000,
      "yesterday",
      "2026-02-30T00:00:00Z",
      "2026-01-02T03:04:05",
      "0000-01-01T00:00:00Z",
      "0999-12-31T23:59:59Z",
      `2026-01-02T03:04:05.${"1".repeat(200)}Z`,
    ]) {
      const archive = await written();
      forgeRecord(archive, "rows", "r4", (r) => (r[at] = time));
      expect(await problems(archive), String(time)).toEqual([{ key: "archive.record", values: { record: "r4", at } }]);
      const rows = each([{ ...ROWS[3]!, [at]: time }]);
      await expect(written({ rows })).rejects.toMatchObject({ say: { key: "archive.record", values: { record: "r4", at } } });
    }
    const again = await written();
    forge(again, "workspace/rows.jsonl", (text) =>
      text.replace(/^{"id":"r4".*$/m, (line) => {
        const row = JSON.parse(line) as object;
        const parts = [
          { ...row, cells: { f1: "a" }, more: true },
          { id: "r4", tableId: "t1", [at]: TIMES.createdAt, cells: { f3: 1 } },
        ];
        return parts.map((part) => JSON.stringify(part)).join("\n");
      }),
    );
    expect(await problems(again)).toEqual([{ key: "archive.record", values: { record: "r4", at } }]);
  }
});

test("an empty workspace reads back empty", async () => {
  const read = await readArchive(await written({ tables: [], fields: [], rows: each([]), files: [] }));
  expect(read).toMatchObject({ ok: true, model: { tables: [], fields: [], files: [] } });
});

test("the manifest comes last and lists every other entry with its size and hash", async () => {
  const archive = await written();
  const names = [...archive.bytes.keys()];
  expect(names.at(-1)).toBe("manifest.json");
  const manifest = manifestOf(archive);
  expect(manifest).toMatchObject({ format: 1, writtenBy: "dispand 0.1.0", workspace: "Acme", counts: { tables: 2, fields: 11, rows: 4, files: 2 } });
  expect(manifest.entries).toEqual(
    names.slice(0, -1).map((name) => {
      const bytes = archive.bytes.get(name)!;
      return { name, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    }),
  );
  expect(decode(archive.bytes.get("README.txt"))).toContain("no password, key or token");
});

test("properties a record doesn't have are never written", async () => {
  const extra = { ownerId: "user_secret", workspaceId: "ws_secret" };
  const archive = await written({
    tables: TABLES.map((t) => ({ ...t, ...extra })),
    fields: FIELDS.map((f) => ({ ...f, ...extra, choices: f.choices.map((c) => ({ ...c, ...extra })) })),
    rows: each(ROWS.map((r) => ({ ...r, ...extra }))),
    files: FILES.map((f) => ({ ...f, ...extra, bytes: each([f.bytes]) })),
  });
  for (const bytes of archive.bytes.values()) expect(decode(bytes)).not.toMatch(/ownerId|workspaceId|_secret/);
  expect((await readArchive(archive)).ok).toBe(true);
});

test("the writer refuses what the reader would refuse in a record: a database id, a cell of another type, a file of another size", async () => {
  await expect(written({ tables: [{ ...TABLES[0]!, id: "tbl_01JFZ3K8" }] })).rejects.toMatchObject({ say: { key: "archive.record" } });
  await expect(written({ rows: each([{ id: "r1", tableId: "t1", ...TIMES, cells: { f3: "12" } }]) })).rejects.toMatchObject({ say: { key: "archive.cell" } });
  await expect(written({ rows: each([]), files: [{ ...FILES[0]!, size: 3, bytes: each([PNG]) }] })).rejects.toMatchObject({ say: { key: "archive.size" } });
  await expect(written({ files: [FILES[1]!, FILES[1]!].map((f) => ({ ...f, bytes: each([f.bytes]) })) })).rejects.toMatchObject({
    say: { key: "archive.twice" },
  });
});

test("100,000 rows and their files stream through without being held", { timeout: 120_000 }, async () => {
  const gc = (globalThis as { gc?: () => void }).gc!;
  const count = 100_000;
  let peak = 0;
  gc();
  const before = process.memoryUsage().heapUsed;
  const sample = (n: number) => {
    if (n % 20_000 !== 0) return;
    gc();
    peak = Math.max(peak, process.memoryUsage().heapUsed - before);
  };
  // About 200 MB of rows in all; memory holds the ids only.
  const filler = "x".repeat(2_000);
  async function* rows(): AsyncGenerator<ArchiveRow> {
    for (let n = 1; n <= count; n++) {
      sample(n);
      yield { id: `r${n}`, tableId: "t1", ...TIMES, cells: { f1: `${n} ${filler}`, f9: n > 1 ? `r${n - 1}` : null } };
    }
  }
  const megabyte = new Uint8Array(1024 * 1024);
  const archive = await written({
    tables: [TABLES[0]!],
    fields: [field("f1", "t1", 0), field("f9", "t1", 1, { type: "reference", referencesTableId: "t1" })],
    rows: rows(),
    files: [1, 2, 3].map((n) => ({
      id: `a${n}`,
      name: "b",
      mediaType: "application/octet-stream",
      size: 5 * megabyte.length,
      bytes: each(Array(5).fill(megabyte)),
    })),
  });
  const read = await readArchive(archive);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  let n = 0;
  for await (const row of read.model.rows) {
    n++;
    sample(n);
    if (row.id !== `r${n}`) throw new Error(`${row.id} at ${n}`);
  }
  expect(n).toBe(count);
  expect(peak).toBeLessThan(50 * 1024 * 1024);
});

test("a changed byte in an entry is found by its hash", async () => {
  const archive = await written();
  const bytes = archive.bytes.get("files/a1")!.slice();
  bytes[3]! ^= 1;
  archive.bytes.set("files/a1", bytes);
  expect(await problems(archive)).toEqual([{ key: "archive.changed", values: { entry: "files/a1" } }]);
});

test("a missing entry is named, a kind's own included", async () => {
  const archive = await written();
  archive.bytes.delete("files/a2");
  expect(await problems(archive)).toEqual([{ key: "archive.missing", values: { entry: "files/a2" } }]);
  const noRows = await written();
  noRows.bytes.delete("workspace/rows.jsonl");
  editManifest(noRows, (m) => (m.entries = m.entries.filter((e) => e.name !== "workspace/rows.jsonl")));
  expect(await problems(noRows)).toEqual([{ key: "archive.missing", values: { entry: "workspace/rows.jsonl" } }]);
  expect(await problems(memoryArchive())).toEqual([{ key: "archive.missing", values: { entry: "manifest.json" } }]);
});

test("an entry the manifest doesn't list is refused", async () => {
  const archive = await written();
  archive.bytes.set("files/a9", PNG);
  expect(await problems(archive)).toEqual([{ key: "archive.unlisted", values: { entry: "files/a9" } }]);
});

test("an entry larger than declared is refused, and never read past its declared size", async () => {
  const archive = await written();
  archive.bytes.set("files/a1", new Uint8Array(100));
  expect(await problems(archive)).toEqual([{ key: "archive.size", values: { entry: "files/a1" } }]);
  // A container that lies about the size too: the stream is stopped.
  const lying = await written();
  let read = 0;
  const open = lying.open;
  lying.open = (name) =>
    name !== "files/a1"
      ? open(name)
      : (async function* () {
          for (; read < 1000; read++) yield new Uint8Array(1);
        })();
  expect(await problems(lying)).toEqual([{ key: "archive.size", values: { entry: "files/a1" } }]);
  expect(read).toBe(PNG.length);
});

test("a newer format says to update this install, whatever else it holds", async () => {
  const archive = await written();
  archive.bytes.set("manifest.json", encode(JSON.stringify({ format: FORMAT + 1, somethingNew: true })));
  const found = await problems(archive);
  expect(found).toEqual([{ key: "archive.newer", values: { format: FORMAT + 1, known: FORMAT } }]);
  expect(english(found[0]!.key, found[0]!.values)).toContain("Update this install");
});

test("an older format's manifest and records go through one step per format, oldest first", () => {
  // A step goes at the end of `UPGRADES` when `FORMAT` goes up by one: the step at 0 reads format 1 as format 2.
  expect(UPGRADES).toHaveLength(FORMAT - 1);
  const steps: typeof UPGRADES = [
    (kind, record) => (kind === "tables" ? { ...(record as object), label: "from 1" } : record),
    (kind, record) => (kind === "tables" ? { ...(record as object), label: `${(record as { label: string }).label}, from 2` } : record),
  ];
  expect(upgraded("tables", { id: "t1" }, 1, steps)).toEqual({ id: "t1", label: "from 1, from 2" });
  expect(upgraded("rows", { id: "r1" }, 1, steps)).toEqual({ id: "r1" });
  expect(upgraded("tables", { id: "t1", label: "x" }, 2, steps)).toEqual({ id: "t1", label: "x, from 2" });
});

test("a key or a record kind the format doesn't have is refused", async () => {
  const archive = await written();
  forgeRecord(archive, "tables", "t1", (t) => (t.ownerId = "u1"));
  expect(await problems(archive)).toEqual([{ key: "archive.unknownKey", values: { record: "t1", key: "ownerId" } }]);
  const kind = await written();
  editManifest(kind, (m) => (m.counts.agents = 1));
  expect(await problems(kind)).toEqual([{ key: "archive.unknownKey", values: { record: "manifest.json", key: "agents" } }]);
  const entry = await written();
  entry.bytes.set("workspace/agents.jsonl", new Uint8Array());
  editManifest(entry, (m) => m.entries.push({ name: "workspace/agents.jsonl", size: 0, sha256: createHash("sha256").digest("hex") }));
  expect(await problems(entry)).toEqual([{ key: "archive.entryName", values: { entry: "workspace/agents.jsonl" } }]);
  const proto = await written();
  forge(proto, "workspace/rows.jsonl", (text) => text.replace('"cells":{}', '"cells":{"__proto__":"x"}'));
  expect(await problems(proto)).toEqual([{ key: "archive.noField", values: { record: "r4", id: "__proto__" } }]);
  const protoKey = await written();
  forge(protoKey, "workspace/rows.jsonl", (text) => text.replace('"cells":{}', '"cells":{},"__proto__":{}'));
  expect(await problems(protoKey)).toEqual([{ key: "archive.unknownKey", values: { record: "r4", key: "__proto__" } }]);
});

test("an id used twice is refused, in every kind", async () => {
  for (const [kind, id] of [
    ["tables", "t2"],
    ["fields", "f10"],
    ["rows", "r4"],
    ["files", "a2"],
  ] as const) {
    const archive = await written();
    forge(archive, `workspace/${kind}.jsonl`, (text) => text + text.split("\n").find((l) => l.startsWith(`{"id":"${id}"`)) + "\n");
    expect(await problems(archive)).toContainEqual({ key: "archive.twice", values: { record: id } });
  }
});

test("a reference must name a row that is there, in the table its field refers to", async () => {
  const archive = await written();
  forgeRecord(archive, "rows", "r1", (r) => (r.cells.f9 = "r99"));
  expect(await problems(archive)).toEqual([{ key: "archive.noRow", values: { record: "r1", field: "Field f9", id: "r99" } }]);
  const wrong = await written();
  forgeRecord(wrong, "rows", "r1", (r) => (r.cells.f9 = "r2"));
  expect(await problems(wrong)).toEqual([{ key: "archive.otherTable", values: { record: "r1", field: "Field f9", id: "r2" } }]);
});

test("a field, a row and a cell must name a table, a field and a file that are there", async () => {
  const file = await written();
  forgeRecord(file, "rows", "r1", (r) => (r.cells.f7 = ["a1", "a9"]));
  forge(file, "workspace/rows.jsonl", (text) => text.replace('"tableId":"t2"', '"tableId":"t9"'));
  expect(await problems(file)).toEqual([
    { key: "archive.noFile", values: { record: "r1", field: "Field f7", id: "a9" } },
    { key: "archive.noTable", values: { record: "r3", id: "t9" } },
  ]);
  const otherField = await written();
  forgeRecord(otherField, "rows", "r4", (r) => (r.cells.f10 = "x"));
  expect(await problems(otherField)).toEqual([{ key: "archive.noField", values: { record: "r4", id: "f10" } }]);
  const table = await written();
  forgeRecord(table, "fields", "f9", (f) => (f.referencesTableId = "t9"));
  expect(await problems(table)).toEqual([{ key: "archive.noTable", values: { record: "f9", id: "t9" } }]);
});

test("a file's record must name its own entry, of its size, and every file has a record", async () => {
  const swapped = await written();
  forgeRecord(swapped, "files", "a1", (f) => (f.entry = "files/a2"));
  expect(await problems(swapped)).toEqual([{ key: "archive.record", values: { record: "a1", at: "entry" } }]);
  const gone = await written();
  gone.bytes.delete("files/a1");
  editManifest(gone, (m) => (m.entries = m.entries.filter((e) => e.name !== "files/a1")));
  expect(await problems(gone)).toEqual([{ key: "archive.missing", values: { entry: "files/a1" } }]);
  const size = await written();
  forgeRecord(size, "files", "a1", (f) => (f.size = 7));
  expect(await problems(size)).toEqual([{ key: "archive.size", values: { entry: "files/a1" } }]);
  for (const [id, mediaType] of [
    ["a1", "image/gif"],
    ["a2", "image/png"],
  ]) {
    const image = await written();
    forgeRecord(image, "files", id!, (f) => (f.mediaType = mediaType));
    expect(await problems(image), mediaType).toEqual([{ key: "archive.notImage", values: { entry: `files/${id}` } }]);
  }
  const script = { ...FILES[1]!, mediaType: "image/png" as const, size: 8, bytes: each([new TextEncoder().encode("<script>")]) };
  await expect(written({ rows: each([]), files: [script] })).rejects.toMatchObject({ say: { key: "archive.notImage" } });
  // A real image given as a plain file is only ever downloaded.
  await written({ rows: each([]), files: [{ ...FILES[0]!, mediaType: "application/octet-stream", bytes: each([PNG]) }] });
  const orphan = await written();
  forgeRecord(orphan, "rows", "r1", (r) => (r.cells.f7 = ["a1"]));
  forge(orphan, "workspace/files.jsonl", (text) => `${text.split("\n")[0]}\n`);
  expect(await problems(orphan)).toEqual([{ key: "archive.unused", values: { entry: "files/a2" } }]);
});

test("a file is in the cells of one table only, however many of its rows name it", async () => {
  const twoTables = () => ({
    fields: [...FIELDS, field("f12", "t2", 2, { type: "attachment" })],
    rows: each([ROWS[0]!, { ...ROWS[1]!, cells: { f7: ["a1"] } }, { ...ROWS[2]!, cells: { f11: "r1" } }]),
  });
  const archive = await written(twoTables());
  expect((await readArchive(archive)).ok).toBe(true);
  forgeRecord(archive, "rows", "r3", (r) => (r.cells.f12 = ["a1"]));
  expect(await problems(archive)).toEqual([{ key: "archive.fileOfOther", values: { record: "r3", field: "Field f12", id: "a1" } }]);
});

test("a table nests only under a reference field of its own, and its rows name their parent when it is required", async () => {
  for (const edit of [
    (t: Record<string, unknown>) => (t.parentFieldId = "f10"),
    (t: Record<string, unknown>) => (t.parentFieldId = "f9"),
    (t: Record<string, unknown>) => (t.primitive = false),
  ]) {
    const archive = await written();
    forgeRecord(archive, "tables", "t2", edit);
    expect(await problems(archive)).toEqual([{ key: "archive.parent", values: { record: "t2" } }]);
  }
  const row = await written();
  forgeRecord(row, "rows", "r3", (r) => delete r.cells.f11);
  expect(await problems(row)).toEqual([{ key: "archive.parentRequired", values: { record: "r3", field: "Field f11" } }]);
});

test("a cell over its limit, or not of its field's type, is refused", async () => {
  const long = await written();
  forgeRecord(long, "rows", "r1", (r) => (r.cells.f1 = "x".repeat(CELL_LIMITS.text + 1)));
  expect(await problems(long)).toEqual([{ key: "archive.limit", values: { record: "r1", at: "Name", max: CELL_LIMITS.text } }]);
  const many = await written();
  forgeRecord(many, "rows", "r1", (r) => (r.cells.f7 = Array(CELL_LIMITS.attachments + 1).fill("a1")));
  expect(await problems(many)).toEqual([{ key: "archive.limit", values: { record: "r1", at: "Field f7", max: CELL_LIMITS.attachments } }]);
  for (const [id, value] of Object.entries({ f3: "1", f4: 1, f5: "2026-02-30", f6: "javascript:alert(1)", f7: ["../a1"], f8: "c2", f9: "row_01JFZ3K8" })) {
    const archive = await written();
    forgeRecord(archive, "rows", "r1", (r) => (r.cells[id] = value));
    expect(await problems(archive)).toEqual([{ key: "archive.cell", values: { record: "r1", field: `Field ${id}` } }]);
  }
});

test("a table has 1 to 200 fields, each with its own name and position", async () => {
  const fields = (n: number) => Array.from({ length: n }, (_, i) => field(`f${i + 1}`, "t1", i));
  const one = { tables: [TABLES[0]!], rows: each<ArchiveRow>([]), files: [] };
  expect((await readArchive(await written({ ...one, fields: fields(MAX_FIELDS) }))).ok).toBe(true);
  const same = [field("f1", "t1", 0, { name: "Name" }), field("f2", "t1", 0, { name: "name" })];
  for (const [wrong, found] of [
    [fields(MAX_FIELDS + 1), [{ key: "archive.fieldLimit", values: { record: "t1", max: MAX_FIELDS } }]],
    [[], [{ key: "archive.noFields", values: { record: "t1" } }]],
    [
      same,
      [
        { key: "archive.nameTwice", values: { record: "f2", table: "Companies", name: "name" } },
        { key: "archive.positionTwice", values: { record: "f2", position: 0 } },
      ],
    ],
  ] as const) {
    expect(await problems(await forged(one.tables, [...wrong]))).toEqual(found);
    await expect(written({ ...one, rows: each([]), fields: [...wrong] })).rejects.toMatchObject({ say: found[0] });
  }
});

test("a table's fields are at positions 0 to one less than their number", async () => {
  const at = async (...positions: number[]) => {
    const archive = await written({ tables: [TABLES[0]!], fields: positions.map((_, i) => field(`f${i + 1}`, "t1", i)), rows: each([]), files: [] });
    for (const [i, position] of positions.entries()) forgeRecord(archive, "fields", `f${i + 1}`, (f) => (f.position = position));
    return archive;
  };
  expect((await readArchive(await at(2, 0, 1))).ok).toBe(true);
  expect(await problems(await at(5))).toEqual([{ key: "archive.position", values: { record: "f1", position: 5, last: 0 } }]);
  expect(await problems(await at(5, 2 ** 31 - 1))).toEqual([
    { key: "archive.position", values: { record: "f1", position: 5, last: 1 } },
    { key: "archive.position", values: { record: "f2", position: 2 ** 31 - 1, last: 1 } },
  ]);
  expect(await problems(await at(0, 2))).toEqual([{ key: "archive.position", values: { record: "f2", position: 2, last: 1 } }]);
  // What names no table says that, and nothing of its fields.
  const field9 = await at(0);
  forge(field9, "workspace/fields.jsonl", (text) => text + `${JSON.stringify(field("f2", "t9", 7))}\n`);
  expect(await problems(field9)).toEqual([{ key: "archive.noTable", values: { record: "f2", id: "t9" } }]);
  const row = await at(0);
  forge(row, "workspace/rows.jsonl", () => '{"id":"r1","tableId":"t9","cells":{"f1":1,"f8":"x"}}\n');
  expect(await problems(row)).toEqual([{ key: "archive.noTable", values: { record: "r1", id: "t9" } }]);
});

test("a field's choices and referenced table go with its type", async () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["f1", { choices: [{ id: "c1", label: "A" }] }, "choices"],
    ["f1", { referencesTableId: "t1" }, "referencesTableId"],
    ["f9", { referencesTableId: null }, "referencesTableId"],
    ["f1", { type: "formula" }, "type"],
  ];
  for (const [id, change, at] of cases) {
    const archive = await written();
    forgeRecord(archive, "fields", id, (f) => Object.assign(f, change));
    expect(await problems(archive)).toEqual([{ key: "archive.record", values: { record: id, at } }]);
  }
});

type Part = { id: string; tableId: string; cells: Record<string, unknown>; more?: boolean };
const rowLines = (archive: MemoryArchive) => decode(archive.bytes.get("workspace/rows.jsonl")).split("\n").slice(0, -1);

test("a row as large as the product allows is written in parts, and reads back whole", { timeout: 180_000 }, async () => {
  const context = await ownerContext();
  const table = await call(router.tables.create, { name: "Texts" }, { context });
  const ids = [table.fields[0]!.id];
  for (let n = 1; n < MAX_FIELDS; n++) {
    ids.push((await call(router.fields.create, { tableId: table.id, name: `Text ${n}`, type: "long-text" }, { context })).id);
  }
  const fields = ids.map((_, i) => field(`f${i + 1}`, "t1", i, { type: i === 0 ? "text" : "long-text" }));
  for (const [character, cells] of [
    ["漢", 112],
    ["漢", 199],
    ["\u0001", 199],
  ] as const) {
    const values = Object.fromEntries(ids.slice(1, cells + 1).map((id) => [id, character.repeat(CELL_LIMITS["long-text"])]));
    const { id } = await call(router.rows.create, { tableId: table.id }, { context });
    const stored = await call(router.rows.update, { id, values }, { context });
    await call(router.rows.delete, { ids: [id] }, { context });
    const row = {
      id: "r1",
      tableId: "t1",
      ...TIMES,
      cells: Object.fromEntries(ids.flatMap((id, i) => (id in stored.values ? [[`f${i + 1}`, stored.values[id]!]] : []))),
    };
    expect(Object.keys(row.cells)).toHaveLength(cells);
    const archive = await written({
      tables: [TABLES[0]!],
      fields,
      rows: each([row, { id: "r2", tableId: "t1", ...TIMES, cells: { f1: "after" } }]),
      files: [],
    });
    const lines = rowLines(archive);
    expect(Math.max(...lines.map((line) => Buffer.byteLength(line)))).toBeLessThanOrEqual(MAX_LINE_BYTES);
    const parts = lines.slice(0, -1).map((line) => JSON.parse(line) as Part);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.length).toBeLessThanOrEqual(cells);
    expect(parts.map((part) => ({ ...part, cells: undefined }))).toEqual(
      parts.map((_, i) => ({ id: "r1", tableId: "t1", ...(i === 0 ? TIMES : {}), more: i < parts.length - 1 ? true : undefined })),
    );
    const read = await readArchive(archive);
    if (!read.ok) throw new Error(JSON.stringify(read.problems));
    const [first, second, ...rest] = await all(read.model.rows);
    // Not `toEqual` on the whole row: a difference would print 100 MB.
    expect(Object.keys(first!.cells)).toEqual(Object.keys(row.cells));
    expect(Object.entries(row.cells).every(([id, cell]) => first!.cells[id] === cell)).toBe(true);
    expect([second, rest]).toEqual([{ id: "r2", tableId: "t1", ...TIMES, cells: { f1: "after" } }, []]);
  }
});

test("a row is split only when it would pass the ceiling of a line", async () => {
  const fields = Array.from({ length: 12 }, (_, i) => field(`f${i + 1}`, "t1", i, { type: "long-text" }));
  const lines = async (last: number) => {
    const cells = Object.fromEntries(fields.map((f, i) => [f.id, "x".repeat(i < 10 ? CELL_LIMITS["long-text"] : i === 10 ? last : 0)]));
    return rowLines(await written({ tables: [TABLES[0]!], fields, rows: each([{ id: "r1", tableId: "t1", ...TIMES, cells }]), files: [] }));
  };
  const spare = MAX_LINE_BYTES - (await lines(0))[0]!.length;
  // With its line feed, which counts in the writer.
  const [whole, ...none] = await lines(spare - 1);
  expect([whole!.length, none]).toEqual([MAX_LINE_BYTES - 1, []]);
  expect(await lines(spare)).toHaveLength(2);
});

test("the parts of a row follow each other, are of one table, and each adds a cell", async () => {
  const partsOf = async (...parts: object[]) => {
    const archive = await written();
    forge(archive, "workspace/rows.jsonl", (text) => text.replace(/^{"id":"r4".*$/m, parts.map((part) => JSON.stringify(part)).join("\n")));
    return archive;
  };
  const part = (cells: object, more?: true, over: object = {}) => ({ id: "r4", tableId: "t1", cells, more, ...over });
  const start = (cells: object, more?: true, over: object = {}) => part(cells, more, { ...TIMES, ...over });
  const read = await readArchive(await partsOf(start({ f1: "a" }, true), part({ f3: null }, true), part({ f4: true })));
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  expect((await all(read.model.rows)).at(-1)).toEqual({ id: "r4", tableId: "t1", ...TIMES, cells: { f1: "a", f3: null, f4: true } });

  const r9 = { id: "r9", tableId: "t1", ...TIMES, cells: {} };
  for (const [parts, found] of [
    [[start({ f1: "a" }, true), part({ f10: "b" }, undefined, { tableId: "t2" })], { key: "archive.partOfOther", values: { record: "r4", id: "t2" } }],
    [[start({ f1: "a" }, true), part({ f3: 1, f1: "b" })], { key: "archive.cellTwice", values: { record: "r4", field: "Name" } }],
    [[start({ f1: "a" }, true), part({})], { key: "archive.partEmpty", values: { record: "r4" } }],
    [[start({}, true), part({ f1: "a" })], { key: "archive.partEmpty", values: { record: "r4" } }],
    [[start({ f1: "a" }, true), r9], { key: "archive.partsApart", values: { record: "r4" } }],
    [[start({ f1: "a" }, true)], { key: "archive.partMissing", values: { record: "r4" } }],
    // One wrong part is one problem: the parts after it are still the row's.
    [[start({ f3: "x" }, true), part({ f1: "a" }, true), part({ f4: true })], { key: "archive.cell", values: { record: "r4", field: "Field f3" } }],
    [[start({ f1: "a" }), start({ f3: 1 })], { key: "archive.twice", values: { record: "r4" } }],
    [[start({ f1: "a" }, undefined, { more: false })], { key: "archive.record", values: { record: "r4", at: "more" } }],
  ] as const) {
    expect(await problems(await partsOf(...parts))).toEqual([found]);
  }
  const apart = await problems(await partsOf(start({ f1: "a" }, true), r9, start({ f3: 1 })));
  expect(apart).toEqual([
    { key: "archive.partsApart", values: { record: "r4" } },
    { key: "archive.twice", values: { record: "r4" } },
  ]);
});

test("a required parent and a file are looked for in every part of a row", async () => {
  const parent = await written();
  const split = (last: string) => (text: string) =>
    text.replace(
      /^{"id":"r3".*$/m,
      `{"id":"r3","tableId":"t2",${JSON.stringify(TIMES).slice(1, -1)},"cells":{"f11":${last}},"more":true}\n{"id":"r3","tableId":"t2","cells":{"f10":"x"}}`,
    );
  forge(parent, "workspace/rows.jsonl", split('"r1"'));
  expect((await readArchive(parent)).ok).toBe(true);
  forge(parent, "workspace/rows.jsonl", (text) => split("null")(text.replace(/^{"id":"r3".*\n/m, "")));
  expect(await problems(parent)).toEqual([{ key: "archive.parentRequired", values: { record: "r3", field: "Field f11" } }]);
  const reference = await written();
  forge(reference, "workspace/rows.jsonl", split('"r99"'));
  expect(await problems(reference)).toEqual([{ key: "archive.noRow", values: { record: "r3", field: "Field f11", id: "r99" } }]);
});

test("a line that isn't JSON is named by its place, one past the ceiling isn't read", async () => {
  const archive = await written();
  forge(archive, "workspace/rows.jsonl", (text) => `${text}{"id":\n`);
  expect(await problems(archive)).toEqual([{ key: "archive.notJson", values: { record: "workspace/rows.jsonl:5" } }]);
  const long = await written();
  forge(long, "workspace/rows.jsonl", (text) => `${text}${" ".repeat(MAX_LINE_BYTES + 1)}\n`);
  expect(await problems(long)).toEqual([{ key: "archive.lineTooLong", values: { record: "workspace/rows.jsonl:5", max: MAX_LINE_BYTES } }]);
});

test("an entry name that isn't one of the format's is refused, in the manifest and in the container", async () => {
  const listed = await written();
  editManifest(listed, (m) => (m.entries.find((e) => e.name === "files/a1")!.name = "files/../../a1"));
  expect(await problems(listed)).toContainEqual({ key: "archive.entryName", values: { entry: "files/../../a1" } });
  const held = await written();
  held.bytes.set("../a1", PNG);
  expect(await problems(held)).toEqual([{ key: "archive.unlisted", values: { entry: "../a1" } }]);
});

test("a manifest that lies about its counts is refused, too few or too many", async () => {
  for (const count of [3, 5]) {
    const archive = await written();
    editManifest(archive, (m) => (m.counts.rows = count));
    expect(await problems(archive)).toEqual([{ key: "archive.count", values: { entry: "workspace/rows.jsonl", listed: count } }]);
  }
});

test("the ceilings are checked from the manifest, before any entry is read", async () => {
  const opened: string[] = [];
  const refused = async (edit: (m: Manifest) => void) => {
    const archive = await written();
    editManifest(archive, edit);
    const open = archive.open;
    archive.open = (name) => (opened.push(name), open(name));
    return problems(archive);
  };
  expect(await refused((m) => (m.entries.find((e) => e.name === "workspace/rows.jsonl")!.size = MAX_ENTRY_BYTES + 1))).toContainEqual({
    key: "archive.tooLarge",
    values: { entry: "workspace/rows.jsonl", max: MAX_ENTRY_BYTES },
  });
  const sha256 = "0".repeat(64);
  const listed = (n: number, size: number) => Array.from({ length: n }, (_, i) => ({ name: `files/a${i + 10}`, size, sha256 }));
  const fileBytes = 10 * 1024 * 1024;
  expect(await refused((m) => m.entries.push(...listed(Math.floor(MAX_TOTAL_BYTES / fileBytes) + 1, fileBytes)))).toEqual([
    { key: "archive.tooLargeInAll", values: { max: MAX_TOTAL_BYTES } },
  ]);
  expect(await refused((m) => m.entries.push(...listed(MAX_ENTRIES, 0)))).toEqual([{ key: "archive.tooManyEntries", values: { max: MAX_ENTRIES } }]);
  expect(await refused((m) => (m.counts.rows = MAX_ROWS + 1))).toEqual([{ key: "archive.tooManyRows", values: { max: MAX_ROWS } }]);
  expect(await refused((m) => (m.counts.tables = MAX_TABLES + 1))).toEqual([{ key: "archive.tooManyTables", values: { max: MAX_TABLES } }]);
  expect(await refused((m) => (m.counts.fields = MAX_ALL_FIELDS + 1))).toEqual([{ key: "archive.tooManyFields", values: { max: MAX_ALL_FIELDS } }]);
  expect(await refused((m) => (m.counts.files = MAX_ENTRIES + 1))).toEqual([{ key: "archive.tooManyEntries", values: { max: MAX_ENTRIES } }]);
  expect(new Set(opened)).toEqual(new Set(["manifest.json"]));
});

test("the writer refuses the tables and fields the reader would, before it writes anything", async () => {
  const [companies, contacts] = [TABLES[0]!, TABLES[1]!];
  const one = { tables: [companies], rows: each<ArchiveRow>([]), files: [] };
  for (const [over, say] of [
    [
      { ...one, fields: [field("f1", "t1", 1)] },
      { key: "archive.position", values: { record: "f1", position: 1, last: 0 } },
    ],
    [
      { ...one, fields: [field("f1", "t1", 0), field("f2", "t9", 0)] },
      { key: "archive.noTable", values: { record: "f2", id: "t9" } },
    ],
    [
      { ...one, fields: [field("f1", "t1", 0), field("f1", "t1", 1)] },
      { key: "archive.twice", values: { record: "f1" } },
    ],
    [{ tables: [companies, companies] }, { key: "archive.twice", values: { record: "t1" } }],
    [{ tables: [companies, { ...contacts, primitive: false }] }, { key: "archive.parent", values: { record: "t2" } }],
  ] as [Partial<ArchiveModel>, Message][]) {
    const archive = memoryArchive();
    await expect(writeArchive(archive, model(over), "dispand 0.1.0")).rejects.toMatchObject({ say });
    expect(archive.bytes.size).toBe(0);
  }
});

test("the writer refuses a row of no table, without its required parent, or naming a file that is missing or of another table", async () => {
  const fields = [...FIELDS, field("f12", "t2", 2, { type: "attachment" })];
  const r3 = (cells: ArchiveRow["cells"], tableId = "t2") => ({ id: "r3", tableId, ...TIMES, cells });
  for (const [row, say] of [
    [r3({}, "t9"), { key: "archive.noTable", values: { record: "r3", id: "t9" } }],
    [r3({ f10: "x" }), { key: "archive.parentRequired", values: { record: "r3", field: "Field f11" } }],
    [r3({ f11: "r1", f12: ["a9"] }), { key: "archive.noFile", values: { record: "r3", field: "Field f12", id: "a9" } }],
    [r3({ f11: "r1", f12: ["a1"] }), { key: "archive.fileOfOther", values: { record: "r3", field: "Field f12", id: "a1" } }],
  ] as [ArchiveRow, Message][]) {
    await expect(written({ fields, rows: each([ROWS[0]!, row]) })).rejects.toMatchObject({ say });
  }
});

test("the files entry has room for the longest record of as many files as an archive may have", async () => {
  // Each character of a name takes up to six bytes.
  const file = { id: `a${"9".repeat(15)}`, name: "\u0001".repeat(MAX_FILE_NAME), mediaType: "application/octet-stream" as const, size: 0, bytes: each([]) };
  const record = (await written({ rows: each([]), files: [file] })).bytes.get("workspace/files.jsonl")!.length;
  // Its size takes up to eight digits.
  expect((record + 7) * MAX_ENTRIES).toBeLessThanOrEqual(maxBytes("workspace/files.jsonl"));
});

test("two fields an install took for different, and no other would, stop the export and are named", async () => {
  // As PGlite's `lower()` keeps them apart, and PostgreSQL's builtin locale doesn't.
  const db = await testDb();
  const same = (await db.execute(sql`select lower('\u24B6' collate "C") = lower('\u24D0' collate "C") as same`)) as { rows: unknown[] };
  expect(same.rows).toEqual([{ same: false }]);
  const archive = memoryArchive();
  const fields = [field("f1", "t1", 0, { name: "\u24B6" }), field("f2", "t1", 1, { name: "\u24D0" })];
  const refused = await writeArchive(archive, model({ tables: [TABLES[0]!], fields, rows: each([]), files: [] }), "dispand 0.1.0").catch((err: unknown) => err);
  if (!(refused instanceof SayError)) throw new Error("the archive was written");
  expect(refused.say).toEqual({ key: "archive.nameTwice", values: { record: "f2", table: "Companies", name: "\u24D0" } });
  expect(english(refused.say.key, refused.say.values)).toContain("“\u24D0”");
  expect(archive.bytes.size).toBe(0);
});

test("the writer refuses more tables than the reader takes", async () => {
  const tables = Array.from({ length: MAX_TABLES + 1 }, (_, i) => ({ ...TABLES[0]!, id: `t${i + 1}` }));
  await expect(written({ tables })).rejects.toMatchObject({ say: { key: "archive.tooManyTables", values: { max: MAX_TABLES } } });
});

test("the writer refuses files whose entries leave no room for its own, before it writes anything", { timeout: 120_000 }, async () => {
  // The README and an entry of records per kind count too.
  const most = MAX_ENTRIES - 5;
  const files = (n: number) => Array.from({ length: n }, (_, i) => ({ ...FILES[1]!, id: `a${i + 1}`, bytes: each<Uint8Array>([]) }));
  for (const n of [most + 1, MAX_ENTRIES]) {
    const archive = memoryArchive();
    await expect(writeArchive(archive, model({ rows: each([]), files: files(n) }), "dispand 0.1.0")).rejects.toMatchObject({
      say: { key: "archive.tooManyEntries", values: { max: MAX_ENTRIES } },
    });
    expect(archive.bytes.size).toBe(0);
  }
  const full = await written({ rows: each([]), files: files(most) });
  expect(manifestOf(full).entries).toHaveLength(MAX_ENTRIES);
  expect((await readArchive(full)).ok).toBe(true);
});

/** The problems of an archive, found in little time and memory: a list checked item by item took a minute and 8 GB. */
async function soon(archive: MemoryArchive): Promise<Message[]> {
  const peak = () => process.resourceUsage().maxRSS / 1024;
  const [at, before] = [performance.now(), peak()];
  const found = await problems(archive);
  expect(performance.now() - at).toBeLessThan(15_000);
  expect(peak() - before).toBeLessThan(1500);
  return found;
}
/** As many items of a JSON list, or members of an object, as a line or the manifest, of at most `max` bytes, has room for. */
const zeros = (max: number) => `[${"0,".repeat((max - 1000) / 2)}0]`;
const manyKeys = (max: number) => Array.from({ length: Math.floor((max - 1000) / 17) }, (_, i) => `"k${String(i).padStart(11, "0")}":0`).join(",");

test("a list as long as a line or the manifest may be is refused by its length, not item by item", { timeout: 120_000 }, async () => {
  const choices = await written();
  forge(choices, "workspace/fields.jsonl", (text) => text.replace('[{"id":"c1","label":"Active"}]', zeros(MAX_LINE_BYTES)));
  expect(await soon(choices)).toEqual([{ key: "archive.limit", values: { record: "f8", at: "choices", max: MAX_CHOICES } }]);
  const files = await written();
  forge(files, "workspace/rows.jsonl", (text) => text.replace('["a1","a2"]', zeros(MAX_LINE_BYTES)));
  expect(await soon(files)).toEqual([{ key: "archive.limit", values: { record: "r1", at: "Field f7", max: CELL_LIMITS.attachments } }]);
  const entries = await written();
  const manifest = decode(entries.bytes.get("manifest.json"));
  entries.bytes.set("manifest.json", encode(manifest.replace(/"entries":\[.*\]/s, `"entries":${zeros(MAX_MANIFEST_BYTES)}`)));
  expect(await soon(entries)).toEqual([{ key: "archive.tooManyEntries", values: { max: MAX_ENTRIES } }]);
  // With nothing else in it.
  entries.bytes.set("manifest.json", encode(`{"format":1,"entries":${zeros(MAX_MANIFEST_BYTES)}}`));
  expect(await soon(entries)).toHaveLength(1);
});

test("a record as long as it may be, of keys the format doesn't have, is refused at the first", { timeout: 120_000 }, async () => {
  const cells = await written();
  forge(cells, "workspace/rows.jsonl", (text) => text.replace('"cells":{}', `"cells":{${manyKeys(MAX_LINE_BYTES)}}`));
  expect(await soon(cells)).toEqual([{ key: "archive.noField", values: { record: "r4", id: "k00000000000" } }]);
  // A manifest has room for fewer: more are refused before it is parsed, below.
  const manifest = await written();
  manifest.bytes.set("manifest.json", encode(`{"format":1,${manyKeys(17 * 4 * MAX_ENTRIES)}}`));
  expect(await soon(manifest)).toEqual([{ key: "archive.unknownKey", values: { record: "manifest.json", key: "k00000000000" } }]);
});

/** What reading an archive finds, and the megabytes it takes from the heap in all, what is collected on the way included. */
async function heapTaken(archive: MemoryArchive): Promise<[Message[], number]> {
  const taken = () => getHeapStatistics().total_allocated_bytes;
  const before = taken();
  const read = await readArchive(archive);
  const megabytes = (taken() - before) / (1024 * 1024);
  if (read.ok) throw new Error("the archive was accepted");
  return [read.problems, megabytes];
}

test("a manifest of more keys or values than its entries need is refused before it is parsed", { timeout: 120_000 }, async () => {
  const room = MAX_MANIFEST_BYTES;
  for (const flat of [`{"format":1,${manyKeys(room)}}`, `{"format":1,"entries":${zeros(room)}}`]) {
    const archive = await written();
    archive.bytes.set("manifest.json", encode(flat));
    const [found, megabytes] = await heapTaken(archive);
    expect(found).toEqual([{ key: "archive.tooManyEntries", values: { max: MAX_ENTRIES } }]);
    // Parsed, the keys take hundreds.
    expect(megabytes).toBeLessThan(10);
  }
});

test("a manifest of more lists and objects than its entries need is refused before it is parsed", { timeout: 120_000 }, async () => {
  const nested = (n: number) => "[".repeat(n) + "]".repeat(n);
  const room = MAX_MANIFEST_BYTES - 100;
  for (const entries of [nested(room / 2), `[${"{},".repeat(room / 3 - 1)}{}]`, `${'{"a":'.repeat(room / 6)}0${"}".repeat(room / 6)}`]) {
    const archive = await written();
    archive.bytes.set("manifest.json", encode(`{"format":1,"entries":${entries}}`));
    const [found, megabytes] = await heapTaken(archive);
    expect(found).toEqual([{ key: "archive.tooManyEntries", values: { max: MAX_ENTRIES } }]);
    // Parsed, each takes hundreds.
    expect(megabytes).toBeLessThan(10);
  }
});

test("a record of more lists and objects than its kind can hold is refused before it is parsed, in every kind", { timeout: 120_000 }, async () => {
  const half = (MAX_LINE_BYTES - 100) / 2;
  const line = `{"id":"x1","cells":${"[".repeat(half)}${"]".repeat(half)}}\n`;
  for (const kind of ["tables", "fields", "rows", "files"]) {
    const archive = await written({ tables: [], fields: [], rows: each([]), files: [] });
    forge(archive, `workspace/${kind}.jsonl`, () => line.repeat(20));
    const [found, megabytes] = await heapTaken(archive);
    expect(found).toHaveLength(20);
    expect(found[0]).toEqual({ key: "archive.tooManyLists", values: { record: `workspace/${kind}.jsonl:1`, max: MAX_LINE_LISTS } });
    // Parsed, they take hundreds.
    expect(megabytes).toBeLessThan(10);
  }
});

test("a record of as many lists and objects as the product allows is read, whatever brackets its texts hold", async () => {
  const text = `\\"[{`.repeat(CELL_LIMITS["long-text"] / 4);
  const files = Array.from({ length: MAX_FIELDS - 1 }, (_, i) => ({ ...FILES[1]!, id: `a${i + 1}`, bytes: each([new Uint8Array()]) }));
  const choices = Array.from({ length: MAX_CHOICES }, (_, i) => ({ id: `c${i}`, label: `[{${i}` }));
  const cells = Object.fromEntries([["f1", text], ...files.map((f, i) => [`f${i + 2}`, [f.id]])]) as ArchiveRow["cells"];
  const archive = await written({
    workspace: "[{".repeat(20),
    tables: [TABLES[0]!, { ...TABLES[0]!, id: "t2" }],
    fields: [
      field("f1", "t1", 0, { type: "long-text" }),
      ...files.map((_, i) => field(`f${i + 2}`, "t1", i + 1, { type: "attachment" })),
      field("f900", "t2", 0, { type: "single-select", choices }),
    ],
    rows: each([{ id: "r1", tableId: "t1", ...TIMES, cells }]),
    files,
  });
  const read = await readArchive(archive);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  expect(await all(read.model.rows)).toEqual([{ id: "r1", tableId: "t1", ...TIMES, cells }]);
  expect(read.model.fields.at(-1)!.choices).toEqual(choices);
});

test("a record's keys are read no further than the first the format doesn't have", () => {
  expect(TableRecord.safeParse({ x: 0, y: 0 }).error?.issues[0]).toMatchObject({ code: "unrecognized_keys", keys: ["x"] });
  const cells = Object.defineProperty({ x: 0 }, "y", {
    enumerable: true,
    get: () => {
      throw new Error("read past the first");
    },
  });
  expect(() => checkCells({ id: "r1", tableId: "t1", cells }, new Map())).toThrow(SayError);
  // A 32 MB key is cut before its characters are listed, which took a second.
  const key = "k".repeat(MAX_MANIFEST_BYTES);
  const at = performance.now();
  expect(oneLine(key)).toHaveLength(255);
  expect(performance.now() - at).toBeLessThan(200);
});

test("as many fields as an archive may have are held in little memory", { timeout: 120_000 }, async () => {
  const gc = (globalThis as { gc?: () => void }).gc!;
  const tables = Array.from({ length: MAX_ALL_FIELDS / MAX_FIELDS }, (_, i) => ({ ...TABLES[0]!, id: `t${i + 1}` }));
  const archive = await written({
    tables,
    fields: Array.from({ length: MAX_ALL_FIELDS }, (_, i) => field(`f${i + 1}`, `t${Math.floor(i / MAX_FIELDS) + 1}`, i % MAX_FIELDS, { type: "url" })),
    rows: each([]),
    files: [],
  });
  gc();
  const before = process.memoryUsage().heapUsed;
  let held = 0;
  const open = archive.open;
  // The rows are opened to be parsed once every field is held.
  archive.open = (name) => {
    if (name === "workspace/rows.jsonl") {
      gc();
      held = process.memoryUsage().heapUsed - before;
    }
    return open(name);
  };
  expect((await readArchive(archive)).ok).toBe(true);
  expect(held).toBeGreaterThan(1024 * 1024);
  expect(held).toBeLessThan(100 * 1024 * 1024);
});

test("two field names are the same exactly when the database's index takes them for the same", async () => {
  const db = await testDb();
  const pairs = [
    ["Name", "NAME", true],
    ["\u0391\u03A3", "\u03B1\u03C3", true],
    ["\u0391\u03A3", "\u03B1\u03C2", false],
    ["\u24B6", "\u24D0", true],
    ["\u0130", "i", true],
    ["\u0130", "i\u0307", false],
    ["\uA7CE", "\uA7CF", false],
    ["Stra\u00DFe", "STRASSE", false],
    ["\u00E9", "e\u0301", false],
  ] as const;
  for (const [a, b, same] of pairs) {
    const found = (await db.execute(sql`select lower(${a}::text collate "pg_c_utf8") = lower(${b}::text collate "pg_c_utf8") as same`)) as {
      rows: unknown[];
    };
    expect(found.rows, `${a} ${b}`).toEqual([{ same }]);
    const read = await readArchive(await forged([TABLES[0]!], [field("f1", "t1", 0, { name: a }), field("f2", "t1", 1, { name: b })]));
    if (same) expect(read).toEqual({ ok: false, problems: [{ key: "archive.nameTwice", values: { record: "f2", table: "Companies", name: b } }] });
    else expect(read.ok, `${a} ${b}`).toBe(true);
  }
});

test("a field's position is one the database can store", async () => {
  const archive = await written();
  forgeRecord(archive, "fields", "f1", (f) => (f.position = 2 ** 31));
  expect(await problems(archive)).toEqual([{ key: "archive.limit", values: { record: "f1", at: "position", max: 2 ** 31 - 1 } }]);
});

test("a container with endless entries is refused without listing them all", async () => {
  const archive = await written();
  let listed = 0;
  archive.entries = async function* () {
    for (;;) yield { name: `files/a${++listed}`, size: 0 };
  };
  expect(await problems(archive)).toEqual([{ key: "archive.tooManyEntries", values: { max: MAX_ENTRIES } }]);
  expect(listed).toBe(MAX_ENTRIES + 2);
});

test("the list of problems is bounded", async () => {
  const archive = await written();
  forge(archive, "workspace/rows.jsonl", () => "x\n".repeat(1000));
  const found = await problems(archive);
  expect(found).toHaveLength(101);
  expect(found.at(-1)).toEqual({ key: "archive.tooManyProblems", values: { max: 100 } });
});
