import { expect, test } from "vitest";
import { idsIn } from "./tool-items.ts";

test("tool items › every short string of a call's input and answer, nested anywhere, once", () => {
  const input = { id: "agent_1", event: { trigger: "trigger_1" }, items: [{ tool: "triggers_update", input: { id: "trigger_2" } }] };
  const answer = [{ id: "agent_1", name: "Notes", instructions: "x".repeat(101) }, 3, null, true];
  expect(idsIn(input, answer).sort()).toEqual(["Notes", "agent_1", "trigger_1", "trigger_2", "triggers_update"].sort());
  expect(idsIn(undefined, "trigger_3")).toEqual(["trigger_3"]);
});
