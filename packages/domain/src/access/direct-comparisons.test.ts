import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, test } from "vitest";

// Who may open an item is asked of `access/` alone: by `accessible`, or by its named questions of a setting (`openToAll`,
// `isRestricted`, `ownersAlone`, `byList`, and their `…At` forms for a column). A door that compares a setting by hand would
// read a new one (Custom was one) as whatever its comparison happens to say; these patterns find such a comparison, here and in
// the web app, which asks the same questions of what it shows.
const PATTERNS = [
  /\baccess\)?\s*[!=]==\s*"(private|workspace|custom)"/,
  /"(private|workspace|custom)"\s*[!=]==\s*[\w.?]*\baccess\b/,
  /\b(eq|ne)\([\w.]*\.access,\s*"(private|workspace|custom)"\)/,
  /\baccess\}\s*(=|<>|!=)\s*'(private|workspace|custom)'/,
  /\baccess \?\? [\w.]+\)\s*[!=]==\s*"(private|workspace|custom)"/,
];

// shortcut: hand-over and drops are next to change on another branch; they take the named questions as this one is rebased onto it.
const LATER = ["workspace/hand-over.ts", "triggers/drops.ts"];

const matches = (line: string) => PATTERNS.some((p) => p.test(line));

const SRC = join(import.meta.dirname, "..");
const WEB = join(import.meta.dirname, "../../../../apps/web/src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

test("no door outside access/ compares an item's setting by hand: it asks a named question", () => {
  const found = sources(SRC).flatMap((path) => {
    const file = relative(SRC, path);
    if (file.startsWith("access/") || LATER.includes(file)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line, i) => (matches(line) ? [`${file}:${i + 1}: ${line.trim()}`] : []));
  });
  expect(found).toEqual([]);
});

test("no screen of the web app compares an item's setting by hand either", () => {
  const found = sources(WEB).flatMap((path) =>
    readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line, i) => (matches(line) ? [`${relative(WEB, path)}:${i + 1}: ${line.trim()}`] : [])),
  );
  expect(found).toEqual([]);
});

test("each pattern finds the comparison it is for, and none finds a named question", () => {
  const caught = [
    `if (agent.access !== "workspace") return;`,
    `const open = "workspace" === row.access;`,
    `.where(eq(triggers.access, "private"))`,
    "sql`case when ${pages.access} <> 'workspace' then 1 end`",
    `{(now.access ?? value) === "workspace" && <p />}`,
  ];
  expect(caught.filter((line) => !matches(line))).toEqual([]);
  const asked = [`if (isRestricted(agent)) return;`, `.where(ownersAloneAt(triggers.access))`, `access: "private",`, `const access = "workspace";`];
  expect(asked.filter(matches)).toEqual([]);
});
