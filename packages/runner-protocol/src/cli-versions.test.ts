import { expect, test } from "vitest";
import { atLeast, cliTooOld, MIN_CLAUDE, MIN_CODEX } from "./cli-versions.ts";

test.each([
  ["2.1.248", true],
  ["2.1.1000", true],
  ["2.2", true],
  ["3.0.0", true],
  ["2.1.247", false],
  ["2.1", false],
  ["1.9.999", false],
  ["2.1.248-beta", false],
  ["unknown", false],
  ["", false],
  [undefined, false],
])("version %s is at least 2.1.248: %s", (version, expected) => {
  expect(atLeast(version, "2.1.248")).toBe(expected);
});

test("a CLI is too old by its own minimum, and only once the runner reports it", () => {
  const old = { claude: "2.0.0", codex: { version: "0.1.0" } };
  expect(cliTooOld("claude-code", old)).toBe(MIN_CLAUDE);
  expect(cliTooOld("codex", old)).toBe(MIN_CODEX);
  const current = { claude: MIN_CLAUDE, codex: { version: MIN_CODEX } };
  for (const kind of ["claude-code", "codex"]) for (const clis of [current, {}]) expect(cliTooOld(kind, clis)).toBeUndefined();
});
