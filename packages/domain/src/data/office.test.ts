import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, onTestFinished, test } from "vitest";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { officeRead, readLimits } from "./office.ts";
import { bomb, cellText, docx, ole, wordP, wordTable, xlsx, zipOf } from "../cloud/test-office.ts";

// The one reader of Word and Excel files, on crafted ones: what it reads, and every way a file is refused.

afterEach(() => stopTelemetry());

const text = (bytes: Uint8Array) => officeRead(bytes, { text: true });

// A Word document of 400 pages: twelve paragraphs a page, each of six runs with the font, size and language Word writes on them,
// about 5 MB of XML and 4 s of processor time.
const run = (words: string) =>
  `<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/><w:lang w:val="en-GB"/></w:rPr><w:t xml:space="preserve">${words}</w:t></w:r>`;
const REPORT = Array.from({ length: 400 * 12 }, (_, i) => `<w:p>${run(`Paragraph ${i}, `)}${run("of a plain report ").repeat(5)}</w:p>`).join("");

/** The reader's limits lowered for one test. */
const lowered = (limits: Partial<typeof readLimits>) => {
  const was = { ...readLimits };
  Object.assign(readLimits, limits);
  onTestFinished(() => void Object.assign(readLimits, was));
};

/** A file of `/proc`, empty for a thread or process that ended since it was listed. */
const proc = (path: string) => {
  try {
    return readFileSync(`/proc/${path}`, "utf8");
  } catch {
    return "";
  }
};

/** The first reader child of this process, once it runs (Linux's `/proc`), by its heap's flag: its shell, then node in its place, under one pid. */
async function reader(): Promise<number> {
  for (;;) {
    for (const task of readdirSync("/proc/self/task"))
      for (const pid of proc(`self/task/${task}/children`).split(" ").filter(Boolean))
        if (proc(`${pid}/cmdline`).includes("--max-old-space-size=256")) return Number(pid);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a Word document reads as its paragraphs, one per line, and its tables as tab-separated rows", async () => {
  const body = `${wordP("Offer &amp; terms")}${wordTable([
    ["Item", "Price"],
    ["Desk", "120"],
  ])}${wordP("Signed.")}`;
  expect(await text(docx(body))).toEqual({ kind: "word", text: "Offer & terms\nItem\tPrice\nDesk\t120\nSigned.\n" });
});

test("a Word document reads as it stands: insertions kept, deletions and comments left out, a line break and a tab kept", async () => {
  const body =
    '<w:p><w:r><w:t>One</w:t><w:br/><w:t>two</w:t><w:tab/><w:t>three</w:t></w:r><w:ins w:id="1"><w:r><w:t> added</w:t></w:r></w:ins><w:del w:id="2"><w:r><w:delText> removed</w:delText></w:r></w:del><w:r><w:commentReference w:id="0"/></w:r></w:p>';
  expect(await text(docx(body))).toEqual({ kind: "word", text: "One\ntwo\tthree added\n" });
});

test("a cell of several paragraphs stays one cell of its row", async () => {
  // a Word table built from fixed strings, never HTML shown anywhere (a Semgrep XSS false positive)
  // nosemgrep
  const cell = `<w:tbl><w:tr><w:tc>${wordP("a")}${wordP("b")}</w:tc><w:tc>${wordP("c")}</w:tc></w:tr></w:tbl>`;
  expect(await text(docx(cell))).toEqual({ kind: "word", text: "a b\tc\n" });
});

// 46030 is 2026-01-08 in a workbook's count of days. A sheet's XML built from fixed strings, never HTML shown anywhere (a Semgrep XSS false positive)
// nosemgrep
const INVOICES = [
  `<row r="1">${cellText("Client")}${cellText("Due")}${cellText("Total")}${cellText("Paid")}</row>`,
  `<row r="2">${cellText("Acme")}<c s="1"><v>46030</v></c><c><v>1234.5</v></c><c t="b"><v>1</v></c></row>`,
  `<row r="3">${cellText("Sum")}<c/><c><f>SUM(C2:C2)</f><v>1234.5</v></c><c><f>NOW()</f></c></row>`,
].join("");

