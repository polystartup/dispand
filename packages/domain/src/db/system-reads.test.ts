import { readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { getTableColumns, getTableName, isTable, type Table } from "drizzle-orm";
import ts from "typescript";
import { expect, test } from "vitest";
import * as schema from "./schema.ts";
import { parse, where } from "../test-support-source.ts";

// What runs under SYSTEM (`db/scope.ts`) spans workspaces, so it reads ids, kinds, statuses, times
// and hashes only: never content, and it writes nothing. A database adapter may enforce that with
// column grants; this test keeps the code to it first. Every `inScope(SYSTEM, …)` is read as code:
// each column its work names, in its own text or in a value it uses (`const due = …`, an imported
// `sql` fragment), must be one of those, and it may not read whole rows (`select()`,
// `returning()`, `db.query`) or write. Work it hands to a function it doesn't show (a listing
// passed in, the scheduler's tick) is listed below with why that is right, so a new one fails
// until whoever adds it decides.

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const DIRS = ["packages/domain/src", "apps/web/src"];

/** Ids, kinds, statuses, times and hashes. */
const ALLOWED = /^(?:id|\w+_id|status|kind|type|source|at|\w+_at|\w+_hash)$/;
/** Columns named otherwise that are one of those too, by `table.column`. */
const ALSO = new Set([
  "step_runs.idle_since", // a time
  "runners.last_seq", // the last event the hub handled, a count
  "spending_reservations.connection", // a connection's id
  "organization_members.role", // a kind
  "user.archived_by", // a person's id
  "organizations.person_retention_days", // a period, which schedules the purge
  "organizations.audit_retention_days", // a period, which schedules the Audit sweep
  "spending.period_end", // a time
]);

const TABLES = new Map(Object.entries(schema).flatMap(([name, t]) => (isTable(t) ? [[name, t as Table] as const] : [])));

/** [file, the work it runs under SYSTEM, why the reads it hands on keep to ids]. */
const HANDED_ON: [string, string, string][] = [
  ["apps/web/src/server/app.ts", "() => startBackground(app)", "startup: each background routine splits its work by workspace (`eachScope`)"],
  ["packages/domain/src/db/client.ts", "() => db.execute(sql`select 1`)", "the connection check reads no table"],
  ["packages/domain/src/db/client.ts", "async () => {", "migrations: they run before any workspace exists to split by"],
  ["packages/domain/src/engine/discovery.ts", "listing", "the scheduler's listings, each reading ids, statuses and scheduling times"],
  ["packages/domain/src/engine/scheduler.ts", "() => this.beat()", "a tick splits its passes by workspace (`eachScope`, `inRunScope`)"],
  ["packages/domain/src/push/sender.ts", "() => this.flush()", "a flush splits its sends by recipient (`eachScope`)"],
  ["packages/domain/src/spending/items.ts", "() => upgraded(db, now, { told: false })", "startup: an upgrade of the spending items, before any request"],
  [
    "packages/domain/src/workspace/purge.ts",
    "() => dbs.db.execute(sql`select dispand_purge_person(${person.id}, ${currentTraceId() ?? null}) as purged`)",
    "`dispand_purge_person()` re-checks inside it who may be purged",
  ],
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !/\.(?:test|spec|eval)\.tsx?$/.test(e.name) && !e.name.startsWith("test-support") ? [path] : [];
  });
}

const parsed = new Map<string, ts.SourceFile>();
const sourceOf = (path: string) => parsed.get(path) ?? parsed.set(path, parse(path)).get(path)!;

/** In `source`, each name imported from the schema, by the table it names, and each name imported from another module of ours. */
function importsOf(source: ts.SourceFile) {
  const tables = new Map<string, Table>();
  const modules = new Map<string, { path: string; name: string }>();
  for (const s of source.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier) || !s.moduleSpecifier.text.startsWith(".")) continue;
    const bindings = s.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const path = resolve(dirname(source.fileName), s.moduleSpecifier.text);
    for (const e of bindings.elements) {
      const name = (e.propertyName ?? e.name).text;
      if (path.endsWith(join("db", "schema.ts")) && TABLES.has(name)) tables.set(e.name.text, TABLES.get(name)!);
      else modules.set(e.name.text, { path, name });
    }
  }
  return { tables, modules };
}

/** The value `name` holds in `source` when it is a constant that isn't a function: its own, or one it imports. */
function valueOf(source: ts.SourceFile, name: string): ts.Expression | undefined {
  let found: ts.Expression | undefined;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer && !ts.isFunctionLike(n.initializer))
      found = n.initializer;
    else ts.forEachChild(n, visit);
  };
  visit(source);
  if (found) return found;
  const imported = importsOf(source).modules.get(name);
  if (!imported) return undefined;
  for (const path of [imported.path, `${imported.path}.ts`, imported.path.replace(/\.js$/, ".ts")]) {
    try {
      return valueOf(sourceOf(path), imported.name);
    } catch {
      // Not this spelling of the module's path.
    }
  }
  return undefined;
}

