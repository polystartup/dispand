// @module-tag long-running
import { expect, test } from "vitest";
import { type Message, SayError } from "../messages/index.ts";
import type { Attempt } from "./format.ts";
import { Ids } from "./held.ts";
import { MAX_VALUE, Numbers, Seen, Tally } from "./numbers.ts";

const MOST = 999_999_999_999;

test("numbers up to the largest id are found with what they were added with, however many and in whatever order", () => {
  const given = [1, 2, 2 ** 32, 2 ** 32 + 1, MOST, ...Array.from({ length: 50_000 }, (_, i) => 3 + ((i * 7919) % 50_000) * 4096)];
  // With no room said, and with too little.
  for (const room of [0, 10, given.length]) {
    const numbers = new Numbers(room);
    for (const [i, n] of given.entries()) numbers.add(n, i % (MAX_VALUE + 1));
    for (const [i, n] of given.entries()) if (numbers.get(n) !== i % (MAX_VALUE + 1)) throw new Error(`${n} was lost`);
    const places = new Set(given.map((n) => numbers.place(n)));
    expect([places.size, places.has(-1), numbers.size]).toEqual([given.length, false, given.length]);
    expect([numbers.get(4), numbers.get(2 ** 33), numbers.place(MOST - 1)]).toEqual([undefined, undefined, -1]);
    expect([...numbers.repeated()]).toEqual([]);
    // One added since is found too, and one added again is told, whatever it is kept with.
    numbers.add(5, 7);
    numbers.add(MOST, MAX_VALUE);
    expect([numbers.get(5), [...numbers.repeated()]]).toEqual([7, [MOST]]);
  }
});

test("an id is refused twice in its kind, once all are there", () => {
  const ids = new Ids("rows");
  const said: Message[] = [];
  const attempt: Attempt = (check) => {
    try {
      check();
    } catch (err) {
      if (!(err instanceof SayError)) throw err;
      said.push(err.say);
    }
  };
  ids.add("r7", 3);
  // Another kind's is no row.
  ids.add("t7");
  expect([ids.get("r7"), ids.get("r8"), ids.has("r7"), ids.size]).toEqual([3, undefined, true, 1]);
  ids.check(attempt);
  expect(said).toEqual([]);
  ids.add("r7", 2);
  ids.check(attempt);
  expect(said).toEqual([{ key: "archive.twice", values: { record: "r7" } }]);
});

test("what was seen is told from what wasn't, and what is counted is counted apart, past the room said too", () => {
  for (const room of [0, 5_000]) {
    const seen = new Seen(room);
    const tally = new Tally(room);
    for (let i = 0; i < 5_000; i++)
      if (!seen.add(["a", i]) || tally.up(["a", i % 100]) !== Math.floor(i / 100) + 1) throw new Error(`${i} was taken for another`);
    expect([seen.add(["a", 4_999]), seen.has(["a", 0]), seen.has(["b", 0]), tally.up(["a", 0]), tally.up(["b", 0])]).toEqual([false, true, false, 51, 1]);
  }
});
