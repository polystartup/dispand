import { expect, test } from "vitest";
import type { FieldSchema } from "./fields.ts";
import { guessMap, isoDate, MAX_IMPORT_ROWS, mapProblem, readCsv, rowsOf } from "./import.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const field = (id: string, name: string, type: FieldSchema["type"], choices: FieldSchema["choices"] = []): FieldSchema => ({ id, name, type, choices });

test("reads comma, semicolon and tab files, quotes and a byte order mark", () => {
  expect(readCsv(bytes('\uFEFFName,Note\r\nAda,"says ""hi"",\nthen"\r\n'))).toEqual({
    header: ["Name", "Note"],
    rows: [["Ada", 'says "hi",\nthen']],
    separator: ",",
  });
  expect(readCsv(bytes("Name;Price\nAda;3,5\n"))).toMatchObject({ separator: ";", rows: [["Ada", "3,5"]] });
  expect(readCsv(bytes("Name\tPrice\nAda\t3\n"))).toMatchObject({ separator: "\t" });
});

test("reads a Windows-1252 file as Excel saves it", () => {
  expect(readCsv(new Uint8Array([0x4e, 0x0a, 0x43, 0x61, 0x66, 0xe9, 0x0a]))).toMatchObject({ rows: [["Café"]] });
});

test("refuses an empty file, a broken quote, too many rows or columns", () => {
  expect(readCsv(bytes("Name\n"))).toMatchObject({ problem: { key: "data.import.empty" } });
  expect(readCsv(bytes('Name\n"Ada\n'))).toMatchObject({ problem: { key: "data.import.quotes" } });
  expect(readCsv(bytes("Name\n" + "x\n".repeat(MAX_IMPORT_ROWS + 1)))).toMatchObject({ problem: { key: "data.import.tooManyRows" } });
  expect(readCsv(bytes("Name\n" + "x\n".repeat(MAX_IMPORT_ROWS)))).toMatchObject({ rows: { length: MAX_IMPORT_ROWS } });
  // Blank lines don't count, and don't hide a row past the limit.
  expect(readCsv(bytes("Name\n\n\n" + "x\n".repeat(MAX_IMPORT_ROWS)))).toMatchObject({ rows: { length: MAX_IMPORT_ROWS } });
  expect(readCsv(bytes("Name\n\n\n" + "x\n".repeat(MAX_IMPORT_ROWS + 1)))).toMatchObject({ problem: { key: "data.import.tooManyRows" } });
  expect(readCsv(bytes(Array.from({ length: 201 }, (_, i) => `c${i}`).join(",") + "\n1\n"))).toMatchObject({ problem: { key: "data.import.tooManyColumns" } });
});

const fields = [
  field("f_name", "Name", "text"),
  field("f_price", "Price", "number"),
  field("f_due", "Due", "date"),
  field("f_status", "Status", "single-select", [{ id: "c_live", label: "Live" }]),
  field("f_logo", "Logo", "attachment"),
];

test("refuses a row wider than the header, but not empty cells at its end", () => {
  expect(readCsv(bytes("Name,Price\nAda,12,50\n"))).toMatchObject({ problem: { key: "data.import.wider", values: { row: 1, count: 2 } } });
  expect(readCsv(bytes("Name,Price\nAda,12,,\n"))).toMatchObject({ rows: [["Ada", "12", "", ""]] });
});

test("matches columns to fields by name, never to a files field, each field once", () => {
  expect(guessMap(["name", "Due", "Logo", "Name"], fields)).toEqual([
    { fieldId: "f_name" },
    { fieldId: "f_due", dates: "day-first" },
    { fieldId: null },
    { fieldId: null },
  ]);
  expect(mapProblem([{ fieldId: "f_name" }, { fieldId: "f_name" }], ["a", "b"], fields)).toMatchObject({ key: "data.import.badField" });
  expect(mapProblem([{ fieldId: "f_logo" }], ["a"], fields)).toMatchObject({ key: "data.import.badField" });
  expect(mapProblem([{ fieldId: "f_name" }], ["a", "b"], fields)).toMatchObject({ key: "data.import.columns" });
  expect(mapProblem([{ fieldId: "f_name" }, { fieldId: null }], ["a", "b"], fields)).toBeNull();
});

test("dates day-first or month-first, ISO as it is", () => {
  expect(isoDate("3/12/2026", "day-first")).toBe("2026-12-03");
  expect(isoDate("3/12/26", "month-first")).toBe("2026-03-12");
  expect(isoDate("2026-12-03", "month-first")).toBe("2026-12-03");
});

test("turns rows into cells and counts, per column, the cells that can't be read", () => {
  const file = {
    header: ["Name", "Price", "Due", "Status"],
    separator: ",",
    rows: [
      ["Ada", "3,5", "31/12/2026", "live"],
      ["Bob", "lots", "2026-02-30", "Gone"],
      ["", "", "", ""],
    ],
  };
  const map = [{ fieldId: "f_name" }, { fieldId: "f_price" }, { fieldId: "f_due", dates: "day-first" as const }, { fieldId: "f_status" }];
  expect(rowsOf(file, map, fields)).toEqual({
    values: [{ f_name: "Ada", f_price: 3.5, f_due: "2026-12-31", f_status: "c_live" }, { f_name: "Bob" }, {}],
    unreadable: [
      { column: 1, count: 1, firstRow: 2 },
      { column: 2, count: 1, firstRow: 2 },
      { column: 3, count: 1, firstRow: 2 },
    ],
  });
});
