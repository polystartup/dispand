import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, test } from "vitest";

// A trigger, its runs and its fires are locked in one order (`lockTriggers` in `step-rows.ts`):
// triggers, then runs, then fires, each by id. This lists every other statement that locks or
// writes those rows (or deletes a row whose foreign keys reach them), file by file, so a new path
// fails here until whoever adds it says where it stands in that order.

/** The tables of the order, and the parents whose deletion cascades into them. */
const CLASS = ["triggers", "runs", "eventFires", "pollItems"];
const PARENTS = ["agents", "plugins", "events"];

/** Local names of the schema's tables in `code`: `triggers as triggersTable` names `triggers`. */
function aliases(code: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const m of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*"[./]*(?:db\/)?schema\.ts"/g))
    for (const part of m[1]!.split(",")) {
      const [name, local] = part
        .replace(/\btype\s+/, "")
        .split(/\s+as\s+/)
        .map((s) => s.trim());
      if (name) names.set(local ?? name, name);
    }
  return names;
}

/**
 * The sites of `source` that lock or write the order's rows: `<table> <mode>` for a `.for(…)` (named
 * in its `of`, or, with none, read or joined in its statement; `?` when the statement names no table,
 * a builder locked later), `<table> update|delete` for a write, `? update|delete` for a table chosen
 * at run time. `skip locked` marks a lock that never waits.
 */
