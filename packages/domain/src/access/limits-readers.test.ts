import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, test } from "vitest";

// A run's managers-only mark (`runs.managers_only`) and its limits (`run_limits`) say the same thing: what the run used
// that not everyone may open. So every file that reads the mark also reads the limits, through `readableRun`,
// `limitsOpen` or `limitsOpenToAll`, or copies them with it (`inheritLimits`), or is listed below with what it does with the mark and the piece that brings the limits to it.

const SRC = join(import.meta.dirname, "..");

/** Files that read the mark and not yet the limits: each with what it decides. */
const PENDING: Record<string, string> = {
  "engine/row-writers.ts": "the writers' mark (`anyMarked`) beside `rowWriters`, which its callers pass to `inheritLimits` with it",
  "jobs/case-runs.ts": "passes a case's mark and its source Job to `startCases`, which copies its limits (`inheritLimits`)",
  "engine/addressee.ts": "who a marked run's question goes to",
  "engine/discovery.ts": "who finds a marked run's question",
  "engine/routing.ts": "where a marked run's question may be escalated",
  "push/sender.ts": "who is told of a marked run's question",
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return files(path);
    return e.name.endsWith(".ts") && !/\.test\.ts$|(^|\/)test-/.test(e.name) ? [path] : [];
  });
}

test("every file that reads a run's managers-only mark reads its limits too, or says which piece brings them", () => {
  const reading = files(SRC)
    .filter((path) => {
      const code = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      return /\bruns\.managersOnly\b/.test(code) && !/\b(readableRun|limitsOpen|limitsOpenToAll|inheritLimits)\b/.test(code);
    })
    .map((path) => relative(SRC, path))
    .sort();
  expect(reading).toEqual(Object.keys(PENDING).sort());
});
