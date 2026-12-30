import { constants, deflateRawSync, deflateSync } from "node:zlib";
import { call } from "@orpc/server";
import { asc, eq, sql } from "drizzle-orm";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { attachments, attachmentTexts, audit, workspaces } from "../db/schema.ts";
import { inScope, setTenancy, shared, SYSTEM } from "../db/scope.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler, SCHEDULER_TICK_MS } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, secondWorkspace } from "../runners/test-support.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import type { FileStore } from "./file-store.ts";
import { pdfLimits, pdfText } from "../cloud/model-client.ts";
import { foldText, MAX_KEPT_CHARS, MAX_TEXT_TRIES, MAX_TEXTS_PER_PASS, readNewTexts, textScopes } from "./file-text.ts";
import { sweepAttachments, storeJobFiles } from "./files.ts";
import { readLimits } from "./office.ts";
import { lowered } from "./test-reader.ts";
import { bomb, cellText, docx, ole, wordP, xlsx, zipOf } from "../cloud/test-office.ts";
import { writeRow } from "./rows.ts";

// The text of the documents tables keep, for search: which files are read, what is kept of each, how fast, and how long.

afterEach(() => stopTelemetry());

type Ctx = Awaited<ReturnType<typeof ownerContext>>;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

/** A PDF whose pages, wide enough for pdf.js to see all of a line, show these (Latin-1); `stream`: a content stream of its own for every page, with its dictionary's entries. */
function pdf(pages: string[], stream?: { entries: string; bytes: Buffer }) {
  const kids = pages.map((_, i) => `${i + 10} 0 R`).join(" ");
  const contents = stream ? [stream] : pages.map((line) => ({ entries: "", bytes: Buffer.from(`BT /F1 12 Tf 20 700 Td (${line}) Tj ET`, "latin1") }));
  const first = 10 + pages.length;
  const page = (i: number) =>
    `${i + 10} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 99999 800] /Resources << /Font << /F1 3 0 R >> >> /Contents ${first + (stream ? 0 : i)} 0 R >> endobj\n`;
  return Buffer.concat([
    Buffer.from(
      `%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [${kids}] /Count ${pages.length} >> endobj\n` +
        `3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >> endobj\n${pages.map((_, i) => page(i)).join("")}`,
    ),
    ...contents.flatMap((c, i) => [
      Buffer.from(`${first + i} 0 obj << /Length ${c.bytes.length} ${c.entries} >> stream\n`),
      c.bytes,
      Buffer.from("\nendstream endobj\n"),
    ]),
    Buffer.from("trailer << /Root 1 0 R >>\n%%EOF\n"),
  ]);
}

async function setup() {
  const context = await ownerContext();
  const table = await call(router.tables.create, { name: "Contracts" }, { context });
  const field = await call(router.fields.create, { tableId: table.id, name: "File", type: "attachment" }, { context });
  const upload = async (bytes: Uint8Array | string, name = "file") =>
    (await call(router.files.upload, { tableId: table.id, file: new File([Buffer.from(bytes)], name) }, { context })).id;
  return { context, table, field, upload, pass: (options?: Parameters<typeof readNewTexts>[2]) => readNewTexts(context.db, context.files, options) };
}

const kept = async (context: Ctx, id: string) =>
  (
    await context.db
      .select({ state: attachmentTexts.state, text: attachmentTexts.text, workspaceId: attachmentTexts.workspaceId })
      .from(attachmentTexts)
      .where(eq(attachmentTexts.attachmentId, id))
  )[0];

/** The files either language finds with these words, as a search asks. */
const found = async (context: Ctx, words: string) =>
  (
    await context.db
      .select({ id: attachmentTexts.attachmentId })
      .from(attachmentTexts)
      .where(
        sql`${attachmentTexts.vectorEn} @@ websearch_to_tsquery('english', ${foldText(words)}) or ${attachmentTexts.vectorFr} @@ websearch_to_tsquery('french', ${foldText(words)})`,
      )
  ).map((r) => r.id);

test("folding drops accents and case, and leaves other scripts whole", () => {
  expect(foldText("Échéance À RENOUVELER, garçon")).toBe("echeance a renouveler, garcon");
  // Decomposed accents fold as composed ones.
  expect(foldText("e\u0301che\u0301ance")).toBe("echeance");
  // A Korean syllable splits in letters that aren't marks: joined again, it stays one character.
  expect(foldText("한국")).toBe("한국");
});

