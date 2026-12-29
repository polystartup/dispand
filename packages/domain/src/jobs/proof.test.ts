import { CHECK_REFUSALS } from "@dispand/runner-protocol";
import { expect, test } from "vitest";
import type { JobCheckProof } from "../db/schema.ts";
import { proofWord } from "./proof.ts";
import { checkRuns, correcting } from "./check-proof.ts";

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

test("a branch its Job published is no check: alone it gives no word, and it changes none", () => {
  const published = {
    kind: "published" as const,
    repository: "acme/shop",
    branch: "fix/login",
    sha: "c".repeat(40),
    confirmed: true,
    at: "2026-01-01T00:00:00Z",
  };
  expect(proofWord([published])).toBeNull();
  expect(proofWord([published, check("req_1", true)])).toBe("checked");
  expect(proofWord([published, check("req_1", false)])).toBeNull();
});

test("its agent's early checks (check_now) count for nothing: neither its word, its tries, nor which try it corrects, but they count as runs", () => {
  const early = { ...check("req_e", false), early: true as const };
  expect(proofWord([early])).toBeNull();
  expect(proofWord([early, check("req_1", true)])).toBe("checked");
  expect(proofWord([{ ...early, at: null, passed: null }])).toBeNull();
  const trigger = {
    type: "manual" as const,
    doneWhen: { passes: { command: "pnpm test", repository: "https://example.com/r.git", branch: "main", minutes: 20, tries: 3 } },
  };
  const failed = { ...check("req_1", false), corrected: true as const };
  expect(correcting([early, failed], trigger as never)).toEqual({ try: 2, of: 3 });
  expect(correcting([early], trigger as never)).toBeNull();
  // Asked, or decided, it corrects no more; more tries given widen it.
  expect(correcting([{ ...failed, asking: "q_1" }], trigger as never)).toBeNull();
  expect(correcting([{ ...check("req_0", false), more: 1 }, failed], trigger as never)).toEqual({ try: 3, of: 5 });
  // A run is a check a runner ran or runs: one that couldn't run, or ran on none, isn't.
  expect(
    checkRuns([early, failed, { ...check("req_2", null), at: null }, check("req_3", null, CHECK_REFUSALS.cut), { ...check("req_4", true), runnerId: null }]),
  ).toBe(3);
  // One that found no branch started a worker for it: it counts.
  expect(checkRuns([check("req_5", null, CHECK_REFUSALS.branch)])).toBe(1);
});

test("GitHub's checks passed give the Job its word; an imported workspace's, which this install never read, don't", () => {
  const github = { ...check("req_2", true), runnerId: null, github: { until: "2026-03-04T08:00:00.000Z" } };
  expect(proofWord([check("req_1", true), github])).toBe("checked");
  expect(proofWord([check("req_1", true), { ...github, github: { ...github.github, imported: true as const } }])).toBeNull();
  // Its check also waits for GitHub's: its command's pass alone, before GitHub's part starts, isn't checked yet.
  expect(proofWord([check("req_1", true)], true)).toBe("checking");
  expect(proofWord([check("req_1", true), github], true)).toBe("checked");
  expect(proofWord([check("req_1", false)], true)).toBeNull();
});