test("a workbook reads sheet by sheet, its dates as yyyy-mm-dd, a formula as its saved value and nothing when it has none", async () => {
  const notes = `<row r="1">${cellText("one\ntwo")}</row>`;
  expect(
    await text(
      xlsx([
        ["Invoices", INVOICES],
        ["Notes", notes],
      ]),
    ),
  ).toEqual({
    kind: "excel",
    text: "Sheet: Invoices\nClient\tDue\tTotal\tPaid\nAcme\t2026-01-08\t1234.5\ttrue\nSum\t\t1234.5\t\n\nSheet: Notes\none two\n",
  });
});

test.each([
  ["a time", 0.75, "h:mm", "18:00"],
  ["a time, built in", 0.75, 20, "18:00"],
  ["a time with AM/PM and a language", 0.75, "[$-409]h:mm AM/PM;@", "18:00"],
  ["a time with seconds", 0.7502199074, "h:mm:ss", "18:00:19"],
  ["minutes and seconds, built in", 0.00381944444, 45, "00:05:30"],
  ["a duration", 38.5 / 24, "[h]:mm", "38:30"],
  ["a duration with seconds, built in", 38.5 / 24, 46, "38:30"],
  ["a duration in minutes", 38.5 / 24, "[mm]:ss", "38:30"],
  ["a duration of odd seconds", 330 / 86_400, "[mm]:ss", "00:05:30"],
  ["a duration with a unit", 38.5 / 24, '[h]:mm" days"', "38:30"],
  ["a long duration", 2000 / 24, "[h]:mm", "2000:00"],
  ["a negative duration", -1.5 / 24, "[h]:mm;-[h]:mm", "-01:30"],
  ["a date", 46030, "dd/mm/yyyy", "2026-01-08"],
  ["a month", 46030, "mmm yy", "2026-01-08"],
  ["a date with a time", 46030 + 9.5 / 24, "dd/mm/yyyy hh:mm", "2026-01-08 09:30"],
  ["a date with a time, built in", 46030 + 9.5 / 24, 22, "2026-01-08 09:30"],
  ["a date with a time its format hides", 46030 + 9.5 / 24, 14, "2026-01-08 09:30"],
  ["a date with seconds", 46030 + 34_215 / 86_400, "yyyy-mm-dd h:mm:ss", "2026-01-08 09:30:15"],
  ["a plain number", 38.5, "0.00", "38.5"],
])("%s in a workbook (%s as %s) reads as %s", async (_, serial, format, read) => {
  const row = `<row r="1"><c s="2"><v>${serial}</v></c></row>`;
  expect(await text(xlsx([["Hours", row]], { formats: [format] }))).toEqual({ kind: "excel", text: `Sheet: Hours\n${read}\n` });
});

test("a workbook whose days count from 1904 reads the same times and durations", async () => {
  const row = `<row r="1"><c s="2"><v>${38.5 / 24}</v></c><c s="2"><v>${2000 / 24}</v></c><c s="3"><v>0.75</v></c><c s="1"><v>${46030 - 1462}</v></c></row>`;
  const file = xlsx([["Hours", row]], { formats: ["[h]:mm", "h:mm"], date1904: true });
  expect(await text(file)).toEqual({ kind: "excel", text: "Sheet: Hours\n38:30\t2000:00\t18:00\t2026-01-08\n" });
});

test("at most two files are read at once: a third waits for one of the first two", async () => {
  const slow = docx(wordP("x".repeat(80)).repeat(30_000));
  const done: string[] = [];
  const read = (name: string, bytes: Uint8Array) => text(bytes).then((r) => (expect(r).toHaveProperty("text"), done.push(name)));
  await Promise.all([read("slow", slow), read("slow", slow), read("small", docx(wordP("x")))]);
  expect(done[0]).toBe("slow");
});

