import { readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import { owner, parse, unwrap } from "../test-support-source.ts";

// A table only managers open is as if it weren't there to anyone else: nothing but `table-access.ts` says what its mark means.

const src = join(import.meta.dirname, "..");
const sources = readdirSync(src, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.ts$/.test(file) && !/(\.test|\.eval|test-support|upgrade-fixture)[^/]*\.ts$/.test(file) && !file.startsWith("evals/"))
  .sort();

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
