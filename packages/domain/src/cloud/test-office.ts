import { constants, crc32, deflateRawSync } from "node:zlib";
import { strToU8, zipSync } from "fflate";

// Office files as the tests need them, made part by part: a zip of XML, whatever its name says.

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const RELS = "http://schemas.openxmlformats.org/package/2006/relationships";
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const WORD_MAIN = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const SHEET_MAIN = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
const XLSM_MAIN = "application/vnd.ms-excel.sheet.macroEnabled.main+xml";

const types = (part: string, type: string) =>
  `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/${part}" ContentType="${type}"/></Types>`;
const rels = (entries: string) => `${XML}<Relationships xmlns="${RELS}">${entries}</Relationships>`;

type Parts = Record<string, string | Uint8Array>;
export const zipOf = (parts: Parts) =>
  Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([name, data]) => [name, typeof data === "string" ? strToU8(data) : data]))));

export const wordP = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
export const wordTable = (rows: string[][]) =>
  `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc>${wordP(c)}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;

const wordParts = (body: string): Parts => ({
  "[Content_Types].xml": types("word/document.xml", WORD_MAIN),
  "_rels/.rels": rels(`<Relationship Id="r1" Type="${REL}/officeDocument" Target="word/document.xml"/>`),
  "word/document.xml": `${XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
});

/** A Word document whose body is `body` (`wordP`, `wordTable`). */
export const docx = (body: string) => zipOf(wordParts(body));

/**
 * A workbook of `sheets`, each its name and its `<row>`s: style 1 is a date, and the styles from 2 on are `formats` (a built-in
 * format's id, or a format's code). `macros`: an `.xlsm`'s content type. `date1904`: its days count from 1904.
 * `extra`: more parts, and `links` their relationships from the workbook.
 */
export function xlsx(
  sheets: [name: string, rows: string][],
  options: { macros?: boolean; extra?: Parts; links?: string; formats?: (number | string)[]; date1904?: boolean } = {},
) {
  const formats = options.formats ?? [];
  const codes = formats.map((f, i) => (typeof f === "string" ? `<numFmt numFmtId="${164 + i}" formatCode="${f.replaceAll('"', "&quot;")}"/>` : "")).join("");
  const styles = formats.map((f, i) => `<xf numFmtId="${typeof f === "string" ? 164 + i : f}" applyNumberFormat="1"/>`).join("");
  const sheetRels = sheets.map((_, i) => `<Relationship Id="s${i}" Type="${REL}/worksheet" Target="worksheets/sheet${i}.xml"/>`).join("");
  return zipOf({
    "[Content_Types].xml": types("xl/workbook.xml", options.macros ? XLSM_MAIN : SHEET_MAIN),
    "_rels/.rels": rels(`<Relationship Id="r1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/>`),
    "xl/workbook.xml": `${XML}<workbook xmlns="${MAIN}" xmlns:r="${REL}">${options.date1904 ? '<workbookPr date1904="1"/>' : ""}<sheets>${sheets.map(([name], i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="s${i}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": rels(`${sheetRels}<Relationship Id="st" Type="${REL}/styles" Target="styles.xml"/>${options.links ?? ""}`),
    "xl/styles.xml": `${XML}<styleSheet xmlns="${MAIN}"><numFmts>${codes}</numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/>${styles}</cellXfs></styleSheet>`,
    ...Object.fromEntries(
      sheets.map(([, rows], i) => [`xl/worksheets/sheet${i}.xml`, `${XML}<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>`]),
    ),
    ...options.extra,
  });
}

export const cellText = (text: string) => `<c t="inlineStr"><is><t>${text}</t></is></c>`;

/** A small zip whose `part` inflates to `mib` MiB of spaces, and says so or (`lie`) says it holds 100 bytes. */
export function bomb(kind: "word" | "excel", mib: number, lie: boolean) {
  const part = kind === "word" ? "word/document.xml" : "xl/sharedStrings.xml";
  const small = zipOf({ "[Content_Types].xml": kind === "word" ? types(part, WORD_MAIN) : types("xl/workbook.xml", SHEET_MAIN), [part]: " " });
  // One MiB deflated once, flushed so that it repeats as it is: made in no time, whatever it inflates to.
  const mibOf = Buffer.alloc(1024 * 1024, 0x20);
  const block = deflateRawSync(mibOf, { finishFlush: constants.Z_FULL_FLUSH });
  const data = Buffer.concat([...Array.from({ length: mib }, () => block), deflateRawSync(Buffer.alloc(0))]);
  let crc = 0;
  for (let i = 0; i < mib; i++) crc = crc32(mibOf, crc);
  const size = lie ? 100 : mibOf.length * mib;
  // The last entry's header, its data, then the directory: its two entries, then the end record, which says where they are.
  const local = small.lastIndexOf(Buffer.from("PK\x03\x04"));
  const directory = small.indexOf(Buffer.from("PK\x01\x02"));
  const head = Buffer.from(small.subarray(local, local + 30 + part.length));
  const tail = Buffer.from(small.subarray(directory));
  const entry = tail.lastIndexOf(Buffer.from("PK\x01\x02"));
  for (const [header, at] of [
    [head, 8],
    [tail, entry + 10],
  ] as const) {
    header.writeUInt16LE(8, at); // Deflated.
    header.writeUInt32LE(crc, at + 6);
    header.writeUInt32LE(data.length, at + 10);
    header.writeUInt32LE(size, at + 14);
  }
  tail.writeUInt32LE(local + head.length + data.length, tail.length - 6);
  return Buffer.concat([small.subarray(0, local), head, data, tail]);
}

/** An OLE file (an old `.doc` or `.xls`), or with `encrypted` what Office saves for a file with a password. */
export const ole = (encrypted: boolean) =>
  Buffer.concat([
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    Buffer.alloc(504),
    Buffer.from(encrypted ? "EncryptionInfo" : "Workbook", "utf16le"),
    Buffer.alloc(512),
  ]);
