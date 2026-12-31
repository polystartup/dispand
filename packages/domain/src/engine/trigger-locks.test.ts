import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { expect, test } from "vitest";
import * as schema from "../db/schema.ts";

// An agent, its triggers, their runs and their fires are locked in one order (`lockAgents` in
// `step-rows.ts`): agents, then triggers, then runs, then fires, each by id. This lists every other
// statement that locks or writes those rows (or deletes a row whose foreign keys reach them, or
// inserts a row naming an agent, whose foreign key waits for its deletion), file by file, so a new
// path fails here until whoever adds it says where it stands in that order. Not scanned: the purge's
// SQL (`dispand_purge_person`), which defers a person whose deletion deadlocks (`workspace/purge.ts`).

/** The tables of the order, and the parents whose deletion cascades into them. */
const CLASS = ["agents", "triggers", "runs", "eventFires", "pollItems"];
const PARENTS = ["plugins", "events", "user"];
/** The tables whose rows name an agent: an insert's foreign key share-locks it (`FOR KEY SHARE`), which waits for its deletion. */
const NAMING_AGENTS = Object.entries(schema).flatMap(([name, table]) =>
  table instanceof PgTable && getTableConfig(table).foreignKeys.some((fk) => fk.reference().foreignTable === schema.agents) ? [name] : [],
);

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
  for (const m of code.matchAll(/(?<!function )\b(lockAgents|lockTriggers|lockRuns|lockFires)\(/g)) found.push(m[1]!);
  // A row naming an agent: its insert waits for the agent's deletion (`insert <table>`).
  for (const m of code.matchAll(/\.insert\(\s*([\w.]+)\s*\)/g)) {
    const t = table(m[1]!);
    if (t && NAMING_AGENTS.includes(t)) found.push(`insert ${t}`);
  }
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
  const agentsHead = `import { agents, agentTools, tables } from "../db/schema.ts";\n`;
  expect(sites(agentsHead + `await lockAgents(tx, x, "share");\nawait tx.select().from(agents).for("no key update");`)).toEqual([
    "lock agents no key update",
    "lockAgents",
  ]);
  // A row naming an agent, not one of another table.
  expect(sites(agentsHead + `await tx.insert(agentTools).values(v);\nawait tx.insert(tables).values(w);`)).toEqual(["insert agentTools"]);
});

/**
 * Every statement that locks or writes a trigger, a run or a fire, file by file, and why it keeps
 * the order. The kinds: the order's helpers and their calls; a write of rows its path locked
 * through them first; one row, its path's only waiting lock of these (a run after its `lockRun`, a
 * trigger read once); a lock that never waits (`skipLocked`); rows of a trigger its path holds; a
 * lock or write of another table (`?`: a builder locked later, a table chosen at run time).
 */
