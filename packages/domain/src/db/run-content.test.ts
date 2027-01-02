import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { parse } from "../test-support-source.ts";

// Who may read what a run holds. A private conversation is its person's alone, and one query that
// forgets the rule (`readableRun`) shows it to the workspace. So every file that names a table or a
// column of `runs` holding a run's words is listed here with what keeps it right; a new one fails
// until whoever adds it goes through `inReadableRun` or `readableRun`, or says why it needn't.
//
// shortcut: it reads the tables and columns a file names in drizzle, not the names inside a raw `sql` text or a
// helper's result; reread those in review until one is found the wrong way round.

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const DIRS = ["packages/domain/src", "apps/web/src"];

const TABLES = [
  "messages",
  "messageParts",
  "artifacts",
  "chatQueue",
  "stepRuns",
  "questions",
  "proposals",
  "cloudSessions",
  "attachments",
  "attachmentTexts",
  "setupSteps",
  "jobHelpers",
];
const COLUMNS = ["def", "snapshot", "trigger", "cause", "error", "remembered"];

/** What runs a run or removes it, and answers no reader: reads by the run, step or session it works on. */
const RUNS_THEM = ["packages/domain/src/engine/", "packages/domain/src/cloud/", "packages/domain/src/retention/"];

const RULE = "`readableRun`, `inReadableRun` or `readableIds` on every read that answers someone";
const OWN_JOB = "reads the one Job whose id or token its caller holds, for that Job";
const PERSON = "only what is the asking person's, or addressed to them";
const RUNNER = "reads by the session a runner holds, for that runner";
const COUNTS = "answers amounts, counts and ids, never a run's words";

/** A workspace's export, whole: the organization's owner alone starts one, confirmed again, and it goes nowhere but into the encrypted file (`exports/start.ts`). */
const EXPORT = "an export, which its owner alone starts and only its encrypted file holds";

/** An import, which its organization's owner alone runs, confirmed again: it writes each private thing for its person, or holds it, and reads none back (`imports/run.test.ts`). */
const IMPORT = "an import, which writes what is private for its person or holds it, and reads none back";

