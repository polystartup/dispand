import { expect, test } from "vitest";
import { Ids } from "./checks.ts";
import { Pairs, Seen } from "./numbers.ts";

test("numbers up to the largest id are found with what they were added with, however many, and a pair is added once", () => {
  const pairs = new Pairs();
  const numbers = [1, 2, 2 ** 32, 2 ** 32 + 1, 999_999_999_999_999, ...Array.from({ length: 50_000 }, (_, i) => 3 + i * 4096)];
  for (const [i, n] of numbers.entries()) expect(pairs.add(n, i)).toBe(true);
  for (const [i, n] of numbers.entries()) if (pairs.get(n) !== i) throw new Error(`${n} was lost`);
  expect([pairs.get(4), pairs.get(2 ** 33)]).toEqual([undefined, undefined]);
  expect([pairs.add(2, 1), pairs.add(2, 7)]).toEqual([false, true]);
});

test("an id is refused twice in its kind, and what was seen is told from what wasn't", () => {
  const ids = new Ids("rows");
  ids.add("r7", 3);
  expect([ids.get("r7"), ids.get("r8")]).toEqual([3, undefined]);
  expect(() => ids.add("r7")).toThrow();
  // Another kind's is no row.
  expect(() => ids.add("t7")).not.toThrow();
  const seen = new Seen();
  expect([seen.add(["a", 1]), seen.add(["a", 2]), seen.add(["a", 1])]).toEqual([true, true, false]);
});
