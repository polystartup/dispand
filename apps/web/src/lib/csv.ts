import { type Cell, cellText, type FieldSchema } from "@dispand/domain/data/fields";

type Row = { values: Record<string, Cell> };

/** A spreadsheet runs a cell that starts with one of these as a formula. */
const FORMULA = /^[=+\-@\t\r]/;

function quote(text: string): string {
  // A leading apostrophe makes Excel and Google Sheets show the text instead of running it.
  const safe = FORMULA.test(text) ? `'${text}` : text;
  // A semicolon and a tab too: Excel splits on them where they are the list separator.
  return /[",;\t\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/**
 * A table as CSV (RFC 4180, CRLF), with a byte order mark so Excel reads accents. Files are
 * written by their name, links to a row by its label, choices by their label. Numbers stay
 * numbers, so a negative one isn't taken for a formula.
 */
export function toCsv(fields: FieldSchema[], rows: Row[], names: { files: Record<string, string>; rows: Record<string, string> }): string {
  const line = (cells: string[]) => cells.join(",") + "\r\n";
  const cell = (field: FieldSchema, value: Cell) => {
    if (value === null) return "";
    // Only a real number: a field retyped to text during the download holds text.
    if (typeof value === "number") return String(value);
    if (field.type === "reference") return quote(names.rows[String(value)] ?? String(value));
    return quote(cellText(field, value, names.files));
  };
  return "\uFEFF" + line(fields.map((f) => quote(f.name))) + rows.map((r) => line(fields.map((f) => cell(f, r.values[f.id] ?? null)))).join("");
}