/** [file, what keeps its reads right]. */
const LISTED: [string, string][] = [
  [
    "packages/domain/src/access/check.ts",
    "a condition on the asking Job's own conversation: whether its run is a chat (its trigger's type), and its conversation's proposals and runs by their ids and kinds; reads no words, and returns nothing of them",
  ],
  ["packages/domain/src/agents/action-counts.ts", COUNTS],
  ["packages/domain/src/agents/record.ts", RULE],
  ["packages/domain/src/agents/remember.ts", OWN_JOB],
  ["packages/domain/src/api/router.ts", "`readableRun` (`visibleJobs`), and no run of a conversation at all"],
  ["packages/domain/src/archive/history.ts", "takes the values its columns may have for an archive's schemas, and reads no row"],
  ["packages/domain/src/artifacts/procedures.ts", RULE],
  ["packages/domain/src/artifacts/show.ts", OWN_JOB],
  ["packages/domain/src/assistant/commands.ts", PERSON],
  ["packages/domain/src/assistant/review.ts", RULE],
  ["packages/domain/src/audit/sweep.ts", COUNTS],
  ["packages/domain/src/auth.ts", "hands Better Auth the schema; it reads its own tables"],
  ["packages/domain/src/connector/approvals.ts", "asks the grant's own person, in a conversation of theirs its caller checked"],
  ["packages/domain/src/connector/conversations.ts", "reads the grant's own person's conversations, by the grant, in their scope"],
  ["packages/domain/src/data/file-text.ts", "keeps the text of tables' files, never one only a run holds, and answers no one"],
  ["packages/domain/src/data/files.ts", RULE],
  ["packages/domain/src/data/tables.ts", COUNTS],
  ["packages/domain/src/exports/held.ts", EXPORT],
  ["packages/domain/src/exports/history.ts", EXPORT],
  ["packages/domain/src/exports/install.ts", EXPORT],
  ["packages/domain/src/exports/scope.ts", EXPORT],
  ["packages/domain/src/exports/setup.ts", EXPORT],
  ["packages/domain/src/exports/workspace.ts", "counts the page requests still waiting, by their question's status alone"],
  [
    "packages/domain/src/git/check-token.ts",
    "reads the run its check's token names (its proof and its trigger's time limit, in the run's own scope) or that its caller's check is of, and answers only whether and where that check may fetch",
  ],
  [
    "packages/domain/src/git/card.ts",
    "reads the run and step of an Approval its caller already read, to choose that call's sign-in, and answers only GitHub's pull request and when the Job's check passed on the pushed commit",
  ],
  ["packages/domain/src/git/credential.ts", OWN_JOB],
  ["packages/domain/src/git/narrow.ts", "reads by the session or Job its caller starts or narrows, and answers only registry names"],
  ["packages/domain/src/git/push.ts", "reads the trigger of the one Job whose push it stages, and keeps only the paths its check's command names"],
  ["packages/domain/src/harnesses/procedures.ts", COUNTS],
  [
    "packages/domain/src/imports/join.ts",
    "gives someone who accepts their invitation what an import held for them, as theirs, and returns none of it (`imports/join.test.ts`)",
  ],
  ["packages/domain/src/imports/people.ts", IMPORT],
  ["packages/domain/src/imports/run.ts", IMPORT],
  ["packages/domain/src/imports/start.ts", "asks whether a workspace has one at all, for its organization's owner, and reads no value"],
  ["packages/domain/src/imports/write.ts", IMPORT],
  ["packages/domain/src/jobs/case-runs.ts", RULE],
  ["packages/domain/src/jobs/cases.ts", RULE],
  ["packages/domain/src/jobs/consults.ts", RULE],
  // Whether a Job runs on its person's own subscription (a yes or no), and the reader's own messages it never passed on, for its page.
  ["packages/domain/src/jobs/context.ts", PERSON],
  ["packages/domain/src/jobs/did.ts", COUNTS],
  ["packages/domain/src/jobs/counts.ts", RULE],
  ["packages/domain/src/jobs/failures.ts", RULE],
  ["packages/domain/src/jobs/helpers.ts", "reads the helpers of the one Job its caller (`jobs.helpers`) found with `readableRun`"],
  ["packages/domain/src/jobs/procedures.ts", RULE],
  ["packages/domain/src/jobs/show.ts", RULE],
  ["packages/domain/src/models/resolve.ts", COUNTS],
  ["packages/domain/src/pages/build.ts", OWN_JOB],
  ["packages/domain/src/pages/acts.ts", "`readableRun` (`visibleJobs`), and no run of a conversation at all: what started a Job, to tell whose it is"],
  ["packages/domain/src/pages/requests.ts", "only the Approvals pages asked, which hang on their request and have no run: never a run's question"],
  [
    "packages/domain/src/pages/timeline-read.ts",
    "`visibleJobs`, no run of a conversation and none marked for managers; of their Questions and Approvals, never a person's own (`apart`), only that one was answered, by whom and when, never its words; of a Job's cause, only its event id",
  ],
  ["packages/domain/src/pages/reads.ts", "`readableRun` (`visibleJobs`), and no run of a conversation at all; counts of Questions"],
  ["packages/domain/src/platform/call.ts", OWN_JOB],
  ["packages/domain/src/platform/approvals.ts", OWN_JOB],
  ["packages/domain/src/platform/cloud.ts", RUNNER],
  ["packages/domain/src/platform/exposed.ts", OWN_JOB],
  ["packages/domain/src/platform/files-read.ts", "the files its own Job may read now: that Job's, and its tables', never another run's"],
  ["packages/domain/src/platform/files-search.ts", "the files rows of its own Job's tables hold now, never one only a run holds"],
  ["packages/domain/src/platform/files-save.ts", "hands over in its own Job's chat a new file, or one that Job may read now (`readableFiles`)"],
  ["packages/domain/src/platform/manager-items.ts", OWN_JOB],
  [
    "packages/domain/src/platform/manager-steps.ts",
    "its own Job's step, sent by the person of its conversation (`ownRun`, or the Job's owner); applied as that Job once the Approval's managing answerer approved it",
  ],
  ["packages/domain/src/platform/proposals.ts", PERSON],
  ["packages/domain/src/platform/readiness.ts", "its own Job's, or the conversations its caller was found to be the person of (`setup-inbox.ts`, `ownRun`)"],
  ["packages/domain/src/platform/rights.ts", OWN_JOB],
  ["packages/domain/src/platform/token.ts", OWN_JOB],
  ["packages/domain/src/platform/tools.ts", RULE],
  ["packages/domain/src/platform/setup-inbox.ts", PERSON],
  ["packages/domain/src/platform/setup-steps.ts", "its own Job's, or the steps its caller was found to be the person of (`ownRun`)"],
  ["packages/domain/src/plugins/readings.ts", "counts its own Job's drafts: ids, never a run's words"],
  [
    "packages/domain/src/plugins/release-notes-job.ts",
    "its own Job's firing and drafts (`draftFix`); an approved fix read by its Approval's id, made as its approver",
  ],
  ["packages/domain/src/plugins/conflicts.ts", OWN_JOB],
  ["packages/domain/src/plugins/resolve.ts", OWN_JOB],
  ["packages/domain/src/plugins/scan-notices.ts", "reads only whether a plugin's scan notice waits, by its plugin: ids, never a run's words"],
  ["packages/domain/src/push/sender.ts", PERSON],
  ["packages/domain/src/push/items.ts", "the conditions and sentence a notice uses, never a question's text"],
  ["packages/domain/src/notifications/email.ts", PERSON],
  ["packages/domain/src/questions/answer.ts", PERSON],
  ["packages/domain/src/questions/away.ts", "names, ids, times and counts of what is the asking person's, never a run's words"],
  ["packages/domain/src/questions/consent.ts", PERSON],
  ["packages/domain/src/questions/move.ts", RULE],
  ["packages/domain/src/questions/own-inbox.ts", RULE],
  ["packages/domain/src/questions/procedures.ts", RULE],
  ["packages/domain/src/questions/waiting.ts", PERSON],
  ["packages/domain/src/questions/stuck.ts", "counts only the Jobs its manager may open (`readableRun`), never a run's words"],
  ["packages/domain/src/questions/receive.ts", RULE],
  ["packages/domain/src/rpc/context.ts", OWN_JOB],
  ["packages/domain/src/runners/grants.ts", RUNNER],
  ["packages/domain/src/runners/hub.ts", RUNNER],
  ["packages/domain/src/runners/move-tools.ts", COUNTS],
  ["packages/domain/src/runners/move.ts", RULE],
  ["packages/domain/src/runners/serves.ts", COUNTS],
  ["packages/domain/src/secrets-reseal.ts", "seals a token again under the new key and answers no one"],
  ["packages/domain/src/skills/proposed.ts", OWN_JOB],
  ["packages/domain/src/spending/audit.ts", COUNTS],
  ["packages/domain/src/spending/holds.ts", COUNTS],
  ["packages/domain/src/spending/items.ts", RULE],
  ["packages/domain/src/spending/job-items.ts", COUNTS],
  ["packages/domain/src/spending/job.ts", RULE],
  ["packages/domain/src/spending/ledger.ts", COUNTS],
  ["packages/domain/src/spending/past.ts", COUNTS],
  ["packages/domain/src/spending/plan-holds.ts", COUNTS],
  ["packages/domain/src/spending/procedures.ts", RULE],
  ["packages/domain/src/spending/reservations.ts", COUNTS],
  ["packages/domain/src/spending/rows.ts", COUNTS],
  ["packages/domain/src/spending/scopes.ts", COUNTS],
  ["packages/domain/src/spending/settings.ts", "moves the Inbox items of one spending row to another by id, reading none"],
  ["packages/domain/src/spending/waits.ts", RULE],
  ["packages/domain/src/tools/ask-later.ts", "asks a person about their own account, and ends what it asked, found by that account"],
  [
    "packages/domain/src/tools/effect-settling.ts",
    "asks whoever the Job's questions go to whether one of its calls happened (`firstHop`), and ends that Question by its id",
  ],
  [
    "packages/domain/src/tools/effects.ts",
    "whether a call's Question is still pending, joined by its id for the run its reader may read (`uncertainOf`): no question's content",
  ],
  ["packages/domain/src/tools/procedures.ts", "uses up the approvals asked in the runs of the person who calls, and answers nothing of them"],
  ["packages/domain/src/tools/sign-in-for.ts", "marks the live chats that use a tool, found by its id, and answers nothing of them"],
  ["packages/domain/src/workflows/browser.ts", RULE],
  ["packages/domain/src/workflows/conversation-runners.ts", RULE],
  ["packages/domain/src/workflows/conversations.ts", RULE],
  ["packages/domain/src/workflows/procedures.ts", RULE],
  ["packages/domain/src/workspace/access.ts", RULE],
  ["packages/domain/src/workspace/deletion.ts", "deletes a whole workspace's rows for its organization's owner and answers only ids and counts"],
  ["packages/domain/src/workspace/readying.ts", "asks whether a run's first step began, and shows none"],
  ["packages/domain/src/workspace/open-sessions.ts", "reads which run a runner's session is for, and shows none"],
  [
    "packages/domain/src/workspace/at-work.ts",
    "names the Jobs at work by their agent or workflow, for the organization's owner; a conversation's without its id",
  ],
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !/\.(?:test|spec|eval)\.tsx?$/.test(e.name) && !e.name.startsWith("test-support") ? [path] : [];
  });
}

