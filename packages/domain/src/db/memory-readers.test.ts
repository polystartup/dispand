import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { parse } from "../test-support-source.ts";

// Who may read what memory holds. A person's private memory with an agent (the `person` scope) is read by that person
// and their own conversations with that agent alone, and it sits in the same tables as the workspace's. So every file
// that names `memories` or `memory_revisions` is listed here with what keeps a private entry from anyone else; a new
// one fails until whoever adds it says why. What each lets through is in `memory/private.test.ts`.

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const DIRS = ["packages/domain/src", "apps/web/src"];
const TABLES = ["memories", "memoryRevisions"];

/** A workspace's export, whole: the organization's owner alone starts one, confirmed again, and it goes nowhere but into the encrypted file (`exports/start.ts`). */
const EXPORT = "an export, which its owner alone starts and only its encrypted file holds";

/** An import, which its organization's owner alone runs, confirmed again: it writes each private thing for its person, or holds it, and reads none back (`imports/run.test.ts`). */
const IMPORT = "an import, which writes what is private for its person or holds it, and reads none back";

/** [file, what keeps a private entry from anyone else]. */
const LISTED: [string, string][] = [
  ["packages/domain/src/auth.ts", "hands Better Auth the schema; it reads its own tables"],
  ["packages/domain/src/engine/engine.ts", "counts a deleted agent's entries for the Audit, and names no one"],
  ["packages/domain/src/exports/held.ts", EXPORT],
  ["packages/domain/src/exports/history.ts", EXPORT],
  ["packages/domain/src/exports/install.ts", EXPORT],
  ["packages/domain/src/exports/scope.ts", EXPORT],
  ["packages/domain/src/exports/setup.ts", EXPORT],
  [
    "packages/domain/src/imports/join.ts",
    "gives someone who accepts their invitation what an import held for them, as theirs, and returns none of it (`imports/join.test.ts`)",
  ],
  ["packages/domain/src/imports/people.ts", IMPORT],
  ["packages/domain/src/imports/run.ts", IMPORT],
  ["packages/domain/src/imports/start.ts", "asks whether a workspace has one at all, for its organization's owner, and reads no value"],
  ["packages/domain/src/imports/write.ts", IMPORT],
  ["packages/domain/src/memory/procedures.ts", "a scope names its person, the one asking; an entry by id goes through the store"],
  ["packages/domain/src/memory/store.ts", "a scope names its person (`inScope`); an entry by id is the asking person's or not found (`reachable`)"],
  ["packages/domain/src/plugins/closure.ts", "counts an agent's or a table's entries, and names no one"],
  ["packages/domain/src/search/resources.ts", "a private entry only for its person"],
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !/\.(?:test|spec|eval)\.tsx?$/.test(e.name) && !e.name.startsWith("test-support") ? [path] : [];
  });
}

/** Whether `source` names one of the tables: imported from the schema, or in SQL text. */
function namesMemory(source: ts.SourceFile): boolean {
  if (/\b(?:from|into|join|update)\s+(?:"?public"?\.)?"?(?:memories|memory_revisions)\b/i.test(source.text)) return true;
  return source.statements.some((s) => {
    if (
      !ts.isImportDeclaration(s) ||
      s.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword ||
      !(s.moduleSpecifier as ts.StringLiteral).text.endsWith("db/schema.ts")
    )
      return false;
    const bindings = s.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) return true;
    return !!bindings && ts.isNamedImports(bindings) && bindings.elements.some((e) => !e.isTypeOnly && TABLES.includes((e.propertyName ?? e.name).text));
  });
}

test("every file that names the memory tables is listed with what keeps another person's private entry out of it", () => {
  const naming = DIRS.flatMap((d) => sources(join(ROOT, d)))
    .filter((path) => namesMemory(parse(path)))
    .map((path) => relative(ROOT, path));
  expect(naming.sort()).toEqual(LISTED.map(([file]) => file));
});

test("the check finds a table imported under another name, the whole schema and SQL text", () => {
  const of = (code: string) => namesMemory(parse(join(ROOT, "packages/domain/src/jobs/probe.ts"), code));
  expect(of(`import { memories as m } from "../db/schema.ts";`)).toBe(true);
  expect(of(`import * as schema from "../db/schema.ts";`)).toBe(true);
  expect(of("sql`select body from memory_revisions`")).toBe(true);
  expect(of(`import { type memories, agents } from "../db/schema.ts";`)).toBe(false);
});
