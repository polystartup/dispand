import { expect, test } from "vitest";
import type { agentToolDecisions } from "../db/schema.ts";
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
