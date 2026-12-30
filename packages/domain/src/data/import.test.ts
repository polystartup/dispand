import { expect, onTestFinished, test } from "vitest";
import type { FieldSchema } from "./fields.ts";
import { readLimits } from "./office.ts";
import { guessMap, isoDate, MAX_IMPORT_ROWS, mapProblem, plainNumber, readCsv, readXlsx, rowsOf } from "./import.ts";
import { cellText, docx, ole, wordP, xlsx, zipOf } from "../cloud/test-office.ts";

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
  // Two-digit years as spreadsheets read them.
  expect(isoDate("12/03/85", "day-first")).toBe("1985-03-12");
  expect(isoDate("1/2/29", "day-first")).toBe("2029-02-01");
});

test("a number that reads either way is never guessed: left unread without its column's format, read with it", () => {
  for (const either of ["1,200", "12,500", "1.200", "-999.000"]) expect(plainNumber(either, undefined)).toBeNull();
  expect(["3,5", "1200", "1,2345", "1.5"].map((n) => plainNumber(n, undefined))).toEqual(["3,5", "1200", "1,2345", "1.5"]);
  const dot = ["1,200", "12,500", "1,200,000.50", "1.5", "1 200", "1,5"].map((n) => plainNumber(n, "dot-decimal"));
  expect(dot).toEqual(["1200", "12500", "1200000.50", "1.5", "1200", null]);
  const comma = ["1.200", "1.200,50", "3,5", "1.234.567", "1,200", "1.5"].map((n) => plainNumber(n, "comma-decimal"));
  expect(comma).toEqual(["1200", "1200.50", "3.5", "1234567", "1.200", null]);
});

