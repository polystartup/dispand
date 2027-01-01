import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { eq, getTableColumns, getTableName, isTable, type Table } from "drizzle-orm";
import ts from "@typescript/typescript6";
import { expect, onTestFinished, test } from "vitest";
import { syncPlatformSkills } from "../assistant/skill.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { ownerContext, pgliteClient, recordScopes } from "../runners/test-support.ts";
import { parse, where } from "../test-support-source.ts";
import { openUpgradeNotices } from "../spending/items.ts";
import { purgeArchivedPeople } from "../workspace/purge.ts";
import type { Db } from "./client.ts";
import * as schema from "./schema.ts";
import { runs, workspaces } from "./schema.ts";
import { inScope, setTenancy, shared, SYSTEM, type Tenancy } from "./scope.ts";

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
  "import_parts.size", // a count of bytes
  "access_grants.item_type", // a kind of item
  "access_grants.everyone", // whether a list names everyone (`everyone`, `access/kinds.ts`)
  "run_limits.item_type", // a kind of item a run used
  "organization_members.role", // a kind
  "workspace_members.role", // a kind
  "user.archived_by", // a person's id
  "organizations.person_retention_days", // a period, which schedules the purge
  "organizations.content_retention_days", // a period, which schedules the content sweep
  "organizations.audit_retention_days", // a period, which schedules the Audit sweep
  "spending.period_end", // a time
  "questions.answer_by", // a time
  "questions.decides", // a question's id: whether a decider still looks at it (`push/items.ts`)
  "questions.apart", // whether its run waits for it
  "poll_items.first_seen", // a time
  "poll_items.version", // a number, from a sequence
  "events.row_version", // the same
  "events.xid", // a transaction's id
  "poll_items.xid", // the same
  "waits.snapshot", // a snapshot's transaction ids
  "waits.delivered", // the ids of the changes and items that met a wait's chain
  "cases.content_until", // a time
  "schedules.enabled", // a flag
  "tools.oauth_grant", // a keyed digest of a grant, read only for whether another row has it (`tools/grants.ts`)
  "tool_sign_ins.oauth_grant", // the same
  "triggers.enabled", // a flag
  "triggers.takes", // a flag, whether `config` keeps a Take next list
  "triggers.access", // who it is open to: a kind
  "agents.access", // the same
  "workflows.access", // the same: whose runs stop once their person left (`leftPrivateRun`)
  "step_runs.working", // a flag
  "runs.managers_only", // a flag
  "audit.action", // a kind: an item's last hand-over, for the push flush
  "roots.state", // a status
  "chat_queue.state", // a status
  "take_rows.state", // a status
  "tool_effects.state", // a status: a call still under way is recovered (`recoverScopes`)
  "harnesses.max_working", // a count
  "agents.built_in", // a kind
  "workspaces.budgets_since", // a time
  "spending_limits.scope", // a kind
  "step_runs.pending_kind", // a kind, `pending_action`'s
  "step_runs.pending_paused", // a kind: why `pending_action` is paused
  "step_runs.resume_ended", // a flag, `resume_after_session`'s
  "notification_settings.waiting", // a flag
  "notification_settings.job_failed", // a flag
  "notification_settings.push", // a flag
  "notification_settings.email", // a flag
  "notification_settings.note", // a flag
  "notification_settings.summary_hour", // an hour, which schedules the morning summary
  "notification_settings.summary_time_zone", // the zone that hour is read in
  "morning_summaries.summarized_on", // a day
  "morning_summaries.summarized_from", // a time
  "waits.state", // a status
  "waits.run_ids", // the ids of the Jobs a wait waits for
  "waits.match", // all or any, a kind
  "waits.floor", // a version, from a sequence
]);
/** Who is in which team, and whom each access list names and how far: who may open a run is checked in its workspace, never across them. */
const PEOPLE = new Set(["teams", "team_members", "team_permissions"]);
const WHOM = new Set(["access_grants.user_id", "access_grants.team_id", "access_grants.level"]);
/** Whether SYSTEM may read `table.column`. */
const allowed = (table: string, column: string) =>
  !PEOPLE.has(table) && !WHOM.has(`${table}.${column}`) && (ALLOWED.test(column) || ALSO.has(`${table}.${column}`));

const TABLES = new Map(Object.entries(schema).flatMap(([name, t]) => (isTable(t) ? [[name, t as Table] as const] : [])));

// A JSON column's keys are anything its writer put there, content included: a key SYSTEM needs is a column of its own
// that the database keeps (`step_runs.pending_kind`, generated from `pending_action`), never the JSON column.
test("SYSTEM may read no JSON column", () => {
  const json = [...TABLES.values()].flatMap((t) =>
    Object.values(getTableColumns(t)).flatMap((c) => (c.getSQLType().startsWith("json") ? [[getTableName(t), c.name] as const] : [])),
  );
  expect(json).toContainEqual(["step_runs", "pending_action"]);
  expect(json.filter(([table, column]) => allowed(table, column))).toEqual([]);
});

