import { expect, test } from "vitest";
import { commandPaths, isCheckFile, scriptsChanged } from "./check-files.ts";

test("a check's command names its paths, never options, variables or addresses", () => {
  expect(commandPaths(undefined)).toEqual([]);
  expect(commandPaths("./scripts/ci.sh --fast && pytest tests/ -k x; FOO=$BAR curl https://x.io/a.sh | node run.mjs")).toEqual([
    "scripts/ci.sh",
    "tests",
    "run.mjs",
  ]);
});

test("a check file looks like a test, decides what runs, or is named by the command", () => {
  for (const path of [
    "tests/a.py",
    "a/__tests__/b.ts",
    "spec/x.rb",
    "src/a.test.ts",
    "b.spec.js",
    "Makefile",
    "sub/justfile",
    "conftest.py",
    "vitest.config.mts",
    "web/playwright.config.ts",
  ])
    expect(isCheckFile(path, []), path).toBe(true);
  for (const path of ["src/app.ts", "contest.py", "testing.md", "vite.ts", "package.json"]) expect(isCheckFile(path, []), path).toBe(false);
  expect(isCheckFile("ci/run/x.sh", ["ci/run"])).toBe(true);
  expect(isCheckFile("ci/runner.sh", ["ci/run"])).toBe(false);
});

test("a package.json counts only when its scripts change, or can't be read", () => {
  expect(scriptsChanged('{"scripts":{"t":"a"},"v":1}', '{"v":2,"scripts":{"t":"a"}}')).toBe(false);
  expect(scriptsChanged('{"v":1}', '{"scripts":{"t":"a"}}')).toBe(true);
  expect(scriptsChanged(null, '{"v":1}')).toBe(false);
  expect(scriptsChanged('{"scripts":{}}', "not json")).toBe(true);
});
