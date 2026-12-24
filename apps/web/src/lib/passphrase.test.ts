import { expect, test } from "vitest";
import { suggestPassphrase, WORDS } from "./passphrase.ts";

test("a suggested passphrase is five of 1,024 different words", () => {
  expect(new Set(WORDS).size).toBe(1024);
  expect(WORDS).toHaveLength(1024);
  const words = suggestPassphrase().split(" ");
  expect(words).toHaveLength(5);
  expect(words.every((word) => WORDS.includes(word))).toBe(true);
  expect(suggestPassphrase()).not.toBe(words.join(" "));
});
