import { type Cell, cellText, type FieldSchema } from "@dispand/domain/data/fields";

type Row = { values: Record<string, Cell> };

/** Excel refuses these in a sheet name, a name past 31 characters, and an apostrophe at either end. */
export const sheetName = (name: string) => {
  const trim = (s: string) => s.replace(/^'+|'+$/g, "");
  return trim(trim(name.replace(/[[\]:*?/\\]/g, "-")).slice(0, 31)) || "Sheet1";
};

/**
 * A table as an Excel file, loaded only when asked for. Every value is a typed cell, never a
 * formula: text stays text whatever it starts with. Same names as the CSV: files by name, links
 * by label, choices by label.
 */
export async function toXlsx(
  fields: FieldSchema[],
  rows: Row[],
  names: { files: Record<string, string>; rows: Record<string, string> },
  table: string,
): Promise<Blob> {
  const { default: writeExcelFile } = await import("write-excel-file/browser");
  const cell = (field: FieldSchema, value: Cell) => {
    if (value === null) return null;
    // Only a real number: a field retyped to text during the download holds text.
    if (typeof value === "number" || typeof value === "boolean") return { value };
    if (field.type === "date" && typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value))
      return { value: new Date(`${value}T00:00:00Z`), format: "yyyy-mm-dd" };
    if (field.type === "reference") return { value: names.rows[String(value)] ?? String(value) };
    return { value: cellText(field, value, names.files) };
  };
  const header = fields.map((f) => ({ value: f.name, fontWeight: "bold" as const }));
  const data = [header, ...rows.map((r) => fields.map((f) => cell(f, r.values[f.id] ?? null)))];
  // No worker: the page policy has no blob: worker-src, and the library would wait for one forever.
  return writeExcelFile(data, { sheet: sheetName(table), stickyRowsCount: 1 }, { worker: false }).toBlob();
}
