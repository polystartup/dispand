import { unzipSync, strFromU8 } from "fflate";
import { expect, test } from "vitest";
import type { FieldSchema } from "@dispand/domain/data/fields";
import { sheetName, toXlsx } from "./xlsx.ts";

const f = (id: string, type: FieldSchema["type"], choices: FieldSchema["choices"] = []): FieldSchema => ({ id, name: id, type, choices });
const fields = [
  f("name", "text"),
  f("n", "number"),
  f("d", "date"),
  f("ok", "checkbox"),
  f("st", "single-select", [{ id: "c1", label: "Done" }]),
  f("ref", "reference"),
  f("files", "attachment"),
];
const rows = [
  { values: { name: "=1+1", n: 12.5, d: "2026-03-09", ok: true, st: "c1", ref: "row_1", files: ["att_1", "att_2"] } },
  { values: { name: "@x", n: "abc", d: null, ok: false, st: null, ref: null, files: [] } },
];

async function build(name = "Clients") {
  const blob = await toXlsx(fields, rows, { files: { att_1: "a.pdf", att_2: "b.png" }, rows: { row_1: "Acme" } }, name);
  const zip = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const text = (path: string) => strFromU8(zip[path]!);
  const sheetPath = Object.keys(zip).find((p) => /worksheets\/sheet1\.xml$/.test(p))!;
  return { zip, text, sheet: text(sheetPath), all: Object.keys(zip).map(text).join("\n") };
}

test("cells keep their type: numbers, dates, booleans, and text that looks like a formula stays a string", async () => {
  const { sheet, all } = await build();
  expect(all).not.toContain("<f>");
  expect(all).not.toMatch(/<f[ >]/);
  expect(sheet).toMatch(/<c r="B2"[^>]*><v>12\.5<\/v>/); // number
  expect(sheet).toMatch(/<c r="B3"[^>]*t="(s|inlineStr|str)"/); // text left in a number field
  expect(sheet).toMatch(/<c r="D2"[^>]*t="b"[^>]*><v>1<\/v>/); // checkbox
  expect(sheet).toMatch(/<c r="D3"[^>]*t="b"[^>]*><v>0<\/v>/);
  expect(sheet).toMatch(/<c r="C2"[^>]*><v>46090<\/v>/); // 2026-03-09 as a serial date
  expect(sheet).toMatch(/<c r="A2"[^>]*t="(s|inlineStr)"/);
});

test("a date cell carries the format yyyy-mm-dd", async () => {
  const { text } = await build();
  expect(text("xl/styles.xml")).toContain('formatCode="yyyy-mm-dd"');
});

test("choices, links and files are written as their labels and names", async () => {
  const { all } = await build();
  for (const s of ["Done", "Acme", "a.pdf, b.png", "=1+1", "@x"]) expect(all).toContain(s);
});

test("the header row is bold and frozen", async () => {
  const { sheet, text } = await build();
  expect(sheet).toMatch(/<pane[^>]*ySplit="1"[^>]*state="frozen"|<pane[^>]*state="frozen"[^>]*ySplit="1"/);
  expect(text("xl/styles.xml")).toContain("<b/>");
});

test("the sheet is named after the table, cut to 31 characters, without forbidden characters", async () => {
  expect(sheetName("A[B]:C*D?E/F\\G")).toBe("A-B--C-D-E-F-G");
  expect(sheetName("x".repeat(40))).toHaveLength(31);
  expect(sheetName("")).toBe("Sheet1");
  const { text } = await build("Q1: Sales/2026");
  expect(text("xl/workbook.xml")).toContain('name="Q1- Sales-2026"');
});
