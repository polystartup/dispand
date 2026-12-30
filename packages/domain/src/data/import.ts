import Papa from "papaparse";
import { z } from "zod";
import { type Message, say } from "../messages/index.ts";
import { type Cell, type FieldSchema, IMPORTABLE_TYPES, MAX_FIELDS, parseCellText } from "./fields.ts";
import { officeRead, type SheetRefusal } from "./office.ts";
import { storableText } from "../text.ts";

// A CSV or Excel file read into a table's rows (`rows.import`): the procedure reads the file, this
// turns its bytes into cells, and says which cells couldn't be read, without writing anything.

/** The most rows one import adds. */
export const MAX_IMPORT_ROWS = 5_000;
/** The separators a file may use; the most likely one is taken. */
const SEPARATORS = [",", ";", "\t"];

export const DateOrder = z.enum(["day-first", "month-first"]);
/** How a number column writes its numbers: `1,234.5` (dot decimal) or `1.234,5` (comma decimal). */
export const NumberFormat = z.enum(["dot-decimal", "comma-decimal"]);
/**
 * Each column of the file, in order: the field it fills (none: left out) and, for a date field, how its dates are written;
 * for a number field, how its numbers are (none: a number that reads either way, `1,200`, is left unread).
 */
export const ColumnMap = z
  .array(z.object({ fieldId: z.string().max(100).nullable(), dates: DateOrder.optional(), numbers: NumberFormat.optional() }))
  .max(MAX_FIELDS);
export type ColumnMap = z.infer<typeof ColumnMap>;

/** A file's header and rows. `separator`: a CSV file's, null for a workbook. */
export type CsvFile = { header: string[]; rows: string[][]; separator: string | null } & Partial<Sheet>;
/**
 * What a workbook's sheet says besides: the workbook's sheets that hold a value and the one read; per row, the columns whose cell is a
 * date, already `YYYY-MM-DD` (its time of day after it if it has one), and the columns whose cell is a text; and per column, its formulas with no saved value.
 */
type Sheet = { sheets: string[]; sheet: string; dates: number[][]; texts: number[][]; emptyFormulas: { column: number; count: number }[] };

/** UTF-8 (a byte order mark dropped), or else Windows-1252, as older Excel saves CSV. Null for bytes that are neither: an image, say. */
export function decodeText(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return bytes.includes(0) ? null : new TextDecoder("windows-1252").decode(bytes);
  }
}

/**
 * The file's header and rows, or why it can't be read. Parsing stops at the first row past a
 * limit, so a file too long or too wide is refused without being read whole.
 */
export function readCsv(bytes: Uint8Array): CsvFile | { problem: Message } {
  const text = decodeText(bytes);
  if (text === null) return { problem: say("data.import.unreadable") };
  const records: string[][] = [];
  let problem: Message | null = null;
  // Row by row, so blank lines don't count and a file too long or too wide stops being read at once.
  const parsed = Papa.parse<string[]>(text, {
    delimitersToGuess: SEPARATORS,
    skipEmptyLines: "greedy",
    step: ({ data, errors }, parser) => {
      const quote = errors.find((e) => e.type === "Quotes");
      if (quote) problem = say("data.import.quotes", { row: records.length });
      else if (records.length > MAX_IMPORT_ROWS) problem = say("data.import.tooManyRows", { max: MAX_IMPORT_ROWS });
      else if (data.length > MAX_FIELDS) problem = say("data.import.tooManyColumns", { max: MAX_FIELDS });
      // A row wider than the header, but for empty cells at its end (as spreadsheets save them), would lose values.
      else if (records.length > 0 && data.slice(records[0]!.length).some((cell) => cell.trim() !== ""))
        problem = say("data.import.wider", { row: records.length, count: records[0]!.length });
      if (problem) return parser.abort();
      records.push(data);
    },
  });
  if (problem) return { problem };
  const [header, ...rows] = records;
  if (!header || rows.length === 0) return { problem: say("data.import.empty") };
  return { header: header.map((h) => h.trim()), rows, separator: parsed.meta.delimiter };
}

