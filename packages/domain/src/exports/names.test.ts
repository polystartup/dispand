// @module-tag long-running
import { expect, test } from "vitest";
import { newId } from "../ids.ts";
import { Names } from "./names.ts";

test("each id has its number again, whatever its form, and one that is gone the same each time", () => {
  const names = new Names();
  const ids = Array.from({ length: 20_000 }, () => newId("run"));
  // Ids of other forms: a long prefix, one of Better Auth's, one of no ULID, one past 128 bits.
  ids.push(newId("skillpkg"), "Zk3v9QbT0aXw", "run_none", "ada", `run_${"Z".repeat(26)}`, `run_${"U".repeat(26)}`);
  const [first] = ids;
  // Looked for between two that are added, too.
  ids.forEach((id, i) => {
    names.add("jobs", id);
    if (i % 1000 === 0) expect(names.find("jobs", id)).toBe(`j${i + 1}`);
  });
  expect(ids.every((id, i) => names.place("jobs", id) === i + 1)).toBe(true);
  expect(names.has("steps", first!)).toBe(false);
  // The same digits under another prefix are another thing.
  expect(names.has("jobs", first!.replace("run_", "q_"))).toBe(false);
  expect(names.has("jobs", first!.toLowerCase())).toBe(false);
  const gone = Array.from({ length: 5000 }, () => newId("run"));
  const named = gone.map((id) => names.named("jobs", id));
  expect(new Set(named).size).toBe(gone.length);
  expect(gone.map((id) => names.named(["roots", "jobs"], id))).toEqual(named);
  // Built from the test's own ids.
  // nosemgrep
  expect(names.text(`See ${first}, not ${gone[0]}.`)).toMatch(new RegExp(`^See \\S*j1\\S*, not ${gone[0]}\\.$`));
});

test("a million ids take 21 MB, outside the heap", () => {
  const million = 1_000_000;
  const used = () => {
    globalThis.gc!();
    return process.memoryUsage();
  };
  const before = used();
  const names = new Names();
  for (let i = 0; i < million; i++) names.add("messages", `msg_${String(i).padStart(26, "0")}`);
  expect(names.place("messages", `msg_${String(million - 1).padStart(26, "0")}`)).toBe(million);
  const after = used();
  expect((after.arrayBuffers - before.arrayBuffers) / million).toBeLessThan(21.5);
  expect((after.heapUsed - before.heapUsed) / 2 ** 20).toBeLessThan(4);
  expect(names.count("messages")).toBe(million);
});
