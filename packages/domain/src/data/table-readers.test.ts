import { readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { callOf, declares, named, owner, parse, tokens, unwrap } from "../test-support-source.ts";

// A table only managers open is as if it weren't there to anyone else, whatever reads it. Every file that reads tables,
// rows, fields or a table's files itself is listed here, with what keeps such a table from whoever may not open it, and
// nothing but `table-access.ts` says what its mark means.

const src = join(import.meta.dirname, "..");
const sources = readdirSync(src, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.ts$/.test(file) && !/(\.test|\.eval|test-support|upgrade-fixture)[^/]*\.ts$/.test(file) && !file.startsWith("evals/"))
  .sort();

/** The schema's tables that hold what a table says, and `attachments`, whose files are a table's once in a cell. */
const HOLDING = ["tables", "rows", "fields", "attachments"];

/** The files that name one of them, imported from the schema (under whatever name) or in raw SQL text. */
function readers(): string[] {
  return sources.filter((file) => {
    if (file === "db/schema.ts") return false;
    let found = false;
    let namespace: string | undefined;
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node) && node.expression.getText() === namespace) found ||= HOLDING.includes(node.name.text);
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /db\/schema\.ts$|^\.\/schema\.ts$/.test(node.moduleSpecifier.text)) {
        const bindings = node.importClause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) namespace = bindings.name.text;
        if (bindings && ts.isNamedImports(bindings) && node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword)
          found ||= bindings.elements.some((e) => HOLDING.includes((e.propertyName ?? e.name).text));
      }
      if (
        (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) &&
        /\b(from|join|update|into)\s+"?(tables|rows|fields|attachments)"?\s/i.test(node.text)
      )
        found = true;
      ts.forEachChild(node, visit);
    };
    visit(parse(join(src, file)));
    return found;
  });
}

/** Through `mayOpenTable` or `inScope`, or one of the forms of theirs in `table-access.ts` and `managers-only.ts`. */
const CHECKED = [
  "agents/copy.ts",
  "agents/procedures.ts",
  "assistant/review.ts",
  "data/files.ts",
  "data/rows.ts",
  "data/tables.ts",
  "engine/data-step.ts",
  "engine/engine.ts",
  "engine/job-reads.ts",
  "engine/scheduler.ts",
  "engine/source-waits.ts",
  "engine/take-next.ts",
  "memory/read.ts",
  "pages/acts.ts",
  "pages/build.ts",
  "pages/procedures.ts",
  "pages/versions.ts",
  "platform/call.ts",
  "platform/files-read.ts",
  "platform/files-search.ts",
  "platform/manager-items.ts",
  "platform/proposals.ts",
  "platform/tools.ts",
  "plugins/closure.ts",
  "plugins/from-template.ts",
  "plugins/procedures.ts",
  "plugins/resolve.ts",
  "plugins/uninstall-procedures.ts",
  "plugins/update-procedures.ts",
  "plugins/update.ts",
  "search/resources.ts",
  "triggers/procedures.ts",
  "triggers/take-again.ts",
  "triggers/work-list.ts",
];

