import Papa from "papaparse";
import { z } from "zod";
import { type Message, say } from "../messages/index.ts";
import { type Cell, type FieldSchema, IMPORTABLE_TYPES, parseCellText } from "./fields.ts";
import { MAX_FIELDS } from "./tables.ts";
import { storableText } from "../text.ts";

// A CSV file read into a table's rows (`rows.import`). Pure: the procedure reads the file, this
// turns its bytes into cells, and says which cells couldn't be read, without writing anything.

/** The most rows one import adds. */
export const MAX_IMPORT_ROWS = 5_000;
/** The separators a file may use; the most likely one is taken. */
const SEPARATORS = [",", ";", "\t"];

export const DateOrder = z.enum(["day-first", "month-first"]);
/** Each column of the file, in order: the field it fills (none: left out) and, for a date field, how its dates are written. */
export const ColumnMap = z.array(z.object({ fieldId: z.string().max(100).nullable(), dates: DateOrder.optional() })).max(MAX_FIELDS);
export type ColumnMap = z.infer<typeof ColumnMap>;

export type CsvFile = { header: string[]; rows: string[][]; separator: string };

/** UTF-8 (a byte order mark dropped), or else Windows-1252, as older Excel saves CSV. */
function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/**
 * The file's header and rows, or why it can't be read. Parsing stops at the first row past a
 * limit, so a file too long or too wide is refused without being read whole.
 */
export function readCsv(bytes: Uint8Array): CsvFile | { problem: Message } {
  const records: string[][] = [];
  let problem: Message | null = null;
  // Row by row, so blank lines don't count and a file too long or too wide stops being read at once.
  const parsed = Papa.parse<string[]>(decode(bytes), {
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
  const year = y.length === 2 ? `20${y}` : y;
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

export type Unreadable = { column: number; count: number; firstRow: number };

/**
 * Every row's cells by field id, and per column the cells that can't be read: they are left
 * empty. A row number is the file's line of data, the header not counted.
 */
export function rowsOf(file: CsvFile, map: ColumnMap, fields: FieldSchema[]): { values: Record<string, Cell>[]; unreadable: Unreadable[] } {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const unreadable = new Map<number, Unreadable>();
  const values = file.rows.map((cells, r) => {
    const row: Record<string, Cell> = {};
    map.forEach(({ fieldId, dates }, c) => {
      const field = fieldId === null ? undefined : byId.get(fieldId);
      if (!field) return;
      const text = cells[c] ?? "";
      const parsed = parseCellText(field, field.type === "date" ? isoDate(text, dates ?? "day-first") : text);
      if (parsed.ok) {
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
