import { expect, test } from "vitest";
import { CheckBranch, CheckCommand, CheckDirectory, CheckRanMessage, CheckRepository } from "./checks.ts";

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, values: unknown[]) => values.map((v) => schema.safeParse(v).success);

test("a check names a public repository's https address, a plain branch, a folder in the run folder and a one-line command", () => {
  expect(ok(CheckRepository, ["https://github.com/owner/name", "https://gitlab.example.org/group/sub/name.git"])).toEqual([true, true]);
  const repositories = ["http://github.com/a/b", "https://user:pw@github.com/a/b", "https://github.com:8443/a/b", "https://github.com/a/b?x=1"];
  expect(ok(CheckRepository, [...repositories, "https://github.com/a", "https://localhost/a/b", "git@github.com:a/b.git", "file:///a/b"])).toEqual(
    Array(8).fill(false),
  );
  expect(ok(CheckBranch, ["main", "fix/login-2", "release-1.0"])).toEqual([true, true, true]);
  expect(ok(CheckBranch, ["-x", "a..b", "a//b", "a/", "a.lock", "a b", "a;rm", "HEAD@{1}", "", "/main", ".hidden", "fix/.hidden", "a.lock/b"])).toEqual(
    Array(13).fill(false),
  );
  expect(ok(CheckDirectory, [".", "shop", "apps/web"])).toEqual([true, true, true]);
  expect(ok(CheckDirectory, ["", "/etc", "../x", "a/../b", "a//b", "./a", "a/."])).toEqual(Array(7).fill(false));
  expect(CheckCommand.parse("  npm test ")).toBe("npm test");
  expect(ok(CheckCommand, ["", "   ", "npm test\nrm -rf /", "a".repeat(2001)])).toEqual(Array(4).fill(false));
});

test("a check's reply carries its result or why it didn't run", () => {
  const base = { type: "check.ran", requestId: "req_1", durationMs: 5 };
  expect(
    ok(CheckRanMessage, [
      { ...base, sha: "a".repeat(40), exitCode: 0 },
      { ...base, error: "The check couldn't run." },
    ]),
  ).toEqual([true, true]);
  expect(ok(CheckRanMessage, [base, { ...base, sha: "A".repeat(40), exitCode: 0 }, { ...base, sha: "a".repeat(40), exitCode: 256 }])).toEqual(
    Array(3).fill(false),
  );
});