test("a Word document of 400 pages is read whole", async () => {
  expect(REPORT.length).toBeGreaterThan(4_500_000);
  const read = await text(docx(REPORT));
  expect(read).toMatchObject({ kind: "word" });
  expect("text" in read && read.text.split("\n").at(-2)).toMatch(/^Paragraph 4799, of a plain report/);
});

// `reader()` finds the child in Linux's `/proc`, which macOS hasn't.
test.skipIf(process.platform !== "linux")("a reader starved of the processor is still read: only its own processor time counts, not the clock", async () => {
  // A small document takes about 0.2 s of processor time.
  lowered({ cpuSeconds: 2 });
  const read = text(docx(wordP("starved")));
  const pid = await reader();
  process.kill(pid, "SIGSTOP");
  await new Promise((resolve) => setTimeout(resolve, 3500));
  process.kill(pid, "SIGCONT");
  expect(await read).toEqual({ kind: "word", text: "starved\n" });
});

test("a reader past its processor time is killed, and the file is too complex", async () => {
  lowered({ cpuSeconds: 1 });
  expect(await text(docx(REPORT))).toEqual({ kind: "word", reason: "too-complex" });
});

test.skipIf(process.platform !== "linux")("a reader still running past the clock's limit is the busy server's, not the file's", async () => {
  lowered({ wallMs: 1000 });
  const read = text(docx(wordP("x")));
  process.kill(await reader(), "SIGSTOP");
  expect(await read).toMatchObject({ reason: "busy" });
});

test("a child that couldn't start is no fault of the file", async () => {
  const node = process.execPath;
  onTestFinished(() => void (process.execPath = node));
  process.execPath = "/nowhere/node";
  expect(await text(docx(wordP("x")))).toEqual({ reason: "not-started" });
});

test("one sheet reads as its header and rows, with the names of them all: the first, or the one named", async () => {
  const file = xlsx([
    ["Invoices", INVOICES],
    ["Notes", `<row r="2">${cellText("Note")}</row><row r="3">${cellText("Call")}</row>`],
  ]);
  expect(await officeRead(file, {})).toEqual({
    kind: "excel",
    sheets: ["Invoices", "Notes"],
    header: ["Client", "Due", "Total", "Paid"],
    rows: [
      ["Acme", "2026-01-08", "1234.5", "true"],
      ["Sum", "", "1234.5", ""],
    ],
    dates: [[1], []],
    texts: [[0], [0]],
    emptyFormulas: [{ column: 3, count: 1 }],
  });
  expect(await officeRead(file, { sheet: "Notes" })).toMatchObject({ header: ["Note"], rows: [["Call"]] });
  expect(await officeRead(file, { sheet: "Gone" })).toEqual({ kind: "excel", reason: "no-sheet" });
  expect(await officeRead(docx(wordP("x")), {})).toEqual({ kind: "word", reason: "unreadable" });
});

test("a sheet past the rows or columns asked for is refused by the child, blank rows not counted", async () => {
  const row = (n: number, cells: string) => `<row r="${n}">${cells}</row>`;
  const file = xlsx([["Data", row(1, cellText("A") + cellText("B")) + row(2, cellText("1")) + row(5, cellText("2"))]]);
  expect(await officeRead(file, { maxRows: 2, maxColumns: 2 })).toMatchObject({
    rows: [
      ["1", ""],
      ["2", ""],
    ],
  });
  expect(await officeRead(file, { maxRows: 1 })).toEqual({ kind: "excel", reason: "too-many-rows", sheets: ["Data"] });
  expect(await officeRead(file, { maxColumns: 1 })).toEqual({ kind: "excel", reason: "too-many-columns", sheets: ["Data"] });
});

test("a workbook with macros is read as its values, its VBA part left alone", async () => {
  const file = xlsx([["Data", `<row r="1">${cellText("kept")}</row>`]], { macros: true, extra: { "xl/vbaProject.bin": ole(false) } });
  expect(await text(file)).toEqual({ kind: "excel", text: "Sheet: Data\nkept\n" });
});