/** [file, the work it runs under SYSTEM, why the reads it hands on keep to ids]. */
const HANDED_ON: [string, string, string][] = [
  ["apps/web/src/server/app.ts", "() => startBackground(app)", "startup: each background routine splits its work by workspace (`eachScope`)"],
  ["packages/domain/src/audit/sweep.ts", "listing", "the sweep's listings: replayed below with the other listings"],
  ["packages/domain/src/db/client.ts", "() => db.execute(sql`select 1`)", "the connection check reads no table"],
  ["packages/domain/src/db/client.ts", "async () => {", "migrations: they run before any workspace exists to split by"],
  ["packages/domain/src/engine/discovery.ts", "listing", "the scheduler's listings: each replayed below"],
  ["packages/domain/src/engine/scheduler.ts", "() => this.beat()", "a tick splits its passes by workspace (`eachScope`, `inRunScope`): replayed below"],
  ["packages/domain/src/push/sender.ts", "() => this.flush()", "a flush splits its sends by recipient (`eachScope`)"],
  ["packages/domain/src/push/sender.ts", "() => this.summarize()", "a sweep of the morning summaries splits its sends by recipient (`eachScope`)"],
  ["packages/domain/src/spending/items.ts", "() => upgraded(db, now, { told: false })", "startup: an upgrade of the spending items, before any request"],
  [
    "packages/domain/src/workspace/purge.ts",
    "() => dbs.db.transaction(async (tx) => { // The workspaces it records them in first",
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

/** What the work names that SYSTEM may not, each as `where: what`. */
function refusals(work: ts.Node): string[] {
  const found: string[] = [];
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
        if (column && !allowed(getTableName(table), column.name)) found.push(`${where(n)}: ${n.getText()} (${column.name})`);
      }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const method = n.expression.name.text;
        if (["select", "selectDistinct", "returning"].includes(method) && n.arguments.length === 0) found.push(`${where(n)}: ${method}() reads whole rows`);
        if (["insert", "update", "delete"].includes(method) && n.arguments.length === 1) found.push(`${where(n)}: ${method}() writes`);
      }
      // A table as a projection's value (`select({ run: runs })`) selects all its columns.
      if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && tables.has((ts.isPropertyAssignment(n) ? n.initializer : n.name).getText()))
        found.push(`${where(n)}: ${(ts.isPropertyAssignment(n) ? n.initializer : n.name).getText()} reads whole rows`);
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
  visit(work);
  return found;
}

/** Whether `work` reads a table itself (`.from(`), rather than handing the reads on. */
const readsItself = (work: ts.Node): boolean =>
  (ts.isCallExpression(work) && ts.isPropertyAccessExpression(work.expression) && work.expression.name.text === "from") ||
  !!ts.forEachChild(work, (n) => readsItself(n) || undefined);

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
  const refused = sites.flatMap(({ work }) => refusals(work));
  expect(refused).toEqual([]);
  // Work that hands its reads on is listed, and every entry still names one.
  const handed = sites.filter(({ work }) => !readsItself(work)).map(({ file, work }) => `${file}: ${work.getText().replace(/\s+/g, " ")}`);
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
    return refusals((call.expression as ts.CallExpression).arguments[1]!).map((r) => r.replace(/^.*: /, ""));
  };
  expect(code("inScope(SYSTEM, () => db.select({ id: stepRuns.id }).from(stepRuns).where(UNSTEERED_SESSION));")).toEqual(["stepRuns.start (start)"]);
  expect(code("inScope(SYSTEM, () => db.select().from(runs));")).toEqual(["select() reads whole rows"]);
  expect(code("inScope(SYSTEM, () => db.select({ run: runs }).from(runs));")).toEqual(["runs reads whole rows"]);
  expect(code("inScope(SYSTEM, () => db.update(runs).set({ status: 'failed' }));")).toEqual(["update() writes"]);
  expect(code("inScope(SYSTEM, () => db.select({ id: runs.id, at: runs.steeredAt }).from(runs).where(eq(runs.status, 'running')));")).toEqual([]);
  // A JSON column, even for one key: the column the database keeps of that key instead.
  expect(code("inScope(SYSTEM, () => db.select({ id: stepRuns.id }).from(stepRuns).where(sql`${stepRuns.pendingAction}->>'kind' = 'resume'`));")).toEqual([
    "stepRuns.pendingAction (pending_action)",
  ]);
  expect(code("inScope(SYSTEM, () => db.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.pendingKind, 'resume')));")).toEqual([]);
});

// The same rule, checked on the SQL itself: every statement the listings, a scheduler tick, a recovery, the startup
// routines and the sweeps send under SYSTEM is replayed as a role granted only those columns, so PostgreSQL finds
// every column, in a drizzle reference or a raw `sql` text (`c.payload`) alike. The work they list runs in each
// workspace's or run's scope, as a database adapter that splits work runs it.