test("a long run of accents folds at once, never holding the server", () => {
  const started = performance.now();
  expect(foldText("a" + "\u0301".repeat(100_000) + "\u0323".repeat(99_999) + "b")).toBe("ab");
  expect(performance.now() - started).toBeLessThan(1_000);
});

test("a word of 198,000 characters is indexed in moments, and the file is still found by its other words", async () => {
  const s = await setup();
  const id = await s.upload("Contrat " + "a_".repeat(99_000));
  const started = performance.now();
  await s.pass();
  expect(performance.now() - started).toBeLessThan(20_000);
  expect((await kept(s.context, id))?.state).toBe("ok");
  expect(await found(s.context, "contrat")).toEqual([id]);
});

test("words match their other forms in English and in French, with or without accents", async () => {
  const s = await setup();
  const french = await s.upload("Les contrats renouvelés avant l'échéance de mars.");
  const english = await s.upload("Contracts renewing before March.");
  const plain = await s.upload("Pas d'echeance ici.");
  await s.pass();
  expect(await found(s.context, "contrat renouvelé")).toEqual([french]);
  expect(await found(s.context, "contract renew")).toEqual([english]);
  expect((await found(s.context, "echeance")).sort()).toEqual([french, plain].sort());
  expect((await found(s.context, "ÉCHÉANCE")).sort()).toEqual([french, plain].sort());
  expect(await found(s.context, "facture")).toEqual([]);
});

test("a word of another language matches as it is written", async () => {
  const s = await setup();
  const id = await s.upload("Договор подписан. 계약 완료");
  await s.pass();
  expect(await found(s.context, "договор")).toEqual([id]);
  expect(await found(s.context, "계약")).toEqual([id]);
});

test("text files, PDFs, Word and Excel files keep their text, whatever their name", async () => {
  const s = await setup();
  const files = {
    utf8: await s.upload("\uFEFFDevis signé", "a.bin"),
    latin: await s.upload(Buffer.from("Devis signé", "latin1")),
    pdf: await s.upload(pdf(["Quote for Acme", "Due in mai, \xe9t\xe9"])),
    word: await s.upload(docx(wordP("Lease")), "lease.txt"),
  };
  const excel = await s.upload(xlsx([["Data", `<row r="1">${cellText("Client")}${cellText("Acme")}</row>`]]));
  await s.pass();
  await s.pass();
  const { workspaceId } = s.context;
  expect(await kept(s.context, files.utf8)).toEqual({ state: "ok", text: "Devis signé", workspaceId });
  expect(await kept(s.context, files.latin)).toEqual({ state: "ok", text: "Devis signé", workspaceId });
  expect(await kept(s.context, files.pdf)).toEqual({ state: "ok", text: "Quote for Acme\nDue in mai, été", workspaceId });
  expect(await kept(s.context, files.word)).toEqual({ state: "ok", text: "Lease\n", workspaceId });
  expect(await kept(s.context, excel)).toEqual({ state: "ok", text: "Sheet: Data\nClient\tAcme\n", workspaceId });
});

test("an image, another format and a PDF or a text with nothing to read are none, and not tried again", async () => {
  const s = await setup();
  const none = [
    await s.upload(PNG),
    await s.upload(Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0])),
    await s.upload(zipOf({ "notes.txt": "hi" })),
    await s.upload(ole(false)),
    await s.upload(pdf([""])),
    await s.upload(" \n"),
  ];
  await s.pass();
  await s.pass();
  for (const id of none) expect(await kept(s.context, id)).toMatchObject({ state: "none", text: "" });
  const read = vi.spyOn(s.context.files, "read");
  await s.pass();
  expect(read).not.toHaveBeenCalled();
});

test("a text past 200,000 characters is cut there, and searched on what is kept", async () => {
  const s = await setup();
  const whole = await s.upload("a".repeat(MAX_KEPT_CHARS));
  // The cut falls inside an emoji's two halves: no half is stored.
  const long = await s.upload(`first ${"x ".repeat((MAX_KEPT_CHARS - 8) / 2)}y😀 beyond`);
  await s.pass();
  expect((await kept(s.context, whole))!.state).toBe("ok");
  const cut = (await kept(s.context, long))!;
  expect(cut.state).toBe("cut");
  expect(cut.text).toHaveLength(MAX_KEPT_CHARS);
  expect(cut.text.isWellFormed()).toBe(true);
  expect(await found(s.context, "first")).toEqual([long]);
  expect(await found(s.context, "beyond")).toEqual([]);
});

