import { expect, test, vi } from "vitest";
import { failure, KILLED } from "./failure.ts";

test.each([
  ["claude", "Claude Code"],
  ["codex", "Codex"],
] as const)("a %s killed in its worker (exit 137) ends with a sentence naming the CLI and the setting", (kind, name) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(failure(kind, new Error(`${kind} exited with code 137`), "ses_1")).toEqual({ type: "error", message: `${name} ${KILLED}` });
});
