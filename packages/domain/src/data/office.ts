import { execFile, type ExecFileException } from "node:child_process";
import { inSpan, meter, tracer } from "../telemetry/index.ts";

// The one reader of Word (`.docx`) and Excel (`.xlsx`, `.xlsm`) files. A file may come from anyone, so nothing of it is opened in the
// server's own process: a child reads it (`officeRead`), and decides what it is by its bytes, never by its name.

const traces = tracer("files");
const counts = meter("files");

/**
 * How much processor time the child may take to read one file, counted by the kernel over all its threads (`ulimit -t`), and how
 * long it may last on the clock: a busy machine slows a read without making it the file's fault. A 400-page document takes about 4 s
 * of processor time. Tests lower them.
 */
export const readLimits = { cpuSeconds: 20, wallMs: 60_000 };
/** With how much memory the child may read one file, and how much it may answer. */
const READ_HEAP_MB = 256;
/** All of the child's memory, not its heap alone: what a zip inflates to is held outside the heap, and its declared sizes can lie. */
const READ_RSS_MB = 512;
const READ_OUTPUT_BYTES = 8 * 1024 * 1024;
/** How many children read at once in this process: more would starve each other of time and the server of memory. */
const MAX_READS = 2;

type OfficeKind = "word" | "excel";
/**
 * Why a file wasn't read: not Word or Excel, encrypted, `.doc` or `.xls`, past the child's limits, broken, or (no fault of the file)
 * its child couldn't start or the machine was too busy to finish it in time: never kept as the file's verdict.
 */
export type OfficeReason = "not-office" | "protected" | "old-format" | "too-complex" | "unreadable" | "not-started" | "busy";
export type OfficeRefusal = { kind?: OfficeKind; reason: OfficeReason };
export type OfficeText = { kind: OfficeKind; text: string };
/** One sheet asked for, by name (none: the first that holds a value), and the most rows and columns it may have. */
type SheetWant = { sheet?: string; maxRows?: number; maxColumns?: number };
/**
 * One sheet's header (its first row with a value) and the rows after it, blank ones left out, with the name of every sheet that holds a
 * value. `dates`: per row, the columns whose cell is a date (`YYYY-MM-DD`, its time of day after it if it has one). `texts`: per row, the columns whose cell is a text. `emptyFormulas`: per column, the formulas with no saved value, which read as empty.
 */
type OfficeSheet = {
  kind: "excel";
  sheets: string[];
  header: string[];
  rows: string[][];
  dates: number[][];
  texts: number[][];
  emptyFormulas: { column: number; count: number }[];
};
/** `sheets`: with too many rows or columns, the name of every sheet that holds a value, as another may be read. */
export type SheetRefusal = { kind?: OfficeKind } & ({ reason: OfficeReason | "no-sheet" } | { reason: "too-many-rows" | "too-many-columns"; sheets: string[] });

/** The flags of a child that reads a file from anyone: its heap, and permissions that leave it no network, no process and no write. */
export const readerFlags = (heapMb: number) => [`--max-old-space-size=${heapMb}`, "--permission", "--allow-fs-read=*", "--allow-worker", "--input-type=module"];

/** The start of such a child's script: `watchMemory` watches all of its memory from a thread, which a busy read doesn't hold back, and kills it past `READ_RSS_MB`. */
export const WATCH_MEMORY = `
import { once } from "node:events";
import { Worker } from "node:worker_threads";
const watchMemory = () => once(new Worker(
  "setInterval(() => process.memoryUsage.rss() > ${READ_RSS_MB * 1024 * 1024} && process.kill(process.pid, 'SIGKILL'), 5)",
  { eval: true },
), "online");`;

/**
 * The child: the file on stdin; on stdout what it is, on a line, then the answer in JSON. It starts by watching its own memory
 * (`WATCH_MEMORY`). mammoth's `extractRawText` puts each cell of a table on lines of its own, so the
 * document it parsed is read through its `transformDocument` hook instead, and emptied: no HTML is made.
 */