const REFUSED: Record<Exclude<SheetRefusal["reason"], "too-many-rows" | "too-many-columns">, (sheet: string) => Message> = {
  "not-office": () => say("data.import.unreadable"),
  unreadable: () => say("data.import.unreadable"),
  "old-format": () => say("data.import.otherFormat"),
  protected: () => say("data.import.protected"),
  "too-complex": () => say("data.import.tooComplex"),
  "not-started": () => say("data.import.notStarted"),
  busy: () => say("data.import.busy"),
  "no-sheet": (sheet) => say("data.import.noSheet", { sheet }),
};

/** A sheet that can't be imported: where others hold a value, the refusal names them, so that one of them can be asked for. */
function sheetRefused(key: "empty" | "tooManyRows" | "tooManyColumns", sheets: string[], sheet = sheets[0], max?: number): { problem: Message } {
  const limit = max === undefined ? undefined : { max };
  if (sheet === undefined || sheets.every((name) => name === sheet)) return { problem: say(`data.import.${key}`, limit) };
  return { problem: say(`data.import.${key}Sheet`, { ...limit, sheet, sheets }) };
}

/** An Excel file's sheet (the first that holds a value, or the one named) as `readCsv` gives a CSV file, or why it can't be read. */
export async function readXlsx(bytes: Uint8Array, sheet?: string): Promise<(CsvFile & Sheet) | { problem: Message }> {
  const read = await officeRead(bytes, { sheet, maxRows: MAX_IMPORT_ROWS, maxColumns: MAX_FIELDS });
  if ("sheets" in read && "reason" in read)
    return read.reason === "too-many-rows"
      ? sheetRefused("tooManyRows", read.sheets, sheet, MAX_IMPORT_ROWS)
      : sheetRefused("tooManyColumns", read.sheets, sheet, MAX_FIELDS);
  // `reason` is one of the reader's own refusals, each a key of REFUSED (a Semgrep dynamic-method false positive)
  // nosemgrep
  if ("reason" in read) return { problem: read.kind === "word" ? say("data.import.otherFormat") : REFUSED[read.reason](sheet ?? "") };
  const { header, rows, sheets, dates, texts, emptyFormulas } = read;
  if (rows.length === 0) return sheetRefused("empty", sheets, sheet);
  return { header, rows, separator: null, sheets, sheet: sheet ?? sheets[0]!, dates, texts, emptyFormulas };
}

/** Fields a column can fill. */
export const importable = (fields: FieldSchema[]) => fields.filter((f) => IMPORTABLE_TYPES.has(f.type));

/** Each column to the field of the same name (case and spaces aside), each field once. */
export function guessMap(header: string[], fields: FieldSchema[]): ColumnMap {
  const byName = new Map(importable(fields).map((f) => [f.name.trim().toLowerCase(), f]));
  return header.map((name) => {
    const field = byName.get(name.toLowerCase());
    if (field) byName.delete(name.toLowerCase());
    return { fieldId: field?.id ?? null, ...(field?.type === "date" ? { dates: "day-first" as const } : {}) };
  });
}

/** Why the map can't be used: a field missing, not importable, or filled twice; or the wrong number of columns. */
export function mapProblem(map: ColumnMap, header: string[], fields: FieldSchema[]): Message | null {
  if (map.length !== header.length) return say("data.import.columns", { count: header.length });
  const byId = new Map(importable(fields).map((f) => [f.id, f]));
  const used = new Set<string>();
  for (const { fieldId } of map) {
    if (fieldId === null) continue;
    if (!byId.has(fieldId) || used.has(fieldId)) return say("data.import.badField");
    used.add(fieldId);
  }
  return null;
}

const NUMERIC_DATE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/;