const NOW = new Date("2026-06-01T12:00:00Z");
/** Every exported listing of scopes or organizations in the domain: a new one is replayed too. */
const LISTING = /export (?:async )?function (\w+Scopes|claimOrganizations|pushTargets|emailTargets)\(/g;

const splitting: Tenancy = {
  async each(db, scopes, work) {
    for (const scope of await scopes(db)) await inScope(scope, work);
  },
  async forRun(db, runId, work) {
    const [run] = await inScope(SYSTEM, () =>
      db
        .select({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
        .from(runs)
        .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
        .where(eq(runs.id, runId)),
    );
    return run ? inScope(run, work) : work();
  },
};

/** What `granted` refuses of the SYSTEM statements `statements` holds, replayed as a role with only those columns. */
async function refusedAs(
  client: PGlite,
  statements: { phase: string; scope: unknown; sql: string; params: unknown[] }[],
  granted: (table: string, column: string) => boolean,
) {
  const role = `system_check_${randomUUID().replaceAll("-", "")}`;
  await client.exec(`create role ${role} nologin`);
  for (const table of TABLES.values()) {
    const columns = Object.values(getTableColumns(table)).filter((c) => granted(getTableName(table), c.name));
    if (columns.length) await client.exec(`grant select (${columns.map((c) => `"${c.name}"`).join(", ")}) on "${getTableName(table)}" to ${role}`);
  }
  const refused = new Set<string>();
  for (const { phase, scope, sql: text, params } of statements) {
    if (scope !== SYSTEM) continue;
    try {
      await client.transaction(async (tx) => {
        await tx.exec(`set local role ${role}`);
        await tx.query(text, params);
        await tx.rollback();
      });
    } catch (err) {
      // Any other failure is the replay's own, and fails it: a statement it couldn't run is a statement it didn't check.
      if ((err as { code?: string }).code !== "42501") throw err;
      refused.add(`${phase}: ${(err as Error).message}${columnsOf((err as Error).message, text, granted)}`);
    }
  }
  return [...refused];
}

/** The columns of the table PostgreSQL named that the statement's text names and `granted` refuses. */
function columnsOf(message: string, text: string, granted: (table: string, column: string) => boolean): string {
  const table = [...TABLES.values()].find((t) => message.endsWith(`table ${getTableName(t)}`));
  if (!table) return "";
  const words = new Set(text.replace(/'[^']*'/g, "").match(/\w+/g));
  const names = Object.values(getTableColumns(table)).flatMap((c) => (words.has(c.name) && !granted(getTableName(table), c.name) ? [c.name] : []));
  return ` (${names.join(", ")})`;
}

async function systemStatements() {
  const base = await ownerContext();
  const recorder = await recordScopes(base.db);
  setTenancy(recorder.db, splitting);
  onTestFinished(() => setTenancy(recorder.db, shared));
  const listings = sources(join(ROOT, "packages/domain/src")).flatMap((path) =>
    [...readFileSync(path, "utf8").matchAll(LISTING)].map((m) => ({ path, name: m[1]! })),
  );
  expect(listings.map((l) => l.name)).toEqual(expect.arrayContaining(["consultScopes", "redrainScopes", "contentSweepScopes", "auditSweepScopes"]));
  const engine = new Engine(recorder.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const phases: [string, () => Promise<unknown>][] = [
    ...listings.map(({ path, name }): [string, () => Promise<unknown>] => [
      name,
      async () => ((await import(path))[name] as (db: Db, now: Date) => Promise<unknown>)(recorder.db, NOW),
    ]),
    ["a scheduler tick", () => new Scheduler(recorder.db, engine, { now: () => NOW }).tick()],
    ["Engine.redrain", () => engine.redrain()],
    ["Engine.recover", () => engine.recover()],
    ["syncPlatformSkills", () => syncPlatformSkills(recorder.db)],
    ["purgeArchivedPeople", () => purgeArchivedPeople({ db: recorder.db, engine }, NOW)],
    ["openUpgradeNotices", () => openUpgradeNotices(recorder.db, NOW)],
  ];
  const statements: { phase: string; scope: unknown; sql: string; params: unknown[] }[] = [];
  for (const [phase, run] of phases) {
    const from = recorder.statements.length;
    await inScope(SYSTEM, run);
    statements.push(...recorder.statements.slice(from).map((s) => ({ ...s, phase })));
  }
  return { client: pgliteClient(base.db), statements };
}

test(
  "what the listings, a tick, a recovery and the startup send under SYSTEM reads only ids, kinds, statuses, times and hashes",
  { tags: ["pglite-only"] },
  async () => {
    const { client, statements } = await systemStatements();
    expect(statements.filter((s) => s.scope === SYSTEM).length).toBeGreaterThan(10);
    expect(await refusedAs(client, statements, allowed)).toEqual([]);
  },
);