const READ_SCRIPT = `${WATCH_MEMORY}
import { randomUUID } from "node:crypto";
const [want, fflate, mammoth, excel] = process.argv.slice(1);
const { text, sheet, maxRows, maxColumns } = JSON.parse(want);
const fail = (why) => { throw new Error(why); };
const answer = (value) => process.stdout.write(JSON.stringify(value), () => process.exit(0));
await watchMemory();
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const bytes = Buffer.concat(chunks);

const oneLine = (s) => s.replace(/\\s+/g, " ").trim();
const words = (el) => {
  if (el.type === "text") return el.value;
  if (el.type === "tab") return "\\t";
  if (el.type === "break") return "\\n";
  if (el.type === "tableRow") return el.children.map((c) => oneLine(words(c))).join("\\t") + "\\n";
  return (el.children ?? []).map(words).join("") + (el.type === "paragraph" ? "\\n" : "");
};
// The built-in formats that hold a time or a duration, by id: a workbook doesn't write their codes.
const BUILT_IN = {
  18: "h:mm", 19: "h:mm:ss", 20: "h:mm", 21: "h:mm:ss", 32: "h:mm", 33: "h:mm:ss", 45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss",
  75: "h:mm", 76: "h:mm:ss", 78: "mm:ss", 79: "[h]:mm:ss", 80: "mm:ss",
};
const two = (n) => String(n).padStart(2, "0");
/** A date, time or duration, told apart by its cell's number format. \`from1904\`: whether the workbook's days count from 1904, not 1900. */
function dateText(value, { format, formatId }, from1904) {
  if (isNaN(value)) return "";
  // The format of a positive value, without its literal text and AM/PM, then without its colours, languages and conditions.
  const code = (format ?? BUILT_IN[formatId] ?? "").toLowerCase().replace(/\\\\.|_.|"[^"]*"|am\\/pm|a\\/p/g, " ").split(";")[0];
  const units = code.replace(/\\[[^\\]]*\\]/g, "");
  // Days are stored as fractions: to the second, as Excel shows them.
  const at = new Date(Math.round(value / 1000) * 1000);
  if (/\\[(h+|m+|s+)\\]/.test(code)) {
    const since = (at - (from1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31))) / 1000;
    // The 1900 calendar has a 29 February that never was, its day 60, which the library takes out of every later day.
    // shortcut: days 59 and 60 come as one date, so 1440 to 1464 hours read 24 hours short; until the library gives a cell's raw number.
    const total = !from1904 && since >= 60 * 86400 ? since + 86400 : since;
    const s = Math.abs(total);
    const seconds = /s/.test(code) && s % 60 ? ":" + two(s % 60) : "";
    return (total < 0 ? "-" : "") + two(Math.floor(s / 3600)) + ":" + two(Math.floor(s / 60) % 60) + seconds;
  }
  const [day, time] = at.toISOString().split("T");
  const clock = time.slice(0, /s/.test(units) ? 8 : 5);
  // Before the 1900 calendar's first day there is only a time.
  if ((/[hs]/.test(units) && !/[ydegb]|mmm/.test(units)) || (!from1904 && at < Date.UTC(1900, 0, 1))) return clock;
  return time.startsWith("00:00:00") ? day : day + " " + clock;
}
const cellOf = (from1904) => (c) => (c.value === null ? "" : c.value instanceof Date ? dateText(c.value, c, from1904) : oneLine(String(c.value)));

// The library leaves out a formula with no saved value, as if its cell weren't there. Before it reads a sheet, each such cell is
// given a text of this read's own, so it can be counted. A formula saved as an empty text has a value: it isn't one.
const EMPTY_FORMULA = randomUUID();
const FORMULA = /<((?:\\w+:)?)c\\b([^>]*)>\\s*<\\1f\\b(?:[^>]*\\/>|[^>]*>[^<]*<\\/\\1f>)\\s*(<\\1v\\s*\\/>|<\\1v\\s*>\\s*<\\/\\1v>)?\\s*<\\/\\1c>/g;
function markFormulas() {
  const parts = unzipSync(bytes, { filter: (f) => f.name.endsWith(".xml") || f.name.endsWith(".xml.rels") });
  let found = false;
  for (const name of Object.keys(parts)) {
    if (!name.includes("worksheets/")) continue;
    // Latin 1 keeps every byte as it is.
    const xml = Buffer.from(parts[name]).toString("latin1");
    const marked = xml.replace(FORMULA, (cell, ns, attributes, value) => {
      if (value && /\\st=["']str["']/.test(attributes)) return cell;
      const at = /\\sr=(?:"[^"]*"|'[^']*')/.exec(attributes)?.[0] ?? "";
      return "<" + ns + "c" + at + ' t="str"><' + ns + "v>" + EMPTY_FORMULA + "</" + ns + "v></" + ns + "c>";
    });
    if (marked === xml) continue;
    parts[name] = Buffer.from(marked, "latin1");
    found = true;
  }
  return found ? Buffer.from(zipSync(parts, { level: 0 })) : bytes;
}
const filled = (c) => c.value !== null && c.value !== EMPTY_FORMULA;

function readSheet(sheets, cell) {
  // As the text mode reads it, but a text keeps its line breaks.
  const textOf = (c) => (!filled(c) ? "" : typeof c.value === "string" ? c.value : cell(c));
  const isDay = (c) => c.value instanceof Date && /^\\d{4}-\\d\\d-\\d\\d/.test(cell(c));
  const holding = sheets.filter((s) => s.cells.some((r) => r.some(filled)));
  const one = sheet === undefined ? holding[0] : sheets.find((s) => s.sheet === sheet);
  if (sheet !== undefined && !one) return { reason: "no-sheet" };
  const names = holding.map((s) => s.sheet);
  const [header = [], ...rows] = (one?.cells ?? []).filter((r) => r.some(filled));
  if (rows.length > maxRows) return { reason: "too-many-rows", sheets: names };
  if (header.length > maxColumns) return { reason: "too-many-columns", sheets: names };
  return {
    sheets: names,
    header: header.map((c) => oneLine(textOf(c))),
    rows: rows.map((r) => r.map(textOf)),
    dates: rows.map((r) => r.flatMap((c, column) => (isDay(c) ? [column] : []))),
    texts: rows.map((r) => r.flatMap((c, column) => (filled(c) && typeof c.value === "string" ? [column] : []))),
    emptyFormulas: header.map((_, column) => ({ column, count: rows.filter((r) => r[column].value === EMPTY_FORMULA).length })).filter((e) => e.count > 0),
  };
}

async function read(kind) {
  if (kind === "word") {
    if (!text) throw new Error("not a workbook");
    let found = "";
    const { default: { convertToHtml } } = await import(mammoth);
    await convertToHtml({ buffer: bytes }, { transformDocument: (doc) => ((found = words(doc)), { ...doc, children: [] }) });
    return { text: found };
  }
  // A part over twice as long deflated as its declared size lies about it, however often its writer flushed: the library would inflate
  // all of it before failing.
  unzipSync(bytes, { filter: (f) => (f.compression && f.size > 2 * f.originalSize + 1024 ? fail("a size a lie") : false) });
  const { default: readXlsx } = await import(excel);
  const cell = cellOf(/<(\\w+:)?workbookPr\\s[^>]*date1904=["'](1|true)["']/.test(part("xl/workbook.xml")));
  const sheets = await readXlsx(text ? bytes : markFormulas(), { detailed: true });
  if (!text) return readSheet(sheets, cell);
  return { text: sheets.map((s) => "Sheet: " + s.sheet + "\\n" + s.cells.map((r) => r.map(cell).join("\\t") + "\\n").join("")).join("\\n") };
}

/** A small part of the zip as text: as much as the zip says it holds, and never more than 1 MiB. */
function part(name) {
  const data = unzipSync(bytes, { filter: (f) => f.name === name && f.originalSize <= 1048576 })[name];
  return data ? Buffer.from(data).toString() : "";
}

function kindOf() {
  if (bytes.readUInt32BE(0) === 0xd0cf11e0) return { reason: bytes.includes(Buffer.from("EncryptionInfo", "utf16le")) ? "protected" : "old-format" };
  if (bytes.readUInt32BE(0) !== 0x504b0304) return { reason: "not-office" };
  const said = part("[Content_Types].xml");
  if (said.includes("wordprocessingml.document.main+xml") || said.includes("ms-word.document.macroEnabled.main+xml")) return { kind: "word" };
  if (said.includes("spreadsheetml.sheet.main+xml") || said.includes("ms-excel.sheet.macroEnabled.main+xml")) return { kind: "excel" };
  return { reason: "not-office" };
}

const { unzipSync, zipSync } = await import(fflate);
try {
  const { kind, reason } = kindOf();
  process.stdout.write((kind ?? "") + "\\n");
  answer(reason ? { reason } : await read(kind));
} catch (err) {
  // A string, an array or a stack past what the engine holds.
  answer({ reason: err instanceof RangeError ? "too-complex" : "unreadable" });
}`;

