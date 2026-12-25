import type { FieldSchema } from "@dispand/domain/data/fields";
import { expect, test } from "vitest";
import { toCsv } from "./csv.ts";

const field = (id: string, type: FieldSchema["type"], extra: Partial<FieldSchema> = {}): FieldSchema => ({ id, name: id, type, choices: [], ...extra });

test("writes a header, CRLF lines and a byte order mark", () => {
  expect(toCsv([field("Name", "text")], [{ values: { Name: "Café" } }], { files: {}, rows: {} })).toBe("\uFEFFName\r\nCafé\r\n");
});

test("quotes commas, quotes and line breaks", () => {
  const csv = toCsv([field("a", "long-text")], [{ values: { a: 'say "hi",\nthen go' } }], { files: {}, rows: {} });
  expect(csv).toBe('\uFEFFa\r\n"say ""hi"",\nthen go"\r\n');
});

test("keeps a spreadsheet from running a cell as a formula, but leaves numbers alone", () => {
  const fields = [field("t", "text"), field("n", "number")];
  const csv = toCsv(fields, [{ values: { t: "=HYPERLINK(1)", n: -5 } }, { values: { t: "@x", n: null } }, { values: { t: "-1+1" } }], { files: {}, rows: {} });
  expect(csv.split("\r\n").slice(1, 4)).toEqual(["'=HYPERLINK(1),-5", "'@x,", "'-1+1,"]);
});

test("writes choices, files and links to a row by their names", () => {
  const fields = [
    field("s", "single-select", { choices: [{ id: "c1", label: "Paid" }] }),
    field("f", "attachment"),
    field("r", "reference"),
    field("b", "checkbox"),
  ];
  const csv = toCsv(fields, [{ values: { s: "c1", f: ["att_1", "att_2"], r: "row_1", b: true } }], {
    files: { att_1: "a.pdf", att_2: "b.png" },
    rows: { row_1: "Acme" },
  });
  expect(csv.split("\r\n")[1]).toBe('Paid,"a.pdf, b.png",Acme,true');
});

test("quotes a semicolon, and treats text in a number field as text", () => {
  const csv = toCsv([field("t", "text"), field("n", "number")], [{ values: { t: "a;=1+1", n: "=1+1" } }], { files: {}, rows: {} });
  expect(csv.split("\r\n")[1]).toBe('"a;=1+1",\'=1+1');
});