test("a link to another workbook is never fetched: the value saved here is read", async () => {
  let asked = 0;
  const server = createServer((_req, res) => (asked++, res.end())).listen(0, "127.0.0.1");
  onTestFinished(() => void server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/other.xlsx`;
  const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const file = xlsx([["Data", `<row r="1"><c><f>[1]Sheet1!A1</f><v>7</v></c></row>`]], {
    links: `<Relationship Id="x1" Type="${REL}/externalLink" Target="externalLinks/externalLink1.xml"/>`,
    extra: {
      "xl/externalLinks/externalLink1.xml": `<externalLink xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><externalBook r:id="rId1"/></externalLink>`,
      "xl/externalLinks/_rels/externalLink1.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/externalLinkPath" Target="${url}" TargetMode="External"/></Relationships>`,
    },
  });
  expect(await text(file)).toEqual({ kind: "excel", text: "Sheet: Data\n7\n" });
  expect(asked).toBe(0);
});

test("a sheet of 100,000 rows is read whole", async () => {
  const rows = Array.from({ length: 100_000 }, (_, i) => `<row r="${i + 1}"><c><v>${i}</v></c>${cellText(`name ${i}`)}<c s="1"><v>46030</v></c></row>`);
  const read = await text(xlsx([["Big", rows.join("")]]));
  expect("text" in read && read.text.split("\n").at(-2)).toBe("99999\tname 99999\t2026-01-08");
});

test.each([
  ["word", false, "too-complex"],
  ["word", true, "too-complex"],
  ["excel", false, "too-complex"],
  // Its part is longer deflated than the 100 bytes it declares could need: refused before anything is inflated.
  ["excel", true, "unreadable"],
] as const)("a %s zip bomb (its declared size a lie: %s) ends as %s within the time limit, this process untouched", async (kind, lie, reason) => {
  const file = bomb(kind, 600, lie);
  expect(file.length).toBeLessThan(1024 * 1024);
  const before = process.memoryUsage().rss;
  const started = performance.now();
  expect(await text(file)).toEqual({ kind, reason });
  expect(performance.now() - started).toBeLessThan(11_000);
  expect(process.memoryUsage().rss - before).toBeLessThan(100 * 1024 * 1024);
});

test.each([false, true])("a zip bomb asked for as a sheet ends the same way (its declared size a lie: %s)", async (lie) => {
  const started = performance.now();
  expect(await officeRead(bomb("excel", 600, lie), {})).toEqual({ kind: "excel", reason: lie ? "unreadable" : "too-complex" });
  expect(performance.now() - started).toBeLessThan(11_000);
});

test("a file with a password, an old format, another zip, a renamed image and a broken file each get their reason", async () => {
  expect(await text(ole(true))).toEqual({ reason: "protected" });
  expect(await text(ole(false))).toEqual({ reason: "old-format" });
  expect(await text(zipOf({ "notes.txt": "hi" }))).toEqual({ reason: "not-office" });
  expect(await text(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toEqual({ reason: "not-office" });
  expect(await text(docx(wordP("cut short")).subarray(0, 200))).toEqual({ reason: "unreadable" });
  expect(
    await text(zipOf({ "[Content_Types].xml": '<Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' })),
  ).toEqual({
    kind: "excel",
    reason: "unreadable",
  });
});

test("a read is traced and counted by kinds, outcome and size, never by a sheet's name, a cell or a text", async () => {
  const t = await captureTelemetry();
  const file = xlsx([["Salaries-sentinel", `<row r="1">${cellText("cell-sentinel")}</row>`]]);
  await text(file);
  await text(ole(true));
  expect(t.spans().map((s) => [s.name, s.attributes])).toEqual([
    ["office.read", { "dispand.office.want": "text", "dispand.office.kind": "excel", "dispand.result": "ok", "dispand.office.bytes": file.length }],
    ["office.read", { "dispand.office.want": "text", "dispand.result": "protected", "dispand.office.bytes": ole(true).length }],
  ]);
  const all = await t.all();
  expect(all).toContain("dispand.office.read");
  expect(all).not.toContain("sentinel");
});
