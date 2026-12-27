import { expect, test } from "vitest";
import type { AgentDefinition } from "./definitions.ts";
import { templateChanges } from "./update.ts";

const def = (over: Partial<AgentDefinition>) =>
  ({ name: "Intake", systemPrompt: "Sort the mail.", tools: [], skills: [], consults: [], ...over }) as AgentDefinition;

test("a template that loses a skill changes its wording; tables that become all of them, a list it starts and a mode it sets widen it", () => {
  const installed = [def({ skills: ["research", "drafting"], tables: ["Clients"], bundles: ["data"] })];
  const next = [def({ skills: ["research"], selfLearning: ["data"], consultMode: "auto" }), def({ name: "New" })];
  // A template the installed version doesn't have shows nothing: an agent made from it next takes it whole.
  expect(templateChanges(installed, next)).toEqual([
    { template: "Intake", field: "selfLearning", class: "widening", before: [], after: ["data"] },
    { template: "Intake", field: "skills", class: "wording", before: ["research", "drafting"], after: ["research"] },
    { template: "Intake", field: "tables", class: "widening", before: ["Clients"], after: null },
    { template: "Intake", field: "consultMode", class: "widening", before: null, after: "auto" },
  ]);
});

test("tables named where all of them were wait too, as does a bundle it starts with; the same template again changes nothing", () => {
  const installed = [def({})];
  expect(templateChanges(installed, [def({ tables: ["Clients"], bundles: ["data"] })])).toEqual([
    { template: "Intake", field: "bundles", class: "widening", before: [], after: ["data"] },
    { template: "Intake", field: "tables", class: "widening", before: null, after: ["Clients"] },
  ]);
  expect(templateChanges(installed, [def({ name: "intake" })])).toEqual([]);
  // A mode the next version no longer sets goes back to the default: a change of how it escalates, which waits too.
  expect(templateChanges([def({ escalateMode: "auto", preferAgents: true })], [def({})])).toEqual([
    { template: "Intake", field: "escalateMode", class: "widening", before: "auto", after: null },
    { template: "Intake", field: "preferAgents", class: "widening", before: true, after: null },
  ]);
});
