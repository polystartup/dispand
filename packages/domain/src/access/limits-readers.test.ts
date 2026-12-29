import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, test } from "vitest";

// A run's managers-only mark (`runs.managers_only`) and its limits (`run_limits`) say the same thing: what the run used
// that not everyone may open. So every file that reads the mark also reads the limits, through `readableRun` or
// `limitsOpen`, or is listed below with what it does with the mark and the piece that brings the limits to it.

const SRC = join(import.meta.dirname, "..");

/** Files that read the mark and not yet the limits: each with what it decides. */
const PENDING: Record<string, string> = {
  "engine/managers-mark.ts": "sets and copies the mark: a Job started by a marked one",
  "engine/take-next.ts": "a row a marked Job wrote marks the Job it starts",
  "jobs/case-runs.ts": "a case from a marked Job marks its run",
  "jobs/rerun.ts": "a rerun of a marked Job is marked",
  "engine/addressee.ts": "who a marked run's question goes to",
  "engine/discovery.ts": "who finds a marked run's question",
  "engine/routing.ts": "where a marked run's question may be escalated",
  "push/sender.ts": "who is told of a marked run's question",
  "pages/acts.ts": "a page's Jobs",
  "pages/reads.ts": "a page's Jobs list",
  "pages/timeline-read.ts": "a page's timeline",
  "pages/trigger-events-read.ts": "a page's trigger events",
  "pages/work-list-read.ts": "a page's work list",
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
      return /\bruns\.managersOnly\b/.test(code) && !/\b(readableRun|limitsOpen)\b/.test(code);
    })
    .map((path) => relative(SRC, path))
    .sort();
  expect(reading).toEqual(Object.keys(PENDING).sort());
});