const LISTED: Record<string, string[]> = {
  // A Job's use of an item (`limitUsed`) and of a restricted account (`limitAccount`): each its conversation's own row alone, shared, in a
  // transaction of its own. And a workflow's new run, once: its own row, inserted in the same transaction and seen by no other yet.
  "access/limit-writes.ts": ["lock runs share", "lock runs share", "update runs"],
  // Who has access to an item: a table chosen at run time, its rows locked by id in a fixed order first (`set`), after the consult lock when
  // an agent is among them, or a change tried in a transaction never kept (`preview`); a trigger's goes on through its own path (`updateIn`).
  "access/procedures.ts": ["update ?", "update ?"],
  // Stem: its skill, its triggers and its budget, rows of the agent it just made.
  "agents/builtin.ts": ["insert agentSkills", "insert spendingLimits", "insert triggers"],
  // A person's direct chat with an agent: that agent first, alone, then its new chat trigger (`ensureChat`).
  "agents/chat-trigger.ts": ["insert triggers", "lock agents update"],
  // An agent's save names the agents it consults: an edit after the consult lock every agent's deletion takes first,
  // a creation after key-sharing them by id (`lockAgents`).
  "agents/consults.ts": ["insert agentConsults"],
  // A copy: the native plugins, the consult lock, then the agent copied, alone, before the tables, packages and tools it names (shared); then rows of the
  // agent it made, which nobody else knows yet.
  "agents/copy.ts": [
    "insert agentConsults",
    "insert agentEscalations",
    "insert agentNativePlugins",
    "insert agentSkills",
    "insert agentTables",
    "lock agents no key update",
  ],
  // An agent's save: rows of the agent it holds.
  "agents/escalations.ts": ["insert agentEscalations"],
  // One agent each, its path's first wait among these rows: an edit, after the consult lock; a native grant, after its plugins; a CLI rule's removal, alone. A creation names the agents it
  // consults by id (`lockAgents`) before its skills and tools. A deletion, after the consult lock, before the workflows it reads. A save key-shares its tables after the consult
  // lock, before its agent. Then rows of the agent it holds or made. Its "Can wait" switch and what it does after a consult, one agent's row alone.
  "agents/procedures.ts": [
    "insert agentNativePlugins",
    "insert agentSkills",
    "insert agentTables",
    "lock agents no key update",
    "lock agents update",
    "lock agents update",
    "lockAgents",
    "lockAgents",
    // An agent's deletion: its triggers after its row (`lockAgents`), as `deleteAgents` takes them.
    "lockTriggers",
    "update agents",
    "update agents",
    "update agents",
    "update agents",
    "update agents",
  ],
  // A question and its one run (`write`), after `QuestionFlow.answer`'s `lockAsker`, which took the agent of a
  // CLI rule first; a checkpoint's question, which it then refuses, first. Then that agent's and that run's rows.
  "agents/remember.ts": ["lock agents update", "lock agents update", "lock runs update", "update agents", "update runs", "update runs"],
  // An unlink: its agent's row, held as its edit holds it, then its plugin's triggers of it through `lockTriggers`, then their writes.
  "agents/template.ts": ["lock agents no key update", "lockTriggers", "update agents", "update triggers"],
  // Tests only: one agent's permissions, set up alone.
  "agents/test-support.ts": ["insert agentToolDecisions", "insert agentTools"],
  // A tool permission: its agent first (`lockAgents`), then its entries. An agent's save: rows of the agent it holds or made.
  "agents/tool-ask.ts": ["insert agentToolDecisions", "insert agentToolDecisions", "insert agentTools", "insert agentTools", "lockAgents"],
  // Another table: an Audit row's batch.
  "audit/sweep.ts": ["delete ?"],
  // Another table: a field's rows, a batch at a time, while its type changes. A choice renamed: the Table change triggers on
  // its field, by id, then their writes; nothing else of the order is locked in that transaction (the field's table lock is outside it).
  "data/tables.ts": ["lock ? no key update", "lock triggers update", "update triggers"],
  // A conversation's hash of its agent: its run alone, in a statement of its own, once its message went.
  "engine/agent-print.ts": ["update runs"],
  // A budget's change: the schedules it releases, by id through the helper, then their write in that statement.
  // A run continued past its person's plan limit: its own row, after its `lockRun`.
  "engine/budget-holds.ts": ["lockTriggers", "update runs", "update triggers"],
  // A chat message (`chatInput`): its run's own row (a new root, a skill's snapshot), after its `lockRun`.
  "engine/chats.ts": ["update runs", "update runs", "update runs"],
  // A checkpoint's decline (`settleRoot`): the helpers' calls, its root's runs, then their deferred fires, and the
  // write of those fires after their lock.
  "engine/checkpoints.ts": ["lockFires", "lockRuns", "update eventFires"],
  // A consult opened once its root goes on (`openWaitingConsults`): its consulted agent, shared, between its root and
  // its run. The consulted runs after their askers, before their consults (`expire`, and `endConsults` when a right
  // is taken back), as a consulted run's end takes them. A decision's consult (`openDecision`): a question of its run, after its
  // `lockRun`, its Job made once that commits; the runs it decides for before their consulted runs as it ends (`endDecisions`).
  "engine/consulting.ts": ["insert questions", "lockAgents", "lockRuns", "lockRuns", "lockRuns"],
  // The helpers' calls: an agent's deletion (the agents, their triggers and any other deleted with them, their runs,
  // their fires, then the agents' delete), a consult's ask (the consulted agent before the asking run), and stops
  // (`stopRuns`; `endConversation`, a conversation's runs after the chat's own lock), and an agent's cases run (`startCases`,
  // the agent before the Jobs made of it). The rest: a Job's start
  // takes its agent, then reads its trigger once (`createJob`), the writes after these locks, one run's own row after
  // its `lockRun`, its run's insert under its agent's share (a workflow's names none), and messages and questions (an
  // asked one names no agent yet).
  "engine/engine.ts": [
    "delete agents",
    "insert questions",
    "insert questions",
    "insert runs",
    "insert runs",
    "lock agents share",
    "lock triggers share",
    "lockAgents",
    "lockAgents",
    "lockAgents",
    "lockFires",
    "lockRuns",
    "lockRuns",
    "lockRuns",
    "lockTriggers",
    "update runs",
    "update runs",
    "update runs",
    "update runs",
    "update runs",
    "update runs",
  ],
  // A personal action's pause (`pauseIn`): its Job's token, on its run's own row after its `lockRun`.
  // One run's own row, its path's only lock of these: a Job's as its tool reads or writes, after the tables it holds; a run's own as
  // its data step runs or its Job is made; and the asking run's after its `lockRun` (`Consulting`).
  "engine/managers-mark.ts": ["update runs"],
  "engine/personal-grants.ts": ["update runs"],
  // Its trigger never waited on (`skipLocked`), then its own item after its run: a runner's move holds it only after its trigger.
  "engine/poll-retry.ts": ["lock pollItems update", "lock triggers key share skip locked", "update pollItems"],
  // An answer that remembers (`lockAsker`): its agent before its run.
  "engine/question-flow.ts": ["lockAgents", "lockAgents"],
  // A checkpoint's Approval: a question naming no agent.
  "engine/roots.ts": ["insert questions"],
  // A check's end-of-tries Question, under its run's lock (`RunnerChecks.waits`): a question naming no agent.
  "engine/check-tries.ts": ["insert questions"],
  // The tick: each trigger's claim, and each event's, in a transaction of its own. Its agents first, shared
  // (`lockAgents`: an event's together; a claim that never waits skips one held), then claims that never wait
  // (`skipLocked`; a batch's ids, by one statement whose locks end with it), an event's matching triggers through
  // `lockTriggers`, and writes of the triggers, items and fires they hold; a poll's record takes its agent, then its
  // one trigger.
  // A poll that starts over at another sign-in: its trigger, held by the claim, then its waiting items through `lockFires` (`dropWaiting`).
  // One that ends outside a page's record (`endPoll`): its one trigger, shared, then its own `polls` row.
  "engine/scheduler.ts": [
    "lock eventFires update skip locked",
    "lock pollItems update skip locked",
    "lock triggers key share",
    "lock triggers no key update",
    "lock triggers no key update skip locked",
    "lock triggers update skip locked",
    "lock triggers update skip locked",
    "lock triggers update skip locked",
    "lockAgents",
    "lockAgents",
    "lockAgents",
    "lockFires",
    "lockTriggers",
    "update eventFires",
    "update pollItems",
    "update pollItems",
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
    "update triggers",
    "update triggers",
    // A trigger whose owner lost access: its next time, on the row its claim holds (`ACCESS_RECHECK_MS`).
    "update triggers",
    "update triggers",
    "update triggers",
  ],
  // A take: the agent shared, then its trigger, as an event's claim takes them, before the Job is made (`takeOn`); a
  // declined chain's decision, its trigger after its roots.
  "engine/take-next.ts": ["lock agents share", "lock triggers no key update skip locked", "lock triggers no key update skip locked"],
  // The steered run's own row, in the transaction that records what steered it: marked, or else its consult-only mark cleared (one
  // of the two matches it), after its `lockRun` where it has one (`Consulting`), else that row alone.
  "engine/steering.ts": ["update runs", "update runs"],
  // One run's own row, after its `lockRun`.
  "engine/step-lifecycle.ts": ["update runs", "update runs", "update runs"],
  // The order: `lockAgents`, `lockTriggers`, `lockRuns` (one sorted statement, and `lockRun`'s run), `lockFires`.
  "engine/step-rows.ts": [
    "lock agents (mode)",
    "lock eventFires (mode)",
    "lock pollItems (mode)",
    "lock runs no key update",
    "lock runs no key update",
    "lock triggers (mode)",
    "update runs",
  ],
  // An eval's fixture: an agent's consults.
  "evals/behaviour.eval.ts": ["insert agentConsults"],
  // Another table: a harness's row, held by its save.
  "harnesses/procedures.ts": ["lock ? update"],
  // A Job's input kept: its agent (`lockAgents`), then the Job (`lockRuns`), then the case naming both. A case deleted: its agent, then its
  // runs that wait (`Engine.stopRuns`), then the case.
  "jobs/cases.ts": ["insert cases", "lockAgents", "lockAgents", "lockRuns"],
  // The triggers of an agent's cases, under its agent's lock (`Engine.startCases`), before their Jobs are made (`createJob`).
  "jobs/case-runs.ts": ["lockTriggers"],
  // What an import held for someone, as they accept: the workspace's agents, then the triggers, runs and fires it names them on, each through
  // its helper, before any write. The other tables are what is held, their schedules, and what else they made, one table at a time.
  "imports/join.ts": [
    ...["delete ?", "delete ?", "delete ?", "lockAgents", "lockFires", "lockRuns", "lockTriggers"],
    ...["update ?", "update ?", "update ?", "update ?", "update ?", "update triggers"],
  ],
  // What a failed import takes back on Better Auth's own login: the accounts it had just made, whose workspace never came to be. The other
  // table is the apps' tokens and consents.
  "imports/people.ts": ["delete ?", "delete user"],
  // Of the workspace it writes: every row there was made in this transaction, and is seen by no other. The other table is its cloud sessions.
  "imports/write.ts": ["update ?", "update runs", "update runs", "update triggers", "update triggers"],
  // A failure's item, locked through `lockRuns` first.
  "jobs/failures.ts": ["lockRuns", "update runs"],
  // A Job's proof: its run, which `report_proof` locks first (`lockRun`), and `Engine.finishRun` and a runner's check
  // (`RunnerChecks`, through `Engine.runTx`) hold already.
  "jobs/proof.ts": ["update runs", "update runs"],
  // Running a failed Job again: its agent (shared, `lockAgents`), then its trigger, before the new Job is made (`createJob`);
  // then the failed Job (`lockRuns`, after the new Job's root), the new Job's pointer and the failed one's acknowledgement.
  "jobs/rerun.ts": ["lock triggers no key update", "lockAgents", "lockRuns", "update runs", "update runs"],
  // A memory of an agent: that agent (and the one a private entry moves to, by id) before its scope's own lock.
  "memory/store.ts": ["insert memories", "lockAgents"],
  // A page naming the agent that built it, after the lock on its workspace's pages only.
  "pages/build.ts": ["insert pageVersions"],
  // Its next version, naming that agent too, after the page's own row only (`holdPage`).
  "pages/versions.ts": ["insert pageVersions"],
  // A page's Approval: a question naming no agent, after its page's own row (`approvalsAsk`).
  "pages/requests.ts": ["insert questions"],
  // The Job's own run, alone in its transaction, so its repositories (`openRepository`) and its fetch allowance (`reserve`) are counted once.
  "git/open.ts": ["lock runs no key update"],
  "git/gateway.ts": ["lock runs no key update"],
  // The Job's own run while its push is staged: two pushes can't both pass its count of stagings.
  "git/push.ts": ["lock runs no key update"],
  // A branch's record naming the Job and its agent, then its Job's proof (its run, after the agent the record locks), then its
  // staging goes. Then its Job's proof confirmed (`confirmPublished`): its run alone, in a transaction of its own.
  "git/published.ts": ["insert publishedBranches", "lock runs update", "update runs"],
  // The Job's own run, alone in its transaction, so a conversation gets one setup card (`addSetupCard`).
  "platform/readiness.ts": ["lock runs update"],
  // A first-use approval used up: its agent, before the person's sign-in, then the question (`useUp`).
  "platform/approvals.ts": ["lockAgents"],
  // A manager's step's Approval, asked of the manager its person picked, after its `lockRun`.
  "platform/manager-steps.ts": ["insert questions"],
  // A connected app's Approval, asked of the conversation's person, after its `lockRun`.
  "connector/approvals.ts": ["insert questions"],
  // One conversation's own row: "Not now", after its `lockRun`, and the end of it, under that lock or alone.
  "platform/setup-inbox.ts": ["update runs", "update runs"],
  // One agent, then its run, when a Job makes a table (`joinCreatedTable`); then their rows.
  "platform/rights.ts": ["insert agentTables", "lock agents update", "lock runs update", "update runs"],
  // Another table: a harness's row, shared while a price is applied (`endpointOf`).
  "platform/spending-proposals.ts": ["lock ? share"],
  // Another table: a plugin's row.
  "plugins/common.ts": ["lock ? update"],
  // A plugin's setup: rows of the agents it has just made.
  "plugins/procedures.ts": ["insert agentSkills", "insert agentTools"],
  // Another table: the Approval of a release-notes fix, a question naming no agent.
  "plugins/readings.ts": ["insert questions"],
  // Another table: a skill package (`fileNow`); a plugin update's Approval, a question naming no agent.
  "plugins/resolve.ts": ["insert questions", "lock ? update"],
  // A removal's agents through `lockAgents` (`lockElements`: its own; a table it deletes takes no other agent, whose
  // `agent_tables` rows go by cascade), then its triggers through `lockTriggers` (the plugin's and every trigger
  // of its agents that leave, in one pass); the agents and triggers it keeps or deletes (an agent's deletion, then
  // `deleteTriggers`, re-take them), then the plugin's own row.
  "plugins/uninstall-procedures.ts": ["delete plugins", "lockAgents", "lockTriggers", "update agents", "update triggers", "update triggers"],
  // The quiet trigger elements through `lockTriggers`, then a skill package
  // (`skillPlan`), before their upstream writes; the other elements are written one at a time, each by its
  // own update, in a transaction of its own.
  "plugins/update-procedures.ts": ["lock ? update", "lockTriggers", "update ?"],
  // Let go on: its runs through `lockRuns` first.
  "questions/procedures.ts": ["lockRuns", "update runs"],
  // Retention: runs it never waited on (`skipLocked`); their delete then clears the fires and items
  // that name them, rows of runs no other path holds once they have ended.
  "retention/records.ts": ["delete runs", "lock runs update skip locked"],
  "retention/runs.ts": ["lock runs no key update skip locked", "update runs"],
  "retention/triggers.ts": ["lock pollItems update skip locked", "update pollItems"],
  // A runner's tools moved: its poll triggers and their items through the helpers first.
  "runners/move-tools.ts": ["delete pollItems", "lockFires", "lockTriggers", "update triggers"],
  // A test helper's one run, and a question naming no agent.
  // `liveSession`: a running session written as rows, for what a runner may fetch.
  "runners/test-support.ts": ["insert questions", "insert runs", "update runs"],
  // A test runner's Job: its agent may consult another (set up before the Job starts), and a consult it answers.
  "runners/test-support-runner.ts": ["insert agentConsults", "insert agentSkills", "insert questions", "update agents"],
  // One run's sealed token, or one trigger's signing secret, rewritten by id while it still holds the value read.
  "secrets-reseal.ts": ["update runs", "update triggers"],
  // Another table: a skill package. Its deletion holds the agents that have it first (`lockAgents`).
  "skills/procedures.ts": ["lock ? update", "lockAgents"],
  // An approved skill: its package, then the Job's agent alone, its path's first wait among these rows, and rows of the agent it holds,
  // then the Job's own run (its snapshot), after its agent.
  "skills/proposed.ts": ["insert agentSkills", "lock ? update", "lock agents update", "lock runs update", "update agents", "update runs"],
  // Other tables: a budget's items and spending rows, and their Approvals, questions naming no agent.
  "spending/items.ts": ["insert questions", "lock ? update", "lock ? update", "lock ? update"],
  // A trigger's deletion: its triggers, runs and fires through the helpers, then its delete and the
  // limits its runs keep.
  "spending/kept.ts": ["delete triggers", "lockFires", "lockRuns", "lockTriggers", "update runs"],
  // Another table: a spending row.
  "spending/scopes.ts": ["lock ? update"],
  // A limit's change reads its one agent, or its one trigger, first, then writes the limit it holds.
  "spending/settings.ts": ["insert spendingLimits", "lock agents share", "lock triggers share"],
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
  // Other tables: a tool's row, and a person's sign-in on it, held as its sealed state changes. One that ends names no agent or trigger anew.
  "tools/oauth-store.ts": ["lock ? update", "lock ? update"],
  // A question about a person's sign-in, naming no agent, under the sign-in's row alone.
  "tools/ask-later.ts": ["insert questions"],
  // A question about a call whose answer was lost, naming no agent, under its run's lock (`lockRun`) or its call record's row alone.
  "tools/effect-settling.ts": ["insert questions"],
  // A person removes an agent from their sign-in: the agent, its polls of theirs through the helper, their sign-in, what it names, then those polls' write.
  // A person's deletion of an account they never connected holds the agents that have it before the tool.
  "tools/procedures.ts": ["insert toolSignInAgents", "lock ? no key update", "lockAgents", "lockAgents", "lockTriggers", "update triggers"],
  // An answer about a person's own sign-in names its agent, held first: with no run, or as `QuestionFlow.lockAsker` holds it before the question's.
  "tools/sign-in-for.ts": ["insert toolSignInAgents", "lock agents key share"],
  // Another table: a tool's row, held by its save.
  "tools/store.ts": ["lock ? no key update"],
  // A workflow schedule's wait for access (`scheduleWaits`): the agents its version runs, shared, under the schedule's claim, as its fire takes them.
  "triggers/access-wait.ts": ["lock agents share", "lock triggers no key update skip locked"],
  // A trigger's creation holds the agent it names first, after its plugin. A trigger's edit: its row first, then its waiting items through `lockFires`, then the row's write.
  // A webhook URL's replacement, and its signature check's: its row, then its write. A hold and a release: the same (`holdTrigger`). A drop of what a hold
  // keeps: the trigger's row, then its waiting items or changes through `lockFires`, then their write. A deletion: its row, read for a
  // person's hold, then `deleteTriggers`. A tool pointed elsewhere by an agent: its polls, by id, after its agents (`askAgain`). A removed
  // person's trigger handed over (`handTrigger`): its row held by the hand-over, then its items through `lockFires`, then its write.
  // The triggers of who gives an agent its first private tool, made private: by id through the helper, then their write, their agent held by its edit (`agents/procedures.ts`).
  "triggers/private-use.ts": ["lockTriggers", "update triggers"],
  // A test helper: rows made a plugin's elements, and a proposal's Approval, a question naming no agent.
  "triggers/test-support-private.ts": ["insert questions", "update agents", "update triggers"],
  "triggers/procedures.ts": [
    "insert triggers",
    "lock triggers no key update",
    "lockAgents",
    "lockFires",
    "lockFires",
    "lockFires",
    "lockFires",
    "lockTriggers",
    "update ?",
    "update ?",
    "update eventFires",
    "update pollItems",
    "update pollItems",
    "update triggers",
    "update triggers",
    "update triggers",
    "update triggers",
    "update triggers",
  ],
  // A webhook's delivery: its trigger held from changing (`key share`), then its item inserted. A filtered one: its trigger's counts,
  // alone. A URL's new hash: the caller holds the row. A delivery kept while its workspace was held: handed over as one that comes now.
  "triggers/webhooks.ts": ["lock triggers key share", "lock triggers key share", "update triggers", "update triggers"],
  // A conversation shared or no longer: its own row, after its `lockRun`.
  "workflows/sharing.ts": ["update runs"],
  // A workflow's save: the agents it names, shared, before its schedule's row and its own, read again under its lock as each change of it
  // is checked (`find`).
  "workflows/procedures.ts": ["lock ? update", "lockAgents"],
  // A workspace's deletion: its agents, their triggers, its runs and their fires, through the order's helpers, then its rows.
  "workspace/deletion.ts": ["delete agents", "delete runs", "lockAgents", "lockFires", "lockRuns", "lockTriggers"],
  // Someone who loses a workspace: the use they opened on their triggers there, by id through the helper, before their sign-ins and all else that ends.
  "workspace/people.ts": ["lockTriggers", "update triggers"],
  // A removal's hand-over, before its access ends: the consults, the agents going and every trigger of theirs or of those agents, through the
  // order's helpers, then the engine's deletion; the triggers handed over, by id through the helper, each written by `handTrigger`.
  "workspace/hand-over.ts": ["lockAgents", "lockTriggers", "lockTriggers", "update agents"],
  // A conversation's read of another (`recordReads`): its own row alone, shared, as a Job's use of an item takes it, after reads that lock nothing.
  "workspace/private-reads.ts": ["lock runs share"],
  // Another table: the row of the workspace an export starts to read, held.
  "exports/workspace.ts": ["lock ? update"],
  // A cancelled move: the runs it stopped, all over, locked through `lockRuns` first.
  "workspace/readying.ts": ["lockRuns", "update runs"],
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