/** Whether the first bytes are a zip's or an OLE file's, which Office files are: only then is the child asked. */
export const isOffice = (bytes: Uint8Array) => ["504b0304", "d0cf11e0"].includes(Buffer.from(bytes.subarray(0, 4)).toString("hex"));

/**
 * Why a reader child gave no answer (`readerChild`): killed past its processor time, its memory or its output, or ended by V8 at its
 * heap's (`too-complex`: the file's fault); still running at the clock's limit (`busy`: the machine's, never the file's verdict); stopped
 * by its `signal` (`stopped`); never started (`not-started`); or ended by itself with an error (`ended`).
 */
export type ChildFailure = "too-complex" | "busy" | "stopped" | "not-started" | "ended";

function failureOf(err: ExecFileException, signal?: AbortSignal): ChildFailure {
  // Stopped on purpose: Node kills it through the signal, which is neither the file's fault nor a busy machine.
  if (signal?.aborted) return "stopped";
  // Killed past its output (which Node does as for its clock, so it is told first).
  if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "too-complex";
  // Killed by Node at its clock's limit (`killed`, never set by the kernel or the child itself): the machine was busy.
  if (err.killed) return "busy";
  // Killed past its processor time or memory, or ended by V8 at its heap's.
  if (err.signal) return "too-complex";
  // The shell never started (a string code), or couldn't run node (126, 127).
  if (typeof err.code === "string" || err.code === 126 || err.code === 127) return "not-started";
  return "ended";
}

