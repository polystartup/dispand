import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import { parse, where } from "../test-support-source.ts";

// What an agent may do with its tools' actions is read and written by `tool-ask.ts` alone, so one place decides which
// saved choice still holds. Other files may use `agent_tools` for which tools an agent chose, never for what it may do with them.

const SRC = join(import.meta.dirname, "..");
/** `agent-print.ts` only hashes them, with all an agent is made of: it decides nothing with them. */
const OWNERS = ["agents/tool-ask.ts", "db/schema.ts", "engine/agent-print.ts"];
/** Where they are saved, and the older places that nothing reads any more. */
const PERMISSIONS = ["agentToolDecisions", "agentSkillToolPermissions"];
/** `agent_tools`' columns that say which tools, not what may be done with them. */
const MEMBERSHIP = ["agentId", "toolId"];

/** Where `source` uses a saved permission, or could: any name but the table's `agentId` and `toolId`, a whole row, an update, a list inserted. */
function uses(source: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit);
    if (!ts.isIdentifier(node)) return;
    // Imported under another name, its uses would go unseen.
    if (ts.isImportSpecifier(node.parent)) {
      if (node.parent.propertyName === node && ["agentTools", ...PERMISSIONS].includes(node.text)) found.push(where(node));
      return;
    }
    if (PERMISSIONS.includes(node.text)) found.push(where(node));
    if (node.text !== "agentTools") return;
    const parent = node.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
      if (!MEMBERSHIP.includes(parent.name.text)) found.push(where(node));
      return;
    }
    // `tx.delete(agentTools)`, `.from(agentTools)`, a join, `tx.insert(agentTools)`; then the rest of that chain.
    const call = ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) ? parent.expression.name.text : "";
    let chain: ts.Node = parent;
    while (ts.isPropertyAccessExpression(chain.parent) || (ts.isCallExpression(chain.parent) && chain.parent.expression === chain)) chain = chain.parent;
    const text = chain.getText();
    const known = ["delete", "from", "insert", "innerJoin", "leftJoin"].includes(call);
    const whole = /\.(select|selectDistinct|returning)\(\s*\)/.test(text);
    if (!known || whole || (call === "insert" && /\b(unasked|denied|strictTarget)\b/.test(text))) found.push(where(node));
  };
  visit(source);
  return found;
}

test("only tool-ask.ts reads or writes what an agent may do with its tools", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => f.endsWith(".ts") && !/\.test\.ts$|test-support/.test(f) && !OWNERS.includes(f));
  expect(files.length).toBeGreaterThan(100);
  expect(
    files.flatMap((f) =>
      readFileSync(join(SRC, f), "utf8").match(/agentTools|agentToolDecisions|agentSkillToolPermissions/) ? uses(parse(join(SRC, f))) : [],
    ),
  ).toEqual([]);
});

test.each([
  ["db.select({ unasked: agentTools.unasked }).from(agentTools);", 1],
  ["db.select().from(agentTools).where(eq(agentTools.agentId, id));", 1],
  ["db.select().from(tools).innerJoin(agentTools, eq(agentTools.toolId, tools.id));", 1],
  ["tx.update(agentTools).set({ unasked: [] });", 1],
  ["tx.delete(agentTools).where(eq(agentTools.toolId, id)).returning();", 1],
  ["tx.insert(agentTools).values({ agentId, toolId, denied });", 1],
  ["tx.delete(agentSkillToolPermissions);", 1],
  ["db.select({ action: agentToolDecisions.action }).from(agentToolDecisions);", 2],
  ["const table = agentTools;", 1],
  ['import { agentTools as chosen } from "../db/schema.ts";', 1],
  ['import * as schema from "../db/schema.ts";\ndb.select().from(schema.agentTools);', 1],
  ['import { agentTools } from "../db/schema.ts";', 0],
  ["db.select({ id: agentTools.toolId }).from(agentTools).where(eq(agentTools.agentId, id));", 0],
  ["tx.delete(agentTools).where(eq(agentTools.toolId, id));", 0],
  ["tx.insert(agentTools).values({ agentId, toolId });", 0],
])("%s", (code, found) => {
  expect(uses(parse("code.ts", code))).toHaveLength(found);
});