test("a US thousand isn't read as a decimal, and Dispand's own download imports back without its guard", () => {
  const file = {
    header: ["Name", "Price"],
    separator: ",",
    rows: [
      ["'+33612345678", "1,200"],
      ["'=SUM(A1)", "12,500"],
    ],
  };
  expect(rowsOf(file, [{ fieldId: "f_name" }, { fieldId: "f_price" }], fields)).toEqual({
    values: [{ f_name: "+33612345678" }, { f_name: "=SUM(A1)" }],
    unreadable: [{ column: 1, count: 2, firstRow: 1 }],
  });
  expect(rowsOf(file, [{ fieldId: null }, { fieldId: "f_price", numbers: "dot-decimal" }], fields).values).toEqual([{ f_price: 1200 }, { f_price: 12500 }]);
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

const row = (n: number, ...cells: string[]) => `<row r="${n}">${cells.join("")}</row>`;
const num = (n: number | string) => `<c><v>${n}</v></c>`;
// 46030 is 2026-01-08 in a workbook's count of days; style 1 is a date.
const date = (n: number) => `<c s="1"><v>${n}</v></c>`;
const formula = (rest = "", attributes = "") => `<c${attributes}><f>SUM(A1:A2)</f>${rest}</c>`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);

test("reads a workbook's first sheet with a value, its header wherever it starts, and names the sheets that hold one", async () => {
  const file = xlsx([
    ["Cover", ""],
    ["Clients 2026", row(3, cellText("Name"), cellText("Due\ndate")) + row(4, cellText("Ada\nLovelace"), date(46030)) + row(9, cellText("Bob"))],
    ["Blank", row(1, cellText(" "))],
    ["Clients 2025", row(1, cellText("Name")) + row(2, cellText("Cy"))],
  ]);
  expect(await readXlsx(file)).toEqual({
    header: ["Name", "Due date"],
    rows: [
      ["Ada\nLovelace", "2026-01-08"],
      ["Bob", ""],
    ],
    separator: null,
    sheets: ["Clients 2026", "Clients 2025"],
    sheet: "Clients 2026",
    dates: [[1], []],
    texts: [[0], [0]],
    emptyFormulas: [],
  });
  expect(await readXlsx(file, "Clients 2025")).toMatchObject({ sheet: "Clients 2025", sheets: ["Clients 2026", "Clients 2025"], rows: [["Cy"]] });
  expect(await readXlsx(file, "Blank")).toEqual({
    problem: { key: "data.import.emptySheet", values: { sheet: "Blank", sheets: ["Clients 2026", "Clients 2025"] } },
  });
  expect(await readXlsx(file, "Gone")).toEqual({ problem: { key: "data.import.noSheet", values: { sheet: "Gone" } } });
});

test("a date cell comes in as its date whatever the order chosen, which still reads the dates written as text beside it", async () => {
  // The first date cell's text would read as another day if it were ever reordered.
  const read = await readXlsx(xlsx([["S", row(1, cellText("Due")) + row(2, date(46030)) + row(3, cellText("01/08/2026"))]]));
  if ("problem" in read) throw new Error(read.problem.key);
  const map = [{ fieldId: "f_due", dates: "month-first" as const }];
  expect(rowsOf(read, map, fields).values).toEqual([{ f_due: "2026-01-08" }, { f_due: "2026-01-08" }]);
  // The flag decides, cell by cell, not what the text looks like.
  const flagged = { header: ["Due"], separator: null, rows: [["1/8/2026"], ["1/8/2026"]], dates: [[0], []] };
  expect(rowsOf(flagged, map, fields)).toEqual({ values: [{}, { f_due: "2026-01-08" }], unreadable: [{ column: 0, count: 1, firstRow: 1 }] });
});

test("cells read as typed: numbers in full, booleans, a time as its time, a formula as its saved value", async () => {
  const cells = [num("1234.56789012345"), num("-0.1"), '<c t="b"><v>0</v></c>', date(0.5), formula("<v>7</v>")];
  const read = await readXlsx(xlsx([["S", row(1, ...["a", "b", "c", "d", "e"].map(cellText)) + row(2, ...cells)]]));
  expect(read).toMatchObject({ rows: [["1234.56789012345", "-0.1", "false", "12:00", "7"]], dates: [[]], emptyFormulas: [] });
});

test("a number written as text reads as a CSV's would: an ambiguous one stays empty rather than change its size", async () => {
  const read = await readXlsx(xlsx([["S", row(1, cellText("Total")) + row(2, num("1.2")) + row(3, cellText("1.200")) + row(4, cellText("1.5"))]]));
  if ("problem" in read) throw new Error(read.problem.key);
  expect(rowsOf(read, [{ fieldId: "f_total" }], [field("f_total", "Total", "number")])).toEqual({
    values: [{ f_total: 1.2 }, {}, { f_total: 1.5 }],
    unreadable: [{ column: 0, count: 1, firstRow: 2 }],
  });
});

test.each([false, true])("durations and times read as such, never as dates, and a date keeps its time of day (days from 1904: %s)", async (date1904) => {
  const day = date1904 ? 46030 - 1462 : 46030;
  const styled = (style: number, n: number) => `<c s="${style}"><v>${n}</v></c>`;
  const file = xlsx(
    [
      [
        "S",
        row(1, cellText("Due"), cellText("Name")) +
          [styled(2, 30 / 24), styled(2, 1), styled(3, 14.5 / 24), styled(4, day + 14.5 / 24), date(day)]
            .map((cell, i) => row(i + 2, cell, cellText("a\nb")))
            .join("") +
          row(7, formula("", ' s="2"'), cellText("c")),
      ],
    ],
    { formats: ["[h]:mm", "h:mm", "yyyy-mm-dd hh:mm"], date1904 },
  );
  const read = await readXlsx(file);
  if ("problem" in read) throw new Error(read.problem.key);
  expect(read.rows.map((r) => r[0])).toEqual(["30:00", "24:00", "14:30", "2026-01-08 14:30", "2026-01-08", ""]);
  expect(read.rows[0]![1]).toBe("a\nb");
  expect(read.dates).toEqual([[], [], [], [0], [0], []]);
  expect(read.emptyFormulas).toEqual([{ column: 0, count: 1 }]);
  // A Date field takes the dates, and says it can't read the others.
  expect(rowsOf(read, [{ fieldId: "f_due", dates: "day-first" }, { fieldId: null }], fields)).toEqual({
    values: [{}, {}, {}, { f_due: "2026-01-08" }, { f_due: "2026-01-08" }, {}],
    unreadable: [{ column: 0, count: 3, firstRow: 1 }],
  });
});

test("a formula with no saved value is an empty cell, counted by column; one saved as an empty text isn't", async () => {
  const file = xlsx([
    [
      "S",
      row(1, cellText("Name"), cellText("Total")) +
        row(2, cellText("a"), formula("", ' s="1"')) +
        row(3, cellText("b"), formula("<v></v>")) +
        row(4, cellText("c"), formula("<v/>", ' t="b"')) +
        row(5, cellText("d"), formula("<v></v>", ' t="str"')) +
        row(6, cellText("e"), formula("<v>3</v>")) +
        // Nothing else in the row: it isn't one.
        row(7, "<c/>", formula()),
    ],
  ]);
  expect(await readXlsx(file)).toMatchObject({
    rows: [
      ["a", ""],
      ["b", ""],
      ["c", ""],
      ["d", ""],
      ["e", "3"],
    ],
    emptyFormulas: [{ column: 1, count: 3 }],
  });
});

test("a sheet that can't be imported is refused with the names of the sheets that hold a value, and another can be read", async () => {
  const data: [string, string] = ["Data", row(1, cellText("Name")) + row(2, cellText("Ada"))];
  const long = row(1, cellText("n")) + Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => row(i + 2, num(i))).join("");
  const wide = row(1, ...Array.from({ length: 201 }, (_, i) => num(i))) + row(2, num(1));
  const values = { sheet: "Cover", sheets: ["Cover", "Data"] };
  for (const [first, problem] of [
    [row(1, cellText("Report")), { key: "data.import.emptySheet", values }],
    [long, { key: "data.import.tooManyRowsSheet", values: { ...values, max: MAX_IMPORT_ROWS } }],
    [wide, { key: "data.import.tooManyColumnsSheet", values: { ...values, max: 200 } }],
  ] as const) {
    const file = xlsx([["Cover", first], ["Blank", ""], data]);
    expect(await readXlsx(file)).toEqual({ problem });
    expect(await readXlsx(file, "Data")).toMatchObject({ rows: [["Ada"]] });
  }
});