const EXCUSED: Record<string, string> = {
  "assistant/starters/weekly-summary.ts": "a starter's words, not a query",
  "data/table-access.ts": "the check itself",
  "data/managers-only.ts": "what names such a table, for the manager who marks it (`usesOf`)",
  "db/same-workspace.ts": "whether ids are of the workspace, never what they name",
  "engine/chats.ts": "a chat's files, of no table",
  "data/file-text.ts": "reads a table's files to keep their text for search, which `files_search` scopes",
  "engine/done-when.ts": "a Job's own check, read with its run: a Job that opened such a table is a managers' record",
  "engine/watch.ts": "whether a trigger watches a change, for the scheduler, which checks the table first",
  "exports/history.ts": "a workspace's whole copy, each table with its mark, for the organization's owner alone",
  "exports/scope.ts": "a workspace's whole copy, each table with its mark, for the organization's owner alone",
  "exports/setup.ts": "a workspace's whole copy, each table with its mark, for the organization's owner alone",
  "imports/join.ts": "a workspace's whole copy loaded, each table with its mark, for the organization's owner alone",
  "imports/start.ts": "a workspace's whole copy loaded, each table with its mark, for the organization's owner alone",
  "imports/write.ts": "a workspace's whole copy loaded, each table with its mark, for the organization's owner alone",
  "jobs/did.ts": "what a Job wrote, read with its run: a Job that opened such a table is a managers' record",
  "engine/step-rows.ts": "locks tables by id, for callers that check",
  "memory/store.ts": "whether a scope exists: `memories.*` and a Job's tools check its table first",
  "platform/field-names.ts": "a call's own table, once `reachOf` let the call through",
  "platform/jobs-wait.ts": "a wait's table or row, once `reachOf` let the call through and `opensSource` (`engine/source-waits.ts`) checked it",
  "engine/wait-step.ts": "a workflow wait step's table and row, once `opensSource` (`engine/source-waits.ts`) checked it",
  "platform/setup-propose.ts": "the names a new table can't take, as the database refuses them to anyone",
  "plugins/created.ts": "what a plugin made, which `plugins.list` leaves out for whoever may not open it",
  "plugins/uses.ts": "what an update changes, for the manager who updates",
  "questions/procedures.ts": "the table whose change started a Job, to who answers its questions: a managers' record asks managers",
  "plugins/setup.ts": "what a manager sets up; its preview goes through `itemsView`",
  "plugins/table-apply.ts": "a plugin's table as its update changes it, for a manager; its previews leave out what the reader may not open",
  "workspace/deletion.ts": "deletes every file of the workspace",
};

test("table readers › every file that reads tables, rows, fields or their files itself is listed: checked, or with why it needs no check", () => {
  expect(readers()).toEqual([...CHECKED, ...Object.keys(EXCUSED)].sort());
});

test("table readers › a file listed as checked asks table-access.ts, or managers-only.ts, which does", () => {
  const asks = (file: string) =>
    parse(join(src, file)).statements.some(
      (s) => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && /(table-access|managers-only)\.ts$/.test(s.moduleSpecifier.text),
    );
  expect(CHECKED.filter((file) => !asks(file))).toEqual([]);
});

/** Every comparison with the text "all", as `file#declaration what`. */
function comparisons(): string[] {
  const found: string[] = [];
  const isAll = (node: ts.Expression) => {
    const value = unwrap(node);
    return ts.isStringLiteralLike(value) && value.text === "all";
  };
  for (const file of sources) {
    const visit = (node: ts.Node) => {
      const compared =
        ts.isBinaryExpression(node) && /^[!=]==?$/.test(node.operatorToken.getText())
          ? isAll(node.left)
            ? node.right
            : isAll(node.right)
              ? node.left
              : undefined
          : ts.isCaseClause(node) && isAll(node.expression)
            ? node.parent.parent.expression
            : undefined;
      if (compared) found.push(`${file}#${owner(node)?.path ?? "?"} ${compared.getText()}`);
      ts.forEachChild(node, visit);
    };
    visit(parse(join(src, file)));
  }
  return found.sort();
}

test('table readers › a scope of tables is compared with "all" in inScope alone, which leaves out what only managers open', () => {
  // Any other: ask `inScope`, or `namedTables` for the tables it names.
  expect(comparisons()).toEqual([
    "data/table-access.ts#inScope scope",
    // A scope copied as it is into a workspace's whole copy, and back out of it.
    "exports/history.ts#jobWords s.tables",
    "exports/setup.ts#groundOf list",
    // A page's power to ask for an Approval, copied with each table it names numbered.
    "exports/setup.ts#workKinds tables",
    // An agent's scope, back out of a copy.
    "imports/write.ts#Writer.#agents a.dataTables",
    "imports/write.ts#Writer.#agents a.dataTables",
    // A rerun's first look at the agent's tables: `checkEventInput` then asks the table's mark.
    "jobs/rerun.ts#inputRefused agent.dataTables",
    // How much of a scope a memory's closing line leaves out.
    "memory/read.ts#leftOutItem n",
    // A table's id among the ids an item names.
    "pages/powers.ts#reachesTable on",
    // Which of a person's page requests to list, and whether to add the cards of the pages they stopped.
    "pages/requests.ts#requestsFor status",
    "pages/requests.ts#requestsFor status",
    // A Job's scope by id, under `openTables`.
    "platform/files-search.ts#inTables rights.tables",
    "platform/proposals.ts#pointsAt id",
    // A plugin's own definitions, by name, before anything is made.
    "plugins/check.ts#agentRefusal tables",
    // The setup a manager exports.
    "plugins/setup-export.ts#draftOf a.dataTables",
    "plugins/setup-export.ts#staying agent.dataTables",
    // Which of a person's questions to list.
    "questions/procedures.ts#list input.status",
    "questions/procedures.ts#notices input.status",
    // Which of an OAuth sign-in's secrets to forget.
    "tools/oauth-provider.ts#discard scope",
    "tools/oauth-provider.ts#discard scope",
    "tools/oauth-provider.ts#discard scope",
    // Whether an agent holds the table a trigger watches, as Set up asks it: each fire asks `inScope`, a trial `checkEventInput`.
    "triggers/procedures.ts#tableProblem tables",
    "triggers/recorded-changes.ts#readsTable agent.dataTables",
  ]);
});

