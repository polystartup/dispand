import { readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import { owner, parse, unwrap } from "../test-support-source.ts";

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
        if (bindings && ts.isNamedImports(bindings) && !node.importClause?.isTypeOnly)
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
  "agents/procedures.ts",
  "assistant/review.ts",
  "data/files.ts",
  "data/rows.ts",
  "data/tables.ts",
  "engine/job-reads.ts",
  "engine/scheduler.ts",
  "memory/read.ts",
  "pages/build.ts",
  "pages/procedures.ts",
  "pages/versions.ts",
  "platform/call.ts",
  "platform/manager-items.ts",
  "platform/proposals.ts",
  "platform/tools.ts",
  "plugins/closure.ts",
  "plugins/procedures.ts",
  "plugins/uninstall-procedures.ts",
  "plugins/update-procedures.ts",
  "plugins/update.ts",
  "search/resources.ts",
  "triggers/procedures.ts",
];

const EXCUSED: Record<string, string> = {
  "data/table-access.ts": "the check itself",
  "data/managers-only.ts": "what names such a table, for the manager who marks it (`usesOf`)",
  "db/same-workspace.ts": "whether ids are of the workspace, never what they name",
  "engine/chats.ts": "a chat's files, of no table",
  "engine/data-step.ts": "a workflow's own step, on the table a manager gave it once only managers open that (`refuseWorkflow`)",
  "engine/step-rows.ts": "locks tables by id, for callers that check",
  "memory/store.ts": "whether a scope exists: `memories.*` and a Job's tools check its table first",
  "platform/field-names.ts": "a call's own table, once `reachOf` let the call through",
  "platform/setup-propose.ts": "the names a new table can't take, as the database refuses them to anyone",
  "plugins/resolve.ts": "a conflict's table, decided by a manager or the Job they handed it to",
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
    // How much of a scope a memory's closing line leaves out.
    "memory/read.ts#leftOutItem n",
    // A table's id among the ids an item names.
    "platform/proposals.ts#pointsAt id",
    // Which of a person's questions to list.
    "questions/procedures.ts#list input.status",
    "questions/procedures.ts#notices input.status",
    // Which of an OAuth sign-in's secrets to forget.
    "tools/oauth-provider.ts#discard scope",
    "tools/oauth-provider.ts#discard scope",
    "tools/oauth-provider.ts#discard scope",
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