test("a workbook that can't be imported says why", async () => {
  const problem = async (file: Uint8Array) => {
    const read = await readXlsx(file);
    return "problem" in read ? read.problem.key : "read";
  };
  const rows = (n: number) => xlsx([["S", row(1, cellText("n")) + Array.from({ length: n }, (_, i) => row(i + 2, num(i))).join("")]]);
  expect(await problem(rows(MAX_IMPORT_ROWS))).toBe("read");
  expect(await problem(rows(MAX_IMPORT_ROWS + 1))).toBe("data.import.tooManyRows");
  expect(await problem(xlsx([["S", row(1, ...Array.from({ length: 201 }, (_, i) => num(i))) + row(2, num(1))]]))).toBe("data.import.tooManyColumns");
  expect(await problem(xlsx([["A", ""]]))).toBe("data.import.empty");
  expect(await problem(rows(0))).toBe("data.import.empty");
  expect(await problem(PNG)).toBe("data.import.unreadable");
  expect(await problem(zipOf({ "notes.txt": "hi" }))).toBe("data.import.unreadable");
  expect(await problem(rows(1).subarray(0, 200))).toBe("data.import.unreadable");
  expect(await problem(ole(true))).toBe("data.import.protected");
  expect(await problem(ole(false))).toBe("data.import.otherFormat");
  expect(await problem(docx(wordP("x")))).toBe("data.import.otherFormat");
});

test("a workbook the busy server couldn't read in time says to try again", async () => {
  onTestFinished(() => void (readLimits.wallMs = 60_000));
  readLimits.wallMs = 1;
  expect(await readXlsx(xlsx([["S", row(1, cellText("n")) + row(2, num(1))]]))).toEqual({ problem: { key: "data.import.busy" } });
});

test("an image under a CSV's or a workbook's name isn't read as text", () => {
  expect(readCsv(PNG)).toEqual({ problem: { key: "data.import.unreadable" } });
});
