import { expect, test } from "vitest";
import type { agentToolDecisions } from "../db/schema.ts";
import { copyPrint } from "./copy.ts";
import { unlinkPrint } from "./template.ts";
import { toolsPrint } from "./tool-ask.ts";

type Decision = typeof agentToolDecisions.$inferSelect;
const decided = (toolId: string, action: string, decision: string) =>
  ({ agentId: "agent_1", toolId, action, decision, strictTarget: null, limits: null }) as unknown as Decision;

test("a copy's print of an agent's tools is the same in any order, and changes with what an action may do", () => {
  const chosen = ["tool_b", "tool_a", "tool_c", "tool_a"].map((toolId) => ({ toolId }));
  const rows = [decided("tool_b", "send", "ask"), decided("tool_a", "lookup", "run"), decided("tool_a", "draft", "off")];
  const print = toolsPrint(chosen, rows);
  expect(toolsPrint(chosen.toReversed(), rows.toReversed())).toBe(print);
  expect(toolsPrint(chosen, [decided("tool_b", "send", "run"), ...rows.slice(1)])).not.toBe(print);
  expect(toolsPrint(chosen.slice(1), rows)).not.toBe(print);
});

test("an unlink's print and a copy's are the same in any order of their ids, and change with what they take", () => {
  const triggers = ["trg_b", "trg_a", "trg_c", "trg_a"];
  const conflicts = ["cfl_2", "cfl_1", "cfl_3", "cfl_1"];
  const print = unlinkPrint(triggers, conflicts);
  expect(unlinkPrint(triggers.toReversed(), conflicts.toReversed())).toBe(print);
  expect(unlinkPrint(triggers.slice(1), conflicts)).not.toBe(print);
  expect(unlinkPrint(triggers, [])).not.toBe(print);
  const tables = ["tbl_b", "tbl_a", "tbl_c", "tbl_a"];
  const copied = copyPrint("tools", false, tables, ["tool_1"], [["tool_1", "https://a.example"]]);
  expect(copyPrint("tools", false, tables.toReversed(), ["tool_1"], [["tool_1", "https://a.example"]])).toBe(copied);
  // All of them is not the tables it names now.
  expect(copyPrint("tools", true, tables, ["tool_1"], [["tool_1", "https://a.example"]])).not.toBe(copied);
});