/** The run content `source` names: its tables as imported, and `runs`' columns, whole rows included. */
function contentOf(source: ts.SourceFile): string[] {
  const found = new Set<string>();
  const runs = new Set<string>();
  for (const s of source.statements) {
    if (
      !ts.isImportDeclaration(s) ||
      s.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword ||
      !(s.moduleSpecifier as ts.StringLiteral).text.endsWith("db/schema.ts")
    )
      continue;
    const bindings = s.importClause?.namedBindings;
    // `* as schema` could name any of them.
    if (bindings && ts.isNamespaceImport(bindings)) found.add("*");
    if (bindings && ts.isNamedImports(bindings))
      for (const e of bindings.elements) {
        const name = (e.propertyName ?? e.name).text;
        if (!e.isTypeOnly && TABLES.includes(name)) found.add(name);
        if (name === "runs") runs.add(e.name.text);
      }
  }
  const visit = (n: ts.Node) => {
    // `alias(runs, …)` reads the same columns under another name.
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isCallExpression(n.initializer)) {
      const [of] = n.initializer.arguments;
      if (n.initializer.expression.getText() === "alias" && of && runs.has(of.getText())) runs.add(n.name.text);
    }
    if (ts.isPropertyAccessExpression(n) && runs.has(n.expression.getText()) && COLUMNS.includes(n.name.text)) found.add(`runs.${n.name.text}`);
    const whole =
      (ts.isPropertyAssignment(n) && runs.has(n.initializer.getText())) ||
      (ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "from" &&
        runs.has(n.arguments[0]?.getText() ?? "") &&
        /\.select\(\)$/.test(n.expression.expression.getText()));
    if (whole) found.add("runs.*");
    ts.forEachChild(n, visit);
  };
  visit(source);
  return [...found].sort();
}

