import { expect, test } from "vitest";
import { CHECK_INTERRUPTED, checkOf, proofOf } from "./values.ts";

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

test("a trigger's check command is never restored: no manager here set it; a check that was only one is none", () => {
  const passes = { command: "npm test", repository: "https://github.com/a/b", branch: "main", minutes: 20 };
  expect(checkOf({ wroteIn: { tableId: "t1" }, rowMeets: null, passes })).toEqual({ wroteIn: "t1" });
  expect(checkOf({ wroteIn: null, rowMeets: null, passes })).toBeNull();
});

test("a check its export caught running is imported ended, as interrupted, with no result: no runner answers it here", () => {
  const running = { kind: "check" as const, requestId: "req_1", runnerId: "rn_1", repository: "https://example.com/r.git", branch: "main" };
  const [check] = proofOf(
    [{ ...running, sha: null, passed: null, startedAt: at, at: null, exitCode: null, timedOut: false, error: null, output: null }],
    false,
  )!;
  expect(check).toMatchObject({ kind: "check", passed: null, sha: null, at, error: CHECK_INTERRUPTED });
  expect(check).not.toMatchObject({ requestId: "req_1" });
});
