import { expect, test } from "vitest";
import { csvOf, type DownloadRow, fileName, jsonLinesOf } from "./auditFile.ts";

const row = (over: Partial<DownloadRow> = {}): DownloadRow => ({
  at: "2026-11-12T08:30:00.123456Z",
  actorType: "user",
  actorName: "Ada",
  action: "profile.signedIn",
  resourceType: "user",
  resourceId: "user_1",
  result: "ok",
  traceId: null,
  ...over,
});

test("the CSV has a byte-order mark, the header, the stored action code and UTC times", () => {
  const csv = csvOf([row()]);
  expect(csv.startsWith("\uFEFFtime_utc,actor_kind,actor_name,action,resource_kind,resource_id,result,trace_id\r\n")).toBe(true);
  expect(csv.split("\r\n")[1]).toBe("2026-11-12T08:30:00.123456Z,user,Ada,profile.signedIn,user,user_1,ok,");
});

test.each(["=", "+", "-", "@", "\t", "\r"])("a name starting with %j is made safe for a spreadsheet", (start) => {
  const line = csvOf([row({ actorName: `${start}SUM(A1)` })]);
  // A carriage return makes the cell need quotes too.
  expect(line).toContain(start === "\r" ? `"'\rSUM(A1)"` : `,'${start}SUM(A1),`);
});

test.each([
  ["Bo;=1+41;x", "Bo;'=1+41;x"],
  ["a\n=1", '"a\n\'=1"'],
  ["a\r+1", '"a\r\'+1"'],
])("a name with a formula after a ; or a line break is made safe: %j", (name, cellText) => {
  expect(csvOf([row({ actorName: name })])).toContain(`,${cellText},`);
});

test("a cell with a comma, a quote or a line break is quoted", () => {
  const csv = csvOf([row({ actorName: 'Ada, "the" first\nline' })]);
  expect(csv).toContain(',"Ada, ""the"" first\nline",');
});

test("JSON Lines has one object per row with the same keys", () => {
  const lines = jsonLinesOf([row(), row({ actorName: null, traceId: "t1" })]).split("\n");
  expect(lines.length).toBe(3);
  expect(JSON.parse(lines[0]!)).toEqual({
    time_utc: "2026-11-12T08:30:00.123456Z",
    actor_kind: "user",
    actor_name: "Ada",
    action: "profile.signedIn",
    resource_kind: "user",
    resource_id: "user_1",
    result: "ok",
    trace_id: null,
  });
  expect(Object.keys(JSON.parse(lines[1]!))).toEqual(Object.keys(JSON.parse(lines[0]!)));
});

test("the file name holds the workspace as a slug cut at 60, the UTC day, and says when it is the newest 10,000", () => {
  const day = new Date("2026-11-12T23:30:00Z");
  expect(fileName("Café des Étoiles", day, "csv", false)).toBe("audit-cafe-des-etoiles-2026-11-12.csv");
  expect(fileName("x".repeat(80), day, "jsonl", true)).toBe(`audit-${"x".repeat(60)}-2026-11-12-newest-10000.jsonl`);
  expect(fileName("a".repeat(59) + " b", day, "csv", false)).toBe(`audit-${"a".repeat(59)}-2026-11-12.csv`);
});