test("a PDF is read on its first 300 pages and its first 200,000 characters", async () => {
  const s = await setup();
  const pages = await s.upload(pdf(Array.from({ length: 301 }, (_, i) => `page${i + 1}`)));
  const chars = await s.upload(pdf(Array.from({ length: 30 }, () => "word ".repeat(2_000))));
  await s.pass();
  const read = (await kept(s.context, pages))!;
  expect([read.state, read.text.split("\n").at(-1)]).toEqual(["cut", "page300"]);
  const long = (await kept(s.context, chars))!;
  expect([long.state, long.text.length]).toEqual(["cut", MAX_KEPT_CHARS]);
});

test("a character the database can't store never holds a file back", async () => {
  const s = await setup();
  // A PDF may map a letter to anything, NUL and half an emoji included.
  const map = Buffer.from("begincmap 1 begincodespacerange <00> <ff> endcodespacerange 2 beginbfchar <41> <0000> <42> <d83d> endbfchar endcmap");
  const file = Buffer.concat([
    Buffer.from(
      pdf(["AB kept"])
        .toString("latin1")
        .replace("/Encoding /WinAnsiEncoding", "/Encoding /WinAnsiEncoding /ToUnicode 4 0 R")
        .replace("trailer", `4 0 obj << /Length ${map.length} >> stream\n${map.toString("latin1")}\nendstream endobj\ntrailer`),
      "latin1",
    ),
  ]);
  const id = await s.upload(file);
  await s.pass();
  expect((await kept(s.context, id))!.state).toBe("ok");
  expect(await found(s.context, "kept")).toEqual([id]);
});

test("a broken, protected or gone file is unreadable, and one past the reader's or the index's limits too large", async () => {
  const s = await setup();
  const broken = await s.upload("%PDF-1.7 junk");
  const locked = await s.upload(ole(true));
  const gone = await s.upload("gone");
  await s.context.files.delete(s.context.ownerId, gone);
  const heavy = await s.upload(bomb("word", 600, false));
  await s.pass();
  // More different words than one PostgreSQL text index entry holds (1 MB).
  const word = (i: number) => String.fromCodePoint(0x4e00 + (i % 20_000), 0x5e00 + (i >> 8), 0x5e00 + (i & 255), 0x4e00);
  const words = await s.upload(Array.from({ length: 20_000 }, (_, i) => `${word(2 * i)}-${word(2 * i + 1)}`).join(" "));
  await s.pass();
  for (const id of [broken, locked, gone]) expect(await kept(s.context, id)).toMatchObject({ state: "unreadable", text: "" });
  expect(await kept(s.context, heavy)).toMatchObject({ state: "too-large", text: "" });
  expect(await kept(s.context, words)).toMatchObject({ state: "too-large", text: "" });
});

test("a hostile PDF that inflates past the child's memory ends unreadable, this process untouched", async () => {
  const s = await setup();
  // 1 GiB of spaces: one MiB deflated once, flushed so that it repeats as it is.
  const mib = deflateRawSync(Buffer.alloc(1024 * 1024, " "), { finishFlush: constants.Z_FULL_FLUSH });
  const bytes = Buffer.concat([Buffer.from([0x78, 0x9c]), ...Array.from({ length: 1024 }, () => mib), deflateRawSync(Buffer.alloc(0))]);
  const file = pdf([""], { entries: "/Filter /FlateDecode", bytes });
  const id = await s.upload(file);
  const before = process.memoryUsage().rss;
  const started = performance.now();
  await s.pass();
  expect(await kept(s.context, id)).toMatchObject({ state: "unreadable", text: "" });
  expect(performance.now() - started).toBeLessThan(21_000);
  expect(process.memoryUsage().rss - before).toBeLessThan(100 * 1024 * 1024);
  // Stopped at its memory, not refused as broken.
  expect(await pdfText(file, MAX_KEPT_CHARS)).toBe("too-complex");
});