test("every file that names what a run holds is listed with what keeps another person's private conversation out of it", () => {
  const naming = DIRS.flatMap((d) => sources(join(ROOT, d))).flatMap((path) => {
    const content = contentOf(parse(path));
    return content.length ? [{ file: relative(ROOT, path), content }] : [];
  });
  const outside = naming.filter(({ file }) => !RUNS_THEM.some((dir) => file.startsWith(dir)));
  const listed = LISTED.map(([file]) => file);
  expect(outside.filter(({ file }) => !listed.includes(file))).toEqual([]);
  expect(listed.filter((file) => !outside.some((o) => o.file === file))).toEqual([]);
});

test("the check finds a table, a column through an alias, and a whole row of runs", () => {
  const of = (code: string) => contentOf(parse(join(ROOT, "packages/domain/src/jobs/probe.ts"), code));
  expect(of(`import { messages as m } from "../db/schema.ts";`)).toEqual(["messages"]);
  expect(of(`import { runs } from "../db/schema.ts";\nconst asker = alias(runs, "asker");\ndb.select({ why: asker.error }).from(asker);`)).toEqual([
    "runs.error",
  ]);
  expect(of(`import { runs } from "../db/schema.ts";\ndb.select().from(runs);`)).toEqual(["runs.*"]);
  expect(of(`import { runs as r } from "../db/schema.ts";\ndb.select({ run: r }).from(r);`)).toEqual(["runs.*"]);
  expect(of(`import { runs } from "../db/schema.ts";\ndb.select({ id: runs.id, status: runs.status }).from(runs);`)).toEqual([]);
  expect(of(`import { type runs, user } from "../db/schema.ts";`)).toEqual([]);
});
