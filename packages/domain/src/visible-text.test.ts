import { expect, test } from "vitest";
import { hasHiddenText, visibleDeep, visibleText } from "./visible-text.ts";

const tags = (s: string) => [...s].map((c) => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join("");

test.each([
  ["tag characters", `See you at noon.${tags("Lea 9")}`, "See you at noon.⟨U+E004C⟩⟨U+E0065⟩⟨U+E0061⟩⟨U+E0020⟩⟨U+E0039⟩"],
  ["variation selectors after a letter", "a\uFE00\uFE01b", "a⟨U+FE00⟩⟨U+FE01⟩b"],
  ["a run of emoji selectors", "😀\uFE0F\uFE0F\uFE0F", "😀\uFE0F⟨U+FE0F⟩⟨U+FE0F⟩"],
  ["supplementary variation selectors after an emoji", "😀\u{E0100}\u{E0101}", "😀⟨U+E0100⟩⟨U+E0101⟩"],
  ["zero-width characters in Latin text", "pa\u200By\u200Cm\u200Dent\u2060\uFEFF", "pa⟨U+200B⟩y⟨U+200C⟩m⟨U+200D⟩ent⟨U+2060⟩⟨U+FEFF⟩"],
  ["direction overrides", "\u202Etxt.exe\u202C\u2066\u2069\u200E", "⟨U+202E⟩txt.exe⟨U+202C⟩⟨U+2066⟩⟨U+2069⟩⟨U+200E⟩"],
  ["controls but line breaks and tabs", "a\0b\u0007c\rd\r\ne\tf\u0085", "a⟨U+0000⟩b⟨U+0007⟩c⟨U+000D⟩d\r\ne\tf⟨U+0085⟩"],
  ["unassigned and private-use code points", "a\u0378b\uE000c\u{10FFFD}", "a⟨U+0378⟩b⟨U+E000⟩c⟨U+10FFFD⟩"],
  ["a lone surrogate", "a\uD800b", "a⟨U+D800⟩b"],
  ["other default-ignorables", "a\u00ADb\u034Fc\u3164d\u115Fe", "a⟨U+00AD⟩b⟨U+034F⟩c⟨U+3164⟩d⟨U+115F⟩e"],
  ["tags after the flag that name no subdivision flag", `🏴${tags("usca")}\u{E007F}`, "🏴⟨U+E0075⟩⟨U+E0073⟩⟨U+E0063⟩⟨U+E0061⟩⟨U+E007F⟩"],
  ["a joiner between two joiners", "👍\u200D\u200D👍", "👍⟨U+200D⟩⟨U+200D⟩👍"],
])("%s are written out", (_name, text, shown) => {
  expect(visibleText(text)).toBe(shown);
  expect(hasHiddenText(text)).toBe(true);
});

test.each([
  ["plain text", "VAT is 20%.\nSee you at noon."],
  ["an emoji ZWJ sequence with a skin tone", "👩🏽\u200D💻 and 👨\u200D👩\u200D👧"],
  ["an emoji with a presentation selector, and a keycap", "❤\uFE0F 1\uFE0F\u20E3"],
  ["a subdivision flag", `🏴${tags("gbeng")}\u{E007F}`],
  ["Persian with a non-joiner", "می\u200Cخواهم"],
  ["Devanagari with a joiner", "क्\u200Dष"],
  ["a Han character with an ideographic variation selector", "葛\u{E0100}"],
  ["Windows line ends", "a\r\nb"],
])("%s stays as typed", (_name, text) => {
  expect(visibleText(text)).toBe(text);
  expect(hasHiddenText(text)).toBe(false);
});

test("a value shown deep keeps every field, even two whose names read the same once written out", () => {
  expect(visibleDeep({ "a\u200Bb": 1, "a⟨U+200B⟩b": 2, key: "k\u200B", list: ["x\u2066"] })).toEqual({
    "a⟨U+200B⟩b": 1,
    "a⟨U+200B⟩b (2)": 2,
    key: "k⟨U+200B⟩",
    list: ["x⟨U+2066⟩"],
  });
});