/**
 * What a work given by name runs: a listing taken from an array (`for (const listing of [...])`), or a function's
 * parameter, as each call of that function in the file passes it. Else the work itself.
 */
function handedOn(work: ts.Node): ts.Node[] {
  if (!ts.isIdentifier(work)) return [work];
  for (let n: ts.Node | undefined = work.parent; n; n = n.parent) {
    if (ts.isForOfStatement(n) && n.initializer.getText().endsWith(work.text)) return [n.expression];
    if (ts.isFunctionDeclaration(n) && n.name && n.parameters.some((p) => p.name.getText() === work.text)) {
      const calls: ts.Node[] = [];
      const name = n.name.text;
      const visit = (c: ts.Node) => {
        if (ts.isCallExpression(c) && ts.isIdentifier(c.expression) && c.expression.text === name) calls.push(...c.arguments);
        ts.forEachChild(c, visit);
      };
      visit(n.getSourceFile());
      return calls;
    }
  }
  return [work];
}

/** What the works name that SYSTEM may not, each as `where: what`, and whether they read a table (`.from(`) at all. */
function refusals(...works: ts.Node[]): { found: string[]; reads: boolean } {
  const found: string[] = [];
  let reads = false;
  const seen = new Set<ts.Node>();
  const visit = (node: ts.Node) => {
    if (seen.has(node)) return;
    seen.add(node);
    const source = node.getSourceFile();
    const { tables } = importsOf(source);
    const walk = (n: ts.Node) => {
      if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) {
        const table = tables.get(n.expression.text);
        const column = table && getTableColumns(table)[n.name.text];
        if (column && !ALLOWED.test(column.name) && !ALSO.has(`${getTableName(table)}.${column.name}`))
          found.push(`${where(n)}: ${n.getText()} (${column.name})`);
      }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const method = n.expression.name.text;
        if (["select", "selectDistinct", "returning"].includes(method) && n.arguments.length === 0) found.push(`${where(n)}: ${method}() reads whole rows`);
        if (["insert", "update", "delete"].includes(method) && n.arguments.length === 1) found.push(`${where(n)}: ${method}() writes`);
        if (method === "from") reads = true;
      }
      if (ts.isPropertyAccessExpression(n) && n.name.text === "query" && /db$/i.test(n.expression.getText()))
        found.push(`${where(n)}: db.query reads whole rows`);
      if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
        const value = valueOf(source, n.text);
        if (value) visit(value);
      }
      ts.forEachChild(n, walk);
    };
    walk(node);
  };
  works.forEach(visit);
  return { found, reads };
}

function systemWork(): { file: string; work: ts.Node }[] {
  const found: { file: string; work: ts.Node }[] = [];
  for (const path of DIRS.flatMap((d) => sources(join(ROOT, d)))) {
    const source = sourceOf(path);
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "inScope" && n.arguments[0]?.getText() === "SYSTEM")
        found.push({ file: relative(ROOT, path), work: n.arguments[1]! });
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  return found;
}

test("what runs under SYSTEM names only ids, kinds, statuses, times and hashes, and writes nothing", () => {
  const sites = systemWork();
  expect(sites.length).toBeGreaterThan(20);
  const checked = sites.map((site) => ({ ...site, ...refusals(...handedOn(site.work)) }));
  expect(checked.flatMap((c) => c.found)).toEqual([]);
  // Work that hands its reads on is listed, and every entry still names one.
  const handed = checked.filter((c) => !c.reads).map(({ file, work }) => `${file}: ${work.getText().replace(/\s+/g, " ")}`);
  const listed = HANDED_ON.map(([file, code]) => `${file}: ${code}`);
  expect(handed.filter((h) => !listed.some((l) => h.startsWith(l)))).toEqual([]);
  expect(listed.filter((l) => !handed.some((h) => h.startsWith(l)))).toEqual([]);
});

test("the check refuses content read through a fragment, a whole row and a write under SYSTEM", () => {
  const dir = join(import.meta.dirname, "..", "platform");
  const code = (text: string) => {
    const source = parse(
      join(dir, "probe.ts"),
      `import { runs, stepRuns } from "../db/schema.ts";\nimport { UNSTEERED_SESSION } from "../engine/steering.ts";\n${text}`,
    );
    const call = source.statements.at(-1) as ts.ExpressionStatement;
    return refusals((call.expression as ts.CallExpression).arguments[1]!).found.map((r) => r.replace(/^.*: /, ""));
  };
  expect(code("inScope(SYSTEM, () => db.select({ id: stepRuns.id }).from(stepRuns).where(UNSTEERED_SESSION));")).toEqual(["stepRuns.start (start)"]);
  expect(code("inScope(SYSTEM, () => db.select().from(runs));")).toEqual(["select() reads whole rows"]);
  expect(code("inScope(SYSTEM, () => db.update(runs).set({ status: 'failed' }));")).toEqual(["update() writes"]);
  expect(code("inScope(SYSTEM, () => db.select({ id: runs.id, at: runs.steeredAt }).from(runs).where(eq(runs.status, 'running')));")).toEqual([]);
});