/** `31/12/2026` (day first) or `12/31/2026` (month first) as `2026-12-31`; anything else as it is. */
export function isoDate(text: string, order: z.infer<typeof DateOrder>): string {
  const m = NUMERIC_DATE.exec(text.trim());
  if (!m) return text;
  const [a, b, y] = [m[1]!, m[2]!, m[3]!];
  const [day, month] = order === "day-first" ? [a, b] : [b, a];
  // Two digits as spreadsheets read them: 00 to 29 in the 2000s, 30 to 99 in the 1900s.
  const year = y.length === 2 ? `${Number(y) < 30 ? "20" : "19"}${y}` : y;
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

/** One separator then exactly three digits: a thousands separator or a decimal mark, `1,200` or `1.200`. */
const EITHER_WAY = /^[+-]?\d{1,3}[.,]\d{3}$/;
/** A number grouped by thousands, in each of the two formats. */
const GROUPED = { "dot-decimal": /^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/, "comma-decimal": /^[+-]?\d{1,3}(\.\d{3})+(,\d+)?$/ };

/**
 * A number as `parseCellText` reads it (`1234.5`), from how its column writes numbers; null when it can't be told: a
 * number that reads either way without a format, or a separator the format doesn't use where it is.
 */
export function plainNumber(text: string, format: z.infer<typeof NumberFormat> | undefined): string | null {
  const t = text.replace(/\s/g, "");
  if (!format) return EITHER_WAY.test(t) ? null : text;
  const [thousands, decimal] = format === "dot-decimal" ? [",", "."] : [".", ","];
  if (GROUPED[format].test(t)) return t.split(thousands).join("").replace(decimal, ".");
  return t.includes(thousands) ? null : t.replace(decimal, ".");
}

/** Dispand's own download guards text starting with `=`, `+`, `-` or `@` with a `'` (`csv.ts`): read back, it goes. */
const unguarded = (text: string) => text.replace(/^'(?=[=+\-@])/, "");

export type Unreadable = { column: number; count: number; firstRow: number };

/**
 * Every row's cells by field id, and per column the cells that can't be read: they are left
 * empty. A workbook's date cell is that date, whatever the column's order of day and month. A row number is the file's line of data, the header not counted.
 */
export function rowsOf(file: CsvFile, map: ColumnMap, fields: FieldSchema[]): { values: Record<string, Cell>[]; unreadable: Unreadable[] } {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const unreadable = new Map<number, Unreadable>();
  const values = file.rows.map((cells, r) => {
    const row: Record<string, Cell> = {};
    map.forEach(({ fieldId, dates, numbers }, c) => {
      const field = fieldId === null ? undefined : byId.get(fieldId);
      if (!field) return;
      const text = cells[c] ?? "";
      // A workbook's cells are typed: a number cell is already plain and a date cell is that date; a number written as text is read as in a CSV.
      const plain =
        field.type === "date"
          ? file.dates?.[r]?.includes(c)
            ? text
            : isoDate(text, dates ?? "day-first")
          : field.type === "number" && (file.separator !== null || file.texts?.[r]?.includes(c))
            ? plainNumber(text, numbers)
            : file.separator === null
              ? text
              : unguarded(text);
      const parsed = plain === null ? null : parseCellText(field, plain);
      if (parsed?.ok) {
        if (parsed.value !== null) row[field.id] = parsed.value;
      } else {
        const seen = unreadable.get(c);
        if (seen) seen.count++;
        else unreadable.set(c, { column: c, count: 1, firstRow: r + 1 });
      }
    });
    return row;
  });
  return { values, unreadable: [...unreadable.values()] };
}

/** A new table's field names from a header: each column's own, trimmed and storable, or "Column N" when empty, made unique (as fields are, ignoring case). */
export function fieldNames(header: string[]): string[] {
  const seen = new Set<string>();
  return header.map((column, i) => {
    // Cut first, then made storable: a cut can split a surrogate pair.
    const base = storableText((column || `Column ${i + 1}`).slice(0, 95));
    let name = base;
    let n = 1;
    while (seen.has(name.toLowerCase())) name = `${base} ${++n}`;
    seen.add(name.toLowerCase());
    return name;
  });
}
