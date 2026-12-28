// @module-tag long-running
import { expect, test } from "vitest";
import { allStorable } from "../plugins/marketplace.ts";
import { isJson, JsonReader } from "./json.ts";

const parsed = (text: string) => {
  try {
    return allStorable(JSON.parse(text));
  } catch {
    return false;
  }
};

const TEXTS = [
  ...["", " ", "1", "-0", "01", "1.", ".5", "1e5", "1E+5", "+1", "-", "1 2", "true", "truex", "nul", "null", '"a"', '"a', "'a'", '"\t"', '"\\t"', '"\\x"'],
  ...[
    "{}",
    "[]",
    "[",
    "]",
    "{]",
    "[}",
    "[1,]",
    "[,1]",
    "[1 2]",
    '{"a"}',
    '{"a":}',
    '{"a":1,}',
    "{a:1}",
    '{"a":1 "b":2}',
    '{"a":1,"b":[{}, []]}',
    '{"a":"b":1}',
  ],
  ...['"\\u0000"', '"\\u000g"', '"\\ud83d\\ude00"', '"\\ud83d"', '"\\ude00"', '"\\ud83dx"', '"\\ud83d\\n"', '"\\ud83d\\ud83d\\ude00"', '"\u{1F600}"', '"\0"'],
  ...[' \n[ 1 , {"é" : "\\"[{,:" } ]\t', "[1]x", "[1][2]", "\ufeff1", "\u00a01", "[truefalse]", '["a""b"]', '{"a":1}}', "[[1]", "{1:2}", '{"a",1}'],
];

test("a text is JSON the database stores exactly when it parses to that, wherever its pieces are cut", () => {
  for (const text of [...TEXTS, JSON.stringify({ a: TEXTS, b: [1e-7, 1e300, -5, null] })]) {
    const good = parsed(text);
    expect(isJson(text), text.slice(0, 80)).toBe(good);
    expect(isJson(text, true), text.slice(0, 80)).toBe(good && text.trim().startsWith("{"));
    for (const size of [1, 2, 3, 7]) {
      const reader = new JsonReader();
      const characters = Array.from(text);
      for (let at = 0; at < characters.length; at += size) reader.push(characters.slice(at, at + size).join(""));
      // A lone half is no text at all once cut, and is refused alike.
      expect(reader.end(), `${text.slice(0, 80)} by ${size}`).toBe(good);
    }
  }
});

test("a text too deep for the database, or of a number no one writes, is refused without being held", () => {
  expect(isJson("[".repeat(9_000) + "]".repeat(9_000))).toBe(true);
  expect(isJson("[".repeat(20_000) + "]".repeat(20_000))).toBe(false);
  expect(isJson("1".repeat(1_000_000))).toBe(false);
  expect(isJson(`[${"0,".repeat(4_000_000)}0]`)).toBe(true);
});