test("a hostile PDF that never ends is stopped at 20 seconds, the server free meanwhile", async () => {
  const s = await setup();
  expect(pdfLimits.text.cpuSeconds).toBe(20);
  // Lowered, so the test doesn't hang on a core it may not get.
  lowered(pdfLimits.text, { cpuSeconds: 2 });
  // One stream of a million operations that show nothing, read again for each of 300 pages.
  const ops = Buffer.from("q Q\n".repeat(1_000_000));
  const file = pdf(
    Array.from({ length: 300 }, () => ""),
    { entries: "/Filter /FlateDecode", bytes: deflateSync(ops) },
  );
  const id = await s.upload(file);
  let turns = 0;
  const timer = setInterval(() => turns++, 100);
  onTestFinished(() => clearInterval(timer));
  const started = performance.now();
  await s.pass();
  expect(await kept(s.context, id)).toMatchObject({ state: "unreadable" });
  expect(performance.now() - started).toBeLessThan(30_000);
  expect(turns).toBeGreaterThan(5);
  // Stopped at its processor time, not refused as broken.
  expect(await pdfText(file, MAX_KEPT_CHARS)).toBe("too-complex");
});

test("the text goes with its file: deleting the attachment, or the sweep, removes it", async () => {
  const s = await setup();
  const [deleted, swept] = [await s.upload("one"), await s.upload("two")];
  await s.pass();
  await s.context.db.delete(attachments).where(eq(attachments.id, deleted));
  expect(await kept(s.context, deleted)).toBeUndefined();
  expect(await kept(s.context, swept)).toBeDefined();
  // No row of the table holds it, past an hour.
  await sweepAttachments(s.context.db, s.context.files, new Date(Date.now() + 2 * 3_600_000));
  expect(await s.context.db.select({ id: attachmentTexts.attachmentId }).from(attachmentTexts)).toEqual([]);
});

test("a chat attachment and a Job's own file aren't read until a table keeps them", async () => {
  const s = await setup();
  const { context } = s;
  const held = await call(router.files.hold, { file: new File(["chat words"], "chat.txt") }, { context });
  const { runId } = await jobIdentity(context);
  const stored = await storeJobFiles(context.db, context.files, { ownerId: context.ownerId, runId }, [{ name: "job.txt", bytes: Buffer.from("job words") }]);
  const [job] = stored as Extract<typeof stored, unknown[]>;
  await s.pass();
  expect(await context.db.select({ id: attachmentTexts.attachmentId }).from(attachmentTexts)).toEqual([]);

  const written = await context.db.transaction((tx) =>
    writeRow(tx, {
      ownerId: context.ownerId,
      workspaceId: context.workspaceId,
      tableId: s.table.id,
      values: { [s.field.id]: [job!.id] },
      actor: { type: "job", runId },
    }),
  );
  expect(written).toHaveProperty("row");
  await s.pass();
  expect(await kept(context, job!.id)).toMatchObject({ state: "ok", text: "job words" });
  expect(await kept(context, held.id)).toBeUndefined();
  // The table deleted, the file is the Job's alone again, and its text goes.
  await call(router.tables.delete, { id: s.table.id }, { context });
  expect(await context.db.select({ tableId: attachments.tableId }).from(attachments).where(eq(attachments.id, job!.id))).toEqual([{ tableId: null }]);
  expect(await kept(context, job!.id)).toBeUndefined();
});

test("a pass reads at most 4 files, oldest first and one at a time: files already stored are caught up with by later passes", async () => {
  const s = await setup();
  expect(MAX_TEXTS_PER_PASS).toBe(4);
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    const id = await s.upload(`file ${i}`);
    // The newest upload is the oldest file.
    await s.context.db
      .update(attachments)
      .set({ createdAt: new Date(Date.now() - i * 60_000) })
      .where(eq(attachments.id, id));
    ids.unshift(id);
  }
  // Each file is read once the one before it is stored.
  const storedBefore: number[] = [];
  const store: FileStore = {
    ...s.context.files,
    read: async (...args) => {
      storedBefore.push((await s.context.db.select({ id: attachmentTexts.attachmentId }).from(attachmentTexts)).length);
      return s.context.files.read(...args);
    },
  };
  const texts = async () =>
    (await s.context.db.select({ id: attachmentTexts.attachmentId }).from(attachmentTexts).orderBy(asc(attachmentTexts.extractedAt))).map((r) => r.id);
  await readNewTexts(s.context.db, store);
  expect(await texts()).toEqual(ids.slice(0, 4));
  await readNewTexts(s.context.db, store);
  expect(await texts()).toEqual(ids);
  expect(storedBefore).toEqual([0, 1, 2, 3, 4, 5]);
});

