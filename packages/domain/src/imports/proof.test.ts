import { expect, test } from "vitest";
import { proofOf } from "./values.ts";

const at = "2026-03-04T08:00:00.000Z";

test("an imported row check names no version but stays deleted, and a Job whose content was removed keeps no claim", () => {
  const proof = [
    { kind: "claim" as const, text: "Ran the tests.", at },
    { kind: "row" as const, passed: false, gone: false, at },
    { kind: "row" as const, passed: false, gone: true, at },
  ];
  expect(proofOf(proof, false)).toEqual([
    { kind: "claim", text: "Ran the tests.", at },
    { kind: "row", passed: false, at },
    { kind: "row", passed: false, version: null, at },
  ]);
  expect(proofOf(proof, true)!.map((p) => p.kind)).toEqual(["row", "row"]);
  expect(proofOf(null, false)).toBeNull();
});
