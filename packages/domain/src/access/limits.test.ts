import { expect, test } from "vitest";
import { ACCESS_KINDS, type AccessKind } from "../db/schema.ts";
import { KINDS, LIMITED } from "./kinds.ts";

// What a Job used that not everyone may open goes with its run (`run_limits`): each kind is kept, or says here why not,
// so that a kind the shared check takes on isn't left out of what a run keeps.

/** The kinds a run doesn't keep: each with why. */
const NOT_LIMITED: Partial<Record<AccessKind, string>> = {
  runner: "carries no content: a Job runs on it, and its answer holds nothing of it",
  account: "a key: a Job calls with it, and its answer holds what the call gives, never the key",
  harness: "carries no content: the program a Job runs in",
  workflow: "not covered by the shared check yet (`KINDS`): kept once it is",
  table: "not covered by the shared check yet (`KINDS`): a managers-only table's read marks the run (`runs.managers_only`)",
  skill: "not covered by the shared check yet (`KINDS`): kept once it is",
  conversation: "not covered by the shared check yet (`KINDS`): a read of another conversation is marked on the run (`conversation_reads`)",
};

test("every kind a run may use is kept as its limit, or says why not", () => {
  const limited: readonly AccessKind[] = LIMITED;
  expect(ACCESS_KINDS.filter((kind) => !limited.includes(kind) && !(kind in NOT_LIMITED))).toEqual([]);
  expect(limited.filter((kind) => kind in NOT_LIMITED)).toEqual([]);
  // A kind the shared check covers says who may open it, so a run keeps it, unless it carries nothing a Job could pass on.
  const noContent = ["runner", "account", "harness"];
  expect(Object.keys(KINDS).filter((kind) => !limited.includes(kind as AccessKind) && !noContent.includes(kind))).toEqual([]);
});