test("the pace holds over every workspace, each read in its own scope", async () => {
  const s = await setup();
  const { a, b } = await secondWorkspace(s.context, "ws_b");
  const other = await call(router.tables.create, { name: "Theirs" }, { context: b });
  for (let i = 0; i < 3; i++) {
    await call(router.files.upload, { tableId: s.table.id, file: new File([`a ${i}`], "a.txt") }, { context: a });
    await call(router.files.upload, { tableId: other.id, file: new File([`b ${i}`], "b.txt") }, { context: b });
  }
  setTenancy(s.context.db, {
    ...shared,
    each: async (db, scopes, work) => {
      for (const scope of await scopes(db)) await inScope(scope, work);
    },
  });
  onTestFinished(() => setTenancy(s.context.db, shared));
  expect((await textScopes(s.context.db)).map((x) => x.workspaceId)).toEqual([s.context.workspaceId, "ws_b"]);
  const read = vi.spyOn(s.context.files, "read");
  await inScope(SYSTEM, () => s.pass());
  expect(read).toHaveBeenCalledTimes(4);
  await inScope(SYSTEM, () => s.pass());
  const all = await s.context.db.select({ workspaceId: attachmentTexts.workspaceId, text: attachmentTexts.text }).from(attachmentTexts);
  expect(all).toHaveLength(6);
  expect(all.every((t) => t.text.startsWith(t.workspaceId === "ws_b" ? "b" : "a"))).toBe(true);
  expect(await textScopes(s.context.db)).toEqual([]);
  expect(await s.context.db.select({ id: workspaces.id }).from(workspaces)).toHaveLength(2);
});

test("files the store fails to give don't hold back the others, and are tried again once the others are read", async () => {
  const s = await setup();
  const bad: string[] = [];
  for (let i = 0; i < 4; i++) bad.push(await s.upload(`bad ${i}`));
  const good = await s.upload("good");
  let broken = true;
  const store: FileStore = {
    ...s.context.files,
    read: async (owner, id) => (broken && bad.includes(id) ? Promise.reject(new Error("disk")) : s.context.files.read(owner, id)),
  };
  const failed = new Set<string>();
  const pass = () => readNewTexts(s.context.db, store, { failed });
  await pass();
  expect(await s.context.db.select({ id: attachmentTexts.attachmentId }).from(attachmentTexts)).toEqual([]);
  await pass();
  expect(await kept(s.context, good)).toMatchObject({ state: "ok" });
  broken = false;
  await pass();
  await pass();
  for (const id of bad) expect(await kept(s.context, id)).toMatchObject({ state: "ok" });
});

test("a Word file the busy server couldn't read in time keeps no state, and a later pass reads it", async () => {
  const s = await setup();
  const id = await s.upload(docx(wordP("later")));
  onTestFinished(() => void (readLimits.wallMs = 60_000));
  readLimits.wallMs = 1;
  const failed = new Set<string>();
  await readNewTexts(s.context.db, s.context.files, { failed });
  expect(await kept(s.context, id)).toBeUndefined();
  readLimits.wallMs = 60_000;
  // The first pass leaves it out, as a file whose read threw; the next, with no other waiting, reads it.
  await readNewTexts(s.context.db, s.context.files, { failed });
  await readNewTexts(s.context.db, s.context.files, { failed });
  expect(await kept(s.context, id)).toMatchObject({ state: "ok", text: "later\n" });
});

test("a PDF the busy server couldn't read in time keeps no state, and a later pass reads it", async () => {
  const s = await setup();
  const id = await s.upload(pdf(["later"]));
  lowered(pdfLimits.text, { wallMs: 1 });
  const failed = new Set<string>();
  await readNewTexts(s.context.db, s.context.files, { failed });
  expect(await kept(s.context, id)).toBeUndefined();
  pdfLimits.text.wallMs = 60_000;
  await readNewTexts(s.context.db, s.context.files, { failed });
  await readNewTexts(s.context.db, s.context.files, { failed });
  expect(await kept(s.context, id)).toMatchObject({ state: "ok", text: "later" });
});