test("table readers › nothing but table-access.ts reads the mark of the tables' own row", () => {
  const found: string[] = [];
  for (const file of sources) {
    if (file === "db/schema.ts" || file === "data/table-access.ts") continue;
    const visit = (node: ts.Node) => {
      // `tables.managersOnly`, under the names the schema's table is imported by, and the column named in SQL.
      if (ts.isPropertyAccessExpression(node) && node.name.text === "managersOnly" && /^(tables|tablesTable|schema\.tables)$/.test(node.expression.getText()))
        found.push(`${file}#${owner(node)?.path ?? "?"}`);
      if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) && node.text.includes("managers_only"))
        found.push(`${file}#${owner(node)?.path ?? "?"}`);
      ts.forEachChild(node, visit);
    };
    visit(parse(join(src, file)));
  }
  expect(found).toEqual([]);
});

/** What gives a table's name and fields, or an issue that says them or what a step writes there, to whoever calls it. */
const TELLING = ["loadTableSchemas", "runIssues", "validateDataSteps"];

/** Every function that uses one of them, with the part of the check it calls itself; or, in `VOUCHED`, why it needs none. */
const TOLD: Record<string, string> = {
  "engine/data-step.ts#runDataStep loadTableSchemas": "mayOpenTable",
  "engine/problems.ts#runRefusal runIssues": "markedTables",
  "engine/session-starts.ts#SessionStarts.openSession loadTableSchemas": "openToRun",
  "engine/wait-step.ts#stepCondition loadTableSchemas": "opensSource",
  "workflows/procedures.ts#save loadTableSchemas": "refuseWorkflow",
  "workflows/procedures.ts#start runIssues": "refuseNaming",
};
const VOUCHED: Record<string, string> = {
  "engine/problems.ts#runIssues loadTableSchemas": "its callers are listed here",
  "engine/problems.ts#runIssues validateDataSteps": "its callers are listed here",
  "engine/wait-step.ts#stepOutputs loadTableSchemas": "the table whose wait `verdict` found met, through `opensSource`, in the same transaction",
  "platform/tools.ts#definitionChecked loadTableSchemas": "a call's own tables, once `reachOf` let the call or the proposal's item through",
};

test("table readers › whatever is told a table's schema, or why a step on it can't run, asks whether it may be", () => {
  const found = new Map<string, Set<string>>();
  for (const file of sources) {
    for (const token of tokens(parse(join(src, file)))) {
      if (!named(...TELLING)(token) || declares(token)) continue;
      // An import under its own name is no use; under another, it hides its uses, and fails here.
      if (ts.isImportSpecifier(token.parent) && !token.parent.propertyName) continue;
      const at = owner(token);
      const calls = at ? tokens(at.node).filter((t) => ts.isIdentifier(t) && callOf(t)) : [];
      found.set(`${file}#${at?.path ?? "?"} ${token.getText()}`, new Set(calls.map((t) => t.getText())));
    }
  }
  expect([...found.keys()].sort()).toEqual([...Object.keys(TOLD), ...Object.keys(VOUCHED)].sort());
  expect(Object.entries(TOLD).filter(([use, check]) => !found.get(use)!.has(check))).toEqual([]);
});
