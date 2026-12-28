import { CHECK_REFUSALS } from "@dispand/runner-protocol";
import { expect, test } from "vitest";
import type { JobCheckProof } from "../db/schema.ts";
import { proofWord } from "./proof.ts";

const at = "2026-03-04T08:00:00.000Z";
const check = (requestId: string, passed: boolean | null, error?: string): JobCheckProof => ({
  kind: "check",
  requestId,
  runnerId: "rn_1",
  repository: "https://example.com/r.git",
  branch: "main",
  sha: null,
  passed,
  startedAt: at,
  at,
  timedOut: false,
  ...(error ? { error } : {}),
});

test("a Job whose cut check ran again and passed is checked: only the last runner check counts", () => {
  expect(proofWord([check("req_1", null, CHECK_REFUSALS.cut), check("req_2", true)])).toBe("checked");
  expect(proofWord([check("req_1", true), check("req_2", false)])).toBeNull();
});