/**
 * Runs a child that reads a file from anyone: node with `args` and no environment, the file on its stdin. It starts through `/bin/sh` only
 * to set its processor time (`ulimit -t`), counted by the kernel over all its threads, so a busy machine slows a read without making it the
 * file's fault; it is killed past `wallMs` on the clock or `maxBuffer` bytes of output (stderr's counts as stdout's). Gives what it wrote,
 * with why it gave no answer.
 */
export function readerChild(
  args: string[],
  limits: { cpuSeconds: number; wallMs: number },
  options: { input: Uint8Array; maxBuffer: number; signal?: AbortSignal },
): Promise<{ stdout: string; failure?: ChildFailure }> {
  return new Promise((resolve) => {
    const child = execFile(
      "/bin/sh",
      // Node and its arguments pass as the shell's own (`$0`, `"$@"`), never in its script. Past the limit, Linux kills the child
      // (SIGKILL: `ulimit -t` sets the hard limit too); macOS is expected to send SIGXCPU, which ends it as well.
      ["-c", `ulimit -t ${limits.cpuSeconds}; exec "$0" "$@"`, process.execPath, ...args],
      { env: {}, timeout: limits.wallMs, killSignal: "SIGKILL", maxBuffer: options.maxBuffer, signal: options.signal },
      (err, stdout) => resolve(err ? { stdout, failure: failureOf(err, options.signal) } : { stdout }),
    );
    child.stdin?.on("error", () => undefined).end(options.input);
  });
}

async function inChild(bytes: Uint8Array, want: object): Promise<OfficeText | OfficeSheet | SheetRefusal> {
  const libraries = [import.meta.resolve("fflate"), import.meta.resolve("mammoth"), import.meta.resolve("read-excel-file/node")];
  const { stdout, failure } = await readerChild([...readerFlags(READ_HEAP_MB), "-e", READ_SCRIPT, JSON.stringify(want), ...libraries], readLimits, {
    input: bytes,
    maxBuffer: READ_OUTPUT_BYTES,
  });
  const end = stdout.indexOf("\n");
  const kind = end > 0 ? { kind: stdout.slice(0, end) as OfficeKind } : {};
  if (!failure) return { ...kind, ...(JSON.parse(stdout.slice(end + 1)) as Awaited<ReturnType<typeof inChild>>) };
  if (failure === "too-complex" || failure === "busy") return { ...kind, reason: failure };
  // Ended before it said what the file is, or never there: the file has no part in it.
  return { ...kind, reason: failure === "ended" && end > 0 ? "unreadable" : "not-started" };
}

let reading = 0;
const waiting: (() => void)[] = [];

/** Runs `read` once fewer than `MAX_READS` others run, first come first served: its child's time counts from then. */
async function inTurn<T>(read: () => Promise<T>): Promise<T> {
  // One that ends hands its place to the next, so `reading` stays as it is.
  if (reading >= MAX_READS) await new Promise<void>((resolve) => waiting.push(resolve));
  else reading++;
  try {
    return await read();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else reading--;
  }
}

/**
 * What a Word or Excel file holds, for a model (`text`: a document's paragraphs and tables, a workbook's sheets one after the other) or
 * as one sheet (the first that holds a value, or the one named), or why it can't be read. Read in a child process with no environment and no network, 256 MB
 * of heap (512 MB of memory in all), 20 seconds of processor time and 8 MB of answer: past any of them the child is killed, and the file is
 * `too-complex`. One still running after 60 seconds on the clock is killed as `busy`: no fault of the file, to try again later. At
 * most `MAX_READS` run at once, the others wait. Macros are never opened, links never followed, and a formula is its saved value.
 */
export function officeRead(bytes: Uint8Array, want: { text: true }): Promise<OfficeText | OfficeRefusal>;
export function officeRead(bytes: Uint8Array, want: SheetWant): Promise<OfficeSheet | SheetRefusal>;
export function officeRead(bytes: Uint8Array, want: { text?: true } & SheetWant): Promise<OfficeText | OfficeSheet | SheetRefusal> {
  const asked = { "dispand.office.want": want.text ? "text" : "sheet", "dispand.office.bytes": bytes.length };
  return inSpan(
    traces,
    "office.read",
    asked,
    () => "OfficeReadError",
    async (span) => {
      const read = await inTurn(() => inChild(bytes, want));
      const outcome = { ...(read.kind ? { "dispand.office.kind": read.kind } : {}), "dispand.result": "reason" in read ? read.reason : "ok" };
      span.setAttributes(outcome);
      counts.counter("dispand.office.read").add(1, outcome);
      return read;
    },
  );
}