test("a file whose read keeps throwing is read three times in all, then left out until the process restarts", async () => {
  const s = await setup();
  const id = await s.upload(pdf(["at last"]));
  lowered(pdfLimits.text, { wallMs: 1 });
  const [failed, tries] = [new Set<string>(), new Map<string, number>()];
  // Read, then left out once no other waits, and so on.
  for (let i = 0; i < 2 * MAX_TEXT_TRIES + 2; i++) await readNewTexts(s.context.db, s.context.files, { failed, tries });
  expect(tries.get(id)).toBe(MAX_TEXT_TRIES);
  pdfLimits.text.wallMs = 60_000;
  await readNewTexts(s.context.db, s.context.files, { failed, tries });
  await readNewTexts(s.context.db, s.context.files, { failed, tries });
  expect(await kept(s.context, id)).toBeUndefined();
  // A restart forgets them, and nothing was kept: it is read.
  await s.pass();
  expect(await kept(s.context, id)).toMatchObject({ state: "ok", text: "at last" });
});

test("two passes reading the same file, or a file deleted while it is read, end well", async () => {
  const s = await setup();
  const twice = await s.upload("twice");
  await Promise.all([s.pass(), s.pass()]);
  expect(await kept(s.context, twice)).toMatchObject({ state: "ok" });
  const gone = await s.upload("gone");
  const failed = new Set<string>();
  const store: FileStore = {
    ...s.context.files,
    read: async (owner, id) => {
      const bytes = await s.context.files.read(owner, id);
      await s.context.db.delete(attachments).where(eq(attachments.id, id));
      return bytes;
    },
  };
  await readNewTexts(s.context.db, store, { failed });
  expect(await kept(s.context, gone)).toBeUndefined();
  expect(failed.size).toBe(0);
});

test("the scheduler's tick starts a pass beside it: never two at once, and a stop leaves the file under way for the next start", async () => {
  const s = await setup();
  const ids = [await s.upload("first"), await s.upload("second")];
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  const store: FileStore = { ...s.context.files, read: async (...args) => (reads++, await held, s.context.files.read(...args)) };
  const engine = new Engine(s.context.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  let clock = Date.now();
  const scheduler = new Scheduler(s.context.db, engine, { now: () => new Date(clock), files: store });
  const timers = vi.spyOn(globalThis, "setInterval");
  onTestFinished(() => timers.mockRestore());
  scheduler.start();
  await vi.waitFor(() => expect(reads).toBe(1));
  // Later ticks complete while the read hangs, and none begins another.
  const next = timers.mock.calls.find(([, ms]) => ms === SCHEDULER_TICK_MS)![0] as () => void;
  clock += 60_000;
  await vi.waitFor(() => {
    next();
    expect(scheduler.sinceTick()).toBe(0);
  });
  expect(reads).toBe(1);
  const stopped = scheduler.stop();
  release();
  await stopped;
  expect(reads).toBe(1);
  for (const id of ids) expect(await kept(s.context, id)).toBeUndefined();

  const again = new Scheduler(s.context.db, engine, { files: s.context.files });
  again.start();
  onTestFinished(() => again.stop());
  await vi.waitFor(async () => {
    for (const id of ids) expect(await kept(s.context, id)).toMatchObject({ state: "ok" });
  });
});

test("a read is traced and counted by kind, state and size: no name, no text there, in the logs or in the Audit", async () => {
  const s = await setup();
  const before = (await s.context.db.select({ id: audit.id }).from(audit)).length;
  await s.upload("words-sentinel", "name-sentinel.txt");
  await s.upload(docx(wordP("word-sentinel")));
  await s.upload(PNG, "image-sentinel.png");
  const failing = await s.upload("failing");
  const t = await captureTelemetry();
  const store: FileStore = {
    ...s.context.files,
    read: (owner, id) => (id === failing ? Promise.reject(new Error("disk-sentinel")) : s.context.files.read(owner, id)),
  };
  await readNewTexts(s.context.db, store);
  const spans = t.spans().filter((x) => x.name === "files.extract");
  expect(spans.map((x) => x.attributes)).toEqual([
    expect.objectContaining({ "dispand.office.kind": "text", "dispand.result": "ok", "dispand.file.characters": 14 }),
    expect.objectContaining({ "dispand.office.kind": "word", "dispand.result": "ok", "dispand.file.characters": 14 }),
    expect.objectContaining({ "dispand.office.kind": "image", "dispand.result": "none", "dispand.file.characters": 0 }),
    expect.objectContaining({ "dispand.attachment.id": failing }),
  ]);
  const all = await t.all();
  expect(all).toContain("dispand.files.extracted");
  expect(all).toContain("files.extract failed");
  expect(all).not.toContain("sentinel");
  expect(await s.context.db.select({ id: audit.id }).from(audit)).toHaveLength(before);
});