function sites(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const names = aliases(code);
  const table = (local: string) => names.get(local) ?? /^schema\.(\w+)$/.exec(local)?.[1] ?? null;
  const found: string[] = [];
  for (const m of code.matchAll(/\.for\(\s*(?:"([a-z ]+)"|(\w+))([^)]*)\)/g)) {
    const mode = m[1] ?? `(${m[2]})`;
    const of = /\bof:\s*(\[[^\]]*\]|\w+)/.exec(m[3]!);
    const skip = /skipLocked:\s*(?!false)/.test(m[3]!) ? " skip locked" : "";
    // Tables read or joined before its first condition: one only a condition's subquery reads isn't locked.
    const statement = code.slice(code.lastIndexOf(";", m.index) + 1, m.index).split(".where(")[0]!;
    const named = of
      ? [...of[1]!.matchAll(/\w+/g)].map((t) => table(t[0]))
      : [...statement.matchAll(/\b(?:from|innerJoin|leftJoin|rightJoin|fullJoin)\(\s*(\w+)\b/g)].map((t) => table(t[1]!));
    const tables = named.filter((t): t is string => !!t && CLASS.includes(t));
    if (tables.length) for (const t of tables) found.push(`lock ${t} ${mode}${skip}`);
    // A lock whose tables it can't tell: an `of` it can't resolve, or none read before it (a builder locked later, a write's subquery).
    else if (of ? named.some((t) => !t) : !/\b(?:from|innerJoin|leftJoin|rightJoin|fullJoin)\(/.test(statement)) found.push(`lock ? ${mode}${skip}`);
  }
  // The order's helpers, where they are called: a path routed through them that stops calling them fails here too.
  for (const m of code.matchAll(/(?<!function )\b(lockTriggers|lockRuns|lockFires)\(/g)) found.push(m[1]!);
  // Writes through a database handle (`tx`, `db`, `this.db`): a table by name, or one chosen at run time (`?`).
  for (const m of code.matchAll(/\b(?:tx|db)\s*\.(update|delete)\(\s*([\w.]+)(\()?/g)) {
    const t = m[3] ? null : table(m[2]!);
    if (!t) found.push(`${m[1]} ?`);
    else if (CLASS.includes(t) || (m[1] === "delete" && PARENTS.includes(t))) found.push(`${m[1]} ${t}`);
  }
  return found.sort();
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

test("the scan finds what a statement locks or writes, and the order's helpers", () => {
  const head = `import { runs, triggers as triggersTable, pollItems } from "../db/schema.ts";\n`;
  expect(sites(head + `await tx.select().from(triggersTable).where(x).for("update");`)).toEqual(["lock triggers update"]);
  expect(sites(head + `await tx.select().from(questions).innerJoin(runs, x).for("update");`)).toEqual(["lock runs update"]);
  expect(sites(head + `await tx.select().from(attachments).where(inArray(a, tx.select().from(runs))).for("update");`)).toEqual([]);
  expect(sites(head + `await tx.select().from(pollItems).for("update", { skipLocked: true });`)).toEqual(["lock pollItems update skip locked"]);
  expect(sites(head + `const [row] = await query.for("update");`)).toEqual(["lock ? update"]);
  expect(sites(head + `const [row] = await query.for("update", { of: target });`)).toEqual(["lock ? update"]);
  expect(sites(`import { agentSkills } from "../db/schema.ts";\nawait query.for("update", { of: [agentSkills] });`)).toEqual([]);
  expect(sites(head + `await tx\n  .update(runs).set(x);\nawait db.delete(tableOf(kind));\nhash.update(text);`)).toEqual(["delete ?", "update runs"]);
  expect(sites(head + `await lockRuns(tx, ids);\nexport async function lockRuns(tx) {}`)).toEqual(["lockRuns"]);
});

/**
 * Every statement that locks or writes a trigger, a run or a fire, file by file, and why it keeps
 * the order. The kinds: the order's helpers and their calls; a write of rows its path locked
 * through them first; one row, its path's only waiting lock of these (a run after its `lockRun`, a
 * trigger read once); a lock that never waits (`skipLocked`); rows of a trigger its path holds; a
 * lock or write of another table (`?`: a builder locked later, a table chosen at run time).
 */
const LISTED: Record<string, string[]> = {
  // A question and its one run (`write`): after `Engine.answer`'s `lockRun` (`lockAsker`) for a Job's
  // question; for a checkpoint's, which it then refuses, the question first. Then that run's own row.
  "agents/remember.ts": ["lock runs update", "update runs", "update runs"],
  // Another table: an Audit row's batch.
  "audit/sweep.ts": ["delete ?"],
  // The helpers' calls: a decline (runs, then fires), an agent's deletion (its triggers and any
  // other deleted with it, its runs, their fires, then the agent's delete), a budget's release of
  // schedules, stops and consults. The rest: a Job's start reads its trigger once (`createJob`), the
  // writes after these locks, one run's own row after its `lockRun`, and messages and questions.
  "engine/engine.ts": [
    "delete agents",
    "lock triggers share",
    "lockFires",
    "lockFires",
    "lockRuns",
    "lockRuns",
    "lockRuns",
    "lockRuns",
    "lockRuns",
    "lockTriggers",
    "lockTriggers",
    "update ?",
    "update ?",
    "update ?",
    "update eventFires",
    "update runs",
    "update runs",
    "update runs",
    "update runs",
    "update runs",
    "update runs",
    "update runs",
    "update triggers",
  ],
  // Its trigger never waited on (`skipLocked`), then its own item after its run: a runner's move holds it only after its trigger.
  "engine/poll-retry.ts": ["lock pollItems update", "lock triggers key share skip locked", "update pollItems"],
  // The tick: each trigger's claim, and each event's, in a transaction of its own. Claims that never
  // wait (`skipLocked`; a batch's ids, by one statement whose locks end with it), an event's matching
  // triggers through `lockTriggers`, and writes of the triggers, items and fires they hold; a poll's
  // record reads its one trigger first.
  "engine/scheduler.ts": [
    "lock eventFires update skip locked",
    "lock pollItems update skip locked",
    "lock triggers no key update",
    "lock triggers no key update skip locked",
    "lock triggers no key update skip locked",
    "lock triggers update skip locked",
    "lock triggers update skip locked",
    "lock triggers update skip locked",
    "lockTriggers",
    "update eventFires",
    "update pollItems",
    "update pollItems",
    "update pollItems",
    "update pollItems",
    "update pollItems",
    "update triggers",
    "update triggers",
    "update triggers",
    "update triggers",
    "update triggers",
  ],
  // One run's own row, after its `lockRun`.
  "engine/step-lifecycle.ts": ["update runs", "update runs", "update runs"],
  // The order: `lockTriggers`, `lockRuns` (one sorted statement, and `lockRun`'s run), `lockFires`.
  "engine/step-rows.ts": ["lock eventFires (mode)", "lock pollItems (mode)", "lock runs no key update", "lock runs no key update", "lock triggers (mode)"],
  // A failure's item, locked through `lockRuns` first.
  "jobs/failures.ts": ["lockRuns", "update runs"],
  // One run, after its agent, when the run makes a table (`joinCreatedTable`), and its own row.
  "platform/rights.ts": ["lock runs update", "update runs"],
  // Another table: a harness's row, shared while a price is applied (`endpointOf`).
  "platform/stem-spending.ts": ["lock ? share"],
  // Another table: a plugin's row.
  "plugins/common.ts": ["lock ? update"],
  // Another table: a skill package (`fileNow`).
  "plugins/resolve.ts": ["lock ? update"],
  // A removal's triggers through `lockTriggers` (`lockElements`: the plugin's and every trigger of the
  // agents it deletes, in one pass), then the triggers it keeps or deletes (an agent's deletion, then
  // `deleteTriggers`, re-take them), then the plugin's own row.
  "plugins/uninstall-procedures.ts": ["delete plugins", "lockTriggers", "update triggers", "update triggers"],
  // A skill package (`skillPlan`), then the quiet trigger elements through `lockTriggers` before their
  // upstream writes; the other elements are written one at a time, each in a transaction of its own.
  "plugins/update-procedures.ts": ["lock ? update", "lockTriggers", "update ?", "update ?", "update ?"],
  // Let go on: its runs through `lockRuns` first.
  "questions/procedures.ts": ["lockRuns", "update runs"],
  // Retention: runs it never waited on (`skipLocked`); their delete then clears the fires and items
  // that name them, rows of runs no other path holds once they have ended.
  "retention/records.ts": ["delete runs", "lock runs update skip locked"],
  "retention/runs.ts": ["lock runs no key update skip locked", "update runs"],
  "retention/triggers.ts": ["lock pollItems update skip locked", "update pollItems"],
  // A runner's tools moved: its poll triggers and their items through the helpers first.
  "runners/move-tools.ts": ["delete pollItems", "lockFires", "lockTriggers", "update triggers"],
  // A test helper's one run.
  "runners/test-support.ts": ["update runs"],
  // One run's sealed token, rewritten by id.
  "secrets-reseal.ts": ["update runs"],
  // Another table: a skill package.
  "skills/procedures.ts": ["lock ? update"],
  // Other tables: a budget's items and spending rows.
  "spending/items.ts": ["lock ? update", "lock ? update", "lock ? update"],
  // A trigger's deletion: its triggers, runs and fires through the helpers, then its delete and the
  // limits its runs keep.
  "spending/kept.ts": ["delete triggers", "lockFires", "lockRuns", "lockTriggers", "update runs"],
  // Another table: a spending row.
  "spending/scopes.ts": ["lock ? update"],
  // A limit's change reads its one trigger first.
  "spending/settings.ts": ["lock triggers share"],
  // A drop, and `markWaiting` under the trigger the tick holds (`Scheduler.room`): items and fires
  // they never wait on (`skipLocked`, in the writes' subqueries).
  "spending/waits.ts": [
    "lock ? no key update skip locked",
    "lock ? update skip locked",
    "lock ? update skip locked",
    "update ?",
    "update eventFires",
    "update pollItems",
  ],
  // A trigger's edit: its row first, then its waiting items through `lockFires`, then the row's write.
  "triggers/procedures.ts": ["lock triggers update", "lockFires", "update pollItems", "update triggers"],
};

test("every lock and write of a trigger, its runs and its fires is the order's, or listed with its place in it", () => {
  const src = join(import.meta.dirname, "..");
  const found = Object.fromEntries(
    sources(src).flatMap((file) => {
      const s = sites(readFileSync(file, "utf8"));
      return s.length ? [[relative(src, file), s]] : [];
    }),
  );
  expect(found).toEqual(LISTED);
});
