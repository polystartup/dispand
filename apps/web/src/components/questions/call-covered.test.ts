import { expect, test } from "vitest";
import { callShown } from "./call-covered.ts";

const head = "a".repeat(40);
const merge = { repository: "acme/api", pullRequest: 7, head, base: "main", unread: "private" as const };
const layer = (branch: string, base: string, title = "Say hello") => ({
  repository: "acme/api",
  branch,
  oldSha: null,
  newSha: "b".repeat(40),
  checkedAt: null,
  summary: { commits: [], commitCount: 1, files: [], fileCount: 0, flags: [] },
  pullRequest: { base, title, body: "", draft: false },
});

test("a merge call is shown when its card has each of its values, whatever the repository's case", () => {
  expect(callShown({ repository: "Acme/API", pull_request: 7, head, base: "main" }, null, merge)).toBe(true);
  expect(callShown({ repository: "acme/api", pull_request: 8, head, base: "main" }, null, merge)).toBe(false);
  expect(callShown({ repository: "acme/api", pull_request: 7, head: "b".repeat(40), base: "main" }, null, merge)).toBe(false);
  expect(callShown({ repository: "acme/api", pull_request: 7, head, base: "main", extra: 1 }, null, merge)).toBe(false);
});

test("a publish call is shown when each branch and pull request is on its card; a push no longer staged never is", () => {
  const one = layer("dispand/a", "main");
  const call = { repository: "acme/api", branch: "dispand/a", staged: "push_1", pull_request: { base: "main", title: "Say hello" } };
  expect(callShown(call, one, null)).toBe(true);
  expect(callShown({ ...call, pull_request: { ...call.pull_request, title: "Other" } }, one, null)).toBe(false);
  expect(callShown({ ...call, pull_request: { ...call.pull_request, body: "Not on the card" } }, one, null)).toBe(false);
  expect(callShown({ repository: "acme/api", branch: "dispand/a", staged: "push_1" }, one, null)).toBe(false);
  expect(callShown({ repository: "acme/api", branch: "dispand/a", staged: "push_1" }, { ...one, pullRequest: null }, null)).toBe(true);
  expect(callShown(call, { gone: true }, null)).toBe(false);
  const stack = { stack: [layer("dispand/a", "main"), layer("dispand/b", "dispand/a", "Next")] };
  const stacked = {
    repository: "acme/api",
    stack: [
      { branch: "dispand/a", staged: "push_1", pull_request: { base: "main", title: "Say hello" } },
      { branch: "dispand/b", staged: "push_2", pull_request: { title: "Next" } },
    ],
  };
  expect(callShown(stacked, stack, null)).toBe(true);
  expect(callShown({ ...stacked, stack: stacked.stack.slice(0, 1) }, stack, null)).toBe(false);
});
