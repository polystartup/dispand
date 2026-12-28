import { expect, test } from "vitest";
import { ELEMENT_FIELDS } from "./overrides.ts";
import { classify, FIELD_CLASS, followed, planElement } from "./update.ts";

test("a template's change reaches an agent's list, and what its owner gave or took away of their own stays so", () => {
  // The template gave a and b; the owner took b away and gave c. The template drops a, adds d, and asks for b still.
  expect(followed(["c"], ["a", "b"], ["b", "d"])).toEqual(["c", "d"]);
  // A template that doesn't change leaves the list as its owner has it.
  expect(followed(["c"], ["a", "b"], ["a", "b"])).toEqual(["c"]);
  // Its consults, by the agent each names.
  expect(followed([{ agentId: "x" }], [], [{ agentId: "x" }, { agentId: "y" }])).toEqual([{ agentId: "x" }, { agentId: "y" }]);
  // Named twice by the template, it comes once.
  expect(followed(["c"], [], ["d", "d"])).toEqual(["c", "d"]);
});

test("every field a plugin gives an element has a class, so none changes unlisted", () => {
  for (const kind of ["tool", "trigger"] as const) expect(Object.keys(FIELD_CLASS[kind]).sort()).toEqual([...ELEMENT_FIELDS[kind].overridable].sort());
});

test("a change that lets an agent do more, or with less asking, is widening; text that steers it is wording; the rest is silent", () => {
  // Lists: gaining is widening, only losing is silent, except a skill lost, which is what the agent was told.
  expect(classify("agent", "toolIds", ["t1"], ["t1", "t2"])).toBe("widening");
  expect(classify("agent", "toolIds", ["t1", "t2"], ["t1"])).toBe("silent");
  expect(classify("agent", "toolIds", ["t1"], ["t2"])).toBe("widening");
  expect(classify("agent", "bundles", ["data"], ["data", "configure"])).toBe("widening");
  expect(classify("agent", "selfLearning", [], ["agent"])).toBe("widening");
  expect(classify("agent", "skillPackageIds", [], ["p1"])).toBe("widening");
  expect(classify("agent", "skillPackageIds", ["p1"], [])).toBe("wording");
  // Tables: every table, or one more.
  expect(classify("agent", "dataTables", ["a"], "all")).toBe("widening");
  expect(classify("agent", "dataTables", ["a"], ["a", "b"])).toBe("widening");
  expect(classify("agent", "dataTables", "all", ["a"])).toBe("silent");
  // A table only managers open is no part of "all": an agent given it by name gains it.
  expect(classify("agent", "dataTables", "all", ["a"], ["a"])).toBe("widening");
  // Consults: one more; a former flag changes nothing.
  expect(classify("agent", "consults", [{ agentId: "a", ask: true }], [{ agentId: "a", ask: false }])).toBe("silent");
  expect(classify("agent", "consults", [], [{ agentId: "a" }])).toBe("widening");
  // An update changing consultMode needs confirmation in either direction.
  expect(classify("agent", "consultMode", "whitelist", "auto")).toBe("widening");
  expect(classify("agent", "consultMode", "auto", "disabled")).toBe("widening");
  expect(classify("agent", "consultMode", "disabled", "whitelist")).toBe("widening");
  // So does one changing escalateMode or preferAgents: whom its Jobs may ask is a right.
  expect(classify("agent", "escalateMode", "whitelist", "auto")).toBe("widening");
  expect(classify("agent", "escalateMode", "auto", "disabled")).toBe("widening");
  expect(classify("agent", "preferAgents", false, true)).toBe("widening");
  expect(classify("agent", "preferAgents", true, false)).toBe("widening");
  expect(classify("agent", "systemPrompt", "a", "b")).toBe("wording");
  // A tool: where its calls go; its name is what agents call it by.
  expect(classify("tool", "url", "https://a.example/mcp", "https://b.example/mcp")).toBe("widening");
  expect(classify("tool", "transport", "sse", "streamable-http")).toBe("widening");
  expect(classify("tool", "name", "a", "b")).toBe("wording");
  // A trigger: what starts Jobs, how many at once, how many an hour.
  expect(classify("trigger", "config", { kind: "schedule", cron: "0 9 * * *" }, { kind: "schedule", cron: "* * * * *" })).toBe("widening");
  expect(classify("trigger", "concurrency", "one-at-a-time", "parallel")).toBe("widening");
  expect(classify("trigger", "concurrency", "parallel", "one-at-a-time")).toBe("silent");
  expect(classify("trigger", "rateCap", 60, 600)).toBe("widening");
  expect(classify("trigger", "rateCap", 60, 10)).toBe("silent");
  expect(classify("trigger", "instructions", "a", "b")).toBe("wording");
  expect(classify("trigger", "name", "a", "b")).toBe("silent");
});

test("an element's plan: what follows the plugin by class, and the owner's fields the plugin changed", () => {
  const element = { upstream: { name: "Go", instructions: "Draft.", rateCap: 60, concurrency: "parallel" }, overridden: ["instructions"] };
  const current = { name: "Go", instructions: "Mine.", rateCap: 60, concurrency: "parallel" };
  const plan = planElement("trigger", { id: "trigger_1", name: "Go" }, element, current, {
    name: "Start",
    instructions: "Draft well.",
    rateCap: 600,
    concurrency: "one-at-a-time",
  });
  const at = { kind: "trigger", id: "trigger_1", name: "Go" };
  expect(plan.conflicts).toEqual([{ key: "trigger:trigger_1:instructions", ...at, field: "instructions", old: "Draft.", mine: "Mine.", next: "Draft well." }]);
  expect(plan.changes).toEqual([
    { key: "trigger:trigger_1:name", ...at, field: "name", class: "silent", before: "Go", after: "Start" },
    { key: "trigger:trigger_1:concurrency", ...at, field: "concurrency", class: "silent", before: "parallel", after: "one-at-a-time" },
    { key: "trigger:trigger_1:rateCap", ...at, field: "rateCap", class: "widening", before: 60, after: 600 },
  ]);
  // Taking the plugin's value of a field in conflict moves it among what follows.
  const taken = planElement("trigger", { id: "trigger_1", name: "Go" }, element, current, { instructions: "Draft well." }, { take: ["instructions"] });
  expect(taken.conflicts).toEqual([]);
  expect(taken.set).toEqual({ instructions: "Draft well." });
});
